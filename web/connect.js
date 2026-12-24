const get = (id) => document.getElementById(id);
const messages = {
  idle: [
    "连接你的飞书",
    "请先把飞书切到个人账号，确认当前身份和应用归属，再生成二维码。授权后本机自动连接。",
    "等待开始",
  ],
  opening: ["正在生成确认页", "稍后会出现飞书官方链接。", "正在准备"],
  waiting: [
    "用飞书确认创建",
    "请用个人飞书扫码，核对当前身份和应用权限后再确认。也可以点击下方按钮打开飞书。",
    "等待本人确认",
  ],
  expired: ["确认链接已过期", "如果没有完成创建，可重新生成链接。", "已过期"],
  declined: [
    "创建没有完成",
    "操作已取消或请求失败。请先在飞书确认应用是否已经创建。",
    "未连接",
  ],
  invalid: [
    "检查应用 ID",
    "请在本机配置中核对 FEISHU_APP_ID。应以 cli_ 开头，后接 16 位十六进制字符。",
    "应用 ID 无效",
  ],
  incomplete: [
    "本机配置不完整",
    "请核对应用密钥、管理员标识和模型凭据。配置文件只保留在本机。",
    "等待配置",
  ],
  occupied: [
    "端口已被使用",
    "请确认之前的服务是否仍在运行，或在配置中更换 PORT。",
    "未连接",
  ],
  restart: [
    "本机配置已修改",
    "之前启动的机器人仍在使用旧配置。请退出连接服务再重新启动，以应用新的权限和模型设置。",
    "等待重启",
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
    "远端模型仍需通过对话验证。请在测试群 @ 机器人发送 /验收，点击卡片，再试着提问。",
    "长连接已就绪",
  ],
  ready: [
    "包工头已连接",
    "先私聊发送 /验收，点「验证按钮回调」，再问「7 加 8 是多少？」。\n在个人测试群重复一次，发消息时都要从菜单 @ 包工头。",
    "长连接已就绪",
  ],
  offline: [
    "本机连接已断开",
    "请保持电脑唤醒，并确认连接服务仍在运行。",
    "离线",
  ],
};
const items = {
  mention: "群内 @",
  card: "发卡",
  click: "按钮回调",
  refresh: "原卡更新",
  model: "模型回答",
  reply: "正文送达",
  replyInThread: "话题回复",
};
function showTrials(trials) {
  const list = get("steps");
  get("trials").hidden = !trials;
  list.replaceChildren();
  if (!trials) return;
  const names = { private: "私聊", group: "群内 @", topic: "话题内 @" };
  const labels = {
    sent: "已发卡，等待点击",
    clicked: "已更新，等待提问",
    answered: "已收到模型答复回执",
    expired: "已过期，请重新验收",
  };
  for (const [key, name] of Object.entries(names)) {
    const step = document.createElement("li");
    const label = document.createElement("strong");
    label.textContent = name;
    const status = document.createElement("span");
    status.textContent = labels[trials[key]] || "待发送 /验收";
    if (trials[key] === "answered") step.className = "passed";
    step.append(label, status);
    list.append(step);
  }
}
function render({ phase, url, qr, expires, model, seen, trials }) {
  showTrials(trials);
  const evidence = get("evidence");
  if (evidence) {
    evidence.hidden = !Array.isArray(seen);
    evidence.replaceChildren();
    if (Array.isArray(seen)) {
      for (const [key, label] of Object.entries(items)) {
        const li = document.createElement("li");
        li.className = seen.includes(key) ? "yes" : "";
        li.textContent = li.className ? "✓ " + label : "待验证 · " + label;
        evidence.append(li);
      }
      const hint = document.createElement("li");
      hint.textContent = "以上事件汇总自不同对话，仅用于排查。";
      evidence.append(hint);
    }
  }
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
