import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { PNG } from "pngjs";

import { buildUserInput } from "../src/backend/user-input.js";
import type { ClipboardImage, ClipboardSource } from "../src/clipboard.js";
import { createApp, type App, type AppExit, type CreateAppOptions } from "../src/ui/app.js";
import { FakeClock } from "./helpers/fake-clock.js";
import { FAKE_THREAD, FakeBackend } from "./helpers/fake-backend.js";
import { MockTerminal } from "./helpers/mock-terminal.js";

const CWD = "/tmp/codex-tui-work";
const THREAD = FAKE_THREAD;
const CTRL_V = "\x16";

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function pngBytes(width: number, height: number): Uint8Array {
  const png = new PNG({ width, height });
  for (let index = 0; index < png.data.length; index += 4) {
    png.data[index] = 200;
    png.data[index + 1] = 120;
    png.data[index + 2] = 60;
    png.data[index + 3] = 255;
  }
  return PNG.sync.write(png);
}

function fakeClipboard(image: ClipboardImage | null, text: string | null): ClipboardSource {
  return {
    getImage: async () => image,
    getText: async () => text,
  };
}

interface Harness {
  readonly app: App;
  readonly terminal: MockTerminal;
  readonly backend: FakeBackend;
  readonly exit: Promise<AppExit>;
  readonly attachmentDir: string;
}

const screenRows = (app: App): string[] => app.screenLines().map((line) => stripTerminalSequences(line));
const screenText = (app: App): string => screenRows(app).join("\n");

async function makeApp(overrides: Partial<CreateAppOptions> = {}): Promise<Harness> {
  const clock = new FakeClock();
  const terminal = new MockTerminal(100, 30);
  const backend = new FakeBackend();
  const attachmentDir = await mkdtemp(join(tmpdir(), "codex-tui-img-"));
  const app = createApp({
    terminal,
    backend,
    threadInfo: THREAD,
    cwd: CWD,
    homeDir: "/Users/tester",
    gitBranch: "ticket/22-images",
    packageVersion: "0.0.1",
    clock,
    attachmentDir,
    ...overrides,
  });
  const exit = app.start();
  app.renderNow();
  return { app, terminal, backend, exit, attachmentDir };
}

async function waitFor(app: App, predicate: () => boolean, timeoutMs = 1_500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for the frame");
    app.renderNow();
    await delay(5);
  }
  app.renderNow();
}

/** Ctrl+V with an image waits for the chip; a text paste waits for the Editor text. */
async function paste(harness: Harness, expected?: string): Promise<void> {
  harness.terminal.feed(CTRL_V);
  if (expected !== undefined) {
    await waitFor(harness.app, () => screenText(harness.app).includes(expected));
  } else {
    await waitFor(harness.app, () => screenText(harness.app).includes("▣"));
  }
  await flush();
}

async function submit(harness: Harness, text: string): Promise<void> {
  if (text !== "") harness.terminal.type(text);
  harness.terminal.pressEnter();
  await flush();
  await flush();
  harness.app.renderNow();
}

async function quit(harness: Harness): Promise<AppExit> {
  harness.terminal.type("/quit");
  harness.terminal.pressEnter();
  return harness.exit;
}

describe("buildUserInput attachments", () => {
  it("puts localImage items after the text item", () => {
    assert.deepEqual(buildUserInput("hi", ["/tmp/a.png", "/tmp/b.png"]), [
      { type: "text", text: "hi", text_elements: [] },
      { type: "localImage", path: "/tmp/a.png" },
      { type: "localImage", path: "/tmp/b.png" },
    ]);
  });

  it("omits the text item for an attachments-only send", () => {
    assert.deepEqual(buildUserInput("", ["/tmp/a.png"]), [{ type: "localImage", path: "/tmp/a.png" }]);
  });
});

