import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { z } from "zod";

const list = z
  .string()
  .default("")
  .transform((v) =>
    v
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean),
  );
const flag = z
  .enum(["true", "false"])
  .default("false")
  .transform((v) => v === "true");
const options = z.object({
  FEISHU_APP_ID: z.string().optional(),
  FEISHU_APP_SECRET: z.string().optional(),
  ADMIN_IDS: list,
  ALLOWED_USERS: list,
  ALLOWED_CHATS: list,
  MODELS: list,
  STREAM: z
    .enum(["true", "false"])
    .default("true")
    .transform((v) => v === "true"),
  MODEL_TARGETS: z.string().default("{}"),
  MODEL_PRICES: z.string().default("{}"),
  AI_KEY: z.string().optional(),
  AI_BASE_URL: z.url().default("https://api.openai.com/v1"),
  DEFAULT_EFFORT: z.enum(["auto", "low", "medium", "high"]).default("auto"),
  TRUSTED_CODEX: flag,
  BROWSER_ENABLED: flag,
  SANDBOX_IMAGE: z.string().optional(),
  TIME_ZONE: z.string().default("Asia/Shanghai"),
  PORT: z.coerce.number().int().min(0).max(65535).default(4317),
  WORKER_TOKEN: z.string().optional(),
  WORKER_KEYS: z.string().default("{}"),
  CONTROL_TOKEN: z.string().optional(),
  HOOK_TOKEN: z.string().optional(),
  PERSONAL_KEYS: z.string().default("{}"),
  MONTHLY_LIMIT: z.coerce.number().int().nonnegative().default(0),
  REVIEW_REPOS: list,
  GITHUB_TOKEN: z.string().optional(),
  DATA_DIR: z.string().default(".runtime"),
  WORKERS: z.coerce.number().int().min(1).max(24).default(4),
});
// Keep local history, files, workers and control credentials scoped to the installed application.
export function liveDirectory(env) {
  const base = resolve(env.DATA_DIR || ".runtime", "live");
  if (!env.FEISHU_APP_ID) return base;
  const tag = createHash("sha256")
    .update(env.FEISHU_APP_ID)
    .digest("hex")
    .slice(0, 24);
  return resolve(base, tag);
}
export function settings(env, demo = false) {
  const v = options.parse(env);
  new Intl.DateTimeFormat("zh", { timeZone: v.TIME_ZONE });
  const root = demo
    ? resolve(v.DATA_DIR, env.LOCAL_AI_URL ? "local-model" : "playground")
    : liveDirectory(v);
  const keys = z
    .record(z.string(), z.string().regex(/^PERSONAL_KEY_[A-Z0-9_]+$/))
    .parse(JSON.parse(v.PERSONAL_KEYS));
  const personal = new Map(
    Object.entries(keys)
      .filter(([, name]) => env[name])
      .map(([id, name]) => [id, env[name]]),
  );
  if (demo) {
    const local = env.LOCAL_AI_URL;
    if (local) {
      const endpoint = new URL(local);
      if (
        endpoint.hostname !== "127.0.0.1" ||
        endpoint.protocol !== "http:" ||
        endpoint.username ||
        endpoint.password
      )
        throw Error("演示环境只允许本机模型");
    }
    return {
      ...v,
      demo,
      root,
      WORKER_TOKEN: null,
      WORKER_KEYS: undefined,
      workerKeys: new Map(),
      HOOK_TOKEN: null,
      local: !!local,
      AI_BASE_URL: local,
      ADMIN_IDS: ["owner"],
      ALLOWED_CHATS: [],
      ALLOWED_USERS: [],
      MODELS: local
        ? [env.LOCAL_MODEL || "qwen3:0.6b"]
        : ["演示助手", "演示助手 · 快速"],
      personal: new Map(),
      TRUSTED_CODEX: false,
      BROWSER_ENABLED: false,
      SANDBOX_IMAGE: null,
      REVIEW_REPOS: [],
      GITHUB_TOKEN: null,
      AI_KEY: local ? "local" : null,
      FEISHU_APP_ID: null,
      FEISHU_APP_SECRET: null,
    };
  }
  if (!v.MODELS.length) v.MODELS = ["gpt-4.1-mini"];
  const u = new URL(v.AI_BASE_URL);
  if (
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    (u.protocol !== "https:" &&
      !(
        u.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)
      ))
  )
    throw Error("模型地址需要 HTTPS 或本机回环地址");
  if (
    v.MODELS.some((m) => m === "codex" || m.startsWith("codex:")) &&
    !v.TRUSTED_CODEX
  )
    throw Error("使用本机 Codex 需启用 TRUSTED_CODEX 并限制为个人私聊");
  for (const token of [v.HOOK_TOKEN, v.CONTROL_TOKEN, v.WORKER_TOKEN])
    if (token && token.length < 24)
      throw Error("控制台或事件令牌至少需要 24 个字符");
  const spec = z
    .record(
      z.string(),
      z.strictObject({
        base: z.url(),
        model: z.string().min(1),
        key: z.string().regex(/^MODEL_KEY_[A-Z0-9_]+$/),
        stream: z.boolean().default(true),
      }),
    )
    .parse(JSON.parse(v.MODEL_TARGETS));
  const targets = new Map();
  for (const [name, item] of Object.entries(spec)) {
    if (!v.MODELS.includes(name) || /^codex(:|$)/.test(name))
      throw Error("模型别名必须在 MODELS 中声明");
    const path = new URL(item.base);
    if (
      path.username ||
      path.password ||
      path.search ||
      path.hash ||
      !(
        path.protocol === "https:" ||
        (path.protocol === "http:" &&
          ["localhost", "127.0.0.1", "[::1]"].includes(path.hostname))
      )
    )
      throw Error("别名需要 HTTPS 或本机模型地址");
    if (!env[item.key]) throw Error("请配置 " + item.key);
    targets.set(name, { ...item, secret: env[item.key] });
  }
  const names = z
    .record(
      z.string().regex(/^[a-zA-Z0-9_-]{1,40}$/),
      z.string().regex(/^NODE_SECRET_[A-Z0-9_]+$/),
    )
    .parse(JSON.parse(v.WORKER_KEYS));
  const workerKeys = new Map();
  const used = new Set([v.CONTROL_TOKEN, v.HOOK_TOKEN, v.WORKER_TOKEN]);
  for (const [name, key] of Object.entries(names)) {
    if (
      name === "main" ||
      !env[key] ||
      env[key].length < 24 ||
      used.has(env[key])
    )
      throw Error("工作节点需要独立的有效密钥");
    used.add(env[key]);
    workerKeys.set(name, env[key]);
  }
  return { ...v, demo, root, personal, targets, workerKeys };
}
export function validAppId(value) {
  return typeof value === "string" && /^cli_[\da-fA-F]{16}$/.test(value);
}
export function missing(config) {
  const errors = [];
  if (config.FEISHU_APP_ID && !validAppId(config.FEISHU_APP_ID))
    errors.push("有效的 FEISHU_APP_ID（cli_ 后接 16 位十六进制字符）");
  for (const k of ["FEISHU_APP_ID", "FEISHU_APP_SECRET", "ADMIN_IDS"])
    if (!config[k]?.length) errors.push(k);
  if (
    config.MODELS.some(
      (m) => !/^codex(:|$)/.test(m) && !config.targets?.has(m),
    ) &&
    !config.AI_KEY &&
    !config.personal.size
  )
    errors.push("AI_KEY");
  return errors;
}
