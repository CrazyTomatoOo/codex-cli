import { wrapTextWithAnsi } from "@earendil-works/pi-tui";

/** Splits raw text into display lines (trailing blank line from a final `\n` kept out). */
export function splitPlainLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

/** Word-wraps each source line to `width`, preserving explicit blank lines. */
export function wrapPlainLines(text: string, width: number): string[] {
  const effectiveWidth = Math.max(1, Math.floor(width));
  const rows: string[] = [];
  for (const line of text.split("\n")) {
    if (line === "") {
      rows.push("");
      continue;
    }
    rows.push(...wrapTextWithAnsi(line.replace(/\r$/, ""), effectiveWidth));
  }
  return rows;
}

/**
 * The first sentence-ish prefix used by the compact reasoning line: first non-empty line,
 * at most `maxChars` characters (spec: 首句前 40 字).
 */
export function firstSentence(text: string, maxChars: number): string {
  const line = text.split("\n").map((part) => part.trim()).find((part) => part !== "") ?? "";
  const characters = Array.from(line);
  if (characters.length <= maxChars) return line;
  return `${characters.slice(0, maxChars).join("")}…`;
}

export interface VisualTail {
  /** The last `budget` visual rows (oldest first). */
  readonly rows: string[];
  /** How many raw output lines are fully represented in `rows`. */
  readonly includedRawLines: number;
  /** True when the oldest included raw line is only partially visible. */
  readonly partialRawLine: boolean;
}

/**
 * Takes the last `budget` **visual** rows of `rawLines` at `width`, matching the spec's
 * "preview rows are visual rows" rule for long wrapped output.
 */
export function visualTail(rawLines: readonly string[], budget: number, width: number): VisualTail {
  const effectiveWidth = Math.max(1, Math.floor(width));
  if (budget <= 0 || rawLines.length === 0) return { rows: [], includedRawLines: 0, partialRawLine: false };

  const collected: string[][] = [];
  let remaining = budget;
  let includedRawLines = 0;
  let partialRawLine = false;

  for (let index = rawLines.length - 1; index >= 0 && remaining > 0; index--) {
    const wrapped = wrapTextWithAnsi((rawLines[index] ?? "").replace(/\r$/, ""), effectiveWidth);
    if (wrapped.length <= remaining) {
      collected.push(wrapped);
      includedRawLines += 1;
      remaining -= wrapped.length;
    } else {
      collected.push(wrapped.slice(wrapped.length - remaining));
      partialRawLine = true;
      remaining = 0;
    }
  }

  const rows: string[] = [];
  for (let index = collected.length - 1; index >= 0; index--) rows.push(...(collected[index] ?? []));
  return { rows, includedRawLines, partialRawLine };
}