import { chromium } from "playwright-core";
import { clip, now } from "./store.js";
import { lookup } from "node:dns/promises";
import { isIP, BlockList } from "node:net";
const local = new BlockList();
for (const [addr, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["224.0.0.0", 3],
  ["198.18.0.0", 15],
])
  local.addSubnet(addr, bits);
export async function publicURL(raw) {
  const url = new URL(raw);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    url.hostname.includes(":") ||
    !url.hostname.includes(".")
  )
    throw Error("仅允许公开 HTTPS 网页");
  const hosts = isIP(url.hostname)
    ? [{ address: url.hostname }]
    : await lookup(url.hostname, { all: true, family: 4 });
  if (!hosts.length || hosts.some((h) => local.check(h.address)))
    throw Error("拒绝本地地址");
  return url.href;
}
export class Rooms {
  constructor(config) {
    this.config = config;
    this.rooms = new Map();
  }
  async get(sid) {
    if (!this.config.BROWSER_ENABLED) throw Error("浏览器未开启");
    if (this.rooms.has(sid)) return this.rooms.get(sid);
    if (this.rooms.size >= 4) throw Error("浏览器窗口已满，请先关闭空闲会话");
    this.instance ??= chromium
      .launch({ channel: "chrome", headless: true, chromiumSandbox: true })
      .catch((e) => {
        this.instance = null;
        throw e;
      });
    const browser = await this.instance;
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      acceptDownloads: false,
      serviceWorkers: "block",
    });
    await context.route("**/*", async (route) => {
      try {
        await publicURL(route.request().url());
        await route.continue();
      } catch {
        await route.abort().catch(() => {});
      }
    });
    await context.routeWebSocket("**/*", (socket) => socket.close());
    const page = await context.newPage();
    page.setDefaultTimeout(9000);
    const room = { context, page, last: now(), manual: false };
    this.rooms.set(sid, room);
    return room;
  }
  async use(sid, action, arg = "") {
    const r = await this.get(sid);
    if (r.manual) throw Error("用户正在接管浏览器");
    r.last = now();
    const p = r.page;
    if (action === "open")
      await p.goto(await publicURL(arg), {
        waitUntil: "domcontentloaded",
        timeout: 18000,
      });
    else if (action === "click")
      await p.getByText(arg, { exact: true }).first().click();
    else if (action === "screenshot") return p.screenshot({ type: "png" });
    else if (action === "handoff") {
      r.manual = true;
      return "已让出控制权，请用户在本机控制台接管。";
    } else if (action === "close") {
      await this.close(sid);
      return "已关闭";
    } else if (action !== "read") throw Error("浏览器操作无效");
    return {
      url: p.url(),
      title: await p.title(),
      text: clip(await p.locator("body").innerText(), 12000),
    };
  }
  async control(sid, evt) {
    const r = this.rooms.get(sid);
    if (!r?.manual) throw Error("尚未申请接管");
    r.last = now();
    if (evt.kind === "release") {
      r.manual = false;
      return { released: true };
    }
    const p = r.page;
    if (evt.kind === "click") await p.mouse.click(Number(evt.x), Number(evt.y));
    if (evt.kind === "wheel") await p.mouse.wheel(0, Number(evt.y));
    if (evt.kind === "text") await p.keyboard.insertText(clip(evt.text, 1000));
    if (
      evt.kind === "key" &&
      ["Enter", "Escape", "Tab", "Backspace", "ArrowDown", "ArrowUp"].includes(
        evt.key,
      )
    )
      await p.keyboard.press(evt.key);
    return {
      frame: (await p.screenshot({ type: "jpeg", quality: 74 })).toString(
        "base64",
      ),
    };
  }
  async close(sid) {
    const room = this.rooms.get(sid);
    this.rooms.delete(sid);
    await room?.context.close();
  }
  async sweep() {
    for (const [sid, r] of this.rooms)
      if (now() - r.last > 900000) await this.close(sid);
  }
  async stop() {
    this.rooms.clear();
    await (await this.instance)?.close();
  }
}
