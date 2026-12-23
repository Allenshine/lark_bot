import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, stat, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { readCompletion } from "../src/stream.js";
import { enroll } from "../src/enroll.js";
import { settings, missing } from "../src/settings.js";
import { fixture, message, call, response, click } from "./fixtures.js";
import { inbound } from "../src/message.js";

test("new app enrollment binds one creator without overwriting credentials", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "foreman-onboarding-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, ".env.local");
  const register = async (opts) => {
    assert.equal(opts.createOnly, true);
    assert.equal(opts.addons.preset, false);
    assert.ok(
      opts.addons.events.items.tenant.includes("im.message.receive_v1"),
    );
    assert.deepEqual(opts.addons.callbacks.items, ["card.action.trigger"]);
    return {
      client_id: "cli_" + "a".repeat(16),
      client_secret: "random",
      user_info: { open_id: "ou_owner" },
    };
  };
  assert.ok((await enroll({ file, env: {} }, register)).paired);
  const data = settings(parseEnv(await readFile(file, "utf8")));
  assert.deepEqual(data.ALLOWED_USERS, ["ou_owner"]);
  assert.deepEqual(missing(data), []);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  await assert.rejects(enroll({ file, env: {} }, register), /保留/);
});
test("incomplete creator information prevents startup and remote model injection fails", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "foreman-onboarding-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, ".env.local");
  const register = async () => ({
    client_id: "cli_" + "2".repeat(16),
    client_secret: "local",
  });
  await assert.rejects(
    enroll({ file, env: { LOCAL_AI_URL: "https://example.org" } }, register),
  );
  assert.equal((await enroll({ file, env: {} }, register)).paired, false);
  const data = settings(parseEnv(await readFile(file, "utf8")));
  assert.deepEqual(missing(data), ["ADMIN_IDS"]);
  assert.deepEqual(data.ALLOWED_USERS, ["unpaired"]);
});
test("a resumed reminder consumes saved tool outputs exactly once", async (t) => {
  let counter = 0;
  const { engine, db, send } = await fixture(t, async ({ messages }) => {
    if (++counter === 1)
      return call("reminder", { delay: "10m", prompt: "喝水" });
    if (counter === 2) throw Error("timeout");
    assert.equal(messages.at(-1).role, "tool");
    assert.equal(JSON.parse(messages.at(-1).content).task, "喝水");
    return response("已安排");
  });
  await send("过会儿叫我喝水");
  const row = db.list("run")[0];
  assert.equal(row.state, "failed");
  assert.equal(db.list("snapshot").length, 1);
  assert.ok(await engine.click(click(row, "resume")));
  await engine.drain();
  assert.equal(db.list("job").length, 1);
  assert.equal(db.list("run")[0].state, "done");
  assert.equal(db.list("snapshot").length, 0);
});
test("after final delivery failure the stored answer is sent without another generation", async (t) => {
  let invocations = 0;
  const { engine, db, port, send } = await fixture(t, async () => {
    invocations++;
    return response("result");
  });
  const normal = port.send.bind(port);
  let offline = true;
  port.send = (...args) => {
    if (args[1] === "post" && offline) {
      offline = false;
      throw Error("offline");
    }
    return normal(...args);
  };
  await send("hello");
  const first = db.list("run")[0];
  assert.equal(first.state, "failed");
  await engine.click(click(first, "resume"));
  await engine.drain();
  assert.equal(db.list("run")[0].answer, "result");
  assert.equal(invocations, 1);
  assert.equal(db.list("demo").filter((x) => x.type === "post").length, 1);
});
test("a service restart after tool completion reclaims queued input and all steering", async (t) => {
  const { db, engine } = await fixture(t, async ({ messages }) => {
    assert.equal(messages.at(-1).content, "saved");
    return response();
  });
  const m = inbound(message("recover this"), "assistant");
  db.enqueue(m);
  db.claim(m.key);
  const next = { ...m, key: "supplement" };
  db.enqueue(next);
  db.claim(next.key);
  db.put("run", "original", {
    ...m,
    id: "original",
    state: "running",
    keys: [m.key, next.key],
    steps: ["tool"],
  });
  db.put("request", "original", m);
  db.put("lastRun", m.sid, "original");
  db.put("snapshot", "original", {
    ...m,
    version: 1,
    keys: [m.key, next.key],
    history: [],
    inbox: [],
    files: [],
    remaining: [],
    messages: [{ role: "tool", content: "saved" }],
  });
  engine.recover();
  await engine.drain();
  assert.equal(
    db.first("select count(*) c from queue where state in ('active','pending')")
      .c,
    0,
  );
  assert.equal(
    db.list("run").find((x) => x.resuming === "original").state,
    "done",
  );
  assert.equal(db.list("snapshot").length, 0);
});
test("an interrupted write is never silently issued twice", async (t) => {
  let called = 0;
  const { db, engine, send } = await fixture(t, async () => {
    if (++called === 1) return call("write_file", { name: "a", text: "test" });
    return response();
  });
  const entered = Promise.withResolvers();
  engine.tools.write = async () => {
    entered.resolve();
    await Promise.resolve();
    throw Error("stopped");
  };
  await engine.message(message("write"));
  await entered.promise;
  engine.runtime.interrupt("team");
  await engine.drain();
  await send("/retry");
  assert.equal(db.list("run")[0].uncertain, true);
  assert.equal(called, 1);
  await send("/retry");
  assert.equal(called, 2);
  assert.equal(db.list("run")[0].state, "done");
});
function stream(events) {
  const bytes = Buffer.from(
    events
      .map(
        (e) =>
          "data: " +
          (typeof e === "string" ? e : JSON.stringify(e)) +
          "\r\n\r\n",
      )
      .join(""),
  );
  const body = new ReadableStream({
    start(c) {
      for (let i = 0; i < bytes.length; i += 5)
        c.enqueue(bytes.subarray(i, i + 5));
      c.close();
    },
  });
  return new Response(body, {
    headers: { "Content-Type": "text/event-stream; charset=utf-8" },
  });
}
test("SSE combines split unicode, tool parameters, usage and ignores reasoning", async () => {
  const delta = (d) => ({ choices: [{ delta: d }] });
  const chunks = [];
  const result = await readCompletion(
    stream([
      delta({ reasoning_content: "internal" }),
      delta({ content: "下" }),
      delta({ content: "一步" }),
      delta({
        tool_calls: [
          {
            index: 0,
            id: "t",
            function: { name: "search", arguments: '{"query":"' },
          },
        ],
      }),
      delta({ tool_calls: [{ index: 0, function: { arguments: '你好"}' } }] }),
      { usage: { completion_tokens: 9 } },
      "[DONE]",
    ]),
    (s) => chunks.push(s),
  );
  assert.deepEqual(chunks, ["下", "下一步"]);
  const msg = result.choices[0].message;
  assert.equal(JSON.parse(msg.tool_calls[0].function.arguments).query, "你好");
  assert.equal(result.usage.completion_tokens, 9);
  await assert.rejects(
    readCompletion(stream([delta({ content: "incomplete" })])),
    /中断/,
  );
});
