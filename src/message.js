import { formatMarkdown as markdown, richPost } from "./typography.js";
import { address, clip, hash, redactAccess } from "./store.js";

export function object(raw) {
  if (typeof raw === "object") return raw ?? {};
  try {
    return JSON.parse(raw) ?? {};
  } catch {
    return { text: String(raw || "") };
  }
}
export function unpack(type, raw, bot, mentions = []) {
  const body = object(raw);
  const files = [];
  const collect = (x) => {
    const key = x.file_key || x.image_key;
    if (key && !files.some((f) => f.key === key))
      files.push({
        key,
        name: x.file_name || x.name || key,
        kind: x.file_key ? "file" : "image",
      });
  };
  const walk = (x, level = 0) => {
    if (level > 20 || !x) return "";
    if (typeof x === "string") return x;
    if (Array.isArray(x))
      return x
        .map((y) => walk(y, level + 1))
        .join(Array.isArray(x[0]) ? "\n" : "");
    if (x.tag === "at") {
      const mention = mentions.find(
        (m) => m.key === x.user_id || m.id?.open_id === x.user_id,
      );
      const who = mention?.id?.open_id || x.user_id;
      if (who && who === bot) return "";
      return (
        "@" +
        String(mention?.name || x.user_name || who || "").replace(/^@/, "")
      );
    }
    if (x.tag === "emotion") return ":" + x.emoji_type + ":";
    if (x.tag === "a") return (x.text || "") + " " + (x.href || "");
    if (x.file_key || x.image_key) {
      collect(x);
      return "";
    }
    if (x.json_card || x.user_card_content || x.card) {
      const card = x.json_card || x.user_card_content || x.card;
      const decoded = typeof card === "string" ? object(card) : card;
      const content = walk(decoded, level + 1);
      if (content) return content;
    }
    if (x.tag === "button") return walk(x.text, level + 1);
    if (x.tag === "hr") return "\n";
    if (x.tag === "code_block")
      return "\n~~~" + (x.language || "") + "\n" + x.text + "\n~~~\n";
    return [
      "header",
      "title",
      "body",
      "content",
      "elements",
      "text",
      "columns",
      "fields",
      "actions",
      "summary",
      "subtitle",
      "i18n_elements",
      "i18n_header",
      "options",
      "placeholder",
      "alt",
      "zh_cn",
      "en_us",
      "zh_cn_content",
    ]
      .map((k) => walk(x[k], level + 1))
      .filter(Boolean)
      .join("\n");
  };
  const post = type === "post" ? (body.post ?? body) : body;
  const localized =
    type === "post" && !post.content
      ? (post.zh_cn ??
        post.en_us ??
        Object.values(post).find((locale) => Array.isArray(locale?.content)))
      : null;
  let text = walk(localized || post);
  if (!text && type === "share_chat") text = "群名片 " + body.chat_id;
  if (!text && type === "share_user") text = "联系人 " + body.user_id;
  if (!text && type === "location")
    text = [body.name, body.address, body.latitude, body.longitude]
      .filter(Boolean)
      .join(" ");
  if (!text && type === "sticker") text = "[表情包]";
  if (!text && type === "merge_forward") text = "[合并转发]";
  return { text: clip(text, 50000).trim(), files: files.slice(0, 8) };
}

export function inbound(data, bot) {
  const { message: m, sender } = data;
  if (!m?.chat_id || !m.message_id || !sender?.sender_id?.open_id) return null;
  const speaker = sender.sender_id.open_id;
  if (speaker === bot || sender.sender_type !== "user") return null;
  const mentions = m.mentions || [];
  const parsed = unpack(m.message_type, m.content, bot, mentions);
  const people = mentions
    .map((item) => item.id?.open_id)
    .filter((who) => who && who !== bot);
  for (const item of [...mentions].sort(
    (a, b) => (b.key?.length || 0) - (a.key?.length || 0),
  )) {
    const who = item.id?.open_id;

    if (item.key)
      parsed.text = parsed.text.replaceAll(item.key, () =>
        who === bot ? "" : "@" + (item.name || who),
      );
  }
  const root = m.thread_id ? m.root_id || m.message_id : "";
  return {
    ...address(m.chat_id, root),
    speaker,
    people: [...new Set(people)],
    mid: m.message_id,
    replyTo: m.message_id,
    key: "msg:" + m.message_id,
    kind: m.message_type,
    dm: m.chat_type === "p2p",
    mentioned: mentions.some((x) => x.id?.open_id === bot),
    parent: m.parent_id || "",
    reference: m.root_id || "",
    senderType: sender.sender_type,
    text: redactAccess(parsed.text.trim()),
    files: parsed.files,
    source: "chat",
    time: Number(m.create_time) || Date.now(),
  };
}
export function allow(input, meta, admin) {
  if (input.dm) return "accept";
  const alone = meta.verified && meta.count <= 1;
  if (!input.mentioned && (!alone || meta.topic)) return "ignore";
  if (
    (!meta.verified || alone) &&
    !admin(input.speaker) &&
    !meta.people?.some(admin)
  )
    return "restricted";
  return "accept";
}

export { formatMarkdown as markdown } from "./typography.js";
export function posts(raw) {
  const lines = markdown(raw).split("\n"),
    result = [];
  let chunk = "",
    fence = "";
  function flush() {
    if (!chunk) return;
    result.push({
      zh_cn: {
        title: "",
        content: richPost(chunk + (fence ? "\n```" : "")),
      },
    });
    chunk = fence ? fence + "\n" : "";
  }
  for (const line of lines) {
    if (chunk && Buffer.byteLength(JSON.stringify(chunk + line)) > 20000)
      flush();
    for (const c of line) {
      if (chunk.length >= 4800 && !/[\uD800-\uDBFF]$/.test(chunk)) flush();
      chunk += c;
    }
    if (/^```/.test(line)) fence = fence ? "" : clip(line, 60);
    chunk += "\n";
  }
  flush();
  return result;
}
export const nonce = (key, index) => hash(key + "/" + index).slice(0, 32);
