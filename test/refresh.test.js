import test from "node:test";
import assert from "node:assert/strict";
import { fixture, call, response, click } from "./fixtures.js";
import { Delivery } from "../src/delivery.js";
import { feedbackTotals } from "../src/feedback.js";

test("first useful / confusing / unfinished rating wins atomically without a model wake", async (t) => {
  let n = 0;
  const { db, engine, send } = await fixture(t, async () =>
    n++ === 0
      ? call("conclusion", { summary: "结果是否有用？", category: "数据分析" })
      : response("已完成统计"),
  );
  await send("汇总数据");
  const p = db.list("panel")[0];
  assert.equal(p.options.length, 4);
  const [a, b] = await Promise.all([
    engine.click(click(p, "vote:3", "guest")),
    engine.click(click(p, "vote:1", "owner")),
  ]);
  assert.equal(a, true);
  assert.equal(b, false);
  const survey = db.get("survey", p.id);
  assert.equal(survey.state, "rated");
  assert.equal(survey.choice, "还没结束");
  assert.equal(survey.voter, "guest");
  assert.equal(survey.answerIds.length, 1);
  assert.equal(db.list("run").length, 1);
  assert.equal(n, 2);
  assert.deepEqual(feedbackTotals(db.list("panel")).totals, [0, 0, 0, 1]);
  assert.equal(await send("/feedback"), "command");
});
test("a failed confirmation refresh survives new delivery instances and does not rerun the task", async (t) => {
  const { db, engine, port, send } = await fixture(t);
  await send("/ack @guest 检查", { people: ["guest"] });
  const panel = db.list("panel")[0];
  const patch = port.patch.bind(port);
  port.patch = async (mid, data) => {
    if (mid === panel.mid) throw Error("provider down");
    return patch(mid, data);
  };
  await engine.click(click(panel, "ack", "guest"));
  await engine.drain();
  const refresh = db.get("panelRefresh", panel.id);
  assert.equal(refresh.attempts, 1);
  assert.equal(db.get("panel", panel.id).state, "done");
  db.put("panelRefresh", panel.id, { ...refresh, due: 0 });
  port.patch = patch;
  const delivery = new Delivery(db, port);
  await delivery.retryUpdates([]);
  assert.equal(db.get("panelRefresh", panel.id), null);
  assert.equal(
    db.get("demo", panel.mid).body.header.title.content,
    "确认已完成",
  );
  assert.equal(db.list("run").length, 1);
});
test("a late response cannot erase another vote or the new dirty flag", async (t) => {
  const { db, engine, port, send } = await fixture(t);
  await send("/poll 投票 | 线上 | 线下");
  const p = db.list("panel")[0];
  const inFlight = Promise.withResolvers(),
    resume = Promise.withResolvers();
  let calls = 0;
  const patch = port.patch.bind(port);
  port.patch = async (mid, data) => {
    if (calls++ === 0) {
      inFlight.resolve();
      await resume.promise;
    }
    return patch(mid, data);
  };
  const first = engine.click(click(p, "vote:0"));
  await inFlight.promise;
  const second = engine.click(click(p, "vote:1", "guest"));
  resume.resolve();
  await Promise.all([first, second]);
  assert.equal(calls, 2);
  assert.equal(db.list("panelRefresh").length, 0);
  assert.deepEqual(db.get("panel", p.id).votes, { owner: 0, guest: 1 });
  assert.equal(db.list("mark").length, 2);
});
test("lost progress messages get a replacement on completion without duplicating the answer", async (t) => {
  const { db, port, send } = await fixture(t);
  port.patch = async () => {
    throw Error("message no longer exists");
  };
  await send("请总结");
  const row = db.list("run")[0];
  assert.equal(row.state, "done");
  assert.match(db.get("demo", row.mid).body.config.summary.content, /已完成/);
  assert.equal(db.list("demo").filter((x) => x.type === "post").length, 1);
  assert.equal(
    db.list("demo").filter((x) => x.type === "interactive").length,
    1,
  );
});
