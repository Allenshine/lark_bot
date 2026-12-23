import test from "node:test";
import assert from "node:assert/strict";
import {
  exactCalculation,
  verifyCalculation,
  localAnalysis,
  checkedReport,
  dateSource,
  verifyTime,
} from "../src/local-analysis.js";

test("the arithmetic check is exact for signed decimal operands and terminating division", () => {
  for (const [raw, expected] of [
    ["请帮我计算 0.1 加 0.2", "0.3"],
    ["-9.2 减去 -4.1", "-5.1"],
    ["23 × 1.05", "24.15"],
    ["计算 3 除以 64", "0.046875"],
    ["7 乘以 0", "0"],
    ["-3.45 ÷ -2.3", "1.5"],
    ["计算 99999999999999 × 99999999999999", "9999999999999800000000000001"],
  ])
    assert.equal(exactCalculation(raw), expected, raw);
  const steps = [];
  assert.equal(
    verifyCalculation("8", "82", (s) => steps.push(s)),
    "8",
  );
  assert.equal(steps.length, 1);
});
test("the arithmetic check does not guess dates, units, zero division or embedded instructions", () => {
  for (const x of [
    "2028-12",
    " 2028-12 ",
    "12/31",
    "7 除以 0",
    "7 除以 3",
    "2+3+4",
    "2+3，还要理由",
    "请计算 2 加 3 公斤",
    "3 * alert(0)",
    "一加二",
    "7e4+6",
    "1.02.3 乘 4",
  ])
    assert.equal(exactCalculation(x), undefined, x);
});
test("an independent analysis has no transport fields or unrelated history, with explicit continuity when requested", () => {
  const plan = (question, goal = "会前准备") =>
    localAnalysis({ source: "worker" }, [
      { role: "system", content: "setup" },
      {
        role: "user",
        content: JSON.stringify({
          request: "计划在周五发布",
          sent: 1923123456789,
        }),
      },
      { role: "assistant", content: "确认库存" },
      {
        role: "user",
        content: JSON.stringify({
          goal,
          question,
          additional: [{ text: "简短说明", at: 1234567890123 }],
        }),
      },
    ]);
  const current = plan("列出可能风险");
  assert.doesNotMatch(JSON.stringify(current), /库存|周五|\d{13}/);
  const continued = plan("基于刚才的讨论重新整理");
  assert.match(JSON.stringify(continued), /周五/);
  assert.match(JSON.stringify(continued), /简短说明/);
  assert.doesNotMatch(JSON.stringify(continued), /\d{13}/);
  assert.equal(
    localAnalysis({ source: "worker", review: true }, []),
    undefined,
  );
});
test("a report uses its own data only and retains explicit failures and cancellations", () => {
  const answers = [
    { question: "第一个", state: "complete", answer: "成本为 45 元" },
    { question: "第二个", state: "cancelled" },
    { question: "第三个", state: "failed", error: "timeout" },
  ];
  const plan = localAnalysis({ source: "analysis" }, [
    {
      role: "user",
      content: JSON.stringify({
        request: "汇总\n" + JSON.stringify({ goal: "复盘", answers }),
        sent: 1888888999000,
      }),
    },
  ]);
  const out = checkedReport(plan, "成本为 54 元。全部成功。1888888999000");
  assert.match(out, /45 元/);
  assert.match(out, /已取消/);
  assert.match(out, /失败/);
  assert.doesNotMatch(out, /54 元|全部成功|\d{13}/);
});
test("an inconsistent date extraction points to the supplied sentence without treating scheduling questions as extraction", () => {
  const source = dateSource("小吴星期二下午三点交接，什么时候交接？");
  assert.equal(verifyTime(source, "星期二下午三点"), "星期二下午三点");
  assert.match(verifyTime(source, "周四四点"), /小吴星期二下午三点交接/);
  assert.doesNotMatch(verifyTime(source, "周四四点"), /周四/);
  assert.equal(dateSource("周五完成，顺延两天是周几？"), undefined);
  assert.equal(dateSource("明天几点？"), undefined);
});
