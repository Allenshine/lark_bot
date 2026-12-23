import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { fixture } from "./fixtures.js";
import { consoleServer } from "../src/control.js";
import { uid } from "../src/store.js";

async function until(fn) {
  for (let i = 0; i < 160; i++) {
    if (fn()) return;
    await wait(50);
  }
  throw Error("worker did not enter the requested state");
}

test(
  "real secondary process reconnects to a strict group route and answers exactly one pending question with local inference",
  { timeout: 90000 },
  async (t) => {
    const url = new URL(
      process.env.LOCAL_AI_URL || "http://127.0.0.1:11434/v1",
    );
    assert.equal(url.hostname, "127.0.0.1");
    assert.equal(url.protocol, "http:");
    const token = uid(),
      model = process.env.LOCAL_MODEL || "qwen3.5:0.8b";
    let local = 0;
    const { engine, send, config, db } = await fixture(
      t,
      () => {
        local++;
        throw Error("local route used");
      },
      { workerKeys: new Map([["green", token]]), MODELS: [model] },
    );
    const server = consoleServer(engine);
    const endpoint = await server.listen();
    const running = new Set();
    const stop = async (child) => {
      if (child.exitCode === null && child.signalCode === null) {
        const closed = once(child, "exit");
        child.kill("SIGTERM");
        await closed;
      }
      running.delete(child);
    };
    t.after(async () => {
      for (const c of running) await stop(c);
      await server.close();
    });
    async function start() {
      const child = spawn(process.execPath, ["src/worker.js", "green"], {
        env: {
          WORKER_TOKEN: token,
          WORKER_URL: endpoint.replace("http:", "ws:"),
          AI_BASE_URL: url.href,
          AI_KEY: "local",
          MODELS: model,
          DATA_DIR: config.root,
        },
        stdio: "ignore",
      });
      running.add(child);
      await until(() =>
        engine.models.nodes.get("green")?.models.includes(model),
      );
      return child;
    }
    const first = await start();
    await send("/gateway green strict");
    assert.equal(engine.models.route("team").strict, true);
    await stop(first);
    await until(() => !engine.models.route("team").online);
    const m = { root: "topic", thread: "thread", mid: "queue1" };
    await send("只回复数字，7 加 8 是多少？", m);
    await send("只回复数字，7 加 8 是多少？", m);
    assert.equal(db.pending().length, 1);
    assert.equal(db.list("run").length, 0);
    assert.equal(db.get("demo", m.mid).emoji, "OneSecond");
    const second = await start();
    assert.notEqual(first.pid, second.pid);
    await engine.drain();
    const results = db.list("run", "team/topic");
    assert.equal(results.length, 1);
    assert.equal(results[0].state, "done");
    assert.match(results[0].answer, /15/);
    assert.equal(db.pending().length, 0);
    assert.equal(local, 0);
    assert.equal(
      db.list("demo", "team/topic").filter((x) => x.type === "post").length,
      1,
    );
    assert.equal(
      db.trace({ run: results[0].id }).filter((x) => x.event === "gateway.done")
        .length,
      1,
    );
    t.diagnostic(
      JSON.stringify({
        model,
        starts: 2,
        posted: 1,
        localFallbacks: local,
        answer: results[0].answer.trim(),
        tokens: results[0].tokens,
      }),
    );
  },
);
