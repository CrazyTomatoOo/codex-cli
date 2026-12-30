#!/usr/bin/env node
/**
 * Scripted stand-in for the `codex` binary used by tests.
 *
 * It reproduces only what the TUI talks to:
 *   `--version`      prints a version line (or misbehaves, by env var)
 *   `app-server`     speaks the newline-delimited JSON protocol on stdio
 *
 * Version-mode env vars:
 *   FAKE_CODEX_VERSION        version printed, default "0.180.0"
 *   FAKE_CODEX_VERSION_MODE   "ok" (default) | "unparseable" | "sleep" | "fail"
 *   FAKE_CODEX_PID_FILE       append this pid to the file (orphan checks)
 *
 * App-server env vars (see the protocol section below).
 */
import { appendFileSync } from "node:fs";

const args = process.argv.slice(2);
const mode = process.env.FAKE_CODEX_VERSION_MODE ?? "ok";
const version = process.env.FAKE_CODEX_VERSION ?? "0.180.0";

if (process.env.FAKE_CODEX_PID_FILE) {
  appendFileSync(process.env.FAKE_CODEX_PID_FILE, `${process.pid}\n`);
}

if (args.includes("--version")) {
  if (mode === "unparseable") {
    process.stdout.write("codex-cli (unknown build)\n");
    process.exit(0);
  }
  if (mode === "fail") {
    process.stderr.write("error: cannot determine version\n");
    process.exit(3);
  }
  if (mode === "sleep") {
    // Stays alive past the probe deadline; the probe must kill it.
    setInterval(() => {}, 1_000);
  } else {
    process.stdout.write(`codex-cli ${version}\n`);
    process.exit(0);
  }
} else if (args[0] === "app-server") {
  await runAppServer();
} else {
  process.stderr.write(`fake-codex: unsupported arguments: ${args.join(" ")}\n`);
  process.exit(2);
}

// ── app-server ────────────────────────────────────────────────────────────────

