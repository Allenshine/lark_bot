import test from "node:test";
import assert from "node:assert/strict";
import { fixture, response, call } from "./fixtures.js";
import { WorkStreams } from "../src/work-streams.js";

async function settle(engine) {
  while (engine.work.active.size)
    await Promise.all([...engine.work.active.values()].map((x) => x.job));
  await engine.drain();
}
test("background tasks independently settle and deliver one synthesis to the original topic", async (t) => {
  const { engine, db, send } = await fixture(
    t,
    async ({ run, messages, functions }) => {
      if (run.source === "worker") {
        assert.ok(!functions.some((f) => f.name === "write_file"));
        return response("answer " + run.title);
      }
      assert.equal(run.source, "analysis");
      const text = JSON.parse(messages.at(-1).content).request;
      assert.match(text, /answer first/);
      assert.match(text, /answer second/);
      return response("synthesis");
    },
  );
  await send("/parallel compare | first | second", {
    thread: "topic",
    root: "root",
  });
  await settle(engine);
  const batch = db.list("batch")[0];
  assert.equal(batch.state, "complete");
  assert.equal(batch.tokens, 32);
  assert.equal(db.list("run")[0].answer, "synthesis");
  assert.equal(db.list("run")[0].sid, "team/root");
  assert.equal(db.list("run")[0].task, batch.task);
  assert.equal(engine.work.finalize(batch.id), false);
  assert.equal(db.list("run").length, 1);
});
test("a restart resumes only pending branches and keeps completed evidence", async (t) => {
  const executed = [];
  const { dest, engine, db } = await fixture(t, async ({ run }) => {
    executed.push(run.title);
    return response("next");
  });
  const batch = engine.work.create(
    dest,
    "goal",
    ["complete", "interrupted"],
    "request",
  );
  const [a, b] = engine.work.children(batch);
  db.put("branch", a.id, { ...a, state: "complete", answer: "old evidence" });
  db.put("branch", b.id, { ...b, state: "running", attempts: 1 });
  await engine.work.close();
  engine.work = new WorkStreams(engine);
  engine.work.resume();
  engine.work.tick();
  await settle(engine);
  assert.equal(executed[0], "interrupted");
  assert.equal(executed.length, 2);
  assert.equal(db.get("branch", a.id).answer, "old evidence");
  assert.equal(db.get("branch", b.id).attempts, 2);
  assert.equal(
    engine.work.create(dest, "goal", ["complete", "interrupted"], "request").id,
    batch.id,
  );
});
test("one cancellation requires ownership, siblings continue and a whole-batch cancellation stays silent", async (t) => {
  const entered = Promise.withResolvers();
  const { engine, dest, db } = await fixture(t, async ({ run, signal }) => {
    if (run.source === "worker" && run.title === "slow") {
      entered.resolve();
      await new Promise((resolve) =>
        signal.addEventListener("abort", resolve, { once: true }),
      );
    }
    return response();
  });
  const batch = engine.work.create(dest, "goal", ["slow", "other"]);
  engine.work.tick();
  await entered.promise;
  assert.equal(
    engine.work.cancel({ ...dest, speaker: "guest" }, batch.branches[0]),
    false,
  );
  assert.equal(engine.work.cancel(dest, batch.branches[0]), true);
  await settle(engine);
  assert.equal(db.get("branch", batch.branches[0]).state, "cancelled");
  assert.equal(db.get("branch", batch.branches[1]).state, "complete");
  const second = engine.work.create(dest, "more", ["slow"]);
  assert.equal(engine.work.cancel(dest, second.id), true);
  engine.work.tick();
  await settle(engine);
  assert.equal(db.list("run").length, 1);
});
test("a model can submit a background job only from a direct user request", async (t) => {
  const { engine, db, send } = await fixture(
    t,
    async ({ run, messages, functions }) => {
      if (run.source === "chat" && messages.at(-1).role === "user")
        return call("background", { title: "group", questions: ["check"] });
      if (run.source !== "chat")
        assert.ok(!functions.some((x) => x.name === "background"));
      return response("ok");
    },
  );
  await send("请在后台分析");
  await settle(engine);
  assert.equal(db.list("batch").length, 1);
  assert.equal(db.list("run").length, 2);
  assert.equal(db.list("run")[0].task, db.list("run")[1].task);
});
