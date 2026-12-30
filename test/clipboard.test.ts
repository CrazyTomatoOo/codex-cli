import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  LARGE_CLIPBOARD_THRESHOLD_BYTES,
  clipboardSuccessMessage,
  decodeOsc52,
  largeClipboardNote,
  writeClipboardText,
} from "../src/clipboard.js";

/** 33 KB of text; > the 32 KB native-tool threshold. */
const LARGE = `${"大文本内容 ".repeat(4_000)}\n`;
/** Comfortably below the threshold. */
const SMALL = "已复制的小段文本";

interface Harness {
  readonly calls: { command: string; args: readonly string[]; text: string }[];
  readonly osc52: string[];
  readonly piTui: string[];
}

function harness(options: { native?: boolean; platform?: NodeJS.Platform; piTui?: boolean } = {}): Harness & {
  deps: Parameters<typeof writeClipboardText>[1];
} {
  const calls: { command: string; args: readonly string[]; text: string }[] = [];
  const osc52: string[] = [];
  const piTui: string[] = [];
  const native = options.native ?? true;
  const deps = {
    platform: options.platform ?? ("darwin" as NodeJS.Platform),
    runNative: (command: string, args: readonly string[], text: string) => {
      calls.push({ command, args, text });
      return Promise.resolve(native);
    },
    osc52: (text: string) => {
      osc52.push(text);
    },
    nativeClipboard:
      options.piTui === false
        ? undefined
        : {
            setText: (text: string) => {
              piTui.push(text);
              return Promise.resolve();
            },
          },
  };
  return { calls, osc52, piTui, deps };
}

describe("writeClipboardText", () => {
  it("sends text over 32 KB through the native pipe on macOS and never pastes via OSC 52", async () => {
    const h = harness();
    assert.ok(Buffer.byteLength(LARGE, "utf8") > LARGE_CLIPBOARD_THRESHOLD_BYTES);

    const result = await writeClipboardText(LARGE, h.deps);
    assert.equal(result.kind, "native");
    assert.equal(result.bytes, Buffer.byteLength(LARGE, "utf8"));
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0]?.command, "/usr/bin/pbcopy");
    assert.equal(h.calls[0]?.text, LARGE, "the full text goes in on stdin");
    assert.deepEqual(h.osc52, []);
    assert.deepEqual(h.piTui, []);
  });

  it("probes wl-copy → xclip → xsel on Linux and stops at the first success", async () => {
    const attempts: string[] = [];
    const deps = {
      platform: "linux" as NodeJS.Platform,
      runNative: (command: string) => {
        attempts.push(command);
        return Promise.resolve(command === "xclip");
      },
      osc52: () => {
        throw new Error("must not fall back");
      },
      nativeClipboard: undefined,
    };
    const result = await writeClipboardText(LARGE, deps);
    assert.deepEqual(attempts, ["wl-copy", "xclip"]);
    assert.equal(result.kind, "native");
    assert.match(result.command ?? "", /xclip/);
  });

  it("falls back to OSC 52 with a size warning when no native tool works", async () => {
    const h = harness({ native: false });
    const result = await writeClipboardText(LARGE, h.deps);

    assert.equal(result.kind, "osc52");
    assert.equal(h.osc52.length, 1);
    assert.equal(decodeOsc52(h.osc52[0] ?? ""), LARGE);
    assert.match(result.note ?? "", /内容较大/);
    assert.match(result.note ?? "", /\/export/);
    assert.equal(result.note, largeClipboardNote(result.bytes));
  });

  it("uses the existing pi-tui clipboard path for text at or under 32 KB", async () => {
    const h = harness();
    const result = await writeClipboardText(SMALL, h.deps);
    assert.equal(result.kind, "pi-tui");
    assert.deepEqual(h.piTui, [SMALL]);
    assert.deepEqual(h.calls, [], "the OS pipe is only for large payloads");
    assert.deepEqual(h.osc52, []);
    assert.equal(result.note, undefined);
  });

  it("falls back to OSC 52 for small text when the pi-tui clipboard is unavailable", async () => {
    const h = harness({ piTui: false });
    const result = await writeClipboardText(SMALL, h.deps);
    assert.equal(result.kind, "osc52");
    assert.equal(decodeOsc52(h.osc52[0] ?? ""), SMALL);
    assert.equal(result.note, undefined);
  });

  it("measures the threshold in UTF-8 bytes, not characters", async () => {
    // 11k CJK characters ≈ 33 KB but only 11k JS characters.
    const cjk = "汉".repeat(11_000);
    assert.ok(cjk.length < LARGE_CLIPBOARD_THRESHOLD_BYTES);
    assert.ok(Buffer.byteLength(cjk, "utf8") > LARGE_CLIPBOARD_THRESHOLD_BYTES);

    const h = harness();
    const result = await writeClipboardText(cjk, h.deps);
    assert.equal(result.kind, "native");
    assert.equal(result.bytes, 33_000);
  });

  it("formats the success toast with one decimal KB", () => {
    assert.equal(clipboardSuccessMessage("会话 Markdown", 1024), "已复制会话 Markdown 到剪贴板（1.0 KB）");
    assert.match(clipboardSuccessMessage("", 2_048), /已复制到剪贴板（2\.0 KB）/);
    assert.match(largeClipboardNote(65_536), /64\.0 KB/);
  });
});