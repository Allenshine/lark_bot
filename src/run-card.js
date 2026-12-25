import { executionKey, clean, clip } from "./store.js";

const descriptions = {
  done: "已完成",
  failed: "执行失败",
  stopped: "已中断",
  waiting: "等待确认",
  silent: "已处理",
  running: "执行中",
};
function timestamp(ms) {
  return (
    new Intl.DateTimeFormat("zh-CN", {
      timeZone: "Asia/Shanghai",
      dateStyle: "short",
      timeStyle: "medium",
      hour12: false,
    }).format(ms) + " UTC+8"
  );
}
const visible = (s, n = 160) =>
  clip(clean(s), n)
    .replace(/[<>]/g, (ch) => (ch === "<" ? "‹" : "›"))
    .replace(/[\r\n\t]+/g, " ")
    .trim();

export function duration(ms) {
  if (!Number.isFinite(ms)) return "计时中";
  if (ms >= 60000)
    return (
      Math.floor(ms / 60000) + " 分 " + Math.floor((ms % 60000) / 1000) + " 秒"
    );
  if (ms >= 1000) return (ms / 1000).toFixed(1).replace(/\.0$/, "") + " 秒";
  return Math.max(0, Math.round(ms)) + " 毫秒";
}

export function jobCounts(jobs) {
  let timers = 0,
    monitors = 0,
    paused = 0;
  for (const job of jobs) {
    if (job.paused) paused++;
    else if (["clock", "cron"].includes(job.kind)) timers++;
    else monitors++;
  }
  return [
    timers && "🌙 " + timers + " 个提醒",
    monitors && "👀 " + monitors + " 个监听",
    paused && "已暂停 " + paused,
  ]
    .filter(Boolean)
    .join(" · ");
}

export function publicSteps(db, run) {
  const rows = db.trace({ sid: run.sid, run: run.id, limit: 500 });
  const byCall = new Map();
  for (const item of rows) {
    const { callId, name, caption, child } = item.payload;
    if (!callId) continue;
    if (item.event === "tool.start") {
      byCall.set(callId, {
        start: item.at,
        label: visible(caption || name, 70),
        child,
        status: run.end ? "结果未知" : "执行中",
      });
    } else if (["tool.finish", "tool.error"].includes(item.event)) {
      const rec = byCall.get(callId);
      if (rec) {
        rec.elapsed = item.at - rec.start;
        rec.status = item.event === "tool.finish" ? "完成" : "失败";
      }
    }
  }
  return Array.from(byCall.values());
}
export function stepList(steps) {
  const list = [];
  let used = 0;
  for (const step of steps.slice().reverse()) {
    const line = [
      "🔧 " + (step.child ? "分支 · " : "") + step.label,
      step.status,
      step.elapsed != null && duration(step.elapsed),
    ]
      .filter(Boolean)
      .join(" · ");
    used += Buffer.byteLength(line) + 1;
    if (used > 5200 || list.length >= 24) break;
    list.push(line);
  }
  if (list.length < steps.length)
    list.push(
      "还有 " + (steps.length - list.length) + " 条记录，可在工作台查看",
    );
  return list.join("\n");
}
function bill(db, run) {
  const { n, prompt, result, hit } = db.first(
    "SELECT count(*) n, total(input) prompt, total(output) result, total(cached) hit FROM usage WHERE sid=? AND run=?",
    run.sid,
    run.id,
  );
  return n
    ? [
        "模型调用 " + n + " 次",
        "输入 " + prompt,
        "输出 " + result,
        "命中缓存 " + hit,
      ].join(" · ")
    : "本轮尚无模型用量记录";
}

export function summary(db, run, steps = publicSteps(db, run)) {
  const next = {
    failed: "核对失败原因以及已执行的操作，再决定是否重试。",
    stopped: "本次任务已停止。需要继续时使用恢复按钮。",
    waiting: "请回到会话中的交互卡片完成确认。",
    silent: "本轮没有单独的文字回复。",
    done: "后续可在原会话补充新的要求。",
  };
  const items = [
    "本轮交接 · " + descriptions[run.state],
    "请求　" + visible(run.title, 140),
    "开始　" + timestamp(run.start),
    "执行　" + visible(run.model, 80) + " · " + duration(run.end - run.start),
    steps.length &&
      "工具　" +
        steps.length +
        " 次调用，" +
        steps.filter((x) => x.status === "失败").length +
        " 次失败",
    run.answerIds?.length &&
      run.answer &&
      "答复摘录　" + visible(run.answer, 480),
    run.error && "问题　" + visible(run.error, 180),
    next[run.state],
    "记录编号　" + run.id,
  ];
  return items.filter(Boolean).join("\n");
}
export function details(db, run, steps) {
  const start = timestamp(run.start);
  return [
    "本轮详情 · " + descriptions[run.state],
    "开始时间　" + start,
    run.end && "结束时间　" + timestamp(run.end),
    "会话类型　" + (run.dm ? "私聊" : run.root ? "群话题" : "群主流"),
    "消息输入　" + (run.keys?.length || 1) + " 条",
    bill(db, run),
    steps.length
      ? "工具调用 " +
        steps.length +
        " 次，失败 " +
        steps.filter((x) => x.status === "失败").length +
        " 次"
      : "本轮尚无工具调用",
    "记录编号　" + run.id,
  ]
    .filter(Boolean)
    .join("\n");
}

export function publicView(db, run) {
  const steps = publicSteps(db, run);
  const { view = "default", page } = db.get("runView", run.id, {});
  const saved = page && db.get("page", page)?.sid === run.sid ? page : null;
  if (view === "details") return { view, steps, text: details(db, run, steps) };
  if (view === "handover" && run.end)
    return { view, steps, text: summary(db, run, steps), saved };
  return { view: "default", steps };
}

// Only already displayed information is available to the shared card.
// In particular keep raw tool arguments, local paths and quoted materials out.
export async function changeView(engine, expected, who, key) {
  const { delivery, db } = engine;
  const allowed = ["details", "handover", "close-view", "save-handover"];
  if (!allowed.includes(key)) return false;
  return delivery.serialize(expected.sid, async () => {
    const run = db.get("run", expected.id);
    if (
      !run ||
      !run.mid ||
      run.mid !== expected.mid ||
      run.chat !== expected.chat ||
      run.sid !== expected.sid ||
      db.get("lastRun", executionKey(run)) !== run.id ||
      db.get("lastCard", executionKey(run)) !== run.mid ||
      db.get("removed", run.chat) ||
      !engine.allowed(who, run.chat) ||
      (run.speaker !== who && !engine.admin(who))
    )
      return false;
    if (key.includes("handover") && !run.end) return false;
    const current = db.get("runView", run.id, { sid: run.sid });
    if (key === "save-handover" && current.view !== "handover") return false;
    db.transaction(() => {
      if (key === "save-handover") {
        if (!current.page || !db.get("page", current.page)) {
          const page = engine.library.save(
            run.sid,
            who,
            "本轮交接 " + run.id,
            summary(db, run),
            "handover",
          );
          current.page = page.key;
        }
      } else current.view = key === "close-view" ? "default" : key;
      db.put("runView", run.id, current);
      db.log(run.sid, "card.run", { key, who }, run.id);
    });
    engine.checks.mark("click");
    await delivery.port.patch(run.mid, delivery.renderProgress(run));
    engine.checks.mark("refresh");
    return true;
  });
}
