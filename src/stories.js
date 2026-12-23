import { clip, id, now, uid } from "./store.js";
import { previewRevision, updateRuns } from "./revisions.js";

function sameScope(record, sid) {
  if (!record || record.sid !== sid) throw Error("当前会话没有此需求");
  return record;
}
function owner(story, user) {
  if (story.owner !== user) throw Error("仅需求负责人可执行此操作");
}
function editable(story) {
  if (story.state === "applied")
    throw Error("本轮修改已经合并，请先发起新一轮");
}
function validateQuestion(text, choices) {
  if (
    !text?.trim() ||
    text.length > 240 ||
    choices.length < 2 ||
    choices.length > 6 ||
    choices.some((o) => !o.trim() || o.length > 280 || /[\n\r]/.test(o)) ||
    new Set(choices).size !== choices.length
  )
    throw Error("请写明问题和 2 到 6 个不同的单行方案，每项至多 280 字");
}

export class Stories {
  constructor(engine) {
    this.engine = engine;
    this.db = engine.db;
    this.busy = new Set();
  }
  get(sid, key) {
    return sameScope(this.db.get("story", key || ""), sid);
  }
  store(row, actor, action) {
    row.version++;
    row.updated = now();
    this.db.put("story", row.id, row);
    this.db.put("storyEvent", uid(), {
      sid: row.sid,
      key: row.id,
      version: row.version,
      actor,
      action,
      at: row.updated,
    });
    this.db.log(row.sid, "story." + action, {
      story: row.id,
      version: row.version,
      actor,
    });
    return row;
  }
  source(sid, key) {
    const page = this.engine.library.read(sid, key);
    if (page.sid !== sid || !["note", "doc"].includes(page.kind))
      throw Error("请选择本会话中的笔记或飞书文档");
    return page;
  }
  create(target, key) {
    const page = this.source(target.sid, key);
    if (page.origin && (!target.dm || !this.engine.admin(target.speaker)))
      throw Error("关联云文档请使用管理员私聊");
    if (
      !page.origin &&
      page.speaker !== target.speaker &&
      !this.engine.admin(target.speaker)
    )
      throw Error("请使用自己创建的需求笔记");
    const story = {
      id: id(),
      sid: target.sid,
      owner: target.speaker,
      page: key,
      name: page.name,
      state: "draft",
      version: 0,
      round: 1,
      questions: [],
      context: [],
      links: [],
      created: now(),
      base: page.text,
      origin: page.origin,
      baseVersion: page.version,
    };
    return this.store(story, target.speaker, "created");
  }
  context(input, key, kind, text) {
    const story = this.get(input.sid, key);
    editable(story);
    if (
      !text?.trim() ||
      text.length > 8000 ||
      !["meeting", "issue", "link"].includes(kind)
    )
      throw Error("请指定会议纪要、问题或链接");
    if (kind === "link") {
      owner(story, input.speaker);
      const url = new URL(text);
      if (url.protocol !== "https:" || url.username || url.password)
        throw Error("请使用 HTTPS 链接");
      if (!story.links.includes(url.href)) story.links.push(url.href);
    } else
      story.context.push({
        id: id(),
        kind,
        content: text,
        author: input.speaker,
        at: now(),
      });
    return this.store(story, input.speaker, kind);
  }
  async ask(target, key, before, question, options) {
    const story = this.get(target.sid, key);
    owner(story, target.speaker);
    editable(story);
    validateQuestion(question, options);
    if (
      !before?.trim() ||
      before.length > 450 ||
      !story.base.includes(before) ||
      story.base.indexOf(before) !== story.base.lastIndexOf(before)
    )
      throw Error("请引用需求中唯一出现的一段原文");
    if (
      story.questions.length >= 30 ||
      story.questions.some((q) => q.before === before)
    )
      throw Error("同一段仅可提问一次，每轮最多 30 个问题");
    const row = {
      id: id(),
      before,
      question,
      options,
      created: now(),
      choice: null,
    };
    const panel = await this.engine.ask(target, {
      kind: "clarify",
      question,
      options,
      story: key,
      issue: row.id,
      before,
    });
    const current = this.get(target.sid, key);
    if (current.version !== story.version)
      throw Error("需求已更新，请重新发起问题");
    row.panel = panel.id;
    story.questions.push(row);
    story.state = "pending";
    this.store(story, target.speaker, "question");
    return { question: row.id, card: panel.id };
  }
  decide(panel, who, n) {
    const story = this.get(panel.sid, panel.story);
    if (
      story.owner !== who ||
      story.state === "applied" ||
      this.busy.has(story.id)
    )
      return false;
    const row = story.questions.find((q) => q.panel === panel.id);
    if (!row || !row.options[n] || row.choice === n) return false;
    row.choice = n;
    row.by = who;
    row.decided = now();
    story.state = story.questions.every((q) => q.choice != null)
      ? "ready"
      : "pending";
    this.store(story, who, "answered");
    panel.votes[who] = n;
    panel.choice = n;
    return true;
  }
  async sourceContent(story) {
    const page = this.source(story.sid, story.page);
    if (story.origin) return this.engine.port.blocks(story.origin);
    return {
      revision: page.version,
      blocks: page.text.split("\n").map((text, id) => ({ text, id })),
    };
  }
  async plan(target, key) {
    const story = this.get(target.sid, key);
    owner(story, target.speaker);
    if (story.origin && (!target.dm || !this.engine.admin(target.speaker)))
      throw Error("需要管理员私聊");
    const input = await this.sourceContent(story);
    return { story, input, plan: previewRevision(story, input) };
  }
  async apply(target, key, digest) {
    if (this.busy.has(key)) throw Error("当前需求正在合并");
    this.busy.add(key);
    try {
      const { story, input, plan } = await this.plan(target, key);
      editable(story);
      if (!story.questions.length || plan.open)
        throw Error("请先回答全部澄清问题");
      if (plan.conflicts.length) throw Error("原文已变化，请先解决冲突");
      if (
        plan.digest !== digest ||
        this.get(target.sid, key).version !== story.version
      )
        throw Error("预览已过期，请查看最新预览");
      const current = this.source(story.sid, story.page);
      if (story.origin) {
        const changes = plan.changes.map((c) => ({
          block_id: c.id,
          update_text_elements: {
            elements: updateRuns(
              input.blocks.find((b) => b.id === c.id).elements,
              c.replacements,
            ),
          },
        }));
        if (changes.length)
          await this.engine.port.patchBlocks(
            story.origin,
            input.revision,
            changes,
            story.id + "-" + digest,
          );
      } else if (plan.changes.length) {
        if (current.version !== input.revision)
          throw Error("笔记已被修改，请重新预览");
        const text = plan.result.map((v) => v.text).join("\n");
        if (text.length > 80000) throw Error("预览文本过长");
        this.engine.library.save(
          story.sid,
          current.speaker,
          current.name,
          text,
          current.kind,
        );
      }
      story.state = "applied";
      story.mergedAt = now();
      story.receipt = {
        digest,
        revision: input.revision,
        count: plan.changes.length,
      };
      this.store(story, target.speaker, "applied");
      for (const q of story.questions) {
        const p = this.db.get("panel", q.panel);
        if (!p) continue;
        p.state = "done";
        this.db.put("panel", p.id, p);
        await this.engine.delivery.update(p, []);
      }
      if (story.origin)
        await this.engine.delivery.soft(story.sid, async () => {
          const text = await this.engine.port.document(story.origin);
          this.engine.library.save(
            story.sid,
            current.speaker,
            current.name,
            text,
            "doc",
            story.origin,
          );
        });
      return story.receipt;
    } finally {
      this.busy.delete(key);
    }
  }
  again(input, key) {
    const story = this.get(input.sid, key);
    owner(story, input.speaker);
    if (this.busy.has(key)) throw Error("合并中，稍后再试");
    this.db.put("storyArchive", key + "/" + story.round, story);
    const page = this.source(input.sid, story.page);
    Object.assign(story, {
      base: page.text,
      baseVersion: page.version,
      questions: [],
      state: "draft",
      round: story.round + 1,
      receipt: null,
      mergedAt: null,
    });
    return this.store(story, input.speaker, "new_round");
  }
  async command(m, arg, reply) {
    const [head, ...parts] = arg.split("|").map((s) => s.trim());
    const [cmd, key] = head.split(/\s+/);
    const { sid } = m;
    if (!cmd || cmd === "list")
      return reply(
        this.db
          .list("story", sid, 30)
          .map((s) => s.id + " · " + s.name + " · " + s.state)
          .join("\n") || "发送 /story new 笔记编号 建立需求",
      );
    if (cmd === "new") {
      const story = this.create(m, key);
      return reply(
        "已建立需求 **" +
          story.name +
          "**\n编号 `" +
          story.id +
          "`\n发送 `/story analyze " +
          story.id +
          "` 开始分析。",
      );
    }
    if (cmd === "find")
      return reply(
        this.db
          .list("story", sid)
          .filter((s) => s.links.includes(key))
          .map((s) => s.id + " " + s.name)
          .join("\n") || "没有关联需求",
      );
    if (["meeting", "issue", "link"].includes(cmd)) {
      this.context(m, key, cmd, parts.join("|"));
      return reply("已补充到需求 " + key);
    }
    const s = this.get(sid, key);
    if (cmd === "ask") {
      const [before, question, ...options] = parts;
      await this.ask(m, key, before, question, options);
      return true;
    }
    if (cmd === "show")
      return reply(
        "**" +
          s.name +
          "** · 第 " +
          s.round +
          " 轮\n" +
          s.context.map((v) => v.content).join("\n") +
          "\n" +
          s.questions
            .map((q) => q.question + " → " + (q.options[q.choice] || "待决定"))
            .join("\n"),
      );
    if (cmd === "again")
      return reply("已开始第 " + this.again(m, key).round + " 轮");
    if (cmd === "analyze") {
      owner(s, m.speaker);
      editable(s);
      m.story = key;
      m.material = {
        title: s.name,
        document: clip(s.base, 16000),
        notes: s.context.slice(-8),
        prior: s.questions,
      };
      m.text =
        "检查需求中的歧义与缺失条件。只使用 clarify 工具提出有依据的澄清问题。引用精确原文并提供可直接替换的方案，包含保留原文的选项。若无问题，请说明结论。";
      return false;
    }
    if (cmd === "preview") {
      const { plan } = await this.plan(m, key);
      const lines = [
        s.name + " · 待确认 " + plan.open + " · 冲突 " + plan.conflicts.length,
      ];
      for (const c of plan.changes)
        lines.push("原文　" + clip(c.from, 500) + "\n改为　" + clip(c.to, 500));
      for (const c of plan.conflicts) lines.push(c.reason + "　" + c.before);
      if (!plan.open && !plan.conflicts.length && s.questions.length)
        lines.push(
          "确认合并请发送 `/story apply " + key + " " + plan.digest + "`",
        );
      return reply(lines.join("\n\n"));
    }
    if (cmd === "apply") {
      const receipt = await this.apply(m, key, head.split(/\s+/)[2]);
      return reply("已合并 " + receipt.count + " 处修改");
    }
    throw Error(
      "使用 /story list、new、show、meeting、issue、ask、analyze、preview、apply、again",
    );
  }
}
