import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripTerminalSequences, visibleWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";

import { createCardContext, type CardContext } from "../src/ui/cards/base-card.js";
import { ErrorCard } from "../src/ui/cards/error.js";
import { PlanCard, PlanTextCard } from "../src/ui/cards/plan.js";

const plain = (lines: readonly string[]): string[] => lines.map((line) => stripTerminalSequences(line));
const bodyRows = (lines: readonly string[]): string[] => plain(lines).slice(1, -1).map((line) => line.slice(2, -2).trimEnd());

function planCard(density: "compact" | "standard" | "verbose" = "standard"): { card: PlanCard; context: CardContext } {
  const context = createCardContext({ density });
  return { card: new PlanCard({ id: "plan-1", context }), context };
}

function clickTitle(): TuiMouseEvent {
  return {
    type: "click",
    button: "left",
    x: 3,
    y: 0,
    screenX: 3,
    screenY: 0,
    width: 80,
    height: 4,
    shift: false,
    alt: false,
    ctrl: false,
  };
}

describe("PlanCard", () => {
  it("renders ✔ / ▸ / ○ step markers and the completed count", () => {
    const { card } = planCard();
    card.setPlan({
      steps: [
        { step: "读取规格", status: "completed" },
        { step: "实现卡片", status: "inProgress" },
        { step: "补测试", status: "pending" },
      ],
    });

    const lines = card.render(80);
    const rows = bodyRows(lines);
    assert.equal(rows[0]?.trim(), "✔ 读取规格");
    assert.equal(rows[1]?.trim(), "▸ 实现卡片");
    assert.equal(rows[2]?.trim(), "○ 补测试");
    assert.match(plain(lines)[0] ?? "", /1\/3/);
    assert.match(lines[1] ?? "", /38;2;158;206;106/, "completed is green");
    assert.match(lines[2] ?? "", /38;2;122;162;247/, "in progress is accent");
    assert.match(lines[3] ?? "", /38;2;103;113;144/, "pending is muted");
  });

  it("updates the same card in place when turn/plan/updated arrives again", () => {
    const { card } = planCard();
    card.setPlan({ steps: [{ step: "one", status: "inProgress" }] });
    const before = card.render(80);

    card.setPlan({
      steps: [
        { step: "one", status: "completed" },
        { step: "two", status: "inProgress" },
      ],
    });
    const after = card.render(80);

    assert.notEqual(after, before, "the cache is invalidated");
    const rows = bodyRows(after);
    assert.equal(rows[0]?.trim(), "✔ one");
    assert.equal(rows[1]?.trim(), "▸ two");
    assert.match(plain(after)[0] ?? "", /1\/2/);
  });

  it("folds more than 8 completed steps into an expandable summary", () => {
    const { card } = planCard();
    const steps = [
      ...Array.from({ length: 10 }, (_, index) => ({ step: `done ${String(index + 1)}`, status: "completed" as const })),
      { step: "current", status: "inProgress" as const },
      { step: "later", status: "pending" as const },
    ];
    card.setPlan({ steps });

    const folded = bodyRows(card.render(100));
    assert.equal(folded[0]?.trim(), "✔ 已折叠 10 个已完成步骤（展开查看）");
    assert.equal(folded.includes("✔ done 1"), false);
    assert.equal(folded.at(-2)?.trim(), "▸ current");
    assert.equal(folded.at(-1)?.trim(), "○ later");

    card.handleMouse(clickTitle());
    const expanded = bodyRows(card.render(100));
    assert.equal(expanded.filter((row) => row.trim().startsWith("✔ done")).length, 10);
    assert.equal(expanded.filter((row) => row.trim().startsWith("✔")).length, 10, "summary line gone when expanded");
    assert.equal(expanded.some((row) => row.includes("已折叠")), false);
    assert.equal(expanded.at(-1)?.trim(), "○ later");
  });

  it("keeps all completed steps visible when there are 8 or fewer", () => {
    const { card } = planCard();
    card.setPlan({
      steps: Array.from({ length: 8 }, (_, index) => ({ step: `done ${String(index + 1)}`, status: "completed" as const })),
    });

    const rows = bodyRows(card.render(100));
    assert.equal(rows.filter((row) => row.trim().startsWith("✔ done")).length, 8);
    assert.equal(rows.some((row) => row.includes("已折叠")), false);
  });

  it("shows the explanation as a dim footer", () => {
    const { card } = planCard();
    card.setPlan({ steps: [{ step: "one", status: "inProgress" }], explanation: "先做最小切片" });

    assert.match(plain(card.render(100)).at(-1) ?? "", /先做最小切片/);
  });

  it("exports steps and the current step for the footer", () => {
    const { card } = planCard();
    card.setPlan({
      steps: [
        { step: "done", status: "completed" },
        { step: "正在实现的步骤名称超过十八个字需要截断", status: "inProgress" },
      ],
    });

    assert.equal(card.completedCount, 1);
    assert.equal(card.totalCount, 2);
    assert.equal(card.currentStep, "正在实现的步骤名称超过十八个字需要截断");
    assert.match(card.plainText(), /✔ done/);
    assert.match(card.plainText(), /▸ 正在实现/);
  });

  it("stays within the width with long CJK steps", () => {
    const { card } = planCard();
    card.setPlan({ steps: [{ step: "很长的中文步骤描述".repeat(20), status: "inProgress" }] });
    for (let width = 1; width <= 64; width++) {
      for (const line of card.render(width)) assert.ok(visibleWidth(line) <= width, `${width}: ${visibleWidth(line)}`);
    }
  });
});

