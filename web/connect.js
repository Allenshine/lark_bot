const get = (id) => document.getElementById(id);
const messages = {
  idle: [
    "连接你的飞书",
    "在飞书里确认创建专用应用。完成授权后，本机将自动检查身份并连接。",
    "等待开始",
  ],
  opening: ["正在生成确认页", "稍后会出现飞书官方链接。", "正在准备"],
  waiting: [
    "用飞书确认创建",
    "用测试账号打开飞书，扫描右侧二维码。也可以点击下方按钮，在飞书官方页面核对应用和权限。",
    "等待本人确认",
  ],
  expired: ["确认链接已过期", "如果没有完成创建，可重新生成链接。", "已过期"],
  declined: [
    "创建没有完成",
    "操作已取消或请求失败。请先在飞书确认应用是否已经创建。",
    "未连接",
  ],
  unpaired: [
    "需要管理员标识",
    "请在本机配置中核对 ADMIN_IDS 和 ALLOWED_USERS。不要把密钥发到聊天中。",
    "等待配置",
  ],
  starting: [
    "正在连接机器人",
    "已保存本机配置。正在检查身份和飞书长连接。",
    "连接中",
  ],
  model: [
    "飞书已连接",
    "本机模型当前不可用。检查模型服务和模型列表后，页面会自动更新。",
    "等待模型",
  ],
  failed: [
    "暂时无法接入",
    "请检查应用是否已发布、是否启用机器人能力和长连接订阅。本机服务将继续检查。",
    "连接未就绪",
  ],
  online: [
    "飞书已连接",
    "远端模型仍需通过对话验证。请在测试群 @ 机器人发送 /debug。",
    "长连接已就绪",
  ],
  ready: [
    "包工头已连接",
    "将机器人加入测试群，@ 它发送 /debug，再试试「10 秒后提醒我喝水」。\n此状态表示长连接和模型已就绪，群内事件送达还需实际发消息验证。",
    "长连接已就绪",
  ],
  offline: [
    "本机连接已断开",
    "请保持电脑唤醒，并确认连接服务仍在运行。",
    "离线",
  ],
};
function render({ phase, url, qr, expires, model }) {
  const [title, desc, state] = messages[phase] || messages.offline;
  get("title").textContent = title;
  get("state").textContent = state;
  get("description").textContent = desc;
  get("start").hidden = !["idle", "expired", "declined"].includes(phase);
  get("launch").hidden = !url;
  get("code").hidden = !qr;
  if (qr) get("code").src = qr;
  else get("code").removeAttribute("src");
  if (url) get("launch").href = url;
  else get("launch").removeAttribute("href");
  get("time").textContent = expires
    ? "有效至 " + new Date(expires).toLocaleTimeString()
    : model || "";
}
let running = false;
async function update(method = "GET") {
  if (running) return;
  running = true;
  try {
    const result = await fetch(location.pathname + "/state", {
      method,
      headers: { "x-pairing": "local" },
      cache: "no-store",
    });
    if (!result.ok) throw Error();
    render(await result.json());
  } catch {
    render({ phase: "offline" });
  } finally {
    running = false;
  }
}
get("start").onclick = () => update("POST");
await update();
setInterval(() => update(), 3000);
