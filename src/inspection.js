import { now, clean, clip } from "./store.js";
import { charge, prices } from "./insights.js";

const topics = {
  messages: ["input", "reply", "sent", "start"],
  tools: [
    "tool.start",
    "tool.error",
    "tool.finish",
    "command",
    "branch.step",
    "branch.end",
  ],
  jobs: [
    "job.created",
    "job.triggered",
    "job.error",
    "job.cancelled",
    "job.pause",
    "job.resume",
    "job.edit",
    "job.time",
    "batch.created",
    "batch.finished",
    "batch.cancel",
  ],
  warnings: [
    "job.error",
    "tool.error",
    "inbound.error",
    "runtime.error",
    "delivery.warning",
    "source.failed",
    "checkpoint.uncertain",
    "monitor.delay",
  ],
};
function positive(raw, fallback) {
  if (raw == null || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) throw Error("请输入有效的序号或时间");
  return n;
}
function include(sql, params, field, value) {
  if (value) {
    sql.push(field + "=?");
    params.push(value);
  }
}

function headline(row) {
  const data = row.payload;
  const detail =
    data.title ||
    data.reason ||
    data.message ||
    data.error ||
    data.text ||
    data.name ||
    data.kind ||
    data.state ||
    data.action ||
    data.type;
  return clean(detail || row.event);
}
export function events(db, query = {}) {
  const { sid, run, topic, q, kind } = query;
  const where = ["seq<?", "at>=?", "at<=?"];
  const args = [
    positive(query.before, Number.MAX_SAFE_INTEGER),
    positive(query.from, 0),
    positive(query.to, Number.MAX_SAFE_INTEGER),
  ];
  const limit = Math.max(1, Math.min(100, positive(query.size, 40)));
  include(where, args, "sid", sid);
  include(where, args, "run", run);
  include(where, args, "event", kind);
  if (q?.trim()) {
    if (q.length > 240) throw Error("搜索内容超过 240 字符");
    where.push(
      "(instr(lower(payload),lower(?))>0 OR instr(lower(event),lower(?))>0 OR instr(lower(run),lower(?))>0)",
    );
    args.push(q.trim(), q.trim(), q.trim());
  }
  if (topic) {
    if (!Object.hasOwn(topics, topic)) throw Error("未知记录类型");
    const names = topics[topic];
    where.push(
      "(event IN (" +
        names.map(() => "?").join(",") +
        ")" +
        (topic === "warnings"
          ? " OR (event='finish' AND json_extract(payload,'$.state')='failed')"
          : "") +
        ")",
    );
    args.push(...names);
  }
  const rows = db.rows(
    "SELECT seq,at,sid,run,event,payload FROM journal WHERE " +
      where.join(" AND ") +
      " ORDER BY seq DESC LIMIT ?",
    ...args,
    limit + 1,
  );
  const hasNext = rows.length > limit;
  const items = rows.slice(0, limit).map((item) => {
    const payload = JSON.parse(item.payload);
    return {
      ...item,
      payload:
        JSON.stringify(payload).length > 18000
          ? { excerpt: clip(JSON.stringify(payload), 18000), truncated: true }
          : payload,
      summary: headline({ ...item, payload }),
    };
  });
  return { items, cursor: hasNext ? items.at(-1).seq : null };
}
export function runDetails(engine, sid, key) {
  const { db } = engine;
  const row = db.get("run", key || "") || db.get("branch", key || "");
  if (!sid || !row || row.sid !== sid) throw Error("当前会话中没有这次执行");
  const rates = prices(engine.config.MODEL_PRICES);
  const calls = db
    .rows(
      "SELECT at,input,output,cached,model FROM usage WHERE sid=? AND run=? ORDER BY seq",
      sid,
      key,
    )
    .map((item) => ({ ...item, cost: charge(rates, item) }));
  const stream = db.trace({ sid, run: key, limit: 500 });
  const steps = [],
    open = new Map();
  for (const part of stream) {
    const payload = part.payload;
    if (part.event === "tool.start") {
      const op = {
        id: payload.callId,
        name: payload.name,
        start: part.at,
        status: "running",
      };
      open.set(op.id, op);
      steps.push(op);
    } else if (part.event === "tool.finish" || part.event === "tool.error") {
      const op = open.get(payload.callId);
      if (!op) continue;
      op.status = part.event === "tool.finish" ? "done" : "failed";
      op.elapsed = part.at - op.start;
      op.error = payload.reason;
      open.delete(op.id);
    }
  }
  if (row.end) for (const op of open.values()) op.status = "unknown";
  return {
    id: row.id,
    sid: row.sid,
    from: row.source,
    start: row.start,
    end: row.end,
    title: row.title,
    model: row.model,
    status: row.state,
    error: row.error,
    task: row.task,
    inputs: stream
      .filter((x) => x.event === "input")
      .map((x) => ({
        text: x.payload.text,
        at: x.at,
        extra: !!x.payload.steer,
      })),
    calls,
    steps,
    answer: row.answer,
    related: db.rows(
      "SELECT key,json_extract(body,'$.state') state,category FROM objects WHERE scope=? AND category IN ('branch','run') AND key<>? AND json_extract(body,'$.task')=? ORDER BY updated LIMIT 40",
      sid,
      key,
      row.task || "",
    ),
    events: stream.map((x) => ({
      at: x.at,
      seq: x.seq,
      summary: headline(x),
      kind: x.event,
    })),
  };
}
export function healthReport(engine) {
  const { db } = engine;
  const workers = engine.config.WORKERS;
  const start = now();
  const { pending, oldest, active, failed } = db.first(`SELECT
 count(*) filter(where state='pending') pending,
 min(due) filter(where state='pending') oldest,
 count(*) filter(where state='active') active,
 count(*) filter(where state='failed') failed FROM queue`);
  const diagnostics = engine.checks.snapshot();
  const delays = engine.jobs
    .active()
    .filter((j) => !j.paused && j.due && j.due < start - 60000);
  const running = [...engine.runtime.running.values()].map(({ run }) => ({
    id: run.id,
    sid: run.sid,
    start: run.start,
    status: run.status,
    elapsed: start - run.start,
  }));
  const issues = [];
  if (!engine.config.demo && diagnostics.connection !== "connected")
    issues.push("飞书长连接当前未就绪");
  if (oldest && start - oldest > 60000) issues.push("有消息已等待超过 1 分钟");
  if (delays.length)
    issues.push(delays.length + " 个定时任务已延迟超过 1 分钟");
  const dead = db.first(
    "SELECT count(*) n FROM objects WHERE category='dead'",
  ).n;
  if (dead) issues.push("有 " + dead + " 个入站事件需要处理");
  if (running.some((x) => x.elapsed > 180000))
    issues.push("存在运行超过 3 分钟的对话");
  return {
    ...diagnostics,
    workers,
    active,
    dead,
    failed,
    pending,
    waitingSince: oldest,
    running,
    issues,
    branches: engine.work.active.size,
    nodes: engine.models
      .status()
      .map((x) => ({ name: x.name, busy: x.busy, models: x.models })),
    disk:
      db.first("PRAGMA page_count").page_count *
      db.first("PRAGMA page_size").page_size,
    totals: db.rows(
      "SELECT category,count(*) n FROM objects WHERE category IN ('session','page','panel','run','job','proposal','story','batch') GROUP BY category",
    ),
  };
}
