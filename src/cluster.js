import { setTimeout as pause } from "node:timers/promises";
import { WebSocketServer, WebSocket } from "ws";
import { uid, now, clean } from "./store.js";
import { Models, isCodex } from "./models.js";
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";

const maxBytes = 3 * 1024 * 1024;
const workerId = z
  .string()
  .regex(/^[a-zA-Z0-9_-]{1,40}$/)
  .refine((x) => x !== "main");
function encode(data) {
  const payload = JSON.stringify(data);
  if (Buffer.byteLength(payload) > maxBytes) throw Error("工作节点消息过大");
  return payload;
}
function matches(a, b) {
  return (
    a &&
    b &&
    Buffer.byteLength(a) === Buffer.byteLength(b) &&
    timingSafeEqual(Buffer.from(a), Buffer.from(b))
  );
}

export class Cluster {
  constructor(db, config, local) {
    this.db = db;
    this.local = local;
    this.config = config;
    this.nodes = new Map();
    this.requests = new Map();
    this.ws = new WebSocketServer({
      noServer: true,
      maxPayload: maxBytes,
      perMessageDeflate: false,
    });
  }
  upgrade(req, socket, head) {
    const name = workerId.safeParse(req.url.slice("/worker/".length));
    if (!name.success || this.nodes.has(name.data)) return socket.destroy();
    const keyring = this.config.workerKeys;
    const token = keyring?.size
      ? keyring.get(name.data)
      : this.config.WORKER_TOKEN;
    if (
      !token ||
      req.headers.origin ||
      !matches(req.headers.authorization, "Bearer " + token)
    )
      return socket.destroy();

    this.ws.handleUpgrade(req, socket, head, (ws) =>
      this.register(name.data, ws),
    );
  }
  register(name, ws) {
    const node = { name, ws, models: [], last: now(), busy: 0 };
    this.nodes.set(name, node);
    const timer = setInterval(() => {
      if (now() - node.last > 30000) ws.terminate();
      else if (ws.readyState === WebSocket.OPEN) ws.ping();
    }, 9000);
    ws.on("pong", () => {
      node.last = now();
    });
    ws.on("error", () => ws.terminate());
    ws.on("close", () => {
      clearInterval(timer);
      this.nodes.delete(name);
      for (const req of this.requests.values())
        if (req.node === node) req.finish(Error("工作节点已断开"));
    });
    ws.on("message", (buf) => {
      try {
        const frame = JSON.parse(buf.toString());
        if (frame.type === "hello") {
          node.models = z
            .array(z.string().max(100))
            .max(50)
            .parse(frame.models);
          return;
        }
        const request = this.requests.get(frame.id);
        if (!request || request.node !== node) return;
        if (
          frame.type === "partial" &&
          typeof frame.text === "string" &&
          frame.text.length <= 1600
        )
          request.draft(frame.text);
        if (frame.type === "error") request.finish(Error(clean(frame.reason)));
        if (frame.type === "result") {
          const response = z
            .object({
              text: z.string(),
              calls: z
                .array(
                  z.object({
                    name: z.string(),
                    args: z.record(z.string(), z.unknown()),
                    id: z.string(),
                  }),
                )
                .max(10),
              usage: z.object({
                input: z.number().nonnegative().optional(),
                output: z.number().nonnegative().optional(),
                cached: z.number().nonnegative().optional(),
              }),
            })
            .parse(frame.result);
          request.finish(null, response);
        }
      } catch {
        ws.close(1007);
      }
    });
  }
  status() {
    return [
      { name: "main", models: this.config.MODELS, busy: 0 },
      ...Array.from(this.nodes.values(), ({ name, models, last, busy }) => ({
        name,
        models,
        last,
        busy,
      })),
    ];
  }
  route(chat) {
    const name = this.db.get("route", chat, "main");
    const info = this.db.get("routePolicy", chat, {});
    const strict =
      name !== "main" && info.name === name && info.strict === true;
    const node = this.nodes.get(name);
    return {
      name,
      strict,
      generation: info.generation || 0,
      online: name === "main" || !!node?.models.length,
    };
  }
  held(chat) {
    const { strict, online, name } = this.route(chat);
    return strict && (!online || this.nodes.get(name)?.busy >= 4);
  }
  assign(chat, name, strict = false) {
    if (name !== "main" && !this.nodes.get(name)?.models.length)
      throw Error("该节点未连接或尚未就绪");
    if (name === "main" && strict) throw Error("主节点无需指定严格路由");
    const previous = this.route(chat);
    if (previous.name === name && previous.strict === strict) return name;
    const info = {
      name,
      strict,
      generation: previous.generation + 1,
      changed: now(),
    };
    this.db.transaction(() => {
      this.db.put("route", chat, name);
      this.db.put("routePolicy", chat, info);
      this.db.log(chat, "gateway.changed", info);
    });
    for (const request of this.requests.values())
      if (request.chat === chat) request.cancel(Error("路由已变更"));
    return name;
  }
  async respond(ctx) {
    const { run, signal } = ctx;
    const state = this.route(run.chat);
    const route = state.name;
    const valid = () => this.route(run.chat).generation === state.generation;
    const enforce = () => {
      if (!valid()) throw Error("本次模型请求期间路由已变更，请重试");
    };
    const local = async () => {
      if (state.strict)
        throw Error("严格路由禁止回退，请检查节点状态、模型、附件和额度设置");
      const result = await this.local.respond(ctx);
      enforce();
      return result;
    };
    const node = this.nodes.get(route);
    if (
      route === "main" ||
      run.payer !== "team" ||
      isCodex(run.model) ||
      ctx.files?.length ||
      run.dm
    )
      return local();
    if (state.strict && node?.models.includes(run.model) && node.busy >= 4) {
      ctx.step("等待工作节点释放并发名额");
      while (node.busy >= 4 && this.nodes.get(route) === node) {
        await pause(120, undefined, { signal });
        enforce();
      }
    }
    if (
      node?.models.includes(run.model) &&
      node.busy < 4 &&
      this.nodes.get(route) === node
    ) {
      try {
        ctx.step("节点 " + route + " 正在处理");
        const result = await this.query(node, ctx);
        enforce();
        this.db.log(run.sid, "gateway.done", { route }, run.id);
        return result;
      } catch (err) {
        signal.throwIfAborted();
        enforce();
        this.db.log(
          run.sid,
          "gateway.error",
          { route, error: clean(err.message) },
          run.id,
        );
      }
    }
    if (!state.strict) ctx.step("节点暂不可用，转到主节点");
    return local();
  }
  query(node, { run, messages, functions, signal, onText }) {
    signal.throwIfAborted();
    const id = uid();
    const payload = encode({
      type: "request",
      id,
      messages,
      functions,
      model: run.model,
      effort: run.effort,
      source: run.source,
      provenance: run.provenance,
      title: run.title,
      review: !!run.review,
      story: !!run.story,
    });
    return new Promise((resolve, reject) => {
      node.busy++;
      const timeout = setTimeout(() => cancel(Error("节点响应超时")), 125000);
      const finish = (err, result) => {
        if (!this.requests.delete(id)) return;
        signal.removeEventListener("abort", stop);
        clearTimeout(timeout);
        node.busy--;
        if (err) reject(err);
        else resolve(result);
      };
      const cancel = (err) => {
        if (node.ws.readyState === WebSocket.OPEN)
          node.ws.send(encode({ type: "abort", id }));
        finish(err);
      };
      const stop = () => cancel(signal.reason);
      this.requests.set(id, {
        node,
        finish,
        cancel,
        chat: run.chat,
        draft: (v) => {
          if (!signal.aborted) onText?.(v);
        },
      });
      signal.addEventListener("abort", stop, { once: true });
      node.ws.send(payload, (err) => {
        if (err) finish(err);
      });
    });
  }
  close() {
    for (const node of this.nodes.values()) node.ws.terminate();
    this.ws.close();
  }
}

