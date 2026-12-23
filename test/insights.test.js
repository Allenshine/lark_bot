import test from "node:test";
import assert from "node:assert/strict";
import { fixture, call, response, click } from "./fixtures.js";
import { charge, prices, rollup, statsText, chart } from "../src/insights.js";

test("pricing accounts for cached inputs only once and leaves unknown costs unpriced", () => {
  const table = prices('{"a":{"input":10,"output":20,"cached":1}}');
  assert.equal(
    charge(table, {
      model: "a",
      input: 1000000,
      output: 500000,
      cached: 500000,
    }),
    15.5,
  );
  assert.equal(charge(table, { model: "b", input: 1, output: 2 }), null);
  assert.throws(() => prices('{"a":{"input":-3,"output":4}}'));
});
test("stats isolate sessions and attribute tool outcomes, feedback, duration, tasks and token counts", async (t) => {
  let calls = 0;
  const { send, engine, db, dest } = await fixture(t, async () =>
    ++calls === 1 ? call("search", { query: "terms" }) : response("done"),
  );
  await send("search notes");
  await send("another conversation", { chat: "other" });
  const p = await engine.ask(dest, {
    kind: "rating",
    question: "满意吗",
    options: ["好", "一般", "不好"],
  });
  await engine.click(click(p, "vote:0"));
  await send("/sleep 1h time");
  const stats = rollup(engine, dest.sid);
  assert.equal(stats.total, 1);
  assert.equal(stats.finished, 1);
  assert.equal(stats.tools[0].finished, 1);
  assert.equal(stats.ledger.unpriced, 25);
  assert.equal(stats.ledger.estimate, 0);
  assert.equal(stats.active, 1);
  assert.equal(stats.ratings[0], 1);
  assert.equal(stats.daysActive.length, 1);
  assert.match(statsText(stats), /未定价 25/);
  assert.throws(() => rollup(engine, null, 91));
  await send("/stats 7");
  assert.equal(db.list("demo", "team")[0].type, "interactive");
});
test("chart payloads carry all requested values, refuse invalid data and preserve thread routing", async (t) => {
  const { send, db } = await fixture(t);
  assert.throws(() => chart("bad", [{ label: "x", value: -1 }], "pie"));
  await send("/chart bar | 交付数 | 周三=8 | 周五=12", {
    thread: "t",
    root: "r",
  });
  const row = db.list("demo")[0];
  assert.equal(row.sid, "team/r");
  assert.equal(
    row.body.body.elements[0].chart_spec.data[0].values[1].value,
    12,
  );
});
