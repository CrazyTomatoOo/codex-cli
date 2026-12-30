import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { PNG } from "pngjs";

import {
  ClipboardReader,
  sniffImageMime,
  writeClipboardImage,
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
      native: undefined,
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