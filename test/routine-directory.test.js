import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture, response, message, click, call } from "./fixtures.js";
import { advance } from "../src/routines.js";
import { postSummary } from "../src/typography.js";
const dm = { chat: "direct", dm: true };
const topic = { thread: "th", root: "a" };
const day = { type: "daily", time: "09:00", prompt: "morning" };
const week = { type: "weekly", day: "wed", time: "11:00", prompt: "Wednesday" };
const month = { type: "monthly", day: 31, time: "19:00", prompt: "last" };
const items = [day, week, month];
test("calendar chooses local occurrences across a month boundary and rejects simultaneous windows", async (t) => {
  const choose = (s) =>
    advance({ items }, "Asia/Shanghai", Date.parse(s + "+08:00")).prompt;
  assert.equal(choose("2026-01-31T09:01"), "last");
  assert.equal(choose("2026-02-04T09:01"), "Wednesday");
  assert.equal(choose("2026-02-28T09:01"), "morning");
  const { send, db } = await fixture(t);
  assert.equal(
    await send(
      "/routine set | " + JSON.stringify([day, { ...week, time: "09:00" }]),
    ),
    "rejected",
  );
  assert.equal(db.list("job").length, 0);
});
test("update one slot, run while paused, resume, move and remove without leakage or duplicate execution", async (t) => {
  const { send, db, engine } = await fixture(t);
  await send("intro");
  const before = db.get("history", "team");
  assert.equal(
    await send("/routine set fresh | " + JSON.stringify(items)),
    "command",
  );
  const j = db.list("job")[0],
    get = () => db.get("job", j.id);
  await send(
    "/routine set-item " +
      j.id +
      " | " +
      JSON.stringify({ ...week, prompt: "revised" }),
  );
  assert.deepEqual(
    get().items.map((i) => i.prompt),
    ["morning", "revised", "last"],
  );
  await send("/job pause " + j.id);
  const next = get().due;
  assert.equal(
    await send("/routine run " + j.id + " 2", { user: "guest" }),
    "rejected",
  );
  await send("/routine run " + j.id + " 2");
  assert.equal(get().due, next);
  assert.equal(get().paused, true);
  assert.equal(db.list("run")[0].title, "revised");
  assert.deepEqual(db.get("history", "team"), before);
  await send("/job resume " + j.id);
  const stale = { ...get(), due: Date.now() - 1000 };
  db.put("job", j.id, stale);
  await engine.jobs.tick();
  await engine.jobs.poll(stale);
  await engine.drain();
  assert.equal(get().seq, 2);
  assert.ok(get().due > Date.now());
  await send("target", topic);
  await send("/routine set-group " + j.id + " team/a");
  assert.equal(get().sid, "team/a");
  await send("/routine remove " + j.id, topic);
  assert.equal(get().active, false);
});
test("explicit personal payer uses isolated history, never the shared sponsor, including after logout", async (t) => {
  const { send, db, config } = await fixture(t);
  await send("/routine 0 8 * * * sample");
  const j = db.list("job")[0];
  assert.equal(await send("/routine quota " + j.id + " personal"), "rejected");
  config.personal.set("owner", "test");
  await send("/routine quota " + j.id + " personal");
  await send("/routine run " + j.id);
  assert.equal(db.list("run")[0].payer, "owner");
  assert.equal(db.get("history", "team"), null);
  db.put("unbound", "owner", true);
  await send("/routine run " + j.id);
  assert.equal(db.list("run")[0].state, "failed");
});
test("aliases are unique and searchable, restricted to their own chat, and independent of display names", async (t) => {
  const { send, db } = await fixture(t);
  await send("/session set-alias 晨会", topic);
  await send("/session set-alias 周报", topic);
  assert.equal(await send("/session set-alias 晨会"), "rejected");
  assert.equal(
    await send("/session remove-alias 周报", { ...topic, user: "guest" }),
    "rejected",
  );
  await send("/session list 晨会", { chat: "other" });
  const last = () =>
    postSummary(db.list("demo").find((x) => x.type === "post").body);
  assert.doesNotMatch(last(), /晨会/);
  await send("/session list 晨会", dm);
  assert.match(last(), /周报/);
  await send("/wake 晨会 | 进展");
  assert.equal(db.list("panel")[0].destination, "team/a");
  await send("/session remove-alias 晨会", topic);
  assert.equal(db.get("nickname", "晨会"), null);
});
test("a named instruction updates all bound chats and their topics, survives clear, and never enters chat history", async (t) => {
  const system = [];
  const { send, db } = await fixture(t, async ({ messages }) => {
    system.push(messages[0].content);
    return response();
  });
  await send("/prompt set 简报 | 逐项列出负责人", dm);
  for (const chat of ["team", "project"])
    await send("/prompt bind 简报", { chat });
  await send("hi", topic);
  assert.match(system.at(-1), /逐项列出负责人/);
  assert.doesNotMatch(
    JSON.stringify(db.get("history", "team/a")),
    /逐项列出负责人/,
  );
  await send("/clear", topic);
  await send("/prompt set 简报 | 时间按小时", dm);
  await send("/routine 0 8 * * * summary", topic);
  await send("hello", topic);
  assert.match(system.at(-1), /时间按小时/);
  assert.match(system.at(-1), /summary/);
  await send("/prompt unbind 简报", topic);
  await send("hello");
  assert.doesNotMatch(system.at(-1), /时间按小时/);
  await send("hello", { chat: "project" });
  assert.match(system.at(-1), /时间按小时/);
});
test(
  "independent routines do not absorb user follow-ups, block the main channel or replace its card",
  { timeout: 6000 },
  async (t) => {
    const waiting = Promise.withResolvers(),
      started = Promise.withResolvers(),
      main = Promise.withResolvers();
    t.after(() => waiting.resolve());
    const { engine, db, send } = await fixture(
      t,
      async ({ run, messages, functions, signal }) => {
        if (run.fresh) {
          started.resolve({ run, messages, functions });
          await Promise.race([
            waiting.promise,
            new Promise((resolve) =>
              signal.addEventListener("abort", resolve, { once: true }),
            ),
          ]);
          signal.throwIfAborted();
        } else if (run.title === "live question") main.resolve(run);
        return response("ok");
      },
    );
    await send("private conversation");
    const job = engine.jobs.create(
      { sid: "team", chat: "team", speaker: "owner" },
      "cron",
      "independent task",
      { cron: "0 9 * * *", fresh: true },
    );
    engine.jobs.trigger(job, "", false);
    engine.pump();
    const task = await started.promise;
    try {
      assert.doesNotMatch(
        JSON.stringify(task.messages),
        /private conversation/,
      );
      assert.equal(
        task.functions.some((f) => f.name === "history"),
        false,
      );
      await engine.message(message("live question"));
      const normal = await main.promise;
      assert.equal(engine.runtime.running.size >= 1, true);
      assert.equal(task.run.keys.length, 1);
      assert.notEqual(normal.mid, task.run.mid);
      assert.equal(db.get("lastCard", "team"), normal.mid);
      assert.equal(db.get("lastRun", "team"), normal.id);
      assert.equal(await engine.click(click(task.run, "stop")), true);
      await engine.drain();
      assert.equal(db.get("run", task.run.id).state, "stopped");
      assert.equal(db.get("run", normal.id).state, "done");
      assert.doesNotMatch(
        JSON.stringify(db.get("history", "team")),
        /independent task/,
      );
      assert.equal(db.list("executionLane", "team").length, 1);
      await send("/clear");
      assert.equal(db.list("executionLane", "team").length, 0);
      assert.equal(db.get("job", job.id).active, true);
    } finally {
      waiting.resolve();
    }
  },
);
test(
  "parallel analysis within an independent routine owns its children with or without a simultaneous chat",
  { timeout: 6000 },
  async (t) => {
    const hold = Promise.withResolvers(),
      ready = Promise.withResolvers();
    const children = [],
      results = [];
    const { engine, db, dest } = await fixture(
      t,
      async ({ run, messages, functions }) => {
        if (!functions.some((x) => x.name === "parallel")) {
          children.push({
            parent: run.id,
            fresh: run.fresh,
            tools: functions.map((f) => f.name),
            text: JSON.stringify(messages),
          });
          return response("task evidence");
        }
        if (!run.fresh) {
          ready.resolve(run);
          await hold.promise;
          return response("normal");
        }
        if (messages.at(-1).role === "tool") {
          results.push(messages.at(-1).content);
          return response("routine result");
        }
        return call("parallel", {
          questions: ["look up orchardCode", "check orchardCode"],
        });
      },
    );
    engine.session(dest);
    engine.library.save("team", "owner", "orchardCode", "orchardCode is pear");
    async function trigger(name) {
      const job = engine.jobs.create(dest, "cron", name, {
        cron: "0 9 * * *",
        fresh: true,
      });
      engine.jobs.trigger(job);
      engine.pump();
      await Promise.all(
        [...engine.pending]
          .filter(([key]) => key !== dest.sid)
          .map(([, pending]) => pending),
      );
      return db.list("run").find((r) => r.job === job.id);
    }
    try {
      const first = await trigger("first routine");
      await engine.message(message("live chat secret marker"));
      const main = await ready.promise;
      const next = await trigger("second routine");
      assert.equal(engine.runtime.running.get(dest.sid).run.id, main.id);
      assert.equal(engine.runtime.running.get(dest.sid).children, undefined);
      assert.deepEqual(
        children.map((c) => c.parent),
        [first.id, first.id, next.id, next.id],
      );
      for (const child of children) {
        assert.equal(child.fresh, true);
        assert.ok(!child.tools.includes("history"));
        assert.doesNotMatch(child.text, /live chat secret marker/);
        assert.match(child.text, /orchardCode is pear/);
      }
      assert.equal(results.length, 2);
      for (const result of results)
        assert.deepEqual(
          JSON.parse(result).map((r) => r.answer),
          ["task evidence", "task evidence"],
        );
      assert.equal(db.get("lastRun", dest.sid), main.id);
    } finally {
      hold.resolve();
      await engine.drain();
    }
    assert.doesNotMatch(
      JSON.stringify(db.get("history", dest.sid)),
      /routine|task evidence/,
    );
  },
);
test("scheduled cards keep isolated execution, original goal and payer across choices, confirmations and a different clicker", async (t) => {
  const seen = [];
  const { engine, config, db, dest, send } = await fixture(
    t,
    async ({ run, messages, functions }) => {
      if (run.source === "cron") {
        if (run.title === "pick goal")
          return call("ask", {
            question: "which day",
            options: ["Friday", "Sunday"],
          });
        if (run.title === "confirm goal")
          return call("confirm", { question: "ready?" });
        return response("<quickreply>continue</quickreply>");
      }
      if (run.source === "callback") {
        seen.push({
          run: { ...run },
          messages: JSON.stringify(messages),
          input: JSON.parse(messages.at(-1).content),
          tools: functions.map((f) => f.name),
        });
      }
      return response("done");
    },
  );
  await send("ordinary session hidden marker");
  const before = db.get("history", "team");
  const original = db.get("lastRun", "team");
  config.personal.set("owner", "example");
  for (const [title, kind, who, action] of [
    ["pick goal", "choice", "owner", "vote:0"],
    ["confirm goal", "ack", "owner", "ack"],
    ["button goal", "quick", "guest", "vote:0"],
  ]) {
    const job = engine.jobs.create(dest, "cron", title, { cron: "0 9 * * *" });
    job.quota = "personal";
    engine.jobs.trigger(job);
    await engine.drain();
    const panel = db.list("panel").find((p) => p.kind === kind);
    assert.ok(panel);
    const task = db.list("run").find((r) => r.job === job.id);
    assert.equal(task.payer, "owner");
    engine.jobs.cancel("team", job.id, "owner", true);
    assert.equal(await engine.click(click(panel, action, who)), true);
    await engine.drain();
    const { run, messages, input, tools } = seen.at(-1);
    assert.equal(run.fresh, true);
    assert.equal(run.job, job.id);
    assert.equal(run.speaker, who);
    assert.equal(run.payer, who === "owner" ? "owner" : "team");
    assert.equal(input.routineGoal, who === "owner" ? title : undefined);
    if (who === "owner") assert.equal(task.task, run.task);
    assert.ok(!tools.includes("history"));
    assert.doesNotMatch(messages, /ordinary session hidden marker/);
    assert.deepEqual(db.get("history", "team"), before);
    assert.equal(db.get("lastRun", "team"), original);
  }
  assert.equal(seen.length, 3);
});
test("a delayed continuation created during a fresh job cannot reopen the chat history", async (t) => {
  const { engine, db, dest, send } = await fixture(t);
  await send("ordinary note");
  const before = db.get("history", dest.sid);
  const j = engine.jobs.create(
    { ...dest, fresh: true, quota: "team" },
    "clock",
    "return later",
    { delay: "1h" },
  );
  assert.ok(j.fresh);
  assert.equal(j.quota, "team");
  engine.jobs.trigger(j, "", true);
  await engine.drain();
  assert.equal(db.list("run")[0].fresh, true);
  assert.deepEqual(db.get("history", dest.sid), before);
});
