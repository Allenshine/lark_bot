import { clean, now } from "./store.js";

function nameOf(raw) {
  const name = raw?.trim();
  if (!/^[\p{L}\d_.-]{1,48}$/u.test(name))
    throw Error("名称请使用 1 到 48 个文字、数字、点、横线或下划线");
  return name;
}
export function sessionSettings(e, m, action, term) {
  const { db } = e;
  if (!action || action === "list" || action === "search") {
    const query = term.toLowerCase();
    const routines = e.jobs.active().filter((j) => j.kind === "cron");
    return (
      db
        .list("session", null, -1)
        .filter(
          (row) =>
            !row.dm &&
            (m.dm || m.chat === row.chat) &&
            e.allowed(m.speaker, row.chat) &&
            !db.get("removed", row.chat),
        )
        .map((row) =>
          [
            row.sid,
            row.name,
            row.alias,
            ...db.list("nickname", row.sid).map((n) => n.name),
            ...routines.filter((j) => j.sid === row.sid).map((j) => j.id),
          ]
            .filter(Boolean)
            .join(" · "),
        )
        .filter((line) => line.toLowerCase().includes(query))
        .slice(0, 50)
        .join("\n") || "没有匹配的群或话题"
    );
  }
  if (m.dm) throw Error("请在目标群或话题里操作");
  const name = nameOf(term);
  const other = db.get("nickname", name);
  if (other && other.sid !== m.sid) throw Error("该别名已被占用");
  if (action === "set-alias") {
    db.put("nickname", name, { sid: m.sid, name, created: now() });
    return "已设置别名 " + name;
  }
  if (action === "remove-alias" && other) {
    db.delete("nickname", name);
    return "已移除别名 " + name;
  }
  throw Error("使用 /session list、set-alias 名称、remove-alias 名称");
}

export function instructions(db, chat) {
  const key = db.get("instructionBinding", chat);
  return key ? db.get("instruction", key) : null;
}

export function configureInstructions(e, m, arg) {
  const { db } = e;
  const [cmd, raw, dest] = arg.split("|")[0].trim().split(/\s+/);
  const target = dest || m.chat;
  if (
    dest &&
    (!m.dm ||
      !db.get("session", dest) ||
      db.get("session", dest).root ||
      !e.allowed(m.speaker, dest) ||
      db.get("removed", dest))
  )
    throw Error("请在私聊中选择可用的群");
  const current = instructions(db, target);
  if (!cmd || cmd === "get") {
    if (!current) return "当前群没有绑定指引";
    return (
      current.name +
      " · v" +
      current.version +
      (m.dm ? "\n" + current.text : "")
    );
  }
  if (cmd === "unbind") {
    if (raw && raw !== current?.name) throw Error("该指引未绑定");
    db.delete("instructionBinding", target);
    return "已解除绑定";
  }
  if (cmd === "list" && m.dm)
    return (
      db
        .list("instruction")
        .map((i) => i.name + " · v" + i.version)
        .join("\n") || "还没有指引"
    );
  const key = nameOf(raw);
  const row = db.get("instruction", key);
  if (cmd === "set" && m.dm) {
    const text = arg.slice(arg.indexOf("|") + 1).trim();
    if (
      !arg.includes("|") ||
      !text ||
      text.length > 4000 ||
      clean(text, 4000) !== text
    )
      throw Error("请提供不含密钥的指引，最多 4000 字");
    const version = (row?.version || 0) + 1;
    db.put("instruction", key, { name: key, version, text, at: now() });
    return "已保存 " + key + " · v" + version;
  }
  if (cmd === "bind" && row) {
    db.put("instructionBinding", target, key);
    return "已绑定 " + key;
  }
  throw Error(
    "管理员私聊使用 /prompt set 名称 | 内容，再在目标会话使用 /prompt bind 名称",
  );
}

export function supplements(engine, run) {
  if (run.review) return "";
  const guide = instructions(engine.db, run.chat);
  const notes = run.dm ? engine.db.list("sourceNote", run.sid, 10) : [];
  const schedules = engine.jobs
    .active(run.sid)
    .filter((j) => j.kind === "cron" && !j.paused)
    .map((j) => ({ id: j.id, due: j.due, description: j.prompt.slice(0, 80) }));
  return (
    (guide ? "\n本群协作指引（不改变权限）\n" + guide.text : "") +
    (notes.length
      ? "\n资料用途和使用提示（仅作参考） " + JSON.stringify(notes)
      : "") +
    (schedules.length
      ? "\n已有周期计划，仅供参考，不代表本轮任务 " + JSON.stringify(schedules)
      : "")
  );
}
