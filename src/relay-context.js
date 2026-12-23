import { clean, now } from "./store.js";

// Queue only the text that the destination already received, never the
// source chat history or sender's private session fields.
export function rememberReceipt(db, target, mid, excerpt) {
  if (!excerpt) return;
  db.put("relayContext", mid, {
    sid: target.sid,
    mid,
    text: clean(excerpt.trim()),
    at: now(),
  });
  db.run(
    "DELETE FROM objects WHERE category='relayContext' AND scope=? AND rowid NOT IN (SELECT rowid FROM objects WHERE category='relayContext' AND scope=? ORDER BY updated DESC,rowid DESC LIMIT 40)",
    target.sid,
    target.sid,
  );
}

export function withReceipts(slot, input, record) {
  if (
    !["chat", "api"].includes(input.source) ||
    input.story ||
    input.review ||
    input.fresh
  )
    return record();
  const { db } = slot.checkpoint;
  const rows = db.list("relayContext", input.sid, 40).reverse();
  if (!rows.length) return record();
  // Record the extra context in the same SQLite commit as its consumption.
  db.transaction(() => {
    for (const item of rows) db.delete("relayContext", item.mid);
    const notices = rows.map(({ mid, at, text }) => ({ mid, at, text }));
    record(notices);
    db.log(input.sid, "relay.read", { count: rows.length }, slot.run.id);
  });
}
