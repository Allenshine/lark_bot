import test from "node:test";
import assert from "node:assert/strict";
import { fixture, response, call } from "./fixtures.js";
import { events, runDetails, healthReport } from "../src/inspection.js";
test("inspection filters messages and warnings with a stable descending cursor", async (t) => {
  const { db, send } = await fixture(t);
  await send("first", { chat: "first" });
  await send("second", { chat: "second" });
  db.log("first", "delivery.warning", { message: "temporary" });
  const query = { size: "2", sid: "first" };
  const one = events(db, query);
  db.log("first", "input", { text: "new input" });
  const two = events(db, { ...query, before: one.cursor });
  assert.ok(two.items.every((x) => x.seq < one.cursor && x.sid === "first"));
  assert.equal(events(db, { topic: "warnings" }).items[0].summary, "temporary");
  assert.ok(
    events(db, { topic: "messages", q: "first" }).items.some(
      (x) => x.event === "input",
    ),
  );
  assert.throws(() => events(db, { topic: "__proto__" }));
  assert.throws(() => events(db, { before: "1 or 1" }));
  assert.equal(events(db, { sid: "first", q: "second" }).items.length, 0);
});
test("detail view reports separate tool, usage, health and pending-event evidence", async (t) => {
  let n = 0;
  const { db, send, engine } = await fixture(t, async () =>
    n++ === 0 ? call("tasks", {}) : response("ok"),
  );
  await send("请检查");
  const row = db.list("run")[0];
  const detail = runDetails(engine, "team", row.id);
  assert.equal(detail.inputs[0].text, "请检查");
  assert.equal(detail.steps[0].status, "done");
  assert.equal(detail.calls.length, 2);
  assert.equal(detail.answer, "ok");
  assert.throws(() => runDetails(engine, "elsewhere", row.id));
  db.put("dead", "item", { errors: 3 });
  const health = healthReport(engine);
  assert.equal(health.dead, 1);
  assert.equal(health.issues.length, 1);
  assert.ok(health.disk > 0);
});
