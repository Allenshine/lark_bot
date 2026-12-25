import { uid, now, address, clean, clip } from "./store.js";
import { teamModel } from "./plans.js";
import { note } from "./cards.js";

export class ChatDirectory {
  constructor(engine) {
    this.engine = engine;
    this.db = engine.db;
    this.inflight = new Map();
  }
  prepare(m, name, people, { topic = false, copy = false, description } = {}) {
    const previous = this.db.get("creation", m.key);
    if (previous) return previous;
    if (!this.engine.admin(m.speaker)) throw Error("创建新群需要管理员权限");
    const session = this.db.get("session", m.sid);
    if (
      !session ||
      !this.engine.allowed(m.speaker, m.chat) ||
      this.db.get("removed", m.chat)
    )
      throw Error("来源群不可用");
    if (description?.length > 100) throw Error("群描述最长 100 字");
    if (!name?.trim() || name.length > 100 || people.length > 16)
      throw Error("请指定 100 字以内的群名和至多 16 位成员");
    const route = this.db.get("route", m.chat, "main");
    if (
      route !== "main" &&
      !this.engine.models.nodes.get(route)?.models?.length
    )
      throw Error("原会话指定的节点未连接，尚未创建群");
    const choice = teamModel(this.engine, session);
    const row = {
      key: m.key,
      sid: m.sid,
      chat: m.chat,
      creator: m.speaker,
      uuid: uid(),
      name,
      people,
      topic,
      description,
      copy,
      route,
      strict: this.engine.models.route(m.chat).strict,
      selected: choice.model,
      effort: choice.effort,
      phase: "prepared",
      created: now(),
      history: copy ? this.db.get("history", m.sid, []) : undefined,
      summary: copy ? this.db.get("summary", m.sid, "") : undefined,
    };
    this.db.put("creation", row.key, row);
    this.db.log(m.sid, "group.prepare", { uuid: row.uuid, route, copy });
    return row;
  }
  async make(m, name, people, flags) {
    if (this.inflight.has(m.key)) return this.inflight.get(m.key);
    const intent = this.prepare(m, name, people, flags);
    if (intent.creator !== m.speaker || intent.sid !== m.sid)
      throw Error("创建请求与来源不一致");
    const pending = this.commit(intent);
    this.inflight.set(m.key, pending);
    try {
      return await pending;
    } finally {
      this.inflight.delete(m.key);
    }
  }
  async commit(row) {
    if (row.phase === "conflict")
      throw Error("新群已有其他节点归属，未覆盖设置");
    if (!row.target) {
      if (now() - row.created > 60000)
        throw Error("创建请求已过期，请核对已有群后再发起");
      const group = await this.engine.port.chat(
        row.name,
        row.people,
        row.topic,
        row.uuid,
        row.description,
      );
      if (!group?.chat_id || group.chat_id === row.chat)
        throw Error("没有收到有效的新群标识");
      row.target = group.chat_id;
      row.phase = "created";
      this.db.put("creation", row.key, row);
    }
    if (row.phase === "created") this.bind(row);
    if (row.phase === "conflict")
      throw Error("新群已创建，存在路由冲突，未转移原群资料");
    if (row.phase === "bound") await this.notice(row);
    return row;
  }
  bind(row) {
    const db = this.db,
      dest = address(row.target);
    db.transaction(() => {
      const stored = db.get("creation", row.key);
      if (stored.phase !== "created") {
        Object.assign(row, stored);
        return;
      }
      const assigned = db.get("route", row.target);
      if (
        (assigned && assigned !== row.route) ||
        (row.copy && db.get("history", dest.sid, []).length)
      ) {
        row.phase = "conflict";
        db.log(row.sid, "group.conflict", {
          target: row.target,
          expected: row.route,
          assigned,
        });
      } else {
        if (row.route !== "main") {
          db.put("route", dest.chat, row.route);
          db.put("routePolicy", dest.chat, {
            name: row.route,
            strict: !!row.strict,
            generation: 1,
            changed: now(),
          });
        }
        this.engine.session(dest);
        this.engine.update(dest.sid, {
          model:
            row.selected === this.engine.defaultModel()
              ? undefined
              : row.selected,
          effort: row.effort,
          alias: row.name,
          speaker: row.creator,
          seen: now(),
        });
        if (row.copy) {
          db.put("history", dest.sid, row.history);
          db.put("summary", dest.sid, row.summary);
        }
        row.phase = "bound";
        row.bound = now();
        db.put("createdChat", dest.chat, { key: row.key, at: now() });
        db.log(row.sid, "group.bound", {
          target: row.target,
          route: row.route,
        });
      }
      delete row.history;
      delete row.summary;
      db.put("creation", row.key, row);
    });
  }
  async notice(row) {
    try {
      const text = [
        "模型　" + row.selected,
        "节点　" + row.route,
        row.copy ? "已带入原会话的文字上下文。" : "发送 /help 查看使用方法。",
      ].join("\n");
      await this.engine.delivery.send(
        address(row.target),
        "interactive",
        note("新群已就绪", text),
        "intro/" + row.uuid,
      );
      row.phase = "ready";
      delete row.noticeError;
    } catch (err) {
      row.noticeError = clean(err.message);
      row.failedAt = now();
      this.db.log(row.sid, "group.notice.failed", {
        target: row.target,
        reason: clip(row.noticeError),
      });
    }
    this.db.put("creation", row.key, row);
  }
  async reconcile() {
    for (const row of this.db.list("creation", null, -1)) {
      if (
        !["created", "bound"].includes(row.phase) ||
        !row.target ||
        this.inflight.has(row.key) ||
        this.db.get("removed", row.target)
      )
        continue;
      if (row.failedAt && row.failedAt > now() - 300000) continue;
      if (
        !this.engine.admin(row.creator) ||
        !this.engine.allowed(row.creator, row.chat)
      )
        continue;
      const pending = this.commit(row);
      this.inflight.set(row.key, pending);
      try {
        await pending;
      } catch (err) {
        this.db.log(row.sid, "group.reconcile.error", {
          reason: clean(err.message),
        });
      } finally {
        this.inflight.delete(row.key);
      }
    }
  }
}
