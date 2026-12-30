import type { SessionItem, SessionTurn } from "../backend/session-store.js";

/**
 * Full-card search (`/search-full`, `search-and-export.md` §1.2).
 *
 * Searches the **session data model**, never rendered rows: the ANSI-free text below includes
 * everything a collapsed card hides — the whole aggregated command output (even when only the
 * tail is rendered), every unified diff, MCP argument/return JSON, reasoning summary *and* raw
 * text, plus the user/assistant source markdown. That is the same raw payload the cards expose
 * through `plainText()`/`getSearchableText()`; going through the store keeps the search
 * independent of which cards happen to be mounted.
 *
 * Matching is case-insensitive literal text (regex metacharacters are inert) and reports one
 * hit per **card**, not per occurrence, because jumping twice into the same card would not
 * move the viewport. `matchCount` keeps the occurrence count for the status line.
 */

export interface FullSearchHit {
  readonly itemId: string;
  readonly turnId: string;
  /** Short card summary shown as `第 i/N 处（<label>）`. */
  readonly label: string;
  readonly matchCount: number;
}

export interface FullSearchResult {
  readonly term: string;
  readonly hits: readonly FullSearchHit[];
  readonly searchedTurns: number;
}

const LABEL_LIMIT = 42;

/** ANSI-free searchable text of one item; the exact source of the card's `plainText()`. */
export function itemSearchText(item: SessionItem): string {
  switch (item.kind) {
    case "userMessage":
      return item.text;
    case "agentMessage":
      return item.text;
    case "reasoning":
      return [...item.summary, ...item.content].join("\n");
    case "commandExecution":
      return item.command === "" ? item.aggregatedOutput : `${item.command}\n${item.aggregatedOutput}`;
    case "fileChange":
      return item.changes.map((change) => `${change.path}\n${change.diff}`).join("\n");
    case "mcpToolCall":
      return [
        `${item.server}/${item.tool}`,
        safeJson(item.arguments),
        mcpResultText(item.result),
        item.error?.message ?? "",
      ]
        .filter((part) => part !== "")
        .join("\n");
    case "webSearch":
      return [item.query, safeJson(item.results)].filter((part) => part !== "").join("\n");
    case "plan":
      return item.text;
    case "contextCompaction":
      return "";
    case "other":
      return safeJson(item.raw);
  }
}

/** Searches an explicit turn slice (a freshly loaded history page) in chronological order. */
export function searchSessionFull(turns: readonly SessionTurn[], term: string): FullSearchResult {
  const needle = term.trim();
  if (needle === "") return { term: needle, hits: [], searchedTurns: turns.length };

  const hits: FullSearchHit[] = [];
  for (const turn of turns) {
    for (const item of turn.items) {
      const count = countOccurrences(itemSearchText(item), needle);
      if (count === 0) continue;
      hits.push({ itemId: item.id, turnId: turn.id, label: describeItem(item), matchCount: count });
    }
  }
  return { term: needle, hits, searchedTurns: turns.length };
}

export function countOccurrences(text: string, needle: string): number {
  if (needle === "" || text === "") return 0;
  const haystack = text.toLowerCase();
  const pattern = needle.toLowerCase();
  let count = 0;
  let index = haystack.indexOf(pattern);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(pattern, index + pattern.length);
  }
  return count;
}

/** One-line card summary for the result status line. */
export function describeItem(item: SessionItem): string {
  switch (item.kind) {
    case "userMessage":
      return truncate(`你：${firstLine(item.text)}`);
    case "agentMessage":
      return truncate(`助手：${firstLine(item.text)}`);
    case "reasoning":
      return truncate(`推理摘要：${firstLine(item.summary[0] ?? item.content[0] ?? "")}`);
    case "commandExecution":
      return truncate(`$ ${firstLine(item.command)}`);
    case "fileChange": {
      const paths = item.changes.map((change) => change.path);
      return truncate(`修改 ${paths.slice(0, 2).join(", ")}${paths.length > 2 ? ` 等 ${String(paths.length)} 个文件` : ""}`);
    }
    case "mcpToolCall":
      return truncate(`MCP ${item.server}/${item.tool}`);
    case "webSearch":
      return truncate(`网页搜索 ${firstLine(item.query)}`);
    case "plan":
      return "计划";
    case "contextCompaction":
      return "上下文压缩";
    case "other":
      return truncate(item.itemType);
  }
}

function mcpResultText(result: unknown): string {
  if (typeof result !== "object" || result === null) return "";
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return safeJson(result);
  const parts: string[] = [];
  for (const entry of content) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.text === "string") parts.push(record.text);
    else if (typeof record.type === "string" && record.type !== "text") parts.push(`[${record.type}]`);
  }
  return parts.join("\n");
}

function firstLine(text: string): string {
  const line = text.split(/\r?\n/).find((value) => value.trim() !== "") ?? "";
  return line.trim();
}

function truncate(text: string): string {
  const trimmed = text.replace(/\s+/gu, " ").trim();
  return trimmed.length > LABEL_LIMIT ? `${trimmed.slice(0, LABEL_LIMIT - 1)}…` : trimmed;
}

function safeJson(value: unknown): string {
  if (value === null || value === undefined) return "";
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}