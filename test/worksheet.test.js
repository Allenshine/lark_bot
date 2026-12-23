import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./fixtures.js";

test("a worksheet analyzes session data with pipelines while all command writes are discarded", async (t) => {
  const { engine } = await fixture(t);
  const { tools } = engine;
  await tools.write("report", "sales.csv", "item,count\na,8\nb,12\n");
  await tools.write("other", "private.txt", "other session");
  const run = (code) =>
    tools.execute("report", code, AbortSignal.timeout(8000));
  assert.equal(
    (
      await run("tail -n +2 sales.csv | awk -F, '{s+=$2} END {print s}'")
    ).trim(),
    "20",
  );
  assert.equal(
    (await run("echo next > scratch.txt; cat scratch.txt")).trim(),
    "next",
  );
  assert.deepEqual(await tools.list("report"), ["sales.csv"]);
  await assert.rejects(run("cat private.txt"));
  await assert.rejects(run("cat scratch.txt"));
  await assert.rejects(run("cat /work/missing"));
});
test("a local worksheet starts with no inherited bot keys, cancels before execution and exposes no network command", async (t) => {
  const { engine } = await fixture(t);
  const run = (code) =>
    engine.tools.execute("solo", code, AbortSignal.timeout(5000));
  assert.equal((await run('echo "$FEISHU_APP_SECRET:$AI_KEY"')).trim(), ":");
  await assert.rejects(run("curl --version"));
  await assert.rejects(engine.tools.execute("solo", "ls", AbortSignal.abort()));
});
test("worksheet command is available only to an administrator in direct chat", async (t) => {
  const { send, db } = await fixture(t);
  assert.equal(await send("/work ls"), "rejected");
  assert.equal(
    await send("/work ls", { dm: true, chat: "private", user: "guest" }),
    "rejected",
  );
  assert.equal(
    await send("/work echo 123", { dm: true, chat: "me" }),
    "command",
  );
  assert.match(db.list("demo", "me")[0].body.zh_cn.content[0][0].text, /123/);
});
