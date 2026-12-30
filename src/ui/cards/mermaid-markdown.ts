import type { TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";

import type { MermaidEngine } from "../../render/mermaid-engine.js";
import type { MarkdownSink } from "./assistant-markdown.js";
import type { CardContext } from "./base-card.js";
import { MermaidCard } from "./mermaid.js";

/** One slice of an assistant message: prose Markdown or a Mermaid fenced block. */
export type MarkdownSegment =
  | { readonly kind: "markdown"; readonly text: string }
  | { readonly kind: "mermaid"; readonly source: string };

export interface MermaidMarkdownOptions {
  /** The primary Markdown renderer the caller already built (used for the first prose slice). */
  readonly markdown: MarkdownSink;
  /** Builds an extra Markdown renderer once a message has more than one prose slice. */
  readonly createMarkdown: () => MarkdownSink;
  readonly context: CardContext;
  readonly engine?: MermaidEngine;
  /** Prefix for the generated card ids (the protocol item id). */
  readonly idPrefix: string;
}

interface OpenFence {
  readonly char: "`" | "~";
  readonly length: number;
  readonly info: string;
}

interface MarkdownPart {
  readonly kind: "markdown";
  readonly sink: MarkdownSink;
  text: string;
  /** The text the sink was last given; `undefined` means it has never rendered this part. */
  renderedText: string | undefined;
}

interface MermaidPart {
  readonly kind: "mermaid";
  readonly card: MermaidCard;
  source: string;
}

type Part = MarkdownPart | MermaidPart;

const FENCE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const CLOSING_FENCE = /^( {0,3})(`{3,}|~{3,})\s*$/;
const MERMAID_INFO = "mermaid";

function openFence(line: string): OpenFence | null {
  const match = FENCE.exec(line);
  if (match === null) return null;
  const run = match[2] ?? "";
  return { char: run.startsWith("~") ? "~" : "`", length: run.length, info: (match[3] ?? "").trim() };
}

function closesFence(line: string, open: OpenFence): boolean {
  const match = CLOSING_FENCE.exec(line);
  if (match === null) return false;
  const run = match[2] ?? "";
  return run.startsWith(open.char) && run.length >= open.length;
}

/**
 * Splits an assistant message into prose and `mermaid` fenced blocks.
 *
 * Fences inside another code block stay prose, an unterminated fence at the end is treated
 * as a block still being streamed (so the drawing appears as soon as it can be parsed), and
 * the fence lines themselves never reach the Markdown renderer.
 */
export function splitMermaidSegments(text: string): MarkdownSegment[] {
  if (text === "") return [];

  const segments: MarkdownSegment[] = [];
  let markdown: string[] = [];
  let mermaid: string[] | null = null;
  let open: OpenFence | null = null;

  const flushMarkdown = (): void => {
    const body = markdown.join("\n");
    if (body.trim() !== "") segments.push({ kind: "markdown", text: body });
    markdown = [];
  };
  const flushMermaid = (): void => {
    if (mermaid !== null) segments.push({ kind: "mermaid", source: mermaid.join("\n").trimEnd() });
    mermaid = null;
    open = null;
  };

  for (const line of text.split("\n")) {
    if (open !== null && mermaid !== null) {
      if (closesFence(line, open)) flushMermaid();
      else mermaid.push(line);
      continue;
    }
    if (open !== null) {
      markdown.push(line);
      if (closesFence(line, open)) open = null;
      continue;
    }

    const fence = openFence(line);
    if (fence === null) {
      markdown.push(line);
      continue;
    }
    if ((fence.info.split(/\s+/)[0] ?? "").toLowerCase() === MERMAID_INFO) {
      flushMarkdown();
      mermaid = [];
      open = fence;
      continue;
    }
    markdown.push(line);
    open = fence;
  }

  if (mermaid !== null) flushMermaid();
  else flushMarkdown();
  return segments;
}

/**
 * Renders a streaming assistant message with its Mermaid fences promoted to `MermaidCard`s.
 *
 * Text slices reuse their `Markdown` sink and only call `setText` when the slice actually
 * changed; snippet cards are updated in place, so a delta never re-lexes the whole message
 * or stacks duplicate cards. The assembled array is cached per width · text · theme · card
 * state and returned by reference while nothing changed.
 */
export class MermaidMarkdownBody {
  private readonly context: CardContext;
  private readonly createMarkdown: () => MarkdownSink;
  private readonly engine: MermaidEngine | undefined;
  private readonly idPrefix: string;
  private readonly sinks: MarkdownSink[];

  private text = "";
  private parts: Part[] = [];
  private partsVersion = 0;
  private cache: { readonly key: string; readonly lines: readonly string[] } | undefined;
  /** Row span of each part in the last composed frame, for click hit-testing. */
  private partRows: { readonly part: Part; readonly start: number; readonly end: number }[] = [];

  constructor(options: MermaidMarkdownOptions) {
    this.context = options.context;
    this.createMarkdown = options.createMarkdown;
    this.engine = options.engine;
    this.idPrefix = options.idPrefix;
    this.sinks = [options.markdown];
  }

  setText(text: string): void {
    if (this.text === text) return;
    this.text = text;
    this.partsVersion += 1;
    this.cache = undefined;
  }

  /** The cards this message currently owns (one per mermaid block). */
  mermaidCards(): readonly MermaidCard[] {
    this.reconcile();
    return this.parts.flatMap((part) => (part.kind === "mermaid" ? [part.card] : []));
  }

  invalidate(): void {
    for (const sink of this.sinks) sink.invalidate();
    for (const part of this.parts) if (part.kind === "mermaid") part.card.invalidate();
    this.cache = undefined;
  }

  render(width: number): readonly string[] {
    const effectiveWidth = Math.max(1, Math.floor(width));
    const key = [
      effectiveWidth,
      this.partsVersion,
      this.context.themeVersion,
      this.context.density,
      this.context.cardStyle,
    ].join("|");
    if (this.cache?.key === key) return this.cache.lines;

    this.reconcile();
    const lines: string[] = [];
    const partRows: { part: Part; start: number; end: number }[] = [];
    for (const part of this.parts) {
      const rendered = this.renderPart(part, effectiveWidth);
      if (rendered.length === 0) continue;
      if (lines.length > 0 && lines.at(-1) !== "") lines.push("");
      const start = lines.length;
      lines.push(...rendered);
      partRows.push({ part, start, end: lines.length });
    }
    while (lines.length > 0 && lines.at(-1) === "") lines.pop();
    this.partRows = partRows;

    this.cache = { key, lines };
    return lines;
  }

  /** Forwards a click on a Mermaid card's rows to that card (it is not its own layout box). */
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    for (const range of this.partRows) {
      if (event.y < range.start || event.y >= range.end) continue;
      if (range.part.kind !== "mermaid") return undefined;
      return range.part.card.handleMouse({ ...event, y: event.y - range.start });
    }
    return undefined;
  }

  private renderPart(part: Part, width: number): readonly string[] {
    if (part.kind === "markdown") {
      if (part.text !== part.renderedText) {
        part.sink.setText(part.text);
        part.renderedText = part.text;
      }
      return part.sink.render(width);
    }
    part.card.setSource(part.source);
    return part.card.render(width);
  }

  /** Keeps an existing sink/card for an unchanged slice and re-creates only what shifted. */
  private reconcile(): void {
    const segments = splitMermaidSegments(this.text);
    const parts: Part[] = [];
    let cardIndex = 0;

    for (const segment of segments) {
      const existing = this.parts[parts.length];
      if (segment.kind === "markdown") {
        const reusable = existing?.kind === "markdown" ? existing : undefined;
        parts.push({
          kind: "markdown",
          sink: reusable?.sink ?? this.sinkFor(parts.length),
          text: segment.text,
          renderedText: reusable?.renderedText,
        });
        continue;
      }

      const reusable = existing?.kind === "mermaid" ? existing : undefined;
      const card =
        reusable?.card ??
        new MermaidCard({
          id: `${this.idPrefix}:mermaid:${String(cardIndex)}`,
          context: this.context,
          source: segment.source,
          ...(this.engine === undefined ? {} : { engine: this.engine }),
          onChange: () => {
            this.partsVersion += 1;
            this.cache = undefined;
            this.context.requestRender();
          },
        });
      cardIndex += 1;
      parts.push({ kind: "mermaid", card, source: segment.source });
    }

    this.parts = parts;
  }

  /** Sink pool, index-ordered so an unchanged slice keeps its renderer across frames. */
  private sinkFor(index: number): MarkdownSink {
    const existing = this.sinks[index];
    if (existing !== undefined) return existing;
    const sink = this.createMarkdown();
    this.sinks.push(sink);
    return sink;
  }
}
