const reactions = new Set([
  "OK",
  "Get",
  "OneSecond",
  "THINKING",
  "DONE",
  "SILENT",
  "WHAT",
  "THUMBSUP",
  "FISTBUMP",
  "SMILE",
  "HEART",
  "FIRE",
  "CLAP",
  "THANKS",
  "APPLAUSE",
  "PARTY",
  "JOYFUL",
  "LOVE",
  "WINK",
  "GRIN",
  "SWEAT",
  "CRY",
  "DROOL",
  "ROSE",
  "COFFEE",
  "CAKE",
  "BEER",
  "GIFT",
  "MUSCLE",
  "FINGERHEART",
  "SEE_NO_EVIL",
  "FACEPALM",
  "SALUTE",
]);
const protectedParts =
  /([`]{3}[\s\S]*?[`]{3}|~~~[\s\S]*?~~~|`[^`\n]*`|\\.|!\[[^\]]*\]\([^)]+\)|\]\([^)]+\))/g;
function atText(_, attrs, label) {
  const id = /(?:user_id|id)\s*=\s*["']?([\w-]+)["']?(?:\s|$)/i.exec(
    attrs,
  )?.[1];
  const name = (label || "")
    .replace(/[<>\r\n]/g, "")
    .replace(/^@/, "")
    .trim();
  if (!id || !/^ou_[\w-]+$/.test(id))
    return "@" + (name || (id === "all" ? "所有人" : "成员"));
  return '<at user_id="' + id + '">' + name + "</at>";
}
function regular(part) {
  return part
    .replace(
      /^(#{1,6})[ \t]+/gm,
      (_, v) => "#".repeat(Math.min(6, v.length + 3)) + " ",
    )
    .replace(/(\p{P}\*\*)(?=[\p{L}\d])/gu, "$1 ")
    .replace(/(?<=[\p{L}\d])~(?=[\p{L}\d])/gu, " ~ ")
    .replace(/<at\s+([^>]*?)\s*\/>/gi, (_, attrs) => atText(_, attrs, ""))
    .replace(/<at(?:\s+([^>]*))?>([^<]*)<\/at>/gi, atText)
    .replace(/<at\b[^>]*>(?![^<]*<\/at>)/gi, "@");
}
export function formatMarkdown(raw) {
  return raw
    .replace(/\r\n/g, "\n")
    .split(protectedParts)
    .map((s, i) => (i % 2 ? s : regular(s)))
    .join("");
}

const inline =
  /<at user_id="(ou_[\w-]+)">([^<]*)<\/at>|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|:([A-Za-z_0-9]+):|(\*\*[^*\n]+\*\*)|`([^`]+)`/g;
function primitives(text) {
  const row = [];
  let prev = 0;
  let converted = false;
  text = text.replace(/^#{1,6} /, "").replace(/^(\s*)[-*] /, "$1• ");
  const plain = (s) => {
    if (s) row.push({ tag: "text", text: s });
  };
  for (const match of text.matchAll(inline)) {
    const [value, at, name, title, href, emoji, bold, code] = match;
    plain(text.slice(prev, match.index));
    if (at) row.push({ tag: "at", user_id: at, user_name: name });
    else if (href) row.push({ tag: "a", text: title, href });
    else if (bold)
      row.push({ tag: "text", text: bold.slice(2, -2), style: ["bold"] });
    else if (code) plain(code);
    else if (reactions.has(emoji)) {
      row.push({ tag: "emotion", emoji_type: emoji });
      converted = true;
    } else plain(value);
    prev = match.index + value.length;
  }
  plain(text.slice(prev));
  return converted && row.length < 80 ? row : null;
}
export function richPost(text) {
  const md = (value) => [{ tag: "md", text: value }];
  if (!/:[A-Za-z0-9_]+:/.test(text)) return [md(text)];
  const out = [];
  let code = "",
    buffer = [];
  function flush() {
    if (buffer.length) out.push(md(buffer.join("\n")));
    buffer = [];
  }
  for (const line of text.split("\n")) {
    const fence = /^\s*(```|~~~)/.exec(line)?.[1];
    if (fence) code = code === fence ? "" : code || fence;
    const row =
      code || fence || line.includes("![") || line.includes("|")
        ? null
        : primitives(line);
    if (!row) buffer.push(line);
    else {
      flush();
      out.push(row);
    }
  }
  flush();
  return Buffer.byteLength(JSON.stringify(out)) > 25500 ? [md(text)] : out;
}
export function postSummary(body) {
  return body.zh_cn?.content
    ?.map((line) =>
      line
        .map((x) =>
          x.tag === "emotion"
            ? ":" + x.emoji_type + ":"
            : x.tag === "at"
              ? "@" + (x.user_name || x.user_id)
              : x.text || "",
        )
        .join(""),
    )
    .join("\n");
}
