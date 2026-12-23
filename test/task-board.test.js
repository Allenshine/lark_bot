import test from "node:test";
import assert from "node:assert/strict";
import { fixture, message, click, response } from "./fixtures.js";
async function settle(engine) {
  while (engine.work.active.size)
    await Promise.all([...engine.work.active.values()].map((x) => x.job));
  await engine.drain();
  await engine.delivery.retryUpdates([]);
}
const suspend = (signal) =>
  new Promise((resolve) =>
    signal.addEventListener("abort", resolve, { once: true }),
  );

test("task board stops a single branch, preserves siblings, and shows status on the same card", async (t) => {
  const entered = Promise.withResolvers();
  const { engine, db, send } = await fixture(t, async ({ run, signal }) => {
    if (run.source === "worker" && run.title === "慢") {
      entered.resolve();
      await suspend(signal);
    }
    return response("检查通过");
  });
  await send("/parallel 测试 | 慢 | 快");
  await entered.promise;
  const board = db.list("panel")[0];
  const key = board.entries[0].id;
  assert.equal(
    await engine.click(click(board, "stop-task:" + key, "guest")),
    false,
  );
  assert.equal(await engine.click(click(board, "stop-task:not-owned")), false);
  assert.equal(await engine.click(click(board, "inspect-task:" + key)), true);
  assert.match(JSON.stringify(db.get("demo", board.mid)), /中止这项/);
  assert.equal(await engine.click(click(board, "stop-task:" + key)), true);
  await settle(engine);
  assert.equal(await engine.click(click(board, "all-tasks")), true);
  assert.deepEqual(
    db.get("panel", board.id).entries.map((x) => x.state),
    ["cancelled", "complete"],
  );
  assert.match(JSON.stringify(db.get("demo", board.mid)), /取消 1/);
  assert.equal(db.list("run").length, 1);
  assert.equal(await engine.click(click(board, "stop-batch")), false);
});

test("a new requirement restarts just the selected read-only analysis, dropping the stale success", async (t) => {
  const entered = Promise.withResolvers(),
    calls = [];
  const { engine, db, send } = await fixture(
    t,
    async ({ run, messages, signal }) => {
      if (run.source !== "worker") return response("汇总");
      const raw = JSON.parse(messages.at(-1).content);
      calls.push(raw);
      if (raw.question === "A" && !raw.additional.length) {
        entered.resolve();
        await suspend(signal);
        return response("过时结果");
      }
      return response("已重新核对");
    },
  );
  await send("/parallel 任务 | A | B");
  await entered.promise;
  const batch = db.list("batch")[0],
    key = batch.branches[0];
  assert.equal(
    await send("/tasks update " + key + " 无权限", { user: "guest" }),
    "rejected",
  );
  const item = message("/tasks update " + key + " 覆盖中文名");
  await engine.message(item);
  await engine.message(item);
  await settle(engine);
  assert.equal(calls.filter((x) => x.question === "A").length, 2);
  assert.equal(calls.filter((x) => x.question === "B").length, 1);
  assert.equal(
    calls.find((x) => x.additional.length).additional[0].text,
    "覆盖中文名",
  );
  assert.equal(db.get("branch", key).answer, "已重新核对");
  assert.equal(db.get("branch", key).adjustments, 1);
  assert.equal(db.list("run").length, 1);
});

test("retry copies only successful results and never bills for reused work", async (t) => {
  const calls = [];
  const { engine, db, send } = await fixture(t, async ({ run }) => {
    if (run.source !== "worker") return response("汇总");
    calls.push(run.title);
    if (run.title === "B" && calls.filter((x) => x === "B").length === 1)
      throw Error("timeout");
    return response("核对完成");
  });
  await send("/parallel 分析 | A | B");
  await settle(engine);
  const old = db.list("batch")[0];
  assert.equal(db.get("branch", old.branches[1]).state, "failed");
  assert.equal(
    await send("/tasks retry " + old.id, { user: "guest" }),
    "rejected",
  );
  await send("/tasks retry " + old.id);
  await settle(engine);
  await send("/tasks retry " + old.id);
  await settle(engine);
  assert.equal(db.list("batch").length, 2);
  const newer = db.get("batch", db.get("batch", old.id).followUp);
  assert.equal(newer.previous, old.id);
  assert.equal(newer.tokens, 16);
  assert.equal(db.get("branch", newer.branches[0]).reused, old.branches[0]);
  assert.equal(db.get("branch", newer.branches[0]).tokens, 0);
  assert.deepEqual(calls.sort(), ["A", "B", "B"]);
  assert.equal(db.list("run").length, 2);
});

test("a terminal batch cancellation cannot be reversed by toggling card details", async (t) => {
  const { engine, db, send } = await fixture(t, async ({ signal }) => {
    await suspend(signal);
    return response();
  });
  await send("/parallel 任务 | A | B");
  const board = db.list("panel")[0];
  assert.equal(await engine.click(click(board, "stop-batch")), true);
  await settle(engine);
  assert.equal(
    await engine.click(click(board, "inspect-task:" + board.entries[0].id)),
    true,
  );
  assert.doesNotMatch(JSON.stringify(db.get("demo", board.mid)), /中止这项/);
  assert.equal(db.list("run").length, 0);
  assert.equal(db.list("batch")[0].state, "cancelled");
});
