import test from "node:test";
import assert from "node:assert/strict";
import { compile, passes } from "../src/filters.js";
import { fixture } from "./fixtures.js";

test("structured matching supports nested fields and negative conditions without evaluating scripts", () => {
  const f = compile({
    all: [{ path: "task.score", op: "gte", value: 90 }],
    any: [{ path: "tags", op: "has", value: "ui" }],
    except: [{ path: "muted", op: "eq", value: true }],
  });
  const data = { task: { score: 90 }, tags: ["ui", "product"] };
  assert.equal(passes(f, data), true);
  assert.equal(passes(f, { ...data, muted: true }), false);
  assert.equal(passes(f, { ...data, task: { score: "99" } }), false);
  assert.equal(passes(compile("abc"), { text: "abc123" }), true);
  assert.throws(() => compile({ all: [{ op: "custom" }] }));
  assert.throws(() => compile("{oops}"));
});
test("webhook filters and owner-only pause / resume survive storage", async (t) => {
  const { engine, db, dest, send } = await fixture(t);
  const jobs = engine.jobs;
  const j = jobs.create(dest, "hook", "check", {
    match: "build",
    filter: { all: [{ path: "status", op: "eq", value: "failed" }] },
  });
  assert.equal(jobs.webhook("build", { status: "ok" }).count, 0);
  assert.equal(await send("/job pause " + j.id, { user: "guest" }), "rejected");
  await send("/job pause " + j.id);
  assert.equal(jobs.webhook("build", { status: "failed" }).count, 0);
  await send("/job edit " + j.id + " check the build");
  await send("/job resume " + j.id);
  assert.equal(jobs.webhook("build", { status: "failed" }).count, 1);
  await engine.drain();
  assert.match(db.list("run")[0].title, /check the build/);
});
test("idle watchers coalesce successive document revisions and wake once after editing stops", async (t) => {
  const { dest, db, engine } = await fixture(t);
  const jobs = engine.jobs;
  const j = jobs.create(dest, "doc", "look", {
    check: "d",
    idle: "30s",
    last: "initial",
  });
  const poll = () => jobs.poll(db.get("job", j.id));
  await poll();
  db.put("sampleDoc", "d", "update");
  await poll();
  assert.equal(db.get("job", j.id).seq, 0);
  db.put("job", j.id, {
    ...db.get("job", j.id),
    changedAt: Date.now() - 35000,
  });
  await poll();
  await poll();
  assert.equal(db.get("job", j.id).seq, 1);
});
test("timers can be rescheduled, expired paused reminders stay pending until restored", async (t) => {
  const { dest, db, engine } = await fixture(t);
  const { jobs } = engine;
  const j = jobs.create(dest, "clock", "once", { delay: "1h" });
  const changed = jobs.schedule(dest, j.id, "time", "1m", false);
  assert.ok(changed.due < j.due);
  jobs.schedule(dest, j.id, "pause", "", false);
  db.put("job", j.id, { ...db.get("job", j.id), due: 1 });
  await jobs.tick();
  assert.equal(db.get("job", j.id).seq, 0);
  jobs.schedule(dest, j.id, "resume", "", false);
  await jobs.tick();
  assert.equal(db.get("job", j.id).seq, 1);
});
