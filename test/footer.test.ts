import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

import { Footer, shortenPath, shortenThreadId, type FooterState } from "../src/ui/footer.js";

const HOME = "/Users/tester";
const CWD = "/Users/tester/work/codex-tui";

function makeFooter(overrides: Partial<FooterState> = {}): Footer {
  return new Footer({
    model: "gpt-6.3-astra",
    reasoningEffort: "medium",
    approvalPolicy: "on-request",
    sandbox: "read-only",
    cwd: CWD,
    homeDir: HOME,
    branch: "ticket/15-skeleton",
    threadId: "01a2c761-9004-7892-bd68-22997978cdaa",
    activity: "idle",
    ...overrides,
  });
}

const plain = (lines: readonly string[]): string[] => lines.map((line) => stripTerminalSequences(line));

function assertWidths(lines: readonly string[], width: number, label: string): void {
  for (const line of lines) {
    assert.ok(visibleWidth(line) <= width, `${label}: line exceeds ${width} cells (${visibleWidth(line)})`);
    assert.equal(visibleWidth(line), width, `${label}: line is padded to the full width`);
  }
}

describe("Footer at wide terminals", () => {
  it("renders exactly two lines with model/effort, approval/sandbox, shortened cwd and branch", () => {
    const lines = plain(makeFooter().render(120));

    assert.equal(lines.length, 2);
    assert.match(lines[0] ?? "", /gpt-6\.3-astra · medium/);
    assert.match(lines[0] ?? "", /on-request\/read-only/);
    assert.match(lines[0] ?? "", /~\/work\/codex-tui/);
    assert.match(lines[0] ?? "", /\(ticket\/15-skeleton\)/);
    assert.equal((lines[0] ?? "").trimEnd().endsWith("密度:标准"), true, "the density indicator is the rightmost item");

    assert.match(lines[1] ?? "", /Thread 01a2c761/);
    assert.match(lines[1] ?? "", /空闲/);
    assert.equal((lines[1] ?? "").trimEnd().endsWith("/quit 退出"), true);
    assertWidths(makeFooter().render(120), 120, "120 columns");
  });

  it("omits a missing effort instead of printing an empty middle dot", () => {
    const [line] = plain(makeFooter({ reasoningEffort: null }).render(120));
    assert.match(line ?? "", /gpt-6\.3-astra {2}│/);
    assert.equal(/\u00b7 {2}│/.test(line ?? ""), false);
  });

  it("hides the plan-less density indicator below 90 columns and keeps the essential buckets", () => {
    const lines = plain(makeFooter().render(80));

    assert.equal(lines.length, 2);
    assert.match(lines[0] ?? "", /gpt-6\.3-astra/);
    assert.match(lines[0] ?? "", /~\/work\/codex-tui/);
    assert.equal((lines[0] ?? "").includes("密度:"), false, "density indicator yields to model and cwd");
    assert.equal((lines[0] ?? "").includes("read-only"), false, "approval/sandbox is a secondary bucket at 80 columns");
    assertWidths(makeFooter().render(80), 80, "80 columns");
  });

  it("shows the running spinner and the transient hint", () => {
    const lines = plain(makeFooter({ activity: "running", spinner: "⠹", transient: "⚠ 服务端重试中" }).render(120));

    assert.match(lines[1] ?? "", /⠹ 运行中/);
    assert.match(lines[1] ?? "", /⚠ 服务端重试中/);
  });
});

describe("Footer at narrow terminals", () => {
  it("collapses to a single core line below 60 columns", () => {
    const lines = plain(makeFooter().render(50));

    assert.equal(lines.length, 1, "spec: <60 columns squeezes to one core line");
    assert.match(lines[0] ?? "", /gpt-6\.3-astra/);
    assert.match(lines[0] ?? "", /codex-tui/);
    assertWidths(makeFooter().render(50), 50, "50 columns");
  });

  it("never exceeds the width or wraps at any tested width", () => {
    for (const width of [120, 100, 90, 89, 80, 70, 60, 59, 50, 40, 30, 20, 12, 5, 1]) {
      assertWidths(makeFooter({ transient: "⚠ a very long transient hint that must be truncated somewhere" }).render(width), width, `${width} columns`);
    }
  });

  it("stays within budget with wide CJK content in every field", () => {
    const footer = makeFooter({
      model: "模型名称",
      reasoningEffort: "中等",
      approvalPolicy: "按需审批",
      sandbox: "只读沙箱",
      cwd: "/Users/tester/项目/非常长的目录名称/子目录",
      branch: "分支/中文分支名",
      transient: "⚠ 正在重试中，请稍候",
    });
    for (const width of [120, 80, 60, 40, 20]) {
      assertWidths(footer.render(width), width, `CJK at ${width} columns`);
    }
  });
});

describe("Footer caching", () => {
  it("returns the same array while nothing changed and a fresh one after update", () => {
    const footer = makeFooter();
    const first = footer.render(100);
    assert.equal(footer.render(100), first);

    footer.update({ activity: "running" });
    const second = footer.render(100);
    assert.notEqual(second, first);
    assert.match(plain(second)[1] ?? "", /运行中/);
  });

  it("keeps the state it was given", () => {
    const footer = makeFooter();
    footer.update({ model: "other-model", density: "verbose" });

    assert.equal(footer.state.model, "other-model");
    assert.equal(footer.state.density, "verbose");
    assert.match(plain(footer.render(120))[0] ?? "", /other-model/);
    assert.equal((plain(footer.render(120))[0] ?? "").trimEnd().endsWith("密度:详细"), true);
  });
});

describe("footer text helpers", () => {
  it("shortens the home directory to a tilde", () => {
    assert.equal(shortenPath("/Users/tester", HOME, 40), "~");
    assert.equal(shortenPath("/Users/tester/work/codex-tui", HOME, 40), "~/work/codex-tui");
  });

  it("collapses a long path to its trailing segments", () => {
    const long = "/Users/tester/projects/very/deep/nested/tree/codex-tui";
    const shortened = shortenPath(long, HOME, 24);

    assert.ok(visibleWidth(shortened) <= 24, `${shortened} fits in 24`);
    assert.match(shortened, /codex-tui|nested/);
    assert.ok(shortened.includes("…"), "an ellipsis marks the dropped prefix");
  });

  it("shortens a thread id to its leading segment", () => {
    assert.equal(shortenThreadId("01a2c761-9004-7892-bd68-22997978cdaa"), "01a2c761");
    assert.equal(shortenThreadId("short"), "short");
  });
});