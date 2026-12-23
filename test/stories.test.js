import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture, click, call, response } from "./fixtures.js";
import { updateRuns, planParagraphs } from "../src/revisions.js";
import { Feishu } from "../src/feishu.js";

test("requirements follow the message, choice, preview and typed merge path", async (t) => {
  const { engine, db, send } = await fixture(t);
  await send("/remember 需求文档 | 订单默认关闭。订单保留一天。");
  const { key } = db.list("page")[0];
  await send("/story new " + key);
  const story = db.list("story")[0];
  await send("/story meeting " + story.id + " | 会上提出由用户决定是否开启");
  await send("/story issue " + story.id + " | 是否需要开关");
  await send(
    "/story ask " + story.id + " | 默认关闭 | 启用状态 | 默认关闭 | 默认开启",
  );
  const p = db.list("panel")[0];
  assert.equal(p.kind, "clarify");
  assert.equal(await engine.click(click(p, "vote:1", "guest")), false);
  assert.ok(await engine.click(click(p, "vote:1")));
  const user = { sid: "team", speaker: "owner" };
  const { plan } = await engine.stories.plan(user, story.id);
  assert.equal(plan.changes[0].to, "订单默认开启。订单保留一天。");
  assert.equal(db.get("page", key).version, 1);
  assert.ok(await engine.click(click(p, "vote:0")));
  await assert.rejects(
    engine.stories.apply(user, story.id, plan.digest),
    /过期/,
  );
  await engine.click(click(p, "vote:1"));
  await send("/story preview " + story.id);
  const post = db.list("demo").find((m) => m.type === "post");
  const token =
    post.body.zh_cn.content[0][0].text.match(/apply [\w-]+ (\w+)/)[1];
  await send("/story apply " + story.id + " " + token);
  assert.equal(db.get("page", key).text, "订单默认开启。订单保留一天。");
  assert.equal(db.get("page", key).version, 2);
  assert.equal(db.get("story", story.id).state, "applied");
  assert.equal(db.get("panel", p.id).state, "done");
  assert.equal(await engine.click(click(p, "vote:0")), false);
  await send("/story again " + story.id);
  assert.equal(db.get("story", story.id).round, 2);
  assert.equal(db.list("storyArchive")[0].questions[0].choice, 1);
});
test("an unrelated edit survives a three-way merge and a conflicting one blocks changes", async (t) => {
  const { engine, dest } = await fixture(t);
  const save = (text) => engine.library.save("team", "owner", "计划", text);
  const p = save("上线周二\n通知用户");
  const s = engine.stories.create(dest, p.key);
  await engine.stories.ask(dest, s.id, "周二", "具体日期", ["周二", "周三"]);
  const panel = engine.db.list("panel")[0];
  await engine.click(click(panel, "vote:1"));
  save("上线周四\n通知用户");
  const clash = await engine.stories.plan(dest, s.id);
  assert.equal(clash.plan.conflicts.length, 1);
  await assert.rejects(
    engine.stories.apply(dest, s.id, clash.plan.digest),
    /冲突/,
  );
  save("上线周二\n通知所有用户");
  const safe = await engine.stories.plan(dest, s.id);
  await engine.stories.apply(dest, s.id, safe.plan.digest);
  assert.equal(
    engine.library.read("team", p.key).text,
    "上线周三\n通知所有用户",
  );
});
test("remote document updates require explicit action and a fresh revision", async (t) => {
  const { engine, db, dest, port } = await fixture(t);
  const dm = { ...dest, dm: true };
  db.put("sampleDoc", "doc", "标题\n一小时后提示\n附录");
  const page = engine.library.save(
    dm.sid,
    dm.speaker,
    "说明",
    await port.document("doc"),
    "doc",
    "doc",
  );
  assert.throws(() => engine.stories.create(dest, page.key));
  const item = engine.stories.create(dm, page.key);
  await engine.stories.ask(dm, item.id, "一小时", "提醒时间", [
    "半小时",
    "一小时",
  ]);
  await engine.click(click(db.list("panel")[0], "vote:0"));
  const preview = (await engine.stories.plan(dm, item.id)).plan;
  db.put("sampleRevision", "doc", 2);
  await assert.rejects(
    engine.stories.apply(dm, item.id, preview.digest),
    /过期/,
  );
  assert.equal(await port.document("doc"), page.text);
  const fresh = (await engine.stories.plan(dm, item.id)).plan;
  await engine.stories.apply(dm, item.id, fresh.digest);
  assert.equal(await port.document("doc"), "标题\n半小时后提示\n附录");
  assert.equal(db.get("page", page.key).text, "标题\n半小时后提示\n附录");
});
test("text runs retain formatting on untouched ranges and reject links or overlapping changes", () => {
  const runs = [
    { text_run: { content: "go ", text_element_style: { bold: true } } },
    { text_run: { content: "home today" } },
  ];
  const updated = updateRuns(runs, [{ from: 3, to: 7, after: "out" }]);
  assert.deepEqual(updated[0], runs[0]);
  assert.equal(updated.map((x) => x.text_run.content).join(""), "go out today");
  assert.throws(
    () => updateRuns(runs, [{ from: 0, to: 5, after: "ok" }]),
    /样式/,
  );
  assert.throws(
    () =>
      updateRuns(
        [
          {
            text_run: {
              content: "abc",
              text_element_style: { link: { url: "https://example.org" } },
            },
          },
        ],
        [{ from: 1, to: 2, after: "x" }],
      ),
    /链接/,
  );
  const block = [{ id: "r", text: "abcdef" }];
  assert.equal(
    planParagraphs(block, [
      { before: "abc", after: "def" },
      { before: "bc", after: "g" },
    ]).conflicts.length,
    1,
  );
});
test("analysis mode can issue questions but has no function to approve or merge", async (t) => {
  let count = 0;
  const { send, engine, db } = await fixture(t, async ({ functions }) => {
    assert.equal(
      functions.some((f) => f.name === "apply"),
      false,
    );
    if (++count === 1)
      return call("clarify", {
        before: "尽快",
        question: "什么时候完成？",
        options: ["尽快", "周五前"],
      });
    return response("请确认时间");
  });
  const page = engine.library.save("team", "owner", "时间", "尽快完成");
  await send("/story new " + page.key);
  const row = db.list("story")[0];
  await send("/story analyze " + row.id);
  assert.equal(db.get("story", row.id).questions.length, 1);
  assert.equal(db.get("page", page.key).version, 1);
});
test("document adapter follows pagination and sends only matching block updates", async () => {
  const port = new Feishu({});
  const calls = [];
  port.request = async (path, method, data) => {
    calls.push({ path, method, data });
    if (!path.includes("/blocks")) return { document: { revision_id: 5 } };
    if (path.includes("/batch_update")) return {};
    return path.includes("page_token")
      ? { items: [], has_more: false }
      : {
          items: [
            {
              block_id: "p",
              text: { elements: [{ text_run: { content: "hello" } }] },
            },
          ],
          has_more: true,
          page_token: "page",
        };
  };
  const input = await port.blocks("doc");
  assert.equal(input.blocks[0].text, "hello");
  await port.patchBlocks(
    "doc",
    input.revision,
    [{ block_id: "p" }],
    "operation",
  );
  assert.equal(calls.length, 4);
  assert.match(calls[3].path, /document_revision_id=5/);
  assert.equal(calls[3].method, "PATCH");
});
