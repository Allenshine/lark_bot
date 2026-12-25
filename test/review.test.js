import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture, response } from "./fixtures.js";
import { PullRequests, parseReview, splitReview } from "../src/repository.js";

const target = "org/demo#13";
const config = { REVIEW_REPOS: ["org/demo"] };
const meta = {
  title: "update",
  head: { sha: "deadbeef01234" },
  base: { sha: "abcde" },
  changed_files: 101,
};
const file = {
  filename: "index.js",
  patch: "@@ -20,2 +20,3 @@\n for (;;) {\n-old\n+new\n+extra",
};
test("repository must be on the exact allow list and the diff retains locations", async () => {
  for (const ref of [
    "org/demo#0",
    "org/demo#-31",
    "other/demo#3",
    "org/demo#1?token=a",
    "https://github.com/org/demo/pull/13/files",
    "../demo#1",
  ])
    assert.throws(() => parseReview(ref, ["org/demo", "../demo"]));
  assert.equal(
    parseReview("https://github.com/org/demo/pull/13", config.REVIEW_REPOS)
      .label,
    target,
  );
  const urls = [];
  const source = new PullRequests(config, async (url, opts) => {
    assert.equal(opts.redirect, "error");
    urls.push(url);
    return Response.json(
      !url.includes("/files")
        ? meta
        : url.endsWith("page=2")
          ? [{ filename: "photo.png" }]
          : Array(100).fill(file),
    );
  });
  const result = await source.inspect(target);
  assert.equal(urls.length, 4);
  assert.equal(result.files.length, 101);
  assert.equal(result.incomplete, true);
  assert.match(
    splitReview(result)[0],
    /old 21 -old\nnew 21 \+new\nnew 22 \+extra/,
  );
});
test("a moving PR is never silently mixed and quota errors preserve retry time", async () => {
  let i = 0;
  const api = new PullRequests(config, async (url) =>
    Response.json(
      url.includes("/files")
        ? [file]
        : i++
          ? { ...meta, head: { sha: "changed" } }
          : meta,
    ),
  );
  await assert.rejects(api.inspect(target), /发生变化/);
  const limited = new PullRequests(
    config,
    async () =>
      new Response("", {
        status: 403,
        headers: {
          "x-ratelimit-reset": "1924992000",
          "x-ratelimit-remaining": "0",
        },
      }),
  );
  await assert.rejects(limited.inspect(target), /配额.*2031/);
});
test("admin review is local, read-only, batched against a pinned snapshot and later queryable", async (t) => {
  const { engine, db, send } = await fixture(t, async ({ run, functions }) => {
    assert.deepEqual(functions, []);
    return response(run.source === "worker" ? "finding" : "result");
  });
  let reads = 0;
  engine.tools.review = async (ref) => {
    assert.equal(ref, target);
    reads++;
    return {
      ...meta,
      head: meta.head.sha,
      label: target,
      total: 10,
      incomplete: true,
      files: Array.from({ length: 10 }, (_, i) => ({
        path: i + ".js",
        patch: "+" + "x".repeat(870),
      })),
    };
  };
  const dm = { dm: true, chat: "private" };
  await send("/review " + target);
  await send("/review " + target, { ...dm, user: "guest" });
  assert.equal(reads, 0);
  const drain = async () => {
    while (engine.work.active.size)
      await Promise.all([...engine.work.active.values()].map((x) => x.job));
    await engine.drain();
  };
  await send("/review " + target, dm);
  await drain();
  const item = db.list("review")[0];
  assert.equal(item.next, 8);
  const report = db.get("reviewResult", item.groups[0]);
  assert.match(report.text, /1–8.*8 \/ 8.*缺失/);
  assert.match(report.text, /result/);
  await send("/review more " + item.id, dm);
  await drain();
  assert.equal(db.get("review", item.id).next, 10);
  assert.equal(reads, 1);
  assert.equal(db.list("reviewResult").length, 2);
  await send("/review show " + item.id, dm);
  await send("/review list", dm);
  assert.equal(db.list("review").length, 1);
  assert.equal(db.list("batch").length, 2);
});
test("review anchors come from the patch, omit internal ids and cannot create interactive controls", async (t) => {
  const { engine, db, send } = await fixture(t, async ({ run, messages }) => {
    if (run.source === "analysis") {
      const input = JSON.parse(messages.at(-1).content);
      assert.ok(!input.request.includes(run.review));
      assert.match(input.request, /index\.js 新增 L21–L22/);
    }
    return response("check <quickreply>sample</quickreply>");
  });
  engine.tools.review = async () => ({
    head: "abcde1234",
    label: target,
    total: 1,
    title: "example",
    files: [{ path: "index.js", patch: file.patch }],
  });
  await send("/review " + target, { dm: true, chat: "private" });
  while (engine.work.active.size)
    await Promise.all([...engine.work.active.values()].map((x) => x.job));
  await engine.drain();
  const text = db.list("reviewResult")[0].text;
  assert.match(text, /index\.js 删除 L21/);
  assert.match(text, /index\.js 新增 L21–L22/);
  assert.equal(db.list("panel").filter((p) => p.kind === "quick").length, 0);
});
