import test from "node:test";
import assert from "node:assert/strict";
import { Handbook, readSource } from "../src/handbook.js";
import { fixture, click } from "./fixtures.js";

test("only a second person can publish a proposal and old drafts cannot overwrite approved text", async (t) => {
  const { send, db, engine } = await fixture(t);
  await send("/sop submit @guest | 交接 | 每周五交接", { people: ["guest"] });
  const a = db.list("panel")[0];
  assert.equal(a.kind, "sop");
  assert.equal(engine.library.search("team", "交接").length, 0);
  await send("/sop submit @guest | 交接 | 每周六交接", { people: ["guest"] });
  const b = db.list("panel")[0];
  assert.equal(await engine.click(click(a, "vote:0")), false);
  assert.ok(await engine.click(click(a, "vote:0", "guest")));
  assert.equal(engine.library.search("team", "交接")[0].excerpt, "每周五交接");
  assert.ok(await engine.click(click(b, "vote:0", "guest")));
  assert.equal(db.get("panel", b.id).result, "stale");
  assert.equal(engine.library.list("team")[0].version, 1);
  assert.equal(await engine.click(click(a, "vote:1", "guest")), false);
  await send("/sop submit @guest | 交接 | 周四或周六", { people: ["guest"] });
  const c = db.list("panel")[0];
  await engine.click(click(c, "vote:1", "guest"));
  assert.equal(db.get("panel", c.id).result, "declined");
  assert.equal(engine.library.list("team")[0].version, 1);
});
test("document sync creates versions only for changed content and can be revoked", async (t) => {
  const { engine, db, dest } = await fixture(t);
  const dm = { ...dest, dm: true };
  const store = engine.handbook;
  await assert.rejects(store.register(dest, "doc", "ABC", "Roadmap"), /私聊/);
  const row = await store.register(dm, "doc", "ABC", "Roadmap");
  assert.equal(row.version, 1);
  assert.equal(await store.refresh(row), false);
  db.put("sampleDoc", "ABC", "Sprint 2");
  db.put("source", row.id, { ...row, next: 1 });
  await store.tick();
  assert.equal(engine.library.read("team", row.page).text, "Sprint 2");
  assert.equal(engine.library.read("team", row.page).version, 2);
  assert.throws(() => engine.library.remove("team", row.page));
  await store.source(dm, "remove " + row.id, (x) => x);
  assert.throws(() => engine.library.read("team", row.page));
  await assert.rejects(store.refresh(row), /移除/);
});
test("a failed refresh keeps the last good revision and retries later", async (t) => {
  const { engine, db, dest } = await fixture(t);
  let calls = 0;
  const sync = new Handbook(engine, async () => {
    if (calls++ === 0) return "approved";
    throw Error("unavailable");
  });
  const row = await sync.register({ ...dest, dm: true }, "doc", "A", "A");
  db.put("source", row.id, { ...row, next: 0 });
  await sync.tick();
  assert.equal(db.get("source", row.id).errors, 1);
  assert.equal(engine.library.read("team", row.page).text, "approved");
});
test("GitHub source import is restricted to allowed repositories and treats skill files as text", async (t) => {
  const { engine } = await fixture(t, undefined, {
    REVIEW_REPOS: ["hello/docs"],
  });
  const urls = [];
  const http = async (url, init) => {
    urls.push(url);
    assert.equal(init.redirect, "error");
    if (url.endsWith("/git/trees/HEAD"))
      return Response.json({
        tree: [{ type: "tree", path: "collection", sha: "c".repeat(40) }],
      });
    if (url.endsWith("c".repeat(40) + "?recursive=1"))
      return Response.json({
        sha: "c".repeat(40),
        tree: ["alpha", "beta"].map((name) => ({
          type: "blob",
          path: name + "/SKILL.md",
          mode: "100644",
          sha: name[0].repeat(40),
        })),
      });
    return Response.json({
      type: "file",
      sha: url.split("/").at(-1),
      size: 10,
      encoding: "base64",
      content: Buffer.from("hello").toString("base64"),
    });
  };
  const fetchSource = (ref, kind = "git") =>
    readSource(engine, { ref, kind }, http);
  await assert.rejects(fetchSource("other/repo/guide.md"));
  await assert.rejects(fetchSource("hello/docs/../guide.md"));
  await assert.rejects(fetchSource("hello/docs/executable.sh"));
  assert.equal(urls.length, 0);
  assert.equal(await fetchSource("hello/docs/a.md"), "hello");
  assert.equal(await fetchSource("hello/docs/alpha", "skill"), "hello");
  assert.match(
    await fetchSource("hello/docs/collection", "group"),
    /alpha\nhello\n\n## beta\nhello/,
  );
  assert.ok(urls[1].endsWith("/alpha/SKILL.md"));
});
