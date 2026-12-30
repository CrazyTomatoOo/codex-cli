import {
  truncateToWidth,
  visibleWidth,
  type Component,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";

import type { InputQueue } from "../backend/input-queue.js";
import { type Palette, defaultPalette, dim, plain } from "../render/styles.js";

type Action = "cancel-first" | "clear" | "send";

interface Segment {
  readonly text: string;
  readonly style: (value: string) => string;
  readonly action?: Action;
}

interface HitRegion {
  readonly start: number;
  readonly end: number;
  readonly action: Action;
}

export interface QueuePreviewOptions {
  readonly queue: InputQueue;
  readonly palette?: Palette;
  readonly requestRender: () => void;
  readonly onCancelFirst: () => void;
  readonly onClear: () => void;
  readonly onSend: () => void;
}

/**
 * One line above the Editor: `⏳ N 条待发 …` or the paused variant. Renders zero rows when
 * the queue is empty (the layout reserves no space), per `interaction-approvals-steer.md` §4.
 */
export class QueuePreviewBar implements Component {
  private readonly options: QueuePreviewOptions;
  private readonly palette: Palette;
  private hitRegions: HitRegion[] = [];

  constructor(options: QueuePreviewOptions) {
    this.options = options;
    this.palette = options.palette ?? defaultPalette;
  }

  render(width: number): readonly string[] {
    const { queue } = this.options;
    if (queue.size === 0) {
      this.hitRegions = [];
      return [];
    }

    const segments = this.buildSegments();
    let styled = "";
    let column = 0;
    const regions: HitRegion[] = [];
    for (const segment of segments) {
      styled += segment.style(segment.text);
      if (segment.action !== undefined) {
        regions.push({ start: column, end: column + visibleWidth(segment.text) - 1, action: segment.action });
      }
      column += visibleWidth(segment.text);
    }

    this.hitRegions = regions.filter((region) => region.start < width);
    return [truncateToWidth(styled, width, "", true)];
  }

  invalidate(): void {
    // Rendered from the live queue on every frame; nothing is cached.
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.button !== "left") return undefined;
    const region = this.hitRegions.find((candidate) => event.x >= candidate.start && event.x <= candidate.end);
    if (region === undefined) return undefined;

    if (event.type === "press") return { handled: true };
    if (event.type !== "click") return undefined;

    switch (region.action) {
      case "cancel-first":
        this.options.onCancelFirst();
        break;
      case "clear":
        this.options.onClear();
        break;
      case "send":
        this.options.onSend();
        break;
    }
    this.options.requestRender();
    return { handled: true };
  }

  private buildSegments(): Segment[] {
    const { queue } = this.options;
    const first = queue.first;
    const excerpt = first === undefined ? "" : excerptOf(first.text);

    if (queue.state === "paused") {
      if (queue.pauseReason === "reconnected") {
        return [
          {
            text: `连接已恢复 · ${queue.size} 条消息待发送`,
            style: (text) => this.palette.warn(text),
          },
          { text: "  ", style: plain },
          { text: "[发送]", style: (text) => this.palette.accent(text), action: "send" },
          { text: " ", style: plain },
          { text: "[清空]", style: (text) => this.palette.accent(text), action: "clear" },
        ];
      }
      const reason =
        queue.pauseReason === "failed"
          ? "上次 Turn 失败"
          : queue.pauseReason === "send-failed"
            ? "上次发送失败"
            : "上次 Turn 被中断";
      return [
        {
          text: `⏸ 队列已暂停（${reason}）· ${queue.size} 条待发：${excerpt}`,
          style: (text) => this.palette.warn(text),
        },
        { text: "  ", style: plain },
        { text: "[发送]", style: (text) => this.palette.accent(text), action: "send" },
        { text: " ", style: plain },
        { text: "[清空]", style: (text) => this.palette.accent(text), action: "clear" },
      ];
    }

    return [
      {
        text: `⏳ ${queue.size} 条待发：${excerpt}`,
        style: (text) => dim(text),
      },
      { text: "  ", style: plain },
      { text: "[取消首条]", style: (text) => this.palette.accent(text), action: "cancel-first" },
      { text: " ", style: plain },
      { text: "[清空]", style: (text) => this.palette.accent(text), action: "clear" },
    ];
  }
}

/** First ~30 display cells of the queued text, collapsed to one line. */
export function excerptOf(text: string, maxWidth = 30): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  const clipped = visibleWidth(collapsed) > maxWidth ? `${truncateToWidth(collapsed, maxWidth - 1, "")}…` : collapsed;
  return clipped === "" ? "（空）" : clipped;
}