describe("Ctrl+V clipboard image", () => {
  it("writes the image to a temp file and shows it in the Chip bar", async () => {
    const bytes = pngBytes(24, 16);
    const harness = await makeApp({ clipboard: fakeClipboard({ bytes, mimeType: "image/png" }, null) });
    const { app } = harness;
    assert.doesNotMatch(screenText(app), /▣/, "no chip row before pasting");

    await paste(harness);

    const text = screenText(app);
    assert.match(text, /\.png/, "chip shows the file name");
    assert.match(text, /24×16/, "chip shows the pixel size");

    // The temp file exists and is the pasted PNG.
    const chipRow = screenRows(app).find((line) => line.includes("24×16"));
    assert.ok(chipRow !== undefined);

    // The file path is recorded; prove it by reading the written bytes.
    const { backend } = harness;
    await submit(harness, "");
    assert.equal(backend.turns.length, 1);
    const input = backend.turns[0]?.input ?? [];
    const localImage = input.find((item) => item.type === "localImage");
    assert.ok(localImage && localImage.type === "localImage");
    assert.ok(localImage.path.startsWith(harness.attachmentDir));
    assert.deepEqual(await readFile(localImage.path), Buffer.from(bytes));

    await quit(harness);
  });

  it("unlinks an unsent clipboard temp file on exit, and a removed chip's file at once (D2)", async () => {
    const bytes = pngBytes(24, 16);
    const harness = await makeApp({ clipboard: fakeClipboard({ bytes, mimeType: "image/png" }, null) });
    await paste(harness);
    assert.equal((await readdir(harness.attachmentDir)).length, 1, "the pasted bytes live in a temp file");

    // Removing the chip before sending makes the file unreachable: delete it immediately.
    const chipRow = screenRows(harness.app).findIndex((line) => line.includes("▣"));
    const chipLine = screenRows(harness.app)[chipRow] ?? "";
    const column = chipLine.indexOf("▣");
    harness.terminal.feed(`\x1b[<0;${String(column + 1)};${String(chipRow + 1)}M`);
    harness.terminal.feed(`\x1b[<0;${String(column + 1)};${String(chipRow + 1)}m`);
    await waitFor(harness.app, () => !screenText(harness.app).includes("▣"));
    // The unlink is deliberately async (a failed unlink must never break the UI).
    await delay(50);
    assert.deepEqual(await readdir(harness.attachmentDir), [], "the removed chip's temp file is gone");

    await quit(harness);
  });

  it("keeps a file the loaded session references (history/export) and cleans unsent ones", async () => {
    const bytes = pngBytes(24, 16);
    const kept = await makeApp({ clipboard: fakeClipboard({ bytes, mimeType: "image/png" }, null) });
    await paste(kept);
    const [name] = await readdir(kept.attachmentDir);
    assert.ok(name !== undefined);
    const path = join(kept.attachmentDir, name);
    // The server echoes the sent message with its localImage, so the data model holds the path.
    kept.backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-1" });
    kept.backend.emit({
      type: "item-completed",
      threadId: THREAD.threadId,
      turnId: "turn-1",
      item: { kind: "user-message", id: "u-img", text: "keep me", images: [path] },
    });
    await quit(kept);
    assert.deepEqual(await readdir(kept.attachmentDir), [name], "a referenced attachment survives exit");

    const unsent = await makeApp({ clipboard: fakeClipboard({ bytes, mimeType: "image/png" }, null) });
    await paste(unsent);
    assert.equal((await readdir(unsent.attachmentDir)).length, 1);
    await quit(unsent);
    assert.deepEqual(await readdir(unsent.attachmentDir), [], "an unsent attachment is cleaned up");
  });

  it("inserts clipboard text into the Editor instead of swallowing Ctrl+V", async () => {
    const harness = await makeApp({ clipboard: fakeClipboard(null, "pasted text") });

    await paste(harness, "pasted text");

    assert.match(screenText(harness.app), /pasted text/, "text lands in the Editor");
    assert.doesNotMatch(screenText(harness.app), /▣/);

    await submit(harness, "");
    assert.equal(harness.backend.turns.length, 1);
    assert.equal(harness.backend.turns[0]?.text, "pasted text");

    await quit(harness);
  });

  it("never inserts the same text twice", async () => {
    const harness = await makeApp({ clipboard: fakeClipboard(null, "once") });

    await paste(harness, "once");
    await paste(harness, "onceonce");
    harness.app.renderNow();

    const occurrences = screenText(harness.app).split("once").length - 1;
    assert.equal(occurrences, 2, "two deliberate pastes, each inserted exactly once");

    harness.terminal.feed("\x1b");
    harness.app.renderNow();
    await quit(harness);
  });

  it("does nothing when the clipboard is empty", async () => {
    const harness = await makeApp({ clipboard: fakeClipboard(null, null) });

    harness.terminal.feed(CTRL_V);
    await delay(60);
    harness.app.renderNow();

    assert.doesNotMatch(screenText(harness.app), /▣/);
    await submit(harness, "hello");
    assert.equal(harness.backend.turns[0]?.text, "hello");

    await quit(harness);
  });
});

