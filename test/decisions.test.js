import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture, click } from "./fixtures.js";
import { marks, requirements, reviseSeats } from "../src/decisions.js";
import { ballot } from "../src/cards.js";

test("concurrent callbacks freeze an exact threshold and enqueue one continuation", async (t) => {
  const { send, db, engine } = await fixture(t);
  await send("/ack [2] @a @b @c 通过吗 || 继续生成结果", {
    people: ["a", "b", "c"],
  });
  const p = db.list("panel")[0];
  assert.doesNotMatch(JSON.stringify(ballot(p)), /继续生成结果/);
  const accepted = await Promise.all(
    p.people.map((who) => engine.click(click(p, "ack", who))),
  );
  await engine.drain();
  assert.equal(accepted.filter(Boolean).length, 2);
  assert.equal(Object.keys(db.get("panel", p.id).signedAt).length, 2);
  assert.equal(db.list("run").length, 1);
  assert.match(db.get("request", db.list("run")[0].id).text, /继续生成结果/);
  assert.equal(await engine.click(click(p, "ack", "c")), false);
});
test("a new roster discards removed votes, preserves other timestamps and can close the card", async (t) => {
  const { engine, db, dest } = await fixture(t);
  const p = await engine.ask(dest, {
    kind: "ack",
    people: ["a", "b", "c"],
    question: "read?",
    proxy: "delegate",
  });
  assert.equal(await engine.click(click(p, "proxy:a", "other")), false);
  await engine.click(click(p, "proxy:a", "delegate"));
  await engine.click(click(p, "ack", "b"));
  const before = db.get("panel", p.id).signedAt.a;
  await assert.rejects(
    reviseSeats(engine, { ...dest, speaker: "guest" }, p.id, ["a"]),
  );
  await assert.rejects(reviseSeats(engine, dest, p.id, ["delegate"]));
  const updated = await reviseSeats(engine, dest, p.id, ["a", "d"]);
  assert.deepEqual(updated.votes, { a: "delegate" });
  assert.equal(updated.signedAt.a, before);
  assert.equal(updated.mid, p.mid);
  await reviseSeats(engine, dest, p.id, ["a"]);
  await engine.drain();
  assert.equal(db.get("panel", p.id).state, "done");
  assert.equal(db.list("run").length, 1);
  await assert.rejects(reviseSeats(engine, dest, p.id, ["c"]));
  assert.throws(() => requirements({ ...p, threshold: "4" }));
});
test("multi records repeated clicks but consumes redelivery of the same event only once", async (t) => {
  const { engine, db, send } = await fixture(t);
  await send("/poll [multi 验收/入口] 好用吗 | 是=>谢谢{name} | 否");
  const p = db.list("panel")[0];
  for (const id of ["1", "1", "2"]) {
    engine.receive("button", {
      header: { event_id: id },
      event: click(p, "vote:0"),
    });
    await Promise.all([...engine.handlers.values()]);
  }
  assert.equal(marks(db, p.sid, "验收").length, 2);
  assert.equal(marks(db, p.sid, "验").length, 0);
  assert.equal(marks(db, "elsewhere", "验收").length, 0);
  assert.deepEqual(db.get("panel", p.id).tally, [2, 0]);
  assert.match(
    JSON.stringify(ballot(db.get("panel", p.id))),
    /谢谢<at id=owner/,
  );
  assert.equal(db.list("run").length, 0);
});
test("latest suppresses equal selections on different cards, respects chat boundaries, can wake the model", async (t) => {
  const { engine, db, send } = await fixture(t);
  const cmd = "/poll [latest Project/QA wake] 上线吗 | 是 | 否";
  await send(cmd);
  const first = db.list("panel")[0];
  assert.ok(await engine.click(click(first, "vote:0")));
  await engine.drain();
  await send(cmd);
  const second = db.list("panel")[0];
  assert.notEqual(second.id, first.id);
  assert.equal(await engine.click(click(second, "vote:0")), false);
  assert.ok(await engine.click(click(second, "vote:1")));
  await engine.drain();
  assert.equal(db.list("run", "team").length, 2);
  await send(cmd, { chat: "other" });
  const third = db.list("panel", "other")[0];
  assert.ok(await engine.click(click(third, "vote:1")));
  await engine.drain();
  assert.equal(marks(db, "other", "Project").length, 1);
  assert.equal(marks(db, "team", "Project").length, 2);
});
test("any mode rejects wrong-message, stale and wrong-chat callbacks", async (t) => {
  const { db, engine, send } = await fixture(t);
  await send("/ack [any] 评审", { people: ["a", "b"] });
  const p = db.list("panel")[0];
  assert.equal(
    await engine.click(click(p, "ack", "a", { open_chat_id: "other" })),
    false,
  );
  assert.equal(
    await engine.click(click(p, "ack", "a", { open_message_id: "wrong" })),
    false,
  );
  db.put("panel", p.id, { ...p, created: 0 });
  assert.equal(await engine.click(click(p, "ack", "a")), false);
  db.put("panel", p.id, p);
  assert.equal(await engine.click(click(p, "ack", "b")), true);
  await engine.drain();
  assert.equal(db.get("panel", p.id).state, "done");
});
