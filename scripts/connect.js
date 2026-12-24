import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { parseEnv } from "node:util";
import { spawn } from "node:child_process";
import { pairingPage } from "../src/pairing.js";
import { enroll } from "../src/enroll.js";
import { settings, missing, validAppId } from "../src/settings.js";
process.umask(0o077);

let state = { phase: "idle" },
  child,
  childFile,
  abort,
  busy = false,
  stopping = false,
  nextTry = 0;
function configFile() {
  return [".env.local", ".env"].find((x) => existsSync(x));
}
function initiate() {
  if (
    child ||
    configFile() ||
    !["idle", "expired", "declined"].includes(state.phase)
  )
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
  const name = cfg.MODELS[0];
  if (/^codex(:|$)/.test(name)) return null;
  const target = cfg.targets.get(name);
  const base = new URL(target?.base || cfg.AI_BASE_URL);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(base.hostname)) return null;
  try {
    const query = await fetch(base.href.replace(/\/+$/, "") + "/models", {
      signal: AbortSignal.timeout(2000),
      redirect: "error",
    });
    if (!query.ok) return false;
    return (await query.json()).data.some(
      (x) => x.id === (target?.model || name),
    );
  } catch {
    return false;
  }
}
async function tick() {
  if (stopping || busy) return;
  busy = true;
  try {
    const file = configFile();
    if (!file && child) {
      state = { phase: "restart" };
      return;
    }
    if (!file) {
      if (state.phase === "waiting" && state.expires <= Date.now())
        state = { phase: "expired" };
      return;
    }
    const first = await readFile(file, "utf8");
    const fallback =
      file !== ".env" && existsSync(".env")
        ? await readFile(".env", "utf8")
        : "";
    const raw = JSON.stringify([file, first, fallback]);
    if (child && childFile !== raw) {
      state = { phase: "restart" };
      return;
    }
    const cfg = settings({
      ...parseEnv(fallback),
      ...parseEnv(first),
      ...process.env,
    });
    const issues = missing(cfg);
    if (issues.length) {
      state = {
        phase: !validAppId(cfg.FEISHU_APP_ID)
          ? "invalid"
          : issues.length === 1 && issues[0] === "ADMIN_IDS"
            ? "unpaired"
            : "incomplete",
      };
      return;
    }
    if (child) {
      const source = child;
      const report = await new Promise((resolve) => {
        const finish = (value) => {
          clearTimeout(timeout);
          source.off("message", finish);
          resolve(value);
        };
        const timeout = setTimeout(() => finish(null), 1800);
        source.once("message", finish);
        source.send("connection-report", (err) => {
          if (err) finish(null);
        });
      });
      if (child !== source || stopping) return;
      if (report?.connection !== "connected") {
        state = {
          phase: report?.connection === "failed" ? "failed" : "starting",
        };
        return;
      }
      const ready = await isListed(cfg);
      if (child !== source || stopping) return;
      state = {
        phase: ready === false ? "model" : ready ? "ready" : "online",
        model: cfg.MODELS[0],
        seen: report.seen,
        trials: report.trials,
      };
      return;
    }
    if (await health(cfg.PORT)) {
      state = { phase: "occupied" };
      return;
    }
    if (Date.now() < nextTry) {
      state = { phase: "failed" };
      return;
    }
    state = { phase: "starting" };
    if (child || stopping) return;
    childFile = raw;
    child = spawn(process.execPath, ["src/main.js", "--supervised"], {
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    });
    child.once("exit", () => {
      child = null;
      childFile = null;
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