describe("PlanTextCard", () => {
  it("renders a plain-text plan item as a Markdown text card", () => {
    const context = createCardContext();
    const card = new PlanTextCard({ id: "plan-text-1", context, text: "# 方案\n\n- 步骤一\n- 步骤二" });

    const text = plain(card.render(60)).join("\n");
    assert.match(plain(card.render(60))[0] ?? "", /计划/);
    assert.match(text, /方案/);
    assert.match(text, /步骤一/);
    assert.equal(card.plainText(), "# 方案\n\n- 步骤一\n- 步骤二");
  });

  it("keeps its Markdown body inside the card width", () => {
    const context = createCardContext();
    const card = new PlanTextCard({ id: "p2", context, text: "中文内容".repeat(50) });
    for (let width = 1; width <= 64; width++) {
      for (const line of card.render(width)) assert.ok(visibleWidth(line) <= width, `${width}: ${visibleWidth(line)}`);
    }
  });
});

describe("ErrorCard", () => {
  it("is a red bordered card whose collapsed header carries the error", () => {
    const context = createCardContext();
    const card = new ErrorCard({
      id: "error-1",
      context,
      message: "unexpected status 401 Unauthorized",
      details: "auth token expired\ncodexErrorInfo: unauthorized",
    });

    const lines = card.render(100);
    const header = plain(lines)[0] ?? "";
    assert.match(header, /✗ Turn 失败 · unexpected status 401 Unauthorized/);
    assert.match(header, /展开/);
    assert.match(lines[0] ?? "", /38;2;247;118;142/, "red border");
    assert.doesNotMatch(plain(lines).join("\n"), /auth token expired/, "diagnostics stay collapsed");
  });

  it("reveals diagnostics when the header is clicked", () => {
    const context = createCardContext();
    const card = new ErrorCard({ id: "error-1", context, message: "boom", details: "stack line 1\nstack line 2" });
    assert.equal(card.isExpanded(), false);

    card.handleMouse(clickTitle());
    const rows = bodyRows(card.render(100));
    assert.deepEqual(rows.map((row) => row.trim()), ["stack line 1", "stack line 2"]);
    assert.match(plain(card.render(100))[0] ?? "", /收起/);
  });

  it("exports the message and diagnostics as plain text", () => {
    const context = createCardContext();
    const card = new ErrorCard({ id: "e", context, message: "boom", details: "detail" });
    assert.equal(card.plainText(), "Turn 失败 · boom\n\ndetail");

    const document = card.fullViewDocument();
    assert.ok(document);
    assert.match(document.plainText(), /detail/);
  });

  it("stays within the width", () => {
    const context = createCardContext();
    const card = new ErrorCard({ id: "e", context, message: "错误".repeat(100), details: "细节".repeat(100) });
    card.togglePin();
    for (let width = 1; width <= 64; width++) {
      for (const line of card.render(width)) assert.ok(visibleWidth(line) <= width, `${width}: ${visibleWidth(line)}`);
    }
  });
});