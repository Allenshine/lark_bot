import test from "node:test";
import assert from "node:assert/strict";
import { fixture, click } from "./fixtures.js";
import { consoleServer } from "../src/control.js";
import { ConnectionCheck } from "../src/connection-check.js";
import { Feishu } from "../src/feishu.js";

function observed(engine) {
  return engine.checks
    .snapshot()
    .checks.filter((x) => x.current)
    .map((x) => x.key);
}
test("a check in the current thread updates just one card and carries no model turn", async (t) => {
  const { engine, db, send } = await fixture(t);
  const topic = { thread: "thread", root: "root", mid: "unique" };
  await send("/验收", topic);
  await send("/验收", topic);
  const [p] = db.list("probe");
  assert.equal(db.list("probe").length, 1);
  assert.equal(db.get("out", p.mid).root, "root");
  assert.equal(await engine.click(click(p, "connect-test", "guest")), false);
  assert.equal(
    await engine.click(
      click(p, "connect-test", "owner", { open_chat_id: "other" }),
    ),
    false,
  );
  assert.equal(await engine.click(click(p, "connect-test")), true);
  assert.equal(await engine.click(click(p, "connect-test")), false);
  assert.equal(db.list("run").length, 0);
  const checks = observed(engine);
  assert.ok(
    checks.includes("mention") &&
      checks.includes("topic") &&
      checks.includes("refresh") &&
      checks.includes("check"),
  );
  assert.equal(checks.includes("model"), false);
  assert.equal(
    JSON.stringify(engine.checks.snapshot()).includes("owner"),
    false,
  );
  await assert.rejects(engine.checks.selfTest(), /专用应用/);
});
test("one administrator, explicit CLI action, no arbitrary recipients, no repeated private sends", async (t) => {
  const { engine, db, port, send } = await fixture(t, undefined, {
    demo: false,
    FEISHU_APP_ID: "sample",
  });
  const server = consoleServer(engine);
  const url = await server.listen();
  t.after(() => server.close());
  const target = { target: "single-configured-admin" };
  const call = (body, token = server.secret) =>
    fetch(url + "/api/ops/check", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  let sends = 0;
  port.privateCheck = async (user, card, uuid) => {
    sends++;
    assert.equal(user, "owner");
    assert.ok(uuid);
    assert.equal(card.schema, "2.0");
    return {
      chat_id: "private",
      message_id: await port.send(
        { chat: "private", sid: "private" },
        "interactive",
        card,
      ),
    };
  };
  assert.equal((await call(target)).status, 400);
  port.socket = { getConnectionStatus: () => ({ state: "connected" }) };
  assert.equal((await call(target, "other")).status, 403);
  assert.equal((await call({ ...target, user: "guest" })).status, 400);
  const checks = await Promise.all([call(target), call(target)]);
  assert.ok(checks.every((r) => r.status === 200));
  assert.equal(sends, 1);
  const row = db.list("probe")[0];
  assert.equal(engine.checks.progress().private, "sent");
  assert.ok(observed(engine).includes("direct"));
  assert.ok(!observed(engine).includes("check"));
  assert.equal(await engine.click(click(row, "connect-test")), true);
  assert.equal((await (await call(target)).json()).clicked, true);
  assert.equal(sends, 1);
  assert.equal(engine.checks.progress().private, "clicked");
  assert.match(JSON.stringify(db.get("demo", row.mid).body), /本私聊/);
  await send("other", { chat: "elsewhere", dm: true });
  assert.equal(engine.checks.progress().private, "clicked");
  await send("7 加 8 是多少？", { chat: "private", dm: true, mention: false });
  assert.equal(engine.checks.progress().private, "answered");
  assert.equal(engine.checks.progress().group, undefined);
  assert.deepEqual(new ConnectionCheck(engine).progress(), {});
  const old = engine.config.FEISHU_APP_ID;
  engine.config.FEISHU_APP_ID = "new";
  assert.ok(!new ConnectionCheck(engine).snapshot().checks.some((x) => x.when));
  engine.config.FEISHU_APP_ID = old;
});
test("adapter addresses an open ID only for an explicitly requested private test", async () => {
  const api = new Feishu({}, async (url, init) => {
    assert.equal(new URL(url).searchParams.get("receive_id_type"), "open_id");
    assert.equal(init.method, "POST");
    const body = JSON.parse(init.body);
    assert.equal(body.receive_id, "owner");
    assert.equal(body.uuid, "key");
    return Response.json({
      code: 0,
      data: { message_id: "private", chat_id: "chat" },
    });
  });
  api.token = "local";
  api.expiry = Date.now() + 10000;
  assert.equal(
    (await api.privateCheck("owner", {}, "key")).message_id,
    "private",
  );
});
