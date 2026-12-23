import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture, click, call, response, message } from "./fixtures.js";
import { duration, jobCounts, publicSteps, stepList } from "../src/run-card.js";
import { setTimeout as pause } from "node:timers/promises";

test("duration and background timers remain readable even with a long tool history", () => {
  assert.equal(duration(545), "545 毫秒");
  assert.equal(duration(66112), "1 分 6 秒");
  assert.match(
    jobCounts([
      { kind: "clock" },
      { kind: "cron" },
      { kind: "event" },
      { kind: "doc", paused: true },
    ]),
    /2 个提醒.*1 个监听.*暂停 1/,
  );
  const calls = Array.from({ length: 99 }, (_, i) => ({
    label: i + "次" + "检索".repeat(40),
    status: "完成",
    elapsed: 10,
  }));
  const lines = stepList(calls);
  assert.match(lines, /^🔧 98次/);
  assert.ok(Buffer.byteLength(lines) < 5500);
  assert.match(lines, /还有/);
});

test("details and handover apply to the current message only and never expose raw arguments", async (t) => {
  let n = 0;
  const { engine, send, db } = await fixture(t, async () =>
    ++n === 1
      ? call("search", { query: "hidden-input" })
      : response("需要确认时间"),
  );
  await send("梳理需求");
  const row = db.list("run")[0];
  const card = () => JSON.stringify(db.get("demo", row.mid).body);
  assert.equal(publicSteps(db, row).length, 1);
  assert.equal(await engine.click(click(row, "save-handover")), false);
  assert.equal(await engine.click(click(row, "details", "guest")), false);
  assert.equal(
    await engine.click(
      click(row, "details", "owner", { open_chat_id: "another" }),
    ),
    false,
  );
  assert.equal(await engine.click(click(row, "details")), true);
  assert.match(card(), /本轮详情/);
  assert.match(card(), /模型调用 2 次/);
  assert.doesNotMatch(card(), /hidden-input/);
  assert.equal(await engine.click(click(row, "handover")), true);
  assert.match(card(), /答复摘录.*需要确认时间/);
  await Promise.all(
    [1, 2, 3].map(() => engine.click(click(row, "save-handover"))),
  );
  const saved = db.list("page", "team");
  assert.equal(saved.length, 1);
  assert.equal(saved[0].version, 1);
  assert.doesNotMatch(saved[0].text, /hidden-input/);
  assert.throws(() => engine.library.read("team/topic", saved[0].key));
  assert.equal(await engine.click(click(row, "close-view")), true);
  assert.doesNotMatch(card(), /答复摘录/);
  assert.equal(db.list("run").length, 1);
  await send("新的任务");
  assert.equal(await engine.click(click(row, "handover")), false);
  assert.equal(db.get("demo", row.mid), null);
});

test("detail view survives heartbeat, handover waits for completion and cannot erase a final update", async (t) => {
  const entered = Promise.withResolvers(),
    done = Promise.withResolvers();
  const { engine, db, port } = await fixture(t, async () => {
    entered.resolve();
    await done.promise;
    return response("done");
  });
  await engine.message(message("跟进"));
  await entered.promise;
  const run = db.list("run")[0];
  assert.equal(await engine.click(click(run, "handover")), false);
  const patch = port.patch.bind(port);
  port.patch = async (...args) => {
    await pause(15);
    return patch(...args);
  };
  const more = engine.click(click(run, "details"));
  await pause(1);
  done.resolve();
  await engine.drain();
  await more;
  const card = db.get("demo", run.mid).body;
  assert.match(card.header.title.content, /已完成/);
  assert.match(JSON.stringify(card), /本轮详情/);
  assert.match(JSON.stringify(card), /交接/);
  assert.equal(db.get("run", run.id).state, "done");
});
