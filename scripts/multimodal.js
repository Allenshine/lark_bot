import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { message } from "../test/fixtures.js";
import { swatch } from "../test/picture.js";
import { Engine } from "../src/engine.js";
import { settings } from "../src/settings.js";
import { openStore } from "../src/store.js";
import { Playground } from "../src/playground.js";

const tmp = await mkdtemp(join(tmpdir(), "foreman-vision-"));
const config = settings(
  {
    DATA_DIR: tmp,
    LOCAL_AI_URL: process.env.LOCAL_AI_URL || "http://127.0.0.1:11434/v1",
    LOCAL_MODEL: process.env.LOCAL_MODEL || "qwen3.5:0.8b",
  },
  true,
);
const db = openStore(config.root);
const port = new Playground(db);
const engine = new Engine(config, db, port);
try {
  const pictures = [
    { rgb: [245, 0, 0], expected: /红|red/i },
    { rgb: [0, 0, 243], expected: /蓝|blue/i },
  ];
  for (const [n, { rgb, expected }] of pictures.entries()) {
    const bytes = swatch(...rgb);
    port.download = async () => bytes;
    const chat = "room" + n;
    const content = {
      zh_cn: {
        content: [
          [{ tag: "text", text: "请直接观察图片，只回答整张图片的颜色名称。" }],
          [{ tag: "img", image_key: "fixture" }],
        ],
      },
    };
    await engine.message(
      message(content, { type: "post", chat, root: "picture", thread: "t" }),
    );
    await engine.drain();
    const row = db.list("run", chat + "/picture")[0];
    console.log(
      JSON.stringify({
        state: row.state,
        answer: row.answer?.slice(0, 160),
        tokens: row.tokens,
        reason: row.error,
      }),
    );
    assert.equal(row.state, "done");
    assert.match(row.answer, expected);
    assert.ok(row.tokens);
  }
} finally {
  await engine.stop();
  db.close();
  await rm(tmp, { recursive: true, force: true });
}
