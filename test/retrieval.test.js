import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture, response } from "./fixtures.js";
import { retrieve, modelContext } from "../src/retrieval.js";

test("context matches current speaker, selected project version, private pages and inherited read-only material", async (t) => {
  const turns = [];
  const { engine, send, db } = await fixture(t, async ({ messages }) => {
    turns.push(modelContext(messages));
    return response("answer");
  });
  engine.session({ sid: "team", chat: "team" });
  const data = {
    name: "garden",
    commit: "a".repeat(40),
    scopes: ["team/*"],
    files: new Map([["orchard.ts", "const harvestWindowMinutes = 47;"]]),
  };
  engine.projects.install(data);
  const note = engine.library.save("team", "owner", "果园地址", "蓝桉街十六号");
  const a = { thread: "1", root: "a", user: "guest" },
    b = { ...a, root: "b" };
  await send("查源码 harvestWindowMinutes", a);
  const first = turns.at(-1);
  assert.equal(first.actor, "普通成员");
  assert.equal(first.thread, "a");
  assert.equal(first.pages, undefined);
  assert.match(first.references[0].excerpt, /47/);
  assert.match(
    db.list("out", "team/a").find((r) => r.type === "post").text,
    /orchard\.ts#L1/,
  );
  await send("那具体呢？", a);
  assert.match(turns.at(-1).references[0].excerpt, /47/);
  await send("那具体呢？", b);
  assert.deepEqual(turns.at(-1).references, []);
  engine.library.pin(
    { sid: "team", chat: "team", speaker: "owner" },
    note.key,
    "on",
  );
  await send("果园地址在哪里", b);
  assert.match(turns.at(-1).references[0].excerpt, /蓝桉/);
  await send("查源码 harvestWindowMinutes", { chat: "other" });
  assert.equal(turns.at(-1).projects, undefined);
  assert.equal(turns.at(-1).actor, "管理员");
  assert.match(turns.at(-1).missing, /没有匹配/);
  assert.doesNotMatch(
    JSON.stringify(turns.at(-1)),
    /果园|蓝桉|harvestWindowMinutes/,
  );
  await send("/clear", a);
  await send("那具体呢？", a);
  assert.deepEqual(turns.at(-1).references, []);
  const scoped = { sid: "team/a", speaker: "guest" };
  assert.deepEqual(
    retrieve(engine, { ...scoped, review: true }, "harvestWindowMinutes"),
    {},
  );
  assert.deepEqual(retrieve(engine, scoped, "7 加 8 是多少？").references, []);
});
test("match the declaration ahead of callers and locate documented slash commands", async (t) => {
  const { engine } = await fixture(t);
  engine.session({ sid: "team", chat: "team" });
  const files = new Map([
    ["a.js", "getDetails()"],
    ["z.js", "function getDetails() {}"],
    ["commands.md", "# 使用手册\n- `/status` 查看最新状态。"],
  ]);
  engine.projects.install({
    name: "example",
    commit: "e".repeat(40),
    scopes: ["team"],
    files,
  });
  assert.equal(
    engine.projects.search("team", "查代码 getDetails")[0].path,
    "z.js",
  );
  assert.equal(
    engine.projects.search("team", "请问 /status 怎么用")[0].line,
    2,
  );
});
test("older chat requests are searchable only for the correct conversation, are reset by clear and cannot enter fresh triggers", async (t) => {
  const { send, db, engine } = await fixture(t);
  const topic = { root: "a", thread: "t" };
  const history = Array.from({ length: 60 }, (_, i) => ({
    role: "user",
    content: JSON.stringify({
      source: "chat",
      speaker: "guest",
      sent: i,
      message: "m" + i,
      request: "青藤项目资料 " + i,
      attachments: [{ preview: "not for recall" }],
    }),
  }));
  db.put("history", "team/a", history);
  await send("ordinary chat", topic);
  const { recall } = await import("../src/recall.js");
  const run = { sid: "team/a", speaker: "guest", source: "chat" };
  const query = "我之前说的青藤项目资料";
  assert.match(recall(db, run, query)[0].text, /资料 59/);
  assert.doesNotMatch(
    JSON.stringify(db.get("recall", run.sid)),
    /not for recall/,
  );
  assert.equal(recall(db, { ...run, speaker: "owner" }, query), undefined);
  assert.equal(recall(db, { ...run, fresh: true }, query), undefined);
  assert.equal(recall(db, { ...run, sid: "team/b" }, query), undefined);
  assert.equal(recall(db, { ...run, sid: "team" }, query), undefined);
  await send("/context", topic);
  assert.match(
    db.list("out", run.sid).find((x) => x.type === "post").text,
    /早期发言索引/,
  );
  await send("/clear", topic);
  assert.equal(db.get("summary", run.sid), null);
  assert.equal(recall(db, run, query), undefined);
  assert.equal(engine.hasContext(run.sid), false);
});
test("first-person recall omits the previous speaker's answer, summary and broad history tool while keeping normal chat shared", async (t) => {
  const calls = [];
  const { db, send } = await fixture(t, async (ctx) => {
    calls.push({
      messages: structuredClone(ctx.messages),
      tools: ctx.functions.map((f) => f.name),
    });
    return response("first reply");
  });
  await send("青藤项目地点定在松林厅", { user: "owner" });
  await send("青藤项目地点定在落霞厅", { user: "guest" });
  db.put("summary", "team", "压缩内容有松林厅");
  await send("我之前定的青藤项目地点是哪里？", { user: "guest" });
  const own = calls.at(-1);
  assert.match(JSON.stringify(own.messages), /落霞厅/);
  assert.doesNotMatch(JSON.stringify(own.messages), /松林厅|first reply/);
  assert.ok(!own.tools.includes("history"));
  await send("我们之前都说了什么？");
  const group = calls.at(-1);
  assert.match(JSON.stringify(group.messages), /松林厅/);
  assert.match(JSON.stringify(group.messages), /落霞厅/);
  assert.ok(group.tools.includes("history"));
});
import { branchEvidence } from "../src/retrieval.js";
import { relevantFunctions } from "../src/intent.js";
test("identifier substrings cannot enable attachment reads and conflicting code branches do not yield a single rule", () => {
  const tools = [{ name: "read_file" }];
  const query = "thread_id 为空时，root 是什么？";
  const actions = (request) =>
    relevantFunctions(
      { source: "chat" },
      [{ role: "user", content: JSON.stringify({ request }) }],
      tools,
    );
  assert.deepEqual(actions(query), []);
  assert.deepEqual(actions("read a file"), tools);
  const ref = {
    source: "project@12345678 src/logic.ts#L1",
    excerpt: 'const root = m.thread_id ? m.root_id || m.message_id : "";',
  };
  assert.match(branchEvidence(query, [ref]), /空字符串/);
  assert.match(branchEvidence(query, [ref]), /m.root_id.*m.message_id/);
  assert.equal(
    branchEvidence(query, [
      ref,
      { ...ref, excerpt: ref.excerpt.replace("m.root_id", "m.other") },
    ]),
    undefined,
  );
  assert.equal(
    branchEvidence(query, [
      { ...ref, excerpt: ref.excerpt.replace("m.root_id", "run()") },
    ]),
    undefined,
  );
  assert.equal(
    branchEvidence(query, [{ ...ref, source: "guide.md#L1" }]),
    undefined,
  );
  assert.equal(branchEvidence("其他条件", [ref]), undefined);
});
test("project descriptions discriminate shared names without leaking another speaker's prior choice", async (t) => {
  const { engine, db } = await fixture(t);
  engine.session({ sid: "team", chat: "team" });
  for (const [name, description, code] of [
    ["app", "蓝鸟零售的配送规则", 1],
    ["api", "星岛网店的配送规则", 2],
  ]) {
    engine.projects.install({
      name,
      scopes: ["team"],
      description,
      commit: "a".repeat(40),
      files: new Map([["index.ts", "const applyCap = " + code + ";"]]),
    });
  }
  const run = { sid: "team", speaker: "owner", source: "chat" };
  const ask = (q) => retrieve(engine, run, q);
  assert.match(ask("配送规则 applyCap 是多少？").lookupIssue, /指定项目名/);
  assert.match(ask("星岛网店的 applyCap 是多少？").references[0].excerpt, /2;/);
  assert.match(ask("app 的 applyCap 是多少？").references[0].excerpt, /1;/);
  db.put("history", "team", [
    {
      role: "user",
      content: JSON.stringify({
        source: "chat",
        speaker: "guest",
        request: "星岛网店的 applyCap 是多少？",
      }),
    },
  ]);
  assert.match(ask("那 applyCap 呢？").lookupIssue, /指定项目名/);
  assert.match(
    retrieve(engine, { ...run, speaker: "guest" }, "那 applyCap 呢？")
      .references[0].excerpt,
    /2;/,
  );
  assert.deepEqual(ask("那 applyCap 呢？").references, []);
});
