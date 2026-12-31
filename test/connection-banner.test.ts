import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

import {
  ConnectionBanner,
  type BannerAction,
  type ConnectionBannerState,
} from "../src/ui/connection-banner.js";

function makeBanner(state: ConnectionBannerState, options: { width?: number; now?: number } = {}): {
  banner: ConnectionBanner;
  actions: BannerAction[];
  lines(): string[];
} {
  const actions: BannerAction[] = [];
  const banner = new ConnectionBanner({
    state: () => state,
    now: () => options.now ?? 1_000_000,
    requestRender: () => {},
    onAction: (action) => actions.push(action),
  });
  return {
    banner,
    actions,
    lines: () => banner.render(options.width ?? 100).map((line) => stripTerminalSequences(line)),
  };
}

function click(banner: ConnectionBanner, x: number): void {
  banner.handleMouse({
    type: "click",
    button: "left",
    x,
    y: 0,
    screenX: x,
    screenY: 0,
    width: 100,
    height: 1,
    shift: false,
    alt: false,
    ctrl: false,
  });
}

/** Clicks a label by its **display** column (CJK glyphs are two cells but one code unit). */
function clickLabel(banner: ConnectionBanner, row: string, label: string): void {
  click(banner, visibleWidth(row.slice(0, row.indexOf(label))) + 1);
}

describe("connection banner", () => {
  it("renders nothing while connected without a snapshot", () => {
    const { lines } = makeBanner({ state: "connected", attempt: 0, maxAttempts: 5, snapshot: false });
    assert.deepEqual(lines(), []);
  });

  it("shows the amber reconnect progress with both clickable entries", () => {
    const { banner, actions, lines } = makeBanner({
      state: "reconnecting",
      attempt: 1,
      maxAttempts: 5,
      phase: "waiting",
      retryAtMs: 1_003_000,
      snapshot: false,
    });
    const [line] = lines();
    assert.match(line ?? "", /连接已断开，正在重连… 第 1\/5 次（3s 后重试）/);
    assert.match(line ?? "", /\[立即重试\]/);
    assert.match(line ?? "", /\[停止重连\]/);
    assert.match(line ?? "", /可正常输入草稿/);

    const row = line ?? "";
    clickLabel(banner, row, "[立即重试]");
    clickLabel(banner, row, "[停止重连]");
    assert.deepEqual(actions, ["retry-now", "stop"]);
  });

  it("reports the handshake phase without a countdown", () => {
    const { lines } = makeBanner({
      state: "reconnecting",
      attempt: 2,
      maxAttempts: 5,
      phase: "handshaking",
      snapshot: false,
    });
    assert.match(lines()[0] ?? "", /第 2\/5 次（正在握手…）/);
    assert.doesNotMatch(lines()[0] ?? "", /后重试/);
  });

  it("offers the stable offline entry point with the log directory", () => {
    const { banner, actions, lines } = makeBanner({
      state: "offline-error",
      attempt: 5,
      maxAttempts: 5,
      logDir: "/tmp/codex-home/tui-logs",
      snapshot: false,
    });
    const row = lines()[0] ?? "";
    assert.match(row, /连接已断开（自动重连未成功）/);
    assert.match(row, /日志 \/tmp\/codex-home\/tui-logs/);
    assert.match(row, /\[立即重连\]/);

    clickLabel(banner, row, "[立即重连]");
    assert.deepEqual(actions, ["reconnect"]);
  });

  it("offers a new session when the local timeline survives as a read-only snapshot", () => {
    const { banner, actions, lines } = makeBanner({
      state: "connected",
      attempt: 0,
      maxAttempts: 5,
      snapshot: true,
    });
    const row = lines()[0] ?? "";
    assert.match(row, /本地时间线为只读快照/);
    clickLabel(banner, row, "[开启新会话]");
    assert.deepEqual(actions, ["new-session"]);
  });

  it("never exceeds the terminal width and stays exactly one line", () => {
    for (const width of [36, 48, 64, 80]) {
      const { banner } = makeBanner(
        {
          state: "reconnecting",
          attempt: 3,
          maxAttempts: 5,
          phase: "waiting",
          retryAtMs: 1_004_000,
          snapshot: false,
        },
        { width },
      );
      const lines = banner.render(width);
      assert.equal(lines.length, 1);
      for (const line of lines) assert.ok(visibleWidth(line) <= width, `width ${String(width)}`);
    }
  });
});
