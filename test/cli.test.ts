import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Terminal } from "@earendil-works/pi-tui";

import { parseCliArgs, runCli, type CliDeps } from "../src/cli.js";
import type { CodexVersionProbe } from "../src/backend/version-gate.js";
import type { BackendClient } from "../src/backend/backend.js";
import { FakeClock } from "./helpers/fake-clock.js";
import { FAKE_THREAD, FakeBackend } from "./helpers/fake-backend.js";
import { MockTerminal } from "./helpers/mock-terminal.js";

interface Capture {
  readonly terminal: MockTerminal;
  readonly stdout: string[];
  readonly stderr: string[];
  readonly backend: FakeBackend;
  readonly clock: FakeClock;
  readonly codexBinCalls: string[];
  readonly openCalls: { codexBin: string; configHome: string }[];
  readonly deps: CliDeps;
}

function makeDeps(options: {
  probe?: CodexVersionProbe;
  openBackend?: () => Promise<BackendClient>;
  terminal?: Terminal;
  argv?: string[];
} = {}): Capture {
  const terminal = (options.terminal as MockTerminal | undefined) ?? new MockTerminal(100, 30);
  const stdout: string[] = [];
  const stderr: string[] = [];
  const backend = new FakeBackend();
  const clock = new FakeClock();
  const codexBinCalls: string[] = [];
  const openCalls: { codexBin: string; configHome: string }[] = [];

  const deps: CliDeps = {
    terminal,
    stdout: (text) => stdout.push(text),
    stderr: (text) => stderr.push(text),
    env: { CODEX_HOME: "/tmp/codex-home-test", HOME: "/Users/tester" },
    clock,
    cwd: "/tmp/codex-tui-work",
    homeDir: "/Users/tester",
    gitBranch: null,
    packageVersion: "0.0.1",
    configHome: "/tmp/codex-home-test",
    probeVersion: (codexBin) => {
      codexBinCalls.push(codexBin);
      return Promise.resolve(options.probe ?? { status: "ok", version: "0.180.0" });
    },
    openBackend: (openOptions) => {
      openCalls.push({ codexBin: openOptions.codexBin, configHome: openOptions.configHome });
      return options.openBackend ? options.openBackend() : Promise.resolve(backend);
    },
  };

  return { terminal, stdout, stderr, backend, clock, codexBinCalls, openCalls, deps };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("condition was not met in time");
}

const enteredAltScreen = (terminal: MockTerminal): boolean => terminal.all().includes("\x1b[?1049h");

describe("parseCliArgs", () => {
  it("parses --codex-bin in both spellings", () => {
    assert.deepEqual(parseCliArgs(["--codex-bin", "/opt/codex"]), { kind: "run", codexBin: "/opt/codex" });
    assert.deepEqual(parseCliArgs(["--codex-bin=/opt/codex"]), { kind: "run", codexBin: "/opt/codex" });
    assert.deepEqual(parseCliArgs([]), { kind: "run" });
  });

  it("recognizes help and our own version flags", () => {
    assert.deepEqual(parseCliArgs(["--help"]), { kind: "help" });
    assert.deepEqual(parseCliArgs(["-h"]), { kind: "help" });
    assert.deepEqual(parseCliArgs(["--version"]), { kind: "version" });
  });

  it("reports a missing --codex-bin value and unknown options", () => {
    const missing = parseCliArgs(["--codex-bin"]);
    assert.equal(missing.kind, "error");
    assert.match(missing.kind === "error" ? missing.message : "", /--codex-bin/);

    const unknown = parseCliArgs(["--turbo"]);
    assert.equal(unknown.kind, "error");
    assert.match(unknown.kind === "error" ? unknown.message : "", /--turbo/);
  });
});

