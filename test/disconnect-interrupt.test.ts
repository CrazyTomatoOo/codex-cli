import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripTerminalSequences } from "@earendil-works/pi-tui";

import { AssistantMarkdownCard, type MarkdownSink } from "../src/ui/cards/assistant-markdown.js";
import { createCardContext } from "../src/ui/cards/base-card.js";
import { CommandCard } from "../src/ui/cards/command.js";
import { McpCard } from "../src/ui/cards/mcp.js";

/**
 * `reconnect-and-retry.md` §3.2 step 2 and ticket #25: an item the server never confirmed as
 * `inProgress` ends as **`已中断（连接断开）`**, visibly distinct from a user-requested
 * interrupt (`lifecycle-and-resume.md` §5.2), which stays `已中断` / `（已中断）`.
 */
const text = (lines: readonly string[]): string => lines.map((line) => stripTerminalSequences(line)).join("\n");

class FakeMarkdown implements MarkdownSink {
  private lines: readonly string[] = [];
  setText(value: string): void {
    this.lines = value === "" ? [] : value.split("\n");
  }
  invalidate(): void {}
  render(): readonly string[] {
    return this.lines;
  }
}

function commandCard(): CommandCard {
  return new CommandCard({
    id: "c1",
    context: createCardContext(),
    command: "npm test",
    status: "inProgress",
  });
}

function mcpCard(): McpCard {
  return new McpCard({
    id: "m1",
    context: createCardContext(),
    server: "filesystem",
    tool: "read_file",
    status: "inProgress",
  });
}

function assistantCard(): AssistantMarkdownCard {
  const card = new AssistantMarkdownCard({ markdown: new FakeMarkdown(), requestRender: () => {} });
  card.setText("partial answer");
  return card;
}

describe("disconnect interrupt state", () => {
  it("CommandCard renders 已中断（连接断开） and keeps the plain 已中断 for a user interrupt", () => {
    const card = commandCard();
    card.markInterrupted("disconnect");
    assert.match(text(card.render(100)), /◼ 已中断（连接断开）/);

    const userCard = commandCard();
    userCard.markInterrupted("user");
    const user = text(userCard.render(100));
    assert.match(user, /◼ 已中断/);
    assert.doesNotMatch(user, /连接断开/);
  });

  it("McpCard renders 已中断（连接断开）", () => {
    const card = mcpCard();
    card.markInterrupted("disconnect");
    assert.match(text(card.render(100)), /已中断（连接断开）/);
  });

  it("AssistantMarkdownCard appends the disconnect marker instead of the user marker", () => {
    const card = assistantCard();
    card.markInterrupted("disconnect");
    const rendered = text(card.render(80));
    assert.match(rendered, /已中断（连接断开）/);
    assert.doesNotMatch(rendered, /（已中断）/);

    const userCard = assistantCard();
    userCard.markInterrupted();
    assert.match(text(userCard.render(80)), /（已中断）/);
  });
});