import { manuals, menu, directory, relatedManual } from "./manuals.js";
import { clip } from "./store.js";
import { location, projectSelectors, projectNames } from "./projects.js";

const asksCode =
  /源码|代码库|仓库|代码中|代码里|查代码|函数|实现位置|\b(?:repo|source code)\b/i;
const asksNotes = /资料|知识库|手册|笔记|指引|文档/;
const relative =
  /^(?:那|这个|这些|它|该|再|接着|刚才|上面|这里|还有|具体|为什么|然后|前面|同样|继续|what about|and )/i;

function previousQuestion(engine, run, projects) {
  if (run.fresh) return "";
  let recent = "";
  for (const line of engine.db
    .get("history", run.sid, [])
    .slice(-20)
    .reverse()) {
    if (line.role !== "user") continue;
    try {
      const item = JSON.parse(line.content);
      if (
        item.source === "chat" &&
        item.speaker === run.speaker &&
        item.request
      ) {
        const q = clip(item.request, 180);
        if (!recent) recent = q;
        if (q.includes("@") || projectNames(q, projects).length) return q;
        if (!relative.test(q)) break;
      }
    } catch {}
  }
  return recent;
}
function projectResults(engine, run, text, selector) {
  const list = engine.projects.list(run.sid);
  if (!list.length) return [];
  const query = text.trim();
  if (
    /^(?:你好|您好|hi|hello|你是谁|你会|你能做|你有哪些功能)/i.test(query) &&
    !asksCode.test(query) &&
    !asksNotes.test(query)
  )
    return [];
  if (!query || /^[\d\s+?？加减乘除是多少.]+$/.test(query)) return [];
  const explicit =
    asksCode.test(query) ||
    list.some((x) => query.toLowerCase().includes(x.name.toLowerCase()));
  const rows = engine.projects.search(run.sid, query, selector, 6);
  const best = rows[0]?.score || 0;
  return rows
    .filter(
      (r) =>
        (r.strong || explicit) && r.score >= best * (best > 100 ? 0.78 : 0.52),
    )
    .slice(0, 3);
}
export function retrieve(engine, run, text) {
  if (run.review || run.story) return {};
  const { sid } = run;
  const projects = engine.projects.list(sid);
  const index = engine.library.directory(sid);
  const inquiry = text.trim().slice(0, 500);
  const books = manuals(engine, sid);
  if (
    /^(?:请|帮我|请帮我)?(?:查看|列出|列一下|列举|显示|看看)?(?:当前会话|本会话|这里|你|我们|本群|现在)?(?:的|有|能用的)?(?:哪些|什么|多少|所有|可用的|全部)?(?:技能手册|操作手册|手册|技能|skills?)(?:有哪些|目录|列表|清单|可用)?[？?。！!]*$/i.test(
      text.trim().replaceAll(" ", ""),
    )
  )
    return { manualMenu: menu(books), references: [] };
  const requested = projectSelectors(inquiry, projects);
  const before =
    relative.test(inquiry) && inquiry.length <= 60
      ? previousQuestion(engine, run, projects)
      : "";
  const named = projectNames(inquiry, projects);
  const inherited =
    before && !requested.length && !named.length
      ? projectSelectors(before, projects)
      : [];
  const selected = requested.length ? requested : inherited;
  const targets = selected.length
    ? selected
    : named.length
      ? named
      : before
        ? projectNames(before, projects)
        : [];
  if (selected.some((ref) => !engine.projects.resolve(sid, ref)))
    return {
      lookupIssue:
        "当前会话无法确定该项目版本，请使用 /project history 项目名 查看已授权的版本。",
      references: [],
    };
  if (targets.length > 4)
    return { lookupIssue: "一次最多对比四个项目版本。", references: [] };
  const find = (q) => {
    const pages = selected.length ? [] : engine.library.search(sid, q, 3);
    if (!targets.length) return [pages, projectResults(engine, run, q)];
    const groups = targets.map((selector) =>
      projectResults(engine, run, q, selector).map((row) => ({
        ...row,
        selector: selector.includes("@") ? selector : undefined,
      })),
    );
    if (groups.some((group) => !group.length)) return [pages, []];
    return [
      pages,
      [0, 1, 2].flatMap((i) => groups.map((group) => group[i]).filter(Boolean)),
    ];
  };
  let [knowledge, code] = find([...inherited, inquiry].join(" "));
  if (
    relative.test(inquiry) &&
    inquiry.length <= 60 &&
    !code.length &&
    !knowledge.length
  ) {
    if (before) {
      const priorText = projectSelectors(before, projects).reduce(
        (s, key) => s.replaceAll(key, " "),
        before,
      );
      [knowledge, code] = find([...inherited, inquiry, priorText].join(" "));
    }
  }
  if (selected.length && !code.length)
    return {
      lookupIssue:
        "所选项目版本中没有匹配到原文，请使用 /project search 项目@版本 关键词 重新检索。",
      references: [],
    };
  if (books.length && !targets.length && !asksCode.test(inquiry)) {
    const manual = relatedManual(engine, sid, books, inquiry);
    if (manual) {
      const group = manual.project ? code : knowledge;
      if (manual.focused) {
        code = manual.project ? [manual] : [];
        knowledge = manual.project ? [] : [manual];
      } else {
        const match = group.find(
          (x) =>
            x.project === manual.project &&
            x.path === manual.path &&
            x.key === manual.key &&
            x.line === manual.line,
        );
        if (match) match.manualPurpose = manual.manualPurpose;
        else group.unshift(manual);
      }
    }
  }
  const directNotes =
    /(?:查(?:阅|找|询|一下)?|检索|搜索|依据|根据|按照|从)(?:当前|本群|我们的|共享的|已授权的)?(?:知识库|笔记|手册)/.test(
      inquiry,
    );
  if (directNotes && !selected.length && !asksCode.test(inquiry)) {
    code = code.filter((row) => /\.(?:mdx?|txt|rst)$/i.test(row.path));
    if (!knowledge.length && !code.length)
      return {
        lookupIssue:
          "当前会话没有匹配到可读的知识原文，无法据此确认。可用 /wiki 查看已授权的条目。",
        references: [],
      };
  }
  const codeFirst =
    asksCode.test(inquiry) ||
    (!!targets.length && !directNotes && !!code.length);
  const about = new Map(projects.map((p) => [p.name, p.description]));
  if (
    !targets.length &&
    !directNotes &&
    (codeFirst || !knowledge.length) &&
    !/比较|分别|多个|哪些|所有|各自|各是|对比|跨仓/.test(inquiry)
  ) {
    const definitions = new Map();
    for (const row of code) {
      for (const match of row.excerpt.matchAll(
        /\b(?:const|let|var|class|func|function|def|fn|type)\s+([a-zA-Z_]\w{2,})\b/g,
      )) {
        if (!new RegExp("\\b" + match[1] + "\\b").test(inquiry)) continue;
        if (!definitions.has(match[1])) definitions.set(match[1], new Set());
        definitions.get(match[1]).add(row.project);
      }
    }
    for (const [symbol, names] of definitions) {
      if (names.size > 1)
        return {
          lookupIssue:
            "多个授权项目都定义了 " +
            symbol +
            "，请在问题里指定项目名。\n" +
            [...names].map((n) => n + " " + (about.get(n) || "")).join("\n"),
          references: [],
        };
    }
  }
  const primary = codeFirst ? code : knowledge;
  const secondary = primary === code ? knowledge : code;
  const hits = [...primary, ...secondary].slice(0, 4);
  const references = hits.map((h) => ({
    source: location(h),
    key: h.key,
    manualPurpose: h.manualPurpose,
    focused: h.focused,
    projectDescription:
      h.project && projects.length > 1
        ? about.get(h.project) || undefined
        : undefined,
    excerpt: h.excerpt,
  }));
  return {
    focusManual:
      references[0]?.manualPurpose &&
      !relative.test(inquiry) &&
      !/(刚才|上一|前面|比较|对比|继续|之前|结合|根据上文)/.test(inquiry)
        ? true
        : undefined,
    versions: selected.length ? selected : undefined,
    projectTargets:
      !selected.length && targets.length && code.length ? targets : undefined,
    priorQuestion:
      targets.length && before && !named.length ? before : undefined,
    projects: projects.length ? projects : undefined,
    manuals: !selected.length && books.length ? directory(books) : undefined,
    pages: index.length ? index : undefined,
    references,
    missing:
      !references.length && (asksCode.test(inquiry) || asksNotes.test(inquiry))
        ? "当前会话没有匹配到可读原文。不可假装已查阅。"
        : undefined,
  };
}
export function labelSources(answer, run) {
  if (
    !run.sources?.length ||
    !answer ||
    answer === "[silent]" ||
    answer.startsWith("<") ||
    run.state !== "done"
  )
    return answer;
  return (
    answer +
    "\n\n检索参考\n" +
    run.sources.map((x) => "· " + x.replace(/[<>!\r\n]/g, " ")).join("\n")
  );
}
export function modelContext(messages) {
  try {
    return JSON.parse(messages[0].content.split("\n").at(-1));
  } catch {
    return {};
  }
}
// Interpret a single simple conditional assignment without executing any project code.
export function branchEvidence(question, references) {
  if (
    !/为空|不为空|非空|为真|为假|真假|有值|没值|为空串|条件|取值|返回什么|如何赋值/.test(
      question,
    )
  )
    return;
  const choices = new Set();
  for (const ref of references || []) {
    if (!/\.[cm]?[jt]sx?#L\d+/.test(ref.source)) continue;
    for (const line of ref.excerpt.split("\n")) {
      const match =
        /^\s*(?:export\s+)?(?:const|let|var)\s+([a-z_]\w*)\s*=\s*([a-z_]\w*(?:\.[a-z_]\w*)*)\s*\?\s*([^:;?]+)\s*:\s*([^:;?]+?)\s*;\s*$/i.exec(
          line,
        );
      if (!match) continue;
      const [, name, condition, yes, no] = match;
      const key = condition.split(".").at(-1);
      if (!new RegExp("\\b" + key + "\\b").test(question)) continue;
      const parts = [yes, no].map((v) => v.trim().split(/\s*\|\|\s*/));
      if (
        parts.some(
          (v) =>
            v.length > 2 ||
            v.some(
              (x) => !/^(?:[a-z_]\w*(?:\.[a-z_]\w*)*|-?\d+|""|'')$/i.test(x),
            ),
        )
      )
        continue;
      const arm = ([a, b]) =>
        b
          ? "优先取 `" + a + "`，若其为假值则取 `" + b + "`"
          : /^(?:""|'')$/.test(a)
            ? "取空字符串"
            : "取 `" + a + "`";
      choices.add(
        "`" +
          name +
          "` 由 `" +
          condition +
          "` 决定。\n- 条件为假值（含空字符串、null 和 undefined）时，" +
          arm(parts[1]) +
          "。\n- 条件为真值时，" +
          arm(parts[0]) +
          "。",
      );
    }
  }
  if (choices.size === 1) return [...choices][0];
}
