import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { settings } from "../src/settings.js";
import { Engine } from "../src/engine.js";
import { openStore } from "../src/store.js";
import { Playground } from "../src/playground.js";
import { message } from "../test/fixtures.js";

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
} finally {
  await engine.stop();
  db.close();
  await rm(data, { recursive: true, force: true });
}
