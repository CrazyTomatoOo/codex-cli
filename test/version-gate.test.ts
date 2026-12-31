import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  MINIMUM_CODEX_VERSION,
  VERSION_PROBE_TIMEOUT_MS,
  compareVersions,
  evaluateCodexVersion,
  parseCodexVersion,
  probeCodexVersion,
} from "../src/backend/version-gate.js";

const fixtureBin = fileURLToPath(new URL("./fixtures/fake-codex.mjs", import.meta.url));
const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "codex-tui-gate-"));
  tempDirs.push(dir);
  return dir;
}

after(async () => {
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true });
});

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("version parsing", () => {
  it("reads a semver out of the codex --version line", () => {
    assert.equal(parseCodexVersion("codex-cli 0.180.0\n"), "0.180.0");
    assert.equal(parseCodexVersion("codex-cli 0.181.0"), "0.181.0");
    assert.equal(parseCodexVersion("codex-cli 1.2.10"), "1.2.10");
  });

  it("returns undefined for output with no version", () => {
    assert.equal(parseCodexVersion("codex-cli (unknown build)"), undefined);
    assert.equal(parseCodexVersion(""), undefined);
  });

  it("orders versions numerically, not lexically", () => {
    assert.equal(compareVersions("0.180.0", "0.180.0"), 0);
    assert.equal(compareVersions("0.179.9", "0.180.0"), -1);
    assert.equal(compareVersions("0.180.10", "0.180.9"), 1);
    assert.equal(compareVersions("1.0.0", "0.181.0"), 1);
  });
});

describe("version gate", () => {
  it("rejects 0.179.9 with the detected version, the minimum and upgrade guidance", async () => {
    const probe = await probeCodexVersion(fixtureBin, { env: { ...process.env, FAKE_CODEX_VERSION: "0.179.9" } });
    assert.deepEqual({ status: probe.status, version: probe.version }, { status: "ok", version: "0.179.9" });

    const gate = evaluateCodexVersion(probe);
    assert.equal(gate.ok, false);
    const message = gate.message ?? "";
    assert.match(message, /0\.179\.9/, "shows what was detected");
    assert.match(message, new RegExp(MINIMUM_CODEX_VERSION.replaceAll(".", "\\.")), "shows the minimum");
    assert.match(message, /npm install -g @openai\/codex/, "gives an upgrade command");
    assert.match(message, /--codex-bin/, "mentions overriding the binary");
    assert.match(message, /未进入全屏/, "states the terminal was never switched");
  });

  it("accepts 0.180.0 with no warning", async () => {
    const probe = await probeCodexVersion(fixtureBin, { env: { ...process.env, FAKE_CODEX_VERSION: "0.180.0" } });
    const gate = evaluateCodexVersion(probe);

    assert.equal(gate.ok, true);
    assert.equal(gate.version, "0.180.0");
    assert.equal(gate.warning, undefined);
  });

  it("accepts a newer 0.181.0 with exactly one non-fatal warning", async () => {
    const probe = await probeCodexVersion(fixtureBin, { env: { ...process.env, FAKE_CODEX_VERSION: "0.181.0" } });
    const gate = evaluateCodexVersion(probe);

    assert.equal(gate.ok, true);
    assert.equal(gate.version, "0.181.0");
    assert.ok(gate.warning);
    assert.match(gate.warning ?? "", /0\.181\.0/);
    assert.match(gate.warning ?? "", /0\.180\.x/);
  });

  it("accepts 0.180.1 (same target line) without a warning", () => {
    const gate = evaluateCodexVersion({ status: "ok", version: "0.180.1" });
    assert.equal(gate.ok, true);
    assert.equal(gate.warning, undefined);
  });

  it("defaults to a 5s probe deadline", () => {
    assert.equal(VERSION_PROBE_TIMEOUT_MS, 5_000);
    assert.match(evaluateCodexVersion({ status: "timeout", timeoutMs: 5_000 }).message ?? "", /5 秒/);
  });

  it("rejects a missing binary and tells the user how to install codex", async () => {
    const probe = await probeCodexVersion("/nonexistent/definitely-not-codex");
    assert.equal(probe.status, "missing");

    const gate = evaluateCodexVersion(probe);
    assert.equal(gate.ok, false);
    assert.match(gate.message ?? "", /codex/);
    assert.match(gate.message ?? "", /npm install -g @openai\/codex/);
    assert.match(gate.message ?? "", /未进入全屏/);
  });

  it("rejects output with no parseable version and shows it", async () => {
    const probe = await probeCodexVersion(fixtureBin, {
      env: { ...process.env, FAKE_CODEX_VERSION_MODE: "unparseable" },
    });
    assert.equal(probe.status, "unparseable");

    const gate = evaluateCodexVersion(probe);
    assert.equal(gate.ok, false);
    assert.match(gate.message ?? "", /unknown build/, "echoes what the binary printed");
  });

  it("rejects a non-zero --version exit and keeps its stderr", async () => {
    const probe = await probeCodexVersion(fixtureBin, { env: { ...process.env, FAKE_CODEX_VERSION_MODE: "fail" } });
    assert.equal(probe.status, "failed");

    const gate = evaluateCodexVersion(probe);
    assert.equal(gate.ok, false);
    assert.match(gate.message ?? "", /3/, "reports the exit code");
    assert.match(gate.message ?? "", /cannot determine version/, "reports the stderr text");
  });

  it("gives up after the 5s default deadline and kills the probe process", async () => {
    const dir = await tempDir();
    const pidFile = join(dir, "pid.txt");
    const started = Date.now();
    const probe = await probeCodexVersion(fixtureBin, {
      timeoutMs: 250,
      env: { ...process.env, FAKE_CODEX_VERSION_MODE: "sleep", FAKE_CODEX_PID_FILE: pidFile },
    });
    const elapsed = Date.now() - started;

    assert.equal(probe.status, "timeout");
    assert.ok(elapsed < 3_000, `probe gave up promptly (${elapsed}ms)`);

    const gate = evaluateCodexVersion(probe);
    assert.equal(gate.ok, false);
    assert.match(gate.message ?? "", /250 毫秒/, "the message states the deadline that was used");

    const pid = Number(readFileSync(pidFile, "utf8").trim());
    assert.ok(Number.isInteger(pid) && pid > 0);

    let alive = isAlive(pid);
    for (let i = 0; i < 40 && alive; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      alive = isAlive(pid);
    }
    assert.equal(alive, false, "the timed-out probe process was killed, not orphaned");
  });
});