describe("runCli version admission", () => {
  it("rejects codex 0.179.9 without ever entering the alt screen", async () => {
    const capture = makeDeps({ probe: { status: "ok", version: "0.179.9" } });

    const code = await runCli([], capture.deps);

    assert.notEqual(code, 0);
    assert.equal(enteredAltScreen(capture.terminal), false, "the terminal is never switched to the alt screen");
    assert.equal(capture.terminal.writes.length, 0);
    const text = capture.stderr.join("");
    assert.match(text, /0\.179\.9/);
    assert.match(text, /0\.180\.0/);
    assert.match(text, /npm install -g @openai\/codex/);
    assert.equal(capture.openCalls.length, 0, "the backend is never spawned");
  });

  it("rejects a missing codex binary with install guidance", async () => {
    const capture = makeDeps({ probe: { status: "missing", detail: "ENOENT" } });

    const code = await runCli([], capture.deps);

    assert.notEqual(code, 0);
    assert.equal(enteredAltScreen(capture.terminal), false);
    assert.match(capture.stderr.join(""), /npm install -g @openai\/codex/);
  });

  it("rejects unparseable version output", async () => {
    const capture = makeDeps({ probe: { status: "unparseable", output: "codex-cli (unknown build)" } });

    const code = await runCli([], capture.deps);

    assert.notEqual(code, 0);
    assert.equal(capture.stderr.some((line) => line.includes("unknown build")), true);
  });

  it("starts on 0.180.0 and exits 0 on /quit", async () => {
    const capture = makeDeps({ probe: { status: "ok", version: "0.180.0" } });

    const running = runCli([], capture.deps);
    await waitFor(() => capture.terminal.started);

    capture.terminal.type("/quit");
    capture.terminal.pressEnter();

    assert.equal(await running, 0);
    assert.equal(enteredAltScreen(capture.terminal), true);
    assert.equal(capture.backend.startThreadCalls, 1, "a Thread is opened before the UI starts");
    assert.equal(capture.backend.shutdownCalls, 1);
    assert.equal(capture.stderr.length, 0, "no warning for the target version");
  });

  it("starts on 0.181.0 with exactly one non-fatal warning line", async () => {
    const capture = makeDeps({ probe: { status: "ok", version: "0.181.0" } });

    const running = runCli([], capture.deps);
    await waitFor(() => capture.terminal.started);

    capture.terminal.type("/quit");
    capture.terminal.pressEnter();
    assert.equal(await running, 0);

    assert.equal(enteredAltScreen(capture.terminal), true, "a newer version still starts");
    const warnings = capture.stderr.filter((line) => line.includes("0.181.0"));
    assert.equal(warnings.length, 1, `exactly one warning (got ${JSON.stringify(capture.stderr)})`);
    assert.match(warnings[0] ?? "", /0\.180\.x/);
  });
});

describe("runCli arguments and startup", () => {
  it("passes --codex-bin through to the version probe and the backend spawn", async () => {
    const capture = makeDeps({ probe: { status: "ok", version: "0.180.0" } });

    const running = runCli(["--codex-bin", "/opt/custom/codex"], capture.deps);
    await waitFor(() => capture.terminal.started);
    capture.terminal.type("/quit");
    capture.terminal.pressEnter();
    await running;

    assert.deepEqual(capture.codexBinCalls, ["/opt/custom/codex"]);
    assert.equal(capture.openCalls[0]?.codexBin, "/opt/custom/codex");
    assert.equal(capture.openCalls[0]?.configHome, "/tmp/codex-home-test");
  });

  it("prints usage for --help and exits 0", async () => {
    const capture = makeDeps();

    const code = await runCli(["--help"], capture.deps);

    assert.equal(code, 0);
    assert.match(capture.stdout.join(""), /--codex-bin/);
    assert.equal(capture.terminal.writes.length, 0);
  });

  it("exits 2 on an unknown option without touching the terminal", async () => {
    const capture = makeDeps();

    const code = await runCli(["--turbo"], capture.deps);

    assert.equal(code, 2);
    assert.match(capture.stderr.join(""), /--turbo/);
    assert.equal(capture.terminal.writes.length, 0);
  });

  it("exits 1 with the backend error when the handshake fails", async () => {
    const capture = makeDeps({
      openBackend: () => Promise.reject(new Error("codex app-server 启动失败：initialize handshake timed out after 10000ms")),
    });

    const code = await runCli([], capture.deps);

    assert.equal(code, 1);
    assert.match(capture.stderr.join(""), /启动失败/);
    assert.equal(enteredAltScreen(capture.terminal), false);
  });

  it("exits 1 and shuts the backend down when thread/start fails", async () => {
    const capture = makeDeps();
    capture.backend.startThread = () => Promise.reject(new Error("thread/start.historyMode requires experimentalApi capability"));

    const code = await runCli([], capture.deps);

    assert.equal(code, 1);
    assert.match(capture.stderr.join(""), /historyMode requires experimentalApi/);
    assert.equal(capture.backend.shutdownCalls, 1, "the backend does not outlive a failed startup");
    assert.equal(enteredAltScreen(capture.terminal), false);
  });

  it("still starts when tui.toml is broken, printing a warning instead", async () => {
    const capture = makeDeps({ probe: { status: "ok", version: "0.180.0" } });
    const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = await mkdtemp(join(tmpdir(), "codex-tui-cli-config-"));
    await writeFile(join(dir, "tui.toml"), "[appearance\nnope = ???\n");
    capture.deps.configHome = dir;

    try {
      const running = runCli([], capture.deps);
      await waitFor(() => capture.terminal.started);
      capture.terminal.type("/quit");
      capture.terminal.pressEnter();
      assert.equal(await running, 0);
      assert.match(capture.stderr.join(""), /tui\.toml/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("uses FAKE_THREAD's backfilled configuration in the footer", async () => {
    const capture = makeDeps({ probe: { status: "ok", version: "0.180.0" } });
    capture.backend.startThread = () => Promise.resolve(FAKE_THREAD);

    const running = runCli([], capture.deps);
    await waitFor(() => capture.terminal.started);

    const text = capture.terminal.all();
    assert.match(text, /gpt-6\.3-astra/);
    assert.match(text, /on-request\/read-only/);

    capture.terminal.type("/quit");
    capture.terminal.pressEnter();
    assert.equal(await running, 0);
  });
});