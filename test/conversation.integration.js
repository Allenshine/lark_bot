import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { peer, transmit } from "./loopback.js";
import { fixture, message, click } from "./fixtures.js";
import { Models } from "../src/models.js";
import { Feishu } from "../src/feishu.js";
import { uid } from "../src/store.js";
import { postSummary } from "../src/typography.js";
import { swatch } from "./picture.js";

const sendKind = "im.message.receive_v1";
const clickKind = "card.action.trigger";

async function bot(t) {
  const url = new URL(process.env.LOCAL_AI_URL || "http://127.0.0.1:11434/v1");
  if (
    url.hostname !== "127.0.0.1" ||
    url.protocol !== "http:" ||
    url.username ||
    url.password
  )
    throw Error("仅支持本地模型");
  const simulator = {
    demo: false,
    FEISHU_APP_ID: "cli_" + "0".repeat(16),
    FEISHU_APP_SECRET: "A".repeat(32),
    AI_KEY: "local",
    AI_BASE_URL: url.href,
    MODELS: [process.env.LOCAL_MODEL || "qwen3.5:0.8b"],
  };
  let models;
  const { engine, config, db } = await fixture(
    t,
    (ctx) => models.respond(ctx),
    simulator,
  );
  models = new Models(config);
  const { waiting, httpInstance } = await peer(t);
  const posts = [],
    edits = [],
    reactions = [],
    recalled = [],
    ids = new Set();
  const port = new Feishu(config, async (raw, options) => {
    const url = new URL(raw);
    const path = url.pathname;
    const data = options.body ? JSON.parse(options.body) : {};
    const success = (body) => Response.json({ code: 0, data: body });
    if (path.includes("/auth/"))
      return Response.json({
        code: 0,
        tenant_access_token: "fake",
        expire: 3600,
      });
    assert.equal(options.headers.Authorization, "Bearer fake");
    if (path.endsWith("/bot/v3/info"))
      return Response.json({ code: 0, bot: { open_id: "assistant" } });
    if (path.endsWith("/members"))
      return success({
        items: [{ member_id: "owner" }, { member_id: "guest" }],
      });
    if (path.includes("/chats/"))
      return success({ name: "测试群", chat_mode: "group" });
    if (path.includes("/resources/"))
      return new Response(swatch(255, 0, 0), {
        headers: { "content-type": "image/png" },
      });
    if (path.endsWith("/reactions")) {
      reactions.push(data.reaction_type.emoji_type);
      return success({ reaction_id: uid() });
    }
    if (options.method === "DELETE") {
      recalled.push(path);
      return success({});
    }
    if (options.method === "PATCH") {
      edits.push({ path, body: JSON.parse(data.content) });
      return success({});
    }
    if (options.method === "GET") return success({ items: [] });
    assert.ok(!ids.has(data.uuid));
    ids.add(data.uuid);
    const mid = "local-" + uid();
    posts.push({
      mid,
      body: JSON.parse(data.content),
      path,
      thread: !!data.reply_in_thread,
      type: data.msg_type,
      dest: data.receive_id,
    });
    return success({ message_id: mid, chat_id: data.receive_id || "studio" });
  });
  engine.port = port;
  engine.delivery.port = port;
  t.after(() => port.close());
  await port.connect((kind, e) => engine.receive(kind, e), httpInstance);
  const [socket] = await waiting;
  await port.ready;
  async function event(kind, data) {
    const ack = await transmit(socket, kind, data);
    await Promise.all([...engine.handlers.values()]);
    await engine.drain();
    assert.equal(db.list("dead").length, 0);
    return ack;
  }
  const say = (raw, opts) =>
    event(sendKind, message(raw, { chat: "studio", ...opts }));
  return { say, event, engine, db, posts, edits, reactions, recalled };
}
test(
  "group mention, topic, image, action callback, timer and delivery receipts over a local SDK connection with real inference",
  { timeout: 120000 },
  async (t) => {
    const { say, event, engine, db, posts, edits, reactions, recalled } =
      await bot(t);
    const topic = { root: "topic-a", thread: "thread-a" };
    await say("普通消息", { mention: false });
    assert.equal(posts.length, 0);
    await say("@_bot", { mid: "empty" });
    assert.deepEqual(reactions, ["WHAT"]);
    const input = message("@_bot 只回复数字，7 加 8 是多少？", {
      chat: "studio",
      mid: "first",
    });
    await event(sendKind, input);
    await event(sendKind, input);
    assert.equal(db.list("run", "studio").length, 1);
    assert.equal(posts.length, 2);
    assert.equal(posts[0].type, "interactive");
    assert.equal(posts[1].type, "post");
    assert.match(postSummary(posts[1].body), /15/);
    assert.equal(posts[0].dest, "studio");
    assert.ok(posts[1].path.endsWith("/first/reply") && !posts[1].thread);
    assert.ok(
      edits.some((x) => x.body.config.summary.content.includes("已完成")),
    );
    const task = db.list("run", "studio")[0];
    for (const [key, expected] of [
      ["details", "本轮详情"],
      ["handover", "答复摘录"],
      ["save-handover", "已存入当前会话"],
      ["close-view", "已完成"],
    ]) {
      await event(clickKind, click(task, key));
      assert.ok(edits.at(-1).path.endsWith("/" + task.mid));
      assert.ok(JSON.stringify(edits.at(-1).body).includes(expected));
    }
    assert.equal(posts.length, 2);
    await say("@_bot /验收", topic);
    const probe = db.list("probe")[0];
    assert.ok((await event(clickKind, click(probe, "connect-test"))).toast);
    assert.ok(db.get("probe", probe.id).clicked);
    await say(
      "@_bot 帮我发一个选择卡，问我选择什么时间，选项是今天和明天",
      topic,
    );
    const panel = db.list("panel")[0];
    assert.equal(panel.sid, "studio/topic-a");
    await event(clickKind, click(panel, "vote:1"));
    await event(clickKind, click(panel, "vote:1"));
    assert.equal(
      db.list("run", panel.sid).filter((x) => x.source === "callback").length,
      1,
    );
    const result = db.list("run", panel.sid)[0];
    assert.equal(result.state, "done");
    assert.ok(result.tokens > 0);
    assert.ok(
      posts.slice(2).every((x) => x.path.endsWith("/reply") && x.thread),
    );
    const picture = {
      zh_cn: {
        content: [
          [{ tag: "text", text: "请只回答整张图的颜色" }],
          [{ tag: "img", image_key: "sample" }],
        ],
      },
    };
    await say(picture, { ...topic, type: "post", root: "topic-b" });
    assert.match(db.list("run", "studio/topic-b")[0].answer, /红|red/i);
    const start = posts.length;
    await say("@_bot 1秒后提醒我交付测试报告", { mid: "last" });
    await wait(1100);
    await engine.jobs.tick();
    await engine.drain();
    assert.ok(recalled.some((x) => x.endsWith(posts[0].mid)));
    const bell = posts.slice(start).filter((x) => x.type === "post");
    assert.equal(bell.length, 2);
    assert.match(postSummary(bell[1].body), /交付测试报告/);
    await say("@_bot /name 数学讨论", { root: "topic-c", thread: "thread-c" });
    const cut = posts.length;
    await say("@_bot /wake 数学讨论 | 只回复数字，7 加 8 是多少？");
    const transfer = db.list("panel").find((x) => x.kind === "dispatch");
    assert.ok(transfer?.mid);
    await event(clickKind, click(transfer, "dispatch"));
    await event(clickKind, click(transfer, "dispatch"));
    await engine.delivery.retryUpdates([]);
    assert.equal(db.get("panel", transfer.id).phase, "complete");
    const body = posts.slice(cut).filter((x) => x.type === "post");
    assert.equal(body.length, 1);
    assert.ok(body[0].thread && body[0].path.endsWith("/topic-c/reply"));
    assert.match(postSummary(body[0].body), /15/);
    await say("@_bot /parallel 算术 | 计算 2 加 3 | 计算 3 加 4", {
      root: "topic-d",
      thread: "thread-d",
    });
    while (engine.work.active.size)
      await Promise.all([...engine.work.active.values()].map((x) => x.job));
    await engine.drain();
    await engine.delivery.retryUpdates([]);
    const board = db.list("panel").find((x) => x.kind === "board");
    assert.equal(board.phase, "complete");
    assert.deepEqual(
      board.entries.map((x) => x.excerpt.trim()),
      ["5", "7"],
    );
    assert.equal(board.entries.filter((x) => x.state === "complete").length, 2);
    await event(clickKind, click(board, "inspect-task:" + board.entries[1].id));
    assert.ok(edits.at(-1).path.endsWith("/" + board.mid));
    await event(clickKind, click(board, "all-tasks"));
    const summary = db.list("run", "studio/topic-d")[0];
    assert.equal(summary.state, "done");
    assert.ok(summary.tokens > 0);
    assert.match(summary.answer, /计算 2 加 3[\s*]+5/);
    assert.match(summary.answer, /计算 3 加 4[\s*]+7/);
    assert.doesNotMatch(summary.answer, /\d{13}/);
    assert.equal(db.list("dead").length, 0);
    await say(
      "@_bot /parallel 根据提供的信息提取时间 | 李明周三提交设计稿，李明什么时候提交？ | 小张周五联调，联调是周几？",
      { root: "topic-d", thread: "thread-d" },
    );
    while (engine.work.active.size)
      await Promise.all([...engine.work.active.values()].map((x) => x.job));
    await engine.drain();
    await engine.delivery.retryUpdates([]);
    const dates = db
      .list("panel")
      .find((x) => x.kind === "board" && x.question.includes("提取时间"));
    assert.match(dates.entries[0].excerpt, /周三/);
    assert.match(dates.entries[1].excerpt, /周五/);
    const dated = db.list("run", "studio/topic-d")[0];
    assert.match(dated.answer, /周三/);
    assert.match(dated.answer, /周五/);
    assert.doesNotMatch(dated.answer, /周[一二四六日天]|\d{13}/);
    const snap = engine.checks.snapshot();
    const keys = snap.checks.filter((x) => x.current).map((x) => x.key);
    for (const key of [
      "mention",
      "message",
      "card",
      "refresh",
      "model",
      "picture",
      "reply",
      "replyInThread",
      "check",
      "click",
      "emoji",
      "topic",
    ])
      assert.ok(keys.includes(key), key);
    assert.ok(!keys.includes("direct"));
    t.diagnostic(
      JSON.stringify({
        provider: "local simulator",
        model: engine.config.MODELS[0],
        messages: posts.length,
        updates: edits.length,
        reactions: reactions.length,
        checks: keys.length,
      }),
    );
  },
);

