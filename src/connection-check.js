import { hash, id, now } from "./store.js";
import { card } from "./cards.js";
import { nonce } from "./message.js";

const duration = 30 * 60000;
const labels = {
  message: "收到用户消息",
  mention: "群内 @",
  topic: "话题入站",
  reply: "正文发送",
  replyInThread: "话题内回复",
  model: "模型有用量且回答送达",
  card: "发送卡片",
  click: "收到有效按钮回调",
  refresh: "更新卡片",
  emoji: "添加表情",
  picture: "读取图片",
  direct: "私聊验收卡发送",
  check: "验收卡点击完成",
};

function kind(input) {
  return input.dm ? "private" : input.root ? "topic" : "group";
}
function view(item) {
  const done = !!item.clicked;
  const elements = [
    {
      tag: "markdown",
      content: done
        ? item.sid
          ? "按钮已回传。请在" +
            (item.dm
              ? "本私聊直接"
              : item.root
                ? "本话题 @包工头 "
                : "本群 @包工头 ") +
            "提问「7 加 8 是多少？」并核对回答。"
          : "私聊按钮回传成功。可在群里 @包工头 发送 /验收。"
        : "这是一张连通性测试卡。点击下方按钮，检查操作能否回到机器人并更新原卡片。",
    },
  ];
  if (!done)
    elements.push({
      tag: "button",
      type: "primary_filled",
      width: "fill",
      text: { tag: "plain_text", content: "验证按钮回调" },
      behaviors: [
        { type: "callback", value: { ref: item.id, key: "connect-test" } },
      ],
    });
  elements.push(
    { tag: "hr" },
    {
      tag: "markdown",
      content:
        "仅发起人可以操作 · " + (done ? "已完成按钮检查" : "30 分钟内有效"),
    },
  );
  return card(
    done ? "包工头 · 回调正常" : "包工头 · 连接检查",
    done ? "green" : "blue",
    elements,
  );
}

export class ConnectionCheck {
  constructor(engine) {
    this.e = engine;
    this.db = engine.db;
    this.started = now();
    this.scope = hash(engine.config.FEISHU_APP_ID || "playground").slice(0, 20);
    this.pending = null;
    this.trials = new Map();
  }
  // A trial belongs to this process and a single card, not the union of all events.
  reset(sid) {
    for (const [kind, row] of this.trials)
      if (row.sid === sid) this.trials.delete(kind);
  }
  progress() {
    return Object.fromEntries(
      [...this.trials].map(([name, row]) => [
        name,
        row.answered
          ? "answered"
          : row.expires <= now()
            ? "expired"
            : row.clicked
              ? "clicked"
              : "sent",
      ]),
    );
  }
  bind(input) {
    const row = this.trials.get(kind(input));
    if (
      !row?.clicked ||
      row.answered ||
      row.expires <= now() ||
      row.sid !== input.sid ||
      row.owner !== input.speaker ||
      (!input.dm && !input.mentioned) ||
      input.source !== "chat" ||
      !input.text ||
      input.time < row.clicked - 1500
    )
      return;
    input.trial = row.id;
  }
  answer(input, run) {
    const row = this.trials.get(kind(input));
    if (
      !row?.clicked ||
      row.answered ||
      row.id !== input.trial ||
      row.expires <= now() ||
      row.owner !== run.speaker ||
      row.sid !== run.sid ||
      run.source !== "chat" ||
      run.state !== "done" ||
      !run.tokens ||
      !run.answerIds?.length ||
      run.keys.length !== 1 ||
      run.keys[0] !== input.key
    )
      return;
    if (
      run.answerIds.some((mid) => this.db.get("out", mid)?.type === "post") &&
      run.answerIds.every((mid) => this.db.get("out", mid)?.sid === row.sid)
    )
      row.answered = now();
  }
  mark(key) {
    if (!Object.hasOwn(labels, key)) throw Error("未知检查项");
    this.db.put(
      "evidence",
      this.scope + ":" + key,
      { when: now(), key },
      this.scope,
    );
  }
  snapshot() {
    const { config, port } = this.e;
    const checks = this.db.list("evidence", this.scope);
    return {
      mode: config.demo ? "demo" : "live",
      boot: this.started,
      trials: this.progress(),
      identity: !config.demo && !!port.bot,
      connection: config.demo
        ? "demo"
        : port.socket?.getConnectionStatus?.().state || "starting",
      checks: Object.entries(labels).map(([key, name]) => {
        const when = checks.find((x) => x.key === key)?.when || 0;
        return { key, name, when: when || null, current: when >= this.started };
      }),
    };
  }
  async selfTest() {
    const { config, port } = this.e;
    const [user] = config.ADMIN_IDS;
    if (
      config.demo ||
      config.ADMIN_IDS.length !== 1 ||
      !this.e.admin(user) ||
      !port.bot ||
      port.socket?.getConnectionStatus?.().state !== "connected"
    )
      throw Error("需要已连接的专用应用和唯一的初始管理员");
    if (this.pending) return this.pending;
    this.pending = this.direct(user);
    try {
      return await this.pending;
    } finally {
      this.pending = null;
    }
  }
  async direct(user) {
    const key = this.scope + ":" + hash(user);
    let row = this.db.get("connectionProbe", key);
    const last = this.db.get("probe", row?.id || "");
    if (last && last.expires > now())
      return { sent: true, duplicate: true, clicked: !!last.clicked };
    if (!row || row.expires <= now()) {
      const at = now();
      row = {
        id: id(),
        expires: at + duration,
        started: at,
        owner: user,
        scope: this.scope,
      };
      this.db.put("connectionProbe", key, row);
    }
    if (now() - row.started > 240000)
      throw Error("上次发送结果不确定，请核对私聊后等待窗口结束");
    const result = await this.e.port.privateCheck(
      user,
      view(row),
      nonce(row.id, 0),
    );
    const entry = {
      ...row,
      mid: result.message_id,
      chat: result.chat_id,
      sid: result.chat_id,
      dm: true,
      root: "",
    };
    this.db.put("probe", row.id, entry);
    this.trials.set("private", entry);
    this.mark("direct");
    this.mark("card");
    return { sent: true, duplicate: false, clicked: false };
  }
  async chatTest(input) {
    const uid = hash("proof/" + input.key).slice(0, 24);
    if (this.db.get("probe", uid)) return true;
    const row = {
      id: uid,
      chat: input.chat,
      sid: input.sid,
      root: input.root,
      dm: input.dm,
      owner: input.speaker,
      scope: this.scope,
      expires: now() + duration,
    };
    row.mid = await this.e.delivery.send(
      input,
      "interactive",
      view(row),
      input.key,
    );
    this.db.put("probe", uid, row);
    if (
      (input.dm || input.mentioned) &&
      this.e.config.ADMIN_IDS.includes(input.speaker)
    )
      this.trials.set(kind(input), row);
    return true;
  }
  async press({ ref, who, mid, chat }) {
    const row = this.db.get("probe", ref);
    if (
      !row ||
      row.clicked ||
      row.mid !== mid ||
      row.chat !== chat ||
      row.owner !== who ||
      row.expires <= now() ||
      row.scope !== this.scope
    )
      return false;
    this.mark("click");
    row.clicked = now();
    await this.e.port.patch(mid, view(row));
    this.db.put("probe", row.id, row);
    this.mark("refresh");
    this.mark("check");
    const trial = this.trials.get(kind(row));
    if (trial?.id === row.id) trial.clicked = now();
    return true;
  }
}
