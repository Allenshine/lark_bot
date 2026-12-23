import { teamModel } from "./plans.js";
import { revisions, compare } from "./knowledge-history.js";
import { events, runDetails, healthReport } from "./inspection.js";
import { redeem, signedIn } from "./console-access.js";
import { rollup } from "./insights.js";
import { BotApi } from "./bot-api.js";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { WebSocketServer } from "ws";
import { uid, now, clean, clip } from "./store.js";
import { wake } from "./jobs.js";

const assets = new Map([
  ["/", ["index.html", "text/html"]],
  ["/reader.js", ["reader.js", "text/javascript"]],
  ["/inspection.js", ["inspection.js", "text/javascript"]],
  ["/index.js", ["index.js", "text/javascript"]],
  ["/style.css", ["style.css", "text/css"]],
]);
const same = (value, expected) =>
  !!value &&
  !!expected &&
  Buffer.byteLength(value) === Buffer.byteLength(expected) &&
  timingSafeEqual(Buffer.from(value), Buffer.from(expected));
async function body(req) {
  let size = 0;
  const parts = [];
  for await (const b of req) {
    size += b.length;
    if (size > 262144) throw Error("请求过大");
    parts.push(b);
  }
  return JSON.parse(Buffer.concat(parts).toString() || "{}");
}
function auth(req, token) {
  return !!token && same(req.headers.authorization, "Bearer " + token);
}
function reply(res, status, data, type) {
  res.writeHead(status, {
    "content-type": (type || "application/json") + "; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "content-security-policy":
      "default-src 'self'; frame-ancestors 'none'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'",
  });
  res.end(type ? data : JSON.stringify(data));
}
function state(e, sid) {
  const { db, config } = e;
  const sessions = db
    .list("session", null, 120)
    .map((s) => ({ ...s, ...teamModel(e, s) }));
  const runs = db.list("run", sid || null, 100);
  const queue = db.rows("SELECT state,count(*) n FROM queue GROUP BY state");
  return {
    demo: config.demo,
    local: config.local,
    nodes: e.models.status(),
    now: now(),
    sessions,
    runs,
    queue,
    models: config.MODELS,
    jobs: e.jobs.active(sid || undefined),
    background: e.work.status(sid || undefined),
    usage: db.totals(sid ? { sid } : {}),
    stories: db.list("story", sid || null, 60).map(({ base, ...s }) => s),
    proposals: db.list("proposal", sid || null, 60).map(({ text, ...p }) => p),
    sources: db.list("source", sid || null, 60),
    panels: db.list("panel", sid || null, 60),
    pages: (sid ? e.library.list(sid) : db.list("page", null, 120))
      .slice(0, 120)
      .map(({ text, ...page }) => ({ ...page, preview: clip(text, 260) })),
    rooms: Array.from(e.rooms.rooms, ([sid, r]) => ({
      sid,
      manual: r.manual,
      last: r.last,
    })),
    chat: config.demo
      ? db.list("demo", sid || null, 120).sort((a, b) => a.at - b.at)
      : [],
    trace: db.trace({ sid: sid || null, limit: 100 }),
    dead: db.list("dead").length,
    ws: config.demo
      ? "demo"
      : e.port.socket?.getConnectionStatus?.().state || "starting",
  };
}
export async function simulate(e, item) {
  const {
    speaker = "owner",
    text,
    chat = "studio",
    root = "",
    type = "message",
    mid,
    value,
  } = item;
  if (!e.config.demo) throw Error("仅演示环境可用");
  if (type === "button")
    return {
      ok: await e.click({
        context: { open_chat_id: chat, open_message_id: mid },
        operator: { open_id: speaker },
        action: { value },
      }),
    };
  if (type === "emoji") {
    await e.reaction({
      message_id: mid,
      user_id: { open_id: speaker },
      reaction_type: { emoji_type: item.emoji || "OK" },
    });
    return { ok: true };
  }
  if (!text?.trim()) throw Error("请输入消息");
  const group = chat !== "private";
  const mention = group && item.mention !== false;
  const m = {
    sender: { sender_type: "user", sender_id: { open_id: speaker } },
    message: {
      chat_id: chat,
      chat_type: group ? "group" : "p2p",
      message_id: uid(),
      message_type: "text",
      thread_id: root ? "thread_" + root : "",
      root_id: root,
      parent_id: item.parent,
      mentions: mention ? [{ key: "@_bot", id: { open_id: e.port.bot } }] : [],
      content: JSON.stringify({
        text: (mention ? "@_bot " : "") + clip(text, 4000),
      }),
    },
  };
  return { status: await e.message(m) };
}
async function action(e, path, data) {
  const { db } = e;
  if (path === "/api/demo") return simulate(e, data);
  if (path === "/api/replay") {
    const envelope = db.get("dead", data.key);
    if (!envelope) throw Error("未找到异常事件");
    db.delete("dead", data.key);
    e.receive(envelope.type, envelope.data);
    return { ok: true };
  }
  const s = db.get("session", data.sid || "");
  if (!s) throw Error("请先选择已存在的会话");
  switch (path) {
    case "/api/clear":
      return { cancelled: await e.clear(s.sid, "console") };
    case "/api/cancel-batch": {
      const batch = db.get("batch", data.id);
      if (!batch || batch.sid !== s.sid || !e.work.cancel(batch, data.id))
        throw Error("任务已结束或不存在");
      return { ok: true };
    }
    case "/api/schedule":
      return e.jobs.schedule(s, data.id, data.action, data.value || "", true);
    case "/api/cancel":
      return e.jobs.cancel(s.sid, data.id, null, true);
    case "/api/stop":
      return { ok: e.runtime.interrupt(s.sid) };
    case "/api/wake": {
      if (!s.speaker || !data.text?.trim())
        throw Error("需要有效发言人和唤醒提示");
      return {
        ok: e.enqueue(wake(s, "api", clip(data.text, 6000), data.key || uid())),
      };
    }
    case "/api/browser": {
      const ret = await e.rooms.control(s.sid, data);
      if (ret.released)
        e.enqueue(
          wake(s, "browser", "用户已交回页面控制权，继续未完成的任务。"),
        );
      return ret;
    }
    case "/api/knowledge":
      return e.library.save(s.sid, "console", data.name, data.text);
    case "/api/retry": {
      const r = db.get("run", data.id);
      if (!r || r.sid !== s.sid || !["failed", "stopped"].includes(r.state))
        throw Error("当前任务不可恢复");
      return { ok: e.retry(r) };
    }
    default:
      throw Error("未知操作");
  }
}
export function consoleServer(e) {
  const { config, db } = e;
  const secret = config.CONTROL_TOKEN || randomBytes(32).toString("hex");
  const clients = new WebSocketServer({ noServer: true, maxPayload: 262144 });
  const botApi = new BotApi(e);
  const server = createServer(async (req, res) => {
    try {
      const local = "127.0.0.1:" + server.address().port;
      if (req.headers.host !== local)
        return reply(res, 403, { error: "仅限本机访问" });
      const parsed = new URL(req.url, "http://" + local);
      const { pathname: path, searchParams: q } = parsed;
      if (req.method === "GET" && assets.has(path)) {
        const [name, type] = assets.get(path);
        return reply(
          res,
          200,
          await readFile(new URL("../web/" + name, import.meta.url)),
          type,
        );
      }
      if (path === "/health" && req.method === "GET")
        return reply(res, 200, {
          ok: true,
          mode: config.demo ? "demo" : "live",
          active: e.pending.size,
          ws: config.demo
            ? "demo"
            : e.port.socket?.getConnectionStatus?.().state || "starting",
        });
      const hook = /^\/events\/([\w-]{1,64})$/.exec(path);
      if (hook && req.method === "POST" && auth(req, config.HOOK_TOKEN)) {
        const result = e.jobs.webhook(
          hook[1],
          await body(req),
          req.headers["idempotency-key"],
        );
        for (const client of clients.clients)
          if (client.slug === hook[1] && client.readyState === 1 && result.key)
            client.send(JSON.stringify(db.get("hook", result.key)));
        return reply(res, 202, result);
      }
      if (req.headers.origin && req.headers.origin !== "http://" + local)
        return reply(res, 403, { error: "来源不匹配" });
      if (path.startsWith("/api/bot/"))
        return await botApi.handle(req, parsed, body, (code, data) =>
          reply(res, code, data),
        );
      if (
        path === "/api/ops/exchange" &&
        req.method === "POST" &&
        req.headers["content-type"]?.startsWith("application/json")
      ) {
        const result = redeem(e, (await body(req)).code);
        return result
          ? reply(res, 200, result)
          : reply(res, 401, { error: "登录码无效或已过期" });
      }
      const operator = signedIn(e, req);
      const root = auth(req, secret);
      const identity = root || !!operator;

      const dataRoute =
        /^\/api\/db\/([A-Za-z][\w-]{0,47})(?:\/(exec|token))?$/.exec(path);
      if (dataRoute) {
        const [, name, method] = dataRoute;
        const token = /^Bearer ([\w-]{43})$/.exec(
          req.headers.authorization || "",
        )?.[1];
        if (
          req.headers.origin ||
          (!identity && !e.databases.authorized(name, token))
        )
          return reply(res, 401, { error: "需要有效的数据库令牌" });
        const row = e.databases.find(name);
        if (root && req.method === "POST" && method === "token") {
          const input = await body(req);
          const result = e.databases.rotate(
            { sid: row.sid, speaker: config.ADMIN_IDS[0] },
            name,
            input.revoke === true,
          );
          return reply(res, 200, { token: result });
        }
        if (!method && req.method === "GET")
          return reply(res, 200, e.databases.info(row));
        if (method === "exec" && req.method === "POST") {
          const input = await body(req);
          return reply(
            res,
            200,
            await e.databases.exec(
              row.sid,
              name,
              input.sql,
              input.params,
              identity ? undefined : token,
            ),
          );
        }
        return reply(res, 405, { error: "无效请求" });
      }
      if (path === "/api/ops/check" && req.method === "POST") {
        if (!root || req.headers.origin)
          return reply(res, 403, { error: "仅限本地主口令" });
        const payload = await body(req);
        if (
          payload.target !== "single-configured-admin" ||
          Object.keys(payload).length !== 1
        )
          return reply(res, 400, { error: "仅支持初始管理员本人" });
        return reply(res, 200, await e.checks.selfTest());
      }
      if (path === "/api/ops/databases" && req.method === "GET" && identity)
        return reply(res, 200, e.databases.list(null));
      const publicDemo =
        config.demo &&
        !config.CONTROL_TOKEN &&
        req.headers["x-foreman"] === "demo";
      if (!identity && !publicDemo)
        return reply(res, 401, {
          error: "请检查 CONTROL_TOKEN 或本机 control.key",
        });
      if (req.method === "GET") {
        const sid = q.get("sid") || null;
        if (path === "/api/events")
          return reply(res, 200, events(db, Object.fromEntries(q)));
        if (path === "/api/execution")
          return reply(res, 200, runDetails(e, sid, q.get("run")));
        if (path === "/api/service") return reply(res, 200, healthReport(e));
        if (path === "/api/ops/diagnostics")
          return reply(res, 200, e.checks.snapshot());
        if (path === "/api/stats")
          return reply(res, 200, rollup(e, sid, Number(q.get("days") || 7)));
        if (path === "/api/state") return reply(res, 200, state(e, sid));
        if (path === "/api/trace")
          return reply(
            res,
            200,
            db.trace({
              sid,
              run: q.get("run"),
              q: q.get("q") || "",
              limit: 500,
            }),
          );
        if (path === "/api/revisions")
          return reply(res, 200, revisions(e.library, sid, q.get("key")));
        if (path === "/api/diff")
          return reply(
            res,
            200,
            compare(e.library, sid, q.get("key"), q.get("from"), q.get("to")),
          );
        if (path === "/api/search")
          return reply(res, 200, e.library.search(sid, q.get("q") || "", 24));
        if (path === "/api/page")
          return reply(
            res,
            200,
            e.library.read(sid, q.get("key"), q.get("version")),
          );
        if (path === "/api/dead")
          return reply(
            res,
            200,
            db
              .list("dead")
              .map(({ type, key, errors }) => ({ type, key, errors })),
          );
        if (path === "/api/export")
          return reply(res, 200, db.trace({ sid, limit: 5000 }));
      }
      if (
        req.method === "POST" &&
        req.headers["content-type"]?.startsWith("application/json")
      ) {
        const request = await body(req);
        if (operator) {
          if (signedIn(e, req) !== operator)
            return reply(res, 401, { error: "登录已失效" });
          db.log(request.sid || "", "console.action", { operator, path });
        }
        return reply(res, 200, await action(e, path, request));
      }
      reply(res, 404, { error: "接口不存在" });
    } catch (err) {
      reply(res, 400, { error: clean(err.message) });
    }
  });
  server.on("upgrade", (req, socket, head) => {
    if (req.url.startsWith("/worker/"))
      return e.models.upgrade(req, socket, head);
    const slug = /^\/stream\/([\w-]{1,64})$/.exec(req.url)?.[1];
    if (
      !slug ||
      !auth(req, config.HOOK_TOKEN) ||
      req.headers.origin ||
      req.headers.host !== "127.0.0.1:" + server.address().port
    )
      return socket.destroy();
    clients.handleUpgrade(req, socket, head, (ws) => {
      ws.slug = slug;
      ws.on("error", () => ws.terminate());
      ws.on("message", (bytes) => {
        try {
          const value = JSON.parse(bytes.toString());
          ws.send(
            JSON.stringify(e.jobs.webhook(slug, value, value.id || uid())),
          );
        } catch {
          ws.close(1007);
        }
      });
    });
  });
  return {
    server,
    secret,
    async listen() {
      await new Promise((ok, fail) => {
        server.once("error", fail);
        server.listen(config.PORT, "127.0.0.1", ok);
      });
      return "http://127.0.0.1:" + server.address().port;
    },
    async close() {
      for (const ws of clients.clients) ws.terminate();
      clients.close();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
