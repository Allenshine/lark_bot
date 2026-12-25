import { hash, now, clean } from "./store.js";
import { wake } from "./jobs.js";

function resolveTarget(engine, source, name) {
  const { db } = engine;
  const label = db.get("nickname", name);
  if (label) return db.get("session", label.sid);
  const routine = db.get("job", name);
  if (routine?.kind === "cron" && routine.active)
    return db.get("session", routine.sid);
  const exact = db.get("session", name);
  if (exact) return exact;
  const found = db
    .list("session", null, -1)
    .filter(
      (s) => !s.dm && s.alias === name && (source.dm || s.chat === source.chat),
    );
  if (found.length > 1) throw Error("会话名重名，请使用 /debug 里的会话编号");
  return found[0];
}
function allowed(e, p, target) {
  return (
    target &&
    !target.dm &&
    target.chat === p.destinationChat &&
    target.sid === p.destination &&
    p.sid !== target.sid &&
    (p.dm || target.chat === p.chat) &&
    !e.db.get("removed", target.chat) &&
    !e.db.get("removed", p.chat) &&
    e.admin(p.speaker) &&
    e.allowed(p.speaker, p.chat) &&
    e.allowed(p.speaker, target.chat)
  );
}
function fresh(db, p) {
  return (
    p.created > db.get("cleared", p.sid, 0) &&
    p.created > db.get("cleared", p.destination, 0) &&
    now() - p.created < 900000
  );
}

export async function prepareDispatch(e, source, arg) {
  if (!e.admin(source.speaker)) throw Error("跨会话唤醒仅供管理员使用");
  const sep = arg.indexOf("|");
  const name = arg.slice(0, sep).trim();
  const question = arg.slice(sep + 1).trim();
  if (
    sep < 1 ||
    !name ||
    !question ||
    question.length > 300 ||
    clean(question) !== question ||
    /[<>]/.test(question)
  )
    throw Error(
      "使用 /wake 会话编号或名称 | 任务说明，正文最多 300 字，请勿包含密钥或标签",
    );
  const id = hash("dispatch/" + source.key).slice(0, 24);
  if (e.db.get("panel", id)) return true;
  const target = resolveTarget(e, source, name);
  const panel = {
    id,
    kind: "dispatch",
    question,
    destination: target?.sid,
    destinationChat: target?.chat,
    label: target?.alias || target?.name || target?.sid,
    phase: "preview",
  };
  if (
    !allowed(e, { ...source, ...panel }, target) ||
    !(await e.port.includesMember(target.chat, source.speaker))
  )
    throw Error(
      "请选择你已加入且机器人可访问的群或话题。跨群操作请在管理员私聊中发起",
    );
  await e.ask(source, panel);
  return true;
}

function setPhase(e, p, phase) {
  p.state = "done";
  p.phase = phase;
  p.changed = now();
  e.delivery.stage(p);
  e.db.log(p.sid, "dispatch." + phase, { id: p.id });
}

export async function confirmDispatch(e, p, who, key) {
  if (who !== p.speaker || !["dispatch", "dismiss"].includes(key)) return false;
  const { db, delivery } = e;
  if (key === "dispatch") {
    const target = db.get("session", p.destination);
    if (
      !allowed(e, p, target) ||
      !(await e.port.includesMember(target.chat, who))
    )
      return false;
  }
  const accepted = db.transaction(() => {
    const latest = db.get("panel", p.id);
    if (
      latest?.state !== "open" ||
      latest.mid !== p.mid ||
      latest.phase !== "preview"
    )
      return false;
    if (key === "dismiss") {
      setPhase(e, latest, "declined");
      return true;
    }
    const target = db.get("session", latest.destination);
    if (!allowed(e, latest, target) || !fresh(db, latest)) {
      setPhase(e, latest, "expired");
      return true;
    }
    const input = wake(
      { ...target, speaker: who },
      "dispatch",
      latest.question,
      "dispatch:" + latest.id,
      { dispatch: latest.id },
    );
    if (!db.enqueue(input)) return false;
    db.put("dispatchReceipt", latest.id, {
      id: latest.id,
      key: input.key,
      sid: latest.sid,
      destination: target.sid,
    });
    setPhase(e, latest, "queued");
    return true;
  });
  if (!accepted) return false;
  e.checks.mark("click");
  e.pump();
  await delivery.update(p, e.config.MODELS);
  return true;
}

export async function runDispatched(e, input) {
  const { db } = e;
  const p = db.get("panel", input.dispatch);
  const target = db.get("session", input.sid);
  const ready = () =>
    p &&
    p.phase === "queued" &&
    input.speaker === p.speaker &&
    p.question === input.text &&
    input.key === "wake:dispatch:" + p.id &&
    allowed(e, p, target) &&
    fresh(db, p);
  const member =
    ready() &&
    (await e.delivery.soft(input.sid, () =>
      e.port.includesMember(input.chat, input.speaker),
    ));
  if (!member || !ready() || e.stopped) {
    db.finish([input.key], e.stopped ? "pending" : "cancelled");
    return;
  }
  return e.runtime.execute(input);
}

export function reconcileDispatch(e) {
  const { db } = e;
  for (const item of db.list("dispatchReceipt", null, -1)) {
    const p = db.get("panel", item.id);
    if (!p || p.phase !== "queued") {
      db.delete("dispatchReceipt", item.id);
      continue;
    }
    const row = db.first(
      "SELECT state FROM queue WHERE key=? AND sid=?",
      item.key,
      item.destination,
    );
    if (row?.state === "active") continue;
    if (row?.state === "pending") {
      const target = db.get("session", item.destination);
      if (fresh(db, p) && allowed(e, p, target)) continue;
      db.finish([item.key], "cancelled");
      row.state = "cancelled";
    }
    db.transaction(() => {
      setPhase(
        e,
        p,
        row?.state === "done"
          ? "complete"
          : row?.state === "cancelled"
            ? "expired"
            : "failed",
      );
      db.delete("dispatchReceipt", item.id);
    });
  }
}
