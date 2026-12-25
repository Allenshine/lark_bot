import {
  WSClient,
  EventDispatcher,
  LoggerLevel,
} from "@larksuiteoapi/node-sdk";
import { setTimeout as wait } from "node:timers/promises";
import { uid, clip, clean, redactAccess } from "./store.js";
import { parseBlock } from "./revisions.js";
import { unpack } from "./message.js";

const api = "https://open.feishu.cn/open-apis";
const enc = encodeURIComponent;
const msg = (id) => "/im/v1/messages/" + enc(id);
export class Feishu {
  constructor(config, transport = fetch) {
    this.config = config;
    this.transport = transport;
    this.cache = new Map();
  }
  async authorize() {
    if (this.token && this.expiry > Date.now()) return this.token;
    this.authPending ??= this.request(
      "/auth/v3/tenant_access_token/internal",
      "POST",
      {
        app_id: this.config.FEISHU_APP_ID,
        app_secret: this.config.FEISHU_APP_SECRET,
      },
      false,
    )
      .then((data) => {
        if (!data.tenant_access_token) throw Error("飞书应用凭据无效");
        this.expiry = Date.now() + Math.max(1, data.expire - 180) * 1000;
        this.token = data.tenant_access_token;
        return this.token;
      })
      .finally(() => {
        this.authPending = null;
      });
    return this.authPending;
  }
  async request(path, method = "GET", data, auth = true, binary = false) {
    const retry = method === "GET" || method === "PATCH" || data?.uuid;
    for (let attempt = 0; attempt < 3; attempt++) {
      const headers = {};
      if (auth) headers.Authorization = "Bearer " + (await this.authorize());
      const isForm = data instanceof FormData;
      if (!isForm) headers["Content-Type"] = "application/json; charset=utf-8";
      const res = await this.transport(api + path, {
        redirect: "error",
        method,
        headers,
        body: isForm ? data : JSON.stringify(data),
        signal: AbortSignal.timeout(15000),
      });
      if (
        res.ok &&
        binary &&
        (!res.headers.get("content-type")?.includes("application/json") ||
          res.headers.has("content-disposition"))
      ) {
        const buffers = [];
        let total = 0;
        for await (const b of res.body) {
          total += b.length;
          if (total > 12 * 1024 * 1024) throw Error("附件超过 12MB");
          buffers.push(b);
        }
        return Buffer.concat(buffers);
      }
      const json = await res.json().catch(() => ({ code: res.status }));
      if (
        auth &&
        [99991663, 99991664, 99991668].includes(json.code) &&
        attempt === 0
      ) {
        this.token = null;
        continue;
      }
      if (
        (res.status === 429 || res.status >= 500 || json.code === 99991400) &&
        retry &&
        attempt < 2
      ) {
        await wait(450 * 2 ** attempt);
        continue;
      }
      if (!res.ok || json.code) {
        const denied =
          json.code === 99991672 &&
          path.startsWith("/im/v1/messages") &&
          method === "GET";
        const error = Error(
          denied
            ? (path.includes("/resources/")
                ? "无法下载消息附件。"
                : "无法读取消息原文。") +
                "飞书应用缺少消息读取权限（99991672）。请管理员在开放平台核对 im:message:readonly 并发布，或直接粘贴必要文字。"
            : "飞书 " +
                method +
                " " +
                path.split("?")[0] +
                " (" +
                (json.code || res.status) +
                ") " +
                clean(json.msg || "请求失败"),
        );
        error.feishuCode = json.code;
        error.transient =
          !denied &&
          (res.status === 429 || res.status >= 500 || json.code === 99991400);
        throw error;
      }
      return json.data ?? json;
    }
    throw Error("飞书服务暂不可用");
  }
  async identify() {
    this.bot = (await this.request("/bot/v3/info")).bot?.open_id;
    if (!this.bot)
      throw Error("未获取到机器人身份，检查机器人能力和应用发布状态");
    return this.bot;
  }
  async connect(accept, httpInstance) {
    if (!this.bot) await this.identify();
    const ready = Promise.withResolvers();
    this.ready = ready.promise;
    const client = new WSClient({
      ...(httpInstance ? { httpInstance } : {}),
      appId: this.config.FEISHU_APP_ID,
      appSecret: this.config.FEISHU_APP_SECRET,
      loggerLevel: LoggerLevel.error,
      autoReconnect: true,
      onReady: () => {
        ready.resolve();
        console.log("飞书长连接已就绪");
      },
      onError: () => console.error("飞书连接失败，请检查应用配置"),
    });
    this.socket = client;
    await client.start({ eventDispatcher: this.events(accept) });
  }
  events(accept) {
    return new EventDispatcher({ loggerLevel: LoggerLevel.error }).register({
      "im.message.receive_v1": (data) => accept("message", data),
      "card.action.trigger": (data) => accept("button", data),
      "im.message.reaction.created_v1": (data) => accept("emoji", data),
      "im.message.reaction.deleted_v1": (data) => accept("removeEmoji", data),
      "im.chat.member.bot.added_v1": (data) => accept("joined", data),
      "im.chat.member.bot.deleted_v1": (data) => accept("left", data),
    });
  }
  close() {
    this.socket?.close({ force: true });
  }
  async includesMember(chat, user) {
    const query = new URLSearchParams({
      member_id_type: "open_id",
      page_size: "100",
    });
    const path = "/im/v1/chats/" + enc(chat) + "/members?";
    for (let i = 0; i < 200; i++) {
      const page = await this.request(path + query);
      if (page.items?.some((x) => x.member_id === user)) return true;
      if (!page.has_more || !page.page_token) return false;
      query.set("page_token", page.page_token);
    }
    return false;
  }
  async members(chat) {
    const base = "/im/v1/chats/" + enc(chat);
    const info = this.cache.get(chat);
    if (info?.expires > Date.now()) return info;
    const [ids, details] = await Promise.all([
      this.request(base + "/members?member_id_type=open_id&page_size=2"),
      this.request(base),
    ]);
    const out = {
      count: Math.max(ids.member_total || 0, ids.items?.length || 0),
      people: (ids.items || []).map((x) => x.member_id),
      verified: Array.isArray(ids.items),
      topic: details.chat_mode === "topic",
      title: details.name,
      description: details.description,
      expires: Date.now() + 60000,
    };
    this.cache.set(chat, out);
    return out;
  }
  async privateText(user, text, uuid) {
    const response = await this.request(
      "/im/v1/messages?receive_id_type=open_id",
      "POST",
      {
        receive_id: user,
        msg_type: "text",
        content: JSON.stringify({ text }),
        uuid,
      },
    );
    if (!response.message_id) throw Error("私聊发送未确认");
    return response.message_id;
  }
  async privateCheck(user, card, uuid) {
    const result = await this.request(
      "/im/v1/messages?receive_id_type=open_id",
      "POST",
      {
        receive_id: user,
        msg_type: "interactive",
        content: JSON.stringify(card),
        uuid,
      },
    );
    if (!result.message_id || !result.chat_id)
      throw Error("验收卡未取得完整的消息标识");
    return result;
  }
  async send(to, type, body, uuid = uid()) {
    const payload = { msg_type: type, content: JSON.stringify(body), uuid };
    const anchor =
      to.replyTo && (to.root || type !== "interactive" || to.replyCard)
        ? to.replyTo
        : to.root;
    const item = anchor
      ? await this.request(msg(anchor) + "/reply", "POST", {
          ...payload,
          reply_in_thread: Boolean(to.root),
        })
      : await this.request("/im/v1/messages?receive_id_type=chat_id", "POST", {
          ...payload,
          receive_id: to.chat,
        });
    if (!item.message_id) throw Error("飞书未返回消息编号");
    return item.message_id;
  }
  editPost(key, body) {
    return this.request(msg(key), "PUT", {
      msg_type: "post",
      content: JSON.stringify(body),
    });
  }
  patch(key, card) {
    return this.request(msg(key), "PATCH", { content: JSON.stringify(card) });
  }
  recall(key) {
    return this.request(msg(key), "DELETE");
  }
  async react(key, emoji) {
    const r = await this.request(msg(key) + "/reactions", "POST", {
      reaction_type: { emoji_type: emoji },
    });
    return r.reaction_id;
  }
  unreact(key, rid) {
    return this.request(msg(key) + "/reactions/" + enc(rid), "DELETE");
  }
  async quote(key) {
    const r = await this.request(msg(key));
    return (r.items || []).slice(0, 40).map((m) => {
      const content = unpack(m.msg_type, m.body?.content, this.bot);
      return {
        text: clip(redactAccess(content.text), 2500),
        time: Number(m.create_time) || undefined,
        mid: m.message_id,
        chat: m.chat_id,
        kind: m.msg_type,
        bot: m.sender?.id === this.bot,
        sender: m.sender?.id,
        files: content.files.map((f) => ({ ...f, mid: m.message_id })),
      };
    });
  }
  download(mid, f) {
    return this.request(
      msg(mid) + "/resources/" + enc(f.key) + "?type=" + f.kind,
      "GET",
      undefined,
      true,
      true,
    );
  }
  // Only for keys returned directly by our own upload, never for inbound resource keys.
  async verifyUpload(name, bytes, image = false) {
    const result = await this.upload(name, bytes, image);
    const key = image ? result.image_key : result.file_key;
    if (!key) throw Error("飞书没有返回资源标识");
    const content = await this.request(
      "/im/v1/" + (image ? "images" : "files") + "/" + enc(key),
      "GET",
      undefined,
      true,
      true,
    );
    return {
      kind: image ? "image" : "file",
      bytes: content.length,
      identical: content.equals(bytes),
    };
  }
  async upload(name, bytes, image = false) {
    const form = new FormData();
    if (image) form.set("image_type", "message");
    else {
      form.set("file_name", name);
      form.set("file_type", "stream");
    }
    form.set(image ? "image" : "file", new Blob([bytes]), name);
    return this.request(image ? "/im/v1/images" : "/im/v1/files", "POST", form);
  }
  async share(chat, period) {
    const r = await this.request(
      "/im/v1/chats/" + enc(chat) + "/link",
      "POST",
      { validity_period: period },
    );
    if (!r.share_link?.startsWith("https://"))
      throw Error("未取得有效的入群链接");
    return r.share_link;
  }
  async chat(name, people, topic = false, uuid = uid(), description) {
    return this.request(
      "/im/v1/chats?user_id_type=open_id&set_bot_manager=true&uuid=" +
        enc(uuid),
      "POST",
      {
        name,
        user_id_list: people,
        description,
        chat_mode: topic ? "topic" : "group",
        chat_type: "private",
      },
    );
  }
  async recent(chat, limit = 30) {
    const res = await this.request(
      "/im/v1/messages?container_id_type=chat&container_id=" +
        enc(chat) +
        "&sort_type=ByCreateTimeDesc&page_size=" +
        limit,
    );
    return (res.items || []).reverse().map((m) => ({
      speaker: m.sender?.id,
      text: redactAccess(unpack(m.msg_type, m.body?.content, this.bot).text),
      mid: m.message_id,
      time: m.create_time,
    }));
  }
  async blocks(token) {
    const path = "/docx/v1/documents/" + enc(token);
    const revision = (await this.request(path)).document?.revision_id;
    if (!Number.isSafeInteger(revision) || revision <= 0)
      throw Error("无法确认文档版本");
    const blocks = [];
    const query = new URLSearchParams({
      document_revision_id: String(revision),
      page_size: "200",
    });
    for (let page = 0; page < 100; page++) {
      const next = await this.request(path + "/blocks?" + query);
      blocks.push(...(next.items || []).map(parseBlock).filter(Boolean));
      if (!next.has_more) return { revision, blocks };
      if (!next.page_token) break;
      query.set("page_token", next.page_token);
    }
    throw Error("无法读取完整文档，请拆分后重试");
  }
  async patchBlocks(token, revision, requests, key) {
    if (
      !Number.isSafeInteger(revision) ||
      revision <= 0 ||
      !requests.length ||
      requests.length > 30
    )
      throw Error("修改条数或版本不正确");
    const query = new URLSearchParams({
      document_revision_id: String(revision),
      client_token: key,
    });
    return this.request(
      "/docx/v1/documents/" + enc(token) + "/blocks/batch_update?" + query,
      "PATCH",
      { requests },
    );
  }
  async document(token) {
    const res = await this.request(
      "/docx/v1/documents/" + enc(token) + "/raw_content",
    );
    return res.content || "";
  }
  async publish(title, text) {
    const created = await this.request("/docx/v1/documents", "POST", { title });
    const doc = created.document.document_id;
    const children = text
      .split("\n")
      .slice(0, 50)
      .map((line) => ({
        block_type: 2,
        text: {
          elements: [{ text_run: { content: clip(line, 1500) || " " } }],
        },
      }));
    await this.request(
      "/docx/v1/documents/" + doc + "/blocks/" + doc + "/children",
      "POST",
      { children, index: -1 },
    );
    return "https://www.feishu.cn/docx/" + doc;
  }
}
