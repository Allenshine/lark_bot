import { z } from "zod";
import { next, formatTime } from "./jobs.js";
import { preference } from "./plans.js";
import { now, clean } from "./store.js";

const fields = {
  time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
  prompt: z.string().trim().min(1).max(4000),
};
const slot = z.discriminatedUnion("type", [
  z.strictObject({ ...fields, type: z.literal("daily") }),
  z.strictObject({
    ...fields,
    type: z.literal("weekly"),
    day: z.enum(["sun", "mon", "tue", "wed", "thu", "fri", "sat"]),
  }),
  z.strictObject({
    ...fields,
    type: z.literal("monthly"),
    day: z.number().int().min(1).max(31),
  }),
]);
function parse(text) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw Error("计划项需要 JSON 格式");
  }
  const valid = z
    .array(slot)
    .min(1)
    .max(32)
    .safeParse(Array.isArray(raw) ? raw : [raw]);
  if (!valid.success || clean(text, 50000) !== text)
    throw Error("请检查计划项的类型、日期、时间和提示词");
  return valid.data;
}
function expression(entry) {
  const [h, m] = entry.time.split(":").map(Number);
  return [
    m,
    h,
    entry.type === "monthly" ? entry.day : "*",
    "*",
    entry.type === "weekly" ? entry.day : "*",
  ].join(" ");
}
function validate(entries) {
  if (entries.length > 32) throw Error("每个计划最多 32 项");
  for (const [i, x] of entries.entries()) {
    for (const y of entries.slice(0, i)) {
      if (x.time === y.time && (x.type !== y.type || x.day === y.day))
        throw Error("计划中存在可能同时执行的时间项");
    }
  }
}
export function advance(item, zone, after = now()) {
  const choices = item.items.map((entry, index) => {
    const cron = expression(entry);
    return { index, cron, prompt: entry.prompt, due: next(cron, zone, after) };
  });
  Object.assign(item, choices.sort((a, b) => a.due - b.due)[0]);
  return item;
}

function details(item, zone) {
  return [
    item.id +
      " · " +
      item.sid +
      " · " +
      (item.paused ? "暂停" : "启用") +
      " · " +
      (item.quota || "auto"),
    ...(item.items
      ? item.items.map((x, i) =>
          [i + 1, x.type, x.day, x.time, x.prompt].filter(Boolean).join(" "),
        )
      : [item.cron + " " + item.prompt]),
    "下一计划时间 " + formatTime(item.due, zone),
  ].join("\n");
}
export function manageRoutine(e, m, arg) {
  const { jobs, config, db } = e;
  const admin = e.admin(m.speaker);
  const zone = config.TIME_ZONE;
  const [action, key, param] = arg.split(/\s+/);
  const payload = arg.slice(arg.indexOf("|") + 1).trim();
  const global = admin && m.dm;
  if (action === "set") {
    const entries = parse(payload);
    validate(entries);
    const spec = advance({ items: entries }, zone);
    const job = jobs.create(m, "cron", spec.prompt, {
      cron: spec.cron,
      fresh: key === "fresh",
    });
    return details(db.put("job", job.id, { ...job, ...spec }), zone);
  }
  if (action === "list" || (action === "get" && !key)) {
    return (
      jobs
        .active(action === "list" && global ? undefined : m.sid)
        .filter((j) => j.kind === "cron" && e.allowed(m.speaker, j.chat))
        .map((j) => details(j, zone))
        .join("\n\n") || "没有周期计划"
    );
  }
  const job = db.get("job", key || "");
  if (
    !job?.active ||
    job.kind !== "cron" ||
    (!global && job.sid !== m.sid) ||
    !e.allowed(m.speaker, job.chat)
  )
    throw Error("未找到可访问的计划");
  if (action === "get") return details(job, zone);
  if (!admin && job.speaker !== m.speaker)
    throw Error("仅创建者或管理员能调整计划");
  if (action === "remove") {
    jobs.cancel(job.sid, job.id, m.speaker, admin);
    return "已取消 " + job.id;
  }
  if (action === "set-item") {
    const [entry, ...more] = parse(payload);
    if (!job.items || more.length) throw Error("请为多时段计划提供一个时间项");
    const index = job.items.findIndex(
      (x) => expression(x) === expression(entry),
    );
    if (index === -1) job.items.push(entry);
    else job.items[index] = entry;
    validate(job.items);
    advance(job, zone);
  } else if (action === "run") {
    const selected = param ? job.items?.[Number(param) - 1] : job;
    if (!selected) throw Error("计划项编号无效");
    db.transaction(() =>
      jobs.trigger(job, "", false, { text: selected.prompt }),
    );
    e.pump();
    return "已单独执行 " + job.id + "，下次时间不变";
  } else if (action === "quota") {
    if (
      !["personal", "team", "auto"].includes(param) ||
      (param === "team" && !admin)
    )
      throw Error("请指定可用额度，只有管理员能选择公共额度");
    if (param === "personal" && !preference(e, job.speaker).linked)
      throw Error("创建者需要先绑定个人额度");
    job.quota = param;
  } else if (action === "set-group") {
    const target = db.get("session", param || "");
    if (
      !admin ||
      !target ||
      target.dm ||
      job.dm ||
      (!global && target.chat !== m.chat) ||
      db.get("removed", target.chat) ||
      !e.allowed(job.speaker, target.chat) ||
      !e.allowed(m.speaker, target.chat)
    )
      throw Error("请在管理员私聊中指定已接入的群或话题");
    if (job.sid !== target.sid && jobs.active(target.sid).length >= 50)
      throw Error("目标会话的任务已满");
    Object.assign(job, {
      chat: target.chat,
      sid: target.sid,
      root: target.root,
    });
  } else throw Error("不支持的计划操作");
  db.put("job", job.id, job);
  db.log(job.sid, "routine." + action, { id: job.id, by: m.speaker });
  return details(job, zone);
}
