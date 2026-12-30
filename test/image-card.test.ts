import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import {
  getCellDimensions,
  resetCapabilitiesCache,
  setCapabilities,
  stripTerminalSequences,
  visibleWidth,
  type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { PNG } from "pngjs";

import { createCardContext } from "../src/ui/cards/base-card.js";
import {
  ImageCard,
  type ImageViewerSource,
} from "../src/ui/cards/image.js";

function pngBytes(width: number, height: number): Buffer {
  const png = new PNG({ width, height });
  for (let index = 0; index < png.data.length; index += 4) {
    png.data[index] = 180;
    png.data[index + 1] = 90;
    png.data[index + 2] = 40;
    png.data[index + 3] = 255;
  }
  return PNG.sync.write(png);
}

function inlineCard(
  options: {
    width?: number;
    height?: number;
    density?: "compact" | "standard" | "verbose";
    forceFallback?: boolean;
    onViewer?: (source: ImageViewerSource) => void;
    onOpen?: (path: string) => void;
  } = {},
): ImageCard {
  const bytes = pngBytes(options.width ?? 64, options.height ?? 32);
  return new ImageCard({
    id: "img-1",
    context: createCardContext({ density: options.density ?? "standard" }),
    source: { kind: "inline", data: bytes.toString("base64"), mimeType: "image/png", filename: "screenshot.png" },
    ...(options.forceFallback === undefined ? {} : { forceFallback: options.forceFallback }),
    ...(options.onViewer === undefined ? {} : { openViewer: options.onViewer }),
    ...(options.onOpen === undefined ? {} : { openOriginal: options.onOpen }),
  });
}

function click(x: number, y: number, type: TuiMouseEvent["type"] = "click"): TuiMouseEvent {
  return {
    type,
    button: "left",
    x,
    y,
    screenX: x,
    screenY: y,
    width: 100,
    height: 30,
    shift: false,
    alt: false,
    ctrl: false,
  };
}

function plainLines(lines: readonly string[]): string[] {
  return lines.map((line) => stripTerminalSequences(line));
}

afterEach(() => {
  resetCapabilitiesCache();
});

describe("ImageCard Kitty inline", () => {
  it("emits native Kitty rows without any border or spacing wrapper", () => {
    setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
    const card = inlineCard();
    const lines = card.render(100);

    const imageRows = lines.filter((line) => line.includes("\x1b_G"));
    assert.equal(imageRows.length, 1, "exactly one Kitty transmission line");
    assert.match(imageRows[0] ?? "", /^\x1b_G/);

    for (const line of lines) {
      assert.doesNotMatch(line, /[╭╮╰╯│─]/, "no framed card wrapper");
    }
    const plain = plainLines(lines);
    assert.ok(plain[0]?.includes("screenshot.png"), "caption names the file");
    assert.ok(plain[0]?.includes("64×32"), "caption carries the pixel size");
    assert.ok(plain[0]?.includes("PNG"), "caption carries the format");
    assert.match(plain.at(-1) ?? "", /点击放大/, "hint below the image");
  });

  it("reuses the cached Image component across frames (stable Kitty image id)", () => {
    setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
    const card = inlineCard();
    const imageId = (lines: readonly string[]): string | undefined =>
      /i=(\d+)/.exec(lines.find((line) => line.includes("\x1b_G")) ?? "")?.[1];

    const first = imageId(card.render(100));
    const second = imageId(card.render(100));

    assert.ok(first !== undefined);
    assert.equal(second, first, "a new Image instance would allocate a new id");
  });

  it("keeps maxWidthCells in 60-72 for standard density and <=96 for verbose", () => {
    setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
    const columnsOf = (card: ImageCard, width: number): number => {
      const row = card.render(width).find((line) => line.includes("\x1b_G")) ?? "";
      return Number(/c=(\d+)/.exec(row)?.[1]);
    };

    const wide = pngBytes(640, 100).toString("base64");
    const standard = columnsOf(
      new ImageCard({
        id: "wide-standard",
        context: createCardContext({ density: "standard" }),
        source: { kind: "inline", data: wide, mimeType: "image/png", filename: "wide.png" },
      }),
      200,
    );
    const verbose = columnsOf(
      new ImageCard({
        id: "wide-verbose",
        context: createCardContext({ density: "verbose" }),
        source: { kind: "inline", data: wide, mimeType: "image/png", filename: "wide.png" },
      }),
      200,
    );
    const narrow = new ImageCard({
      id: "narrow",
      context: createCardContext({ density: "standard" }),
      source: { kind: "inline", data: pngBytes(200, 100).toString("base64"), mimeType: "image/png" },
    });

    assert.ok(standard >= 60 && standard <= 72, `standard columns ${standard}`);
    assert.ok(verbose > standard && verbose <= 96, `verbose columns ${verbose}`);
    assert.ok(columnsOf(narrow, 45) <= 43, "available width bounds the request");
  });

  it("caps the height at half the viewport", () => {
    setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
    const cell = getCellDimensions();
    let rows = 40;
    const card = new ImageCard({
      id: "tall",
      context: createCardContext({
        density: "standard",
        viewportRows: () => rows,
      }),
      source: { kind: "inline", data: pngBytes(80, 2000).toString("base64"), mimeType: "image/png" },
    });

    const row = card.render(100).find((line) => line.includes("\x1b_G")) ?? "";
    const heightCells = Number(/r=(\d+)/.exec(row)?.[1]);
    const pixelHeight = heightCells * cell.heightPx;
    assert.ok(pixelHeight <= 2000, "never taller than the source");
    assert.ok(heightCells <= Math.floor(rows * 0.5) + 1, `height cells ${heightCells} <= half of ${rows}`);

    rows = 20;
    card.invalidate();
    const second = card.render(100).find((line) => line.includes("\x1b_G")) ?? "";
    assert.ok(Number(/r=(\d+)/.exec(second)?.[1]) <= 11, "recomputed for the smaller viewport");

    rows = 8;
    card.invalidate();
    const tiny = card.render(100).find((line) => line.includes("\x1b_G")) ?? "";
    assert.ok(Number(/r=(\d+)/.exec(tiny)?.[1]) <= 4, "a tiny viewport is still capped at half");
  });
});

describe("ImageCard restricted fallback", () => {
  it("renders a half-block thumbnail when the terminal has no Kitty protocol", () => {
    setCapabilities({ images: null, trueColor: true, hyperlinks: true });
    const card = inlineCard();
    const lines = card.render(60);

    const body = lines.filter((line) => line.includes("▀"));
    assert.ok(body.length > 0, "half-block rows are present");
    assert.ok(body.length <= 14, `default height budget, got ${body.length}`);
    for (const line of lines) {
      assert.ok(visibleWidth(line) <= 60, `line width ${visibleWidth(line)}`);
      assert.doesNotMatch(line, /\]1337/, "never hand-writes iTerm2 sequences");
    }
    assert.match(plainLines(lines)[0] ?? "", /64×32/);
  });

  it("renders the half-block thumbnail when the user forces the restricted preview", () => {
    setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
    const card = inlineCard({ forceFallback: true });
    const lines = card.render(60);

    assert.ok(lines.some((line) => line.includes("▀")));
    assert.ok(!lines.some((line) => line.includes("\x1b_G")), "no native image when forced");
  });

  it("degrades to a text info card in compact density with an OSC 8 file link", () => {
    setCapabilities({ images: null, trueColor: true, hyperlinks: true });
    const card = new ImageCard({
      id: "text",
      context: createCardContext({ density: "compact" }),
      source: { kind: "file", path: "/tmp/screenshots/app.png", name: "app.png", mimeType: "image/png" },
      widthPx: 800,
      heightPx: 600,
      byteSize: 4096,
    });

    const lines = card.render(100);
    const joined = plainLines(lines).join("\n");

    assert.ok(!lines.some((line) => line.includes("▀")), "no thumbnail in compact");
    assert.match(joined, /app\.png/);
    assert.match(joined, /800×600/);
    assert.match(joined, /PNG/);
    assert.match(joined, /4\.0 KB|4096/);
    assert.match(joined, /原因.*紧凑/, "explains why it degraded");
    assert.match(lines.join(""), /\x1b\]8;;file:\/\/\/tmp\/screenshots\/app\.png/, "OSC 8 link");
  });

  it("degrades to the text card below 40 columns", () => {
    setCapabilities({ images: null, trueColor: true, hyperlinks: true });
    const lines = inlineCard().render(36);
    const joined = plainLines(lines).join("\n");

    assert.ok(!lines.some((line) => line.includes("▀")));
    assert.match(joined, /可用宽 36 列/);
  });

  it("never emits an iTerm2 1337 sequence in any fallback mode", () => {
    setCapabilities({ images: null, trueColor: true, hyperlinks: true });
    const cards = [inlineCard(), inlineCard({ density: "compact" }), inlineCard({ forceFallback: true })];
    for (const card of cards) {
      for (const width of [20, 36, 60, 120]) {
        const output = card.render(width).join("\n");
        assert.equal(output.includes("]1337"), false, `width ${width}`);
      }
    }
  });
});

