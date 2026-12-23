import { feedbackTotals, choices } from "./feedback.js";
import { now, clip } from "./store.js";
import { card } from "./cards.js";
import { z } from "zod";

const cost = z.number().nonnegative().finite();
const pricing = z.record(
  z.string(),
  z.object({ input: cost, output: cost, cached: cost.optional() }),
);
export function prices(raw = "{}") {
  try {
    return pricing.parse(JSON.parse(raw));
  } catch {
    throw Error(
      "MODEL_PRICES 请为每个模型指定每百万输入、输出和缓存 tokens 的单价",
    );
  }
}
export function charge(prices, usage) {
  const rule = Object.hasOwn(prices, usage.model) ? prices[usage.model] : null;
  if (!rule) return null;
  const cached = Math.min(usage.input, usage.cached || 0);
  return (
    ((usage.input - cached) * rule.input +
      cached * (rule.cached ?? rule.input) +
      usage.output * rule.output) /
    1e6
  );
}
function percentile(sorted, p) {
  return sorted.length
    ? sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]
    : null;
}
function addTo(map, key, create) {
  if (!map.has(key)) map.set(key, create());
  return map.get(key);
}
function groups(list, prop) {
  const result = new Map();
  for (const item of list)
    result.set(item[prop], (result.get(item[prop]) || 0) + 1);
  return [...result]
    .map(([name, total]) => ({ name, total }))
    .sort((a, b) => b.total - a.total);
}

function workloads(db, sid, since) {
  const rows = db.rows(
    "SELECT event,run,at,payload FROM journal WHERE at>=? AND (? IS NULL OR sid=?) AND event IN ('tool.start','tool.finish','tool.error','job.triggered','job.error','delivery.warning','inbound.error','source.failed') ORDER BY seq",
    since,
    sid,
    sid,
  );
  const tools = new Map(),
    opened = new Map(),
    warnings = [];
  let fired = 0;
  for (const { event, run, at, payload } of rows) {
    if (event === "job.triggered") {
      fired++;
      continue;
    }
    const detail = JSON.parse(payload);
    if (!event.startsWith("tool.")) {
      warnings.push({
        at,
        event,
        reason: clip(detail.error || detail.reason || detail.message, 160),
      });
      continue;
    }
    const key = run + "/" + detail.callId;
    const row = addTo(tools, detail.name, () => ({
      name: detail.name,
      total: 0,
      failed: 0,
      finished: 0,
      ms: 0,
      child: 0,
    }));
    if (event === "tool.start") {
      row.total++;
      if (detail.child) row.child++;
      opened.set(key, at);
    } else {
      if (event === "tool.error") row.failed++;
      else row.finished++;
      if (opened.has(key)) {
        row.ms += Math.max(0, at - opened.get(key));
        opened.delete(key);
      }
    }
  }
  return {
    tools: [...tools.values()].sort((a, b) => b.total - a.total),
    warnings: warnings.slice(-15).reverse(),
    warningCount: warnings.length,
    fired,
  };
}
function ledger(db, config, sid, since) {
  const entries = db.totals({ sid, from: since });
  const models = new Map(),
    payers = new Map();
  let priced = 0,
    unpriced = 0,
    estimate = 0,
    input = 0,
    output = 0,
    cached = 0;
  const table = prices(config.MODEL_PRICES);
  for (const line of entries) {
    const amount = charge(table, line);
    input += line.input;
    output += line.output;
    cached += line.cached;
    if (amount === null) unpriced += line.input + line.output;
    else {
      priced += line.input + line.output;
      estimate += amount;
    }
    for (const [map, name] of [
      [models, line.model],
      [payers, line.payer],
    ]) {
      const row = addTo(map, name, () => ({
        name,
        input: 0,
        output: 0,
        cached: 0,
        cost: 0,
        unpriced: 0,
      }));
      for (const f of ["input", "output", "cached"]) row[f] += line[f];
      if (amount === null) row.unpriced += line.input + line.output;
      else row.cost += amount;
    }
  }
  return {
    priced,
    unpriced,
    estimate,
    input,
    output,
    cached,
    models: [...models.values()],
    payers: [...payers.values()],
  };
}

