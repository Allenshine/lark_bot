import test from "node:test";
import assert from "node:assert/strict";
import { fixture, click, response } from "./fixtures.js";
import {
  explicitChoice,
  smallLocalModel,
  relevantFunctions,
} from "../src/intent.js";

test("direct choice prompts do not rely on the model and selection returns to the same topic", async (t) => {
  const { engine, send, db } = await fixture(t, async ({ run }) => {
    assert.equal(run.source, "callback");
    return response("收到");
  });
  const request = "帮我发一个选择卡，问我先做哪一项，选项是设计和开发";
  const target = { root: "root", thread: "thread", mid: "ask" };
  await send(request, target);
  await send(request, target);
  assert.equal(db.list("panel").length, 1);
  const p = db.list("panel")[0];
  assert.equal(p.question, "先做哪一项");
  assert.deepEqual(p.options, ["设计", "开发"]);
  assert.equal(db.list("run")[0].state, "waiting");
  assert.equal(await engine.click(click(p, "vote:1", "guest")), false);
  assert.equal(await engine.click(click(p, "vote:1")), true);
  await engine.drain();
  assert.equal(db.list("run")[0].sid, "team/root");
  assert.equal(db.list("run")[0].answer, "收到");
});
test("quoted examples and malformed prompts do not trigger a card", () => {
  for (const v of [
    "我刚才说的是发起选择卡，问我好吗，选项是明天和今天",
    "发起选择卡，问我是否发布，选项是今天和今天",
    "发一个选择卡，问题是啥，选项是明天",
    "发一个确认卡，问我是不是，选项是同意和反对\n这是个例子",
  ])
    assert.equal(explicitChoice(v), undefined);
});
test("small local models see only relevant tools, without new writes from callbacks or attachments", () => {
  assert.equal(smallLocalModel("qwen3.5:0.8b"), true);
  assert.equal(smallLocalModel("qwen3:14b"), false);
  const tools = [
    "search",
    "confirm",
    "read_page",
    "cancel",
    "reminder",
    "background",
  ].map((name) => ({ name }));
  const pick = (source, request) =>
    relevantFunctions(
      { source },
      [
        {
          role: "user",
          content: JSON.stringify({ request, quotes: [{ text: "取消提醒" }] }),
        },
      ],
      tools,
    ).map((x) => x.name);
  assert.deepEqual(
    pick("chat", "请简短总结以下会议内容，突出时间和责任人。"),
    [],
  );
  assert.deepEqual(pick("callback", "请大家确认"), []);
  assert.deepEqual(pick("chat", "查找知识库"), ["search", "read_page"]);
});

import { inlineNotes, verifyDates } from "../src/minutes.js";
test("summaries with changed dates use original material and quoted examples are not treated as meeting notes", () => {
  const request = "整理会议待办。小李周三负责演示，小王周四负责反馈。";
  const source = inlineNotes([
    { role: "user", content: JSON.stringify({ request }) },
  ]);
  assert.equal(
    inlineNotes([
      {
        role: "user",
        content: JSON.stringify({ request, quotes: [{ text: "文档" }] }),
      },
    ]),
    undefined,
  );
  const good = "小李周三演示\n小王周四反馈";
  assert.equal(verifyDates(source, good), good);
  assert.match(
    verifyDates(source, "小王周三演示\n小李周四反馈"),
    /小李周三负责演示/,
  );
  assert.doesNotMatch(verifyDates(source, "小王周二交付"), /周二/);
});
