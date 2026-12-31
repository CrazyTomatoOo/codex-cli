import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripTerminalSequences } from "@earendil-works/pi-tui";

import { SessionPicker, formatRelativeTime, type PickerThread } from "../src/ui/overlays/session-picker.js";

const NOW = 1_700_000_000_000;
const CWD = "/Users/tester/projects/codex-cli";

function threadRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "01a2c761-9004-7892-bd68-22997978cdaa",
    preview: "explain the scroll anchoring rules",
    cwd: CWD,
    updatedAt: NOW / 1_000 - 3 * 60,
    modelProvider: "openai",
    model: "gpt-6.3-astra",
    historyMode: "paginated",
    ...overrides,
  };
}

class PickerPort {
  readonly requests: { method: string; params: unknown }[] = [];
  readonly responses: unknown[] = [];

  push(response: unknown): void {
    this.responses.push(response);
  }

  request<T = unknown>(method: string, params?: unknown): Promise<T> {
    this.requests.push({ method, params });
    const response = this.responses.shift();
    return Promise.resolve(response as T);
  }
}

interface Harness {
  readonly picker: SessionPicker;
  readonly port: PickerPort;
  readonly selected: PickerThread[];
  closes: number;
}

function makePicker(port = new PickerPort(), getRows?: () => number): Harness {
  const selected: PickerThread[] = [];
  const harness = { port, selected, closes: 0 } as unknown as Harness;
  const picker = new SessionPicker({
    port,
    cwd: CWD,
    homeDir: "/Users/tester",
    now: () => NOW,
    onSelect: (thread) => selected.push(thread),
    onClose: () => {
      harness.closes += 1;
    },
    requestRender: () => {},
    ...(getRows === undefined ? {} : { getRows }),
  });
  return Object.assign(harness, { picker });
}

const text = (lines: readonly string[]): string =>
  lines.map((line) => stripTerminalSequences(line)).join("\n");

