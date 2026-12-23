import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { address, now, hash, uid, clip, clean } from "./store.js";
import { card } from "./cards.js";
import { allow } from "./message.js";
import { formatTime } from "./jobs.js";

class Problem extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
function requireThat(ok, status, code, message) {
  if (!ok) throw new Problem(status, code, message);
}
const missing = () => new Problem(404, "NOT_FOUND", "目标不存在或已过期");
const bounded = (s, def, max = 100) =>
  s === null ? def : Math.max(0, Math.min(max, Math.floor(Number(s) || 0)));
const iso = (at) => new Date(at).toISOString();

export function grant(db, user, { chats, write = false, hours = 24 } = {}) {
  if (
    !/^[\w-]{1,100}$/.test(user) ||
    !Array.isArray(chats) ||
    !chats.length ||
    !chats.every((c) => /^[\w-]{1,100}$/.test(c)) ||
    !Number.isInteger(hours) ||
    hours < 1 ||
    hours > 720
  )
    throw Error("请指定有效的用户、群列表和 1 到 720 小时的有效期");
  const token = randomBytes(32).toString("base64url");
  db.put("delegation", hash(token), {
    user,
    chats,
    write: write === true,
    expires: now() + 3600000 * hours,
  });
  return token;
}
export function revoke(db, token) {
  return db.delete("delegation", hash(token));
}

function identify(db, req) {
  const secret = /^Bearer ([\w-]{43})$/.exec(
    req.headers.authorization || "",
  )?.[1];
  const auth = secret && db.get("delegation", hash(secret));
  requireThat(
    auth && auth.expires > now(),
    401,
    "UNAUTHORIZED",
    "访问令牌已过期或无效",
  );
  requireThat(!req.headers.origin, 403, "ORIGIN", "仅支持本机客户端");
  return auth;
}

