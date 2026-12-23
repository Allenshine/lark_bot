import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./fixtures.js";
const dm = { chat: "home", dm: true };
const rule =
  '/onboard add launch 10s 25 | {"all":[{"path":"name","op":"prefix","value":"项目"}]} | 项目引导';
const event = {
  chat_id: "chat",
  operator_id: { open_id: "guest" },
  name: "项目 小组",
};
test("new chat uses the highest-priority matching rule once with the rule creator as actor", async (t) => {
  const { engine, db, send } = await fixture(t);
  assert.equal(await send(rule), "rejected");
  assert.equal(await send(rule, { ...dm, user: "guest" }), "rejected");
  assert.equal(await send(rule, dm), "command");
  assert.equal(
    await send(
      '/onboard add group 0 2 | {"all":[{"path":"operator","op":"eq","value":"guest"}]} | 通用引导',
      dm,
    ),
    "command",
  );
  await engine.handle("joined", event);
  await engine.handle("joined", event);
  assert.equal(db.first("SELECT count(*) n FROM queue WHERE sid='chat'").n, 1);
  assert.equal(db.list("run", "chat").length, 0);
  db.run("UPDATE queue SET due=0");
  await engine.drain();
  const r = db.list("run", "chat")[0];
  assert.equal(r.speaker, "owner");
  assert.equal(r.title, "项目引导");
  assert.equal(r.source, "onboard");
});
test("cancel a queued greeting on withdrawal, rule revocation or quiet mode", async (t) => {
  const { engine, db, send } = await fixture(t);
  await send(rule, dm);
  await engine.handle("joined", event);
  await engine.handle("left", event);
  assert.equal(db.first("SELECT state FROM queue").state, "cancelled");
  await engine.handle("joined", event);
  await send("/onboard pause launch", dm);
  await send("/onboard resume launch", dm);
  db.run("UPDATE queue SET due=0");
  await engine.drain();
  assert.equal(db.list("run", "chat").length, 0);
  await engine.handle("joined", { ...event, chat_id: "second" });
  db.put("quiet", "second", true);
  db.run("UPDATE queue SET due=0");
  await engine.drain();
  assert.equal(db.list("run", "second").length, 0);
});
test("an unmatched new chat only receives the guide and no other call is scheduled", async (t) => {
  const { send, engine, db } = await fixture(t);
  await send(rule, dm);
  await engine.handle("joined", { ...event, name: "日常闲聊" });
  assert.equal(db.list("demo", "chat").length, 1);
  assert.equal(db.list("run", "chat").length, 0);
});
