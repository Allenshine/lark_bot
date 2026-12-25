import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { fixture, message, click, response, call } from "./fixtures.js";
import { wake } from "../src/jobs.js";
import { openStore } from "../src/store.js";
import { Engine } from "../src/engine.js";
import { Playground } from "../src/playground.js";

test("empty mention, plain group messages, repeats, quoted replies and unknown slash paths", async (t) => {
  const { engine, db, send } = await fixture(t);
  assert.equal(await send("@_bot"), "empty");
  assert.equal(
    await send("ignored", { mention: false, parent: "bot" }),
    "ignore",
  );
  assert.equal(await send("/api/project", { mid: "one" }), "queued");
  assert.equal(await send("/api/project", { mid: "one" }), "duplicate");
  assert.equal(db.list("run").length, 1);
  assert.equal(db.list("run")[0].title, "/api/project");
  assert.equal(
    await send("private", {
      dm: true,
      mention: false,
      chat: "dm",
      user: "guest",
    }),
    "queued",
  );
  assert.equal(
    await engine.message(message("no", { user: "assistant" })),
    "ignore",
  );
  assert.equal(db.list("session").length, 2);
});
test("progress is recalled on a new user request, separate topic history and clearing", async (t) => {
  const { send, db } = await fixture(t);
  await send("first", { mid: "a" });
  const mid = db.get("lastCard", "team");
  await send("second", { root: "a", parent: "a" });
  assert.equal(db.get("demo", mid), null);
  await send("thread", { root: "a", thread: "tt" });
  assert.equal(db.get("history", "team/a").length, 2);
  assert.equal(db.get("history", "team").length, 4);
  await send("/clear", { root: "a", thread: "tt" });
  assert.equal(db.get("history", "team/a"), null);
  assert.equal(db.get("history", "team").length, 4);
  assert.ok(db.list("demo", "team/a").every((m) => m.root === "a"));
});
test("incoming message replay is acknowledged and does not schedule the same event twice", async (t) => {
  const { engine, db } = await fixture(t);
  const event = { header: { event_id: "event-a" }, event: message("hello") };
  engine.receive("message", event);
  engine.receive("message", event);
  await Promise.all(engine.handlers.values());
  await engine.drain();
  assert.equal(db.list("run").length, 1);
  assert.equal(db.list("inbox").length, 0);
  assert.ok(db.get("delivery", "event-a"));
});
test("steering reaches the same model turn, while another payer waits", async (t) => {
  const blocked = Promise.withResolvers(),
    started = Promise.withResolvers();
  const { engine, db } = await fixture(t, async ({ messages, run }) => {
    if (run.title === "first" && messages.length === 2) {
      started.resolve();
      await blocked.promise;
      return response("discard");
    }
    return response(JSON.parse(messages.at(-1).content).request);
  });
  engine.config.personal.set("guest", "test");
  engine.db.put("preference", "guest", { personal: true });
  await engine.message(message("first"));
  await started.promise;
  await engine.message(message("extra context"));
  await engine.message(message("next", { user: "guest" }));
  blocked.resolve();
  await engine.drain();
  assert.equal(db.list("run").length, 2);
  assert.deepEqual(
    db
      .list("run")
      .reverse()
      .map((x) => x.answer),
    ["extra context", "next"],
  );
  assert.equal(db.get("history", "team").length, 5);
  assert.equal(
    db.first("SELECT count(*) n FROM queue WHERE state='done'").n,
    3,
  );
});
test("merged forwards coalesce follow-up text but never cross threads", async (t) => {
  const { engine, db, send } = await fixture(t);
  await engine.message(message({}, { mid: "m", type: "merge_forward" }));
  await send("another", { thread: "t", root: "r" });
  assert.equal(
    await send("question", { parent: "m", mid: "question" }),
    "merged",
  );
  assert.equal(db.list("run", "team")[0].replyTo, "question");
  assert.equal(db.list("run", "team").length, 1);
  assert.match(db.list("run", "team")[0].title, /question/);
});
test("in-flight interruption is owner scoped and resume is idempotent", async (t) => {
  const entered = Promise.withResolvers();
  const { engine, db } = await fixture(t, async ({ signal, run }) => {
    if (run.source === "chat") {
      entered.resolve();
      await wait(3000, null, { signal });
    }
    return response();
  });
  await engine.message(message("stop now"));
  await entered.promise;
  let row = db.list("run")[0];
  assert.equal(await engine.click(click(row, "stop", "stranger")), false);
  assert.equal(await engine.click(click(row, "stop")), true);
  await engine.drain();
  row = db.get("run", row.id);
  assert.equal(row.state, "stopped");
  const button = click(row, "resume");
  assert.equal(await engine.click(button), true);
  assert.equal(await engine.click(button), false);
  await engine.drain();
  assert.equal(db.list("run")[0].state, "done");
  assert.equal(db.list("demo").filter((x) => x.type === "post").length, 1);
});
test("failure is recorded, credentials redacted and retried once on user request", async (t) => {
  const { engine, send, db } = await fixture(t, async ({ run }) => {
    if (run.source === "chat") throw Error("unauthorized token=private-value");
    return response("recovered");
  });
  await send("broken");
  const row = db.list("run")[0];
  assert.equal(row.state, "failed");
  assert.doesNotMatch(row.error, /private-value/);
  await engine.click(click(row, "resume"));
  await engine.drain();
  assert.equal(db.list("run")[0].answer, "recovered");
});
test("quiet mode suppresses progress while still delivering answers", async (t) => {
  const { send, db } = await fixture(t);
  assert.equal(await send("/quiet on", { user: "guest" }), "rejected");
  await send("/quiet on");
  await send("go");
  assert.equal(db.get("lastCard", "team"), null);
  assert.ok(db.list("demo").some((row) => row.type === "post"));
});
test("admin model picker ignores altered and non-admin callbacks", async (t) => {
  const { send, db, engine, config } = await fixture(t);
  await send("/model");
  const p = db.list("panel")[0];
  assert.equal(await engine.click(click(p, "model:1", "guest")), false);
  assert.equal(
    await engine.click(
      click(p, "model:1", "owner", { open_message_id: "else" }),
    ),
    false,
  );
  assert.equal(await engine.click(click(p, "model:1")), true);
  assert.equal(await engine.click(click(p, "effort:high")), true);
  await send("next");
  const r = db.list("run")[0];
  assert.equal(r.model, config.MODELS[1]);
  assert.equal(r.effort, "high");
});
test("ack cards require the specified people and wake only once", async (t) => {
  const { send, db, engine } = await fixture(t);
  await send("/ack @a @b 确认", { people: ["a", "b"] });
  const p = db.list("panel")[0];
  assert.equal(await engine.click(click(p, "ack", "guest")), false);
  assert.equal(await engine.click(click(p, "ack", "a")), true);
  assert.equal(await engine.click(click(p, "ack", "a")), false);
  assert.equal(db.list("run").length, 0);
  await engine.click(click(p, "ack", "b"));
  await engine.drain();
  assert.equal(db.get("panel", p.id).state, "done");
  assert.equal(db.list("run").length, 1);
  assert.equal(await engine.click(click(p, "ack", "a")), false);
});
test("vote updates remain silent and per-person mode prevents changes", async (t) => {
  const { send, db, engine } = await fixture(t);
  for (const mode of ["latest", "per-user", "once"]) {
    await send("/poll [" + mode + "] 时间 | 早上 | 晚上");
    const p = db.list("panel")[0];
    assert.equal(await engine.click(click(p, "vote:0")), true);
    assert.equal(await engine.click(click(p, "vote:1")), mode === "latest");
  }
  assert.equal(db.list("run").length, 0);
});
test("model tool results, subtask usage and conclusion feedback respect cooldown", async (t) => {
  const { send, db } = await fixture(t, async ({ messages, functions }) => {
    if (!functions.some((f) => f.name === "parallel")) return response("child");
    const n = messages.filter((x) => x.role === "tool").length;
    if (n === 0) return call("parallel", { questions: ["one", "two"] });
    if (n === 1) return call("conclusion", { summary: "问题分析" });
    return response("answer");
  });
  await send("first");
  await send("second");
  assert.equal(db.list("panel").filter((x) => x.kind === "rating").length, 1);
  assert.equal(db.list("run")[0].tokens, 66);
  assert.equal(db.totals()[0].input, 110);
  assert.equal(db.totals()[0].rounds, 2);
});
test("restart resumes untouched turns but flags a turn with previous steps for manual recovery", async (t) => {
  const { db, dest, config } = await fixture(t);
  const one = wake(dest, "clock", "first");
  const two = wake({ ...dest, sid: "two", chat: "two" }, "clock", "second");
  for (const row of [one, two]) {
    db.enqueue(row);
    db.claim(row.key);
  }
  db.put("lastRun", "two", "r");
  db.put("run", "r", {
    ...two,
    id: "r",
    state: "running",
    steps: ["tool"],
    quiet: true,
  });
  const next = openStore(config.root);
  const engine = new Engine(config, next, new Playground(next), {
    respond: async () => response(),
  });
  engine.recover();
  await engine.drain();
  assert.equal(next.get("run", "r").state, "stopped");
  assert.equal(next.list("run", "team")[0].source, "recover");
  await engine.stop();
  next.close();
});
test("usage cap and plan unlink are enforced before sending to a provider", async (t) => {
  const { db, send } = await fixture(t, async () => response(), {
    MONTHLY_LIMIT: 10,
    personal: new Map([["owner", "example"]]),
  });
  await send("first");
  await send("second");
  assert.match(db.list("run")[0].error, /上限/);
  await send("/agentplan on");
  await send("third");
  assert.equal(db.list("run")[0].payer, "owner");
  await send("/agentplan logout");
  await send("fourth");
  assert.match(db.list("run")[0].error, /绑定/);
});
test("quoted cross-session messages are returned to original sender session", async (t) => {
  const { db, send } = await fixture(t);
  await send("first", { chat: "other" });
  await send("/send other 请补充");
  const relay = db.list("out").find((x) => x.back);
  assert.equal(
    await send("here", {
      user: "guest",
      chat: "other",
      parent: relay.mid,
      mention: false,
    }),
    "returned",
  );
  assert.equal(db.list("run", "team")[0].source, "transfer");
});
