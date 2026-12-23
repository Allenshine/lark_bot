import { test } from "node:test";
import assert from "node:assert/strict";
import { consoleServer } from "../src/control.js";
import { grant, revoke } from "../src/bot-api.js";
import { fixture, response } from "./fixtures.js";

async function create(t, model) {
  const f = await fixture(t, model);
  const { engine, db, dest } = f;
  engine.session(dest);
  const control = consoleServer(engine);
  const url = await control.listen();
  t.after(() => control.close());
  const auth = grant(db, "owner", { chats: ["team", "topic"], write: true });
  const api = async (path, params, token = auth) => {
    const res = await fetch(url + "/api/bot/" + path, {
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
      },
      method: params ? "POST" : "GET",
      body: params ? JSON.stringify(params) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };
  return { ...f, api, auth };
}
test("bot credentials are independent, scoped, expiring and subject to membership every time", async (t) => {
  const { api, db, port, auth } = await create(t);
  assert.equal((await api("me", null, "fake")).status, 401);
  assert.equal((await api("me")).body.open_id, "owner");
  assert.equal((await api("chats")).body.chats.length, 1);
  assert.equal(
    (await api("chats/team/conversations")).body.conversations.length,
    1,
  );
  assert.equal((await api("conversations/other")).status, 404);
  assert.equal(
    (
      await api(
        "conversations/team/messages",
        { text: "hi" },
        grant(db, "guest", { chats: ["team"] }),
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await api(
        "conversations/team",
        null,
        grant(db, "outsider", { chats: ["team"] }),
      )
    ).status,
    403,
  );
  port.includesMember = async () => {
    throw Error("disconnected");
  };
  assert.equal((await api("conversations/team")).status, 503);
  revoke(db, auth);
  assert.equal((await api("me")).status, 401);
});
test("simultaneous relay keys deliver one labeled card, state and a pageable verified transcript", async (t) => {
  const { api, engine, db } = await create(t, async () => response("收到"));
  const path = "conversations/team/messages";
  const input = { text: "next", idempotencyKey: "same" };
  const [a, b] = await Promise.all([api(path, input), api(path, input)]);
  assert.equal(a.status, 202);
  assert.equal(a.body.messageId, b.body.messageId);
  await engine.drain();
  const state = await api(path + "/" + a.body.messageId);
  assert.equal(state.body.state, "completed");
  assert.equal(state.body.replies[0].text, "收到");
  assert.equal(db.list("proxy").length, 1);
  assert.equal((await api(path, { ...input, text: "changed" })).status, 409);
  assert.equal((await api(path, { text: "/admin list" })).status, 400);
  assert.equal((await api(path, { text: "长".repeat(12000) })).status, 413);
  const page = (await api(path + "?limit=2")).body;
  assert.ok(page.nextCursor);
  assert.equal(page.items.at(-1).event, "finish");
  assert.ok(
    (await api(path + "?cursor=" + page.nextCursor)).body.items.every(
      (x) => x.recordId < page.nextCursor,
    ),
  );
  const uri = "conversations/team/records/" + page.items[0].recordId;
  assert.equal((await api(uri + "?hash=bad")).status, 409);
  assert.ok(JSON.parse((await api(uri)).body.text).text);
  const wait = (
    await api("conversations/team/replies?after=2000-01-01T00%3A00%3A00Z")
  ).body;
  assert.equal(wait.isReplied, true);
  assert.equal(wait.replies[0].text, "收到");
});
test("a topic request stays anchored to its relay card and cannot read another room", async (t) => {
  const { api, engine, db } = await create(t);
  const topic = (await api("chats/topic/topics", { text: "hello" })).body;
  await engine.drain();
  const sid = topic.sid;
  assert.equal(sid, "topic/" + topic.messageId);
  assert.equal(
    (await api("conversations/" + encodeURIComponent(sid))).body.rounds.length,
    1,
  );
  assert.equal(db.list("run", sid).length, 1);
  assert.equal(
    (await api("conversations/team/messages/" + topic.messageId)).status,
    404,
  );
  assert.equal(
    (
      await api("conversations/" + encodeURIComponent(sid) + "/messages", {
        text: "test",
      })
    ).status,
    202,
  );
  await engine.drain();
});
