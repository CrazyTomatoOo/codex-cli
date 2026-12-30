import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripTerminalSequences } from "@earendil-works/pi-tui";

import type { BackendEvent } from "../src/backend/backend.js";
import { createApp, type App, type AppExit } from "../src/ui/app.js";
import { FakeBackend, FAKE_THREAD } from "./helpers/fake-backend.js";
import { FakeClock } from "./helpers/fake-clock.js";
import { MockTerminal } from "./helpers/mock-terminal.js";

/**
 * Ticket #21 MCP `mode: "form"` (`interaction-approvals-steer.md` §2.2): fields render in
 * `requestedSchema.properties` order, local schema validation blocks submission, and the
 * three actions use the exact `{ action, content, _meta }` shapes.
 */

const CWD = "/tmp/codex-tui-work";
const THREAD = FAKE_THREAD;

interface Harness {
  readonly app: App;
  readonly terminal: MockTerminal;
  readonly backend: FakeBackend;
  readonly clock: FakeClock;
  readonly exit: Promise<AppExit>;
}

async function makeApp(overrides: { openUrl?: (url: string) => void } = {}): Promise<Harness> {
  const clock = new FakeClock();
  const terminal = new MockTerminal(110, 32);
  const backend = new FakeBackend();
  const app = createApp({
    terminal,
    backend,
    threadInfo: THREAD,
    cwd: CWD,
    homeDir: "/Users/tester",
    gitBranch: "ticket/21-questions",
    packageVersion: "0.0.1",
    clock,
    ...overrides,
  });
  const exit = app.start();
  app.renderNow();
  return { app, terminal, backend, clock, exit };
}

const screenText = (app: App): string => app.screenLines().map((line) => stripTerminalSequences(line)).join("\n");

const answers = (harness: Harness): { requestId: number | string; result: unknown }[] =>
  harness.backend.serverRequestAnswers;

function elicitation(
  requestId: number,
  overrides: Record<string, unknown> = {},
): Extract<BackendEvent, { type: "user-request" }> {
  return {
    type: "user-request",
    kind: "elicitation",
    method: "mcpServer/elicitation/request",
    requestId,
    threadId: THREAD.threadId,
    turnId: "turn-1",
    itemId: "",
    params: {
      threadId: THREAD.threadId,
      turnId: "turn-1",
      serverName: "github",
      environmentId: null,
      mode: "form",
      _meta: null,
      message: "Fill in your profile",
      requestedSchema: {
        type: "object",
        required: ["name", "mode", "count"],
        properties: {
          name: { type: "string", title: "Name" },
          mode: { type: "string", title: "Mode", enum: ["fast", "slow"] },
          count: { type: "integer", title: "Count", minimum: 1 },
          enabled: { type: "boolean", title: "Enabled", default: true },
        },
      },
      ...overrides,
    },
  };
}

function tab(terminal: MockTerminal, times = 1): void {
  for (let index = 0; index < times; index += 1) terminal.feed("\t");
}

