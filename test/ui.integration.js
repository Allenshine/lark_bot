import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { fixture, response } from "./fixtures.js";
import { consoleServer } from "../src/control.js";
import { Rooms } from "../src/browser.js";

test(
  "desktop and phone workbench: decisions, story, stats and message form",
  { timeout: 45000 },
  async (t) => {
    const { engine, send, db } = await fixture(t, async () =>
      response("收到建议"),
    );
    const server = consoleServer(engine);
    const url = await server.listen();
    t.after(() => server.close());
    const browser = await chromium.launch({
      channel: "chrome",
      headless: true,
      chromiumSandbox: true,
    });
    t.after(() => browser.close());
    const page = await browser.newPage({
      viewport: { width: 1330, height: 900 },
    });
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));
    page.setDefaultTimeout(7000);
    const setup = async (text) => send(text, { chat: "studio" });
    await setup("核对下周计划");
    await setup("/remember 交付方案 | 周二内部体验");
    await setup("/remember 交付方案 | 周三开放体验");
    await setup("/story new " + db.list("page")[0].key);
    const s = db.list("story")[0];
    await setup("/story ask " + s.id + " | 周三 | 开放日期 | 周三 | 周四");
    await page.goto(url);
    const click = (name) =>
      page.getByRole("button", { name, exact: true }).click();
    const seen = (text) =>
      page
        .locator("#feed")
        .getByText(text, { exact: false })
        .first()
        .waitFor({ state: "visible" });
    await click("详情");
    await seen("本轮详情");
    await click("交接");
    await seen("答复摘录");
    await click("保存到当前会话知识库");
    await seen("已存入当前会话");
    await click("返回");
    await click("选择 B");
    await seen("当前决定");
    await click("需求");
    await seen("已澄清 1 / 1");
    await click("查看合并预览");
    await seen("周四开放体验");
    await click("统计");
    await seen("中位耗时");
    await click("近 30 天");
    await seen("已回答 1 / 1");
    await click("接入检查");
    await seen("本次已观察到");
    await seen("群内 @");
    await click("执行记录");
    await seen("事件字段");
    await page.locator("#phrase").fill("下周计划");
    await click("检索");
    await seen("核对下周计划");
    await page.getByRole("button", { name: "查看本轮" }).first().click();
    await page.getByText("本轮详情").waitFor({ state: "visible" });
    await page
      .locator("#execution")
      .getByText("原始请求")
      .waitFor({ state: "visible" });
    await click("关闭详情");
    await click("知识库");
    await seen("交付方案");
    await page.locator("#knowledge-query").fill("开放体验");
    await click("搜索");
    await click("定位原文");
    await click("与上一版对比");
    await page
      .locator(".change-remove")
      .getByText("周二内部体验")
      .waitFor({ state: "visible" });
    await page
      .locator(".change-add")
      .getByText("周三开放体验")
      .waitFor({ state: "visible" });
    await click("关闭阅读");
    await click("重置");
    await click("会话");
    await page.locator("#text").fill("/ack 请确认进度");
    await page.locator("#text").press("Enter");
    await click("我已确认");
    await seen("确认已完成");
    await page.setViewportSize({ width: 390, height: 844 });
    await click("接入检查");
    await seen("本次已观察到");
    assert.ok(
      await page.locator("body").evaluate((e) => e.scrollWidth <= innerWidth),
    );
    await click("统计");
    await seen("中位耗时");
    assert.equal(
      await page
        .locator("body")
        .evaluate((e) => e.scrollWidth <= window.innerWidth),
      true,
    );
    await click("会话");
    await page.locator("#text").fill("/chart bar | 完成工作 | 甲=3 | 乙=6");
    await page.locator("#text").press("Enter");
    await seen("完成工作");
    assert.equal(await page.locator("#feed .chart progress").count(), 2);
    const ask = async (q) => {
      await page.locator("#text").fill(q);
      await page.locator("#text").press("Enter");
    };
    await send("/name 排期", { chat: "studio", thread: "test", root: "plan" });
    await ask("/wake 排期 | 帮我检查周五的排期");
    await seen("确认跨会话任务");
    await click("确认投递");
    await engine.drain();
    await engine.delivery.retryUpdates([]);
    await seen("目标会话已处理");
    assert.equal(db.list("run", "studio/plan").length, 1);
    await ask("/parallel 评估计划 | 查看设计 | 核对联调 | 检查资源");
    await seen("查看完整结果");
    while (engine.work.active.size)
      await Promise.all([...engine.work.active.values()].map((x) => x.job));
    await engine.drain();
    await engine.delivery.retryUpdates([]);
    await seen("后台分析已结束");
    await click("查看 2");
    await seen("返回任务列表");
    assert.ok(
      await page
        .locator("#feed")
        .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    );
    await click("返回任务列表");
    await seen("已完成 3 / 3");
    assert.deepEqual(errors, []);
  },
);

