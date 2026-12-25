import { Script } from "node:vm";
import { address, clean, clip, uid } from "./store.js";
import { compile, passes } from "./filters.js";

const checkPattern = new Script('new RegExp(pattern,"i").test(value)');
function matches(pattern, value) {
  if (!pattern) return true;
  if (pattern.length > 256) throw Error("正则最多 256 字");
  return checkPattern.runInNewContext(
    { pattern, value },
    { timeout: 30, contextCodeGeneration: { strings: false, wasm: false } },
  );
}

export function subscribe(e, m, left, filter, prompt) {
  const [source, ...flags] = left.split(/\s+/);
  const home = e.db.get("session", source);
  const local = flags.includes("local");
  const topic = flags.includes("topics");
  const app = flags.includes("app");
  if (
    !home ||
    home.root ||
    home.dm ||
    !prompt ||
    !e.allowed(m.speaker, source) ||
    e.db.get("removed", source) ||
    (topic && !local) ||
    (local && source !== m.chat) ||
    flags.some((x) => !["local", "topics", "app", "regex"].includes(x))
  )
    throw Error(
      "使用 /subscribe 群编号 [local] [topics] [app] [regex] | 条件 | 提示，原群模式需在该群设置",
    );
  const target = local ? { ...home, speaker: m.speaker } : m;
  const prior = e.jobs
    .active(target.sid)
    .find(
      (j) => j.kind === "feed" && j.source === source && !!j.local === local,
    );
  const pattern = flags.includes("regex") ? filter : "";
  matches(pattern, "");
  const match = pattern ? "" : filter;
  const rule = compile(match);
  if (prior)
    return e.db.put("job", prior.id, {
      ...prior,
      match,
      filter: rule,
      pattern,
      topic,
      app,
      speaker: m.speaker,
      paused: false,
      prompt: clip(prompt, 4000),
    });
  return e.jobs.create(target, "feed", prompt, {
    source,
    match,
    pattern,
    topic,
    local,
    app,
  });
}

export function deliverMatch(jobs, j, input, replay = false) {
  const { db } = jobs;
  if (
    j.paused ||
    !j.active ||
    j.source !== input.chat ||
    (input.dm && j.kind === "feed")
  )
    return false;
  if (input.senderType === "app" && !j.app) return false;
  if (
    (j.event && j.event !== input.event) ||
    (!j.event && input.event !== "message")
  )
    return false;
  if (!replay && !passes(j.filter ?? compile(j.match), input)) return false;
  try {
    if (!replay && !matches(j.pattern, input.text || "")) return false;
  } catch {
    db.put("job", j.id, { ...j, paused: true });
    db.log(j.sid, "pattern.timeout", { id: j.id });
    return false;
  }
  if (j.kind === "event" && j.sid !== input.sid) return false;
  const key = j.id + ":" + input.key;
  if (!replay && db.get("delivery", key)) return false;
  let target = {};
  if (j.local) {
    if (!replay && input.mentioned) return false;
    const reply =
      input.parent ||
      input.reference ||
      (input.root && input.root !== input.mid);
    if (reply && (!input.root || !j.topic)) return false;
    target = address(input.chat, input.root || input.mid);
    if (
      !replay &&
      (db.get("session", target.sid) || db.get("feedAnchor", target.sid))
    )
      return false;
  }
  const material = {
    source: input.sid,
    from: input.speaker,
    text: input.text,
    kind: input.kind,
    message: input.mid,
    event: input.event,
  };
  const extra = {
    ...target,
    material,
    files: (input.files || []).map((f) => ({ ...f, mid: input.mid })),
  };
  db.transaction(() => {
    db.put("delivery", key, true);
    if (j.local)
      db.put("feedAnchor", target.sid, { sid: target.sid, job: j.id });
    if (j.kind === "feed") {
      db.put(
        "matched",
        j.id + "/" + input.mid,
        { ...input, sid: input.sid, job: j.id },
        j.id,
      );
      db.run(
        "DELETE FROM objects WHERE category='matched' AND scope=? AND rowid NOT IN (SELECT rowid FROM objects WHERE category='matched' AND scope=? ORDER BY rowid DESC LIMIT 30)",
        j.id,
        j.id,
      );
    }
    jobs.trigger(j, JSON.stringify(material), j.kind === "event", extra);
  });
  return true;
}
export function watchEvent(jobs, m, kind, filter, prompt) {
  if (
    !["message", "emoji", "removeEmoji", "button", "joined"].includes(kind) ||
    !prompt
  )
    throw Error(
      "使用 /listen message、emoji、removeEmoji、button 或 joined | 条件 | 指令",
    );
  return jobs.create(m, "event", prompt, { match: filter, event: kind });
}
export function replay(e, m, id, mid) {
  const j = e.db.get("job", id || "");
  const input = e.db.get("matched", id + "/" + mid);
  if (
    j?.kind !== "feed" ||
    !input ||
    !j.active ||
    (!m.dm && j.sid !== m.sid) ||
    e.db.get("removed", j.source) ||
    !e.allowed(m.speaker, j.source) ||
    !e.allowed(m.speaker, j.chat)
  )
    throw Error("没有可补跑的订阅消息");
  if (!deliverMatch(e.jobs, j, { ...input, key: uid() }, true))
    throw Error("当前订阅已暂停或不接受这类消息");
  return "已补跑消息 " + mid;
}
export function jobState(db, m, key, op, raw, admin) {
  const job = db.get("job", key || "");
  if (!job || job.sid !== m.sid || (!admin && job.speaker !== m.speaker))
    throw Error("不能访问此任务");
  const prior = db.get("watchState", key, {});
  if (!op || op === "get") return JSON.stringify(prior);
  if (!["set", "patch"].includes(op)) throw Error("状态支持 get、set 和 patch");
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    throw Error("请提供 JSON 对象");
  }
  if (!body || Array.isArray(body) || typeof body !== "object")
    throw Error("请提供 JSON 对象");
  const value = op === "patch" ? { ...prior, ...body } : body;
  const encoded = JSON.stringify(value);
  if (encoded.length > 8000 || clean(encoded, 8000) !== encoded)
    throw Error("状态过长或包含敏感信息");
  db.put("watchState", key, value, m.sid);
  return encoded;
}
