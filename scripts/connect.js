import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { parseEnv } from "node:util";
import { spawn } from "node:child_process";
import { pairingPage } from "../src/pairing.js";
import { enroll } from "../src/enroll.js";
import { settings, missing } from "../src/settings.js";
process.umask(0o077);

let state = { phase: "idle" },
  child,
  abort,
  busy = false,
  stopping = false,
  nextTry = 0;
function configFile() {
  return [".env.local", ".env"].find((x) => existsSync(x));
}
function initiate() {
  if (configFile() || !["idle", "expired", "declined"].includes(state.phase))
    return;
  state = { phase: "opening" };
  abort = new AbortController();
  enroll({
    signal: abort.signal,
    show({ url, expireIn }) {
      state = { phase: "waiting", url, expires: Date.now() + 1000 * expireIn };
    },
  })
    .then(() => {
      state = { phase: "starting" };
    })
    .catch((e) => {
      state = { phase: e.code === "expired_token" ? "expired" : "declined" };
    });
}

async function health(port) {
  try {
    const r = await fetch("http://127.0.0.1:" + port + "/health", {
      signal: AbortSignal.timeout(1500),
      redirect: "error",
    });
    if (!r.ok) return;
    return await r.json();
  } catch {
    return null;
  }
}
async function isListed(cfg) {
  const base = new URL(cfg.AI_BASE_URL);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(base.hostname)) return null;
  try {
    const query = await fetch(cfg.AI_BASE_URL.replace(/\/+$/, "") + "/models", {
      signal: AbortSignal.timeout(2000),
      redirect: "error",
    });
    if (!query.ok) return false;
    return (await query.json()).data.some((x) => x.id === cfg.MODELS[0]);
  } catch {
    return false;
  }
}
async function tick() {
  if (stopping || busy) return;
  busy = true;
  try {
    const file = configFile();
    if (!file) {
      if (state.phase === "waiting" && state.expires <= Date.now())
        state = { phase: "expired" };
      return;
    }
    const cfg = settings({
      ...parseEnv(await readFile(file, "utf8")),
      ...process.env,
    });
    if (missing(cfg).length) {
      state = { phase: "unpaired" };
      return;
    }
    const service = await health(cfg.PORT);
    if (service?.mode === "live") {
      if (service.ws !== "connected") {
        state = { phase: service.ws === "failed" ? "failed" : "starting" };
        return;
      }
      const ready = await isListed(cfg);
      state = {
        phase: ready === false ? "model" : ready ? "ready" : "online",
        model: cfg.MODELS[0],
      };
      return;
    }
    if (service || Date.now() < nextTry) {
      state = { phase: "failed" };
      return;
    }
    state = { phase: "starting" };
    if (child || stopping) return;
    child = spawn(process.execPath, ["src/main.js"], {
      stdio: ["ignore", "inherit", "inherit"],
    });
    child.once("exit", () => {
      child = null;
      nextTry = Date.now() + 30000;
      state = { phase: "failed" };
    });
  } catch {
    state = { phase: "failed" };
  } finally {
    busy = false;
  }
}
if (process.argv[2] === "--follow" && !configFile()) {
  const file = process.argv[3];
  const [detail, url] = (await readFile(file, "utf8")).split("\n");
  const expires =
    (await stat(file)).mtimeMs +
    Number(detail.match(/(\d+)\s*秒/)?.[1] || 0) * 1000;
  if (url?.startsWith("https://open.feishu.cn/") && expires > Date.now())
    state = { phase: "waiting", url, expires };
}
const page = pairingPage({
  initiate,
  getStatus: () => state,
  port: Number(process.env.PAIRING_PORT || 4320),
});
const url = await page.listen();
console.log(url);
await tick();
const timer = setInterval(tick, 3000);
async function shutdown() {
  stopping = true;
  clearInterval(timer);
  abort?.abort();
  child?.kill("SIGTERM");
  await page.close();
}
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
