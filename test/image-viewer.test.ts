import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import { resetCapabilitiesCache, setCapabilities, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { PNG } from "pngjs";

import type { ImageViewerSource } from "../src/ui/cards/image.js";
import { ImageViewerOverlay } from "../src/ui/overlays/image-viewer.js";
import { createTheme, BUILTIN_PALETTES } from "../src/render/palette.js";

function pngBase64(width: number, height: number): string {
  const png = new PNG({ width, height });
  for (let index = 0; index < png.data.length; index += 4) {
    png.data[index] = 120;
    png.data[index + 1] = 80;
    png.data[index + 2] = 40;
    png.data[index + 3] = 255;
  }
  return PNG.sync.write(png).toString("base64");
}

function source(overrides: Partial<ImageViewerSource> = {}): ImageViewerSource {
  return {
    title: "图片 · screenshot.png",
    filename: "screenshot.png",
    mimeType: "image/png",
    base64Data: pngBase64(640, 480),
    path: null,
    widthPx: 640,
    heightPx: 480,
    byteSize: 12_000,
    ...overrides,
  };
}

function makeViewer(
  options: {
    source?: ImageViewerSource;
    height?: number;
    onClose?: () => void;
    openOriginal?: (path: string) => void;
    forceFallback?: boolean;
  } = {},
): ImageViewerOverlay {
  return new ImageViewerOverlay({
    source: options.source ?? source(),
    theme: createTheme(BUILTIN_PALETTES.tokyo, "tokyo"),
    height: options.height ?? 28,
    onClose: options.onClose ?? (() => {}),
    openOriginal: options.openOriginal ?? (() => {}),
    ...(options.forceFallback === undefined ? {} : { forceFallback: options.forceFallback }),
  });
}

afterEach(() => resetCapabilitiesCache());

describe("ImageViewerOverlay Kitty", () => {
  it("renders a larger native image with a caption and hint, exactly filling the overlay", () => {
    setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
    const viewer = makeViewer({ height: 30 });
    const lines = viewer.render(100);

    assert.equal(lines.length, 30);
    assert.ok(lines.some((line) => line.includes("\x1b_G")));
    const plain = lines.map((line) => stripTerminalSequences(line));
    assert.match(plain[0] ?? "", /screenshot\.png/);
    assert.match(plain.at(-1) ?? "", /q\/Esc 关闭/);
    assert.equal(lines.join("\n").includes("]1337"), false);
  });

  it("reuses the cached Image across renders", () => {
    setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
    const viewer = makeViewer();
    const idOf = (lines: readonly string[]): string | undefined =>
      /i=(\d+)/.exec(lines.find((line) => line.includes("\x1b_G")) ?? "")?.[1];

    assert.equal(idOf(viewer.render(100)), idOf(viewer.render(100)));
  });
});

describe("ImageViewerOverlay half-block", () => {
  it("renders a large half-block view instead of the inline 14-row budget", () => {
    setCapabilities({ images: null, trueColor: true, hyperlinks: true });
    const viewer = makeViewer({ height: 32 });
    const lines = viewer.render(100);

    const body = lines.filter((line) => line.includes("▀"));
    assert.ok(body.length > 14, `overlay rows ${body.length} exceed the inline budget`);
    assert.equal(lines.length, 32);
    for (const line of lines) {
      if (line.includes("▀")) continue;
      assert.equal(visibleWidth(line), 100, "non-image rows are padded to the overlay width");
    }
    assert.equal(lines.join("\n").includes("]1337"), false);
  });
});

describe("ImageViewerOverlay input", () => {
  it("closes on q and Esc", () => {
    let closed = 0;
    const viewer = makeViewer({ onClose: () => (closed += 1) });

    viewer.handleInput("q");
    viewer.handleInput("\x1b");

    assert.equal(closed, 2);
  });

  it("opens the original on o only when a safe local path exists", () => {
    const opened: string[] = [];
    const withPath = makeViewer({
      source: source({ path: "/tmp/screenshot.png" }),
      openOriginal: (path) => opened.push(path),
    });
    withPath.handleInput("o");
    assert.deepEqual(opened, ["/tmp/screenshot.png"]);

    const inline = makeViewer({ openOriginal: (path) => opened.push(path) });
    inline.handleInput("o");
    assert.deepEqual(opened, ["/tmp/screenshot.png"], "inline payload has nothing to open");
  });

  it("ignores unrelated keys", () => {
    let closed = 0;
    const viewer = makeViewer({ onClose: () => (closed += 1) });

    viewer.handleInput("x");

    assert.equal(closed, 0);
  });
});