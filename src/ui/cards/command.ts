import { OutputAccumulator } from "../../backend/output-buffer.js";
import { densitySpec } from "../density.js";
import type { InterruptReason } from "../interrupt-reason.js";
import { interruptLabel } from "../interrupt-reason.js";
import { BaseCard, type BaseCardOptions, type FullViewDocument } from "./base-card.js";
import { visualTail } from "./card-text.js";
import type { Theme } from "../../render/palette.js";

export type CommandStatus = "inProgress" | "completed" | "failed" | "declined" | "interrupted";

export interface CommandCardOptions extends Omit<BaseCardOptions, "autoOpen"> {
  readonly command: string;
  readonly status?: CommandStatus;
  readonly exitCode?: number | null;
  readonly durationMs?: number | null;
  readonly output?: OutputAccumulator;
}

const SPINNER = "⠋";

/**
 * Command execution card (`timeline-layout.md` §2.2):
 * header `$ <first line> [+N 行]` + status badge; body is **output only** (never a repeat of
 * the single-line command), a tail preview plus `… 已省略上方 K 行（共 M 行）`.
 */
export class CommandCard extends BaseCard {
  private command: string;
  private status: CommandStatus;
  private interruptReason: InterruptReason = "user";
  private exitCode: number | null;
  private durationMs: number | null;
  private readonly buffer: OutputAccumulator;
  private readonly unsubscribeBuffer: () => void;
  private document: FullViewDocument | undefined;

  constructor(options: CommandCardOptions) {
    super({ ...options, autoOpen: () => false });
    this.command = options.command;
    this.status = options.status ?? "inProgress";
    this.exitCode = options.exitCode ?? null;
    this.durationMs = options.durationMs ?? null;
    this.buffer = options.output ?? newOutputAccumulator();
    this.kind = this.kindFor(this.status);
    this.unsubscribeBuffer = this.buffer.subscribe(() => this.contentChanged());
  }

  get output(): OutputAccumulator {
    return this.buffer;
  }

  appendOutput(delta: string): void {
    this.buffer.append(delta);
  }

  /** Ends a running card (`turn/completed` interrupted, or the disconnect sweep). */
  markInterrupted(reason: InterruptReason = "user"): void {
    if (this.status === "interrupted" && this.interruptReason === reason) return;
    this.status = "interrupted";
    this.interruptReason = reason;
    this.kind = this.kindFor(this.status);
    this.contentChanged();
  }

  update(patch: {
    readonly status?: CommandStatus;
    readonly exitCode?: number | null;
    readonly durationMs?: number | null;
    readonly aggregatedOutput?: string;
  }): void {
    if (patch.status !== undefined) this.status = patch.status;
    if (patch.exitCode !== undefined) this.exitCode = patch.exitCode;
    if (patch.durationMs !== undefined) this.durationMs = patch.durationMs;
    if (patch.aggregatedOutput !== undefined) this.buffer.reset(patch.aggregatedOutput);
    this.kind = this.kindFor(this.status);
    this.contentChanged();
  }

  /** Detaches from the buffer (and its temp file) when the card leaves the timeline. */
  async dispose(): Promise<void> {
    this.unsubscribeBuffer();
    await this.buffer.dispose();
  }

  protected override headerLeft(): string {
    const [first = "", ...rest] = this.command.split(/\r?\n/);
    const extra = rest.filter((line) => line !== "").length;
    const prompt = this.context.theme.accent("$");
    return extra > 0
      ? `${prompt} ${first} ${this.context.theme.muted(`+${String(extra)} 行`)}`
      : `${prompt} ${first}`;
  }

  protected override headerRight(): string {
    return this.badge(this.context.theme);
  }

  protected override bodyLines(innerWidth: number): readonly string[] {
    const spec = densitySpec(this.context.density);
    const budget = this.isExpanded()
      ? spec.commandExpandedTail
      : this.status === "failed"
        ? spec.commandFailureTail
        : spec.commandOutputTail;

    const raw = this.buffer.tailLines(budget * 4 + 8);
    const preview = visualTail(raw, budget, innerWidth);
    const total = this.buffer.lineCount;
    const represented = preview.includedRawLines + (preview.partialRawLine ? 1 : 0);
    const omitted = Math.max(0, total - represented);

    const rows: string[] = [];
    if (omitted > 0) {
      rows.push(this.context.theme.muted(`… 已省略上方 ${String(omitted)} 行（共 ${String(total)} 行）`));
    }
    rows.push(...preview.rows);
    return rows;
  }

  plainText(): string {
    return `${this.command}\n${this.buffer.rawText()}`;
  }

  override readPlainText(): Promise<string> {
    return this.buffer.readFull().then((output) => `${this.command}\n${output}`);
  }

  override fullViewDocument(): FullViewDocument {
    this.document ??= {
      title: `$ ${this.command.split(/\r?\n/)[0] ?? this.command}`,
      wrapDefault: false,
      lines: () => this.buffer.lines(),
      plainText: () => this.plainText(),
      readLines: () => this.buffer.readLines(),
      readPlainText: () => this.readPlainText(),
      subscribe: (listener) => this.buffer.subscribe(listener),
    };
    return this.document;
  }

  private kindFor(status: CommandStatus): "normal" | "running" | "error" {
    if (status === "inProgress") return "running";
    if (status === "failed") return "error";
    return "normal";
  }

  private badge(theme: Theme): string {
    switch (this.status) {
      case "inProgress":
        return theme.amber(`${SPINNER} ${this.durationMs === null ? "运行中" : formatDuration(this.durationMs)}`);
      case "failed": {
        const exit = this.exitCode === null ? "" : ` exit ${String(this.exitCode)}`;
        const duration = this.durationMs === null ? "" : ` · ${formatDuration(this.durationMs)}`;
        return theme.red(`✗${exit}${duration}`);
      }
      case "declined":
        return theme.muted("⊘ declined");
      case "interrupted":
        return theme.muted(`◼ ${interruptLabel(this.interruptReason)}`);
      case "completed":
      default: {
        const duration = this.durationMs === null ? "完成" : formatDuration(this.durationMs);
        return theme.green(`✓ ${duration}`);
      }
    }
  }
}

function newOutputAccumulator(): OutputAccumulator {
  return new OutputAccumulator();
}

export function formatDuration(durationMs: number): string {
  return `${(Math.max(0, durationMs) / 1000).toFixed(1)}s`;
}