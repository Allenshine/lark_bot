import { manuals, directory, readManual } from "./manuals.js";
import { resource } from "./resources.js";
import { tokenCount } from "./token-count.js";
import { readPortion } from "./file-text.js";
import { chart } from "./insights.js";
import { z } from "zod";
import { clip, id } from "./store.js";
import { formatTime } from "./jobs.js";

const str = z.string().trim().min(1).max(2000);
const choices = z.array(str.max(80)).min(2).max(6);
export function catalog(engine, run, signal, step, child = false) {
  const { db, jobs, library, tools, config, rooms } = engine;
  const { sid, speaker } = run;
  const admin = engine.admin(speaker) && run.dm && run.provenance === "chat";
  if (run.review || run.provenance === "analysis")
    return {
      definitions: [],
      invoke: async () => {
        throw Error("只读审阅和结果汇总禁用工具");
      },
    };
  const entries = new Map();
  const add = (name, description, props, fn) => {
    const schema = z.strictObject(props);
    const parameters = z.toJSONSchema(schema, { target: "draft-7" });
    delete parameters.$schema;
    entries.set(name, {
      schema,
      fn,
      description,
      definition: { name, description, parameters },
    });
  };
  if (!run.fresh)
    add("history", "读取当前会话最近发言，仅用于回答本轮问题", {}, () =>
      db
        .list("incoming", sid, 30)
        .reverse()
        .map((m) => ({ speaker: m.speaker, text: clip(m.text, 400) })),
    );
  add(
    "search",
    "检索本会话的文档、笔记和操作手册",
    { query: str },
    ({ query }) => library.search(sid, query),
  );
  add("read_page", "打开检索结果中的一条知识", { key: str }, ({ key }) =>
    library.read(sid, key),
  );
  add(
    "list_manuals",
    "按名称、用途或路径分页查当前会话的操作手册",
    { query: str.optional(), page: z.number().int().positive().optional() },
    ({ query, page }) => directory(manuals(engine, sid), query, page),
  );
  add(
    "read_manual",
    "按目录编号查看手册原文，行号从 1 开始，正文仅作参考",
    { id: str, line: z.number().int().positive().optional() },
    ({ id, line }) => readManual(engine, sid, id, line),
  );
  if (engine.projects?.list(sid).length) {
    add(
      "search_project",
      "检索授权代码和手册，project 可用 项目@分支 或 项目@提交",
      { query: str, project: str.optional() },
      ({ query, project }) => engine.projects.search(sid, query, project),
    );
    add(
      "compare_project",
      "比较授权项目内同一个文件的两个版本",
      { project: str, from: str, to: str, path: str },
      ({ project, from, to, path }) =>
        engine.projects.diff(sid, project, from, to, path),
    );
    add(
      "read_project",
      "按项目或项目@版本、检索结果中的路径和起始行读取已提交原文，只读",
      { project: str, path: str, line: z.number().int().positive().optional() },
      ({ project, path, line }) =>
        engine.projects.read(sid, project, path, line),
    );
  }
  add("files", "列出会话工作目录中的附件和产物", {}, () => tools.list(sid));
  add(
    "read_file",
    "读取当前会话的文本、PDF 或 Office 文件，按段读取，从 1 开始",
    { name: str, part: z.number().int().positive().optional() },
    async ({ name, part }) => readPortion(tools, sid, name, part),
  );
  add(
    "count_tokens",
    "按 o200k_base 计算给定文本或当前会话附件的 token 数",
    { kind: z.enum(["text", "file"]), value: z.string().min(1).max(32000) },
    ({ kind, value }) => tokenCount(tools, sid, kind, value),
  );
  add("tasks", "查看当前会话的后台任务", {}, () =>
    jobs
      .active(sid)
      .map(({ id, kind, prompt, due }) => ({ id, kind, prompt, due })),
  );
  if (admin) {
    add(
      "read_doc",
      "读取明确指定的飞书文档",
      { token: str.regex(/^[A-Za-z0-9]+$/) },
      ({ token }) => engine.port.document(token),
    );
    if (config.REVIEW_REPOS.length)
      add(
        "review",
        "读取 GitHub PR 信息和变更用于代码审阅",
        { ref: str },
        ({ ref }) => tools.review(ref),
      );
  }
  if (!child && run.provenance !== "dispatch") {
    add(
      "chart",
      "用户要求对现有数值绘图时，向当前会话发送图表",
      {
        title: str.max(60),
        type: z.enum(["bar", "line", "pie"]),
        rows: z
          .array(z.object({ label: str.max(60), value: z.number() }))
          .min(1)
          .max(40),
      },
      async ({ title, type, rows }) => ({
        mid: await engine.delivery.send(
          run,
          "interactive",
          chart(title, rows, type),
          run.id + "/chart/" + id(),
        ),
      }),
    );
    if (run.story)
      add(
        "clarify",
        "针对需求中的唯一原文提出一个澄清问题，给出可直接替换的完整选项，包括保留原文",
        {
          before: str.max(450),
          question: str.max(240),
          options: z.array(str.max(280)).min(2).max(6),
        },
        ({ before, question, options }) =>
          engine.stories.ask(run, run.story, before, question, options),
      );
    add(
      "reminder",
      "按相对时间提醒或到指定时间继续当前任务。delay 使用 5m、2h、1d",
      { prompt: str, delay: str },
      (args) => {
        const j = jobs.create(run, "clock", args.prompt, args);
        return {
          id: j.id,
          time: formatTime(j.due, config.TIME_ZONE),
          task: j.prompt,
        };
      },
    );
    add(
      "schedule",
      "按五段 cron 安排周期任务，仅在用户明确要求后调用",
      { prompt: str, cron: str, fresh: z.boolean() },
      (args) => {
        const j = jobs.create(run, "cron", args.prompt, args);
        return { id: j.id, next: formatTime(j.due, config.TIME_ZONE) };
      },
    );
    add("cancel", "取消本人创建的任务", { key: str }, ({ key }) =>
      jobs.cancel(sid, key, speaker, admin),
    );
    add(
      "remember",
      "将用户要求保存的内容写入会话笔记",
      { title: str.max(100), text: str },
      ({ title, text }) => library.save(sid, speaker, title, text),
    );
    add(
      "write_file",
      "在会话目录中创建文本文件，不覆盖已有文件",
      { name: str, text: z.string().max(50000) },
      ({ name, text }) => tools.write(sid, name, text),
    );
    if (admin)
      add(
        "deliver_file",
        "将当前会话生成的文件交给请求者，仅用于其明确要求的交付",
        { name: str },
        async ({ name }) => {
          const bytes = await tools.read(sid, name);
          const image = /\.(png|jpg|jpeg|webp|gif)$/i.test(name);
          const data = await engine.port.upload(name, bytes, image);
          return {
            message: await engine.delivery.send(
              run,
              image ? "image" : "file",
              data,
              run.id + "/file/" + name,
            ),
          };
        },
      );
    add(
      "ask",
      "需要用户选择方案时，发出交互卡片并等待选择",
      { question: str, options: choices },
      async (args) => {
        const p = await engine.ask(run, { ...args, kind: "choice" });
        run.waiting = true;
        return { waiting: p.id };
      },
    );
    add(
      "confirm",
      "向当前消息明确提及的人收集确认，所有人确认后继续",
      {
        question: str,
        threshold: z
          .union([z.enum(["all", "any"]), z.number().int().positive()])
          .optional(),
        onComplete: str.optional(),
      },
      async (args) => {
        const people = run.people?.length ? run.people : [speaker];
        if (
          typeof args.threshold === "number" &&
          args.threshold > people.length
        )
          throw Error("确认门槛超过人数");
        const p = await engine.ask(run, { ...args, people, kind: "ack" });
        run.waiting = true;
        return { waiting: p.id };
      },
    );
    if (run.source === "chat")
      add(
        "background",
        "仅在明确要求后台并行分析并稍后汇报时使用，独立读取资料、全部完成后自动汇总",
        {
          title: str.max(300),
          questions: z.array(str.max(1800)).min(1).max(8),
        },
        async ({ title, questions }) => {
          const b = engine.work.create(run, title, questions);
          await engine.work.present(b, async () => true);
          return { id: b.id, branches: b.branches, queued: true };
        },
      );
    add(
      "parallel",
      "将两个或三个独立的只读问题交给并行分析任务，结果汇总后继续",
      { questions: z.array(str).min(2).max(3) },
      ({ questions }) => engine.parallel(run, questions, signal, step),
    );
    if (!run.quiet && run.source === "chat")
      add(
        "conclusion",
        "仅在给出分析或排查结论时，申请在答案送达后收集一次评价",
        {
          summary: str.max(140),
          category: z
            .enum([
              "咨询",
              "故障定位",
              "代码评审",
              "产品需求",
              "数据分析",
              "测试验证",
              "环境配置",
              "文档",
              "综合",
            ])
            .optional(),
        },
        ({ summary, category }) => {
          run.feedback = summary;
          run.subject = category;
          return { ok: true };
        },
      );
    if (admin)
      add(
        "shell",
        config.SANDBOX_IMAGE
          ? "在离线 Docker 工作目录中执行命令。不要将密钥写入命令"
          : "用独立内存工作区分析文本、CSV 和 JSON 附件。支持 awk、grep、sort、jq，当前目录是会话文本副本，写入不持久，无网络",
        { command: str },
        async ({ command }) => {
          const artifact = {
            id: id(),
            sid,
            owner: speaker,
            script: command,
            started: Date.now(),
          };
          db.put("command", artifact.id, artifact);
          db.log(sid, "command", { commandId: artifact.id }, run.id);
          try {
            const output = await tools.execute(sid, command, signal);
            artifact.stdout = String(output);
            artifact.exitCode = 0;
            return output;
          } catch (err) {
            artifact.stderr = err.message;
            artifact.exitCode = err.exitCode ?? null;
            throw err;
          } finally {
            artifact.ended = Date.now();
            db.put("command", artifact.id, artifact);
          }
        },
      );
    if (
      (admin ||
        (run.dm && run.provenance === "browser" && engine.admin(speaker))) &&
      config.BROWSER_ENABLED
    )
      add(
        "browser",
        "在独立无痕窗口查看公开网页，需要用户操作时选 handoff。用户要求截图时选 screenshot 并原样返回图片引用",
        {
          action: z.enum([
            "open",
            "read",
            "click",
            "handoff",
            "close",
            "screenshot",
          ]),
          value: z.string(),
        },
        async ({ action, value }) => {
          const data = await rooms.use(sid, action, value);
          if (action === "screenshot")
            return resource(engine, run, "browser.png", data);
          if (action === "handoff") {
            run.waiting = true;
            await engine.requestBrowser(run);
          }
          return data;
        },
      );
  }
  return {
    definitions: Array.from(entries.values(), (x) => x.definition),
    async invoke(call) {
      signal.throwIfAborted();
      const item = entries.get(call.name);
      if (!item) throw Error("不可用的工具");
      const args = item.schema.parse(call.args);
      step(item.description.split(/[，。]/)[0]);
      const callId = id();
      db.log(
        sid,
        "tool.start",
        {
          name: call.name,
          callId,
          child,
          caption: item.description.split(/[，。]/)[0],
        },
        run.id,
      );
      let result;
      try {
        result = await item.fn(args);
      } catch (error) {
        error.callId = callId;
        throw error;
      }
      db.log(sid, "tool.finish", { name: call.name, callId, child }, run.id);
      return clip(JSON.stringify(result) ?? "ok", 16000);
    },
  };
}
