import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

import { createCardContext, type CardContext } from "../src/ui/cards/base-card.js";
import { McpCard } from "../src/ui/cards/mcp.js";
import { WebSearchCard } from "../src/ui/cards/web-search.js";

const plain = (lines: readonly string[]): string[] => lines.map((line) => stripTerminalSequences(line));

function mcpCard(density: "compact" | "standard" | "verbose" = "standard"): { card: McpCard; context: CardContext } {
  const context = createCardContext({ density });
  const card = new McpCard({
    id: "mcp-1",
    context,
    server: "filesystem",
    tool: "read_file",
    arguments: { path: "src/a.ts", limit: 5 },
  });
  return { card, context };
}

function webCard(density: "compact" | "standard" | "verbose" = "standard"): { card: WebSearchCard; context: CardContext } {
  const context = createCardContext({ density });
  const card = new WebSearchCard({ id: "web-1", context, query: "pi-tui overlay" });
  return { card, context };
}

const results = Array.from({ length: 6 }, (_, index) => ({
  title: `Result ${String(index + 1)}`,
  url: `https://example.test/${String(index + 1)}`,
  snippet: `Snippet ${String(index + 1)}`,
}));

describe("McpCard", () => {
  it("renders the server/tool header with a one-line parameter summary", () => {
    const { card } = mcpCard();
    const header = plain(card.render(100))[0] ?? "";

    assert.match(header, /⚒ filesystem\/read_file/);
    assert.match(header, /path=src\/a\.ts, limit=5/);
  });

  it("previews the returned text by density", () => {
    const text = Array.from({ length: 40 }, (_, index) => `result ${String(index + 1)}`).join("\n");

    const standard = mcpCard("standard");
    standard.card.update({ status: "completed", durationMs: 400, resultText: text });
    const standardText = plain(standard.card.render(100)).join("\n");
    assert.match(standardText, /result 1\b/);
    assert.doesNotMatch(standardText, /result 9\b/, "standard previews the first 8 returned lines");

    const verbose = mcpCard("verbose");
    verbose.card.update({ status: "completed", durationMs: 400, resultText: text });
    assert.match(plain(verbose.card.render(100)).join("\n"), /result 30\b/);

    const compact = mcpCard("compact");
    compact.card.update({ status: "completed", durationMs: 400, resultText: text });
    const compactText = plain(compact.card.render(100)).join("\n");
    assert.doesNotMatch(compactText, /result 1\b/, "compact shows the header summary only");
    assert.match(compactText, /read_file/);
  });

  it("uses the status badge and red/failure styling", () => {
    const running = mcpCard();
    assert.match(plain(running.card.render(100))[0] ?? "", /⠋ 运行中/);

    running.card.update({ status: "failed", durationMs: 200, errorMessage: "ENOENT: missing" });
    const failure = running.card.render(100);
    assert.match(plain(failure)[0] ?? "", /✗ 0\.2s/);
    assert.match(failure.join(""), /38;2;247;118;142/);
    assert.match(plain(failure).join("\n"), /ENOENT: missing/);
  });

  it("preserves inline image payloads for the media slice without rendering them", () => {
    const { card } = mcpCard();
    card.update({
      status: "completed",
      resultText: "done",
      images: [{ data: "aGVsbG8=", mimeType: "image/png" }],
    });

    assert.equal(card.images.length, 1);
    assert.equal(card.images[0]?.data, "aGVsbG8=");
    assert.equal(card.images[0]?.mimeType, "image/png");
    assert.match(card.plainText(), /\[图片 image\/png\]/);
  });

  it("expands the return preview when pinned open", () => {
    const { card } = mcpCard("standard");
    const text = Array.from({ length: 150 }, (_, index) => `row ${String(index + 1)}`).join("\n");
    card.update({ status: "completed", resultText: text });
    card.togglePin();

    const shown = plain(card.render(100)).join("\n");
    assert.match(shown, /row 120\b/);
    assert.doesNotMatch(shown, /row 121\b/);
  });

  it("exports args, result text and image placeholders as plain text", () => {
    const { card } = mcpCard();
    card.update({ status: "completed", resultText: "the result" });

    assert.match(card.plainText(), /filesystem\/read_file/);
    assert.match(card.plainText(), /"path": "src\/a\.ts"/);
    assert.match(card.plainText(), /the result/);
  });

  it("stays within the width with wide content", () => {
    const { card } = mcpCard("verbose");
    card.update({ status: "completed", resultText: "中文返回内容".repeat(30) });

    for (let width = 1; width <= 64; width++) {
      for (const line of card.render(width)) assert.ok(visibleWidth(line) <= width, `${width}: ${visibleWidth(line)}`);
    }
  });
});

describe("WebSearchCard", () => {
  it("renders the query header and the result count", () => {
    const { card } = webCard();
    card.setResults(results);
    const header = plain(card.render(100))[0] ?? "";

    assert.match(header, /⌕ 搜索：pi-tui overlay/);
    assert.match(header, /6 条/);
  });

  it("previews the first 1 / 3 / 20 results by density", () => {
    const compact = webCard("compact");
    compact.card.setResults(results);
    assert.equal(plain(compact.card.render(100)).join("\n").includes("Result 1"), false);

    const standard = webCard("standard");
    standard.card.setResults(results);
    const standardText = plain(standard.card.render(100)).join("\n");
    assert.match(standardText, /Result 3\b/);
    assert.doesNotMatch(standardText, /Result 4\b/);

    const verbose = webCard("verbose");
    verbose.card.setResults(results);
    assert.match(plain(verbose.card.render(100)).join("\n"), /Result 6\b/);
  });

  it("wraps every result title in an OSC 8 hyperlink", () => {
    const { card } = webCard();
    card.setResults(results);
    const raw = card.render(100).join("");

    assert.match(raw, /\x1b]8;;https:\/\/example\.test\/1/);
    assert.match(raw, /\x1b]8;;https:\/\/example\.test\/3/);
    assert.equal((raw.match(/\x1b]8;;https:\/\//g) ?? []).length, 3, "one link per visible result");
  });

  it("exposes the full result set to the full-view reader", () => {
    const { card } = webCard("compact");
    card.setResults(results);
    const document = card.fullViewDocument();
    assert.ok(document);

    const text = document.lines().join("\n");
    assert.match(text, /Result 1/);
    assert.match(text, /Result 6/);
    assert.match(document.plainText(), /https:\/\/example\.test\/6/);
  });

  it("handles opaque/malformed result payloads without crashing", () => {
    const { card } = webCard();
    card.setResults([{ query: "only a query" }, "nope", { url: "https://x.test", title: 42 }]);
    assert.doesNotThrow(() => card.render(80));
    assert.match(card.plainText(), /x\.test/);
  });

  it("stays within the width with wide text and links", () => {
    const { card } = webCard("verbose");
    card.setResults([{ title: "中文搜索结果标题".repeat(6), url: "https://example.test/中文", snippet: "说明" }]);
    for (let width = 1; width <= 64; width++) {
      for (const line of card.render(width)) assert.ok(visibleWidth(line) <= width, `${width}: ${visibleWidth(line)}`);
    }
  });
});