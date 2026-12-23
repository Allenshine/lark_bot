import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { once } from "node:events";
import { uid } from "../src/store.js";
import { fixture, message, response } from "./fixtures.js";
import { consoleServer } from "../src/control.js";
import { connectWorker } from "../src/cluster.js";
import { settings } from "../src/settings.js";

async function stack(t, respond) {
  const token = uid(),
    other = uid();
  let local = 0;
  const f = await fixture(
    t,
    async () => {
      local++;
      return response("main");
    },
    { WORKER_TOKEN: other, workerKeys: new Map([["blue", token]]) },
  );
  const server = consoleServer(f.engine);
  const ws = (await server.listen()).replace("http:", "ws:");
  t.after(() => server.close());
  const connect = async (key = token, name = "blue") => {
    const client = connectWorker(
      ws,
      name,
      { ...f.config, WORKER_TOKEN: key },
      { respond },
    );
    t.after(() => client.terminate());
    if (key !== token || name !== "blue") {
      await new Promise((done) => client.once("close", done));
      assert.ok(!f.engine.models.nodes.has(name));
      return;
    }
    await once(client, "open");
    for (
      let i = 0;
      i < 100 && !f.engine.models.nodes.get(name)?.models.length;
      i++
    )
      await wait(10);
    assert.ok(f.engine.models.nodes.get(name)?.models.length);
    return client;
  };
  return { ...f, connect, token, other, local: () => local };
}
test("per-node secrets reject unregistered names, deprecated shared keys and duplicates", async (t) => {
  const { connect, token, other } = await stack(t, async () => response());
  await connect(other);
  await connect(token, "green");
  await connect();
  const config = settings({
    WORKER_KEYS: '{"blue":"NODE_SECRET_BLUE"}',
    NODE_SECRET_BLUE: token,
  });
  assert.equal(config.workerKeys.get("blue"), token);
  assert.throws(() =>
    settings({
      WORKER_KEYS: '{"blue":"NODE_SECRET_BLUE","green":"NODE_SECRET_GREEN"}',
      NODE_SECRET_BLUE: token,
      NODE_SECRET_GREEN: token,
    }),
  );
  assert.throws(() =>
    settings({
      WORKER_KEYS: '{"main":"NODE_SECRET_BLUE"}',
      NODE_SECRET_BLUE: token,
    }),
  );
  assert.throws(() => settings({ WORKER_KEYS: '{"blue":"NODE_SECRET_BLUE"}' }));
});
test("an in-flight response cannot be replayed on a different worker after a route change", async (t) => {
  const started = Promise.withResolvers();
  const { engine, db, send, connect, local } = await stack(
    t,
    async ({ signal, onText }) => {
      onText("部分答复");
      started.resolve();
      await new Promise((done) =>
        signal.addEventListener("abort", done, { once: true }),
      );
      return response("stale result");
    },
  );
  await connect();
  await send("/gateway blue strict");
  await engine.message(message("begin"));
  await started.promise;
  for (let i = 0; i < 60 && !engine.runtime.running.get("team")?.run.draft; i++)
    await wait(10);
  assert.equal(engine.runtime.running.get("team").run.draft, "部分答复");
  engine.models.assign("team", "main");
  await engine.drain();
  const run = db.list("run")[0];
  assert.equal(run.state, "failed");
  assert.match(run.error, /路由已变更/);
  assert.equal(run.answer, undefined);
  assert.equal(local(), 0);
  assert.equal(engine.models.requests.size, 0);
  await send("/retry");
  assert.equal(db.list("run")[0].answer, "main");
  assert.equal(local(), 1);
});
test("strict routing refuses unsupported models and worker errors without calling a second model", async (t) => {
  const { connect, engine, db, local, send } = await stack(t, async () => {
    throw Error("upstream unavailable");
  });
  await connect();
  await send("/gateway blue strict");
  await send("Q");
  assert.equal(db.list("run")[0].state, "failed");
  engine.models.nodes.get("blue").models = ["different"];
  await send("Q2");
  assert.equal(db.list("run")[0].state, "failed");
  assert.equal(local(), 0);
  await send("/gateway blue");
  await send("Q3");
  assert.equal(local(), 1);
});
test("strict groups do not starve another group or leak the held message into a direct chat", async (t) => {
  const { connect, engine, db, local, send } = await stack(t, async () =>
    response(),
  );
  const client = await connect();
  await send("/gateway blue strict");
  await send("/chat 子群");
  const created = db.list("creation")[0].target;
  assert.equal(engine.models.route(created).strict, true);
  client.terminate();
  for (let i = 0; i < 60 && engine.models.nodes.size; i++) await wait(10);
  for (let i = 0; i < 106; i++) {
    db.enqueue({
      sid: "team/" + i,
      chat: "team",
      root: String(i),
      key: "blocked:" + i,
      source: "chat",
      text: "pending",
      speaker: "owner",
    });
  }
  await send("unrelated", { chat: "other", dm: true });
  assert.equal(db.pending().length, 106);
  assert.equal(db.list("run").length, 1);
  assert.equal(local(), 1);
  assert.equal(db.list("run")[0].sid, "other");
});
