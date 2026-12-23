import { now, id } from "./store.js";

export const choices = ["有效", "无效", "看不懂", "还没结束"];

export function feedbackTotals(panels) {
  const totals = [0, 0, 0, 0];
  let legacy = 0;
  for (const p of panels) {
    for (const vote of Object.values(p.votes)) {
      if (p.options?.length === 3 && vote === 1) {
        legacy++;
        continue;
      }
      const index = p.options?.length === 3 && vote === 2 ? 1 : vote;
      if (Number.isInteger(index) && index >= 0 && index < 4) totals[index]++;
    }
  }
  return { totals, legacy };
}
export async function invite(engine, run) {
  const { db } = engine;
  if (
    !run.feedback ||
    run.state !== "done" ||
    !run.answerIds?.length ||
    run.source !== "chat" ||
    run.quiet ||
    db.get("quiet", run.chat, false) ||
    db.get("removed", run.chat) ||
    now() - db.get("feedbackAt", run.sid, 0) < 7200000
  )
    return;
  const questionIds = run.keys
    .filter((x) => x.startsWith("msg:"))
    .map((x) => x.slice(4));
  const row = {
    sid: run.sid,
    id: id(),
    summary: run.feedback,
    category: run.subject || "综合",
    run: run.id,
    questionIds,
    answerIds: run.answerIds,
    at: now(),
    state: "recorded",
  };
  db.put("survey", row.id, row);
  try {
    const p = await engine.ask(run, {
      id: row.id,
      kind: "rating",
      mode: "once",
      question: row.summary,
      category: row.category,
      run: row.run,
      questionIds,
      answerIds: row.answerIds,
      options: choices,
    });
    row.mid = p.mid;
    row.state = "sent";
    db.put("feedbackAt", run.sid, now());
  } catch (err) {
    row.state = "failed";
    throw err;
  } finally {
    db.put("survey", row.id, row);
  }
}
export function recordRating(db, panel) {
  const row = db.get("survey", panel.id);
  if (!row || row.state === "rated") return;
  const first = panel.recent[0];
  db.put("survey", row.id, {
    ...row,
    state: "rated",
    voter: first.who,
    rated: first.at,
    choice: first.option,
  });
}
