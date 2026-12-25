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
export function sponsorOf(engine, session) {
  if (session.dm) return null;
  return (
    session.sponsor ||
    (session.root && engine.db.get("session", session.chat)?.sponsor) ||
    null
  );
}
export function selection(engine, session, speaker, quota) {
  const self = preference(engine, speaker);
  const payer =
    quota === "personal"
      ? speaker
      : quota === "team"
        ? "team"
        : sponsorOf(engine, session) || (self.enabled ? speaker : "team");
  if (payer !== "team") {
    const p = preference(engine, payer);
    return {
      payer,
      model: p.model || "unavailable",
      effort: p.effort,
      personal: true,
    };
  }
  return { ...teamModel(engine, session), payer, personal: false };
}

export function teamModel(engine, session) {
  const root = session.root ? engine.db.get("session", session.chat) : session;
  const available = engine.config.MODELS.filter(
    (m) => !isCodex(m) || session.dm,
  );
  const model = [root?.model, engine.defaultModel(), ...available].find((x) =>
    available.includes(x),
  );
  return {
    model: model || engine.defaultModel(),
    effort: root?.effort || engine.config.DEFAULT_EFFORT,
  };
}

export function chooseTeamModel(engine, session, model, effort) {
  const root = session.root
    ? engine.session({ sid: session.chat, chat: session.chat, dm: false })
    : session;
  if (!engine.config.MODELS.includes(model) || (!root.dm && isCodex(model)))
    throw Error("当前会话不能使用此模型");
  const patch = { model: model === engine.defaultModel() ? undefined : model };
  if (effort) patch.effort = effort;
  engine.update(root.sid, patch);
}

export function chooseDefault(engine, model) {
  if (!engine.config.MODELS.includes(model)) throw Error("未配置该模型");
  const db = engine.db;
  db.transaction(() => {
    db.put("default", "model", model);
    for (const item of db.list("session", null, -1)) {
      if (item.model === model) engine.update(item.sid, { model: undefined });
    }
  });
}
export function pick(engine, session, who) {
  const { enabled, linked, models, model, effort } = preference(engine, who);
  if ((enabled && linked) || (sponsorOf(engine, session) === who && linked))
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
  } else if (
    !engine.admin(who) ||
    sponsorOf(engine, session) ||
    current.personalFor
  )
    return false;
  p.model = current.model;
  p.effort = current.effort;
  const [kind, value, ...more] = key.split(":");
  if (more.length) return false;
  if (kind === "page") {
    if (!/^\d+$/.test(value) || Number(value) * 12 >= p.models.length)
      return false;
    p.page = Number(value);
    return true;
  }
  if (kind === "model") {
    if (!/^\d+$/.test(value)) return false;
    const m = (p.models || engine.config.MODELS)[+value];
    if (!m || !current.models.includes(m)) return false;
    p.model = m;
    p.page = Math.floor(Number(value) / 12);
  } else if (
    kind === "effort" &&
    ["auto", "low", "medium", "high"].includes(value)
  )
    p.effort = value;
  else return false;
  const change = { model: p.model, effort: p.effort };
  if (p.personalFor) setPreference(engine, who, change);
  else chooseTeamModel(engine, session, p.model, p.effort);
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
