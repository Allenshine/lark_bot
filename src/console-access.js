import { randomBytes } from "node:crypto";
import { hash, now } from "./store.js";
import { nonce } from "./message.js";

const makeKey = (prefix) => prefix + randomBytes(32).toString("base64url");
function put(engine, actor, type, lifetime) {
  const key = makeKey(type === "code" ? "join_" : "ops_");
  engine.db.put(
    "opsKey",
    hash(key),
    { actor, type, expires: now() + lifetime },
    actor,
  );
  return key;
}
function find(engine, key, type) {
  if (typeof key !== "string" || !/^(join|ops)_[A-Za-z0-9_-]{43}$/.test(key))
    return;
  const item = engine.db.get("opsKey", hash(key));
  if (!item || type !== item.type) return;
  if (item.expires <= now() || !engine.admin(item.actor)) {
    engine.db.delete("opsKey", hash(key));
    return;
  }
  return item.actor;
}
export function invalidate(engine, actor) {
  engine.db.run(
    "DELETE FROM objects WHERE category='opsKey' AND scope=?",
    actor,
  );
}
export function redeem(engine, code) {
  return engine.db.transaction(() => {
    const actor = find(engine, code, "code");
    if (!actor) return null;
    engine.db.delete("opsKey", hash(code));
    engine.db.log("", "console.login", { actor });
    return { token: put(engine, actor, "access", 8 * 3600000) };
  });
}
export function signedIn(engine, req) {
  const key = req.headers.authorization?.match(/^Bearer (ops_\S+)$/)?.[1];
  return find(engine, key, "access");
}
export async function issue(engine, target) {
  const { db } = engine;
  const { speaker, sid } = target;
  if (
    !engine.admin(speaker) ||
    (!target.dm && typeof engine.port.privateText !== "function")
  )
    throw Error("无法私发登录码，请管理员私聊申请");
  if (engine.config.demo) throw Error("演示模式仅使用本机控制台");
  if (db.get("opsIssued", target.key)) return true;
  invalidate(engine, speaker);
  const code = put(engine, speaker, "code", 300000);
  const text =
    "请在本机工作台输入以下一次性登录码，5 分钟内有效。不要转发。\n\n" +
    code +
    "\n\n随时发送 /ops revoke 注销此账号的全部工作台会话。";
  try {
    if (!target.dm)
      await engine.port.privateText(speaker, text, nonce(target.key, 0));
    else await engine.port.send(target, "text", { text }, nonce(target.key, 0));
  } catch {
    db.delete("opsKey", hash(code));
    throw Error("未能发送登录码，请稍后重试");
  }
  db.put("opsIssued", target.key, true);
  db.log(sid, "console.issue", { speaker });
  await engine.delivery.reaction(target, "DONE");
  return true;
}
