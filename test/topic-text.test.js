import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture, response } from "./fixtures.js";
import { TopicText } from "../src/topic-text.js";

test("topic context follows the exact root, refreshes edits, and drops cached text after denial, clear or leave", async (t) => {
  let clock = 200,
    calls = 0,
    latest;
  const { engine, send, port } = await fixture(t, async ({ messages }) => {
    latest = JSON.parse(messages.at(-1).content).quotes;
    return response("ok");
  });
  engine.runtime.topics = new TopicText(() => clock);
  const opts = { thread: "one", root: "root" };
  let error,
    text = "modified";
  port.quote = async (mid) => {
    calls++;
    if (error) throw error;
    return [
      { mid, chat: "team", sender: "owner", text, kind: "text", files: [] },
    ];
  };
  await send("original", { thread: "one", mid: "root" });
  await send("question", opts);
  assert.equal(calls, 0);
  assert.equal(latest[0].text, "original");
  assert.equal(latest[0].fromHistory, true);
  await send("read edit", { ...opts, parent: "root" });
  assert.equal(calls, 1);
  assert.equal(latest[0].text, "modified");
  await send("another question", opts);
  assert.equal(calls, 1);
  assert.equal(latest[0].cached, true);
  await send("unrelated", { ...opts, chat: "other" });
  assert.deepEqual(latest, []);
  clock += 601000;
  text = "fresh";
  await send("reload", opts);
  assert.equal(latest[0].text, "fresh");
  clock += 601000;
  error = Object.assign(Error("temporary"), { transient: true });
  await send("unavailable", opts);
  assert.match(latest[0].warning, /刷新失败/);
  error = Object.assign(Error("denied"), { feishuCode: 230011 });
  await send("denied", opts);
  assert.deepEqual(latest, []);
  error = undefined;
  await send("restore", opts);
  assert.equal(engine.runtime.topics.items.size, 1);
  await send("/clear", opts);
  assert.equal(engine.runtime.topics.items.size, 0);
  await send("restore", opts);
  await engine.receive("left", { chat_id: "team" });
  assert.equal(engine.runtime.topics.items.size, 0);
});
test("topic context excludes attachments, ordinary replies, fresh tasks and expired snapshots", async () => {
  let time = 0;
  const cache = new TopicText(() => time);
  const input = {
    source: "chat",
    sid: "team/start",
    root: "start",
    chat: "team",
  };
  const row = { text: "first", files: [], mid: "start" };
  const read = async () => [row];
  await cache.read(input, "start", async () => [
    { ...row, files: [{ name: "test" }] },
  ]);
  assert.equal(cache.items.size, 0);
  await cache.read(input, "start", read);
  for (const [data, key] of [
    [input, "other"],
    [{ ...input, fresh: true }, "start"],
    [{ ...input, root: "" }, "start"],
  ])
    assert.deepEqual(await cache.read(data, key, async () => []), []);
  time += 1_801_000;
  await assert.rejects(
    cache.read(input, "start", async () => {
      throw Object.assign(Error("timeout"), { transient: true });
    }),
  );
  assert.equal(cache.items.size, 0);
});
