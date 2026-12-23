import test from "node:test";
import assert from "node:assert/strict";
import { fixture, click, response } from "./fixtures.js";
import { reconcileDispatch } from "../src/dispatch.js";
import { Engine } from "../src/engine.js";
test("a dispatch waiting for a disconnected strict route expires without a later delivery", async (t) => {
  const { engine, db, send } = await fixture(t);
  await send("/name 里程碑", topic);
  db.put("route", "team", "offline");
  db.put("routePolicy", "team", { name: "offline", strict: true });
  await send("/wake 里程碑 | 归纳", direct);
  const p = db.list("panel")[0];
  await engine.click(click(p, "dispatch"));
  assert.equal(db.pending().length, 1);
  const queued = db.get("panel", p.id);
  db.put("panel", p.id, { ...queued, created: Date.now() - 901000 });
  reconcileDispatch(engine);
  assert.equal(db.pending().length, 0);
  assert.equal(db.get("panel", p.id).phase, "expired");
  engine.models.assign("team", "main");
  await engine.drain();
  assert.equal(db.list("run").length, 0);
});
const direct = { chat: "private", dm: true };
const topic = { chat: "team", thread: "th", root: "root" };

test("destination preview, membership and confirmation precede durable dispatch to an alias", async (t) => {
  const { db, engine, send } = await fixture(
    t,
    async ({ run, functions, messages }) => {
      if (run.source === "dispatch") {
        assert.equal(run.sid, "team/root");
        assert.ok(
          !functions.some((x) =>
            ["reminder", "ask", "write_file", "browser", "shell"].includes(
              x.name,
            ),
          ),
        );
        assert.ok(!JSON.stringify(messages).includes("private-material"));
        return response("target-only");
      }
      return response("ok");
    },
  );
  await send("private-material", direct);
  await send("/name 讨论进度", topic);
  assert.equal(await send("/wake 讨论进度 | 汇总任务", direct), "command");
  const p = db.list("panel")[0];
  assert.equal(p.destination, "team/root");
  assert.equal(db.list("run", "team/root").length, 0);
  assert.equal(await engine.click(click(p, "dispatch", "guest")), false);
  const answers = await Promise.all(
    [1, 2, 3].map(() => engine.click(click(p, "dispatch"))),
  );
  assert.deepEqual(answers, [true, false, false]);
  await engine.drain();
  reconcileDispatch(engine);
  await engine.delivery.retryUpdates([]);
  assert.equal(db.list("run", "team/root").length, 1);
  const row = db.list("run", "team/root")[0];
  assert.equal(row.answer, "target-only");
  assert.equal(db.get("panel", p.id).phase, "complete");
  assert.equal(db.list("dispatchReceipt").length, 0);
  const preview = JSON.stringify(db.get("demo", p.mid).body);
  assert.match(preview, /目标会话已处理/);
  assert.doesNotMatch(preview, /target-only/);
  assert.ok(
    !JSON.stringify(db.list("demo", "private")).includes("target-only"),
  );
});

test("rejects ambiguity, private targets, non-members, revoked access and stale confirmations", async (t) => {
  const { engine, db, port, send } = await fixture(t);
  await send("/name 项目", topic);
  await send("/name 项目", { chat: "room" });
  assert.equal(await send("/wake 项目 | 任务", direct), "rejected");
  assert.equal(
    await send("/wake private | 任务", { chat: "d2", dm: true }),
    "rejected",
  );
  assert.equal(await send("/wake room | 任务"), "rejected");
  assert.equal(
    await send("/wake room | 任务", { ...direct, user: "guest" }),
    "rejected",
  );
  port.includesMember = async () => false;
  assert.equal(await send("/wake room | 任务", direct), "rejected");
  port.includesMember = async () => true;
  await send("/wake room | 任务", direct);
  const p = db.list("panel")[0];
  port.includesMember = async () => false;
  assert.equal(await engine.click(click(p, "dispatch")), false);
  port.includesMember = async () => true;
  db.put("panel", p.id, { ...p, created: Date.now() - 901000 });
  assert.equal(await engine.click(click(p, "dispatch")), true);
  assert.equal(db.get("panel", p.id).phase, "expired");
  assert.equal(db.list("run", "room").length, 0);
});

test("same-group dispatch supports routine identifiers and cancellation", async (t) => {
  const { engine, db, send } = await fixture(t);
  await send("/routine 0 8 * * * 汇总", topic);
  const routine = db.list("job")[0];
  await send("/wake " + routine.id + " | 核对进度");
  const p = db.list("panel")[0];
  assert.equal(p.destination, "team/root");
  assert.equal(await engine.click(click(p, "dismiss")), true);
  assert.equal(await engine.click(click(p, "dispatch")), false);
  assert.equal(db.list("dispatchReceipt").length, 0);
});

test("a committed dispatch survives restart, rechecks membership, and its receipt does not claim delivery after failure", async (t) => {
  const { engine, db, config, port, send } = await fixture(t);
  await send("/name 接收", topic);
  await send("/wake 接收 | 总结", direct);
  const p = db.list("panel")[0];
  engine.stopped = true;
  await engine.click(click(p, "dispatch"));
  assert.equal(db.list("dispatchReceipt").length, 1);
  port.includesMember = async () => false;
  const next = new Engine(config, db, port, {
    respond: async () => assert.fail(),
  });
  next.recover();
  await next.drain();
  reconcileDispatch(next);
  assert.equal(db.get("panel", p.id).phase, "expired");
  assert.equal(db.list("dispatchReceipt").length, 0);
  assert.equal(db.list("run").length, 0);
  await next.stop();
});
