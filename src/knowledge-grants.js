import { hash, now, uid } from "./store.js";

const scopeKey = (key, target) => hash(JSON.stringify([key, target]));
const kinds = new Set(["note", "skill", "doc", "source", "sop"]);

export function approvedPages(db, sid) {
  if (!sid) return [];
  const chat = sid.split("/")[0];
  if (db.get("removed", chat)) return [];
  const pages = [];
  for (const grant of db.list("knowledgeGrant", chat, -1)) {
    if (grant.target !== sid && grant.target !== chat + "/*") continue;
    const page = db.get("revision", grant.key + "@" + grant.version);
    if (
      !page ||
      !kinds.has(page.kind) ||
      page.sid !== grant.source ||
      !db.get("admin", grant.owner) ||
      db.get("page", grant.key)?.sid !== page.sid
    )
      continue;
    // The original private conversation, owner and source reference stay private.
    const { key, name, kind, text, version, updated, sections } = page;
    pages.push({
      key,
      name,
      kind,
      text,
      version,
      updated,
      sections,
      shared: true,
    });
  }
  return pages;
}
export function forgetOwner(db, owner) {
  db.run(
    "DELETE FROM objects WHERE category IN ('knowledgeGrant','grantPending') AND json_extract(body,'$.owner')=?",
    owner,
  );
}
export function forgetGrants(db, chat) {
  db.run(
    "DELETE FROM objects WHERE scope=? AND category IN ('knowledgeGrant','grantPending')",
    chat,
  );
}
export function forgetPageGrants(db, key) {
  db.run(
    "DELETE FROM objects WHERE category IN ('knowledgeGrant','grantPending') AND json_extract(body,'$.key')=?",
    key,
  );
}
export async function grantCommand(engine, m, op, key, ...args) {
  const { db, port } = engine;
  if (!m.dm || !engine.admin(m.speaker)) throw Error("此操作限管理员私聊");
  const owned = (record) =>
    record?.source === m.sid && record.owner === m.speaker;
  if (op === "shares") {
    return (
      db
        .list("knowledgeGrant", null, -1)
        .filter((g) => owned(g) && (!key || g.key === key))
        .map(
          (g) => g.key + " · " + g.name + " v" + g.version + " → " + g.target,
        )
        .join("\n") || "没有已授权的知识条目"
    );
  }
  if (op === "unshare") {
    const [target] = args;
    if (!key || !target || args.length !== 1)
      throw Error("使用 /wiki unshare 编号 目标会话");
    const id = scopeKey(key, target);
    db.transaction(() => {
      const records = ["knowledgeGrant", "grantPending"].filter((kind) =>
        owned(db.get(kind, id)),
      );
      if (!records.length) throw Error("未找到这项授权");
      for (const kind of records) db.delete(kind, id);
      db.log(m.sid, "knowledge.revoked", { key, target });
    });
    return "已撤销该范围的后续读取权限。";
  }
  const [version, target] = args;
  if (
    op !== "share" ||
    !key ||
    !target ||
    args.length !== 2 ||
    !/^[1-9]\d*$/.test(version)
  )
    throw Error("使用 /wiki share 编号 当前版本号 目标会话");
  const all = target.endsWith("/*");
  const sid = all ? target.slice(0, -2) : target;
  const id = scopeKey(key, target);
  const validate = () => {
    const dest = db.get("session", sid);
    if (
      !dest ||
      dest.dm ||
      dest.sid !== sid ||
      (all && dest.chat !== sid) ||
      dest.chat === m.chat ||
      !engine.admin(m.speaker) ||
      !engine.allowed(m.speaker, dest.chat) ||
      db.get("removed", dest.chat)
    )
      throw Error("请选择已有且可用的群或话题");
    const page = db.get("page", key);
    if (
      !page ||
      page.sid !== m.sid ||
      page.speaker !== m.speaker ||
      !kinds.has(page.kind) ||
      page.version !== Number(version)
    )
      throw Error("请选择本人私聊中的最新版本，请用 /wiki 核对");
    if (page.origin && page.name === page.origin)
      throw Error("请先用不含来源编号的标题导入文档");
    if (
      db
        .list("knowledgeGrant", dest.chat, -1)
        .some(
          (g) =>
            g.key === key &&
            g.target !== target &&
            (all || g.target.endsWith("/*")),
        )
    )
      throw Error("与现有范围重叠，请先撤销旧授权");
    return { page, chat: dest.chat };
  };
  const { chat } = validate();
  const record = { key, target, source: m.sid, owner: m.speaker, nonce: uid() };
  db.put("grantPending", id, record, chat);
  try {
    if (!(await port.includesMember(chat, m.speaker)))
      throw Error("无法确认你是目标群成员");
    return db.transaction(() => {
      const current = validate();
      if (
        db.get("grantPending", id)?.nonce !== record.nonce ||
        current.chat !== chat
      )
        throw Error("授权已发生变化，请重新核对");
      const { name, version } = current.page;
      db.put(
        "knowledgeGrant",
        id,
        { ...record, name, version, at: now() },
        chat,
      );
      db.log(m.sid, "knowledge.granted", { key, target, version });
      return (
        "已授权 " +
        target +
        " 只读 " +
        name +
        " v" +
        version +
        "。新版本需再次授权。"
      );
    });
  } finally {
    if (db.get("grantPending", id)?.nonce === record.nonce)
      db.delete("grantPending", id);
  }
}
