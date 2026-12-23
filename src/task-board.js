import { clean, clip, hash, now } from "./store.js";

export const finished = (status) =>
  ["failed", "complete", "cancelled"].includes(status);

export function boardData(work, batch) {
  const children = work.children(batch);
  const entries = children.map((c) => ({
    id: c.id,
    title: clip(clean(c.title), 108),
    state: c.state,
    status: clip(clean(c.status), 60),
    start: c.start,
    end: c.end,
    tokens: c.tokens || 0,
    adjustments: c.adjustments || 0,
    excerpt: clip(clean(c.answer || c.error || ""), 250),
  }));
  return {
    entries,
    phase: batch.state,
    batch: batch.id,
    question: clip(clean(batch.title), 175),
  };
}

export async function showBoard(work, batch) {
  if (batch.review || work.db.get("quiet", batch.chat)) return false;
  const id = "board-" + batch.id;
  const current = work.db.get("panel", id);
  if (!current)
    await work.e.ask(batch, { id, kind: "board", ...boardData(work, batch) });
  updateBoard(work, batch.id);
  return true;
}

export function updateBoard(work, key) {
  const board = work.db.get("panel", "board-" + key);
  if (!board || board.state !== "open") return;
  const batch = work.db.get("batch", key);
  if (!batch || batch.sid !== board.sid) return;
  const data = boardData(work, batch);
  if (
    JSON.stringify(board.entries) === JSON.stringify(data.entries) &&
    board.phase === data.phase
  )
    return;
  work.e.delivery.stage({ ...board, ...data });
}

const canManage = (work, item, who) =>
  item.speaker === who || work.e.admin(who);
export async function boardAction(work, p, who, key) {
  const batch = work.db.get("batch", p.batch);
  if (
    !batch ||
    batch.review ||
    batch.sid !== p.sid ||
    work.db.get("removed", p.chat) ||
    !canManage(work, batch, who)
  )
    return false;
  const [act, id, ...more] = key.split(":");
  if (more.length || (id && !batch.branches.includes(id))) return false;
  if (act === "stop-task" && id) {
    if (!work.cancel({ ...p, speaker: who }, id)) return false;
  } else if (key === "stop-batch") {
    if (!work.cancel({ ...p, speaker: who }, batch.id)) return false;
  } else if (act === "inspect-task" && id) {
    work.e.delivery.stage({ ...p, ...boardData(work, batch), selected: id });
  } else if (key === "all-tasks") {
    work.e.delivery.stage({ ...p, ...boardData(work, batch), selected: null });
  } else return false;
  work.e.checks.mark("click");
  await work.e.delivery.update(p, work.e.config.MODELS);
  return true;
}

export function supplement(work, m, id, raw) {
  const { db } = work;
  const b = db.get("branch", id || "");
  const batch = b && db.get("batch", b.batch);
  if (
    !batch ||
    batch.sid !== m.sid ||
    batch.review ||
    !canManage(work, batch, m.speaker) ||
    finished(b.state) ||
    finished(batch.state)
  )
    throw Error("只能补充本人有权管理且还在处理的普通分析分支");
  if (!raw?.trim() || raw.length > 1000)
    throw Error("请补充 1 到 1000 字的分析要求");
  const event = hash(m.key);
  if (b.updates?.includes(event)) return;
  if ((b.adjustments || 0) >= 5) throw Error("分支已补充五次，请另开任务");
  b.updates = [...(b.updates || []), event];
  b.adjustments = (b.adjustments || 0) + 1;
  b.context = [...(b.context || []), { text: raw.trim(), at: now() }];
  b.state = "pending";
  b.status = "已补充，等待重新分析";
  b.attempts = 0;
  db.transaction(() => {
    db.put("branch", b.id, b);
    db.log(m.sid, "branch.amend", { id: b.id, actor: m.speaker }, b.id);
    updateBoard(work, batch.id);
  });
  work.active.get(b.id)?.stop.abort();
  work.tick();
}

export function retryFailures(work, m, id) {
  const { db } = work;
  const batch = db.get("batch", id || "");
  if (
    !batch ||
    batch.sid !== m.sid ||
    batch.review ||
    !canManage(work, batch, m.speaker) ||
    !["complete", "failed"].includes(batch.state)
  )
    throw Error("请指定已结束且有权重试的普通分析批次");
  if (batch.followUp) return db.get("batch", batch.followUp);
  const rows = work.children(batch);
  if (!rows.some((x) => x.state === "failed"))
    throw Error("没有失败分支需要重试");
  // Obtain current payer and model settings. Only the original task owner can request new inference.
  if (m.speaker !== batch.speaker) throw Error("请由原发起人重试");
  const next = work.create(
    m,
    batch.title,
    rows.map((x) => x.title),
    "retry/" + batch.id,
    { prior: batch, rows },
  );
  return next;
}
