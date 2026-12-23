import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./fixtures.js";
import { ChatDirectory } from "../src/chat-directory.js";

test("room creation captures the original route before the request and shares one idempotent submission", async (t) => {
  const { engine, db, port, send, dest } = await fixture(t);
  await send("remember Friday");
  const m = { ...dest, key: "create-key" };
  const pending = Promise.withResolvers();
  const called = [];
  port.chat = async (...args) => {
    called.push(args);
    return pending.promise;
  };
  const one = engine.directory.make(m, "planning", ["owner"], { copy: true });
  const two = engine.directory.make(m, "planning", ["owner"], { copy: true });
  db.put("route", m.chat, "new-node");
  pending.resolve({ chat_id: "new-room" });
  const [row, duplicate] = await Promise.all([one, two]);
  assert.equal(row.uuid, duplicate.uuid);
  assert.equal(called.length, 1);
  assert.equal(called[0][3], row.uuid);
  assert.equal(row.phase, "ready");
  assert.equal(db.get("route", "new-room", "main"), "main");
  assert.match(JSON.stringify(db.get("history", "new-room")), /Friday/);
  await engine.directory.make(m, "planning", [], { copy: true });
  assert.equal(called.length, 1);
});
test("recovery of created rooms never repeats creation and does not overwrite an existing route", async (t) => {
  const { engine, db, dest, port } = await fixture(t);
  engine.session(dest);
  const entry = engine.directory.prepare(
    { ...dest, key: "X" },
    "room",
    ["owner"],
    { copy: true },
  );
  db.put("creation", "X", { ...entry, phase: "created", target: "busy" });
  db.put("route", "busy", "blue");
  port.chat = async () => assert.fail("must not call create again");
  const recovery = new ChatDirectory(engine);
  await recovery.reconcile();
  assert.equal(db.get("creation", "X").phase, "conflict");
  assert.equal(db.get("route", "busy"), "blue");
  assert.equal(db.get("history", "busy"), null);
});
test("a failed group notice retries after restart without duplicating the room or its message", async (t) => {
  const { engine, db, send, port } = await fixture(t);
  const normal = port.send.bind(port);
  let failed = false;
  port.send = async (target, ...params) => {
    if (target.chat.startsWith("local_") && !failed) {
      failed = true;
      throw Error("busy");
    }
    return normal(target, ...params);
  };
  await send("/chat topic 交付组 @guest", { people: ["guest"] });
  const row = db.list("creation")[0];
  assert.equal(row.phase, "bound");
  assert.equal(row.topic, true);
  assert.equal(row.name, "交付组");
  db.put("creation", row.key, { ...row, failedAt: 0 });
  await engine.directory.reconcile();
  await engine.directory.reconcile();
  assert.equal(db.get("creation", row.key).phase, "ready");
  assert.equal(db.list("demo", row.target).length, 1);
});
test("cross-session relay can disable implicit replies without losing the sender record", async (t) => {
  const { send, db } = await fixture(t);
  await send("init", { chat: "project" });
  await send("/send project [none] no relay");
  const sent = db.list("out").find((r) => r.back);
  assert.equal(sent.back.reply, false);
  assert.equal(sent.back.reaction, false);
  assert.equal(
    await send("response", {
      chat: "project",
      parent: sent.mid,
      mention: false,
    }),
    "ignore",
  );
});
