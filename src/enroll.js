import { registerApp } from "@larksuiteoapi/node-sdk";
import { existsSync } from "node:fs";
import { link, writeFile, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { settings, validAppId } from "./settings.js";

export const permissions = {
  preset: false,
  scopes: {
    tenant: [
      "im:message:send_as_bot",
      "im:message.p2p_msg:readonly",
      "im:message.group_at_msg:readonly",
      "im:message:update",
      "im:message:recall",
      "im:message.reactions:read",
      "im:message.reactions:write_only",
      "im:resource",
      "im:chat:read",
      "im:chat.members:read",
      "im:chat.members:bot_access",
    ],
  },
  events: {
    items: {
      tenant: [
        "im.message.receive_v1",
        "im.message.reaction.created_v1",
        "im.message.reaction.deleted_v1",
        "im.chat.member.bot.added_v1",
        "im.chat.member.bot.deleted_v1",
      ],
    },
  },
  callbacks: { items: ["card.action.trigger"] },
};

export async function enroll(
  { file = ".env.local", env = process.env, show, signal },
  register = registerApp,
) {
  if (existsSync(file)) throw Error("已有本地配置，已保留原文件");
  const local = env.LOCAL_AI_URL || "http://127.0.0.1:11434/v1";
  const cfg = settings(
    { LOCAL_AI_URL: local, PORT: env.PORT, LOCAL_MODEL: env.LOCAL_MODEL },
    true,
  );
  if (!/^[a-zA-Z0-9._:/-]+$/.test(cfg.MODELS[0]) || /[\s#"']/.test(local))
    throw Error("本机模型配置无效");
  const result = await register({
    createOnly: true,
    source: "foreman",
    appPreset: {
      name: "包工头",
      desc: "个人任务助手，支持群内提问、进度跟踪与提醒",
    },
    addons: permissions,
    signal,
    onQRCodeReady: show,
  });
  const owner = result.user_info?.open_id || "";
  const id = result.client_id,
    secret = result.client_secret;
  if (
    !validAppId(id) ||
    !secret ||
    /[\s"\\]/.test(secret) ||
    (owner && !/^ou_[A-Za-z0-9_-]+$/.test(owner))
  )
    throw Error("飞书未返回有效的应用信息");
  const values = {
    FEISHU_APP_ID: id,
    FEISHU_APP_SECRET: secret,
    ADMIN_IDS: owner,
    ALLOWED_USERS: owner || "unpaired",
    AI_BASE_URL: local,
    AI_KEY: "local",
    MODELS: cfg.MODELS[0],
    PORT: cfg.PORT,
  };
  const temp = file + "." + randomUUID();
  const data =
    Object.entries(values)
      .map(([k, v]) => k + "=" + JSON.stringify(v))
      .join("\n") + "\n";
  await writeFile(temp, data, { mode: 0o600, flag: "wx" });
  try {
    await link(temp, file);
  } finally {
    await unlink(temp);
  }
  return { paired: !!owner };
}
