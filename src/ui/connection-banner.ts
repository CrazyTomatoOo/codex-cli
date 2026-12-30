import {
  truncateToWidth,
  visibleWidth,
  type Component,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";

import type { ConnectionState, ReconnectPhase } from "../backend/connection-manager.js";
import { type Palette, defaultPalette, dim } from "../render/styles.js";

/**
 * Fixed one-line connection banner (`docs/spec/reconnect-and-retry.md` §2/§4.1).
 *
 * Renders zero rows while connected, so the layout reserves nothing in the normal case. The
 * entries are plain clickable text regions (the same hit-region pattern as the queue preview
 * bar); it never captures keyboard focus — the Editor stays usable.
 */

export type BannerAction = "retry-now" | "stop" | "reconnect" | "new-session";

export interface ConnectionBannerState {
  readonly state: ConnectionState;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly phase?: ReconnectPhase;
  readonly retryAtMs?: number;
  /** The thread could not be resumed: the timeline survives as a read-only snapshot. */
  readonly snapshot: boolean;
  readonly logDir?: string;
}

export interface ConnectionBannerOptions {
  readonly state: () => ConnectionBannerState;
  readonly now?: () => number;
  readonly palette?: Palette;
  readonly requestRender: () => void;
  readonly onAction: (action: BannerAction) => void;
}

interface Segment {
  readonly text: string;
  readonly style: (text: string) => string;
  readonly action?: BannerAction;
}

interface HitRegion {
  readonly start: number;
  readonly end: number;
  readonly action: BannerAction;
}

const ENTER_RETRY = "[立即重试]";
const STOP_RETRY = "[停止重连]";
const RECONNECT = "[立即重连]";
const NEW_SESSION = "[开启新会话]";

export class ConnectionBanner implements Component {
  private readonly options: ConnectionBannerOptions;
  private readonly palette: Palette;
  private hitRegions: HitRegion[] = [];

  constructor(options: ConnectionBannerOptions) {
    this.options = options;
    this.palette = options.palette ?? defaultPalette;
  }

  invalidate(): void {
    // Rendered from live state on every frame; no cache.
  }

  render(width: number): readonly string[] {
    const effectiveWidth = Math.max(1, Math.floor(width));
    const state = this.options.state();
    const segments = this.buildSegments(state, effectiveWidth);
    if (segments.length === 0) {
      this.hitRegions = [];
      return [];
    }

    let column = 0;
    let styled = "";
    const regions: HitRegion[] = [];
    for (const segment of segments) {
      styled += segment.style(segment.text);
      if (segment.action !== undefined) {
        regions.push({ start: column, end: column + visibleWidth(segment.text) - 1, action: segment.action });
      }
      column += visibleWidth(segment.text);
    }
    this.hitRegions = regions.filter((region) => region.start < effectiveWidth);
    return [truncateToWidth(styled, effectiveWidth, "…", true)];
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === "press") return { handled: true };
    if (event.type !== "click" || event.button !== "left" || event.y !== 0) return undefined;
    const region = this.hitRegions.find((candidate) => event.x >= candidate.start && event.x <= candidate.end);
    if (region === undefined) return undefined;
    this.options.onAction(region.action);
    this.options.requestRender();
    return { handled: true };
  }

  private buildSegments(state: ConnectionBannerState, width: number): readonly Segment[] {
    if (state.snapshot && state.state === "connected") {
      return this.withEntries(width, "会话不可恢复 · 本地时间线为只读快照", [[NEW_SESSION, "new-session"]]);
    }
    if (state.state === "connected") return [];

    if (state.state === "offline-error") {
      const description =
        state.logDir === undefined
          ? "连接已断开（自动重连未成功）"
          : `连接已断开（自动重连未成功） · 日志 ${state.logDir}`;
      return this.withEntries(width, description, [[RECONNECT, "reconnect"]]);
    }

    const progress = `${String(state.attempt)}/${String(state.maxAttempts)}`;
    const phase = this.phaseLabel(state);
    return this.withEntries(
      width,
      `连接已断开，正在重连… 第 ${progress} 次${phase}`,
      [
        [ENTER_RETRY, "retry-now"],
        [STOP_RETRY, "stop"],
      ],
      " · 可正常输入草稿",
    );
  }

  private phaseLabel(state: ConnectionBannerState): string {
    switch (state.phase) {
      case "spawning":
        return "（正在启动新进程…）";
      case "handshaking":
        return "（正在握手…）";
      case "restoring":
        return "（正在恢复会话…）";
      case "waiting":
      default: {
        const remaining =
          state.retryAtMs === undefined
            ? 0
            : Math.max(0, Math.ceil((state.retryAtMs - (this.options.now ?? Date.now)()) / 1_000));
        return `（${String(remaining)}s 后重试）`;
      }
    }
  }

  /** Lays out `description · [button] · [button] · hint`, dropping the hint before buttons. */
  private withEntries(
    width: number,
    description: string,
    entries: readonly (readonly [string, BannerAction])[],
    hint = "",
  ): readonly Segment[] {
    const separator = " · ";
    const entrySegments: Segment[] = [];
    for (const [label, action] of entries) {
      entrySegments.push({ text: separator, style: plainText });
      entrySegments.push({ text: label, style: (text) => this.palette.accent(text), action });
    }
    const hintSegments: Segment[] =
      hint === "" ? [] : [{ text: hint, style: (text) => this.palette.warn(dim(text)) }];

    const effectiveWidth = Math.max(1, Math.floor(width));
    // Reserve at least nine cells for the description so it still reads as a sentence.
    const minimumDescription = Math.min(9, effectiveWidth);
    let useHint = hintSegments.length > 0;
    let available = effectiveWidth - totalWidth(entrySegments) - (useHint ? totalWidth(hintSegments) : 0);
    if (available < minimumDescription) {
      useHint = false;
      available = effectiveWidth - totalWidth(entrySegments);
    }
    // Buttons win over the description: an extremely narrow terminal keeps the escape hatch.
    if (available < 1) return entrySegments;
    const clipped = truncateToWidth(description, available, "…");
    const head: Segment = { text: clipped, style: (text) => this.palette.warn(text) };
    return [head, ...entrySegments, ...(useHint ? hintSegments : [])];
  }
}

function plainText(text: string): string {
  return text;
}

function totalWidth(segments: readonly Segment[]): number {
  return segments.reduce((sum, segment) => sum + visibleWidth(segment.text), 0);
}