export function rollup(engine, sid = null, days = 7, until = now()) {
  const { db, config } = engine;
  if (!Number.isInteger(days) || days < 1 || days > 90)
    throw Error("请指定 1 至 90 天的统计窗口");
  const since = until - days * 86400000;
  const day = new Intl.DateTimeFormat("sv-SE", {
    timeZone: config.TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const rounds = db
    .rows(
      "SELECT body FROM objects WHERE category='run' AND updated>=? AND (? IS NULL OR scope=?) ORDER BY updated",
      since,
      sid,
      sid,
    )
    .map(({ body }) => JSON.parse(body))
    .filter((r) => r.start >= since && r.start <= until);
  const activity = new Map();
  const users = new Set();
  const spans = [];
  let finished = 0,
    failed = 0,
    waiting = 0;
  for (const r of rounds) {
    users.add(r.speaker);
    const key = day.format(r.start);
    const row = addTo(activity, key, () => ({
      day: key,
      total: 0,
      tokens: 0,
      failed: 0,
    }));
    row.total++;
    row.tokens += r.tokens || 0;
    if (r.end) spans.push(r.end - r.start);
    if (["done", "silent"].includes(r.state)) finished++;
    if (r.state === "failed") {
      row.failed++;
      failed++;
    }
    if (r.state === "waiting") waiting++;
  }
  spans.sort((a, b) => a - b);
  const survey = db
    .list("panel", sid, -1)
    .filter((p) => p.kind === "rating" && p.created >= since);
  const votes = survey.flatMap((p) => Object.values(p.votes));
  const stories = db.list("story", sid, -1).filter((s) => s.updated >= since);
  const questions = stories.flatMap((s) => s.questions);
  const active = engine.jobs.active(sid || undefined);
  return {
    days,
    total: rounds.length,
    users: users.size,
    finished,
    failed,
    waiting,
    median: percentile(spans, 0.5),
    p95: percentile(spans, 0.95),
    daysActive: [...activity.values()].sort((a, b) =>
      a.day.localeCompare(b.day),
    ),
    sources: groups(rounds, "source"),
    states: groups(rounds, "state"),
    tasks: groups(active, "kind"),
    active: active.length,
    surveys: survey.length,
    votes: votes.length,
    ratings: feedbackTotals(survey).totals,
    legacy: feedbackTotals(survey).legacy,
    ratingNames: choices,
    clarity: {
      count: stories.length,
      merged: stories.filter((s) => s.state === "applied").length,
      questions: questions.length,
      answered: questions.filter((q) => q.choice != null).length,
    },
    ...workloads(db, sid, since),
    ledger: ledger(db, config, sid, since),
  };
}

export function statsText(s) {
  const latency = (ms) =>
    ms == null ? "暂无数据" : (ms / 1000).toFixed(1) + " 秒";
  const usage = s.ledger;
  const lines = [
    "处理 " +
      s.total +
      " 轮　完成 " +
      s.finished +
      "　等待确认 " +
      s.waiting +
      "　失败 " +
      s.failed,
    "中位用时 " + latency(s.median) + "　P95 " + latency(s.p95),
    "输入 " + usage.input + "　输出 " + usage.output + "　缓存 " + usage.cached,
    "活动任务 " +
      s.active +
      "　已触发 " +
      s.fired +
      "　异常记录 " +
      s.warningCount,
    choices.join(" / ") + "　" + s.ratings.join(" / "),
    "需求 " +
      s.clarity.count +
      " 个　已回答 " +
      s.clarity.answered +
      " / " +
      s.clarity.questions +
      "　已合并 " +
      s.clarity.merged,
  ];
  if (usage.priced)
    lines.push("已定价用量的估算费用 " + usage.estimate.toFixed(4));
  if (usage.unpriced) lines.push("未定价 " + usage.unpriced + " tokens");
  if (s.tools.length)
    lines.push(
      "常用工具　" +
        s.tools
          .slice(0, 4)
          .map((t) => t.name + " × " + t.total)
          .join("　"),
    );
  return lines.join("\n\n");
}
export function chart(title, rows, type = "bar") {
  if (
    !title ||
    title.length > 60 ||
    !["bar", "line", "pie"].includes(type) ||
    !rows.length ||
    rows.length > 40
  )
    throw Error("请选择 1 至 40 个数据点与 bar、line 或 pie 图表");
  if (
    rows.some(
      (x) =>
        !x.label ||
        x.label.length > 60 ||
        !Number.isFinite(x.value) ||
        (type === "pie" && x.value < 0),
    )
  )
    throw Error("请检查分类与数值");
  const spec = {
    type,
    data: [{ id: "values", values: rows }],
    legends: { visible: type === "pie" },
  };
  if (type === "pie")
    Object.assign(spec, { categoryField: "label", valueField: "value" });
  else Object.assign(spec, { xField: "label", yField: "value" });
  return card(title, "blue", [
    { tag: "chart", chart_spec: spec, aspect_ratio: "16:9" },
  ]);
}
