import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./fixtures.js";
import { Library } from "../src/library.js";
import { passages } from "../src/search-index.js";
import { performance } from "node:perf_hooks";

test("heading-aware Chinese search retrieves a late segment and replaces stale revisions atomically", async (t) => {
  const { engine, db } = await fixture(t);
  const library = engine.library;
  const early = "## 前言\n" + "项目排期和部署计划。\n".repeat(1500);
  const item = library.save(
    "s",
    "tester",
    "服务文档",
    early + "## 故障恢复\n重试前执行数据核对，恢复流程采用灰度放量。",
  );
  const result = library.search("s", "如何灰度放量")[0];
  assert.equal(result.heading, "故障恢复");
  assert.ok(result.line > 1490);
  assert.match(result.excerpt, /数据核对/);
  assert.ok(result.excerpt.length <= 1100);
  assert.equal(library.search("other", "灰度放量").length, 0);
  library.save("s", "tester", "服务文档", "已下线");
  assert.equal(library.search("s", "灰度放量").length, 0);
  library.restore("s", item.key, 1, "tester");
  assert.equal(library.search("s", "灰度放量")[0].version, 3);
  const second = new Library(db);
  assert.equal(second.search("s", "灰度放量")[0].key, item.key);
  library.remove("s", item.key);
  assert.equal(second.search("s", "灰度放量").length, 0);
  if (library.index.fast)
    assert.equal(
      db.first("select count(*) n from passages where page=?", item.key).n,
      0,
    );
});
test("the search window is independent of the most recent 500 pages, admits shared sources and rejects query syntax as operators", async (t) => {
  const { engine, db } = await fixture(t);
  const library = engine.library;
  const start = performance.now();
  const item = library.save(
    "room",
    "owner",
    "Release FAQ",
    "Runner ticket pipeline",
  );
  db.transaction(() => {
    for (let i = 0; i < 520; i++)
      library.save("room", "owner", "资料" + i, "无关内容 " + i);
  });
  library.save("*", "owner", "全局术语", "协作规范说明");
  assert.equal(library.search("room", "TICKET")[0].key, item.key);
  assert.equal(library.search("room", "全局术语")[0].title, "全局术语");
  assert.deepEqual(
    library.search("room", '" OR 1=1--').filter((x) => x.key === item.key),
    [],
  );
  assert.equal(library.search("other", "ticket").length, 0);
  t.diagnostic(
    "Indexed 522 pages and searched in " +
      Math.round(performance.now() - start) +
      " ms",
  );
});
test("portable fallback uses the same scope and treats code fences and long lines as text", async (t) => {
  const { engine } = await fixture(t);
  const library = engine.library;
  library.index.fast = false;
  const text =
    "# 主段\n```sh\n# shell\n```\n" +
    "a".repeat(1080) +
    "\n\n关键事项放在这里。";
  const parts = [...passages(text)];
  assert.ok(parts.every((x) => x.heading === "主段"));
  library.save("room", "owner", "说明", text);
  assert.equal(library.search("room", "关键事项")[0].heading, "主段");
  assert.equal(library.search("guest", "关键事项").length, 0);
});

import { compare, changes, revisions } from "../src/knowledge-history.js";
test("topic sharing is administrator-only and exposes just the approved immutable snapshot", async (t) => {
  const { engine, send } = await fixture(t);
  const lib = engine.library;
  const page = lib.save("team", "owner", "公开值班文档", "周一交接");
  const id = page.key,
    topic = "team/thread";
  assert.throws(() => lib.read(topic, id));
  assert.equal(
    await send("/wiki topics " + id + " on", { user: "guest" }),
    "rejected",
  );
  assert.equal(await send("/wiki topics " + id + " on"), "command");
  lib.save("team", "owner", "公开值班文档", "尚未公布的时间");
  assert.equal(lib.read(topic, id).text, "周一交接");
  assert.equal(lib.search(topic, "交接")[0].version, 1);
  assert.equal(lib.list(topic)[0].shared, true);
  assert.deepEqual(lib.search(topic, "尚未公布"), []);
  assert.throws(() => lib.read(topic, id, 2));
  assert.throws(() => lib.read("outsider/thread", id));
  assert.throws(() => lib.restore(topic, id, 1, "guest"));
  assert.equal(revisions(lib, topic, id).length, 1);
  assert.throws(() => compare(lib, topic, id, 1, 2));
  assert.equal(revisions(lib, "team", id).length, 2);
  assert.equal(await send("/wiki diff " + id + " 1 2"), "command");
  assert.equal(await send("/wiki topics " + id + " off"), "command");
  assert.throws(() => lib.read(topic, id));
});
test("version comparisons keep original and new line numbers and bound memory for large changes", () => {
  const result = changes("a\nb\nc\nd", "a\nz\nb\nx\nd");
  assert.deepEqual(
    result.lines.map((x) => [x.action, x.line, x.text]),
    [
      ["add", 2, "z"],
      ["remove", 3, "c"],
      ["add", 4, "x"],
    ],
  );
  assert.equal(changes("same", "same").lines.length, 0);
  const big = changes("aaa\n".repeat(9000), "bbb\n".repeat(9000));
  assert.equal(big.coarse, true);
  assert.equal(big.truncated, true);
  assert.equal(big.lines.length, 250);
});
