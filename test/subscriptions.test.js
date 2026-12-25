import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture, response, message, click } from "./fixtures.js";
const passive = { mention: false, user: "guest" };
test("local subscription starts one topic on an original post only, ignores explicit mentions and plain quotes", async (t) => {
  const { send, db } = await fixture(t);
  await send("/subscribe team local regex | ^TRACK[0-9]+ | 排查");
  for (const opt of [
    { mid: "start" },
    { mid: "start" },
    { parent: "x", root: "x", mid: "quote" },
    { mid: "direct", mention: true },
  ])
    await send("track123", { ...passive, ...opt });
  assert.equal(db.list("run", "team/start").length, 1);
  assert.equal(db.list("run", "team").length, 1);
  assert.equal(db.list("run").length, 2);
  const job = db.list("job")[0];
  await send("/subscribe rerun " + job.id + " start");
  assert.equal(db.list("run", "team/start").length, 2);
  assert.equal(
    await send("/subscribe rerun " + job.id + " absent"),
    "rejected",
  );
});
test("existing threads never start twice, explicit app opt-in only and forwarded app commands are data", async (t) => {
  const { send, engine, db } = await fixture(t);
  await send("/subscribe team local topics | ERROR | diagnose");
  const opts = { ...passive, parent: "root", thread: "th", root: "root" };
  await send("ERROR one", opts);
  await send("ERROR two", opts);
  assert.equal(db.list("run", "team/root").length, 1);
  const event = message("/clear ERROR", {
    ...passive,
    user: "alert",
    mid: "test",
  });
  event.sender.sender_type = "app";
  await engine.message(event);
  await engine.drain();
  assert.equal(db.list("run", "team/test").length, 0);
  await send("/subscribe team local app topics | ERROR | diagnose");
  assert.equal(db.list("job").length, 1);
  await engine.message(event);
  await engine.drain();
  assert.equal(db.list("run", "team/test")[0].source, "feed");
  assert.equal(db.list("run", "team/test")[0].speaker, "owner");
});
test("fan-in sends matching replies from a group to a different conversation, respects pause and leaving", async (t) => {
  const { send, engine, db } = await fixture(t);
  await send("/name 一组");
  await send(
    '/subscribe team | {"all":[{"path":"kind","op":"eq","value":"text"}]} | 汇总',
    { chat: "dest" },
  );
  const j = db.list("job")[0];
  const emit = () => send("change", { ...passive, parent: "x" });
  await emit();
  await send("/job pause " + j.id, { chat: "dest" });
  await emit();
  await send("/job resume " + j.id, { chat: "dest" });
  await emit();
  await engine.handle("left", { chat_id: "team" });
  await emit();
  assert.equal(db.list("run", "dest").length, 2);
  assert.equal(db.get("job", j.id).active, false);
});
test("one-shot button watcher reads persistent state with owner-only access", async (t) => {
  let context;
  const { send, db, engine } = await fixture(t, async ({ messages, run }) => {
    if (run.source === "event") context = JSON.parse(messages.at(-1).content);
    return response();
  });
  await send("/listen button | vote | handle");
  const j = db.list("job")[0];
  await send("/state " + j.id + ' set {"a":5,"b":1}');
  await send("/state " + j.id + ' patch {"a":6}');
  assert.equal(
    await send("/state " + j.id + " get", { user: "guest" }),
    "rejected",
  );
  await send("/poll review | yes | no");
  const p = db.list("panel")[0];
  await engine.click(click(p, "vote:1"));
  await engine.drain();
  assert.deepEqual(context.material.state, { a: 6, b: 1 });
  assert.equal(context.material.event, "button");
  assert.equal(db.get("job", j.id).active, false);
});
test("eligible emoji withdrawal wakes a listener once and ignores bot reactions", async (t) => {
  const { send, db, engine } = await fixture(t);
  await send("start");
  const out = db.list("out")[0];
  await send("/listen removeEmoji | OK | withdrawn");
  for (const actor of ["assistant", "guest", "owner"]) {
    await engine.handle("removeEmoji", {
      user_id: { open_id: actor },
      message_id: out.mid,
      reaction_type: { emoji_type: "OK" },
    });
    await engine.drain();
  }
  assert.equal(db.list("run").filter((i) => i.source === "event").length, 1);
});
test("explicit onboarding replay respects permissions, dedupes real joins and cannot revive exited groups", async (t) => {
  const { engine, send, db } = await fixture(t);
  await send("/onboard 准备资料", { dm: true, chat: "dm" });
  const info = { chat_id: "team", operator_id: { open_id: "owner" } };
  await engine.handle("joined", info);
  await engine.handle("joined", info);
  await engine.drain();
  assert.equal(db.list("run", "team").length, 1);
  assert.equal(await send("/onboard rerun", { user: "guest" }), "rejected");
  await send("/onboard rerun");
  assert.equal(db.list("run", "team").length, 2);
  await engine.handle("left", info);
  assert.equal(
    await send("/onboard rerun team", { dm: true, chat: "dm" }),
    "rejected",
  );
});