describe("MCP form elicitation", () => {
  it("renders fields in schema order with required marks, enum choices and buttons", async () => {
    const harness = await makeApp();
    harness.backend.emit(elicitation(1));
    harness.app.renderNow();

    const text = screenText(harness.app);
    assert.match(text, /MCP 授权请求 · github/);
    assert.match(text, /Fill in your profile/);
    assert.match(text, /Name \*/, "required fields carry *");
    assert.doesNotMatch(text, /Enabled \*/);

    const order = ["Name", "Mode", "Count", "Enabled"].map((name) => text.indexOf(name));
    assert.ok(order.every((index) => index >= 0), "every field is rendered");
    assert.deepEqual([...order].sort((a, b) => a - b), order, "fields follow properties order");

    assert.match(text, /fast/);
    assert.match(text, /slow/);
    assert.match(text, /true/);
    assert.match(text, /false/, "boolean renders a two-value choice");
    assert.match(text, /\[提交\]/);
    assert.match(text, /\[拒绝\]/);
    assert.match(text, /\[中止当前操作 \(cancel\)\]/);
  });

  it("submits a validated object with the exact accept shape and native types", async () => {
    const harness = await makeApp();
    const { backend, app, terminal } = harness;
    backend.emit(elicitation(2));
    app.renderNow();

    terminal.type("Ada");
    tab(terminal); // Mode
    terminal.feed("\x1b[B"); // slow
    tab(terminal); // Count
    terminal.type("12");
    tab(terminal); // Enabled
    tab(terminal); // [提交]
    app.renderNow();
    assert.match(screenText(app), /▸ \[提交\]|\[提交\]/, "the submit button is focusable");
    terminal.pressEnter();
    app.renderNow();

    assert.deepEqual(answers(harness), [
      {
        requestId: 2,
        result: {
          action: "accept",
          content: { name: "Ada", mode: "slow", count: 12, enabled: true },
          _meta: null,
        },
      },
    ]);
  });

  it("blocks submission on a required empty field and marks it", async () => {
    const harness = await makeApp();
    const { backend, app, terminal } = harness;
    backend.emit(elicitation(3));
    app.renderNow();

    tab(terminal, 4); // mode, count, enabled, [提交]
    terminal.pressEnter();
    app.renderNow();

    assert.deepEqual(answers(harness), [], "no packet is sent while validation fails");
    assert.match(screenText(app), /必填/);
    assert.match(screenText(app), /Name/, "the dialog stays open");

    terminal.type("Ada");
    tab(terminal); // Mode
    tab(terminal); // Count (also required)
    terminal.type("5");
    tab(terminal, 2); // Enabled, [提交]
    terminal.pressEnter();
    app.renderNow();
    assert.equal(answers(harness).length, 1, "fixing the field lets the form submit");
  });

  it("blocks a non-numeric value with a red invalid state until it is fixed", async () => {
    const harness = await makeApp();
    const { backend, app, terminal } = harness;
    backend.emit(elicitation(4));
    app.renderNow();

    terminal.type("Ada");
    tab(terminal); // Mode
    tab(terminal); // Count
    terminal.type("abc");
    tab(terminal); // Enabled
    tab(terminal); // [提交]
    terminal.pressEnter();
    app.renderNow();

    assert.deepEqual(answers(harness), []);
    const invalidLine = app.screenLines().find((line) => line.includes("请输入数字")) ?? "";
    assert.match(stripTerminalSequences(invalidLine), /请输入数字/);
    assert.match(invalidLine, /\x1b\[38;2;247;118;142m/, "the message is rendered in the error color");

    // The failed submit refocuses the offending field.
    terminal.feed("\x7f");
    terminal.feed("\x7f");
    terminal.feed("\x7f");
    terminal.type("7");
    tab(terminal, 2); // Enabled, [提交]
    terminal.pressEnter();
    app.renderNow();

    assert.deepEqual(answers(harness), [
      {
        requestId: 4,
        result: {
          action: "accept",
          content: { name: "Ada", mode: "fast", count: 7, enabled: true },
          _meta: null,
        },
      },
    ]);
  });

  it("declines with n from a non-text element and with Esc from anywhere", async () => {
    const first = await makeApp();
    first.backend.emit(elicitation(5));
    first.app.renderNow();
    tab(first.terminal); // Mode (a choice, so letters are not text)
    first.terminal.type("n");
    first.app.renderNow();
    assert.deepEqual(answers(first), [{ requestId: 5, result: { action: "decline", content: null, _meta: null } }]);

    const second = await makeApp();
    second.backend.emit(elicitation(6));
    second.app.renderNow();
    second.terminal.feed("\x1b"); // even while the first text field is focused
    second.app.renderNow();
    assert.deepEqual(answers(second), [{ requestId: 6, result: { action: "decline", content: null, _meta: null } }]);
  });

  it("cancels only through the explicit entry, with no single-letter shortcut", async () => {
    const harness = await makeApp();
    const { backend, app, terminal } = harness;
    backend.emit(elicitation(7));
    app.renderNow();

    tab(terminal, 6); // mode, count, enabled, submit, decline, cancel
    terminal.type("c");
    app.renderNow();
    assert.deepEqual(answers(harness), [], "c is not a cancel hotkey");

    terminal.pressEnter();
    app.renderNow();
    assert.deepEqual(answers(harness), [{ requestId: 7, result: { action: "cancel", content: null, _meta: null } }]);
    assert.doesNotMatch(screenText(app), /Fill in your profile/);
  });

  it("keeps letters typed while a text field is focused", async () => {
    const harness = await makeApp();
    const { backend, app, terminal } = harness;
    backend.emit(elicitation(8));
    app.renderNow();

    terminal.type("nsco");
    app.renderNow();
    assert.match(screenText(app), /nsco/);
    assert.deepEqual(answers(harness), [], "n and c typed into Name instead of declining/cancelling");
  });
});
describe("MCP url elicitation", () => {
  const urlParams = {
    mode: "url",
    serverName: "github",
    message: "Authorize codex-tui in your browser",
    url: "https://example.com/authorize?state=xyz",
    elicitationId: "elicit-1",
  };

  it("shows the server, message and an OSC 8 link without answering", async () => {
    const harness = await makeApp();
    harness.backend.emit(elicitation(10, urlParams));
    harness.app.renderNow();

    const text = screenText(harness.app);
    assert.match(text, /MCP 授权请求 · github/);
    assert.match(text, /Authorize codex-tui in your browser/);
    assert.match(text, /https:\/\/example\.com\/authorize\?state=xyz/);
    assert.match(
      harness.app.screenLines().join("\n"),
      /\x1b\]8;;https:\/\/example\.com\/authorize\?state=xyz\x1b\\/,
      "the URL is an OSC 8 hyperlink",
    );
    assert.deepEqual(answers(harness), [], "rendering never answers the request");
  });

  it("opens the browser with o and keeps the dialog open until confirmation", async () => {
    const opened: string[] = [];
    const harness = await makeApp({ openUrl: (url) => opened.push(url) });
    const { backend, app, terminal } = harness;
    backend.emit(elicitation(11, urlParams));
    app.renderNow();

    terminal.type("o");
    app.renderNow();
    assert.deepEqual(opened, ["https://example.com/authorize?state=xyz"]);
    assert.deepEqual(answers(harness), [], "opening the link is not an answer");
    assert.match(screenText(app), /Authorize codex-tui in your browser/, "the dialog stays open");

    terminal.type("y");
    app.renderNow();
    assert.deepEqual(answers(harness), [
      { requestId: 11, result: { action: "accept", content: null, _meta: null } },
    ]);
    assert.doesNotMatch(screenText(app), /Authorize codex-tui in your browser/);
  });

  it("accepts with Enter and declines with n or Esc", async () => {
    const enterHarness = await makeApp();
    enterHarness.backend.emit(elicitation(12, urlParams));
    enterHarness.app.renderNow();
    enterHarness.terminal.pressEnter();
    enterHarness.app.renderNow();
    assert.deepEqual(answers(enterHarness), [
      { requestId: 12, result: { action: "accept", content: null, _meta: null } },
    ]);

    const nHarness = await makeApp();
    nHarness.backend.emit(elicitation(13, urlParams));
    nHarness.app.renderNow();
    nHarness.terminal.type("n");
    nHarness.app.renderNow();
    assert.deepEqual(answers(nHarness), [
      { requestId: 13, result: { action: "decline", content: null, _meta: null } },
    ]);

    const escHarness = await makeApp();
    escHarness.backend.emit(elicitation(14, urlParams));
    escHarness.app.renderNow();
    escHarness.terminal.feed("\x1b");
    escHarness.app.renderNow();
    assert.deepEqual(answers(escHarness), [
      { requestId: 14, result: { action: "decline", content: null, _meta: null } },
    ]);
  });

  it("renders non-http links as inert text and never launches them", async () => {
    const opened: string[] = [];
    const harness = await makeApp({ openUrl: (url) => opened.push(url) });
    harness.backend.emit(elicitation(15, { ...urlParams, url: "file:///etc/passwd" }));
    harness.app.renderNow();

    harness.terminal.type("o");
    harness.app.renderNow();
    assert.deepEqual(opened, [], "unsafe schemes are not handed to the launcher");
    assert.deepEqual(answers(harness), []);
  });
});
