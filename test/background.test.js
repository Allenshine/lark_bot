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
test("analysis keeps successful evidence when a sibling version fails and reuses the original commit on retry", async (t) => {
  const reports = [];
  const { engine, db, send } = await fixture(
    t,
    async ({ run, messages, functions }) => {
      if (run.source === "worker") {
        const data = JSON.parse(messages[0].content.split("\n").at(-1));
        return response(data.references[0].excerpt);
      }
      if (run.source === "analysis") {
        assert.equal(functions.length, 0);
        assert.doesNotMatch(JSON.stringify(messages), /unrelated-marker/);
        const report = JSON.parse(
          JSON.parse(messages.at(-1).content).request.split("\n").at(-1),
        );
        reports.push(report);
        return response(
          report.answers.map((row) => row.error || row.answer).join("\n"),
        );
      }
      return response("unrelated-marker");
    },
  );
  await send("unrelated-marker");
  db.put("summary", "team", "unrelated-marker");
  const project = (ref, value, letter) => ({
    commit: letter.repeat(40),
    refs: [ref],
    files: new Map([["fruit.ts", "const pickingDay = " + value + ";"]]),
  });
  const bind = (...revisions) =>
    engine.projects.install({ name: "orchard", scopes: ["team"], revisions });
  bind(project("main", 27, "a"));
  await send(
    "/parallel check | orchard@main pickingDay | orchard@release pickingDay",
  );
  await settle(engine);
  const first = db.list("batch")[0];
  assert.deepEqual(
    engine.work.children(first).map((b) => b.state),
    ["complete", "failed"],
  );
  assert.match(reports[0].answers[1].error, /无法确定/);
  assert.match(db.list("run")[0].answer, /27/);
  assert.match(
    db.list("out").find((m) => m.type === "post").text,
    /orchard@aaaaaaaa/,
  );
  bind(project("main", 49, "b"), project("release", 11, "c"));
  await send("/tasks retry " + first.id);
  await settle(engine);
  assert.equal(reports.length, 2);
  const run = db.list("run")[0];
  assert.match(run.answer, /27;[\s\S]*11;/);
  assert.doesNotMatch(run.answer, /49/);
  assert.match(run.sources.join(" "), /orchard@aaaaaaaa.*orchard@cccccccc/);
  assert.doesNotMatch(run.sources.join(" "), /bbbbbbbb/);
});

test("the latest branch supplement switches the selected Git revision before evidence retrieval", async (t) => {
  const { engine, db, dest } = await fixture(t, async ({ run, messages }) => {
    if (run.source === "worker") {
      const data = JSON.parse(messages[0].content.split("\n").at(-1));
      return response(data.references.map((r) => r.excerpt).join(" "));
    }
    return response("report");
  });
  engine.session(dest);
  engine.projects.install({
    name: "orchard",
    scopes: ["team"],
    revisions: ["main", "release"].map((ref, i) => ({
      commit: ["a", "b"][i].repeat(40),
      refs: [ref],
      files: new Map([["fruit.ts", "const packingDay = " + [27, 11][i] + ";"]]),
    })),
  });
  const batch = engine.work.create(dest, "orchard@main check", [
    "orchard@main packingDay",
  ]);
  const key = batch.branches[0];
  const { supplement } = await import("../src/task-board.js");
  supplement(
    engine.work,
    { ...dest, key: "amend" },
    key,
    "改查 orchard@release",
  );
  await settle(engine);
  const branch = db.get("branch", key);
  assert.equal(branch.state, "complete");
  assert.match(branch.answer, /11;/);
  assert.doesNotMatch(branch.answer, /27;/);
});
