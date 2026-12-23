import { test } from "node:test";
import assert from "node:assert/strict";
import { consoleServer } from "../src/control.js";
import { fixture, call, response, message } from "./fixtures.js";
import { inbound } from "../src/message.js";
import { redeem, invalidate } from "../src/console-access.js";
import { hash, clean } from "../src/store.js";

test("one-use private console code is not archived, cannot be replayed, and loses authority on revocation", async (t) => {
  const { engine, db, port, send } = await fixture(t, undefined, {
    demo: false,
  });
  const dm = { dm: true, chat: "private" };
  const server = consoleServer(engine);
  const url = await server.listen();
  t.after(() => server.close());
  let code;
  const sendNormally = port.send.bind(port);
  port.send = async (target, type, data) => {
    if (type !== "text") return sendNormally(target, type, data);
    code = data.text.match(/join_[\w-]+/)[0];
    return "test";
  };
  assert.equal(await send("/ops token"), "rejected");
  assert.equal(await send("/ops token", { ...dm, user: "guest" }), "rejected");
  assert.equal(code, undefined);
  await send("/ops token", dm);
  assert.equal(
    db.first("SELECT count(*) n FROM objects WHERE instr(body,?)", code).n,
    0,
  );
  assert.doesNotMatch(clean(code), /join_/);
  assert.doesNotMatch(inbound(message(code), "assistant").text, /join_/);
  const exchange = () =>
    fetch(url + "/api/ops/exchange", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code }),
    });
  const res = await exchange();
  assert.equal(res.status, 200);
  const { token } = await res.json();
  assert.equal((await exchange()).status, 401);
  const check = async () =>
    (
      await fetch(url + "/api/state", {
        headers: { Authorization: "Bearer " + token },
      })
    ).status;
  assert.equal(await check(), 200);
  db.delete("admin", "owner");
  assert.equal(await check(), 401);
  db.put("admin", "owner", "owner");
  assert.equal(await check(), 401);
  await send("/ops token", dm);
  const entry = db.get("opsKey", hash(code));
  db.put("opsKey", hash(code), { ...entry, expires: 0 }, "owner");
  assert.equal(redeem(engine, code), null);
  await send("/ops token", dm);
  invalidate(engine, "owner");
  assert.equal((await exchange()).status, 401);
});
test("feedback preserves source and response IDs, ignores quiet chats and later tool steps", async (t) => {
  let n = 0;
  const { db, send } = await fixture(t, async ({ functions }) => {
    if (!functions.some((x) => x.name === "conclusion"))
      return response("quiet");
    n++;
    if (n === 1 || n === 4)
      return call("conclusion", { summary: "解决疑问", category: "咨询" });
    if (n === 2) return call("tasks", {});
    return response("已答复");
  });
  await send("待澄清");
  assert.equal(db.list("panel").length, 0);
  await send("问题详情", { mid: "question" });
  const row = db.list("panel")[0];
  assert.equal(row.category, "咨询");
  assert.deepEqual(row.questionIds, ["question"]);
  assert.equal(row.answerIds.length, 1);
  assert.equal(
    await send("/feedback show " + row.id, { chat: "other" }),
    "rejected",
  );
  assert.equal(await send("/feedback show " + row.id), "command");
  await send("/quiet on");
  await send("继续问");
  assert.equal(n, 5);
  assert.equal(db.list("panel").length, 1);
});
