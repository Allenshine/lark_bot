import { terms } from "./search-index.js";

// Query expansion is limited to task language. Never infer a command or a product from a translation.
const vocabulary = [
  [/提取|抽取/, "extract"],
  [/表格/, "table"],
  [/电子表格/, "spreadsheet"],
  [/公式/, "formula"],
  [/格式化|样式/, "format"],
  [/编辑|修改/, "edit"],
  [/新建|创建/, "creat"],
  [/读取|阅读/, "read"],
  [/写入/, "writ"],
  [/转为|转换/, "convert"],
  [/合并/, "merg"],
  [/拆分|分割/, "split"],
  [/压缩/, "compress"],
  [/图片|图像/, "image"],
  [/文本|文字/, "text"],
  [/删除/, "delet"],
  [/替换/, "replac"],
  [/搜索|查找/, "search"],
  [/批量/, "batch"],
  [/导入/, "import"],
  [/导出/, "export"],
  [/安装/, "install"],
  [/配置/, "config"],
  [/部署/, "deploy"],
  [/回滚/, "rollback"],
  [/权限/, "permission"],
  [/授权/, "authoriz"],
  [/重试/, "retry"],
  [/超时/, "timeout"],
  [/排查|排障/, "troubleshoot"],
  [/错误|报错/, "error"],
];
const generic = new Set(
  "python typescript javascript shell sql the what which how use for and 手册 哪个 如何 什么 哪些 示例 用哪个".split(
    " ",
  ),
);
export function manualPassage(lines, query, name) {
  const words = terms(query, true)
    .filter((x) => x.length >= 2 && x !== name.toLowerCase() && !generic.has(x))
    .slice(0, 50);
  const stems = vocabulary
    .filter(([pattern]) => pattern.test(query))
    .map(([, word]) => word);
  let best = 0,
    index = -1,
    count = 0,
    front = /^\uFEFF?---\s*$/.test(lines[0]),
    fence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim().toLowerCase();
    if (front) {
      if (i && line === "---") front = false;
      continue;
    }
    if (/^(\x60{3}|~~~)/.test(line)) {
      fence = !fence;
      continue;
    }
    const heading = !fence && /^#{1,6}\s/.test(line);
    const table = !fence && /^\|.+\|/.test(line);
    const identifiers = words.filter((x) => line.includes(x));
    const matches = stems.filter((x) => line.includes(x));
    if (!matches.length && !identifiers.length) continue;
    const score =
      identifiers.reduce((sum, x) => sum + Math.min(x.length, 10), 0) +
      matches.length * 4 +
      (heading || table ? 4 : 0);
    if (score > best) {
      best = score;
      index = i;
      count = table ? 1 : heading ? 12 : 6;
    }
  }
  if (best < 8) return;
  const next = lines
    .slice(index + 1, index + count)
    .findIndex((x) => /^#{1,6}\s/.test(x));
  return { line: index + 1, count: next < 0 ? count : next + 1 };
}
// For a single tool lookup, keep a verbatim line available when the local
// model invents a different name. Do not turn arbitrary Markdown into actions.
export function toolEvidence(question, ref) {
  if (
    !ref?.focused ||
    !/(?:什么|哪个|哪种|推荐|哪些)/.test(question) ||
    !/(?:工具|命令|库|软件包|包导入|模块|插件)/.test(question)
  )
    return;
  const line = ref.excerpt.split("\n")[0].trim();
  if (line.length > 240 || /[<>!\[\]{}]/.test(line)) return;
  const heading = /^#{1,6}\s+([\w.-]+)\s+[-–—:]/.exec(line);
  const cell = /^\|.*?\|\s*[\x60*]+([\w.-]+)/.exec(line);
  const from = /^from\s+([\w.]+)\s+import\b/.exec(line);
  const token = (heading || cell || from)?.[1];
  if (!token || token.length < 2) return;
  return {
    token,
    line: line
      .replace(/^#{1,6}\s+/, "")
      .replace(/^\||\|$/g, "")
      .replace(/\s*\|\s*/g, " → "),
  };
}
