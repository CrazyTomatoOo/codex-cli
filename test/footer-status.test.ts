import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripTerminalSequences, visibleWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";

import { Footer, type FooterState } from "../src/ui/footer.js";
import {
  formatContextUsage,
  formatPlanSummary,
  formatRateWindow,
  type ContextUsage,
  type PlanSummary,
  type RateWindowSummary,
} from "../src/ui/footer-segments.js";
import { BUILTIN_PALETTES, createTheme } from "../src/render/palette.js";

const HOME = "/Users/tester";
const CWD = "/Users/tester/work/codex-tui";
const theme = createTheme(BUILTIN_PALETTES.tokyo, "tokyo");

const usage: ContextUsage = { usedTokens: 45_200, totalTokens: 272_000 };
const rates: RateWindowSummary[] = [
  { label: "5h", remainingPercent: 82 },
  { label: "周", remainingPercent: 64 },
];
const plan: PlanSummary = { completed: 2, total: 5, currentStep: "优化大 diff 折叠摘要" };

function makeFooter(overrides: Partial<FooterState> = {}): Footer {
  return new Footer(
    {
      model: "gpt-6.3-astra",
      reasoningEffort: "medium",
      approvalPolicy: "on-request",
      sandbox: "read-only",
      cwd: CWD,
      homeDir: HOME,
      branch: "ticket/18-appearance",
      threadId: "01a2c761-9004-7892-bd68-22997978cdaa",
      activity: "idle",
      ...overrides,
    },
    { theme },
  );
}

const plain = (lines: readonly string[]): string[] => lines.map((line) => stripTerminalSequences(line));

function assertWidths(lines: readonly string[], width: number): void {
  for (const line of lines) {
    assert.ok(visibleWidth(line) <= width, `line exceeds ${width}: ${visibleWidth(line)}`);
    assert.equal(visibleWidth(line), width, "footer rows are padded to the full width");
  }
}

function click(overrides: Partial<TuiMouseEvent>): TuiMouseEvent {
  return {
    type: "click",
    button: "left",
    x: 0,
    y: 0,
    screenX: 0,
    screenY: 0,
    width: 120,
    height: 2,
    shift: false,
    alt: false,
    ctrl: false,
    ...overrides,
  };
}

describe("footer segment formatting", () => {
  it("renders the bar context indicator with 已用 and token counts", () => {
    const text = formatContextUsage(usage, "bar");
    assert.match(text, /^[█░]{10} 45\.2k\/272k · 17% 已用$/);
    assert.equal((text.match(/█/g) ?? []).length, 2, "17% fills two of ten cells");
  });

  it("renders the ring context indicator with the same 已用 label", () => {
    assert.equal(formatContextUsage(usage, "ring"), "◔ 45.2k/272k · 17% 已用");
    assert.match(formatContextUsage({ usedTokens: 150, totalTokens: 200 }, "ring"), /^◕ 150\/200 · 75% 已用$/);
    assert.match(formatContextUsage({ usedTokens: 0, totalTokens: 200 }, "ring"), /^○ /);
  });

  it("formats rate windows with the 剩 label", () => {
    assert.equal(formatRateWindow({ label: "5h", remainingPercent: 82 }), "5h 剩 82%");
    assert.equal(formatRateWindow({ label: "周", remainingPercent: 64 }), "周 剩 64%");
  });

  it("formats the plan summary with the current step trimmed to 18 characters", () => {
    assert.equal(formatPlanSummary(plan), "Plan 2/5 · 优化大 diff 折叠摘要");

    const long = formatPlanSummary({
      completed: 1,
      total: 3,
      currentStep: "正在实现一个非常非常长的步骤名称需要截断",
    });
    assert.equal(long, "Plan 1/3 · 正在实现一个非常非常长的步骤名称需要…");
  });
});

