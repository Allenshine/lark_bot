import { hash } from "./store.js";

function action(tag, raw, text) {
  const label = text.trim();
  if (!label || label.length > 70 || /[<>\n]/.test(label)) return;
  if (tag === "quickreply" && !raw.trim()) return { kind: "quick", label };
  if (tag !== "mark") return;
  const attrs = new Map();
  for (const pair of raw.matchAll(/([a-z]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    const key = pair[1].toLowerCase();
    if (
      attrs.has(key) ||
      !["key", "mode", "response", "value", "wake"].includes(key)
    )
      return;
    attrs.set(key, (pair[2] ?? pair[3]).trim());
  }
  const mark = attrs.get("key") || "";
  const mode = attrs.get("mode") || "once";
  if (
    mark.length > 128 ||
    !/^[a-z0-9][a-z0-9-]{0,35}(?:\/[a-z0-9][a-z0-9-]{0,35}){0,4}$/.test(mark) ||
    !["once", "multi", "per-user", "latest"].includes(mode)
  )
    return;
  return {
    kind: "mark",
    mark,
    mode,
    label,
    value: (attrs.get("value") || label).slice(0, 120),
    response: (attrs.get("response") || "").slice(0, 120),
    wake: attrs.get("wake") === "true",
  };
}

// Protect code samples. Interleaved text and controls are delivered in source order.
export function replyParts(raw) {
  const out = [];
  let cursor = 0,
    count = 0;
  const syntax =
    /```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]*`|<(quickreply|mark)\b([^>]*)>([\s\S]*?)<\/\1>|!\[([^\]\r\n]*)\]\(resource:\/\/([a-z]+-[a-f0-9]+)\)/gi;
  for (const match of raw.matchAll(syntax)) {
    if (
      (!match[1] && !match[5]) ||
      raw[match.index - 1] === "\\" ||
      count >= 48
    )
      continue;
    const spec = match[5]
      ? { picture: match[5], alt: match[4] }
      : action(match[1].toLowerCase(), match[2], match[3]);
    if (!spec) continue;
    const before = raw.slice(cursor, match.index);
    if (before.trim()) out.push({ text: before });
    if (spec.picture) {
      out.push(spec);
      count++;
      cursor = match.index + match[0].length;
      continue;
    }
    let group = out.at(-1);
    const { kind, mode, mark } = spec;
    if (
      !group ||
      group.kind !== kind ||
      group.mode !== mode ||
      group.mark !== mark ||
      group.items.length >= 8
    ) {
      group = { kind, mode, mark, items: [] };
      out.push(group);
    }
    group.items.push(spec);
    count++;
    cursor = match.index + match[0].length;
  }
  if (!cursor) return [{ text: raw }];
  const end = raw.slice(cursor);
  if (end.trim()) out.push({ text: end });
  return out;
}

export function controls(target, part, key) {
  const { sid, chat, root, dm, speaker } = target;
  const { kind, mode, mark, items } = part;
  return {
    id: hash("buttons/" + key).slice(0, 24),
    sid,
    chat,
    root,
    dm,
    speaker,
    mode,
    mark,
    kind,
    created: Date.now(),
    votes: {},
    state: "open",
    options: items.map((i) => i.label),
    values: items.map((i) => i.value),
    responses: items.map((i) => i.response),
    wakes: items.map((i) => i.wake),
    question: kind === "quick" ? "快捷回复" : "标记 " + mark,
  };
}
