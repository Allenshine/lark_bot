import { address, clip, clean } from "./store.js";
import { posts } from "./message.js";
import { replyParts } from "./reply-parts.js";
import { note } from "./cards.js";
import { wake } from "./jobs.js";
import { postSummary } from "./typography.js";

function choose(e, m, sid) {
  const row = e.db.get("session", sid || "");
  if (
    !row ||
    row.dm ||
    e.db.get("removed", row.chat) ||
    !e.allowed(m.speaker, row.chat)
  )
    throw Error("请选择已接入的群会话");
  return row;
}
function noteCard(body) {
  const split = body.indexOf("|");
  const title = body.slice(0, split).trim(),
    text = body.slice(split + 1).trim();
  if (split < 1 || !title || !text || title.length > 100 || text.length > 3900)
    throw Error("请使用 标题 | 内容，标题 100 字内，正文 3900 字内");
  return note(title, text);
}
function mode(raw) {
  const match = /^\[(none|reply|reaction|reply,reaction)\]\s+/.exec(raw);
  return {
    choice: match?.[1] || "reply,reaction",
    text: raw.slice(match?.[0].length || 0).trim(),
  };
}
function recorded(db, id) {
  return (
    db.get("out", id) || db.get("incoming", id) || db.get("replyChain", id)
  );
}
async function edit(e, m, id, text) {
  const { db, port } = e;
  const out = db.get("out", id);
  if (
    !out?.back ||
    out.back.speaker !== m.speaker ||
    out.back.sid !== m.sid ||
    !["post", "interactive"].includes(out.type)
  )
    throw Error("只能在原会话修改自己主动发出的正文或通知卡");
  choose(e, m, out.sid);
  if (out.type === "post") {
    const parts = posts(text);
    if (parts.length !== 1 || replyParts(text).some((p) => p.kind))
      throw Error("编辑只支持单条正文");
    await port.editPost(id, parts[0]);
    out.text = clip(postSummary(parts[0]), 320);
  } else {
    if (!out.back.note) throw Error("互动操作卡不能改为通知卡");
    const card = noteCard(text);
    await port.patch(id, card);
    out.text = card.header.title.content;
  }
  db.put("out", id, out);
  const receipt = db.get("relayContext", id);
  if (receipt) db.put("relayContext", id, { ...receipt, text: clean(text) });
  db.log(m.sid, "outgoing.edit", { id, actor: m.speaker });
  return "已更新 " + id;
}
export async function outgoing(e, m, action, arg) {
  if (!e.admin(m.speaker)) throw Error("需要管理员权限");
  const [id, ...words] = arg.split(/\s+/);
  let raw = arg.slice(id.length).trim();
  if (!id || !raw) throw Error("请提供目标编号和消息");
  if (action === "/edit") return edit(e, m, id, raw);
  if (action === "/reflux") {
    const row = recorded(e.db, id);
    if (
      !row?.back ||
      row.sid !== m.sid ||
      row.back.sid === m.sid ||
      e.db.get("removed", row.back.chat)
    )
      throw Error("找不到来自其他会话的消息");
    e.enqueue(
      wake(
        row.back,
        "transfer",
        JSON.stringify({
          from: m.speaker,
          message: id,
          chat: m.chat,
          reply: raw,
        }),
        "manual:" + m.key,
      ),
    );
    return "已反馈至来源会话";
  }
  let dest = choose(e, m, id);
  if (action === "/reply") {
    const key = words[0];
    const source = recorded(e.db, key);
    if (
      !source ||
      source.chat !== dest.chat ||
      (dest.root && source.sid !== dest.sid)
    )
      throw Error("请提供该会话已记录的消息编号");
    raw = raw.slice(key.length).trim();
    const thread = /^--thread\s+/.test(raw);
    if (thread) raw = raw.replace(/^--thread\s+/, "");
    const root = source.root || dest.root || (thread ? key : "");
    dest = {
      ...address(dest.chat, root),
      dm: false,
      replyTo: key,
      replyCard: true,
    };
    e.session(dest);
  }
  const { choice, text } = mode(raw);
  if (!text) throw Error("缺少正文");
  const back = {
    ...address(m.chat, m.root),
    dm: m.dm,
    speaker: m.speaker,
    reply: choice.includes("reply"),
    reaction: choice.includes("reaction"),
    note: action === "/send-card",
  };
  const ids = back.note
    ? [
        await e.delivery.send(
          dest,
          "interactive",
          noteCard(text),
          m.key + "relay",
          back,
        ),
      ]
    : await e.delivery.rich(dest, text, m.key + "relay", back);
  return "已发送。回流设置 " + choice + "\n消息编号 " + ids.join("、");
}