describe("SessionPicker thread list", () => {
  it("lists threads when the terminal reports no row count (D6)", async () => {
    const harness = makePicker(new PickerPort(), () => undefined as unknown as number);
    harness.port.push({ data: [threadRow()], nextCursor: null });

    await harness.picker.load();

    const screen = text(harness.picker.render(76));
    assert.match(screen, /explain the scroll anchoring rules/, "the body capacity is a real number");
    assert.doesNotMatch(screen, /NaN/);

    // Paging must stay sane too: PageDown clamps to the last entry instead of blanking the list.
    harness.picker.handleInput("\x1b[6~");
    assert.match(text(harness.picker.render(76)), /explain the scroll anchoring rules/);
  });

  it("requests the exact current-directory page and renders preview, relative time and shortened cwd", async () => {
    const harness = makePicker();
    harness.port.push({ data: [threadRow()], nextCursor: null, backwardsCursor: null, readStates: null });

    await harness.picker.load();

    assert.deepEqual(harness.port.requests, [
      {
        method: "thread/list",
        params: {
          sortKey: "updated_at",
          sortDirection: "desc",
          limit: 20,
          archived: false,
          useStateDbOnly: true,
          cwd: CWD,
        },
      },
    ]);

    const screen = text(harness.picker.render(76));
    assert.match(screen, /恢复会话/);
    assert.match(screen, /当前目录/);
    assert.match(screen, /explain the scroll anchoring rules/);
    assert.match(screen, /3m 前/);
    assert.match(screen, /~\/projects\/codex-cli/);
    assert.equal(screen.includes("\u001b"), false);
  });

  it("truncates an over-wide preview and filters locally on the preview text", async () => {
    const harness = makePicker();
    harness.port.push({
      data: [
        threadRow({ id: "thread-a", preview: "fix the flaky login test ".repeat(8) }),
        threadRow({ id: "thread-b", preview: "write the resume selector" }),
      ],
      nextCursor: null,
    });
    await harness.picker.load();

    const wide = text(harness.picker.render(76));
    assert.match(wide, /…/, "an over-wide preview is truncated with an ellipsis");
    assert.equal(wide.split("fix the flaky login test ".repeat(8)).length - 1, 0);

    harness.picker.handleInput("resume");
    const filtered = text(harness.picker.render(76));
    assert.match(filtered, /write the resume selector/);
    assert.equal(filtered.includes("fix the flaky"), false);

    harness.picker.handleInput("zzz");
    assert.match(text(harness.picker.render(76)), /没有匹配的会话/);
  });

  it("toggles to all directories without a cwd and keeps the filter", async () => {
    const harness = makePicker();
    harness.port.push({ data: [threadRow()], nextCursor: null });
    await harness.picker.load();

    harness.picker.handleInput("anchor");
    harness.port.push({ data: [threadRow({ id: "other", cwd: "/tmp/other", preview: "anchor elsewhere" })], nextCursor: null });
    harness.picker.handleInput("\t");
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepEqual(harness.port.requests[1], {
      method: "thread/list",
      params: {
        sortKey: "updated_at",
        sortDirection: "desc",
        limit: 20,
        archived: false,
        useStateDbOnly: true,
      },
    });
    assert.equal(harness.picker.directoryMode, "all");
    const screen = text(harness.picker.render(76));
    assert.match(screen, /全部目录/);
    assert.match(screen, /anchor elsewhere/);
    assert.equal(screen.includes("~projects"), false);
  });

  it("selects on Enter and closes on Esc without changing the current session", async () => {
    const harness = makePicker();
    harness.port.push({ data: [threadRow()], nextCursor: null });
    await harness.picker.load();

    harness.picker.handleInput("\x1b");
    assert.equal(harness.closes, 1);
    assert.equal(harness.selected.length, 0, "Esc never selects");

    harness.picker.handleInput("\r");
    assert.equal(harness.selected.length, 1);
    assert.equal(harness.selected[0]?.threadId, "01a2c761-9004-7892-bd68-22997978cdaa");
    assert.equal(harness.selected[0]?.historyMode, "paginated");
  });

  it("loads the next page with the opaque cursor when the selection reaches the end", async () => {
    const harness = makePicker();
    harness.port.push({
      data: Array.from({ length: 20 }, (_, index) =>
        threadRow({ id: `thread-${index}`, preview: `row ${index}` }),
      ),
      nextCursor: "OPAQUE::page-2",
    });
    await harness.picker.load();
    harness.picker.render(76);

    harness.port.push({ data: [threadRow({ id: "thread-20", preview: "row 20" })], nextCursor: null });
    for (let index = 0; index < 20; index++) harness.picker.handleInput("\x1b[B");

    assert.deepEqual(harness.port.requests[1], {
      method: "thread/list",
      params: {
        sortKey: "updated_at",
        sortDirection: "desc",
        limit: 20,
        archived: false,
        useStateDbOnly: true,
        cwd: CWD,
        cursor: "OPAQUE::page-2",
      },
    });
    await new Promise((resolve) => setImmediate(resolve));
    harness.picker.handleInput("\x1b[B");
    assert.match(text(harness.picker.render(76)), /row 20/);
  });
});

describe("formatRelativeTime", () => {
  it("formats minutes, hours, yesterday and days in the spec's short style", () => {
    assert.equal(formatRelativeTime(NOW / 1_000 - 3 * 60, NOW), "3m 前");
    assert.equal(formatRelativeTime(NOW / 1_000 - 5 * 3_600, NOW), "5h 前");
    assert.equal(formatRelativeTime(NOW / 1_000 - 30 * 3_600, NOW), "昨天");
    assert.equal(formatRelativeTime(NOW / 1_000 - 3 * 86_400, NOW), "3天 前");
    assert.equal(formatRelativeTime(NOW / 1_000 - 10, NOW), "刚刚");
  });
});