import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripTerminalSequences } from "@earendil-works/pi-tui";

import type { BackendEvent } from "../src/backend/backend.js";
import { createApp, type App, type AppExit } from "../src/ui/app.js";
import { FakeBackend, FAKE_THREAD } from "./helpers/fake-backend.js";
import { FakeClock } from "./helpers/fake-clock.js";
import { MockTerminal } from "./helpers/mock-terminal.js";

/**
 * `codex.defer-request` (`interaction-approvals-steer.md` §3, ticket #21): `Ctrl+T` suspends
 * the current request dialog without answering, returns focus to the Editor, and a one-line
 * amber banner restores the first suspended request (key or click) with its draft, selection
 * and remaining timer intact.
 */

const CWD = "/tmp/codex-tui-work";
const THREAD = FAKE_THREAD;
const BANNER = /⏸ (\d+) 个请求等待响应 · 按 Ctrl\+T 或点击返回处理/;

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

interface Harness {
  readonly app: App;
  readonly terminal: MockTerminal;
  readonly backend: FakeBackend;
  readonly clock: FakeClock;
  readonly exit: Promise<AppExit>;
}

async function makeApp(): Promise<Harness> {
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
  });
  const exit = app.start();
  app.renderNow();
  return { app, terminal, backend, clock, exit };
}

const screenRows = (app: App): string[] => app.screenLines().map((line) => stripTerminalSequences(line));
const screenText = (app: App): string => screenRows(app).join("\n");
const answers = (harness: Harness): { requestId: number | string; result: unknown }[] =>
  harness.backend.serverRequestAnswers;

function questionRequest(
  requestId: number,
  questions: unknown[],
  extra: Record<string, unknown> = {},
): Extract<BackendEvent, { type: "user-request" }> {
  return {
    type: "user-request",
    kind: "question",
    method: "item/tool/requestUserInput",
    requestId,
    threadId: THREAD.threadId,
    turnId: "turn-1",
    itemId: `item-${String(requestId)}`,
    params: {
      threadId: THREAD.threadId,
      turnId: "turn-1",
      itemId: `item-${String(requestId)}`,
      isBlocking: true,
      autoResolutionMs: null,
      questions,
      ...extra,
    },
  };
}

function optionQuestion(id: string, header: string, labels: readonly string[]): unknown {
  return {
    id,
    header,
    question: `Which ${id}?`,
    isOther: false,
    isSecret: false,
    options: labels.map((label) => ({ label, description: "" })),
  };
}

const suspendKey = (terminal: MockTerminal): void => terminal.feed("\x14");

function rowIndex(app: App, text: string): number {
  return screenRows(app).findIndex((line) => line.includes(text));
}

