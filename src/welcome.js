import { z } from "zod";
import { passes, compile } from "./filters.js";
import { wake, interval } from "./jobs.js";
import { now, clip, uid, address } from "./store.js";
import { welcome } from "./cards.js";

const ruleName = z.string().regex(/^[\p{L}0-9_-]{1,40}$/u);
const fields = new Set(["name", "description", "operator", "chat", "topic"]);
function parse(input) {
  const [header, json, ...parts] = input.split("|").map((x) => x.trim());
  const [, id, delay, rank] = header.split(/\s+/);
  const prompt = parts.join("|").trim();
  const priority = Number(rank || 0);
  if (
    !ruleName.safeParse(id).success ||
    !prompt ||
    prompt.length > 3000 ||
    !Number.isInteger(priority) ||
    priority < 0 ||
    priority > 99 ||
    !json?.startsWith("{")
  )
    throw Error("使用 /onboard add 规则名 10s 10 | JSON 条件 | 要执行的任务");
  const wait = delay === "0" ? 0 : interval(delay);
  if (wait > 86400000) throw Error("等待时间不能超过一天");
  const filter = compile(json);
  if (
    Object.values(filter)
      .flat()
      .some((x) => !fields.has(x.path))
  )
    throw Error("入群规则支持 name、description、operator、chat、topic");
  return { id, priority, filter, prompt, wait };
}
function current(db) {
  return db
    .list("entryRule", null, -1)
    .sort(
      (a, b) =>
        b.priority - a.priority ||
        a.created - b.created ||
        a.id.localeCompare(b.id),
    );
}
function summary(row) {
  return [
    row.id,
    row.enabled ? "启用" : "暂停",
    "优先级 " + row.priority,
    row.wait / 1000 + " 秒",
    clip(row.prompt, 80),
  ].join(" · ");
}
export class WelcomeDesk {
  constructor(engine) {
    this.e = engine;
    this.db = engine.db;
  }
  async command(m, arg, reply) {
    const { db } = this;
    if (!this.e.admin(m.speaker)) throw Error("需要管理员权限");
    const [action, key] = arg.split(/\s+/);
    if (action === "rerun") {
      const chat = key || m.chat;
      const session = db.get("session", chat);
      if (
        !session ||
        session.dm ||
        session.root ||
        (!m.dm && m.chat !== chat) ||
        !this.e.allowed(m.speaker, chat) ||
        db.get("quiet", chat) ||
        db.get("removed", chat)
      )
        throw Error("请选择已接入且未静默的群");
      await this.join(chat, m.speaker, {}, true);
      return reply("已重新执行入群流程");
    }
    if (action === "off") {
      db.delete("onboard", "global");
      db.delete("entryOwner", "global");
      return reply("已关闭默认动作，独立规则仍按各自状态运行。");
    }
    if (
      !["", "add", "show", "list", "pause", "resume", "remove"].includes(action)
    ) {
      db.put("onboard", "global", clip(arg, 3000));
      db.put("entryOwner", "global", m.speaker);
      return reply("入群动作已更新");
    }
    if (!m.dm) throw Error("请在管理员私聊中管理入群规则");
    if (!action || action === "list") {
      const rows = current(db).map(summary);
      const fallback = db.get("onboard", "global");
      return reply(
        [...rows, "默认动作 · " + (fallback || "发送欢迎卡")].join("\n"),
      );
    }
    const row = db.get("entryRule", key || "");
    if (action === "add") {
      const spec = parse(arg);
      if (row) throw Error("已存在同名规则，请先移除");
      if (current(db).length >= 100) throw Error("入群规则已达到 100 条");
      const saved = db.put("entryRule", spec.id, {
        ...spec,
        owner: m.speaker,
        created: now(),
        enabled: true,
        nonce: uid(),
      });
      return reply("已登记 " + summary(saved));
    }
    if (!row) throw Error("没有这个入群规则");
    if (action === "show")
      return reply(
        summary(row) + "\n" + JSON.stringify(row.filter) + "\n" + row.prompt,
      );
    if (action === "remove") db.delete("entryRule", key);
    else
      db.put("entryRule", key, {
        ...row,
        enabled: action === "resume",
        nonce: uid(),
      });
    db.log(m.sid, "onboard." + action, { key, actor: m.speaker });
    return reply("规则状态已更新");
  }
  async join(chat, operator, info, manual = false) {
    const { db, e } = this;
    const saved = db.get("joinAttempt", chat);
    if (!manual && saved && saved.at > now() - 5 * 60000) return;
    const target = address(chat);
    const ticket = { id: uid(), at: now(), chat };
    const rules = current(db).filter(
      (x) => x.enabled && e.admin(x.owner) && e.allowed(x.owner, chat),
    );
    const details = rules.length
      ? await e.delivery.soft(chat, () => e.port.members(chat))
      : null;
    const fields = {
      chat,
      operator,
      name: details?.title || info.name,
      topic: details?.topic,
      description: details?.description,
    };
    for (const key of Object.keys(fields))
      if (fields[key] === undefined) delete fields[key];
    const selected = rules.find((x) => passes(x.filter, fields));
    const owner = selected?.owner || db.get("entryOwner", "global") || operator;
    const prompt = selected?.prompt || db.get("onboard", "global");
    e.session(target);
    if (details?.title) e.update(chat, { name: details.title });
    if (prompt && e.allowed(owner, chat) && e.admin(owner)) {
      const item = wake(
        { ...target, speaker: owner },
        "onboard",
        prompt,
        "welcome:" + ticket.id,
        {
          rule: selected?.id,
          revision: selected?.nonce || prompt,
          join: ticket.id,
          material: { chat, name: fields.name, operator },
        },
      );
      const due = ticket.at + (selected?.wait || 0);
      db.transaction(() => {
        db.put("joinAttempt", chat, ticket);
        db.enqueue(item, due);
        db.log(chat, "onboard.queued", { rule: selected?.id, owner, due });
      });
      e.pump();
    } else {
      await e.delivery.send(
        target,
        "interactive",
        welcome(),
        "join:" +
          chat +
          ":" +
          (manual ? ticket.id : Math.floor(ticket.at / 300000)),
      );
      db.put("joinAttempt", chat, ticket);
    }
  }
  valid(input) {
    if (!input.join) return true;
    const { db, e } = this;
    if (
      db.get("joinAttempt", input.chat)?.id !== input.join ||
      db.get("quiet", input.chat) ||
      !e.admin(input.speaker)
    )
      return false;
    if (!input.rule) return db.get("onboard", "global") === input.revision;
    const row = db.get("entryRule", input.rule);
    return (
      row?.enabled &&
      row.owner === input.speaker &&
      row.nonce === input.revision
    );
  }
  leave(chat) {
    this.db.delete("joinAttempt", chat);
    this.db.run(
      "UPDATE queue SET state='cancelled',stamp=? WHERE sid=? AND state='pending' AND json_extract(body,'$.source')='onboard'",
      now(),
      chat,
    );
  }
}
