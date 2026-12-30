import { densitySpec } from "../density.js";
import { interruptLabel, type InterruptReason } from "../interrupt-reason.js";
import { mcpImageMarker } from "../mcp-content.js";
import type { Theme } from "../../render/palette.js";
import { BaseCard, type BaseCardOptions, type FullViewDocument } from "./base-card.js";
import { splitPlainLines, wrapPlainLines } from "./card-text.js";
import { formatDuration } from "./command.js";

export interface McpImagePayload {
  readonly data: string;
  readonly mimeType: string;
}

export type McpStatus = "inProgress" | "completed" | "failed";

export interface McpCardOptions extends Omit<BaseCardOptions, "autoOpen"> {
  readonly server: string;
  readonly tool: string;
  readonly arguments?: unknown;
  readonly status?: McpStatus;
  readonly durationMs?: number | null;
  readonly resultText?: string;
  readonly images?: readonly McpImagePayload[];
  readonly errorMessage?: string | null;
}

/** `⚒ filesystem/read_file · path=src/a.ts, limit=5` — the header's one-line params. */
export function summarizeArguments(args: unknown): string {
  if (args === undefined || args === null) return "";
  if (typeof args !== "object" || Array.isArray(args)) return compactValue(args);

  const entries = Object.entries(args as Record<string, unknown>);
  if (entries.length === 0) return "{}";
  return entries.map(([key, value]) => `${key}=${compactValue(value)}`).join(", ");
}

function compactValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined) return "undefined";
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function prettyArguments(args: unknown): string[] {
  if (args === undefined) return [];
  try {
    return JSON.stringify(args, null, 2)?.split("\n") ?? [];
  } catch {
    return [String(args)];
  }
}

/** MCP tool call card (`timeline-layout.md` §2.4): params/status in the header, previews by density. */
export class McpCard extends BaseCard {
  private readonly server: string;
  private readonly tool: string;
  private args: unknown;
  private status: McpStatus;
  private durationMs: number | null;
  private resultText: string;
  private resultImages: McpImagePayload[];
  private errorMessage: string | null;
  private document: FullViewDocument | undefined;
  private interrupted = false;
  private interruptReason: InterruptReason = "user";

  constructor(options: McpCardOptions) {
    super({ ...options, autoOpen: () => false });
    this.server = options.server;
    this.tool = options.tool;
    this.args = options.arguments;
    this.status = options.status ?? "inProgress";
    this.durationMs = options.durationMs ?? null;
    this.resultText = options.resultText ?? "";
    this.resultImages = [...(options.images ?? [])];
    this.errorMessage = options.errorMessage ?? null;
    this.kind = this.kindFor(this.status);
  }

  get images(): readonly McpImagePayload[] {
    return this.resultImages;
  }

  get arguments(): unknown {
    return this.args;
  }

  /** Ended by a disconnect: keep the amber/grey interrupted style, not a red failure. */
  markInterrupted(reason: InterruptReason = "user"): void {
    if (this.interrupted && this.interruptReason === reason) return;
    this.interrupted = true;
    this.interruptReason = reason;
    this.contentChanged();
  }

  update(patch: {
    readonly status?: McpStatus;
    readonly durationMs?: number | null;
    readonly resultText?: string;
    readonly images?: readonly McpImagePayload[];
    readonly errorMessage?: string | null;
    readonly arguments?: unknown;
  }): void {
    if (patch.status !== undefined) this.status = patch.status;
    if (patch.durationMs !== undefined) this.durationMs = patch.durationMs;
    if (patch.resultText !== undefined) this.resultText = patch.resultText;
    if (patch.images !== undefined) this.resultImages = [...patch.images];
    if (patch.errorMessage !== undefined) this.errorMessage = patch.errorMessage;
    if (patch.arguments !== undefined) this.args = patch.arguments;
    this.kind = this.kindFor(this.status);
    this.contentChanged();
  }

  protected override headerLeft(): string {
    const summary = summarizeArguments(this.args);
    return summary === "" ? `⚒ ${this.server}/${this.tool}` : `⚒ ${this.server}/${this.tool} · ${summary}`;
  }

  protected override headerRight(): string {
    return this.badge(this.context.theme);
  }

  protected override bodyLines(innerWidth: number, expanded: boolean): readonly string[] {
    const spec = densitySpec(this.context.density);
    const theme = this.context.theme;
    const rows: string[] = [];

    if (spec.mcpParamLines > 1 || expanded) {
      const budget = expanded ? Math.max(spec.mcpParamLines, 15) : spec.mcpParamLines;
      rows.push(...prettyArguments(this.args).slice(0, budget));
    }

    if (this.errorMessage !== null && this.errorMessage !== "") {
      rows.push(...wrapPlainLines(theme.red(`✗ ${this.errorMessage}`), innerWidth));
    }

    const resultBudget = expanded ? spec.mcpExpandedResultLines : spec.mcpResultLines;
    if (resultBudget > 0 && this.resultText !== "") {
      const lines = this.resultText.split("\n");
      rows.push(...lines.slice(0, resultBudget).map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line)));
      if (lines.length > resultBudget) rows.push(theme.muted(`… 另有 ${String(lines.length - resultBudget)} 行`));
    }

    // Inline image payloads render through the dedicated ImageCard siblings (media slice).
    return rows;
  }

  plainText(): string {
    const parts = [`⚒ ${this.server}/${this.tool}`];
    if (this.args !== undefined) parts.push(JSON.stringify(this.args, null, 2) ?? String(this.args));
    if (this.errorMessage !== null && this.errorMessage !== "") parts.push(`错误：${this.errorMessage}`);
    if (this.resultText !== "") parts.push(this.resultText);
    for (const image of this.resultImages) parts.push(mcpImageMarker(image.mimeType));
    return parts.join("\n");
  }

  override fullViewDocument(): FullViewDocument {
    this.document ??= {
      title: `⚒ ${this.server}/${this.tool}`,
      wrapDefault: true,
      lines: () => this.fullViewLines(),
      plainText: () => this.plainText(),
    };
    return this.document;
  }

  private fullViewLines(): readonly string[] {
    const rows = prettyArguments(this.args);
    if (this.errorMessage !== null && this.errorMessage !== "") rows.push(`错误：${this.errorMessage}`);
    if (this.resultText !== "") {
      if (rows.length > 0) rows.push("");
      rows.push(...splitPlainLines(this.resultText));
    }
    for (const image of this.resultImages) rows.push(mcpImageMarker(image.mimeType));
    return rows;
  }

  private kindFor(status: McpStatus): "running" | "error" | "purple" {
    if (status === "inProgress") return "running";
    if (status === "failed") return "error";
    return "purple";
  }

  private badge(theme: Theme): string {
    if (this.interrupted) return theme.muted(`◼ ${interruptLabel(this.interruptReason)}`);
    switch (this.status) {
      case "inProgress":
        return theme.amber("⠋ 运行中");
      case "failed":
        return theme.red(`✗ ${this.durationMs === null ? "" : formatDuration(this.durationMs)}`.trimEnd());
      case "completed":
      default:
        return theme.green(`✓ ${this.durationMs === null ? "完成" : formatDuration(this.durationMs)}`);
    }
  }
}
