import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture, click, message, response } from "./fixtures.js";
import { postSummary } from "../src/typography.js";
import { replyParts } from "../src/reply-parts.js";
import { selection } from "../src/plans.js";
import { redeem } from "../src/console-access.js";
import { Feishu } from "../src/feishu.js";

const topic = { thread: "t", root: "root" };
test("diagnostic shows the triggering ID, previous actor, scope and preexisting session in a post", async (t) => {
  const { db, send } = await fixture(t);
  await send("/debug", { mid: "initial" });
  const last = () =>
    postSummary(db.list("demo").find((x) => x.type === "post").body);
  assert.match(last(), /initial/);
  assert.match(last(), /session.*none/);
  await send("question", { ...topic, user: "guest" });
  await send("/debug", { ...topic, mid: "latest" });
  assert.match(last(), /chat_id.*team\/root/);
  assert.match(last(), /chat_type.*group/);
  assert.match(last(), /speaker.*guest/);
  assert.match(last(), /sender.*owner/);
});
test("clear interrupts an active conversation and cancels held inputs without touching another thread", async (t) => {
  const entered = Promise.withResolvers();
  const { engine, db } = await fixture(t, async ({ signal }) => {
    entered.resolve();
    await new Promise((resolve) =>
      signal.addEventListener("abort", resolve, { once: true }),
    );
    signal.throwIfAborted();
  });
  await engine.message(message("/clear", { mid: "unused" }));
  assert.equal(db.get("demo", "unused").emoji, "ThumbsDown");
  db.put("history", "team/other", [{ content: "keep" }]);
  await engine.message(message("in flight"));
  await entered.promise;
  engine.enqueue(
    {
      key: "future",
      sid: "team",
      chat: "team",
      speaker: "owner",
      text: "pending",
      source: "chat",
    },
    Date.now() + 60000,
  );
  await engine.message(message("/clear", { mid: "clear" }));
  assert.equal(db.get("demo", "clear").emoji, "DONE");
  assert.equal(db.get("session", "team").speaker, undefined);
  assert.equal(db.get("history", "team/other")[0].content, "keep");
  assert.equal(engine.hasContext("team"), false);
  assert.equal(
    db.first("select state from queue where key='future'").state,
    "cancelled",
  );
  assert.equal(db.list("snapshot", "team").length, 0);
  assert.equal(db.list("demo").filter((x) => x.type === "post").length, 0);
});
test("operator prompt carries quoted material and retains original speaker", async (t) => {
  let info;
  const { db, send } = await fixture(t, async ({ messages, run }) => {
    info = { user: JSON.parse(messages.at(-1).content), run };
    return response("ok");
  });
  await send("origin", { user: "guest", mid: "initial" });
  await send("/keep pick this", { parent: "initial" });
  assert.equal(info.run.speaker, "guest");
  assert.equal(info.user.quotes[0].text, "origin");
  assert.equal(db.get("session", "team").speaker, "guest");
  assert.equal(await send("/keep x", { user: "guest" }), "rejected");
});
test("a group administrator receives the login code only by private delivery, renewal invalidates prior grants", async (t) => {
  const { db, send, port, engine } = await fixture(t, undefined, {
    demo: false,
  });
  let text;
  const api = new Feishu({}, async (url, opts) => {
    const body = JSON.parse(opts.body);
    assert.equal(new URL(url).searchParams.get("receive_id_type"), "open_id");
    assert.equal(body.receive_id, "owner");
    text = JSON.parse(body.content).text;
    return Response.json({ data: { message_id: "private" } });
  });
  api.token = "fake";
  api.expiry = Date.now() + 60000;
  const reactions = [];
  port.react = async (mid, emoji) => {
    reactions.push([mid, emoji]);
    return "sent";
  };
  port.privateText = api.privateText.bind(api);
  await send("/ops token", { mid: "request" });
  const value = text.match(/join_[\w-]+/)[0];
  assert.deepEqual(reactions, [["request", "DONE"]]);
  assert.equal(db.list("out").length, 0);
  assert.doesNotMatch(JSON.stringify(db.list("demo")), /join_/);
  const { token } = redeem(engine, value);
  await send("/ops token", { mid: "second" });
  assert.equal(db.list("opsKey").filter((k) => k.type === "access").length, 0);
  assert.ok(token);
});
test("personal payer overrides inherit across threads, release falls back to group and enforcement prevents opting out", async (t) => {
  const { send, db, engine } = await fixture(t, undefined, {
    personal: new Map([
      ["owner", "test"],
      ["guest", "test"],
    ]),
  });
  const payer = () =>
    selection(engine, db.get("session", "team/root"), "owner").payer;
  await send("/sponsor on", { user: "guest" });
  await send("/sponsor status", topic);
  assert.equal(payer(), "guest");
  await send("/sponsor off", topic);
  assert.equal(payer(), "guest");
  await send("/sponsor on", topic);
  assert.equal(payer(), "owner");
  await send("/sponsor off", topic);
  assert.equal(payer(), "guest");
  await send("/agentplan logout", { user: "guest" });
  assert.equal(payer(), "team");
  await send("/agentplan on");
  await send("/agentplan enforce on");
  assert.equal(await send("/agentplan off"), "rejected");
  assert.equal(payer(), "owner");
});
test("large model catalogs keep selections accessible without overwriting the chosen model on navigation", async (t) => {
  const models = Array.from({ length: 26 }, (_, i) => "local-" + i);
  const { send, db, engine } = await fixture(t, undefined, { MODELS: models });
  await send("/model");
  const [panel] = db.list("panel");
  assert.equal(await engine.click(click(panel, "page:3")), false);
  assert.equal(await engine.click(click(panel, "page:2")), true);
  assert.match(JSON.stringify(db.get("demo", panel.mid)), /local-25/);
  assert.equal(await engine.click(click(panel, "model:25")), true);
  assert.equal(db.get("session", "team").model, "local-25");
  assert.equal(await send("/model default", { user: "guest" }), "rejected");
});
test("code examples stay literal, quick replies are grouped, and controls preserve order", () => {
  const sample = "`<quickreply>a</quickreply>`";
  const parts = replyParts(
    sample +
      "\n<quickreply>甲</quickreply>  <quickreply>乙</quickreply>下一个<quickreply>丙</quickreply>",
  );
  assert.deepEqual(
    parts.map((p) => p.text?.trim() || p.items.map((x) => x.label)),
    [sample, ["甲", "乙"], "下一个", ["丙"]],
  );
  assert.equal(
    replyParts("```xml\n<quickreply>code</quickreply>\n```")[0].kind,
    undefined,
  );
});
test("model-produced buttons are independent of progress, freeze after one click, and wake the original topic", async (t) => {
  const { send, db, engine } = await fixture(t, async ({ run }) =>
    response(
      run.source === "chat"
        ? "确认哪项？<quickreply>设计</quickreply><quickreply>开发</quickreply>"
        : "已收到",
    ),
  );
  await send("give choices", topic);
  const [p] = db.list("panel");
  assert.equal(p.kind, "quick");
  const [run] = db.list("run");
  assert.equal(run.answerIds.at(-1), p.mid);
  assert.equal(await engine.click(click(p, "vote:1", "guest")), true);
  assert.equal(await engine.click(click(p, "vote:0")), false);
  await engine.drain();
  const [next] = db.list("run");
  assert.equal(next.sid, "team/root");
  assert.equal(next.title, "开发");
  assert.equal(next.speaker, "guest");
  assert.match(JSON.stringify(db.get("demo", p.mid).body), /disabled/);
});
test("mark tags persist separate machine values and labels, remain silent, and support per-button wake", async (t) => {
  const { engine, db, send } = await fixture(t);
  await send("open", { chat: "other" });
  await send(
    '/send other [none] <mark key="ops/qa" mode="per-user" value="yes" response="谢谢{name}">完成</mark> <mark key="ops/qa" mode="per-user" wake="true">求助</mark>',
  );
  const [p] = db.list("panel");
  assert.equal(p.options.length, 2);
  const before = db.list("run").length;
  assert.ok(await engine.click(click(p, "vote:0")));
  assert.equal(db.list("mark")[0].option, "yes");
  assert.equal(db.list("run").length, before);
  assert.ok(await engine.click(click(p, "vote:1", "guest")));
  await engine.drain();
  assert.equal(db.list("run")[0].sid, "other");
  assert.equal(db.list("run")[0].speaker, "guest");
  assert.equal(db.list("run").length, before + 1);
});
import { unpack } from "../src/message.js";
test("nested card editions expose visible content while hiding action payloads", () => {
  const card = {
    header: { title: { content: "报警" } },
    body: {
      elements: [
        {
          tag: "button",
          text: { content: "确认" },
          value: { secret: "hidden" },
        },
      ],
    },
  };
  for (const obj of [
    { user_card_content: JSON.stringify({ json_card: card }) },
    { card: JSON.stringify(card) },
    card,
  ]) {
    const text = unpack("interactive", obj).text;
    assert.match(text, /报警/);
    assert.match(text, /确认/);
    assert.doesNotMatch(text, /hidden/);
  }
});
test("reply ancestry and emoji add/remove both return to the source, other chats cannot reuse the id", async (t) => {
  const { db, send, engine } = await fixture(t);
  await send("seed", { chat: "other" });
  await send("/send other test");
  const item = db.list("out").find((x) => x.back);
  const opt = { chat: "other", user: "guest", mention: false };
  assert.equal(
    await send("one", { ...opt, root: item.mid, mid: "a" }),
    "returned",
  );
  assert.equal(
    await send("two", { ...opt, parent: "a", mid: "b" }),
    "returned",
  );
  assert.notEqual(
    await send("spoof", { ...opt, chat: "outside", parent: item.mid }),
    "returned",
  );
  const emoji = {
    user_id: { open_id: "guest" },
    message_id: "b",
    reaction_type: { emoji_type: "OK" },
  };
  for (const kind of ["emoji", "removeEmoji"]) {
    await engine.handle(kind, emoji);
    await engine.drain();
    assert.match(
      db.list("run", "team")[0].title,
      kind === "emoji" ? /added/ : /removed/,
    );
  }
  assert.equal(
    db.list("run", "team").filter((x) => x.source === "transfer").length,
    4,
  );
});
test("a forwarded quick choice stays with its actual clicker when all return paths are off", async (t) => {
  const { db, send, engine } = await fixture(t);
  await send("seed", { chat: "other" });
  await send("/send other [none] <quickreply>继续</quickreply>");
  const p = db.list("panel")[0];
  await engine.click(click(p, "vote:0", "guest"));
  await engine.drain();
  assert.equal(db.list("run", "team").length, 0);
  assert.equal(db.list("run", "other")[0].speaker, "guest");
});
test("a forward pairs only with its matching reply, even when two forward batches arrive together", async (t) => {
  const { send, engine, db } = await fixture(t);
  for (const mid of ["one", "two"])
    await engine.message(message({}, { mid, type: "merge_forward" }));
  assert.notEqual(await send("unrelated"), "merged");
  assert.equal(
    await send("read one", { root: "one", mid: "answer1" }),
    "merged",
  );
  assert.equal(
    await send("read two", { parent: "two", mid: "answer2" }),
    "merged",
  );
  assert.deepEqual(
    db
      .list("run")
      .map((x) => x.replyTo)
      .filter((x) => x.startsWith("answer"))
      .sort(),
    ["answer1", "answer2"],
  );
});
test("sponsor defaults to activation, rejects private chats and restores the group payer when a thread stops", async (t) => {
  const { send, db } = await fixture(t, undefined, {
    personal: new Map([
      ["owner", "dummy"],
      ["guest", "dummy"],
    ]),
  });
  assert.equal(
    await send("/sponsor", { dm: true, chat: "personal" }),
    "rejected",
  );
  await send("/sponsor");
  assert.equal(db.get("session", "team").sponsor, "owner");
  assert.equal(await send("/sponsor", { user: "guest" }), "rejected");
  await send("/sponsor", { ...topic, user: "guest" });
  assert.equal(db.get("session", "team/root").sponsor, "guest");
  await send("/sponsor off", topic);
  assert.match(
    postSummary(db.list("demo").find((x) => x.type === "post").body),
    /恢复群级/,
  );
});
test("trial cannot pass with a button-only answer, even when token usage is reported", async (t) => {
  const { send, engine, db } = await fixture(t, async () =>
    response("<quickreply>继续</quickreply>"),
  );
  await send("/验收");
  const p = db.list("probe")[0];
  await engine.click(click(p, "connect-test"));
  await send("验证");
  assert.equal(engine.checks.progress().group, "clicked");
});
test("browser handoff card releases exactly its own room and wakes the original owner only once", async (t) => {
  const { send, db, engine } = await fixture(t);
  const opts = { dm: true, chat: "dm" };
  engine.config.BROWSER_ENABLED = true;
  const room = { manual: false };
  engine.rooms.rooms.set("dm", room);
  await send("/browser handoff", opts);
  const p = db.list("panel")[0];
  assert.equal(p.kind, "browser");
  assert.equal(await engine.click(click(p, "release-browser", "guest")), false);
  assert.equal(room.manual, true);
  assert.equal(await engine.click(click(p, "release-browser")), true);
  await engine.drain();
  assert.equal(room.manual, false);
  assert.equal(await engine.click(click(p, "release-browser")), false);
  assert.equal(db.list("run", "dm").length, 1);
  await send("/browser handoff", opts);
  await engine.releaseBrowser(db.get("session", "dm"));
  await engine.drain();
  assert.equal(db.list("panel")[0].state, "done");
  assert.equal(db.list("run", "dm").length, 2);
});
test("group description and members pass through the bot adapter", async (t) => {
  const { send, port } = await fixture(t);
  let sent;
  port.chat = async (name, people, topic, id, description) => {
    sent = { name, people, topic, description };
    return { chat_id: "new" };
  };
  await send("/fork topic 讨论 @guest | 方案归档", { people: ["guest"] });
  assert.deepEqual(sent, {
    name: "讨论",
    people: ["owner", "guest"],
    topic: true,
    description: "方案归档",
  });
});
test("batch source sync isolates failures, applies hints without changing the content and drops them on removal", async (t) => {
  const { send, engine, db } = await fixture(t);
  const opt = { dm: true, chat: "dm" };
  await send("/source doc ABC | guide", opt);
  const j = db.list("source")[0];
  await send("/source describe " + j.id + " | 专题资料 | 手册优先", opt);
  assert.equal(db.get("page", j.page).version, 1);
  await send("/source doc DEF | broken", opt);
  engine.handbook.load = async (e, row) => {
    if (row.ref === "DEF") throw Error("bad");
    return "updated";
  };
  await send("/source refresh all", opt);
  assert.equal(db.get("page", j.page).version, 2);
  assert.equal(db.get("sourceNote", j.id).hint, "手册优先");
  await send("/source remove " + j.id, opt);
  assert.equal(db.get("sourceNote", j.id), null);
});
test("a missing read scope can only reuse recent text from the same model conversation", async (t) => {
  let quotes;
  const { send, port, db } = await fixture(t, async ({ messages }) => {
    quotes = JSON.parse(messages.at(-1).content).quotes;
    return response("ok");
  });
  const api = new Feishu({}, async () =>
    Response.json({ code: 99991672, msg: "missing scope" }, { status: 400 }),
  );
  api.token = "fake";
  api.expiry = Date.now() + 60000;
  port.quote = (key) => api.quote(key);
  await send("original", { mid: "initial", user: "guest" });
  await send("what?", { parent: "initial" });
  assert.equal(quotes[0].text, "original");
  assert.equal(quotes[0].fromHistory, true);
  assert.equal(quotes[0].sender, "guest");
  await send("what?", { parent: "initial", ...topic });
  assert.deepEqual(quotes, []);
  await send("what?", { parent: "initial", chat: "another" });
  assert.deepEqual(quotes, []);
  port.quote = async () => {
    throw Object.assign(Error("unavailable"), { feishuCode: 230011 });
  };
  await send("what?", { parent: "initial" });
  assert.deepEqual(quotes, []);
  port.quote = (key) => api.quote(key);
  db.put("history", "team", []);
  await send("what?", { parent: "initial" });
  assert.deepEqual(quotes, []);
});
