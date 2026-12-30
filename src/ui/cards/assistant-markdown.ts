import { truncateToWidth, type Component, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";

import { dim } from "../../render/styles.js";
import { interruptLabel, type InterruptReason } from "../interrupt-reason.js";
import type { MermaidCard } from "./mermaid.js";
import { MermaidMarkdownBody, type MermaidMarkdownOptions } from "./mermaid-markdown.js";

/** The slice of pi-tui's `Markdown` this card drives. */
export interface MarkdownSink {
  setText(text: string): void;
  invalidate(): void;
  render(width: number): readonly string[];
}

export interface AssistantMarkdownCardOptions {
  markdown: MarkdownSink;
  requestRender: () => void;
  /**
   * When set, ` ```mermaid ` fenced blocks are promoted to `MermaidCard`s and rendered
   * between the prose slices. Omitted keeps the plain single-Markdown path untouched.
   */
  mermaid?: Omit<MermaidMarkdownOptions, "markdown">;
}

/**
 * Streaming assistant body.
 *
 * Invariant (§4.2): a streaming `Markdown` component is updated with `setText()` +
 * `requestRender()` only — never `invalidate()`, which discards the component's render cache
 * and re-runs code highlighting on every token. The theme's highlighting work is cached per
 * code block, so this path is what keeps a long answer from re-lexing itself.
 */
export class AssistantMarkdownCard implements Component {
  private readonly markdown: MarkdownSink;
  private readonly requestRender: () => void;
  private readonly body: MermaidMarkdownBody | undefined;
  private current = "";
  private interrupted = false;
  private interruptReason: InterruptReason = "user";
  /** Cached interrupted composition, keyed by the inner body's array reference and width. */
  private interruptedCache:
    | { readonly width: number; readonly base: readonly string[]; readonly lines: readonly string[] }
    | undefined;

  constructor(options: AssistantMarkdownCardOptions) {
    this.markdown = options.markdown;
    this.requestRender = options.requestRender;
    this.body =
      options.mermaid === undefined
        ? undefined
        : new MermaidMarkdownBody({ ...options.mermaid, markdown: options.markdown });
  }

  /** pi-tui's Component contract; a theme change is the only thing that should call this. */
  invalidate(): void {
    this.interruptedCache = undefined;
    if (this.body !== undefined) this.body.invalidate();
    else this.markdown.invalidate();
  }

  /** The Mermaid cards this message owns (empty when the mermaid option is not wired). */
  mermaidCards(): readonly MermaidCard[] {
    return this.body?.mermaidCards() ?? [];
  }

  get text(): string {
    return this.current;
  }

  /** Appends one streamed delta. */
  append(delta: string): void {
    if (delta.length === 0) return;
    this.current += delta;
    this.syncBody();
    this.requestRender();
  }

  /** Replaces the body with the authoritative payload from `item/completed`. */
  setText(text: string): void {
    this.current = text;
    this.syncBody();
    this.requestRender();
  }

  private syncBody(): void {
    if (this.body !== undefined) this.body.setText(this.current);
    else this.markdown.setText(this.current);
  }

  /** Freezes an unfinished card as interrupted (`turn/completed` status `interrupted`). */
  markInterrupted(reason: InterruptReason = "user"): void {
    if (this.interrupted && this.interruptReason === reason) return;
    this.interrupted = true;
    this.interruptReason = reason;
    this.interruptedCache = undefined;
    this.requestRender();
  }

  /** Click routing for the Mermaid cards composed into this message. */
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    return this.body?.handleMouse(event);
  }

  render(width: number): readonly string[] {
    const lines = this.body === undefined ? this.markdown.render(width) : this.body.render(width);
    if (!this.interrupted) return lines;
    const cache = this.interruptedCache;
    if (cache !== undefined && cache.width === width && cache.base === lines) return cache.lines;
    // A user interrupt keeps the parenthesised marker; a disconnect uses the spec's exact
    // `已中断（连接断开）` wording (`reconnect-and-retry.md` §3.2).
    const marker = this.interruptReason === "disconnect" ? interruptLabel("disconnect") : `（${interruptLabel("user")}）`;
    const composed = [...lines, truncateToWidth(dim(marker), width, "", true)];
    this.interruptedCache = { width, base: lines, lines: composed };
    return composed;
  }
}
