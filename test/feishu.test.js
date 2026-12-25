import test from "node:test";
import assert from "node:assert/strict";
import { Feishu } from "../src/feishu.js";
import { inbound, unpack, posts, markdown, allow } from "../src/message.js";
import { progress, ballot, modelPicker } from "../src/cards.js";
import { message } from "./fixtures.js";

test("plain replies stay in the main chat, topic roots and descendants agree", () => {
  const get = (opts) => inbound(message("@_bot 好", opts), "assistant");
  assert.equal(get({ parent: "om_a", root: "om_a" }).sid, "team");
  assert.equal(get({ thread: "t", mid: "om_a" }).sid, "team/om_a");
  assert.equal(
    get({ thread: "t", mid: "om_b", root: "om_a" }).sid,
    "team/om_a",
  );
  assert.equal(get({}).text, "好");
  assert.equal(get({ user: "assistant" }), null);
});
test("solo, multi-person, topic and uncertain membership gates", () => {
  const msg = { speaker: "u", mentioned: false };
  const solo = { verified: true, count: 1 };
  const judge = (who) => who === "root";
  assert.equal(allow(msg, solo, judge), "restricted");
  assert.equal(allow(msg, { ...solo, people: ["root"] }, judge), "accept");
  assert.equal(allow(msg, { ...solo, topic: true }, judge), "ignore");
  assert.equal(allow(msg, { verified: true, count: 5 }, judge), "ignore");
  assert.equal(allow(msg, {}, judge), "ignore");
  assert.equal(allow({ ...msg, mentioned: true }, {}, judge), "restricted");
  assert.equal(allow({ ...msg, dm: true }, {}, judge), "accept");
});
test("rich messages preserve text, hyperlinks, images and non-bot mentions", () => {
  const data = unpack(
    "post",
    {
      zh_cn: {
        title: "资料",
        content: [
          [
            { tag: "at", user_id: "bot" },
            { tag: "at", user_id: "u", user_name: "Z" },
          ],
          [
            { tag: "a", text: "文档", href: "https://example.org" },
            { tag: "img", image_key: "img_a" },
          ],
        ],
      },
    },
    "bot",
  );
  assert.ok(
    data.text.includes("资料") &&
      data.text.includes("@Z") &&
      data.text.includes("https://example.org"),
  );
  assert.equal(data.files[0].key, "img_a");
  assert.equal(
    unpack("file", { file_key: "k", file_name: "prices.csv" }).files[0].name,
    "prices.csv",
  );
  assert.equal(
    unpack("interactive", {
      header: { title: { content: "例会" } },
      body: { elements: [{ tag: "markdown", content: "议程" }] },
    }).text,
    "例会\n议程",
  );
});
test("markdown protects inline code, does not notify everyone, and splits long unicode posts", () => {
  assert.equal(markdown("1~9 `1~9`"), "1 ~ 9 `1~9`");
  assert.equal(markdown('<at user_id="all">所有人</at>'), "@所有人");
  assert.equal(markdown("# 一级"), "#### 一级");
  const chunks = posts("测试😃".repeat(8500));
  assert.ok(chunks.length > 2);
  for (const c of chunks) {
    assert.ok(Buffer.byteLength(JSON.stringify(c)) < 30000);
    assert.ok(c.zh_cn.content[0][0].text.isWellFormed());
  }
});
test("real adapter serializes chat posts vs in-thread replies and deduplicates token refresh", async () => {
  const calls = [];
  const transport = async (url, options) => {
    calls.push([url, JSON.parse(options.body || "{}"), options.headers]);
    if (url.includes("tenant_access_token"))
      return Response.json({
        code: 0,
        tenant_access_token: "temporary",
        expire: 600,
      });
    return Response.json({ code: 0, data: { message_id: "om_sent" } });
  };
  const client = new Feishu({}, transport);
  await Promise.all([
    client.send({ chat: "x" }, "post", posts("hi")[0], "one"),
    client.send(
      { chat: "x", root: "om_1" },
      "interactive",
      { schema: "2.0" },
      "two",
    ),
  ]);
  assert.equal(calls.length, 3);
  const chat = calls.find(([u]) => u.includes("receive_id_type"));
  const thread = calls.find(([u]) => u.endsWith("om_1/reply"));
  assert.equal(chat[1].receive_id, "x");
  assert.equal(chat[1].reply_in_thread, undefined);
  assert.equal(thread[1].reply_in_thread, true);
  assert.equal(thread[1].uuid, "two");
  assert.equal(JSON.parse(thread[1].content).schema, "2.0");
  assert.equal(thread[2].Authorization, "Bearer temporary");
});
test("token renewal, download and API errors are distinct", async () => {
  let auth = 0,
    tries = 0;
  const client = new Feishu({}, async (url) => {
    if (url.includes("tenant_access_token"))
      return Response.json({
        tenant_access_token: String(++auth),
        expire: 600,
      });
    if (url.endsWith("/info"))
      return Response.json(
        ++tries === 1 ? { code: 99991663 } : { bot: { open_id: "self" } },
      );
    if (url.includes("resources")) return new Response("sample");
    return Response.json({ code: 999, msg: "no access" });
  });
  assert.equal(await client.identify(), "self");
  assert.equal(auth, 2);
  assert.equal(
    (await client.download("m", { key: "a", kind: "file" })).toString(),
    "sample",
  );
  await assert.rejects(() => client.recall("m"), /no access/);
});
test("card payloads have callback values, bounded size and correct state transitions", () => {
  const r = {
    id: "run",
    state: "running",
    title: "任务",
    model: "local",
    start: Date.now(),
    steps: Array(180).fill("汉".repeat(300)),
  };
  for (const [state, key] of [
    ["running", "stop"],
    ["failed", "resume"],
    ["stopped", "resume"],
    ["done", null],
  ]) {
    const data = progress({ ...r, state });
    assert.ok(Buffer.byteLength(JSON.stringify(data)) < 29000);
    const actions = data.body.elements
      .flatMap((x) => x.columns || [])
      .flatMap((c) => c.elements)
      .filter((b) => b.tag === "button")
      .map((b) => b.behaviors[0].value.key);
    assert.ok(actions.includes("details"));
    assert.equal(actions.includes("handover"), state !== "running");
    assert.deepEqual(
      actions.filter((x) => ["stop", "resume"].includes(x)),
      key ? [key] : [],
    );
  }
  const card = ballot({
    id: "p",
    kind: "ack",
    people: ["a"],
    votes: {},
    question: "可以吗",
  });
  assert.equal(card.schema, "2.0");
  assert.equal(
    card.body.elements.find((x) => x.tag === "column_set").columns[1]
      .elements[0].behaviors[0].value.ref,
    "p",
  );
  assert.equal(
    modelPicker({ id: "m", model: "one" }, ["one"]).config.update_multi,
    true,
  );
});
test("attachment access denial never retries via bot-owned endpoints or exposes message identifiers", async () => {
  const urls = [];
  const api = new Feishu({}, async (raw) => {
    urls.push(new URL(raw).pathname);
    if (raw.includes("/resources/"))
      return Response.json(
        { code: 99991672, msg: "sensitive platform detail" },
        { status: 400 },
      );
    if (raw.endsWith("/files"))
      return Response.json({ code: 0, data: { file_key: "fixture" } });
    if (raw.endsWith("/files/fixture")) return new Response("payload");
    throw Error("wrong endpoint");
  });
  api.token = "fixture";
  api.expiry = Date.now() + 30000;
  await assert.rejects(
    api.download("private-message", { kind: "file", key: "private-key" }),
    (e) => {
      assert.equal(e.feishuCode, 99991672);
      assert.doesNotMatch(e.message, /sensitive|private-/);
      assert.match(e.message, /im:message:readonly/);
      return true;
    },
  );
  assert.equal(urls.length, 1);
  assert.deepEqual(await api.verifyUpload("test.txt", Buffer.from("payload")), {
    kind: "file",
    bytes: 7,
    identical: true,
  });
});