export function connectWorker(url, name, config, models = new Models(config)) {
  if (!config.WORKER_TOKEN) throw Error("请设置 WORKER_TOKEN");
  const endpoint = new URL(url);
  if (
    !["127.0.0.1", "localhost"].includes(endpoint.hostname) &&
    endpoint.protocol !== "wss:"
  )
    throw Error("远程节点需要加密连接");
  endpoint.pathname = "/worker/" + workerId.parse(name);
  const ws = new WebSocket(endpoint, {
    headers: { Authorization: "Bearer " + config.WORKER_TOKEN },
    maxPayload: maxBytes,
    handshakeTimeout: 6000,
  });
  const inflight = new Map();
  ws.on("error", () => ws.terminate());
  ws.on("open", () =>
    ws.send(
      encode({
        type: "hello",
        models: config.MODELS.filter((x) => !isCodex(x)),
      }),
    ),
  );
  ws.on("close", () => {
    for (const ctrl of inflight.values()) ctrl.abort();
  });
  ws.on("message", async (bytes) => {
    let id;
    try {
      const frame = JSON.parse(bytes.toString());
      id = frame.id;
      if (frame.type === "abort") {
        inflight.get(id)?.abort();
        return;
      }
      if (
        frame.type !== "request" ||
        !config.MODELS.includes(frame.model) ||
        isCodex(frame.model) ||
        inflight.size >= 4
      )
        throw Error("节点拒绝请求");
      const ctrl = new AbortController();
      inflight.set(id, ctrl);
      let lastDraft = 0;
      const result = await models.respond({
        run: {
          model: frame.model,
          effort: frame.effort,
          payer: "team",
          source: frame.source,
          provenance: frame.provenance,
          title: frame.title,
          review: frame.review,
          story: frame.story,
        },
        onText: (text) => {
          if (
            ctrl.signal.aborted ||
            ws.readyState !== WebSocket.OPEN ||
            now() - lastDraft < 400
          )
            return;
          lastDraft = now();
          ws.send(encode({ type: "partial", id, text: text.slice(0, 1500) }));
        },
        messages: frame.messages,
        functions: frame.functions,
        files: [],
        step: () => {},
        signal: ctrl.signal,
      });
      if (ws.readyState === WebSocket.OPEN)
        ws.send(encode({ type: "result", id, result }));
    } catch (e) {
      if (ws.readyState === WebSocket.OPEN)
        ws.send(encode({ type: "error", id, reason: clean(e.message) }));
    } finally {
      inflight.delete(id);
    }
  });
  return ws;
}
