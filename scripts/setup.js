import { enroll } from "../src/enroll.js";
import { existsSync } from "node:fs";
process.umask(0o077);
if (existsSync(".env.local") || existsSync(".env")) {
  console.error("检测到已有配置，未创建应用。请使用 npm run doctor 检查配置。");
  process.exit(2);
}
const cancel = new AbortController();
process.once("SIGINT", () => cancel.abort());
try {
  const { paired } = await enroll({
    signal: cancel.signal,
    show({ url, expireIn }) {
      console.log(
        "请本人在飞书中确认新建应用，链接有效期 " +
          expireIn +
          " 秒。请勿转发。",
      );
      console.log(url);
    },
  });
  console.log("应用配置已保存在 .env.local，请勿分享。");
  if (!paired) {
    console.error(
      "应用没有返回管理员标识，请在配置中设置 ADMIN_IDS 和 ALLOWED_USERS。",
    );
    process.exitCode = 2;
  } else
    console.log(
      "已限制为创建者使用。运行 npm run doctor 与 npm start 进行连接。",
    );
} catch (e) {
  console.error(
    "配置没有完成。",
    String(e.code || e.cause?.code || "setup_failed")
      .replace(/[^a-z0-9_-]/gi, "")
      .slice(0, 45),
  );
  process.exitCode = 1;
}
