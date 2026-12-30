import { truncateToWidth, type Component } from "@earendil-works/pi-tui";

import { dim } from "../../render/styles.js";

/** The slice of pi-tui's `Markdown` this card drives. */
export interface MarkdownSink {
  setText(text: string): void;
  invalidate(): void;
  render(width: number): readonly string[];
}

export interface AssistantMarkdownCardOptions {
  markdown: MarkdownSink;
  requestRender: () => void;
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
  private current = "";
  private interrupted = false;

  constructor(options: AssistantMarkdownCardOptions) {
    this.markdown = options.markdown;
    this.requestRender = options.requestRender;
  }

  /** pi-tui's Component contract; a theme change is the only thing that should call this. */
  invalidate(): void {
    this.markdown.invalidate();
  }

  get text(): string {
    return this.current;
  }

  /** Appends one streamed delta. */
  append(delta: string): void {
    if (delta.length === 0) return;
    this.current += delta;
    this.markdown.setText(this.current);
    this.requestRender();
  }

  /** Replaces the body with the authoritative payload from `item/completed`. */
  setText(text: string): void {
    this.current = text;
    this.markdown.setText(text);
    this.requestRender();
  }

  /** Freezes an unfinished card as interrupted (`turn/completed` status `interrupted`). */
  markInterrupted(): void {
    if (this.interrupted) return;
    this.interrupted = true;
    this.requestRender();
  }

  render(width: number): readonly string[] {
    const lines = this.markdown.render(width);
    if (!this.interrupted) return lines;
    return [...lines, truncateToWidth(dim("（已中断）"), width, "", true)];
  }
}
