import { boardAction } from "./task-board.js";
import {
  confirmDispatch,
  runDispatched,
  reconcileDispatch,
} from "./dispatch.js";
import { changeView } from "./run-card.js";
import { updateAccount } from "./account.js";
import { recordRating } from "./feedback.js";
import { ConnectionCheck } from "./connection-check.js";
import { forgetGrants, forgetOwner } from "./knowledge-grants.js";
import { executionKey, address, clean, clip, id, now, uid } from "./store.js";
import { allow, inbound } from "./message.js";
import { Cluster } from "./cluster.js";
import { Models } from "./models.js";
import { Jobs, wake } from "./jobs.js";
import { Rooms } from "./browser.js";
import { Tools } from "./tools.js";
import { Handbook } from "./handbook.js";
import { Stories } from "./stories.js";
import { Projects } from "./projects.js";
import { Library } from "./library.js";
import { Databases } from "./databases.js";
import { ChatDirectory } from "./chat-directory.js";
import { WorkStreams } from "./work-streams.js";
import { Runtime } from "./runtime.js";
import { Delivery } from "./delivery.js";
import { WelcomeDesk } from "./welcome.js";
import { restoreInterrupted } from "./checkpoint.js";
import { acceptSeat, completion, markVote } from "./decisions.js";
import { updatePicker } from "./plans.js";
import { command } from "./commands.js";

