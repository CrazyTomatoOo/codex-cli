import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { PNG } from "pngjs";

import {
  ClipboardReader,
  LARGE_CLIPBOARD_THRESHOLD_BYTES,
  clipboardSuccessMessage,
  decodeOsc52,
  largeClipboardNote,
  sniffImageMime,
  writeClipboardImage,
  writeClipboardText,
  type ClipboardRunner,
} from "../src/clipboard.js";

function samplePng(width = 6, height = 4): Buffer {
  const png = new PNG({ width, height });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = 20;
    png.data[i + 1] = 40;
    png.data[i + 2] = 60;
    png.data[i + 3] = 255;
  }
  return PNG.sync.write(png);
}

const EMPTY_RESULT = { code: 1, stdout: new Uint8Array() };

describe("sniffImageMime", () => {
  it("recognises the PNG and JPEG signatures", () => {
    assert.equal(sniffImageMime(samplePng()), "image/png");
    assert.equal(sniffImageMime(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0])), "image/jpeg");
    assert.equal(sniffImageMime(new Uint8Array([0x89, 0x50])), null);
    assert.equal(sniffImageMime(new Uint8Array()), null);
  });
});

describe("ClipboardReader image", () => {
  it("prefers the native clipboard and sniffs the type", async () => {
    const png = samplePng();
    let called = 0;
    const reader = new ClipboardReader({
      platform: "darwin",
      native: {
        getText: async () => null,
        getImage: async () => png,
      },
      runner: async () => {
        called += 1;
        return EMPTY_RESULT;
      },
    });

    const image = await reader.getImage();

    assert.equal(image?.mimeType, "image/png");
    assert.deepEqual(Buffer.from(image?.bytes ?? []), png);
    assert.equal(called, 0, "native success never shells out");
  });

  it("falls back to osascript on macOS and reads the PNG it writes", async () => {
    const png = samplePng();
    const runner: ClipboardRunner = async (command, args) => {
      if (command !== "osascript") return EMPTY_RESULT;
      const script = args.join(" ");
      const match = /POSIX file "([^"]+\.png)"/.exec(script);
      assert.ok(match, `osascript script names a PNG path: ${script}`);
      await import("node:fs/promises").then((fs) => fs.writeFile(match[1], png));
      return { code: 0, stdout: new Uint8Array() };
    };
    const reader = new ClipboardReader({ platform: "darwin", native: null, runner });

    const image = await reader.getImage();

    assert.equal(image?.mimeType, "image/png");
    assert.deepEqual(Buffer.from(image?.bytes ?? []), png);
  });

  it("falls back to wl-paste on Linux", async () => {
    const png = samplePng();
    const calls: string[] = [];
    const runner: ClipboardRunner = async (command, args) => {
      calls.push(`${command} ${args.join(" ")}`);
      if (command === "wl-paste" && args.includes("--list-types")) {
        return { code: 0, stdout: Buffer.from("text/plain\nimage/png\n") };
      }
      if (command === "wl-paste" && args.includes("image/png")) return { code: 0, stdout: png };
      return EMPTY_RESULT;
    };
    const reader = new ClipboardReader({ platform: "linux", native: null, runner });

    const image = await reader.getImage();

    assert.equal(image?.mimeType, "image/png");
    assert.deepEqual(Buffer.from(image?.bytes ?? []), png);
    assert.ok(calls.some((call) => call.startsWith("wl-paste")));
  });

  it("returns null when every source is empty or missing", async () => {
    const reader = new ClipboardReader({
      platform: "linux",
      native: {
        getText: async () => null,
        getImage: async () => null,
      },
      runner: async () => {
        throw new Error("ENOENT");
      },
    });

    assert.equal(await reader.getImage(), null);
  });
});

describe("ClipboardReader text", () => {
  it("prefers native text and falls back to pbpaste", async () => {
    const native = new ClipboardReader({
      platform: "darwin",
      native: { getText: async () => "from native", getImage: async () => null },
      runner: async () => EMPTY_RESULT,
    });
    assert.equal(await native.getText(), "from native");

    const fallback = new ClipboardReader({
      platform: "darwin",
      // `undefined` means "auto-detect the real clipboard"; `null` disables it, which is the
      // only way this fallback case is deterministic across machines.
      native: null,
      runner: async (command) => (command === "pbpaste" ? { code: 0, stdout: Buffer.from("from pbpaste") } : EMPTY_RESULT),
    });
    assert.equal(await fallback.getText(), "from pbpaste");
  });

  it("returns null for an unavailable or empty clipboard", async () => {
    const reader = new ClipboardReader({
      platform: "darwin",
      native: { getText: async () => null, getImage: async () => null },
      runner: async () => ({ code: 1, stdout: Buffer.from("") }),
    });
    assert.equal(await reader.getText(), null);
  });
});

describe("writeClipboardImage", () => {
  it("writes the bytes to a PNG temp file and returns its path", async () => {
    const dir = await mkdtemp(join(tmpdir(), "codex-tui-test-"));
    const png = samplePng();

    const path = await writeClipboardImage(png, "image/png", dir);

    assert.match(path, /\.png$/);
    assert.deepEqual(await readFile(path), Buffer.from(png));
  });

  it("uses the JPEG extension for JPEG bytes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "codex-tui-test-"));
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

    const path = await writeClipboardImage(jpeg, "image/jpeg", dir);

    assert.match(path, /\.jpg$/);
    assert.deepEqual(await readFile(path), Buffer.from(jpeg));
  });
});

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
