import { deliverMatch } from "./subscriptions.js";
import { advance } from "./routines.js";
import { compile, passes } from "./filters.js";
import { Cron } from "croner";
import { id, now, hash, clean, clip, uid } from "./store.js";

export function interval(raw) {
  const m = /^(\d+)(s|m|h|d|秒|分钟|小时|天)$/.exec(raw);
  if (!m) throw Error("使用 10s、5m、1h 或 1d 指定时间");
  const duration =
    Number(m[1]) *
    { s: 1, 秒: 1, m: 60, 分钟: 60, h: 3600, 小时: 3600, d: 86400, 天: 86400 }[
      m[2]
    ] *
    1000;
  if (duration < 1000 || duration > 366 * 86400000) throw Error("时间超出限制");
  return duration;
}
export function next(expression, zone, t = now()) {
  const cron = new Cron(expression, { timezone: zone, paused: true });
  const date = cron.nextRun(new Date(t));
  cron.stop();
  if (!date) throw Error("没有下一次执行时间");
  return +date;
}
export function wake(target, source, text, key = uid(), extra = {}) {
  const { sid, chat, root, speaker, dm } = target;
  const prior = source === "callback" ? target.continuation : null;
  const sameOwner = prior && prior.owner === speaker;
  return {
    sid,
    chat,
    root,
    speaker,
    dm,
    source,
    text,
    key: "wake:" + key,
    time: now(),
    task: target.task,
    ...(prior
      ? {
          fresh: true,
          job: prior.job,
          ...(sameOwner
            ? { task: prior.task, quota: prior.quota, goal: prior.goal }
            : {}),
        }
      : {}),
    ...extra,
  };
}
export function formatTime(date, zone) {
  return new Intl.DateTimeFormat("zh-CN", {
    hour12: false,
    dateStyle: "short",
    timeStyle: "medium",
    timeZone: zone,
  }).format(date);
}
export class Jobs {
  busy = new Set();
  constructor(config, db, port, tools) {
    this.config = config;
    this.db = db;
    this.port = port;
    this.tools = tools;
  }
  active(sid) {
    return this.db.list("job", sid, -1).filter((j) => j.active);
  }
  create(target, kind, prompt, params = {}) {
    if (!prompt?.trim()) throw Error("请写明触发后要处理的内容");
    if (this.active(target.sid).length >= 50)
      throw Error("每个会话最多 50 个后台任务");
    const { chat, root, sid, speaker, dm } = target;
    const job = {
      id: params.id || id(),
      task: target.task,
      direct: params.direct === true,
      chat,
      root,
      sid,
      speaker,
      dm,
      kind,
      prompt: clip(prompt, 4000),
      created: now(),
      active: true,
      errors: 0,
      seq: 0,
      fresh: !!params.fresh || !!target.fresh,
      ...(target.fresh && target.quota ? { quota: target.quota } : {}),
    };
    if (kind === "clock") {
      if ((target.depth || 0) >= 5)
        throw Error("已连续自动唤醒 5 次，请等待人工确认");
      job.depth = (target.depth || 0) + 1;
      job.due = params.at
        ? Date.parse(params.at)
        : now() + interval(params.delay);
      if (!Number.isFinite(job.due) || job.due <= now())
        throw Error("提醒时间必须在未来");
    } else if (kind === "cron") {
      job.cron = params.cron;
      if (job.cron.trim().split(/\s+/).length !== 5)
        throw Error("按分钟设置五段 cron");
      job.due = next(job.cron, this.config.TIME_ZONE);
    } else if (["doc", "watch", "review"].includes(kind)) {
      job.every = Math.max(5000, interval(params.every || "5m"));
      job.check = params.check;
      if (!job.check) throw Error("缺少监控对象");
      if (params.idle) {
        job.idle = interval(params.idle);
        if (job.idle > 86400000) throw Error("停改等待时间不得超过一天");
        job.every = Math.min(
          job.every,
          Math.max(5000, Math.floor(job.idle / 3)),
        );
      }
      job.last = params.last;
      job.due = now() + job.every;
      job.until =
        now() + Math.min(interval(params.timeout || "7d"), 7 * 86400000);
    } else if (["feed", "event", "hook", "onboard"].includes(kind)) {
      job.match = params.match || "";
      if (kind === "feed")
        Object.assign(job, {
          local: params.local,
          topic: params.topic,
          app: params.app,
          pattern: params.pattern,
        });
      if (kind === "event") job.event = params.event || "message";
      job.filter = compile(kind === "hook" ? params.filter : job.match);
      job.source = params.source || chat;
      if (kind === "hook" && !/^[\w-]{1,64}$/.test(job.match))
        throw Error("事件通道名称不合法");
    } else throw Error("不支持的触发方式");
    this.db.log(sid, "job.created", { id: job.id, kind });
    return this.db.put("job", job.id, job);
  }
  cancel(sid, key, speaker, admin) {
    const j = this.db.get("job", key);
    if (!j || j.sid !== sid || !j.active) throw Error("未找到活动任务");
    if (!admin && j.speaker !== speaker)
      throw Error("只有创建者或管理员能取消任务");
    j.active = false;
    j.finished = now();
    this.db.put("job", key, j);
    this.db.log(sid, "job.cancelled", { id: key });
    return j;
  }
  schedule(target, id, action, details, admin) {
    const item = this.db.get("job", id || "");
    if (
      !item ||
      !item.active ||
      item.sid !== target.sid ||
      (item.speaker !== target.speaker && !admin)
    )
      throw Error("只能管理当前会话中授权的活动任务");
    if (this.busy.has(item.id)) throw Error("正在执行检查，请稍后再试");
    if (item.items && ["edit", "time"].includes(action))
      throw Error("请用 /routine set-item 修改多时段计划");
    if (action === "pause") item.paused = true;
    else if (action === "resume") {
      item.paused = false;
      if (item.kind === "cron")
        if (item.items) advance(item, this.config.TIME_ZONE);
        else item.due = next(item.cron, this.config.TIME_ZONE);
    } else if (action === "edit") {
      if (!details?.trim()) throw Error("请输入新任务内容");
      item.prompt = clip(details, 4000);
    } else if (action === "time") {
      if (item.kind === "clock") item.due = now() + interval(details);
      else if (item.kind === "cron") {
        if (details.split(/\s+/).length !== 5) throw Error("请使用五段 cron");
        item.due = next(details, this.config.TIME_ZONE);
        item.cron = details;
      } else throw Error("只能修改周期计划和一次性提醒的时间");
    } else throw Error("支持 pause、resume、time、edit");
    this.db.log(item.sid, "job." + action, { id, actor: target.speaker });
    return this.db.put("job", id, item);
  }
  trigger(j, details = "", end = false, override = {}) {
    const key = j.id + ":" + ++j.seq;
    const item = wake(
      j,
      ["doc", "review"].includes(j.kind) ? "watch" : j.kind,
      j.prompt + (details ? "\n" + clip(details, 6000) : ""),
      key,
      {
        fresh: j.fresh || j.quota === "personal",
        quota: j.quota,
        ...override,
        job: j.id,
        depth: j.depth || 0,
        directReminder: j.direct,
      },
    );
    if (!["clock", "watch", "review", "doc"].includes(j.kind)) delete item.task;
    const state = this.db.get("watchState", j.id);
    if (state) item.material = { ...item.material, state };
    this.db.enqueue(item);
    j.lastRun = now();
    if (end) j.active = false;
    this.db.log(j.sid, "job.triggered", { id: j.id, seq: j.seq });
    this.db.put("job", j.id, j);
  }
  observe(input) {
    for (const j of this.active()) {
      if (j.kind !== "event" && j.kind !== "feed") continue;
      deliverMatch(this, j, { event: "message", ...input });
    }
  }
  webhook(slug, payload, externalId = uid()) {
    const key = hash(slug + ":" + externalId);
    if (this.db.get("hook", key)) return { duplicate: true };
    let count = 0;
    this.db.transaction(() => {
      this.db.put("hook", key, { key, slug, at: now(), payload });
      for (const j of this.active()) {
        if (
          j.kind !== "hook" ||
          j.match !== slug ||
          j.paused ||
          !passes(j.filter, payload)
        )
          continue;
        this.trigger(j, "事件 " + key + "\n" + JSON.stringify(payload));
        count++;
      }
    });
    return { key, count };
  }
  async sample(kind, check, sid) {
    if (kind === "doc") return hash(await this.port.document(check));
    if (kind === "review")
      return JSON.stringify(await this.tools.review(check, false));
    return this.tools.execute(sid, check, AbortSignal.timeout(15000));
  }
  async poll(job) {
    if (this.busy.has(job.id) || job.paused || !job.active) return;
    this.busy.add(job.id);
    try {
      if (job.kind === "clock")
        return this.db.transaction(() => this.trigger(job, "", true));
      if (job.kind === "cron") {
        const current = this.db.get("job", job.id);
        if (
          !current?.active ||
          current.paused ||
          current.due !== job.due ||
          current.seq !== job.seq
        )
          return;
        const text = job.prompt;
        if (job.items) advance(job, this.config.TIME_ZONE);
        else job.due = next(job.cron, this.config.TIME_ZONE);
        return this.db.transaction(() =>
          this.trigger(job, "", false, { text }),
        );
      }
      if (job.until <= now())
        return this.db.transaction(() => this.trigger(job, "监控已到期", true));
      const result = await this.sample(job.kind, job.check, job.sid);
      if (!this.db.get("job", job.id)?.active) return;
      this.db.transaction(() => {
        job.due = now() + job.every;
        job.errors = 0;
        if (job.idle) {
          if (job.last !== undefined && result !== job.last) {
            job.changedAt = now();
          } else if (job.changedAt && now() - job.changedAt >= job.idle) {
            this.trigger(job, "资料已停止变动，最新版本 " + clip(result, 400));
            delete job.changedAt;
          }
        } else if (job.last !== undefined && result !== job.last) {
          if (!job.latched)
            this.trigger(job, "检测到变化\n" + clip(result, 1500));
          job.latched = true;
        } else job.latched = false;
        job.last = result;
        this.db.put("job", job.id, job);
      });
    } catch (e) {
      if (!this.db.get("job", job.id)?.active) return;
      job.errors++;
      job.due = now() + (job.every || 60000);
      this.db.log(job.sid, "job.error", {
        id: job.id,
        reason: clean(e.message),
      });
      if (job.errors >= 3)
        this.db.transaction(() =>
          this.trigger(job, "连续 3 次检查失败，请检查权限和配置", true),
        );
      else this.db.put("job", job.id, job);
    } finally {
      this.busy.delete(job.id);
    }
  }
  async tick() {
    const list = this.active()
      .filter((j) => !j.paused && j.due && j.due <= now())
      .slice(0, 16);
    await Promise.all(list.map((j) => this.poll(j)));
  }
}