export class BotApi {
  constructor(engine) {
    this.e = engine;
    this.db = engine.db;
    this.pending = new Map();
  }
  async handle(req, url, read, reply) {
    let user = "",
      status = 200;
    const start = now();
    try {
      const identity = identify(this.db, req);
      user = identity.user;
      const write = req.method === "POST";
      requireThat(
        write || req.method === "GET",
        405,
        "METHOD",
        "不支持此请求方法",
      );
      if (write) requireThat(identity.write, 403, "READ_ONLY", "当前令牌只读");
      const path = url.pathname
        .slice("/api/bot/".length)
        .split("/")
        .map(decodeURIComponent);
      const body = write ? await read(req) : null;
      const out = await this.route(
        identity,
        path,
        url.searchParams,
        body,
        write,
      );
      status = write ? 202 : 200;
      reply(status, out);
    } catch (err) {
      status = err.status || 400;
      reply(status, {
        error: err.code || "BAD_REQUEST",
        message: clean(err.message),
      });
    } finally {
      this.db.log("", "api.request", {
        user,
        method: req.method,
        status,
        duration: now() - start,
      });
    }
  }
  async access(identity, chat) {
    const { user, chats } = identity;
    if (
      !chats.includes(chat) ||
      !this.e.allowed(user, chat) ||
      this.db.get("removed", chat)
    )
      throw missing();
    let ok;
    try {
      ok = await this.e.port.includesMember(chat, user);
    } catch {
      throw new Problem(503, "UNVERIFIED", "无法确认群成员身份");
    }
    requireThat(ok, 403, "NOT_MEMBER", "仅限当前会话成员");
  }
  async route(identity, [what, key, view, ref, ...extra], q, body, write) {
    if (extra.length) throw missing();
    const { user } = identity;
    if (!write && what === "me" && !key)
      return {
        open_id: user,
        write: identity.write,
        expires: iso(identity.expires),
      };
    if (!write && what === "chats" && !key) {
      const query = (q.get("query") || "").toLowerCase();
      const chats = [];
      for (const chat of identity.chats) {
        if (chats.length === 20) break;
        const s = this.db.get("session", chat) || this.sessions(chat, 0, 1)[0];
        if (!s || !(s.name || chat).toLowerCase().includes(query)) continue;
        try {
          await this.access(identity, chat);
        } catch {
          continue;
        }
        chats.push({ chatId: chat, name: s.name || chat });
      }
      return { chats };
    }
    if (!key || !["chats", "conversations"].includes(what)) throw missing();
    const match = /^([\w-]+)(?:[/:]([\w-]+))?$/.exec(key);
    if (!match) throw missing();
    const [, chat, root] = match;
    await this.access(identity, chat);
    if (what === "chats") {
      if (root || ref) throw missing();
      if (!write && view === "conversations")
        return {
          conversations: this.sessions(
            chat,
            bounded(q.get("offset"), 0, 100000),
            bounded(q.get("limit"), 20),
          ),
        };
      if (write && view === "topics")
        return this.send({ ...address(chat), dm: false }, user, body, true);
      throw missing();
    }
    const session = this.db.get("session", address(chat, root).sid);
    if (!session || session.chat !== chat) throw missing();
    if (write) {
      if (view !== "messages" || ref) throw missing();
      return this.send(session, user, body, false);
    }
    return this.inspect(session, view, ref, q, identity);
  }
  sessions(chat, offset, limit) {
    return this.db
      .rows(
        "SELECT body FROM objects WHERE category='session' AND json_extract(body,'$.chat')=? ORDER BY updated DESC LIMIT ? OFFSET ?",
        chat,
        limit,
        offset,
      )
      .map((r) => {
        const s = JSON.parse(r.body);
        return {
          conversationId: s.sid,
          name: s.name,
          chat: s.chat,
          root: s.root,
          updatedAt: s.seen,
        };
      });
  }
  activity(sid) {
    const jobs = this.e.jobs.active(sid);
    const slot = this.e.runtime.running.get(sid);
    const queue = this.db.first(
      "SELECT count(*) n FROM queue WHERE sid=? AND state IN ('pending','active')",
      sid,
    );
    return {
      isActive: !!slot || queue.n > 0,
      pendingWork: {
        subagents:
          (slot?.run.activeChildren || 0) +
          this.e.work
            .status(sid)
            .flatMap((x) => x.branches)
            .filter((b) => ["pending", "running"].includes(b.state)).length,
        sleeps: jobs.some((j) => j.kind === "clock"),
        watches: jobs.filter((j) =>
          ["watch", "doc", "event", "feed"].includes(j.kind),
        ).length,
        reviews: jobs.filter((j) => j.kind === "review").length,
        scheduled: jobs.filter((j) => j.kind === "cron").length,
      },
    };
  }
  async replies(session, q, identity) {
    const { sid } = session;
    const after = q.has("after") ? Date.parse(q.get("after")) : now();
    requireThat(
      Number.isFinite(after),
      400,
      "INVALID_TIME",
      "请使用 ISO 日期时间",
    );
    const deadline = now() + 1000 * bounded(q.get("wait"), 0, 25);
    do {
      const replies = this.db
        .rows(
          "SELECT at,payload FROM journal WHERE sid=? AND event='reply' AND at>? ORDER BY seq LIMIT 20",
          sid,
          after,
        )
        .map((v) => ({ ts: iso(v.at), text: JSON.parse(v.payload).text }));
      const current = this.activity(sid);
      const isReplied = replies.length > 0 && !current.isActive;
      if (isReplied || now() >= deadline) {
        requireThat(identity.expires > now(), 401, "EXPIRED", "令牌已过期");
        return { ...current, after: iso(after), replies, isReplied };
      }
      await delay(160);
    } while (true);
  }
  inspect(session, view, ref, q, identity) {
    const { sid } = session;
    if (view === "replies" && !ref) return this.replies(session, q, identity);
    if (view === "messages" && ref) {
      const item = this.db.get("proxy", ref);
      if (!item || item.sid !== sid) throw missing();
      const record = this.db.first(
        "SELECT body FROM objects WHERE category='run' AND scope=? AND EXISTS(SELECT 1 FROM json_each(body,'$.keys') AS k WHERE k.value=?) ORDER BY updated DESC LIMIT 1",
        sid,
        item.key,
      );
      const r = record && JSON.parse(record.body);
      return {
        ...item,
        state: r?.end ? "completed" : r ? "running" : "accepted",
        status: r?.state,
        completedAt: r?.end && iso(r.end),
        replies:
          r?.answer && r.state === "done"
            ? [{ ts: iso(r.end || now()), text: r.answer }]
            : [],
        ...this.activity(sid),
      };
    }
    if (view === "commands" && ref) {
      const command = this.db.get("command", ref);
      if (!command || command.sid !== sid || command.owner !== identity.user)
        throw missing();
      const stream = q.get("stream") === "stderr" ? "stderr" : "stdout";
      const text = Array.from(command[stream] || "");
      const offset = bounded(q.get("offset"), 0, 10000000),
        limit = bounded(q.get("limit"), 65536, 1048576);
      return {
        id: ref,
        script: command.script,
        exitCode: command.exitCode,
        started: command.started,
        ended: command.ended,
        stream,
        output: text.slice(offset, offset + limit).join(""),
        nextOffset: offset + limit < text.length ? offset + limit : null,
      };
    }
    if (view === "records" && ref) {
      const row = this.db.first(
        "SELECT * FROM journal WHERE sid=? AND seq=?",
        sid,
        ref,
      );
      if (!row) throw missing();
      const hashValue = hash(row.payload);
      requireThat(
        !q.has("hash") || q.get("hash") === hashValue,
        409,
        "CHANGED",
        "记录发生变化",
      );
      const offset = bounded(q.get("offset"), 0, 10000000);
      const text = Array.from(row.payload);
      return {
        recordId: row.seq,
        hash: hashValue,
        text: text.slice(offset, offset + 32000).join(""),
        nextOffset: offset + 32000 < text.length ? offset + 32000 : null,
      };
    }
    if (ref) throw missing();
    if (!view) {
      const runs = this.db
        .list("run", sid, 20)
        .filter((r) => r.start > Number(q.get("after") || 0));
      return {
        conversationId: sid,
        ...this.activity(sid),
        rounds: runs.map(
          ({ id, start, end, state, title, error, model, tokens }) => ({
            id,
            start,
            end,
            state,
            title,
            error,
            model,
            tokens,
          }),
        ),
        nextAfter: runs[0]?.start,
      };
    }
    if (!["messages", "records"].includes(view)) throw missing();
    const visible =
      view === "messages"
        ? "AND event IN ('input','reply','finish','history.compact')"
        : "";
    const limit = Math.max(1, bounded(q.get("limit"), 20));
    const rows = this.db.rows(
      "SELECT * FROM journal WHERE sid=? AND seq<? AND instr(lower(payload),lower(?))>0 " +
        visible +
        " ORDER BY seq DESC LIMIT ?",
      sid,
      Number(q.get("cursor") || Number.MAX_SAFE_INTEGER),
      q.get("query") || "",
      limit + 1,
    );
    const page = rows.slice(0, limit).reverse();
    return {
      items: page.map(({ seq, at, run, event, payload }) => ({
        recordId: seq,
        ts: iso(at),
        run,
        event,
        content: view === "records" ? clip(payload, 1000) : JSON.parse(payload),
      })),
      nextCursor: rows.length > limit ? page[0]?.seq : null,
    };
  }
  async send(session, user, data, newTopic) {
    requireThat(
      typeof data?.text === "string" && data.text.trim(),
      400,
      "EMPTY",
      "请输入代发内容",
    );
    requireThat(
      !data.text.trimStart().startsWith("/"),
      400,
      "COMMAND",
      "请在飞书内直接使用指令",
    );
    const requestId = data.idempotencyKey ?? uid();
    requireThat(
      typeof requestId === "string" &&
        requestId.length > 0 &&
        requestId.length <= 200,
      400,
      "INVALID_KEY",
      "无效的请求编号",
    );
    const target = JSON.stringify([user, session.sid, newTopic, requestId]);
    const key = hash(target);
    const previous = this.db.get("accepted", key);
    if (previous && previous.expires > now()) {
      requireThat(
        previous.digest === hash(data.text),
        409,
        "MISMATCH",
        "同一编号下内容已变化",
      );
      return this.db.get("proxy", previous.mid);
    }
    if (this.pending.has(key)) {
      const current = this.pending.get(key);
      requireThat(
        current.digest === hash(data.text),
        409,
        "MISMATCH",
        "同一编号下内容已变化",
      );
      return current.job;
    }
    const job = this.submit(session, user, data.text, newTopic, key);
    this.pending.set(key, { job, digest: hash(data.text) });
    try {
      return await job;
    } finally {
      this.pending.delete(key);
    }
  }
  async submit(session, user, text, newTopic, key) {
    const { e, db } = this;
    const target = { ...session, speaker: user, mentioned: true };
    if (!session.dm) {
      const members = await e.port.members(session.chat);
      requireThat(
        allow(target, members, (u) => e.admin(u)) === "accept",
        403,
        "RESTRICTED",
        "此群暂不可用",
      );
      requireThat(
        !members.topic || session.root || newTopic,
        409,
        "TOPIC_CHAT",
        "请先创建话题",
      );
    } else requireThat(!newTopic, 409, "DIRECT", "私聊无法创建群话题");
    const title = "代发消息 · " + formatTime(now(), e.config.TIME_ZONE);
    const safe = text.replaceAll("<", "‹").replaceAll(">", "›");
    const elements = [
      {
        tag: "markdown",
        content: "<at id=" + user + "></at> 通过本机客户端发送",
      },
      { tag: "hr" },
      { tag: "markdown", content: safe },
    ];
    requireThat(
      Buffer.byteLength(JSON.stringify(elements)) < 27500,
      413,
      "MESSAGE_TOO_LARGE",
      "消息过长",
    );
    const frame = card(title, "grey", elements);
    const mid = await e.delivery.send(
      session,
      "interactive",
      frame,
      "proxy/" + key + "/" + Math.floor(now() / 3600000),
    );
    const dest = newTopic
      ? address(session.chat, mid)
      : address(session.chat, session.root);
    const input = {
      ...dest,
      dm: !!session.dm,
      speaker: user,
      people: [],
      files: [],
      source: "api",
      provenance: "api",
      key: "api:" + mid,
      mid,
      time: now(),
      text,
    };
    const record = {
      ...dest,
      messageId: mid,
      createdAt: iso(now()),
      speaker: user,
      key: input.key,
      state: "accepted",
    };
    db.transaction(() => {
      e.session(input);
      e.update(dest.sid, { seen: now(), speaker: user });
      db.put("proxy", mid, record);
      db.put("accepted", key, {
        mid,
        expires: now() + 3600000,
        digest: hash(text),
      });
      db.put("incoming", mid, input);
      db.enqueue(input);
    });
    if (!e.runtime.steer(input)) e.pump();
    return record;
  }
}
