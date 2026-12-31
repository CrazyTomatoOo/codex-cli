import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

import type { BackendEvent } from "../src/backend/backend.js";
import { createApp, type App, type AppExit, type CreateAppOptions } from "../src/ui/app.js";
import { FakeBackend, FAKE_THREAD } from "./helpers/fake-backend.js";
import { FakeClock } from "./helpers/fake-clock.js";
import { MockTerminal } from "./helpers/mock-terminal.js";

/**
 * Ticket #21 app acceptance (`interaction-approvals-steer.md` §2/§3): the question wizard is
 * one modal in the shared FIFO queue, answers exactly one question at a time and submits the
 * nested `answers` map once the last question is answered.
 */

const CWD = "/tmp/codex-tui-work";
const THREAD = FAKE_THREAD;

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

interface Harness {
  readonly app: App;
  readonly terminal: MockTerminal;
  readonly backend: FakeBackend;
  readonly clock: FakeClock;
  readonly exit: Promise<AppExit>;
}

async function makeApp(overrides: Partial<CreateAppOptions> = {}): Promise<Harness> {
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

const screenRows = (app: App): string[] => app.screenLines().map((line) => stripTerminalSequences(line));
const screenText = (app: App): string => screenRows(app).join("\n");
const rawScreen = (app: App): string => app.screenLines().join("\n");
const rawRow = (app: App, text: string): string => app.screenLines().find((line) => line.includes(text)) ?? "";

function questionRequest(
  requestId: number,
  params: Record<string, unknown>,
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
      ...params,
    },
  };
}

const answers = (harness: Harness): { requestId: number | string; result: unknown }[] =>
  harness.backend.serverRequestAnswers;

function twoOptionQuestions(): unknown[] {
  return [
    {
      id: "q_env",
      header: "Environment",
      question: "Which environment should I deploy to?",
      isOther: false,
      isSecret: false,
      options: [
        { label: "Staging", description: "safe sandbox" },
        { label: "Production", description: "live traffic" },
      ],
    },
    {
      id: "q_color",
      header: "Color",
      question: "Which color do you prefer?",
      isOther: false,
      isSecret: false,
      options: [
        { label: "Red", description: "warm" },
        { label: "Blue", description: "cool" },
      ],
    },
  ];
}

