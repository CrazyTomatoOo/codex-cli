import { hyperlink } from "@earendil-works/pi-tui";

import { densitySpec } from "../density.js";
import { BaseCard, type BaseCardOptions, type FullViewDocument } from "./base-card.js";

export interface WebSearchResultView {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
}

export interface WebSearchCardOptions extends Omit<BaseCardOptions, "autoOpen"> {
  readonly query: string;
  readonly results?: readonly unknown[] | null;
}

/** Lenient projection of the protocol's opaque `results: JsonValue[]`. */
export function normalizeWebSearchResults(raw: readonly unknown[] | null | undefined): WebSearchResultView[] {
  if (raw === null || raw === undefined) return [];
  const results: WebSearchResultView[] = [];

  for (const entry of raw) {
    if (typeof entry === "string") {
      if (entry !== "") results.push({ title: entry, url: "", snippet: "" });
      continue;
    }
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const url = firstString(record, ["url", "link", "href"]) ?? "";
    const title = firstString(record, ["title", "name"]) ?? url;
    const snippet = firstString(record, ["snippet", "description", "text", "content"]) ?? "";
    if (title === "" && url === "") continue;
    results.push({ title: title === "" ? url : title, url, snippet });
  }
  return results;
}

function firstString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value !== "") return value;
    if (typeof value === "number") return String(value);
  }
  return undefined;
}

/**
 * web search card (`timeline-layout.md` §2.5): `⌕ 搜索：<query>` + clickable OSC 8 links,
 * result count per density (compact 1 header line, standard 3, verbose up to 20).
 */
export class WebSearchCard extends BaseCard {
  private readonly query: string;
  private results: WebSearchResultView[];
  private document: FullViewDocument | undefined;

  constructor(options: WebSearchCardOptions) {
    super({ ...options, autoOpen: () => false });
    this.query = options.query;
    this.results = normalizeWebSearchResults(options.results);
  }

  setResults(results: readonly unknown[] | null | undefined): void {
    this.results = normalizeWebSearchResults(results);
    this.contentChanged();
  }

  protected override headerLeft(): string {
    return `⌕ 搜索：${this.query}`;
  }

  protected override headerRight(): string {
    return this.context.theme.muted(`${String(this.results.length)} 条`);
  }

  protected override bodyLines(): readonly string[] {
    const spec = densitySpec(this.context.density);
    const budget = this.isExpanded() ? Math.max(spec.webSearchResults, 20) : spec.webSearchResults;
    if (budget <= 0) return [];

    const theme = this.context.theme;
    return this.results.slice(0, budget).map((result, index) => {
      const title = result.url === "" ? result.title : hyperlink(theme.accent(result.title), result.url);
      const snippet = result.snippet === "" ? "" : `  ${theme.muted(result.snippet)}`;
      return `${String(index + 1)}. ${title}${snippet}`;
    });
  }

  plainText(): string {
    const rows = [`⌕ 搜索：${this.query}`];
    for (const result of this.results) {
      rows.push(`${result.title}${result.url === "" ? "" : ` — ${result.url}`}${result.snippet === "" ? "" : ` — ${result.snippet}`}`);
    }
    return rows.join("\n");
  }

  override fullViewDocument(): FullViewDocument {
    this.document ??= {
      title: `⌕ 搜索：${this.query}`,
      wrapDefault: true,
      lines: () => this.fullViewLines(),
      plainText: () => this.plainText(),
    };
    return this.document;
  }

  private fullViewLines(): readonly string[] {
    const rows: string[] = [];
    this.results.forEach((result, index) => {
      rows.push(`${String(index + 1)}. ${result.title}`);
      if (result.url !== "") rows.push(`   ${result.url}`);
      if (result.snippet !== "") rows.push(`   ${result.snippet}`);
    });
    return rows;
  }
}