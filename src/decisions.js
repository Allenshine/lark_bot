import { now, uid, clip } from "./store.js";
import { wake } from "./jobs.js";

export function requirements(panel) {
  const participants = panel.people || [];
  const count =
    panel.threshold === "any"
      ? 1
      : !panel.threshold || panel.threshold === "all"
        ? participants.length
        : Number(panel.threshold);
  if (
    !participants.length ||
    participants.length > 16 ||
    !Number.isInteger(count) ||
    count < 1 ||
    count > participants.length
  )
    throw Error("确认门槛必须介于 1 和实际参与人数之间");
  const collected = participants.filter((who) => panel.votes[who]).length;
  return { count, collected, ready: collected >= count };
}
export function acceptSeat(panel, who, key) {
  const seat =
    key === "ack" || key === "ack:" + who
      ? who
      : key.startsWith("proxy:") && panel.proxy === who
        ? key.slice(6)
        : null;
  if (!seat || !panel.people.includes(seat) || panel.votes[seat]) return false;
  panel.votes[seat] = who;
  panel.signedAt ??= {};
  panel.signedAt[seat] = now();
  if (requirements(panel).ready) panel.state = "done";
  return true;
}
export function completion(panel) {
  const { count } = requirements(panel);
  const records = panel.people.map((member) => ({
    member,
    confirmedBy: panel.votes[member] || null,
    at: panel.signedAt?.[member] || null,
  }));
  return wake(
    panel,
    "callback",
    (panel.onComplete || panel.question) +
      "\n" +
      JSON.stringify({ question: panel.question, required: count, records }),
    "panel:" + panel.id,
  );
}
export async function reviseSeats(engine, input, id, people) {
  const { db } = engine;
  const p = db.get("panel", id || "");
  if (
    !p ||
    p.sid !== input.sid ||
    p.kind !== "ack" ||
    p.state !== "open" ||
    (p.speaker !== input.speaker && !engine.admin(input.speaker))
  )
    throw Error("只能修改本会话中你有权管理且尚未完成的确认单");
  if (people.includes(p.proxy)) throw Error("请将代确认人排除在名单外");
  p.people = [...new Set(people)];
  for (const prev of Object.keys(p.votes)) {
    if (!p.people.includes(prev)) {
      delete p.votes[prev];
      if (p.signedAt) delete p.signedAt[prev];
    }
  }
  const { ready } = requirements(p);
  if (ready) p.state = "done";
  db.transaction(() => {
    engine.delivery.stage(p);
    db.log(p.sid, "ack.roster", { id, people, owner: input.speaker });
    if (ready) db.enqueue(completion(p));
  });
  await engine.delivery.update(p, engine.config.MODELS);
  if (ready) engine.pump();
  return p;
}

const keyPattern = /^[\p{L}0-9_-]{1,36}(?:\/[\p{L}0-9_-]{1,36}){0,4}$/u;
export function pollConfig(question, options) {
  const match =
    /^\[(once|latest|per-user|multi)(?:\s+([^\]\s]+))?(\s+wake)?\]\s*/.exec(
      question,
    );
  const title = question.slice(match?.[0].length || 0).trim();
  const mode = match?.[1] || "latest",
    key = match?.[2];
  if (key && !keyPattern.test(key)) throw Error("请使用分级标签，如 项目/验收");
  const labels = [],
    responses = [];
  for (const item of options) {
    const [label, answer] = item.split("=>", 2).map((x) => x.trim());
    if (!label || label.length > 60) throw Error("每个选项需要 1 到 60 个字");
    labels.push(label);
    responses.push(clip(answer, 120));
  }
  if (
    !title ||
    title.length > 300 ||
    new Set(labels).size !== labels.length ||
    labels.length < 2 ||
    labels.length > 8
  )
    throw Error("请输入问题与 2 到 8 个不同选项，用 | 分隔");
  return {
    question: title,
    options: labels,
    responses,
    mode,
    mark: key,
    wake: !!match?.[3],
  };
}
export function markVote(db, p, who, n) {
  const key = p.mark || p.id;
  const latest = JSON.stringify([p.sid, key, who]);
  const previous = db.get("latestVote", latest);
  const value = p.values?.[n] || p.options[n];
  if (p.mode === "latest" && previous?.option === value) return false;
  if (p.mode === "per-user" && Object.hasOwn(p.votes, who)) return false;
  if (p.mode !== "multi" && p.votes[who] === n) return false;
  const item = {
    id: uid(),
    sid: p.sid,
    chat: p.chat,
    mid: p.mid,
    panel: p.id,
    key,
    mode: p.mode,
    who,
    selected: n,
    option: value,
    label: p.options[n],
    response: p.responses?.[n] || "",
    at: now(),
  };
  p.votes[who] = n;
  if (p.mode === "multi") {
    p.tally ??= p.options.map(() => 0);
    p.tally[n]++;
  }
  if (p.mode === "once") p.state = "done";
  p.recent ??= [];
  if (p.mode === "latest") p.recent = p.recent.filter((x) => x.who !== who);
  p.recent = [...p.recent.slice(-9), item];
  db.put("mark", item.id, item);
  if (p.mode === "latest") db.put("latestVote", latest, item);
  if (p.wake || p.wakes?.[n])
    db.enqueue(
      wake(
        p.kind === "mark" ? { ...p, speaker: who } : p,
        "callback",
        p.question + "\n" + JSON.stringify(item),
        item.id,
      ),
    );
  return true;
}
export function marks(db, sid, filter) {
  if (filter && !keyPattern.test(filter)) throw Error("无效标签");
  return db
    .rows(
      "SELECT body FROM objects WHERE category='mark' AND scope=? AND (?='' OR json_extract(body,'$.key')=? OR instr(json_extract(body,'$.key'),?||'/')=1) ORDER BY updated DESC,rowid DESC LIMIT 100",
      sid,
      filter,
      filter,
      filter,
    )
    .map((r) => JSON.parse(r.body));
}
