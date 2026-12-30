import {
  hyperlink,
  matchesKey,
  wrapTextWithAnsi,
  type Component,
} from "@earendil-works/pi-tui";

import type { Theme } from "../../render/palette.js";
import { bold, dim, underline } from "../../render/styles.js";
import type { ElicitationUrlRequest } from "../../backend/user-questions.js";
import {
  elicitationAcceptNullResult,
  elicitationDeclineResult,
  type ElicitationAcceptNullResult,
  type ElicitationDeclineResult,
} from "../../backend/user-questions.js";
import { isSafeHttpUrl } from "../open-external.js";
import { bottomBorder, contentRow, topBorder } from "./modal-chrome.js";

/**
 * MCP `mode: "url"` elicitation (`interaction-approvals-steer.md` §2.2).
 *
 * Shows `serverName`, `message` and a clickable OSC 8 link. `o` opens the browser and keeps
 * the dialog up; the request is only answered by `y`/`Enter` (`accept` with null content) or
 * `n`/`Esc` (`decline`). Non-http(s) links are inert text and are never launched.
 */

export type ElicitationUrlReply = ElicitationAcceptNullResult | ElicitationDeclineResult;

export interface ElicitationUrlOptions {
  readonly theme: Theme;
  readonly maxHeight: number;
  readonly pendingCount: () => number;
  readonly requestRender: () => void;
  readonly request: ElicitationUrlRequest;
  readonly openUrl?: (url: string) => void;
  readonly onResult: (result: ElicitationUrlReply) => void;
}

export class ElicitationUrlDialog implements Component {
  readonly capturesViewportInput = true;

  private readonly options: ElicitationUrlOptions;
  private readonly request: ElicitationUrlRequest;
  private decided = false;

  constructor(options: ElicitationUrlOptions) {
    this.options = options;
    this.request = options.request;
  }

  invalidate(): void {
    // Rendered from dialog state each frame.
  }

  handleInput(data: string): void {
    if (this.decided) return;
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
      this.emit(elicitationDeclineResult());
      return;
    }
    if (data === "o" || data === "O") {
      this.open();
      return;
    }
    if (data === "y" || data === "Y" || matchesKey(data, "enter")) {
      this.emit(elicitationAcceptNullResult());
      return;
    }
    if (data === "n" || data === "N") {
      this.emit(elicitationDeclineResult());
    }
    // Every other key is swallowed: the URL dialog owns the keyboard.
  }

  render(width: number): readonly string[] {
    const effectiveWidth = Math.max(20, Math.floor(width));
    const inner = Math.max(1, effectiveWidth - 4);

    const lines: string[] = [topBorder(this.options.theme, effectiveWidth, this.title())];
    const messageLines = wrapTextWithAnsi(this.request.message, inner);
    for (const line of messageLines) lines.push(contentRow(this.options.theme, line, inner));
    lines.push(contentRow(this.options.theme, this.linkRow(), inner));
    lines.push(contentRow(this.options.theme, this.buttonsRow(), inner));
    if (this.options.maxHeight >= 4) {
      lines.push(contentRow(this.options.theme, dim("o 打开链接 · y/Enter 我已完成 · n/Esc 拒绝"), inner));
    }
    lines.push(bottomBorder(this.options.theme, effectiveWidth));
    return lines;
  }

  private title(): string {
    const pending = this.options.pendingCount() > 1 ? ` · 待处理 ${String(this.options.pendingCount())}` : "";
    return `MCP 授权请求 · ${this.request.serverName}${pending}`;
  }

  private linkRow(): string {
    if (!isSafeHttpUrl(this.request.url)) return dim(this.request.url);
    return underline(hyperlink(this.request.url, this.request.url));
  }

  private buttonsRow(): string {
    return `${this.options.theme.accent("[打开链接]")}  ${bold("[我已完成]")}  [拒绝]`;
  }

  private open(): void {
    if (!isSafeHttpUrl(this.request.url)) return;
    this.options.openUrl?.(this.request.url);
    // Explicitly no reply: opening the browser keeps the dialog up.
    this.options.requestRender();
  }

  private emit(result: ElicitationUrlReply): void {
    if (this.decided) return;
    this.decided = true;
    this.options.onResult(result);
  }
}