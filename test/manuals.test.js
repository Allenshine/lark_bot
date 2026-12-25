import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./fixtures.js";
import { manuals, directory, readManual } from "../src/manuals.js";
import { catalog } from "../src/actions.js";
import { Handbook, readSource } from "../src/handbook.js";
import { retrieve } from "../src/retrieval.js";
import { postSummary } from "../src/typography.js";

function install(engine, commit, description = "门店自提") {
  engine.session({ chat: "team", sid: "team" });
  engine.projects.install({
    name: "shop",
    commit: commit.repeat(40),
    scopes: ["team/*"],
    files: new Map([
      [
        "docs/a/SKILL.md",
        "---\nname: shop-guide\ndescription: >-\n  " +
          description +
          "\n  请带小票\n---\n紫色柜台。",
      ],
      [
        "docs/b/SKILL.md",
        "---\nname: shop-guide\ndescription: 退货\n---\n蓝色柜台。",
      ],
      [".unused/SKILL.md", "unused"],
      ["foo/notes.md", "不要列入目录"],
    ]),
  });
}
const guest = { user: "guest", root: "a", thread: "a" };
test("manual catalog scopes nested names, model tools and reads to the current grant", async (t) => {
  const { engine, send, db } = await fixture(t);
  install(engine, "a");
  const rows = manuals(engine, "team/a");
  assert.equal(rows.length, 2);
  const [a, b] = rows.map((x) => x.summary);
  assert.equal(a.name, b.name);
  assert.notEqual(a.id, b.id);
  assert.equal(a.description, "门店自提 请带小票");
  assert.deepEqual(manuals(engine, "outside"), []);
  assert.throws(() => readManual(engine, "outside", a.id));
  assert.throws(() => readManual(engine, "team/a", "../"));
  await send("/skill read " + a.id + " 7", guest);
  assert.match(
    postSummary(db.list("demo").find((x) => x.type === "post").body),
    /SKILL.md#L7\n紫色/,
  );
  const kit = catalog(
    engine,
    { sid: "team/a", speaker: "guest" },
    new AbortController().signal,
    () => {},
    true,
  );
  const read = () => kit.invoke({ name: "read_manual", args: { id: b.id } });
  assert.match(await read(), /蓝色/);
  assert.doesNotMatch(
    await kit.invoke({ name: "list_manuals", args: { query: "退货" } }),
    /门店自提|紫色|蓝色|unused/,
  );
  await send("有哪些技能手册？", guest);
  const run = db.list("run")[0];
  assert.match(run.answer, /shop-guide/);
  assert.equal(run.tokens, 0);
  engine.projects.remove("shop");
  await assert.rejects(read());
  assert.deepEqual(manuals(engine, "team/a"), []);
});
test("manual catalog summaries are scoped, privileged, resettable and invalidated by metadata changes", async (t) => {
  const { engine, send } = await fixture(t);
  install(engine, "a");
  const first = () => manuals(engine, "team/a")[0].summary;
  const id = first().id;
  const cmd = "/skill describe " + id + " | 办理临时通行证";
  assert.equal(await send(cmd, guest), "rejected");
  const admin = { ...guest, user: "owner" };
  assert.equal(await send(cmd, admin), "command");
  assert.equal(first().description, "办理临时通行证");
  assert.doesNotMatch(JSON.stringify(manuals(engine, "team/b")), /通行证/);
  const hit = retrieve(
    engine,
    { sid: "team/a" },
    "查手册，办理临时通行证去哪里？",
  ).references[0];
  assert.match(hit.excerpt, /紫色/);
  assert.doesNotMatch(hit.excerpt, /通行证/);
  assert.equal(await send("/skill reset " + id, admin), "command");
  assert.match(first().description, /自提/);
  await send(cmd, admin);
  install(engine, "b");
  assert.equal(first().description, "办理临时通行证");
  install(engine, "c", "货物交接");
  assert.match(first().description, /货物交接/);
});
test("manual catalog preserves section boundaries and pinned revisions for imported collections", async (t) => {
  const { engine, send } = await fixture(t, undefined, {
    REVIEW_REPOS: ["example/sample"],
  });
  let content = "旧版说明";
  const source = async (url) => {
    if (url.endsWith("/docs"))
      return Response.json(
        ["alpha", "beta"].map((name) => ({ name, type: "dir" })),
      );
    const text = url.includes("/alpha/")
      ? "# 交接\n## 文内标题\n" + content + "\n"
      : "# 返工\n另一份手册";
    return Response.json({
      type: "file",
      size: Buffer.byteLength(text),
      encoding: "base64",
      content: Buffer.from(text).toString("base64"),
    });
  };
  const sync = new Handbook(engine, (e, s, _, sections) =>
    readSource(e, s, source, sections),
  );
  const dm = { chat: "private", dm: true };
  const row = await sync.register(
    { ...dm, sid: "private", speaker: "owner" },
    "group",
    "example/sample/docs",
    "门店规范",
  );
  await send("/context", guest);
  assert.equal(
    await send("/wiki share " + row.page + " 1 team/a", dm),
    "command",
  );
  const sid = "team/a";
  const [a, b] = manuals(engine, sid).map((x) => x.summary);
  const read = () => readManual(engine, sid, a.id, 3);
  assert.equal(read().excerpt, "旧版说明\n");
  assert.throws(() => readManual(engine, sid, a.id, 5));
  assert.match(readManual(engine, sid, b.id).excerpt, /^# 返工/);
  assert.doesNotMatch(JSON.stringify([a, b]), /example|private|owner/);
  content = "新版本";
  await sync.refresh(row);
  assert.match(readManual(engine, "private", a.id).excerpt, /新版本/);
  assert.equal(read().excerpt, "旧版说明\n");
  await send("/wiki unshare " + row.page + " team/a", dm);
  assert.throws(read);
});
test("manual catalog paginates and keeps malformed front matter as text", async (t) => {
  const { engine } = await fixture(t);
  for (let i = 0; i < 13; i++)
    engine.library.save(
      "team",
      "owner",
      "guide" + i,
      "---\nname: *missing\n---\n标题",
      "skill",
    );
  const rows = manuals(engine, "team");
  assert.equal(directory(rows).next, 2);
  assert.equal(directory(rows, "", 2).items.length, 1);
  assert.equal(directory(rows, "guide1").total, 4);
  assert.throws(() => directory(rows, "", 0));
  assert.throws(() => directory(rows, "", 3));
});