describe("question wizard", () => {
  it("shows one question at a time with the header and submits the exact nested answers map", async () => {
    const harness = await makeApp();
    const { backend, app, terminal } = harness;

    backend.emit(questionRequest(1, { questions: twoOptionQuestions() }));
    app.renderNow();

    let text = screenText(app);
    assert.match(text, /提问 Environment · 第 1\/2 题/, "header shows the question header and progress");
    assert.match(text, /Which environment should I deploy to\?/);
    assert.match(text, /Staging/);
    assert.match(text, /safe sandbox/, "option descriptions are rendered");
    assert.doesNotMatch(text, /Which color do you prefer\?/, "only one question at a time");
    assert.match(rawRow(app, "Staging"), /\x1b\[1m[^\n]*Staging/, "the option label is bold");
    assert.match(rawRow(app, "Staging"), /\x1b\[2msafe sandbox/, "the description is dim");

    // Default selection is the first option: Down moves to Production, Enter selects it and
    // advances automatically.
    terminal.feed("\x1b[B");
    app.renderNow();
    assert.match(rawRow(app, "Production"), /\x1b\[1m[^\n]*Production/, "the newly selected label is bold");
    terminal.pressEnter();
    app.renderNow();

    assert.deepEqual(answers(harness), [], "the first answer is not sent until the last question");
    text = screenText(app);
    assert.match(text, /提问 Color · 第 2\/2 题/);
    assert.match(text, /Which color do you prefer\?/);

    terminal.feed("\x1b[B");
    terminal.pressEnter();
    app.renderNow();

    assert.deepEqual(answers(harness), [
      {
        requestId: 1,
        result: {
          answers: {
            q_env: { answers: ["Production"] },
            q_color: { answers: ["Blue"] },
          },
        },
      },
    ]);
    assert.doesNotMatch(screenText(app), /Which color do you prefer\?/, "the wizard closes after submitting");
  });
});
function freeTextQuestions(): unknown[] {
  return [
    {
      id: "q_name",
      header: "Name",
      question: "What should I call you?",
      isOther: false,
      isSecret: false,
      options: null,
    },
  ];
}

describe("question wizard text input", () => {
  it("types letters and digits as text and submits the current question on Enter", async () => {
    const harness = await makeApp();
    const { backend, app, terminal } = harness;

    backend.emit(questionRequest(2, { questions: freeTextQuestions() }));
    app.renderNow();
    assert.match(screenText(app), /What should I call you\?/);

    terminal.type("Alice42");
    app.renderNow();
    assert.match(screenText(app), /Alice42/, "every letter and digit is text, never a shortcut");

    terminal.pressEnter();
    app.renderNow();

    assert.deepEqual(answers(harness), [
      { requestId: 2, result: { answers: { q_name: { answers: ["Alice42"] } } } },
    ]);
    assert.doesNotMatch(screenText(app), /What should I call you\?/);

    // If a letter had leaked to the Editor, Enter would now start a Turn with that draft.
    terminal.pressEnter();
    await flush();
    assert.equal(backend.turns.length, 0, "no keystroke reached the Editor");
  });

  it("appends Other to an option list, focuses the inline input, and keeps the draft per question", async () => {
    const harness = await makeApp();
    const { backend, app, terminal } = harness;

    backend.emit(
      questionRequest(3, {
        questions: [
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
            options: [{ label: "No", description: "" }],
          },
        ],
      }),
    );
    app.renderNow();
    assert.match(screenText(app), /其他（自定义输入）/);

    // Down twice reaches Other; Enter focuses the inline input instead of submitting.
    terminal.feed("\x1b[B");
    terminal.feed("\x1b[B");
    terminal.pressEnter();
    app.renderNow();
    terminal.type("Moon base");
    app.renderNow();
    assert.match(screenText(app), /Moon base/);

    terminal.pressEnter();
    app.renderNow();
    assert.match(screenText(app), /Anything else\?/);

    terminal.pressEnter();
    app.renderNow();
    assert.deepEqual(answers(harness), [
      {
        requestId: 3,
        result: { answers: { q_dest: { answers: ["Moon base"] }, q_note: { answers: ["No"] } } },
      },
    ]);
  });

  it("Tab toggles between the option list and the input without submitting", async () => {
    const harness = await makeApp();
    const { backend, app, terminal } = harness;

    backend.emit(
      questionRequest(4, {
        questions: [
          {
            id: "q_choice",
            header: "Choice",
            question: "Pick or type",
            isOther: true,
            isSecret: false,
            options: [{ label: "Known", description: "" }],
          },
        ],
      }),
    );
    app.renderNow();

    terminal.feed("\t");
    app.renderNow();
    terminal.type("typed answer");
    app.renderNow();
    assert.match(screenText(app), /typed answer/);
    assert.deepEqual(answers(harness), [], "Tab never submits");

    terminal.feed("\t");
    app.renderNow();
    terminal.pressEnter();
    app.renderNow();
    assert.deepEqual(answers(harness), [
      { requestId: 4, result: { answers: { q_choice: { answers: ["Known"] } } } },
    ]);
  });

  it("returns to the previous question with its draft and selection preserved", async () => {
    const harness = await makeApp();
    const { backend, app, terminal } = harness;

    backend.emit(
      questionRequest(5, {
        questions: [
          {
            id: "q_one",
            header: "One",
            question: "First question",
            isOther: false,
            isSecret: false,
            options: [
              { label: "Alpha", description: "" },
              { label: "Beta", description: "" },
            ],
          },
          {
            id: "q_two",
            header: "Two",
            question: "Second question",
            isOther: false,
            isSecret: false,
            options: [
              { label: "Gamma", description: "" },
              { label: "Delta", description: "" },
            ],
          },
        ],
      }),
    );
    app.renderNow();

    terminal.feed("\x1b[B"); // Beta
    terminal.pressEnter();
    app.renderNow();
    assert.match(screenText(app), /Second question/);

    terminal.feed("\x1b[B"); // Delta
    app.renderNow();
    assert.match(rawRow(app, "Delta"), /▸ /);

    // Left on the option list returns to the previous question (no text-cursor conflict).
    terminal.feed("\x1b[D");
    app.renderNow();
    assert.match(screenText(app), /First question/);
    assert.match(rawRow(app, "Beta"), /▸ /, "the previous selection is restored");

    // Change the first answer, return to the second: its selection position is kept.
    terminal.feed("\x1b[A"); // Alpha
    app.renderNow();
    assert.match(rawRow(app, "Alpha"), /▸ /);
    terminal.pressEnter();
    app.renderNow();
    assert.match(screenText(app), /Second question/);
    assert.match(rawRow(app, "Delta"), /▸ /, "the second question keeps its selection");

    terminal.pressEnter();
    app.renderNow();
    assert.deepEqual(answers(harness), [
      {
        requestId: 5,
        result: { answers: { q_one: { answers: ["Alpha"] }, q_two: { answers: ["Delta"] } } },
      },
    ]);
  });

  it("masks a secret answer as bullets and only exposes the plaintext in the final reply", async () => {
    const harness = await makeApp();
    const { backend, app, terminal } = harness;
    const secret = "sk-live-super-secret";

    backend.emit(
      questionRequest(6, {
        questions: [
          {
            id: "q_secret",
            header: "Token",
            question: "Paste the API token",
            isOther: false,
            isSecret: true,
            options: null,
          },
        ],
      }),
    );
    app.renderNow();

    terminal.type(secret);
    app.renderNow();

    const rendered = screenText(app);
    assert.doesNotMatch(rendered, /sk-live-super-secret/, "plaintext never reaches the screen");
    assert.match(rendered, /••/, "the input renders bullets instead");
    assert.doesNotMatch(backend.logs.join("\n"), /sk-live-super-secret/, "plaintext is never logged");

    terminal.pressEnter();
    app.renderNow();

    assert.deepEqual(answers(harness), [
      { requestId: 6, result: { answers: { q_secret: { answers: [secret] } } } },
    ]);
    assert.doesNotMatch(screenText(app), /sk-live-super-secret/);
  });

  it("skips the whole wizard with Esc, replying the empty map instead of a default option", async () => {
    const harness = await makeApp();
    const { backend, app, terminal } = harness;

    backend.emit(questionRequest(7, { questions: twoOptionQuestions() }));
    app.renderNow();
    terminal.feed("\x1b[B");
    terminal.feed("\x1b");
    app.renderNow();

    assert.deepEqual(answers(harness), [{ requestId: 7, result: { answers: {} } }]);
    assert.doesNotMatch(screenText(app), /Which environment/);
  });
});

describe("question wizard autoResolutionMs", () => {
  it("ticks the local countdown and replies the empty map when the deadline expires", async () => {
    const harness = await makeApp();
    const { backend, app, clock, terminal } = harness;

    backend.emit(questionRequest(8, { autoResolutionMs: 3_000, questions: twoOptionQuestions() }));
    app.renderNow();
    assert.match(screenText(app), /⏱ 3s/, "the countdown starts as soon as the dialog opens");

    clock.advance(1_000);
    app.renderNow();
    assert.match(screenText(app), /⏱ 2s/, "the remaining seconds refresh every second");

    clock.advance(2_000);
    app.renderNow();

    assert.deepEqual(answers(harness), [{ requestId: 8, result: { answers: {} } }]);
    assert.doesNotMatch(screenText(app), /Which environment/, "the dialog closes on timeout");
    assert.equal(clock.pendingTimers, 0, "the interval and timeout are cleared");

    // A key after the timeout must not resurrect the dialog.
    terminal.type("z");
    app.renderNow();
    assert.doesNotMatch(screenText(app), /Which environment/);
  });

  it("clears the timers and writes no reply when serverRequest/resolved arrives first", async () => {
    const harness = await makeApp();
    const { backend, app, clock } = harness;

    backend.emit(questionRequest(9, { autoResolutionMs: 3_000, questions: twoOptionQuestions() }));
    app.renderNow();
    backend.emit({ type: "server-request-resolved", threadId: THREAD.threadId, requestId: 9 });
    app.renderNow();

    assert.deepEqual(answers(harness), [], "the server already settled it: local cleanup only");
    assert.doesNotMatch(screenText(app), /Which environment/);
    assert.equal(clock.pendingTimers, 0);

    clock.advance(10_000);
    app.renderNow();
    assert.deepEqual(answers(harness), []);
  });

  it("clears the timers when the user answers before the deadline", async () => {
    const harness = await makeApp();
    const { backend, app, clock, terminal } = harness;

    backend.emit(questionRequest(10, { autoResolutionMs: 5_000, questions: twoOptionQuestions() }));
    app.renderNow();
    terminal.pressEnter();
    app.renderNow();
    terminal.pressEnter();
    app.renderNow();

    assert.equal(answers(harness).length, 1);
    assert.equal(clock.pendingTimers, 0, "answering cancels the countdown");
  });
});

describe("shared serial request queue", () => {
  it("queues questions behind an approval and advances FIFO across both kinds", async () => {
    const harness = await makeApp();
    const { backend, app, terminal } = harness;

    backend.emit({
      type: "approval-request",
      method: "item/commandExecution/requestApproval",
      requestId: 20,
      kind: "command",
      threadId: THREAD.threadId,
      turnId: "turn-1",
      itemId: "item-20",
      params: { kind: "command", command: "echo approval", availableDecisions: null },
    });
    backend.emit(questionRequest(21, { questions: twoOptionQuestions() }));
    app.renderNow();

    assert.match(screenText(app), /echo approval/);
    assert.doesNotMatch(screenText(app), /Which environment/, "one modal at a time across kinds");
    assert.match(screenText(app), /待处理 2/);

    terminal.type("n");
    app.renderNow();
    assert.match(screenText(app), /Which environment/, "the question presents after the approval");
    terminal.pressEnter();
    app.renderNow();
    terminal.pressEnter();
    app.renderNow();

    assert.deepEqual(answers(harness), [
      { requestId: 20, result: { decision: "decline" } },
      {
        requestId: 21,
        result: {
          answers: {
            q_env: { answers: ["Staging"] },
            q_color: { answers: ["Red"] },
          },
        },
      },
    ]);
  });
});

describe("question wizard affordances", () => {
  it("skips when the 跳过 affordance is clicked", async () => {
    const harness = await makeApp();
    const { backend, app, terminal } = harness;

    backend.emit(questionRequest(30, { questions: twoOptionQuestions() }));
    app.renderNow();

    const rows = app.screenLines();
    const hintRow = rows.findIndex((line) => stripTerminalSequences(line).includes("[跳过]"));
    assert.ok(hintRow >= 0);
    const titleRow = stripTerminalSequences(rows.find((line) => line.includes("╭─")) ?? "");
    const dialogColumn = visibleWidth(titleRow.slice(0, titleRow.indexOf("╭")));
    const stripped = stripTerminalSequences(rows[hintRow] ?? "");
    const beforeSkip = stripped.slice(dialogColumn, stripped.indexOf("[跳过]"));
    const x = dialogColumn + visibleWidth(beforeSkip) + 1;
    const y = hintRow + 1;

    terminal.feed(`\x1b[<0;${String(x)};${String(y)}M`);
    terminal.feed(`\x1b[<0;${String(x)};${String(y)}m`);
    app.renderNow();

    assert.deepEqual(answers(harness), [{ requestId: 30, result: { answers: {} } }]);
    assert.doesNotMatch(screenText(app), /Which environment/);
  });
});
