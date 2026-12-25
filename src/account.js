import { now } from "./store.js";
import {
  sponsorOf,
  cutoff,
  preference,
  setPreference,
  selection,
} from "./plans.js";
import { prices, charge } from "./insights.js";

const periods = { today: "今天", "7d": "近七天", period: "本月", all: "全部" };
function total(rows) {
  return rows.reduce(
    (a, r) => {
      a.input += r.input;
      a.output += r.output;
      a.cached += r.cached;
      a.total += r.input + r.output;
      return a;
    },
    { input: 0, output: 0, cached: 0, total: 0 },
  );
}
function byModel(lines, config) {
  const models = new Map(),
    rates = prices(config.MODEL_PRICES);
  for (const item of lines) {
    const row = models.get(item.model) || {
      model: item.model,
      tokens: 0,
      price: 0,
    };
    row.tokens += item.input + item.output;
    const cost = charge(rates, item);
    row.price = cost == null ? null : row.price + cost;
    models.set(item.model, row);
  }
  return [...models.values()].sort((a, b) => b.tokens - a.tokens).slice(0, 10);
}
function display(engine, session, who, range, full) {
  const plan = preference(engine, who),
    selected = selection(engine, session, who);
  const summary = {
    model: selected.model,
    effort: selected.effort,
    source:
      selected.payer === "team"
        ? "团队额度"
        : selected.payer === who
          ? "本人额度"
          : "会话赞助",
    connected: plan.linked,
    personal: plan.enabled,
    enforced: !!engine.db.get("enforce", "all"),
    inherited: !session.sponsor && !!sponsorOf(engine, session),
    sponsored: session.sponsor === who,
    canSponsor: !session.dm && !session.sponsor && plan.linked && !!plan.model,
  };
  if (!full) return summary;
  const { db, config } = engine;
  const from = cutoff(range, now(), config.TIME_ZONE);
  const sent = db.totals({ speaker: who, from });
  const paid = db.totals({ payer: who, from });
  const month = cutoff("period", now(), config.TIME_ZONE);
  const monthUsage = config.MONTHLY_LIMIT
    ? total(db.totals({ payer: who, from: month })).total
    : 0;
  return {
    ...summary,
    range,
    period: periods[range],
    usage: total(sent),
    paid: total(paid).total,
    sponsoredTokens: total(paid.filter((x) => x.speaker !== who)).total,
    models: byModel(sent, config),
    limit: config.MONTHLY_LIMIT,
    monthUsage,
  };
}
export async function account(engine, m, kind, range = "period") {
  const data = display(
    engine,
    engine.session(m),
    m.speaker,
    range,
    kind === "usage",
  );
  return engine.ask(m, { kind, account: data, revision: 0 });
}
export function updateAccount(engine, p, who, key) {
  if (p.speaker !== who || !key.startsWith("account:")) return false;
  const [, version, action, ...extra] = key.split(":");
  if (extra.length || version !== String(p.revision)) return false;
  const session = engine.db.get("session", p.sid);
  if (!session || !engine.allowed(who, session.chat)) return false;
  const profile = preference(engine, who);
  const billing = profile.linked && profile.models.length;
  let range = p.account.range || "period";
  let confirm = false;
  if (p.kind === "usage") {
    if (!Object.hasOwn(periods, action) && action !== "reload") return false;
    if (action !== "reload") range = action;
  } else if (action === "personal") {
    if (!billing || profile.enabled) return false;
    setPreference(engine, who, { personal: true });
  } else if (action === "team") {
    if (!profile.enabled || engine.db.get("enforce", "all")) return false;
    setPreference(engine, who, { personal: false });
  } else if (action === "sponsor") {
    if (!billing || p.dm || session.sponsor || !p.account.canSponsor)
      return false;
    confirm = true;
  } else if (action === "accept") {
    if (!billing || p.dm || !p.confirm || session.sponsor) return false;
    engine.update(p.sid, { sponsor: who });
  } else if (action === "release") {
    if (session.sponsor !== who) return false;
    engine.update(p.sid, { sponsor: null });
  } else if (action !== "reload") return false;
  p.account = display(
    engine,
    engine.db.get("session", p.sid),
    who,
    range,
    p.kind === "usage",
  );
  p.confirm = confirm;
  p.revision++;
  return true;
}