test(
  "personal account checks private chat, group rich @ and a thread on independent cards",
  { timeout: 120000 },
  async (t) => {
    const { say, event, db, posts, engine, edits } = await bot(t);
    const send = "im.message.receive_v1",
      pressed = "card.action.trigger";
    const owner = "owner";
    engine.config.ALLOWED_USERS = [owner];
    const app = engine.config.FEISHU_APP_ID;
    await event("im.chat.member.bot.added_v1", {
      app_id: app,
      chat_id: "studio",
      operator_id: { open_id: owner },
    });
    assert.equal(posts.length, 1);
    await say("@_bot /验收", { user: "unauthorized" });
    assert.equal(posts.length, 1);
    const flows = [
      ["private", { chat: "private-chat", dm: true, mention: false }],
      ["group", { chat: "studio" }],
      ["topic", { chat: "studio", root: "photo", thread: "thread-x" }],
    ];
    for (const [kind, opts] of flows) {
      const mid = "check-" + kind;
      const input =
        kind === "group"
          ? message(
              {
                content: [
                  [
                    { tag: "at", user_id: "@_user_1", user_name: "包工头" },
                    { tag: "text", text: " /验收" },
                  ],
                ],
              },
              { ...opts, mid, type: "post" },
            )
          : message(opts.dm ? "/验收" : "@_bot /验收", { ...opts, mid });
      if (kind === "group") input.message.mentions[0].key = "@_user_1";
      const from = posts.length;
      await event(send, input);
      await event(send, input);
      assert.equal(posts.length, from + 1);
      const probe = db.list("probe")[0];
      assert.equal(posts.at(-1).mid, probe.mid);
      assert.equal(probe.chat, opts.chat);
      assert.equal(engine.checks.progress()[kind], "sent");
      await event(pressed, click(probe, "connect-test", "guest"));
      assert.equal(engine.checks.progress()[kind], "sent");
      const n = edits.length;
      await event(pressed, click(probe, "connect-test"));
      await event(pressed, click(probe, "connect-test"));
      assert.equal(edits.length, n + 1);
      assert.ok(edits.at(-1).path.endsWith("/" + probe.mid));
      assert.equal(engine.checks.progress()[kind], "clicked");
      const question = message(
        (opts.dm ? "" : "@_bot ") + "只回复数字，7 加 8 是多少？",
        { ...opts, mid: "question-" + kind },
      );
      await event(send, question);
      const records = posts.slice(from);
      assert.deepEqual(
        records.map((x) => x.type),
        ["interactive", "interactive", "post"],
      );
      assert.equal(postSummary(records.at(-1).body).trim(), "15");
      assert.ok(
        records.every(
          (x) =>
            x.thread === !!opts.root &&
            (x.type === "post"
              ? x.path.endsWith("/question-" + kind + "/reply")
              : opts.root
                ? x.path.endsWith("/reply")
                : x.dest === opts.chat),
        ),
      );
      assert.equal(engine.checks.progress()[kind], "answered");
    }
    assert.deepEqual(engine.checks.progress(), {
      private: "answered",
      group: "answered",
      topic: "answered",
    });
    t.diagnostic(
      JSON.stringify({
        trials: engine.checks.progress(),
        responses: posts
          .filter((x) => x.type === "post")
          .map((x) => postSummary(x.body).trim()),
        edits: edits.length,
      }),
    );
  },
);
