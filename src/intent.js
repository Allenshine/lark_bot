import { hash } from "./store.js";

const hints = {
  history:
    /聊天记录|群聊|刚才|之前|上次|最近.{0,4}消息|前面|回顾|history|prior messages/i,
  search: /资料|知识|笔记|手册|查找|检索|搜[索一下]|知识库|search|look up/i,
  search_project: /查代码|仓库|源码|项目文件|代码库|repo|source code/i,
  read_project: /查代码|仓库|源码|项目文件|代码库|repo|source code/i,
  read_page: /知识|笔记|手册|文档|查阅|页面|page/i,
  files: /附件|文件|目录|表格|列表|csv|file|list/i,
  read_file: /附件|文件|表格|读取|csv|\b(?:files?|read)\b/i,
  count_tokens: /token|词元|分词数/i,
  tasks: /提醒|任务|定时|计划|job|schedule|task/i,
  read_doc: /飞书文档|读取.{0,5}文档|docx\/|document/i,
  review: /审查|审阅|审一下|review|pull request|github\.com\/\S+\/pull/i,
  chart: /绘制|做[个张].*图|图表|柱状图|折线图|饼图|chart|plot/i,
  clarify: /澄清|需求|提问|clarif/i,
  reminder: /提醒|稍后通知|remind/i,
  schedule: /定时|每天|每周|每月|周期|工作日|schedule|cron/i,
  cancel: /取消|终止|停止|cancel/i,
  remember: /记住|保存.{0,4}笔记|记下来|新增笔记|remember/i,
  write_file:
    /生成.{0,12}(文件|报告|表格)|导出|新建|保存.{0,8}(文件|为)|create a file|write/i,
  deliver_file: /发送.{0,10}文件|交付|导出|发给我|send me|export/i,
  ask: /选择卡|确认卡|选项|问我|让我选|给我选|请提问|choice|ask me/i,
  confirm: /确认卡|收集确认|会签|请.{0,15}确认|发.{0,8}确认|acknowledg/i,
  background: /后台分析|后台.{0,8}并行|background/i,
  parallel: /并行|同时分析|并发|分头|parallel/i,
  conclusion: /排查|根因|归因|故障|诊断|调查|诊断结论|troubleshoot|diagnos/i,
  shell: /执行.{0,6}命令|shell|运行脚本|筛选.{0,10}文件|awk|grep/i,
  browser: /浏览器|查看网页|打开网页|访问网址|browser/i,
};

export function smallLocalModel(name) {
  return /^qwen[0-9.]+(?:-[\w-]+)?:(?:0\.\d+|[12](?:\.\d+)?)b\b/i.test(name);
}

export function relevantFunctions(run, messages, catalog) {
  const index = messages.findLastIndex((x) => x.role === "user");
  if (index < 0 || run.review) return [];
  const previous = messages.slice(index + 1).filter((x) => x.role === "tool");
  if (previous.length >= 3) return [];
  let prompt = run.title || "";
  try {
    prompt = JSON.parse(messages[index].content).request || prompt;
  } catch {}
  const requested = prompt.split(/\n|[：:](?=\S{10,})/u)[0].slice(0, 320);
  const names = new Set();
  if (run.story) names.add("clarify");
  if (run.provenance === "worker" || run.provenance === "analysis") return [];
  if (run.source === "callback" || run.source === "reaction") return [];
  for (const [name, match] of Object.entries(hints)) {
    if (match.test(requested)) names.add(name);
  }
  if (names.has("search")) names.add("read_page");
  if (names.has("confirm") && names.has("ask")) {
    if (requested.includes("选项")) names.delete("confirm");
    else if (run.people?.length) names.delete("ask");
  }
  for (const m of messages.slice(index + 1))
    for (const c of m.tool_calls || []) names.delete(c.function.name);
  return catalog.filter((x) => names.has(x.name));
}
export function explicitChoice(raw) {
  if (raw.length > 500 || /[\n<>]/.test(raw)) return;
  const match =
    /^(?:请|麻烦)?(?:你)?(?:帮我|给我)?(?:发(?:起|送)?|创建|出)(?:一个|一张|个|张)?(?:选择|确认|选项)卡(?:片)?[，,。：:\s]*(?:询问我|问我)?(.+?)[，,。；;\s]+选项(?:是|为|有|分别为)?[：:\s]*(.+?)\s*[。！!]?$/u.exec(
      raw.trim(),
    );
  if (!match) return;
  const question = match[1].trim();
  const options = match[2]
    .split(/[、|，,]|或者|或是|还是|和/u)
    .map((x) => x.trim());
  if (
    !question ||
    question.length > 180 ||
    options.length < 2 ||
    options.length > 6 ||
    options.some((x) => !x || x.length > 60) ||
    new Set(options).size !== options.length
  )
    return;
  return { question, options };
}
export async function offerChoice(engine, input, run) {
  if (
    run.provenance !== "chat" ||
    input.parent ||
    input.files?.length ||
    input.story
  )
    return;
  const details = explicitChoice(input.text);
  if (!details) return;
  const key = hash("choice/" + (input.deliveryKey || input.key)).slice(0, 24);
  if (!engine.db.get("panel", key))
    await engine.ask(run, { kind: "choice", id: key, ...details });
  run.waiting = true;
  return "";
}