describe("Ctrl+T defer-request", () => {
  it("suspends without answering, hands focus to the Editor and shows the amber banner", async () => {
    const harness = await makeApp();
    const { backend, app, terminal } = harness;

    backend.emit(
      questionRequest(1, [
        optionQuestion("q_dest", "Destination", ["Home", "Work"]),
        optionQuestion("q_time", "Time", ["Now", "Later"]),
      ]),
    );
    app.renderNow();
    assert.match(screenText(app), /Which q_dest\?/);

    suspendKey(terminal);
    app.renderNow();

    assert.match(screenText(app), BANNER);
    assert.match(screenText(app), /⏸ 1 个请求等待响应/);
    const bannerRow = app.screenLines().find((line) => stripTerminalSequences(line).includes("请求等待响应")) ?? "";
    assert.match(bannerRow, /\x1b\[38;2;224;175;104m/, "the banner is amber");
    assert.doesNotMatch(screenText(app), /Which q_dest\?/, "the dialog is hidden, not answered");
    assert.deepEqual(answers(harness), [], "suspending never writes a reply");

    // The Editor owns the keyboard again.
    terminal.type("hello editor");
    app.renderNow();
    assert.match(screenText(app), /hello editor/);
    terminal.pressEnter();
    await flush();
    assert.equal(backend.turns.length, 1, "Enter now starts a Turn from the Editor");
    assert.equal(backend.turns[0]?.text, "hello editor");
  });

  it("restores the first suspended request with its draft and selection position intact", async () => {
    const harness = await makeApp();
    const { backend, app, terminal } = harness;

    backend.emit(
      questionRequest(2, [
        {
          id: "q_dest",
          header: "Destination",
          question: "Where to?",
          isOther: true,
          isSecret: false,
          options: [
            { label: "Home", description: "" },
            { label: "Work", description: "" },
          ],
        },
        {
          id: "q_note",
          header: "Note",
          question: "Anything else?",
          isOther: false,
          isSecret: false,
          options: null,
        },
      ]),
    );
    app.renderNow();

    terminal.feed("\x1b[B"); // Work
    terminal.feed("\t"); // inline input
    terminal.type("draft answer");
    app.renderNow();

    suspendKey(terminal);
    app.renderNow();
    assert.match(screenText(app), BANNER);

    suspendKey(terminal);
    app.renderNow();

    assert.match(screenText(app), /Where to\?/, "the same dialog comes back");
    assert.match(screenText(app), /draft answer/, "the inline draft survived");
    assert.doesNotMatch(screenText(app), BANNER, "the banner disappears");

    terminal.feed("\t"); // back to the option list
    app.renderNow();
    assert.match(
      screenRows(app).find((line) => line.includes("Work")) ?? "",
      /▸ Work/,
      "the selection position survived",
    );

    terminal.pressEnter(); // Work
    app.renderNow();
    terminal.type("all good");
    terminal.pressEnter();
    app.renderNow();

    assert.deepEqual(answers(harness), [
      {
        requestId: 2,
        result: { answers: { q_dest: { answers: ["Work"] }, q_note: { answers: ["all good"] } } },
      },
    ]);
  });

  it("queues new requests while suspended, counts them in the banner, and restores FIFO order", async () => {
    const harness = await makeApp();
    const { backend, app, terminal } = harness;

    backend.emit(questionRequest(3, [optionQuestion("q_a", "A", ["A1"])]));
    app.renderNow();
    suspendKey(terminal);
    app.renderNow();
    assert.match(screenText(app), /⏸ 1 个请求等待响应/);

    backend.emit(questionRequest(4, [optionQuestion("q_b", "B", ["B1"])]));
    app.renderNow();
    assert.match(screenText(app), /⏸ 2 个请求等待响应/, "a new request does not steal the view");
    assert.doesNotMatch(screenText(app), /Which q_b\?/);
    assert.deepEqual(answers(harness), []);

    suspendKey(terminal);
    app.renderNow();
    assert.match(screenText(app), /Which q_a\?/, "Ctrl+T restores the first suspended request");
    terminal.pressEnter();
    app.renderNow();

    assert.match(screenText(app), /Which q_b\?/, "the queued request presents afterwards");
    terminal.pressEnter();
    app.renderNow();

    assert.deepEqual(answers(harness), [
      { requestId: 3, result: { answers: { q_a: { answers: ["A1"] } } } },
      { requestId: 4, result: { answers: { q_b: { answers: ["B1"] } } } },
    ]);
    assert.doesNotMatch(screenText(app), BANNER);
  });

  it("restores from a click on the banner", async () => {
    const harness = await makeApp();
    const { backend, app, terminal } = harness;

    backend.emit(questionRequest(5, [optionQuestion("q_c", "C", ["C1"])]));
    app.renderNow();
    suspendKey(terminal);
    app.renderNow();

    const row = rowIndex(app, "请求等待响应");
    assert.ok(row >= 0);
    terminal.feed(`\x1b[<0;5;${String(row + 1)}M`);
    terminal.feed(`\x1b[<0;5;${String(row + 1)}m`);
    app.renderNow();

    assert.match(screenText(app), /Which q_c\?/);
    assert.doesNotMatch(screenText(app), BANNER);
  });

  it("pauses the autoResolutionMs deadline while suspended and resumes the remaining time", async () => {
    const harness = await makeApp();
    const { backend, app, terminal, clock } = harness;

    backend.emit(questionRequest(6, [optionQuestion("q_t", "T", ["T1"])], { autoResolutionMs: 5_000 }));
    app.renderNow();
    assert.match(screenText(app), /⏱ 5s/);

    clock.advance(2_000);
    app.renderNow();
    assert.match(screenText(app), /⏱ 3s/);

    suspendKey(terminal);
    app.renderNow();
    clock.advance(10_000);
    app.renderNow();
    assert.deepEqual(answers(harness), [], "a suspended request never times out");
    assert.equal(clock.pendingTimers, 0, "its timers are cleared while suspended");

    suspendKey(terminal);
    app.renderNow();
    assert.match(screenText(app), /⏱ 3s/, "the remaining budget is restored, not restarted");

    clock.advance(3_000);
    app.renderNow();
    assert.deepEqual(answers(harness), [{ requestId: 6, result: { answers: {} } }]);
    assert.equal(clock.pendingTimers, 0);
  });

  it("settles cleanly when the server resolves a suspended request", async () => {
    const harness = await makeApp();
    const { backend, app, terminal, clock } = harness;

    backend.emit(questionRequest(7, [optionQuestion("q_r", "R", ["R1"])], { autoResolutionMs: 5_000 }));
    app.renderNow();
    suspendKey(terminal);
    app.renderNow();

    backend.emit({ type: "server-request-resolved", threadId: THREAD.threadId, requestId: 7 });
    app.renderNow();

    assert.doesNotMatch(screenText(app), BANNER);
    assert.equal(clock.pendingTimers, 0);
    assert.deepEqual(answers(harness), [], "resolved is local cleanup only");
  });

  it("lets the timeline scroll while the request is suspended", async () => {
    const harness = await makeApp();
    const { backend, app, terminal } = harness;

    for (let card = 0; card < 3; card += 1) {
      const itemId = `cmd-long-${String(card)}`;
      backend.emit({
        type: "item-started",
        threadId: THREAD.threadId,
        turnId: "turn-1",
        item: {
          kind: "command",
          id: itemId,
          command: `seq 1 120 # card ${String(card)}`,
          cwd: CWD,
          status: "inProgress",
          aggregatedOutput: "",
          exitCode: null,
          durationMs: null,
          raw: { type: "commandExecution", id: itemId, command: "seq 1 120" },
        },
      });
      backend.emit({
        type: "command-output-delta",
        threadId: THREAD.threadId,
        turnId: "turn-1",
        itemId,
        delta: Array.from({ length: 120 }, (_, index) => `line-${String(index + 1)}`).join("\n"),
      });
    }
    backend.emit(questionRequest(8, [optionQuestion("q_s", "S", ["S1"])]));
    app.renderNow();
    suspendKey(terminal);
    app.renderNow();

    const before = screenText(app);
    terminal.feed("\x1b[5~"); // PageUp scrolls the timeline, not the suspended dialog
    app.renderNow();
    assert.notEqual(screenText(app), before, "the timeline viewport scrolled");
    assert.match(screenText(app), BANNER, "the banner stays fixed at the bottom");
  });
});