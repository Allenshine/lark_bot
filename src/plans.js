import { now } from "./store.js";
import { isCodex } from "./models.js";

export function preference(engine, who) {
  const p = engine.db.get("preference", who, {});
  const enabled = !!p.personal;
  const linked =
    engine.config.personal.has(who) && !engine.db.get("unbound", who);
  const models = engine.config.MODELS.filter(
    (x) => !isCodex(x) && !engine.config.targets?.has(x),
  );
  return {
    enabled,
    linked,
    models,
    model: models.includes(p.model) ? p.model : models[0],
    effort: p.effort || engine.config.DEFAULT_EFFORT,
  };
}
export function setPreference(engine, who, patch) {
  const db = engine.db;
  return db.put("preference", who, {
    ...db.get("preference", who, {}),
    ...patch,
    updated: now(),
  });
}
export function selection(engine, session, speaker) {
  const self = preference(engine, speaker);
  const payer = session.sponsor || (self.enabled ? speaker : "team");
  if (payer !== "team") {
    const p = preference(engine, payer);
    return {
      payer,
      model: p.model || "unavailable",
      effort: p.effort,
      personal: true,
    };
  }
  const parent = session.root ? engine.db.get("session", session.chat) : null;
  const chosen = [session.model, parent?.model, engine.defaultModel()].find(
    (m) => engine.config.MODELS.includes(m) && (!isCodex(m) || session.dm),
  );
  return {
    payer,
    model: chosen || engine.defaultModel(),
    effort: session.effort || parent?.effort || engine.config.DEFAULT_EFFORT,
    personal: false,
  };
}

export function pick(engine, session, who) {
  const { enabled, linked, models, model, effort } = preference(engine, who);
  if ((enabled && linked) || (session.sponsor === who && linked))
    return { personalFor: who, models, model, effort };
  const list = engine.config.MODELS.filter(
    (x) => !isCodex(x) || (session.dm && engine.config.ADMIN_IDS.includes(who)),
  );
  const selected = selection(engine, session, who);
  return {
    models: list,
    model: selected.model,
    effort: selected.effort,
    personalFor: null,
  };
}
export function updatePicker(engine, p, who, key) {
  const session = engine.db.get("session", p.sid);
  if (!session) return false;
  const current = pick(engine, session, who);
  if (p.personalFor) {
    if (p.personalFor !== who || current.personalFor !== who) return false;
  } else if (!engine.admin(who) || session.sponsor) return false;
  const [kind, value, ...more] = key.split(":");
  if (more.length) return false;
  if (kind === "model") {
    if (!/^\d+$/.test(value)) return false;
    const m = (p.models || engine.config.MODELS)[+value];
    if (!m || !current.models.includes(m)) return false;
    p.model = m;
  } else if (
    kind === "effort" &&
    ["auto", "low", "medium", "high"].includes(value)
  )
    p.effort = value;
  else return false;
  const change = { model: p.model, effort: p.effort };
  if (p.personalFor) setPreference(engine, who, change);
  else engine.update(p.sid, change);
  return true;
}
export function cutoff(range, t, zone) {
  if (range === "7d") return t - 7 * 86400000;
  if (!["today", "period", "all"].includes(range))
    throw Error("请使用 /usage today、7d、period 或 all");
  if (range === "all") return 0;
  const fmt = new Intl.DateTimeFormat("sv-SE", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    timeZone: zone,
  });
  const today = fmt.format(t);
  const target = range === "period" ? today.slice(0, 8) + "01" : today;
  let lo = t - 32 * 86400000,
    hi = t;
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (fmt.format(mid) < target) lo = mid;
    else hi = mid;
  }
  return hi;
}
