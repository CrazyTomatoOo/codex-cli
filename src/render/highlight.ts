import hljs from "highlight.js";

import type { Theme } from "./palette.js";

export type HighlightFn = (code: string, lang?: string) => string[];

/**
 * `highlight.js` → per-line ANSI, for the `Markdown` `highlightCode` hook.
 *
 * Called once per code block by `Markdown` (and re-called after `invalidate()`), never per
 * frame. The theme callbacks read the live palette, so a theme switch recolours code after
 * the Markdown component is invalidated.
 */
export function createHighlightCode(theme: Theme): HighlightFn {
  return (code: string, lang?: string): string[] => {
    const language = lang?.trim();
    if (language === undefined || language === "" || !hljs.getLanguage(language)) {
      return code.split("\n");
    }

    let html: string;
    try {
      html = hljs.highlight(code, { language, ignoreIllegals: true }).value;
    } catch {
      return code.split("\n");
    }
    return htmlToStyledLines(html, theme);
  };
}

const SPAN_PATTERN = /<span class="([^"]*)">|<\/span>|<\/?[^>]+>/g;

function htmlToStyledLines(html: string, theme: Theme): string[] {
  const lines: string[] = [];
  const stack: string[] = [];
  let current = "";
  let lastIndex = 0;

  const pushText = (text: string): void => {
    if (text === "") return;
    const style = styleFor(stack, theme);
    for (const [index, part] of decodeEntities(text).split("\n").entries()) {
      if (index > 0) {
        lines.push(current);
        current = "";
      }
      if (part !== "") current += style === undefined ? part : style(part);
    }
  };

  SPAN_PATTERN.lastIndex = 0;
  for (let match = SPAN_PATTERN.exec(html); match !== null; match = SPAN_PATTERN.exec(html)) {
    pushText(html.slice(lastIndex, match.index));
    lastIndex = SPAN_PATTERN.lastIndex;
    const tag = match[0];
    if (tag.startsWith("<span")) stack.push(match[1] ?? "");
    else if (tag === "</span>") stack.pop();
  }
  pushText(html.slice(lastIndex));
  lines.push(current);
  return lines;
}

function styleFor(stack: readonly string[], theme: Theme): ((text: string) => string) | undefined {
  for (let index = stack.length - 1; index >= 0; index--) {
    const token = tokenFor(stack[index] ?? "");
    if (token !== undefined) return theme.code[token];
  }
  return undefined;
}

type CodeToken = keyof Theme["code"];

function tokenFor(classes: string): CodeToken | undefined {
  if (classes === "") return undefined;
  if (classes.includes("comment")) return "cm";
  if (classes.includes("string") || classes.includes("regexp") || classes.includes("symbol")) return "str";
  if (classes.includes("number") || classes.includes("literal")) return "num";
  if (classes.includes("keyword") || classes.includes("selector-tag")) return "kw";
  if (
    classes.includes("attr") ||
    classes.includes("attribute") ||
    classes.includes("variable") ||
    classes.includes("property")
  ) {
    return "attr";
  }
  if (classes.includes("title") || classes.includes("function")) return "fn";
  if (classes.includes("type") || classes.includes("built_in") || classes.includes("class")) return "type";
  return undefined;
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (match, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    if (body.startsWith("#")) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    switch (body) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      default:
        return match;
    }
  });
}