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
