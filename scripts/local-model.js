import { zipSync, strToU8 } from "fflate";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { settings } from "../src/settings.js";
import { Engine } from "../src/engine.js";
import { openStore } from "../src/store.js";
import { Playground } from "../src/playground.js";
import { click, message } from "../test/fixtures.js";

const base = process.env.LOCAL_AI_URL || "http://127.0.0.1:11434/v1";
if (new URL(base).hostname !== "127.0.0.1")
  throw Error("本地模型验证只允许回环地址");
const data = await mkdtemp(join(tmpdir(), "model-check-"));
const config = settings({
  AI_BASE_URL: base,
  AI_KEY: "local",
  MODELS: process.env.LOCAL_MODEL || "qwen3:0.6b",
  ADMIN_IDS: "owner",
  DATA_DIR: data,
});
const db = openStore(config.root);
const port = new Playground(db);
const engine = new Engine(config, db, port);
try {
  await engine.message(
    message("只回答一个数字。7 加 8 等于几？ /no_think", {
      thread: "t",
      root: "topic",
    }),
  );
  await engine.drain();
  const r = db.list("run")[0];
  const post = db.list("demo").find((m) => m.type === "post");
  console.log(
    JSON.stringify({
      model: r.model,
      state: r.state,
      error: r.error,
      tokens: r.tokens,
      sid: post?.sid,
      answer: post?.body.zh_cn.content[0][0].text,
    }),
  );
  assert.equal(r.state, "done");
  assert.ok(r.tokens > 0);
  assert.equal(post.sid, "team/topic");
  assert.match(r.answer, /\b15\b/);

  const send = async (chat, text) => {
    await engine.message(message(text, { chat }));
    await engine.drain();
    const row = db.list("run", chat)[0];
    console.log(
      JSON.stringify({
        chat,
        state: row?.state,
        error: row?.error,
        tokens: row?.tokens,
        answer: row?.answer?.slice(0, 200),
      }),
    );
    return row;
  };
  const summary = await send(
    "minutes",
    "请简短总结以下会议内容，突出时间和责任人。李敏周三给设计方案，张凯周五联调，赵总要求线上回归后再切流。",
  );
  assert.equal(summary.state, "done");
  assert.ok(summary.tokens > 0);
  assert.match(summary.answer, /周三/);
  assert.match(summary.answer, /周五/);
  assert.doesNotMatch(summary.answer, /周一|周二/);
  assert.equal(db.list("panel", "minutes").length, 0);
  const greet = await send("about", "你好，请问你能做什么？");
  assert.equal(greet.state, "done");
  assert.ok(greet.answer.length >= 8);
  const choose = await send(
    "cards",
    "帮我发一个确认卡，询问我是否今天发布，选项是今天和明天",
  );
  assert.equal(choose.state, "waiting");
  const panel = db.list("panel", "cards")[0];
  assert.deepEqual(panel.options, ["今天", "明天"]);
  assert.equal(await engine.click(click(panel, "vote:1")), true);
  await engine.drain();
  const next = db.list("run", "cards")[0];
  console.log(
    JSON.stringify({
      chat: "choice",
      state: next.state,
      tokens: next.tokens,
      answer: next.answer?.slice(0, 200),
    }),
  );
  assert.equal(next.state, "done");
  assert.ok(next.tokens > 0);
  assert.equal(db.list("panel", "cards").length, 1);
  const reminder = await send("bell", "1秒后提醒我喝水");
  assert.equal(reminder.state, "done");
  await new Promise((ok) => setTimeout(ok, 1100));
  await engine.jobs.tick();
  await engine.drain();
  const bell = db.list("run", "bell")[0];
  assert.equal(bell.source, "clock");
  assert.equal(bell.answer, "⏰ 提醒你，喝水");
  console.log("到期提醒已送达原会话");
  const data = Buffer.from(
    zipSync({
      "word/document.xml": strToU8(
        "<w:document><w:p><w:t>场地预订确认。读书会的房间号是 502，请提前到场。</w:t></w:p></w:document>",
      ),
    }),
  );
  port.download = async () => data;
  await engine.message(
    message(
      {
        zh_cn: {
          content: [
            [
              { tag: "text", text: "读书会房间号是多少？只给出数字。" },
              { tag: "file", file_name: "场地确认.docx", file_key: "booking" },
            ],
          ],
        },
      },
      { chat: "documents", type: "post" },
    ),
  );
  await engine.drain();
  const doc = db.list("run", "documents")[0];
  console.log(
    JSON.stringify({
      chat: "documents",
      state: doc.state,
      answer: doc.answer?.slice(0, 100),
      tokens: doc.tokens,
    }),
  );
  assert.equal(doc.state, "done");
  assert.match(doc.answer, /502/);
} finally {
  await engine.stop();
  db.close();
  await rm(data, { recursive: true, force: true });
}
