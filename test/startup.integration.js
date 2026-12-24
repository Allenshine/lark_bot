import test from "node:test";
import assert from "node:assert/strict";
import { enroll } from "../src/enroll.js";
import { spawn, execFileSync } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";
import { once } from "node:events";
import {
  readFile,
  stat,
  writeFile,
  unlink,
  mkdir,
  mkdtemp,
  rm,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";

test(
  "creator setup to supervised SDK, first mention, callback, local inference and changed settings",
  { timeout: 110000 },
  async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), "foreman-first-use-"));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const file = join(cwd, ".env.local");
    const src = join(cwd, "src");
    await mkdir(src);
    const entry = new URL("../src/main.js", import.meta.url);
    const peer = new URL("./onboarding-peer.js", import.meta.url);
    await writeFile(
      join(src, "main.js"),
      "import(" +
        JSON.stringify(peer.href) +
        ").then(()=>import(" +
        JSON.stringify(entry.href) +
        "));",
    );
    const local = process.env.LOCAL_AI_URL || "http://127.0.0.1:11434/v1";
    const stub = createServer((req, res) =>
      res.end(JSON.stringify({ mode: "live", ws: "connected" })),
    );
    stub.listen(0, "127.0.0.1");
    await once(stub, "listening");
    t.after(() => stub.close());
    const env = {
      PATH: process.env.PATH,
      STARTUP_TEST: "loopback",
      PORT: String(stub.address().port),
      PAIRING_PORT: "0",
      LOCAL_MODEL: process.env.LOCAL_MODEL || "qwen3.5:0.8b",
      LOCAL_AI_URL: local,
    };
    const script = (name) =>
      fileURLToPath(new URL("../scripts/" + name + ".js", import.meta.url));
    const p = spawn(process.execPath, [script("connect")], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "inherit"],
    });
    const done = once(p, "exit");
    t.after(async () => {
      p.kill("SIGTERM");
      await done;
    });
    const base = String((await once(p.stdout, "data"))[0]).trim();
    p.stdout.resume();
    const state = async () =>
      await (
        await fetch(base + "/state", { headers: { "x-pairing": "local" } })
      ).json();
    async function check(phase, seen = []) {
      let last;
      for (let i = 0; i < 90; i++) {
        last = await state();
        if (last.phase === phase && seen.every((k) => last.seen?.includes(k)))
          return last;
        await wait(200);
      }
      assert.fail("Expected " + phase + " but got " + JSON.stringify(last));
    }
    await check("idle");
    await writeFile(file, "FEISHU_APP_ID=cli_fake\n");
    await check("invalid");
    await writeFile(
      file,
      "FEISHU_APP_ID=cli_" +
        "a".repeat(16) +
        "\nFEISHU_APP_SECRET=fake\nAI_KEY=local\n",
    );
    await check("unpaired");
    await unlink(file);
    await enroll({ file, env }, async () => ({
      client_id: "cli_" + "0".repeat(16),
      client_secret: "A".repeat(32),
      user_info: { open_id: "ou_case" },
    }));
    assert.equal((await stat(file)).mode & 511, 384);
    await check("occupied");
    await new Promise((resolve) => stub.close(resolve));
    await check("starting");
    await check("ready");
    const result = join(cwd, "result.json");
    for (let i = 0; i < 290 && !existsSync(result); i++) await wait(200);
    const { posts, patched, answered } = JSON.parse(
      await readFile(result, "utf8"),
    );
    assert.deepEqual(posts, ["interactive", "interactive", "post"]);
    assert.ok(patched > 0 && answered);
    const required = ["mention", "card", "click", "refresh", "reply", "model"];
    const ready = await check("ready", required);
    assert.deepEqual(ready.trials, { group: "answered" });
    assert.deepEqual(Object.keys(ready).sort(), [
      "model",
      "phase",
      "seen",
      "trials",
    ]);
    const diagnostics = JSON.parse(
      execFileSync(process.execPath, [script("ops"), "diagnostics"], {
        cwd,
        env,
      }),
    );
    const observed = diagnostics.checks
      .filter((x) => x.current)
      .map((x) => x.key);
    for (const key of required) assert.ok(observed.includes(key), key);
    const original = await readFile(file, "utf8");
    await writeFile(file, original.replace("ou_case", "ou_new"));
    assert.equal((await check("restart")).seen, undefined);
    await writeFile(file, original);
    await check("ready", required);
  },
);
