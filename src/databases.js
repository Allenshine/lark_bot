import { Worker } from "node:worker_threads";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { hash, uid, clean, now, clip } from "./store.js";
import { z } from "zod";

const nameRule = /^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/;
const scalar = z.union([z.number(), z.string(), z.null()]);
const parameters = z
  .union([z.array(scalar).max(256), z.record(z.string(), scalar)])
  .nullish();

async function evaluate(sql, params, source, budget) {
  if (
    typeof sql !== "string" ||
    !sql.trim() ||
    sql.length > 24000 ||
    sql.includes("\0")
  )
    throw Error("请提供不超过 24000 字的 SQL");
  if (
    !parameters.safeParse(params).success ||
    JSON.stringify(params || []).length > 128000
  )
    throw Error("绑定的参数无效");
  if (budget < 1) throw Error("数据库排队超时");
  const active = Promise.withResolvers();
  const worker = new Worker(new URL("./query-worker.js", import.meta.url), {
    execArgv: [],
    env: {},
    workerData: { source, sql, params },
    resourceLimits: {
      maxOldGenerationSizeMb: 96,
      maxYoungGenerationSizeMb: 12,
    },
  });
  const timer = setTimeout(
    () => active.reject(Error("数据库操作超时")),
    budget,
  );
  worker.once("message", active.resolve);
  worker.once("exit", () => active.reject(Error("工作进程提前退出")));
  worker.once("error", active.reject);
  try {
    const row = await active.promise;
    if (row.error) throw Error(clean(row.error));
    return row;
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}

function guarded(value, expected) {
  if (!value || !expected) return false;
  return timingSafeEqual(Buffer.from(hash(value)), Buffer.from(expected));
}

export class Databases {
  constructor(engine) {
    this.engine = engine;
    this.db = engine.db;
    this.queues = new Map();
  }
  find(name) {
    if (!nameRule.test(name || "")) throw Error("请指定有效库名");
    const entry = this.db.get("registry", name);
    if (!entry) throw Error("资料库不存在");
    return entry;
  }
  get(sid, name) {
    const item = this.find(name);
    if (item.sid !== sid) throw Error("资料库不存在");
    return item;
  }
  info(item) {
    const { sid, name, owner, admins, bytes, schema, version, updated } = item;
    return { sid, name, owner, admins, bytes, schema, version, updated };
  }
  list(sid) {
    return this.db.list("registry", sid, -1).map((item) => this.info(item));
  }
  create(target, name) {
    if (!nameRule.test(name || "") || !target.speaker)
      throw Error(
        "库名以字母开头，最多 48 位，只能包含字母、数字、下划线和连字符",
      );
    if (this.db.get("registry", name)) throw Error("同名数据库已存在");
    const item = {
      id: uid(),
      name,
      owner: target.speaker,
      sid: target.sid,
      admins: [],
      version: 0,
      bytes: 0,
      schema: [],
      updated: now(),
    };
    this.db.put("registry", name, item);
    this.db.log(target.sid, "database.created", { name, owner: item.owner });
    return this.info(item);
  }
  assertManager(item, user, exclusive = false) {
    if (
      item.owner !== user &&
      !this.engine.admin(user) &&
      (exclusive || !item.admins.includes(user))
    )
      throw Error("管理权限不足");
  }
  change(target, action, name, user) {
    const row = this.get(target.sid, name);
    this.assertManager(row, target.speaker, true);
    if (!user || user === row.owner || !["add", "remove"].includes(action))
      throw Error("请选择其他成员");
    const people = new Set(row.admins);
    if (action === "add") people.add(user);
    else people.delete(user);
    row.admins = [...people];
    this.db.put("registry", name, row);
    this.db.log(row.sid, "database.membership", {
      name,
      action,
      user,
      actor: target.speaker,
    });
    return this.info(row);
  }
  remove(target, name, version) {
    const item = this.get(target.sid, name);
    this.assertManager(item, target.speaker);
    if (item.version !== version) throw Error("请先通过 describe 核对数据版本");
    if (this.queues.has(name)) throw Error("还有执行中的请求");
    this.db.transaction(() => {
      this.db.delete("databaseBytes", item.id);
      this.db.delete("databaseAccess", item.id);
      this.db.delete("registry", name);
      this.db.log(item.sid, "database.removed", {
        name,
        actor: target.speaker,
      });
    });
  }
  rotate(target, name, invalidate = false) {
    const item = this.get(target.sid, name);
    this.assertManager(item, target.speaker);
    const fresh = randomBytes(32).toString("base64url");
    if (invalidate) this.db.delete("databaseAccess", item.id);
    else this.db.put("databaseAccess", item.id, hash(fresh));
    this.db.log(item.sid, "database.token", {
      name,
      actor: target.speaker,
      invalidated: invalidate,
    });
    return invalidate ? null : fresh;
  }
  authorized(name, token) {
    const item = this.db.get("registry", name);
    return !!item && guarded(token, this.db.get("databaseAccess", item.id));
  }
  async exec(sid, name, sql, params, externalToken) {
    const before = now();
    const item = this.get(sid, name);
    if (!this.queues.has(name) && this.queues.size >= 4)
      throw Error("数据库正忙，请稍后重试");
    const prev = this.queues.get(name);
    const job = Promise.resolve(prev)
      .catch(() => {})
      .then(async () => {
        const live = this.get(sid, name);
        if (
          live.id !== item.id ||
          (externalToken && !this.authorized(name, externalToken))
        )
          throw Error("访问已失效");
        const original = this.db.get("databaseBytes", live.id, "");
        const result = await evaluate(
          sql,
          params,
          original,
          8000 - (now() - before),
        );
        const updated = this.get(sid, name);
        if (
          updated.id !== live.id ||
          updated.version !== live.version ||
          (externalToken && !this.authorized(name, externalToken))
        )
          throw Error("数据库身份或版本已变化");
        this.db.transaction(() => {
          if (result.source !== original) {
            updated.schema = result.schema;
            updated.bytes = Buffer.byteLength(result.source, "base64");
            updated.version++;
            updated.updated = now();
            this.db.put("databaseBytes", updated.id, result.source);
            this.db.put("registry", name, updated);
          }
          this.db.log(sid, "database.query", {
            name,
            duration: now() - before,
            version: updated.version,
            count: result.results.length,
          });
        });
        return { name, version: updated.version, results: result.results };
      });
    this.queues.set(name, job);
    try {
      return await job;
    } finally {
      if (this.queues.get(name) === job) this.queues.delete(name);
    }
  }
  async command(target, raw, reply) {
    const [cmd, name, arg, user] = raw.split(/\s+/);
    if (!cmd || cmd === "list")
      return reply(
        this.list(target.sid)
          .map((x) => x.name + " v" + x.version + " · " + x.bytes + " B")
          .join("\n") || "此会话还没有数据库",
      );
    if (cmd === "create") {
      if (!this.engine.admin(target.speaker)) throw Error("请让管理员建库");
      this.create(target, name);
      return reply("已创建 " + name);
    }
    const row = this.get(target.sid, name);
    if (cmd === "describe")
      return reply(JSON.stringify(this.info(row), null, 2));
    if (cmd === "admin") {
      this.change(target, arg, name, target.people?.[0] || user);
      return reply("管理名单已更新");
    }
    if (cmd === "remove") {
      this.remove(target, name, arg == null ? NaN : Number(arg));
      return reply("数据库已删除");
    }
    if (cmd === "exec") {
      this.assertManager(row, target.speaker);
      const sql = raw.replace(/^\S+\s+\S+\s*/, "");
      const data = await this.exec(target.sid, name, sql);
      return reply(
        "```json\n" +
          clip(
            JSON.stringify(data, null, 2).replaceAll("```", "` ` `"),
            12000,
          ) +
          "\n```",
      );
    }
    throw Error("使用 /sql list、create、describe、exec、admin、remove");
  }
}
