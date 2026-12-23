import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { uid, now, openStore } from "../src/store.js";
import { settings, missing } from "../src/settings.js";
import { connectWorker } from "../src/cluster.js";
import { consoleServer } from "../src/control.js";
import { WebSocket } from "ws";
import { interval, next } from "../src/jobs.js";
import { publicURL } from "../src/browser.js";
import { fixture, message, response } from "./fixtures.js";
import { symlink } from "node:fs/promises";
import { join } from "node:path";

async function service(t, options = {}) {
  const f = await fixture(t, async () => response("main result"), options);
  const server = consoleServer(f.engine);
  const url = await server.listen();
  t.after(() => server.close());
  return { ...f, url, server };
}
test("console rejects cross origin requests and returns filtered state and trace", async (t) => {
  const { url, send } = await service(t);
  await send("alpha");
  await send("beta", { chat: "elsewhere" });
  const headers = { "x-foreman": "demo" };
  assert.equal((await fetch(url + "/api/state")).status, 401);
  assert.equal(
    (
      await fetch(url + "/api/state", {
        headers: { ...headers, Origin: "https://example.org" },
      })
    ).status,
    403,
  );
  const state = await (
    await fetch(url + "/api/state?sid=team", { headers })
  ).json();
  assert.equal(state.runs.length, 1);
  assert.equal(state.runs[0].title, "alpha");
  const events = await (
    await fetch(url + "/api/trace?q=alpha", { headers })
  ).json();
  assert.equal(events[0].event, "start");
  assert.equal((await fetch(url + "/")).status, 200);
  assert.equal((await fetch(url + "/../../.env")).status, 401);
});
test("inbound webhooks require a token, are idempotent and fan out over WebSocket", async (t) => {
  const token = uid();
  const { url, engine, dest, db } = await service(t, { HOOK_TOKEN: token });
  const headers = {
    Authorization: "Bearer " + token,
    "idempotency-key": "first",
  };
  const socket = new WebSocket(url.replace("http", "ws") + "/stream/build", {
    headers,
  });
  await once(socket, "open");
  const packet = once(socket, "message");
  engine.jobs.create(dest, "hook", "check", { match: "build" });
  const payload = { method: "POST", body: JSON.stringify({ stage: "ready" }) };
  assert.equal((await fetch(url + "/events/build", payload)).status, 401);
  const accepted = await fetch(url + "/events/build", { ...payload, headers });
  assert.equal((await accepted.json()).count, 1);
  const [data] = await packet;
  assert.equal(JSON.parse(data.toString()).payload.stage, "ready");
  const duplicated = await fetch(url + "/events/build", {
    ...payload,
    headers,
  });
  assert.ok((await duplicated.json()).duplicate);
  await engine.drain();
  assert.equal(db.list("run").length, 1);
  socket.close();
});
test("remote model node runs a group turn and falls back after disconnect", async (t) => {
  const { url, config, engine, send, db } = await service(t, {
    WORKER_TOKEN: uid(),
  });
  const worker = connectWorker(url.replace("http", "ws"), "blue", config, {
    respond: async (ctx) => {
      assert.equal(ctx.run.payer, "team");
      return response("remote result");
    },
  });
  await once(worker, "open");
  for (
    let i = 0;
    i < 25 && !engine.models.nodes.get("blue")?.models.length;
    i++
  )
    await sleep(15);
  await send("/gateway blue");
  await send("remote");
  assert.equal(db.list("run")[0].answer, "remote result");
  await send("personal", { chat: "d", dm: true });
  assert.equal(db.list("run")[0].answer, "main result");
  worker.close();
  await once(worker, "close");
  await send("return");
  assert.equal(db.list("run")[0].answer, "main result");
  assert.ok(db.list("run")[0].steps.some((x) => x.includes("主节点")));
});
test("strict configuration isolates playground and refuses unsafe endpoints", () => {
  const demo = settings(
    {
      FEISHU_APP_SECRET: "temporary",
      AI_KEY: "temporary",
      BROWSER_ENABLED: "true",
      SANDBOX_IMAGE: "test",
    },
    true,
  );
  assert.equal(demo.FEISHU_APP_SECRET, null);
  assert.equal(demo.AI_KEY, null);
  assert.equal(demo.BROWSER_ENABLED, false);
  assert.equal(demo.SANDBOX_IMAGE, null);
  assert.ok(missing(settings({})).includes("ADMIN_IDS"));
  assert.throws(() => settings({ AI_BASE_URL: "http://example.org" }));
  assert.throws(() => settings({ MODELS: "codex" }));
  assert.throws(() => settings({ WORKER_TOKEN: "too_short" }));
  assert.throws(() =>
    settings({ LOCAL_AI_URL: "https://remote.example.org" }, true),
  );
});
test("transaction rollback, usage filter and trace filters", () => {
  const db = openStore(":memory:");
  assert.throws(() =>
    db.transaction(() => {
      db.put("sample", "key", "value");
      throw Error("undo");
    }),
  );
  assert.equal(db.get("sample", "key"), null);
  db.log("a", "first", { value: 1 }, "r");
  db.log("b", "second", { value: 2 }, "r2");
  assert.equal(db.trace({ run: "r2" })[0].sid, "b");
  assert.equal(db.trace({ q: "value", after: 1 }).length, 1);
  db.close();
});
test("single fire jobs survive concurrent ticks and preserve creator identity", async (t) => {
  const { db, engine, dest } = await fixture(t);
  const job = engine.jobs.create(dest, "clock", "check", { delay: "10s" });
  db.put("job", job.id, { ...job, due: now() - 1 });
  await Promise.all([engine.jobs.tick(), engine.jobs.tick()]);
  await engine.drain();
  assert.equal(db.list("run").length, 1);
  assert.equal(db.list("run")[0].speaker, "owner");
  assert.equal(engine.jobs.active().length, 0);
  assert.throws(() =>
    engine.jobs.create({ ...dest, depth: 5 }, "clock", "loop", { delay: "1s" }),
  );
});
test("cron timezone, missed schedules and fresh context isolation", async (t) => {
  assert.equal(interval("2小时"), 7200000);
  assert.throws(() => interval("2"));
  assert.equal(
    next("0 9 * * 1-5", "Asia/Shanghai", Date.UTC(2026, 0, 5, 0)),
    Date.UTC(2026, 0, 5, 1),
  );
  const { db, engine, dest, send } = await fixture(t);
  await send("old");
  const history = db.get("history", dest.sid);
  const job = engine.jobs.create(dest, "cron", "check", {
    cron: "0 * * * *",
    fresh: true,
  });
  db.put("job", job.id, { ...job, due: now() - 86400000 });
  await engine.jobs.tick();
  await engine.drain();
  assert.deepEqual(db.get("history", dest.sid), history);
  assert.ok(db.get("job", job.id).due > now());
  assert.throws(() => engine.jobs.cancel("team", job.id, "other", false));
});
test("doc watcher latches continuous changes and exits on repeated failures", async (t) => {
  const { db, engine, dest, port } = await fixture(t);
  const jobs = engine.jobs;
  const j = jobs.create(dest, "doc", "doc update", {
    check: "abc",
    last: await jobs.sample("doc", "abc", "team"),
  });
  for (const text of ["new", "newer", "newer", "final"]) {
    db.put("sampleDoc", "abc", text);
    await jobs.poll(db.get("job", j.id));
  }
  assert.equal(db.get("job", j.id).seq, 2);
  port.document = async () => {
    throw Error("unavailable");
  };
  for (let i = 0; i < 3; i++) await jobs.poll(db.get("job", j.id));
  assert.equal(db.get("job", j.id).active, false);
  assert.equal(db.get("job", j.id).seq, 3);
});
test("passive event subscription fires without mention, and only once", async (t) => {
  const { engine, dest, db } = await fixture(t);
  engine.jobs.create(dest, "event", "summarize", { match: "ready" });
  await engine.message(message("ready", { mention: false }));
  await engine.message(message("ready", { mention: false }));
  await engine.drain();
  assert.equal(db.list("run").length, 1);
});
test("knowledge revisions cannot cross session boundaries or overwrite external pages", async (t) => {
  const { engine } = await fixture(t);
  const lib = engine.library;
  const page = lib.save("a", "first", "计划", "周五交付");
  assert.equal(lib.search("a", "交付")[0].key, page.key);
  assert.equal(lib.search("b", "交付").length, 0);
  lib.save("a", "second", "计划", "周六交付");
  assert.equal(lib.restore("a", page.key, 1, "third").version, 3);
  assert.equal(lib.read("a", page.key).text, "周五交付");
  assert.throws(() => lib.read("b", page.key));
  lib.save("a", "person", "source", "body", "doc", "external");
  assert.throws(() => lib.save("a", "person", "source", "replace", "doc"));
});
test("file tools prevent path traversal, clobber, symlinks and reading other workspaces", async (t) => {
  const { engine } = await fixture(t);
  const { tools } = engine;
  await tools.write("a", "note.md", "hello");
  assert.equal((await tools.read("a", "note.md")).toString(), "hello");
  await assert.rejects(() => tools.read("b", "note.md"));
  await assert.rejects(() => tools.write("a", "note.md", "overwritten"));
  await assert.rejects(() => tools.write("a", "../note", "escape"));
  const dest = join(await tools.folder("a"), "link");
  await symlink("/etc/hosts", dest);
  await assert.rejects(() => tools.read("a", "link"));
  await assert.rejects(() =>
    tools.execute("a", "pwd", new AbortController().signal),
  );
});
test("browser is disabled by default and rejects local and non-HTTPS targets", async (t) => {
  const { engine } = await fixture(t);
  await assert.rejects(() => engine.rooms.get("s"));
  for (const url of [
    "https://127.0.0.1",
    "https://10.3.2.1",
    "file:///tmp/a",
    "https://[::1]",
    "https://169.254.169.254",
    "http://example.org",
  ])
    await assert.rejects(() => publicURL(url));
});
