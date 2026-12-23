import test from "node:test";
import assert from "node:assert/strict";
import { imageType } from "../src/media.js";
import { swatch } from "./picture.js";
import { fixture, response } from "./fixtures.js";
import { markdown, posts } from "../src/message.js";
import { postSummary } from "../src/typography.js";

test("markup normalizes individual mentions, ignores broadcast tags and preserves code", () => {
  assert.equal(
    markdown("<at id=ou_person>小陈</at>"),
    '<at user_id="ou_person">小陈</at>',
  );
  assert.equal(
    markdown('<at user_id="all">所有人</at> <at id=here />'),
    "@所有人 @成员",
  );
  assert.equal(
    markdown("周一~周五 `周一~周五` [入口](https://example.org/a~b)"),
    "周一 ~ 周五 `周一~周五` [入口](https://example.org/a~b)",
  );
  assert.equal(markdown("**结论：**本周发布"), "**结论：** 本周发布");
});
test("native emoji, inline links and identity references retain display text and code fences", () => {
  const body = posts(
    "## 验收\n- :OK: **通过** [资料](https://example.org) <at id=ou_t>甲</at>\n```js\n:OK:\n```",
  )[0];
  const rows = body.zh_cn.content;
  assert.ok(
    rows.flat().some((x) => x.tag === "a" && x.href === "https://example.org"),
  );
  assert.equal(rows.flat().filter((x) => x.tag === "emotion").length, 1);
  assert.equal(rows.flat().find((x) => x.tag === "at").user_id, "ou_t");
  assert.match(postSummary(body), /:OK: 通过 资料 @甲/);
  assert.equal(posts("`:OK:`")[0].zh_cn.content[0][0].tag, "md");
});
test("picture inspection rejects truncated chunks, corrupted checksums and a false filename", async (t) => {
  const data = swatch(33, 33, 33);
  assert.equal(imageType(data), "image/png");
  assert.equal(imageType(data.subarray(0, -3)), null);
  data[31] ^= 1;
  assert.equal(imageType(data), null);
  let received = false;
  const { send, port } = await fixture(t, async ({ messages, files }) => {
    received = true;
    assert.equal(files[0].mime, null);
    assert.match(messages.at(-1).content, /图片损坏/);
    return response("请重发");
  });
  port.download = async () => data;
  await send({ image_key: "picture", file_name: "sun.png" }, { type: "image" });
  assert.ok(received);
});
test("valid image bytes pass without reframing, conversion or file extension guessing", async (t) => {
  const data = swatch(1, 2, 3);
  let copy;
  const { engine, send, port } = await fixture(t, async ({ files, run }) => {
    assert.equal(files[0].mime, "image/png");
    copy = await engine.tools.read(run.sid, files[0].name);
    return response();
  });
  port.download = async () => data;
  await send(
    { image_key: "photo", file_name: "document.pdf" },
    { type: "image" },
  );
  assert.deepEqual(copy, data);
});
