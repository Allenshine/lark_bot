import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture, click, response, message } from "./fixtures.js";
import { wake } from "../src/jobs.js";
import { withReceipts } from "../src/relay-context.js";

test("a topic model change applies to its group and to independently created topics", async (t) => {
  const { engine, send, db, config } = await fixture(t);
  const topic = { root: "topic", thread: "one" };
  await send("/model", topic);
  const p = db.list("panel")[0];
  await engine.click(click(p, "model:1"));
  await engine.click(click(p, "effort:high"));
  await send("group");
  await send("different topic", { root: "another", thread: "two" });
  for (const r of db.list("run")) {
    assert.equal(r.model, config.MODELS[1]);
    assert.equal(r.effort, "high");
  }
  await send("unrelated", { chat: "room" });
  assert.equal(db.list("run", "room")[0].model, config.MODELS[0]);
  await send("/chat project", topic);
  const room = db.list("creation")[0].target;
  assert.equal(db.get("session", room).model, config.MODELS[1]);
  await send("/model default " + config.MODELS[1]);
  await send("/model default " + config.MODELS[0]);
  await send("follow default", topic);
  assert.equal(db.list("run", "team/topic")[0].model, config.MODELS[0]);
  assert.equal(db.get("session", room).model, undefined);
});

test("changing effort on an older model card preserves the new model", async (t) => {
  const { db, engine, send, config } = await fixture(t);
  await send("/model");
  const p = db.list("panel")[0];
  await send("/model " + config.MODELS[1]);
  assert.equal(await engine.click(click(p, "effort:high")), true);
  assert.equal(db.get("session", "team").model, config.MODELS[1]);
});

test("relay text stays in its destination and waits for a user question", async (t) => {
  const requests = [];
  const { send, db, engine } = await fixture(t, async ({ messages }) => {
    requests.push(JSON.parse(messages.at(-1).content));
    return response();
  });
  const option = { chat: "project", root: "meeting", thread: "two" };
  await send("init", option);
  await send("/send project/meeting [none] 周五验收");
  await send("/send project/meeting [none] 带上截图");
  const sid = "project/meeting";
  assert.equal(db.list("run", sid).length, 1);
  await send("/debug", option);
  await send("another topic", { ...option, root: "else" });
  const session = db.get("session", sid);
  engine.enqueue(wake(session, "clock", "timer"));
  await engine.drain();
  assert.equal(requests.at(-1).notices, undefined);
  assert.equal(db.list("relayContext", sid).length, 2);
  await send("时间和交付物是什么", option);
  const received = requests.at(-1).notices;
  assert.deepEqual(
    received.map((x) => x.text),
    ["周五验收", "带上截图"],
  );
  assert.equal(db.list("relayContext", sid).length, 0);
  assert.deepEqual(Object.keys(received[0]).sort(), ["at", "mid", "text"]);
  await send("再问一次", option);
  assert.equal(requests.at(-1).notices, undefined);
  await send("/send project/meeting [none] 不应保留");
  await send("/clear", option);
  assert.equal(db.list("relayContext", sid).length, 0);
});

test("a rollback leaves pending notices available until the checkpoint is durable", async (t) => {
  const { db, send } = await fixture(t);
  await send("init", { chat: "dest" });
  await send("/send dest body");
  const slot = { checkpoint: { db }, run: { id: "turn" } };
  const input = { sid: "dest", source: "chat" };
  assert.throws(
    () =>
      withReceipts(slot, input, () => {
        throw Error("disk");
      }),
    /disk/,
  );
  assert.equal(db.list("relayContext", "dest").length, 1);
});

test("receipts enter an already running turn when a new message steers it", async (t) => {
  const first = Promise.withResolvers(),
    wait = Promise.withResolvers();
  const requests = [];
  const { db, engine } = await fixture(t, async ({ messages }) => {
    requests.push(JSON.parse(messages.at(-1).content));
    if (requests.length === 1) {
      first.resolve();
      await wait.promise;
    }
    return response("ok");
  });
  await engine.message(message("开始", { chat: "dest" }));
  await first.promise;
  await engine.message(message("/send dest 核对库存"));
  await engine.message(message("有什么通知", { chat: "dest" }));
  wait.resolve();
  await engine.drain();
  assert.equal(requests.length, 2);
  assert.equal(requests.at(-1).notices[0].text, "核对库存");
  assert.equal(db.list("run", "dest").length, 1);
  assert.equal(db.list("relayContext").length, 0);
});
