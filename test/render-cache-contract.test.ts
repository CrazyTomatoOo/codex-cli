import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { visibleWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";

import { createCardContext, type CardContext } from "../src/ui/cards/base-card.js";
import { AssistantMarkdownCard, type MarkdownSink } from "../src/ui/cards/assistant-markdown.js";
import { CommandCard } from "../src/ui/cards/command.js";
import { ErrorCard } from "../src/ui/cards/error.js";
import { FileChangeCard } from "../src/ui/cards/file-change.js";
import { McpCard } from "../src/ui/cards/mcp.js";
import { NoticeCard } from "../src/ui/cards/notice-line.js";
import { PlanCard, PlanTextCard } from "../src/ui/cards/plan.js";
import { ReasoningCard } from "../src/ui/cards/reasoning.js";
import { TurnErrorCard } from "../src/ui/cards/turn-error.js";
import { UserMessageCard } from "../src/ui/cards/user-message.js";
import { WebSearchCard } from "../src/ui/cards/web-search.js";

/**
 * Ticket #26 invariant (`performance-and-windowing.md` §1.1):
 *
 * > 所有卡片组件缓存 `render(width)` 结果…缓存命中时返回**同一 `readonly string[]` 引用**。
 *
 * pi-tui's `TuiAltScreen.doRender()` drops `reusableOutput` whenever `contentChanged` is
 * true, so the layout re-calls `render()` on every mounted child of every frame. If a card
 * rebuilds its array on an unchanged frame, the whole layout layer stops being pointer-
 * compared and a long session degrades to the "no cache" control the spec measured at
 * ~193 ms per idle frame for 200 turns.
 */

const WIDTH = 80;

function assertSameReference(card: { render(width: number): readonly string[] }, label: string): void {
  const first = card.render(WIDTH);
  const second = card.render(WIDTH);
  assert.equal(second, first, `${label}: render(width) returns the same array reference while unchanged`);
  for (const line of first) {
    assert.ok(visibleWidth(line) <= WIDTH, `${label}: every row fits the width`);
  }
}

const SPINNER = {
  type: "click",
  button: "left",
  x: 0,
  y: 0,
  width: WIDTH,
  modifiers: { shift: false, alt: false, ctrl: false, meta: false },
} as unknown as TuiMouseEvent;

describe("render cache contract: every card type", () => {
  const context = (): CardContext => createCardContext();

  it("CommandCard", () => {
    const card = new CommandCard({
      id: "cmd-1",
      context: context(),
      command: "pnpm test",
      status: "completed",
      exitCode: 0,
      durationMs: 1200,
    });
    card.update({ aggregatedOutput: "ok\nok\nok" });
    assertSameReference(card, "CommandCard");
  });

  it("FileChangeCard", () => {
    const card = new FileChangeCard({
      id: "fc-1",
      context: context(),
      changes: [
        {
          path: "src/a.ts",
          kind: "update",
          movePath: null,
          diff: "@@ -1,2 +1,3 @@\n-const a = 1;\n+const a = 2;\n+const b = 3;\n",
        },
      ],
    });
    assertSameReference(card, "FileChangeCard");
  });

  it("McpCard", () => {
    const card = new McpCard({
      id: "mcp-1",
      context: context(),
      server: "filesystem",
      tool: "read",
      arguments: { path: "/tmp/a" },
      status: "completed",
      resultText: "done",
    });
    assertSameReference(card, "McpCard");
  });

  it("WebSearchCard", () => {
    const card = new WebSearchCard({
      id: "ws-1",
      context: context(),
      query: "pi-tui",
      results: [{ title: "pi-tui", url: "https://example.com" }],
    });
    assertSameReference(card, "WebSearchCard");
  });

  it("ReasoningCard", () => {
    const card = new ReasoningCard({ id: "r-1", context: context() });
    card.setSummary(["第一段", "第二段"]);
    card.setRaw(["原始推理"]);
    assertSameReference(card, "ReasoningCard");
  });

  it("PlanCard and PlanTextCard", () => {
    const plan = new PlanCard({ id: "plan-1", context: context() });
    plan.setPlan({ steps: [{ step: "a", status: "completed" }, { step: "b", status: "inProgress" }], explanation: null });
    assertSameReference(plan, "PlanCard");
    assertSameReference(
      new PlanTextCard({ id: "plan-2", context: context(), text: "plan **text**" }),
      "PlanTextCard",
    );
  });

  it("ErrorCard", () => {
    assertSameReference(
      new ErrorCard({ id: "e-1", context: context(), message: "boom", details: "diag" }),
      "ErrorCard",
    );
  });

  it("UserMessageCard", () => {
    assertSameReference(new UserMessageCard("你好\n第二行"), "UserMessageCard");
  });

  it("NoticeCard", () => {
    assertSameReference(new NoticeCard("— Turn 已中断 —"), "NoticeCard");
  });

  it("TurnErrorCard", () => {
    const card = new TurnErrorCard({
      message: "出错了",
      details: ["error: detail"],
      requestRender: () => {},
      onRetry: () => {},
    });
    assertSameReference(card, "TurnErrorCard");

    const collapsed = card.render(WIDTH);
    // Expanding re-composes (new reference) and the expanded body is cached too.
    card.handleMouse(SPINNER);
    const expanded = card.render(WIDTH);
    assert.notEqual(expanded, collapsed, "expanding rebuilds the card");
    assert.equal(card.render(WIDTH), expanded, "the expanded body is cached");
    card.handleMouse(SPINNER);
    const collapsedAgain = card.render(WIDTH);
    assert.notEqual(collapsedAgain, expanded, "collapsing rebuilds the card");
    assert.equal(card.render(WIDTH), collapsedAgain, "the collapsed body is cached again");
  });

  it("AssistantMarkdownCard while interrupted", () => {
    const markdown = new FakeMarkdown();
    const card = new AssistantMarkdownCard({ markdown, requestRender: () => {} });
    card.setText("hello");
    card.markInterrupted();
    const first = card.render(WIDTH);
    assert.equal(card.render(WIDTH), first, "an interrupted card caches its composed body");
  });
});

describe("streaming Markdown is setText + requestRender only", () => {
  it("never calls invalidate() on a streamed delta", () => {
    const markdown = new FakeMarkdown();
    let renders = 0;
    const card = new AssistantMarkdownCard({
      markdown,
      requestRender: () => {
        renders += 1;
      },
    });

    for (const delta of ["a", "b", "c"]) card.append(delta);

    assert.equal(markdown.invalidateCalls, 0, "streaming never invalidates (no re-lex per token)");
    assert.equal(markdown.setTextCalls, 3, "each delta only calls setText");
    assert.equal(renders, 3, "each delta asks for one render");
    assert.equal(markdown.text, "abc");
  });

  it("invalidates the Markdown only for a theme change", () => {
    const markdown = new FakeMarkdown();
    const card = new AssistantMarkdownCard({ markdown, requestRender: () => {} });
    card.setText("body");
    card.invalidate();
    assert.equal(markdown.invalidateCalls, 1, "a theme change re-applies the theme once");
  });
});

describe("highlighting and word diff never re-run on an unchanged render", () => {
  it("counts highlight calls across repeated renders", () => {
    let highlights = 0;
    let wordDiffs = 0;
    const card = new FileChangeCard({
      id: "fc-cache",
      context: createCardContext(),
      changes: [
        {
          path: "src/a.ts",
          kind: "update",
          movePath: null,
          diff: "@@ -1,3 +1,3 @@\n-const value = 1;\n+const value = 2;\n const other = 3;\n",
        },
      ],
      highlight: () => {
        highlights += 1;
        return ["highlighted"];
      },
      wordDiffer: () => {
        wordDiffs += 1;
        return undefined;
      },
    });

    card.render(WIDTH);
    const afterFirst = { highlights, wordDiffs };
    assert.ok(afterFirst.highlights > 0, "the first render highlights");

    for (let index = 0; index < 20; index++) card.render(WIDTH);

    assert.equal(highlights, afterFirst.highlights, "no re-highlighting on an unchanged render");
    assert.equal(wordDiffs, afterFirst.wordDiffs, "no word-diff recomputation on an unchanged render");
  });
});

class FakeMarkdown implements MarkdownSink {
  text = "";
  setTextCalls = 0;
  invalidateCalls = 0;
  private cache: { readonly width: number; readonly lines: readonly string[] } | undefined;

  setText(text: string): void {
    this.text = text;
    this.setTextCalls += 1;
    this.cache = undefined;
  }

  invalidate(): void {
    this.invalidateCalls += 1;
    this.cache = undefined;
  }

  render(width: number): readonly string[] {
    if (this.cache?.width === width) return this.cache.lines;
    const text = this.text;
    const lines = text === "" ? [] : text.split("\n").map((line) => line.padEnd(width, " ").slice(0, width));
    this.cache = { width, lines };
    return lines;
  }
}