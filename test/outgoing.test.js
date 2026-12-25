import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./fixtures.js";
import { Feishu } from "../src/feishu.js";
import { tokenCount } from "../src/token-count.js";
import { postSummary } from "../src/typography.js";
test("reply anchors to a known message, thread switch, explicit reflux, edit ownership and refreshed receipts", async (t) => {
  const { db, send, port } = await fixture(t);
  const sent = [];
  const original = port.send.bind(port);
  port.send = async (target, ...args) => {
    sent.push(target);
    return original(target, ...args);
  };
  await send("question", { chat: "dest", mid: "userpost" });
  await send("other", { chat: "other" });
  assert.equal(await send("/reply other userpost fake"), "rejected");
  await send("/reply dest userpost --thread [none] 会议周三");
  const item = db.list("out").find((x) => x.back);
  assert.equal(item.sid, "dest/userpost");
  assert.ok(
    sent.some((x) => x.replyTo === "userpost" && x.root === "userpost"),
  );
  assert.equal(
    await send("/edit " + item.mid + " xx", { chat: "other" }),
    "rejected",
  );
  assert.equal(
    await send("/edit " + item.mid + " xx", { user: "guest" }),
    "rejected",
  );
  await send("/edit " + item.mid + " 会议周四");
  assert.match(postSummary(db.get("demo", item.mid).body), /周四/);
  assert.match(db.get("relayContext", item.mid).text, /周四/);
  assert.equal(
    await send("/reflux " + item.mid + " 确认", { chat: "dest" }),
    "rejected",
  );
  const opts = {
    chat: "dest",
    thread: "t",
    root: "userpost",
    mid: "confirmation",
  };
  await send("/reflux " + item.mid + " 确认", opts);
  await send("/reflux " + item.mid + " 确认", opts);
  assert.equal(db.list("run", "team").length, 1);
  assert.equal(db.list("run", "team")[0].source, "transfer");
});
test("notification edits replace only the author's outbound notice, never action panels", async (t) => {
  const { send, db } = await fixture(t);
  await send("question", { chat: "dest" });
  await send("/send-card dest 发布 | 已就绪");
  const item = db.list("out").find((x) => x.back);
  await send("/edit " + item.mid + " 延后 | 变更");
  assert.equal(db.get("demo", item.mid).body.header.title.content, "延后");
  await send("/send dest <quickreply>继续</quickreply>");
  const p = db.list("panel")[0];
  assert.equal(await send("/edit " + p.mid + " 替换 | 变更"), "rejected");
});
test("wire format for reply and post edits", async () => {
  const calls = [];
  const api = new Feishu({}, async (url, opts) => {
    calls.push([new URL(url).pathname, opts.method, JSON.parse(opts.body)]);
    return Response.json({ data: { message_id: "sent" } });
  });
  api.token = "fake";
  api.expiry = Date.now() + 60000;
  await api.send({ chat: "dest", replyTo: "source" }, "post", {});
  await api.editPost("sent", { zh_cn: {} });
  assert.match(calls[0][0], /source\/reply$/);
  assert.equal(calls[0][2].reply_in_thread, false);
  assert.deepEqual(calls[1], [
    "/open-apis/im/v1/messages/sent",
    "PUT",
    { msg_type: "post", content: '{"zh_cn":{}}' },
  ]);
});
test("token counts apply the same tokenizer to raw text and scoped attachments", async (t) => {
  const { send, engine } = await fixture(t);
  const tools = engine.tools;
  const sample = "Hello world";
  await tools.write("team", "test.txt", sample);
  const a = await tokenCount(tools, "team", "file", "test.txt");
  assert.equal(a.tokens, 2);
  assert.deepEqual(a, await tokenCount(tools, "team", "text", sample));
  assert.equal(await send("/tokens text 中文"), "command");
  assert.equal(
    await send("/tokens file test.txt", { chat: "other" }),
    "rejected",
  );
});
import { resource } from "../src/resources.js";
import { swatch } from "./picture.js";
import { click } from "./fixtures.js";
test("mixed image, button and text retain their order and cannot disclose other session resources", async (t) => {
  const { db, engine, dest } = await fixture(t);
  const ref = await resource(engine, dest, "sample.png", swatch(10, 20, 30));
  const send = (target, text) => engine.delivery.rich(target, text);
  const types = (ids) => ids.map((i) => db.get("demo", i).type);
  assert.deepEqual(
    types(
      await send(dest, "before" + ref + "<quickreply>继续</quickreply>after"),
    ),
    ["post", "image", "interactive", "post"],
  );
  assert.deepEqual(types(await send(dest, "`" + ref + "`")), ["post"]);
  assert.deepEqual(types(await send({ ...dest, sid: "elsewhere" }, ref)), [
    "post",
  ]);
  const key = ref.match(/picture-[0-9a-f]+/)[0];
  db.put("picture", key, { ...db.get("picture", key), expires: 0 });
  assert.deepEqual(types(await send(dest, ref)), ["post"]);
  await assert.rejects(() =>
    resource(engine, dest, "x.png", Buffer.from("bad")),
  );
});
test("per-person signoff buttons prevent a peer from signing the wrong seat and require proxy confirmation UI", async (t) => {
  const { send, engine, db } = await fixture(t);
  await send("/ack @a @b 发布 | @proxy", { people: ["a", "b", "proxy"] });
  const p = db.list("panel")[0];
  const rows = db
    .get("demo", p.mid)
    .body.body.elements.filter((x) => x.tag === "column_set");
  assert.equal(rows.length, 2);
  const [a, proxy] = rows[0].columns.slice(1).map((c) => c.elements[0]);
  assert.ok(proxy.confirm);
  const key = a.behaviors[0].value.key;
  assert.equal(await engine.click(click(p, key, "b")), false);
  assert.equal(await engine.click(click(p, key, "a")), true);
  assert.equal(db.get("panel", p.id).votes.a, "a");
});
test("share link requires explicit administrator command and a connected group, validates the adapter response", async (t) => {
  const { send, port } = await fixture(t);
  const api = new Feishu({}, async (url, opts) => {
    assert.equal(opts.method, "POST");
    assert.match(url, /chats\/team\/link$/);
    assert.deepEqual(JSON.parse(opts.body), { validity_period: "permanently" });
    return Response.json({
      data: { share_link: "https://example.invalid/one" },
    });
  });
  api.token = "fake";
  api.expiry = Date.now() + 60000;
  port.share = api.share.bind(api);
  assert.equal(await send("/chat link", { user: "guest" }), "rejected");
  assert.equal(await send("/chat link"), "command");
  assert.equal(await send("/chat link", { chat: "dm", dm: true }), "rejected");
  assert.equal(
    await send("/chat link team", { chat: "dm", dm: true }),
    "command",
  );
});