describe("attachment assembly", () => {
  it("supports an attachments-only turn/start with no text and clears the chips", async () => {
    const harness = await makeApp({ clipboard: fakeClipboard({ bytes: pngBytes(10, 10), mimeType: "image/png" }, null) });
    await paste(harness);

    await submit(harness, "");

    assert.equal(harness.backend.turns.length, 1);
    const wire = harness.backend.turns[0];
    assert.equal(wire?.text, "");
    assert.equal(wire?.input?.length, 1);
    assert.equal(wire?.input?.[0]?.type, "localImage");
    assert.doesNotMatch(screenText(harness.app), /▣/, "confirmed send clears the chips");

    await quit(harness);
  });

  it("keeps the chips when the send fails, so the user can retry", async () => {
    const harness = await makeApp({ clipboard: fakeClipboard({ bytes: pngBytes(9, 7), mimeType: "image/png" }, null) });
    harness.backend.startTurnError = new Error("offline");
    await paste(harness);

    await submit(harness, "");

    assert.equal(harness.backend.turns.length, 1, "the attempt was made");
    assert.match(screenText(harness.app), /▣/, "the attachment is still pending");
    assert.match(screenText(harness.app), /发送失败/);

    await quit(harness);
  });

  it("adds the Chip image to turn/start next to the typed text", async () => {
    const harness = await makeApp({ clipboard: fakeClipboard({ bytes: pngBytes(8, 6), mimeType: "image/png" }, null) });
    await paste(harness);

    await submit(harness, "what is in this screenshot?");

    const input = harness.backend.turns[0]?.input ?? [];
    assert.deepEqual(
      input.map((item) => item.type),
      ["text", "localImage"],
    );
    assert.equal(input[0]?.type === "text" ? input[0].text : "", "what is in this screenshot?");

    await quit(harness);
  });

  it("adds the Chip image to turn/steer while a turn runs", async () => {
    const harness = await makeApp({ clipboard: fakeClipboard({ bytes: pngBytes(8, 6), mimeType: "image/png" }, null) });
    harness.backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-7" });
    harness.app.renderNow();
    await paste(harness);

    await submit(harness, "look closer");

    assert.equal(harness.backend.steers.length, 1);
    const input = harness.backend.steers[0]?.input ?? [];
    assert.deepEqual(
      input.map((item) => item.type),
      ["text", "localImage"],
    );
    assert.doesNotMatch(screenText(harness.app), /▣/, "confirmed steer clears the chips");

    await quit(harness);
  });

  it("keeps the Chip images on a queued item and sends them with the next turn", async () => {
    const harness = await makeApp({ clipboard: fakeClipboard({ bytes: pngBytes(12, 9), mimeType: "image/png" }, null) });
    harness.backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-1" });
    harness.app.renderNow();
    await paste(harness);

    harness.terminal.type("queued with image");
    harness.terminal.feed("\x1b\r");
    await flush();
    await flush();
    harness.app.renderNow();
    assert.equal(harness.backend.turns.length, 0, "a running Turn queues instead of starting");

    harness.backend.emit({ type: "turn-completed", threadId: THREAD.threadId, turnId: "turn-1", status: "completed" });
    await flush();
    await flush();
    harness.app.renderNow();

    assert.equal(harness.backend.turns.length, 1);
    const input = harness.backend.turns[0]?.input ?? [];
    assert.deepEqual(
      input.map((item) => item.type),
      ["text", "localImage"],
    );
    assert.equal(input[0]?.type === "text" ? input[0].text : "", "queued with image");

    await quit(harness);
  });
});