describe("two-line footer with status buckets", () => {
  it("puts context, rate limits and plan on line 2 at wide widths", () => {
    const lines = plain(makeFooter({ contextUsage: usage, rateLimits: rates, plan }).render(120));

    assert.equal(lines.length, 2);
    assert.match(lines[1] ?? "", /已用/);
    assert.match(lines[1] ?? "", /5h 剩 82%/);
    assert.match(lines[1] ?? "", /周 剩 64%/);
    assert.match(lines[1] ?? "", /Plan 2\/5 · 优化大 diff 折叠摘要/);
    assert.match(lines[1] ?? "", /\/quit 退出/);
    assertWidths(makeFooter({ contextUsage: usage, rateLimits: rates, plan }).render(120), 120);
  });

  it("drops the rate-limit bucket first below 90 columns and keeps context and plan", () => {
    const rows = plain(makeFooter({ contextUsage: usage, rateLimits: rates, plan }).render(80));

    assert.equal(rows.length, 2);
    assert.match(rows[1] ?? "", /已用/);
    assert.match(rows[1] ?? "", /Plan 2\/5/);
    assert.equal((rows[1] ?? "").includes("剩"), false);
    assertWidths(makeFooter({ contextUsage: usage, rateLimits: rates, plan }).render(80), 80);
  });

  it("squeezes to one core line below 60 columns", () => {
    const rows = plain(makeFooter({ contextUsage: usage, rateLimits: rates, plan }).render(50));

    assert.equal(rows.length, 1);
    assert.match(rows[0] ?? "", /gpt-6\.3-astra/);
    assert.match(rows[0] ?? "", /已用/);
    assertWidths(makeFooter({ contextUsage: usage, rateLimits: rates, plan }).render(50), 50);
  });

  it("hides the plan segment when there is no active plan", () => {
    const rows = plain(makeFooter({ contextUsage: usage, rateLimits: rates }).render(120));
    assert.equal((rows[1] ?? "").includes("Plan "), false);
  });

  it("colours low rate limits amber below 20% and red below 5%", () => {
    const amber = makeFooter({ rateLimits: [{ label: "5h", remainingPercent: 15 }] }).render(120)[1] ?? "";
    assert.match(amber, /38;2;224;175;104/, "amber at 15% remaining");

    const red = makeFooter({ rateLimits: [{ label: "5h", remainingPercent: 3 }] }).render(120)[1] ?? "";
    assert.match(red, /38;2;247;118;142/, "red at 3% remaining");
  });

  it("shows the running spinner and transient hint alongside the new buckets", () => {
    const rows = plain(
      makeFooter({ contextUsage: usage, activity: "running", spinner: "⠹", transient: "⚠ 服务端重试中" }).render(120),
    );
    assert.match(rows[1] ?? "", /⠹ 运行中/);
    assert.match(rows[1] ?? "", /⚠ 服务端重试中/);
  });

  it("keeps every line within budget across widths and CJK values", () => {
    const footer = makeFooter({
      model: "模型名称",
      contextUsage: { usedTokens: 123_456, totalTokens: 272_000 },
      rateLimits: [
        { label: "5h", remainingPercent: 12 },
        { label: "周", remainingPercent: 2 },
      ],
      plan: { completed: 9, total: 12, currentStep: "正在实现的超长中文步骤名称必须被截断" },
      transient: "⚠ 正在重试中，请稍候",
    });

    for (const width of [120, 100, 90, 89, 80, 70, 60, 59, 50, 40, 30, 20, 12, 5, 1]) {
      const lines = footer.render(width);
      assert.ok(lines.length >= 1 && lines.length <= 2);
      assertWidths(lines, width);
    }
  });
});

describe("clickable density indicator", () => {
  it("invokes the callback when the right-aligned indicator is clicked", () => {
    let clicks = 0;
    const footer = new Footer(
      { model: "m", cwd: CWD, homeDir: HOME, activity: "idle" },
      { theme, onDensityClick: () => (clicks += 1) },
    );
    footer.render(120);

    const result = footer.handleMouse(click({ x: 116 }));
    assert.deepEqual(result, { handled: true });
    assert.equal(clicks, 1);
  });

  it("ignores clicks elsewhere and uses only plain text styling for the indicator", () => {
    let clicks = 0;
    const footer = new Footer(
      { model: "m", cwd: CWD, homeDir: HOME, activity: "idle" },
      { theme, onDensityClick: () => (clicks += 1) },
    );
    const line = footer.render(120)[0] ?? "";

    assert.doesNotMatch(line, /48;2|7m/, "no bright background block behind the density label");
    assert.equal((plain([line])[0] ?? "").trimEnd().endsWith("密度:标准"), true);

    assert.equal(footer.handleMouse(click({ x: 10 })), undefined);
    assert.equal(footer.handleMouse(click({ x: 116, y: 1 })), undefined, "line 2 is not the indicator row");
    assert.equal(footer.handleMouse(click({ x: 116, width: 80 })), undefined, "indicator is hidden below 90");
    assert.equal(clicks, 0);
  });
});