test(
  "browser handoff keeps sessions isolated, supports pointer, text, screenshot and release",
  { timeout: 25000 },
  async (t) => {
    const rooms = new Rooms({ BROWSER_ENABLED: true });
    t.after(() => rooms.stop());
    const r = await rooms.get("one");
    await r.page.setContent(
      '<label>Search<input autofocus></label><button>Save</button><output></output><script>document.querySelector("button").onclick=()=>document.querySelector("output").textContent=document.querySelector("input").value</script>',
    );
    const other = await rooms.get("two");
    assert.notEqual(r.context, other.context);
    await rooms.use("one", "handoff");
    await assert.rejects(rooms.use("one", "read"));
    await assert.rejects(rooms.control("two", { kind: "text", text: "wrong" }));
    const shot = await rooms.control("one", { kind: "text", text: "已输入" });
    assert.equal(Buffer.from(shot.frame, "base64").readUInt16BE(0), 0xffd8);
    const rect = await r.page.getByText("Save").boundingBox();
    await rooms.control("one", { kind: "click", x: rect.x + 6, y: rect.y + 6 });
    assert.equal(
      (await rooms.control("one", { kind: "release" })).released,
      true,
    );
    assert.match((await rooms.use("one", "read")).text, /已输入/);
    await rooms.close("one");
    assert.equal(rooms.rooms.size, 1);
  },
);
test(
  "setup page generates an official confirmation link and erases the QR once connected",
  { timeout: 25000 },
  async (t) => {
    const { pairingPage } = await import("../src/pairing.js");
    const state = { phase: "idle" };
    const service = pairingPage({
      port: 0,
      initiate() {
        Object.assign(state, {
          phase: "waiting",
          url: "https://open.feishu.cn/page/launcher?sample=1",
          expires: Date.now() + 120000,
        });
      },
      getStatus: () => state,
    });
    const link = await service.listen();
    t.after(() => service.close());
    const browser = await chromium.launch({
      channel: "chrome",
      headless: true,
      chromiumSandbox: true,
    });
    t.after(() => browser.close());
    const page = await browser.newPage({
      viewport: { width: 390, height: 850 },
    });
    await page.goto(link);
    await page.getByRole("button", { name: "生成飞书授权码" }).click();
    await page.getByText("等待本人确认").waitFor();
    await page.locator("#code").evaluate((img) => img.decode());
    assert.equal(await page.locator("#launch").getAttribute("href"), state.url);
    assert.ok(
      await page
        .locator("body")
        .evaluate((e) => e.scrollWidth <= window.innerWidth),
    );
    state.phase = "ready";
    state.trials = { private: "answered", group: "clicked", topic: "sent" };
    state.seen = [
      "mention",
      "card",
      "click",
      "refresh",
      "reply",
      "model",
      "ou_hidden",
    ];
    await page.reload();
    await page.getByText("长连接已就绪").waitFor();
    await page.getByText("✓ 按钮回调").waitFor();
    await page.getByText("已收到模型答复回执").waitFor();
    await page.getByText("已更新，等待提问").waitFor();
    await page.getByText("已发卡，等待点击").waitFor();
    await page.getByText("待验证 · 话题回复").waitFor();
    assert.ok(!(await page.textContent("body")).includes("ou_hidden"));
    assert.ok(
      await page
        .locator("body")
        .evaluate((e) => e.scrollWidth <= window.innerWidth),
    );
    assert.equal(await page.locator("#code").getAttribute("src"), null);
    assert.equal(await page.locator("#launch").getAttribute("href"), null);
  },
);
