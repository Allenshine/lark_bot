import { uid, now } from "./store.js";
import { imageType } from "./media.js";
export async function resource(engine, source, name, bytes) {
  if (!bytes || bytes.length > 10 * 1024 * 1024 || !imageType(bytes))
    throw Error("请提供 10 MB 内的有效图片");
  const result = await engine.port.upload(name, bytes, true);
  if (!result.image_key) throw Error("未取得可用图片标识");
  const key = "picture-" + uid().replaceAll("-", "");
  engine.db.put("picture", key, {
    sid: source.sid,
    image_key: result.image_key,
    expires: now() + 86400000,
  });
  return "![" + name.replace(/[\[\]\r\n]/g, "") + "](resource://" + key + ")";
}
export function resolve(db, target, part) {
  const row = db.get("picture", part.picture);
  if (row?.sid !== target.sid || row.expires <= now()) return null;
  return { image_key: row.image_key };
}