async function runAppServer() {
  const { createInterface } = await import("node:readline");
  const deltas = (process.env.FAKE_CODEX_DELTAS ?? "Hello from the fake backend.").split("|");
  const deltaDelayMs = Number(process.env.FAKE_CODEX_DELTA_DELAY_MS ?? "5");
  const noise = process.env.FAKE_CODEX_NOISE === "1";
  const ignoreStdinEof = process.env.FAKE_CODEX_IGNORE_STDIN_EOF === "1";
  const hangTurn = process.env.FAKE_CODEX_HANG_TURN === "1";
  const threadId = "01a2c761-9004-7892-bd68-22997978cdaa";
  let turnCounter = 0;
  let initialized = false;

  const send = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`);
  const notify = (method, params) => send({ method, params, emittedAtMs: Date.now() });

  if (process.env.FAKE_CODEX_IGNORE_SIGTERM === "1") {
    process.on("SIGTERM", () => {});
  }

  const iface = createInterface({ input: process.stdin, crlfDelay: Infinity });
  iface.on("line", (line) => {
    if (line.trim() === "") return;
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      process.stderr.write("fake-codex: non-JSON request line\n");
      return;
    }
    if (noise) {
      process.stdout.write("this line is not json\n");
    }
    handle(frame);
  });

  iface.on("close", () => {
    if (ignoreStdinEof) return;
    process.exit(0);
  });

  function handle(frame) {
    const { id, method, params } = frame;
    const respond = (result) => send({ id, result });

    switch (method) {
      case "initialize":
        if (initialized) {
          send({ id, error: { code: -32600, message: "Already initialized" } });
          return;
        }
        initialized = true;
        respond({
          userAgent: `codex_pitui/0.180.0 fake (codex_pitui; ${params?.clientInfo?.version ?? "0"})`,
          codexHome: process.env.CODEX_HOME ?? "/tmp/fake-codex-home",
          platformFamily: "unix",
          platformOs: "macos",
          // Extra field: responses must be parsed as supersets.
          futureField: "ignored",
        });
        // Notifications start flowing before the client's `initialized` (measured fact).
        notify("remoteControl/status/changed", { status: "disabled" });
        return;
      case "initialized":
        return;
      case "thread/start":
        respond({
          thread: {
            id: threadId,
            preview: "",
            ephemeral: false,
            historyMode: params?.historyMode ?? "legacy",
            model: "gpt-6.3-astra",
            modelProvider: "openai",
            reasoningEffort: "medium",
            cwd: params?.cwd ?? process.cwd(),
            status: { type: "idle" },
            turns: [],
          },
          model: "gpt-6.3-astra",
          modelProvider: "openai",
          serviceTier: null,
          cwd: params?.cwd ?? process.cwd(),
          approvalPolicy: "on-request",
          approvalsReviewer: "user",
          sandbox: { type: "readOnly", networkAccess: false },
          reasoningEffort: "medium",
        });
        notify("thread/started", { thread: { id: threadId } });
        return;
      case "thread/list":
        respond({ data: [], nextCursor: null, backwardsCursor: null });
        return;
      case "thread/turns/list":
        respond({ data: [], itemsRevision: null, nextCursor: null, backwardsCursor: null });
        return;
      case "turn/start": {
        turnCounter += 1;
        const turnId = `turn-${turnCounter}`;
        const userItemId = `user-${turnCounter}`;
        const agentItemId = `agent-${turnCounter}`;
        respond({ turn: { id: turnId, items: [], itemsView: "notLoaded", status: "inProgress", error: null, startedAt: null } });
        notify("thread/status/changed", { threadId, status: { type: "active", activeFlags: [] } });
        notify("turn/started", { threadId, turn: { id: turnId, status: "inProgress", items: [], error: null, startedAt: 1 } });
        notify("item/started", {
          threadId,
          turnId,
          startedAtMs: Date.now(),
          item: { type: "userMessage", id: userItemId, clientId: null, content: [{ type: "text", text: params?.input?.[0]?.text ?? "", text_elements: [] }] },
        });
        notify("item/completed", {
          threadId,
          turnId,
          completedAtMs: Date.now(),
          item: { type: "userMessage", id: userItemId, clientId: null, content: [{ type: "text", text: params?.input?.[0]?.text ?? "", text_elements: [] }] },
        });
        notify("item/started", {
          threadId,
          turnId,
          startedAtMs: Date.now(),
          item: { type: "agentMessage", id: agentItemId, text: "", phase: null, moderation: null, memoryCitation: null, delivery: null, questions: null, fileEnvironment: null },
        });
        if (hangTurn) return;

        let index = 0;
        const tick = () => {
          if (index < deltas.length) {
            notify("item/agentMessage/delta", { threadId, turnId, itemId: agentItemId, delta: deltas[index++] });
            setTimeout(tick, deltaDelayMs);
            return;
          }
          notify("item/completed", {
            threadId,
            turnId,
            completedAtMs: Date.now(),
            contentTokenCount: null,
            item: {
              type: "agentMessage",
              id: agentItemId,
              text: deltas.join(""),
              phase: null,
              moderation: null,
              memoryCitation: null,
              delivery: null,
              questions: null,
              fileEnvironment: null,
            },
          });
          notify("turn/completed", {
            threadId,
            turn: { id: turnId, status: "completed", items: [], error: null, startedAt: 1, completedAt: 2, durationMs: 1000 },
          });
        };
        setTimeout(tick, deltaDelayMs);
        return;
      }
      case "turn/interrupt": {
        respond({});
        const turnId = `turn-${turnCounter}`;
        notify("thread/status/changed", { threadId, status: { type: "idle" } });
        notify("turn/completed", {
          threadId,
          turn: { id: turnId, status: "interrupted", items: [], error: null, startedAt: 1, completedAt: 2, durationMs: 100 },
        });
        return;
      }
      default:
        send({ id, error: { code: -32600, message: `Invalid request: unknown variant \`${method}\`` } });
    }
  }
}