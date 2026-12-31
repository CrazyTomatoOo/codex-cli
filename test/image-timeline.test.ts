import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import {
  getCapabilities,
  resetCapabilitiesCache,
  setCapabilities,
  stripTerminalSequences,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { PNG } from "pngjs";

import type { StreamItem } from "../src/backend/backend.js";
import { SessionStore } from "../src/backend/session-store.js";
import { createApp, type App, type AppExit, type CreateAppOptions } from "../src/ui/app.js";
import { HistoryTimeline, type ScrollPort } from "../src/ui/history-timeline.js";
import { FakeClock } from "./helpers/fake-clock.js";
import { FAKE_THREAD, FakeBackend } from "./helpers/fake-backend.js";
import { MockTerminal } from "./helpers/mock-terminal.js";

const CWD = "/tmp/codex-tui-work";
const THREAD = FAKE_THREAD;
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function pngBase64(width: number, height: number): string {
  const png = new PNG({ width, height });
  for (let index = 0; index < png.data.length; index += 4) {
    png.data[index] = 90;
    png.data[index + 1] = 160;
    png.data[index + 2] = 70;
    png.data[index + 3] = 255;
  }
  return PNG.sync.write(png).toString("base64");
}

function mcpImageItem(id: string, images: readonly { data: string; mimeType: string }[]): StreamItem {
  return {
    kind: "mcp",
    id,
    server: "screenshot",
    tool: "capture",
    status: "completed",
    arguments: { region: "full" },
    resultText: "",
    images,
    errorMessage: null,
    durationMs: 42,
    raw: {
      type: "mcpToolCall",
      id,
      server: "screenshot",
      tool: "capture",
      status: "completed",
      arguments: { region: "full" },
      result: { content: images.map((image) => ({ type: "image", data: image.data, mimeType: image.mimeType })) },
      error: null,
      durationMs: 42,
    },
  };
}

interface Harness {
  readonly app: App;
  readonly terminal: MockTerminal;
  readonly backend: FakeBackend;
  readonly exit: Promise<AppExit>;
}

const screenRows = (app: App): string[] => app.screenLines().map((line) => stripTerminalSequences(line));
const screenText = (app: App): string => screenRows(app).join("\n");

async function makeApp(overrides: Partial<CreateAppOptions> = {}, columns = 100, rows = 30): Promise<Harness> {
  const clock = new FakeClock();
  const terminal = new MockTerminal(columns, rows);
  const backend = new FakeBackend();
  const app = createApp({
    terminal,
    backend,
    threadInfo: THREAD,
    cwd: CWD,
    homeDir: "/Users/tester",
    gitBranch: "ticket/22-images",
    packageVersion: "0.0.1",
    clock,
    ...overrides,
  });
  const exit = app.start();
  app.renderNow();
  return { app, terminal, backend, exit };
}

async function quit(harness: Harness): Promise<AppExit> {
  harness.terminal.type("/quit");
  harness.terminal.pressEnter();
  return harness.exit;
}

function emitMcpImage(harness: Harness, id = "mcp-1"): void {
  const item = mcpImageItem(id, [{ data: pngBase64(160, 90), mimeType: "image/png" }]);
  harness.backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-1" });
  harness.backend.emit({ type: "item-started", threadId: THREAD.threadId, turnId: "turn-1", item });
  harness.backend.emit({ type: "item-completed", threadId: THREAD.threadId, turnId: "turn-1", item });
  harness.app.renderNow();
}

function locate(app: App, needle: string): { row: number; column: number } {
  const rows = screenRows(app);
  for (let row = 0; row < rows.length; row++) {
    const index = rows[row]?.indexOf(needle) ?? -1;
    if (index >= 0) return { row, column: visibleWidth((rows[row] ?? "").slice(0, index)) };
  }
  throw new Error(`text not found in frame: ${needle}`);
}

function clickAt(harness: Harness, column: number, row: number): void {
  const x = column + 1;
  const y = row + 1;
  harness.terminal.feed(`\x1b[<0;${x};${y}M`);
  harness.terminal.feed(`\x1b[<0;${x};${y}m`);
  harness.app.renderNow();
}

afterEach(() => resetCapabilitiesCache());

describe("live MCP image rendering", () => {
  it("uses the native Kitty image on a Kitty terminal", async () => {
    setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
    const harness = await makeApp();

    emitMcpImage(harness);

    assert.match(harness.terminal.all(), /\x1b_G/, "a Kitty graphics sequence is emitted");
    assert.equal(harness.terminal.all().includes("]1337"), false, "never the iTerm2 protocol");
    assert.match(screenText(harness.app), /screenshot-capture-1\.png/);

    await quit(harness);
  });

  it("falls back to the half-block thumbnail when the capability is null (iTerm2 alt screen)", async () => {
    setCapabilities({ images: null, trueColor: true, hyperlinks: true });
    const harness = await makeApp();

    emitMcpImage(harness);

    const text = screenText(harness.app);
    assert.match(text, /▀/, "half-block rows are rendered");
    assert.match(text, /screenshot-capture-1\.png/);
    assert.equal(harness.terminal.all().includes("]1337"), false, "no iTerm2 sequence anywhere");
    assert.equal(harness.terminal.all().includes("\x1b_G"), false, "no Kitty sequence on a restricted terminal");

    await quit(harness);
  });

  it("drops to the half-block path when TuiAltScreen disables iTerm2 native images", async () => {
    setCapabilities({ images: "iterm2", trueColor: true, hyperlinks: true });
    const harness = await makeApp();
    assert.equal(getCapabilities().images, null, "TuiAltScreen reports null inside the alt screen");

    emitMcpImage(harness);

    assert.match(screenText(harness.app), /▀/);
    assert.equal(harness.terminal.all().includes("]1337"), false);
    assert.equal(harness.terminal.all().includes("\x1b_Ga=T"), false);

    await quit(harness);
  });

  it("puts exactly one blank line between consecutive images", async () => {
    setCapabilities({ images: null, trueColor: true, hyperlinks: true });
    const harness = await makeApp();
    const item = mcpImageItem("mcp-two", [
      { data: pngBase64(160, 90), mimeType: "image/png" },
      { data: pngBase64(160, 90), mimeType: "image/png" },
    ]);
    harness.backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-1" });
    harness.backend.emit({ type: "item-started", threadId: THREAD.threadId, turnId: "turn-1", item });
    harness.backend.emit({ type: "item-completed", threadId: THREAD.threadId, turnId: "turn-1", item });
    harness.app.renderNow();

    const rows = screenRows(harness.app);
    const firstCaption = rows.findIndex((row) => row.includes("screenshot-capture-1.png"));
    const secondCaption = rows.findIndex((row) => row.includes("screenshot-capture-2.png"));
    assert.ok(firstCaption >= 0 && secondCaption > firstCaption);
    // Walk back from the second caption: exactly one blank row (ignoring the scrollbar column),
    // then the first card's hint row.
    assert.equal((rows[secondCaption - 1] ?? "").replace(/[┃ ]/g, ""), "", "one blank line between the images");
    assert.match(rows[secondCaption - 2] ?? "", /点击放大/, "the previous row is the first image's hint");

    await quit(harness);
  });

  it("replaces a same-index MCP image when a later patch carries a new payload (D5)", async () => {
    setCapabilities({ images: null, trueColor: true, hyperlinks: true });
    const harness = await makeApp();

    const first = mcpImageItem("mcp-patch", [{ data: pngBase64(160, 90), mimeType: "image/png" }]);
    harness.backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-1" });
    harness.backend.emit({ type: "item-started", threadId: THREAD.threadId, turnId: "turn-1", item: first });
    harness.backend.emit({ type: "item-completed", threadId: THREAD.threadId, turnId: "turn-1", item: first });
    harness.app.renderNow();
    assert.match(screenText(harness.app), /160×90/);

    // The server re-sends the item with a different payload at the same index.
    const second = mcpImageItem("mcp-patch", [{ data: pngBase64(160, 40), mimeType: "image/png" }]);
    harness.backend.emit({ type: "item-completed", threadId: THREAD.threadId, turnId: "turn-1", item: second });
    await flush();
    harness.app.renderNow();

    const text = screenText(harness.app);
    assert.match(text, /160×40/, "the image card shows the new payload");
    assert.doesNotMatch(text, /160×90/, "the stale payload is gone");
    assert.equal(text.split("screenshot-capture-1.png").length - 1, 1, "still exactly one image card");

    await quit(harness);
  });

  it("forces the restricted preview when the app is started in that mode", async () => {
    setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
    const harness = await makeApp({ forceImageFallback: true });

    emitMcpImage(harness);

    assert.match(screenText(harness.app), /▀/);
    assert.equal(harness.terminal.all().includes("\x1b_Ga=T"), false, "no image transmission");

    await quit(harness);
  });
});

describe("pasted images in the timeline", () => {
  it("renders an image card for a localImage echoed in a user message", async () => {
    setCapabilities({ images: null, trueColor: true, hyperlinks: true });
    const dir = await mkdtemp(join(tmpdir(), "codex-tui-live-"));
    const path = join(dir, "pasted-shot.png");
    await writeFile(path, Buffer.from(pngBase64(120, 60), "base64"));
    const harness = await makeApp();

    const item: StreamItem = { kind: "user-message", id: "u1", text: "look at this", images: [path] };
    harness.backend.emit({ type: "item-started", threadId: THREAD.threadId, turnId: "turn-1", item });
    await delay(40);
    harness.app.renderNow();

    const text = screenText(harness.app);
    assert.match(text, /look at this/);
    assert.match(text, /pasted-shot\.png/);
    assert.match(text, /120×60/, "the loaded image reports its pixel size");
    assert.match(text, /▀/);

    await quit(harness);
  });
});

describe("image overlay interaction", () => {
  it("opens the large viewer on click and restores the inline image after q", async () => {
    setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
    const harness = await makeApp();
    emitMcpImage(harness);
    const caption = locate(harness.app, "screenshot-capture-1.png");

    clickAt(harness, caption.column, caption.row + 1);

    assert.match(screenText(harness.app), /q\/Esc 关闭/, "the overlay is open");

    const writesBeforeClose = harness.terminal.writes.length;
    harness.terminal.feed("q");
    harness.app.renderNow();

    assert.doesNotMatch(screenText(harness.app), /q\/Esc 关闭/, "overlay closed");
    assert.match(screenText(harness.app), /screenshot-capture-1\.png/, "the inline image is still in the timeline");
    const afterClose = harness.terminal.writes.slice(writesBeforeClose).join("");
    assert.match(afterClose, /\x1b_G/, "the underlying Kitty placement is re-drawn, not left as a ghost");

    await quit(harness);
  });

  it("shows the text info card when the image payload fails to decode", async () => {
    setCapabilities({ images: null, trueColor: true, hyperlinks: true });
    const harness = await makeApp();
    const item = mcpImageItem("broken", [
      { data: Buffer.from("not an image").toString("base64"), mimeType: "image/png" },
    ]);
    harness.backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-1" });
    harness.backend.emit({ type: "item-started", threadId: THREAD.threadId, turnId: "turn-1", item });
    harness.backend.emit({ type: "item-completed", threadId: THREAD.threadId, turnId: "turn-1", item });
    harness.app.renderNow();

    assert.match(screenText(harness.app), /无法解码为 PNG 缩略图/);

    await quit(harness);
  });
});

describe("restored history images", () => {
  class FakeScroll implements ScrollPort {
    scrollTop = 0;
    scrollTo(): void {}
  }

  class StubPager {
    canLoadOlder = false;

    async loadOlderPage(): Promise<{ kind: "no-more" }> {
      return { kind: "no-more" };
    }
  }

  it("restores localImage user content and MCP image payloads as image cards", () => {
    setCapabilities({ images: null, trueColor: true, hyperlinks: true });
    const store = new SessionStore({ threadId: "thread-history", historyMode: "paginated" });
    store.replaceHistory([
      {
        id: "turn-1",
        status: "completed",
        error: null,
        itemsView: "full",
        items: [
          {
            type: "userMessage",
            id: "u1",
            clientId: null,
            content: [
              { type: "text", text: "compare", text_elements: [] },
              { type: "localImage", path: "/tmp/history-shot.png" },
            ],
          },
          {
            type: "mcpToolCall",
            id: "m1",
            server: "shots",
            tool: "grab",
            status: "completed",
            arguments: {},
            result: { content: [{ type: "image", data: pngBase64(80, 40), mimeType: "image/png" }, { type: "text", text: "ok" }] },
            error: null,
            durationMs: 3,
          },
        ],
      },
    ], null);

    const timeline = new HistoryTimeline({
      store,
      pager: new StubPager(),
      scroll: () => new FakeScroll(),
      requestRender: () => {},
    });
    const output = timeline.render(90);

    assert.equal(store.turns[0]?.items[0]?.kind, "userMessage");
    const userMessage = store.turns[0]?.items[0];
    assert.deepEqual(userMessage?.kind === "userMessage" ? userMessage.images : [], ["/tmp/history-shot.png"]);

    const joined = output.map((line) => stripTerminalSequences(line)).join("\n");
    assert.match(joined, /history-shot\.png/);
    assert.match(joined, /shots-grab-1\.png/);
    assert.match(joined, /▀/);
    assert.equal(output.join("").includes("]1337"), false);
  });
});