describe("ImageCard non-PNG payloads", () => {
  const jpeg = readFileSync(new URL("./fixtures/sample.jpg", import.meta.url));

  it("transcodes a JPEG for the half-block preview", () => {
    setCapabilities({ images: null, trueColor: true, hyperlinks: true });
    const card = new ImageCard({
      id: "jpeg-fallback",
      context: createCardContext(),
      source: { kind: "inline", data: jpeg.toString("base64"), mimeType: "image/jpeg", filename: "shot.jpg" },
    });

    const lines = card.render(60);
    assert.ok(lines.some((line) => line.includes("▀")), "photon produced a PNG for the decoder");
  });

  it("transcodes a JPEG for the native Kitty image", () => {
    setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
    const card = new ImageCard({
      id: "jpeg-kitty",
      context: createCardContext(),
      source: { kind: "inline", data: jpeg.toString("base64"), mimeType: "image/jpeg", filename: "shot.jpg" },
    });

    assert.ok(card.render(80).some((line) => line.includes("\x1b_G")), "setImageTranscoder is registered");
  });
});

describe("ImageCard metadata interfaces", () => {
  it("exposes searchable text with the path, filename and dimensions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "codex-tui-card-"));
    const path = join(dir, "chart.png");
    await writeFile(path, pngBytes(120, 60));

    const card = new ImageCard({
      id: "file-card",
      context: createCardContext(),
      source: { kind: "file", path, name: "chart.png" },
    });
    await new Promise((resolve) => setTimeout(resolve, 30));

    const searchable = card.getSearchableText();
    assert.match(searchable, /chart\.png/);
    assert.match(searchable, new RegExp(path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(searchable, /120×60/);
  });

  it("provides a full-view document carrying the same plain metadata", () => {
    const card = inlineCard();
    const document = card.fullViewDocument();
    assert.ok(document !== undefined);
    const lines = document.lines().join("\n");
    assert.match(lines, /screenshot\.png/);
    assert.match(lines, /64×32/);
    assert.match(document.plainText(), /image\/png/);
  });
});

describe("ImageCard interaction", () => {
  it("opens the large viewer when the image row is clicked", () => {
    setCapabilities({ images: null, trueColor: true, hyperlinks: true });
    let opened: ImageViewerSource | undefined;
    const card = inlineCard({ onViewer: (source) => (opened = source) });
    card.render(80);

    const result = card.handleMouse(click(10, 2));

    assert.deepEqual(result, { handled: true });
    assert.ok(opened !== undefined);
    assert.equal(opened.filename, "screenshot.png");
    assert.equal(opened.widthPx, 64);
    assert.equal(opened.heightPx, 32);
  });

  it("opens the original file from the footer action, and only for a file source", () => {
    setCapabilities({ images: null, trueColor: true, hyperlinks: true });
    const paths: string[] = [];
    const card = new ImageCard({
      id: "file-action",
      context: createCardContext(),
      source: { kind: "file", path: "/tmp/shot.png", name: "shot.png", mimeType: "image/png" },
      widthPx: 10,
      heightPx: 10,
      byteSize: 100,
      openOriginal: (path) => paths.push(path),
    });
    const lines = card.render(80);
    const footerRow = lines.length - 1;
    const footer = plainLines(lines)[footerRow] ?? "";
    const index = footer.indexOf("打开原图");
    assert.ok(index >= 0, `footer offers the action: ${footer}`);
    const column = visibleWidth(footer.slice(0, index));

    card.handleMouse(click(column, footerRow));

    assert.deepEqual(paths, ["/tmp/shot.png"]);
  });

  it("does not offer the system viewer for an inline payload", () => {
    setCapabilities({ images: null, trueColor: true, hyperlinks: true });
    const card = inlineCard();
    const lines = card.render(80);
    assert.doesNotMatch(plainLines(lines).at(-1) ?? "", /打开原图/);
  });
});