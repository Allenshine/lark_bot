import { clip } from "./store.js";

function rows(text) {
  return text.replaceAll("\r\n", "\n").split("\n");
}

export function changes(before, after) {
  const previous = rows(before),
    next = rows(after);
  let common = 0;
  while (
    common < Math.min(previous.length, next.length) &&
    previous[common] === next[common]
  )
    common++;
  let end = 0;
  while (
    end + common < Math.min(previous.length, next.length) &&
    previous.at(-1 - end) === next.at(-1 - end)
  )
    end++;
  const a = previous.slice(common, previous.length - end),
    b = next.slice(common, next.length - end);
  const output = [];
  function append(action, index, value) {
    output.push({
      action,
      line: common + index + 1,
      text: clip(value, 1200),
      short: value.length > 1200,
    });
  }
  const coarse = a.length * b.length > 600000 || a.length + b.length > 5000;
  if (coarse) {
    for (const [i, x] of a.entries()) append("remove", i, x);
    for (const [i, x] of b.entries()) append("add", i, x);
  } else {
    const table = Array.from(
      { length: a.length + 1 },
      () => new Uint16Array(b.length + 1),
    );
    for (let i = a.length - 1; i >= 0; i--)
      for (let j = b.length - 1; j >= 0; j--) {
        table[i][j] =
          a[i] === b[j]
            ? 1 + table[i + 1][j + 1]
            : Math.max(table[i + 1][j], table[i][j + 1]);
      }
    let i = 0,
      j = 0;
    while (i < a.length || j < b.length) {
      if (i < a.length && a[i] === b[j]) {
        i++;
        j++;
        continue;
      }
      if (
        j >= b.length ||
        (i < a.length && table[i + 1][j] >= table[i][j + 1])
      ) {
        append("remove", i, a[i]);
        i++;
      } else {
        append("add", j, b[j]);
        j++;
      }
    }
  }
  return {
    coarse,
    added: output.filter((x) => x.action === "add").length,
    removed: output.filter((x) => x.action === "remove").length,
    lines: output.slice(0, 250),
    truncated: output.length > 250 || output.some((x) => x.short),
  };
}
export function revisions(library, sid, key) {
  const page = library.read(sid, key);
  if (page.sid !== sid)
    return [
      {
        version: page.version,
        updated: page.updated,
        length: page.text.length,
      },
    ];
  return library.db.rows(
    `SELECT json_extract(body,'$.version') version, json_extract(body,'$.updated') updated,
 length(json_extract(body,'$.text')) length FROM objects WHERE category='revision' AND scope=? ORDER BY version DESC LIMIT 250`,
    page.key,
  );
}
export function compare(library, sid, key, from, to) {
  if (!from || !to) throw Error("使用 /wiki diff 编号 原版本 新版本");
  const a = library.read(sid, key, from);
  const b = library.read(sid, key, to);
  return { from: a.version, to: b.version, ...changes(a.text, b.text) };
}
export function printChanges(diff, prefix = "v") {
  const pre =
    prefix +
    diff.from +
    " → " +
    prefix +
    diff.to +
    "  ·  新增 " +
    diff.added +
    " 行，移除 " +
    diff.removed +
    " 行";
  if (!diff.lines.length) return pre + "\n正文一致";
  return [
    pre,
    diff.coarse ? "大段替换，按区间显示" : "",
    diff.truncated || diff.lines.length > 50
      ? "以下为部分变化，完整内容请查看对应版本。"
      : "",
    "```diff",
    ...diff.lines
      .slice(0, 50)
      .map(
        (x) =>
          (x.action === "add" ? "+" : "-") +
          x.line +
          " " +
          clip(x.text, 220).replaceAll("```", "` ` `"),
      ),
    "```",
  ]
    .filter(Boolean)
    .join("\n");
}