export class Engine {
  constructor(config, db, port, models = new Models(config)) {
    this.config = config;
    this.db = db;
    this.port = port;
    this.models = new Cluster(db, config, models);
    this.tools = new Tools(config);
    this.rooms = new Rooms(config);
    this.library = new Library(db);
    this.projects = new Projects(db);
    this.stories = new Stories(this);
    this.handbook = new Handbook(this);
    this.jobs = new Jobs(config, db, port, this.tools);
    this.checks = new ConnectionCheck(this);
    this.delivery = new Delivery(db, port, this.checks);
    this.runtime = new Runtime(this);
    this.work = new WorkStreams(this);
    this.welcome = new WelcomeDesk(this);
    this.directory = new ChatDirectory(this);
    this.databases = new Databases(this);
    this.pending = new Map();
    this.clearing = new Set();
    this.handlers = new Map();
    this.emoji = new Map();
    this.timers = [];
    this.background = new Set();
    this.stopped = false;
    // Rotating the configured owner must not leave the previous owner privileged.
    for (const user of db.get("policy", "configuredAdmins", []))
      if (!config.ADMIN_IDS.includes(user)) {
        forgetOwner(db, user);
        db.delete("admin", user);
      }
    for (const user of config.ADMIN_IDS) db.put("admin", user, user);
    db.put("policy", "configuredAdmins", config.ADMIN_IDS);
  }
  admin(user) {
    return !!user && !!this.db.get("admin", user);
  }
  allowed(user, chat) {
    const { ALLOWED_USERS, ALLOWED_CHATS } = this.config;
    return (
      !!user &&
      !!chat &&
      (!ALLOWED_USERS.length ||
        ALLOWED_USERS.includes(user) ||
        this.admin(user)) &&
      (!ALLOWED_CHATS.length || ALLOWED_CHATS.includes(chat))
    );
  }
  defaultModel() {
    const selected = this.db.get("default", "model");
    return this.config.MODELS.includes(selected)
      ? selected
      : this.config.MODELS[0];
  }
  session(input) {
    const { sid, chat, root, dm } = input;
    const row = this.db.get("session", sid);
    if (row) return row;
    const session = {
      ...address(chat, root),
      dm: !!dm,
      created: now(),
      effort: this.config.DEFAULT_EFFORT,
    };
    return this.db.put("session", sid, session);
  }
  update(sid, change) {
    const row = this.db.get("session", sid);
    if (!row) throw Error("会话不存在");
    return this.db.put("session", sid, { ...row, ...change });
  }
  ask(target, props) {
    return this.delivery.panel(
      target,
      {
        id: id(),
        chat: target.chat,
        root: target.root,
        sid: target.sid,
        dm: target.dm,
        speaker: target.speaker,
        state: "open",
        created: now(),
        votes: {},
        ...props,
      },
      props.models || this.config.MODELS,
    );
  }
  async requestBrowser(target) {
    const room = this.rooms.rooms.get(target.sid);
    if (!target.dm || !room?.manual || !this.admin(target.speaker))
      throw Error("浏览器需要管理员私聊接管");
    try {
      const card = await this.ask(target, {
        kind: "browser",
        question: "接管浏览器",
      });
      room.handOff = card.id;
    } catch (error) {
      room.manual = false;
      throw error;
    }
  }
  async releaseBrowser(target, button) {
    const room = this.rooms.rooms.get(target.sid);
    if (button && (!room?.manual || room.handOff !== button.id)) return false;
    const panel = button || this.db.get("panel", room?.handOff || "");
    const result = await this.rooms.control(target.sid, { kind: "release" });
    if (panel) {
      panel.state = "done";
      this.delivery.stage(panel);
      delete room.handOff;
    }
    this.enqueue(
      wake(
        panel || target,
        "browser",
        "用户已交回页面控制权，继续未完成的任务。",
        panel?.id || uid(),
      ),
    );
    if (panel) await this.delivery.update(panel, this.config.MODELS);
    return result;
  }
  parallel(...args) {
    return this.runtime.parallel(...args);
  }
  enqueue(input, due = now()) {
    const added = this.db.enqueue(input, due);
    if (added && due <= now() && !this.runtime.steer(input)) this.pump();
    return added;
  }
  pump() {
    if (this.stopped) return;
    for (const input of this.db.pending()) {
      if (this.pending.size >= this.config.WORKERS) break;
      const lane = executionKey(input);
      if (this.pending.has(lane) || this.clearing.has(input.sid)) continue;
      if (
        this.models.held(input.chat) &&
        this.allowed(input.speaker, input.chat) &&
        !this.db.get("removed", input.chat)
      )
        continue;
      if (!this.db.claim(input.key)) continue;
      if (input.source === "onboard" && !this.welcome.valid(input)) {
        this.db.finish([input.key], "cancelled");
        continue;
      }
      if (
        !this.allowed(input.speaker, input.chat) ||
        this.db.get("removed", input.chat)
      ) {
        this.db.finish([input.key], "failed");
        continue;
      }
      const task = (
        input.dispatch
          ? runDispatched(this, input)
          : this.runtime.execute(input)
      )
        .catch((e) => {
          this.db.log(input.sid, "runtime.error", {
            message: clean(e.message),
          });
          this.db.finish([input.key], "failed");
        })
        .finally(() => {
          this.pending.delete(lane);
          if (input.dispatch) reconcileDispatch(this);
          this.pump();
        });
      this.pending.set(lane, task);
    }
  }
  async drain() {
    this.pump();
    while (this.pending.size)
      await Promise.allSettled([...this.pending.values()]);
  }
  recover() {
    const interrupted = this.db.rows(
      "SELECT * FROM queue WHERE state='active' ORDER BY seq",
    );
    for (const row of interrupted) {
      if (
        this.db.first("SELECT state FROM queue WHERE key=?", row.key)?.state !==
        "active"
      )
        continue;
      const m = JSON.parse(row.body);
      const run = this.db.get(
        "run",
        this.db.get("lastRun", executionKey(m), ""),
      );
      if (
        run?.keys?.[0] === row.key &&
        restoreInterrupted(this.db, run, row.attempts)
      )
        continue;
      if (run?.state === "running") {
        run.state = "stopped";
        run.end = now();
        this.db.put("run", run.id, run);
      }
      this.db.log(m.sid, "recovery", { attempts: row.attempts });
      if (row.attempts >= 2 || run?.steps?.length) {
        this.db.finish([m.key], "failed");
        if (run) void this.delivery.paint(run, true);
      } else
        this.db.run(
          "UPDATE queue SET state='pending',body=? WHERE key=?",
          JSON.stringify({
            ...m,
            provenance: m.provenance || m.source,
            source: "recover",
          }),
          m.key,
        );
    }
    this.pump();
  }
  start() {
    this.recover();
    this.work.resume();
    this.work.tick();
    this.db.prune();
    const every = (ms, fn) => {
      const timer = setInterval(() => {
        const work = Promise.resolve()
          .then(fn)
          .catch((e) =>
            this.db.log("", "timer.error", { message: clean(e.message) }),
          )
          .finally(() => this.background.delete(work));
        this.background.add(work);
      }, ms);
      this.timers.push(timer);
    };
    every(350, () => this.pump());
    every(1000, () => this.jobs.tick());
    every(1000, () => {
      reconcileDispatch(this);
      return this.delivery.retryUpdates(this.config.MODELS);
    });
    every(1000, () => this.work.tick());
    every(10000, () => this.directory.reconcile());
    every(60000, () => this.rooms.sweep());
    every(60000, () => this.handbook.tick());
    every(3600000, () => this.db.prune());
    for (const envelope of this.db.list("inbox", null, -1))
      this.dispatch(envelope);
  }
  async stop() {
    this.stopped = true;
    this.port.close();
    await this.work.close();
    this.timers.forEach(clearInterval);
    for (const entry of this.emoji.values()) clearTimeout(entry.timer);
    for (const key of this.runtime.running.keys()) this.runtime.interrupt(key);
    await Promise.allSettled([
      ...this.background,
      ...this.handlers.values(),
      ...this.pending.values(),
    ]);
    this.timers.forEach(clearInterval);
    for (const entry of this.emoji.values()) clearTimeout(entry.timer);
    await Promise.allSettled(this.delivery.lanes.values());
    await Promise.allSettled(this.databases.queues.values());
    await this.rooms.stop();
    this.models.close();
  }
  receive(type, raw) {
    const data = raw.event ?? raw;
    const app = this.config.FEISHU_APP_ID;
    if (
      app &&
      [raw.header?.app_id, data.app_id].some((value) => value && value !== app)
    )
      return {};
    const key =
      raw.header?.event_id ||
      data.event_id ||
      data.uuid ||
      (type === "message" ? data.message?.message_id : null) ||
      uid();
    if (this.db.get("delivery", key) || this.db.get("inbox", key))
      return { toast: { type: "info", content: "已收到" } };
    const event = { key, type, data: { ...data, token: undefined } };
    this.db.put("inbox", key, event);
    this.dispatch(event);
    if (type === "button")
      return { toast: { type: "info", content: "已收到操作" } };
    return {};
  }
  dispatch(envelope) {
    const { key, type, data } = envelope;
    const lane =
      data.message?.chat_id ||
      data.context?.open_chat_id ||
      data.chat_id ||
      key;
    const task = (this.handlers.get(lane) || Promise.resolve())
      .then(async () => {
        try {
          await this.handle(type, data);
          this.db.transaction(() => {
            this.db.delete("inbox", key);
            this.db.put("delivery", key, true);
          });
        } catch (e) {
          envelope.errors = (envelope.errors || 0) + 1;
          this.db.log(lane, "inbound.error", {
            error: clean(e.message),
            count: envelope.errors,
          });
          if (envelope.errors >= 3) {
            this.db.put("dead", key, envelope);
            this.db.delete("inbox", key);
          } else {
            this.db.put("inbox", key, envelope);
            const timer = setTimeout(
              () => this.dispatch(envelope),
              1000 * envelope.errors,
            );
            this.timers.push(timer);
          }
        }
      })
      .finally(() => {
        if (this.handlers.get(lane) === task) this.handlers.delete(lane);
      });
    this.handlers.set(lane, task);
    return task;
  }
  async handle(type, data) {
    if (type === "message") return this.message(data);
    if (type === "button") return this.click(data);
    if (type === "emoji" || type === "removeEmoji")
      return this.reaction(data, type === "removeEmoji");
    if (type === "joined" || type === "left") {
      const chat = data.chat_id;
      if (!chat) return;
      this.port.cache?.delete(chat);
      if (type === "left") {
        this.welcome.leave(chat);
        this.runtime.topics.leave(chat);
        forgetGrants(this.db, chat);
        this.db.run(
          "DELETE FROM objects WHERE category='relayContext' AND (scope=? OR instr(scope,?||'/')=1)",
          chat,
          chat,
        );
        this.db.put("removed", chat, true);
        for (const item of this.work.batches().filter((b) => b.chat === chat))
          this.work.cancel(item, item.id);
        for (const [sid, slot] of this.runtime.running)
          if (slot.run.chat === chat) this.runtime.interrupt(sid);
        for (const j of this.jobs
          .active()
          .filter((j) => j.chat === chat || j.source === chat))
          this.db.put("job", j.id, { ...j, active: false });
        return;
      }
      this.db.delete("removed", chat);
      if (this.db.get("createdChat", chat)?.at > now() - 300000) return;
      const speaker = data.operator_id?.open_id;
      if (!this.allowed(speaker, chat) || this.db.get("quiet", chat)) return;
      this.jobs.observe({
        ...address(chat),
        speaker,
        key: uid(),
        text: data.name || "",
        event: "joined",
      });
      await this.welcome.join(chat, speaker, data);
    }
  }
  async message(data) {
    const app = data.sender?.sender_type === "app";
    const m = inbound(
      app ? { ...data, sender: { ...data.sender, sender_type: "user" } } : data,
      this.port.bot,
    );
    if (app) {
      if (
        m &&
        !m.dm &&
        m.speaker !== this.config.FEISHU_APP_ID &&
        this.allowed(m.speaker, m.chat)
      )
        this.jobs.observe({ ...m, senderType: "app" });
      return "ignore";
    }
    if (!m || !this.allowed(m.speaker, m.chat)) return "ignore";
    const { db, delivery } = this;
    if (db.get("delivery", m.key)) return "duplicate";
    const meta = m.dm
      ? {}
      : (await delivery.soft(m.sid, () => this.port.members(m.chat))) || {
          verified: false,
        };
    const gate = allow(m, meta, (u) => this.admin(u));
    if (gate === "restricted") {
      await delivery.text(
        m,
        "请在至少有两位成员的群里使用，或联系管理员。",
        m.key,
      );
      db.put("delivery", m.key, true);
      return gate;
    }
    this.jobs.observe(m);
    const referenced = [m.parent, data.message.root_id]
      .filter(Boolean)
      .map((key) => db.get("out", key) || db.get("replyChain", key))
      .find(
        (row) =>
          row?.chat === m.chat && row.back?.sid !== m.sid && row.back?.reply,
      );
    const origin = referenced?.back;
    if (origin?.reply && origin.sid !== m.sid) {
      db.put("replyChain", m.mid, {
        sid: m.sid,
        chat: m.chat,
        mid: m.mid,
        back: origin,
        first: referenced.first || referenced.mid,
        text: m.text.slice(0, 320),
      });
      this.enqueue(
        wake(
          origin,
          "transfer",
          JSON.stringify({
            from: m.speaker,
            reply: m.text,
            chat: m.chat,
            original: referenced.first || referenced.mid,
            message: m.mid,
          }),
          m.key,
        ),
      );
      await delivery.reaction(m, "Get");
      db.put("delivery", m.key, true);
      return "returned";
    }
    if (gate !== "accept") return gate;
    this.checks.mark("message");
    if (m.mentioned && !m.dm) this.checks.mark("mention");
    if (m.root) this.checks.mark("topic");
    this.session(m);
    if (!m.text && !m.files.length) {
      await delivery.reaction(m, "WHAT");
      db.put("delivery", m.key, true);
      return "empty";
    }
    if (this.config.demo)
      db.put("demo", m.mid, {
        mid: m.mid,
        sid: m.sid,
        chat: m.chat,
        root: m.root,
        body: { text: m.text },
        speaker: m.speaker,
        at: m.time,
        type: "text",
      });
    const session = this.session(m);
    if (m.text.startsWith("/")) {
      try {
        if (await command(this, m, session)) {
          db.put("delivery", m.key, true);
          return "command";
        }
      } catch (e) {
        await delivery.text(m, clean(e.message), m.key + "error");
        db.put("delivery", m.key, true);
        return "rejected";
      }
    }
    this.update(m.sid, {
      speaker: m.speaker,
      seen: now(),
      name: meta.title || session.name,
    });
    this.checks.bind(m);
    db.put("incoming", m.mid, m);
    const pair = m.parent || m.reference;
    const waiting = pair && db.get("forward", pair);
    if (
      waiting &&
      waiting.sid === m.sid &&
      waiting.until >= now() &&
      waiting.speaker === m.speaker
    ) {
      const row = db.first(
        "SELECT body FROM queue WHERE key=? AND state='pending'",
        waiting.key,
      );
      if (row) {
        const original = JSON.parse(row.body);
        original.text += "\n" + m.text;
        original.replyTo = m.mid;
        original.followup = m.mid;
        original.people = [...new Set([...original.people, ...m.people])];
        original.files = [
          ...(original.files || []),
          ...m.files.map((f) => ({ ...f, mid: m.mid })),
        ];
        db.run(
          "UPDATE queue SET body=?,due=? WHERE key=?",
          JSON.stringify(original),
          now(),
          waiting.key,
        );
        db.delete("forward", pair);
        db.put("delivery", m.key, true);
        this.pump();
        return "merged";
      }
    }
    if (m.kind === "merge_forward") {
      const until = now() + 1000;
      db.put("forward", m.mid, {
        sid: m.sid,
        key: m.key,
        until,
        speaker: m.speaker,
      });
      this.enqueue(m, until);
    } else {
      const held = this.models.held(m.chat);
      this.enqueue(m);
      if (
        held &&
        db.first("SELECT state FROM queue WHERE key=?", m.key)?.state ===
          "pending"
      )
        await delivery.reaction(m, "OneSecond");
    }
    db.put("delivery", m.key, true);
    return "queued";
  }
  async reaction(data, removed = false) {
    if (this.db.get("proxy", data.message_id || "")) return;
    const person = data.user_id?.open_id;
    const out =
      this.db.get("out", data.message_id || "") ||
      this.db.get("replyChain", data.message_id || "");
    if (
      !out ||
      person === this.port.bot ||
      data.operator_type === "app" ||
      !this.allowed(person, out.chat)
    )
      return;
    const home = this.db.get("session", out.sid);
    if (!home?.dm) {
      const meta = await this.delivery.soft(out.sid, () =>
        this.port.members(out.chat),
      );
      if (
        allow({ mentioned: true, speaker: person }, meta || {}, (u) =>
          this.admin(u),
        ) !== "accept"
      )
        return;
    }
    const back = out.back?.reaction ? out.back : null;
    if (!back || back.sid === out.sid)
      this.jobs.observe({
        ...out,
        key: uid(),
        speaker: person,
        text: data.reaction_type?.emoji_type,
        event: removed ? "removeEmoji" : "emoji",
      });
    if (back && back.sid !== out.sid) {
      this.enqueue(
        wake(
          back,
          "transfer",
          JSON.stringify({
            from: person,
            action: removed ? "removed" : "added",
            emoji: data.reaction_type?.emoji_type,
            chat: out.chat,
            message: out.mid,
            original: out.first || out.mid,
            excerpt: out.text,
          }),
        ),
      );
      return;
    }
    if (removed || out.first) return;
    const session = home;
    if (!session) return;
    const key = session.sid;
    const item = this.emoji.get(key) || { list: [] };
    item.list.push({
      from: person,
      emoji: data.reaction_type?.emoji_type,
      excerpt: out.text,
    });
    clearTimeout(item.timer);
    item.timer = setTimeout(() => {
      this.emoji.delete(key);
      this.enqueue(
        wake(
          { ...session, speaker: back?.speaker || person },
          "reaction",
          JSON.stringify(item.list.slice(-20)),
        ),
      );
    }, 10000);
    this.emoji.set(key, item);
  }
  async click(data) {
    const { db, delivery, config } = this;
    const who = data.operator?.open_id;
    const mid = data.context?.open_message_id;
    const chat = data.context?.open_chat_id;
    const { ref, key } = data.action?.value || {};
    if (
      typeof ref !== "string" ||
      typeof key !== "string" ||
      !ref ||
      !key ||
      !mid ||
      !this.allowed(who, chat)
    )
      return false;
    if (key === "connect-test")
      return this.checks.press({ ref, who, mid, chat });
    const r = db.get("run", ref);
    if (r) {
      if (
        r.chat !== chat ||
        r.mid !== mid ||
        r.id !== db.get("lastRun", executionKey(r)) ||
        (r.speaker !== who && !this.admin(who))
      )
        return false;
      if (key === "main" && r.state === "running")
        return this.runtime.stopMain(executionKey(r));
      if (["stop", "children"].includes(key) && r.state === "running")
        return this.runtime.interrupt(executionKey(r), key === "children");
      if (key === "resume" && ["failed", "stopped"].includes(r.state))
        return this.retry(r);
      return changeView(this, r, who, key);
    }
    const p = db.get("panel", ref);
    if (
      !p ||
      p.chat !== chat ||
      p.mid !== mid ||
      p.state !== "open" ||
      now() - p.created > 14 * 86400000
    )
      return false;
    if (p.kind === "browser")
      return (
        key === "release-browser" &&
        who === p.speaker &&
        this.admin(who) &&
        p.dm &&
        !!(await this.releaseBrowser(p, p))
      );
    if (p.kind === "board") return boardAction(this.work, p, who, key);
    if (p.kind === "dispatch") return confirmDispatch(this, p, who, key);
    if (["account", "usage"].includes(p.kind)) {
      if (p.speaker !== who) return false;
    } else if (p.kind === "model") {
      if (!updatePicker(this, p, who, key)) return false;
    } else if (p.kind === "ack") {
      if (!acceptSeat(p, who, key)) return false;
    } else {
      const n = Number(key.slice(5));
      if (!/^vote:\d+$/.test(key) || !p.options[n]) return false;
      if (p.kind === "quick") {
        p.votes[who] = n;
        p.state = "done";
        p.selected = n;
        p.actor = who;
      }
      if (p.kind === "choice") {
        if (who !== p.speaker && !this.admin(who)) return false;
        p.votes[who] = n;
        p.state = "done";
      }
    }
    const changed = db.transaction(() => {
      if (
        ["account", "usage"].includes(p.kind) &&
        !updateAccount(this, p, who, key)
      )
        return false;
      if (
        p.kind === "sop" &&
        !this.handbook.decide(p, who, Number(key.slice(5)))
      )
        return false;
      if (
        p.kind === "clarify" &&
        !this.stories.decide(p, who, Number(key.slice(5)))
      )
        return false;
      if (
        ["poll", "rating", "mark"].includes(p.kind) &&
        !markVote(db, p, who, Number(key.slice(5)))
      )
        return false;
      if (p.kind === "quick") {
        const target = { ...p, speaker: who };
        const text = p.options[p.selected];
        db.enqueue(
          wake(target, "callback", text, "quick:" + ref, { people: [who] }),
        );
      }
      if (p.kind === "rating") recordRating(db, p);
      delivery.stage(p);
      db.log(p.sid, "card." + p.kind, { id: ref, who, key });
      if (p.kind === "ack" && p.state === "done") db.enqueue(completion(p));
      if (p.kind === "choice")
        db.enqueue(
          wake(
            p,
            "callback",
            p.question + "\n用户选择了 " + p.options[p.votes[who]],
            "panel:" + ref,
          ),
        );
      return true;
    });
    if (!changed) return false;
    this.jobs.observe({
      sid: p.sid,
      chat,
      root: p.root,
      speaker: who,
      key: uid(),
      mid,
      text: key,
      kind: p.kind,
      event: "button",
    });
    this.checks.mark("click");
    await delivery.update(p, config.MODELS);
    this.pump();
    return true;
  }
  async clear(sid, actor) {
    if (this.clearing.has(sid)) throw Error("正在清空此会话");
    this.clearing.add(sid);
    clearTimeout(this.emoji.get(sid)?.timer);
    this.emoji.delete(sid);
    try {
      const active = [];
      for (const [key, task] of this.pending) {
        if (key !== sid && this.runtime.running.get(key)?.run.sid !== sid)
          continue;
        this.runtime.interrupt(key);
        active.push(task);
      }
      await Promise.allSettled(active);
      return await this.resetState(sid, actor);
    } finally {
      this.clearing.delete(sid);
      this.pump();
    }
  }
  hasContext(sid) {
    return !!(
      this.pending.has(sid) ||
      this.db.get("history", sid)?.length ||
      this.db.get("lastRun", sid) ||
      this.db.list("executionLane", sid, 1).length ||
      this.db.get("summary", sid) ||
      this.db.first("SELECT 1 FROM queue WHERE sid=? AND state='pending'", sid)
    );
  }
  async resetState(sid, actor) {
    const { db } = this;
    this.runtime.topics.forget(sid);
    const lanes = db.list("executionLane", sid, -1);
    const lastCards = [sid, ...lanes.map((x) => x.key)]
      .map((k) => db.get("lastCard", k))
      .filter(Boolean);
    if (this.rooms.rooms.get(sid)?.manual) await this.rooms.close(sid);
    for (const item of this.work.batches(sid)) this.work.cancel(item, item.id);
    const removed = [];
    db.transaction(() => {
      db.run(
        "UPDATE queue SET state='cancelled',stamp=? WHERE sid=? AND state='pending'",
        now(),
        sid,
      );
      if (db.get("session", sid))
        this.update(sid, { speaker: undefined, seen: undefined });
      for (const group of [
        "history",
        "summary",
        "recall",
        "lastRun",
        "lastCard",
        "forward",
      ])
        db.delete(group, sid);
      for (const lane of lanes) {
        for (const kind of ["lastRun", "lastCard", "executionLane"])
          db.delete(kind, lane.key);
      }
      for (const j of this.jobs.active(sid)) {
        if (["clock", "watch", "doc", "review", "event"].includes(j.kind)) {
          db.put("job", j.id, { ...j, active: false });
          removed.push(j.id);
        }
      }
      for (const p of db.list("panel", sid, -1)) {
        if (
          p.state === "open" &&
          [
            "choice",
            "quick",
            "browser",
            "mark",
            "model",
            "ack",
            "account",
            "usage",
            "dispatch",
            "board",
          ].includes(p.kind)
        )
          db.put("panel", p.id, { ...p, state: "cancelled" });
      }
      db.run(
        "DELETE FROM objects WHERE scope=? AND category IN ('snapshot','incoming','relayContext','feedAnchor','watchState','forward')",
        sid,
      );
      this.checks.reset(sid);
      db.run("DELETE FROM objects WHERE category='probe' AND scope=?", sid);
      db.put("cleared", sid, now());
      db.log(sid, "cleared", { speaker: actor, cancelled: removed.length });
    });
    const emoji = this.emoji.get(sid);
    if (emoji) {
      clearTimeout(emoji.timer);
      this.emoji.delete(sid);
    }
    for (const mid of lastCards) await this.delivery.retire(sid, mid);
    await this.rooms.close(sid);
    return removed.length;
  }
  retry(run) {
    const previous = this.db.get("request", run.id);
    if (previous?.dispatch) return false;
    if (
      !previous ||
      run.retried ||
      run.start <= this.db.get("cleared", run.sid, 0) ||
      this.db.get("lastRun", executionKey(run)) !== run.id
    )
      return false;
    run.retried = true;
    this.db.put("run", run.id, run);
    const additions = run.keys
      .slice(1)
      .map((k) => this.db.get("incoming", k.slice(4))?.text)
      .filter(Boolean);
    return this.enqueue({
      ...previous,
      text: [previous.text, ...additions].join("\n"),
      key: "retry:" + run.id,
      resuming: run.id,
      task: run.task,
      deliveryKey: previous.deliveryKey || previous.key,
      provenance: previous.provenance || previous.source,
      source: run.state === "failed" ? "retry" : "recover",
    });
  }
}
