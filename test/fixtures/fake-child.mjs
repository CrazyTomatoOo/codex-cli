#!/usr/bin/env node
/**
 * Generic scripted child process for process-supervisor tests.
 *
 * Env:
 *   FAKE_CHILD_PID_FILE           append own pid
 *   FAKE_CHILD_ARGS_FILE          append the argv it was spawned with
 *   FAKE_CHILD_GRANDCHILD_PID_FILE spawn a long-lived grandchild and append its pid
 *   FAKE_CHILD_STDERR_LINES       write this many stderr lines
 *   FAKE_CHILD_ECHO_STDIN         echo each stdin line to stdout as "echo:<line>"
 *   FAKE_CHILD_IGNORE_STDIN_EOF   keep running after stdin ends
 *   FAKE_CHILD_IGNORE_SIGTERM     swallow SIGTERM (forces SIGKILL escalation)
 *   FAKE_CHILD_EXIT_AFTER_MS      exit on this timer
 *   FAKE_CHILD_EXIT_CODE          exit code (default 0)
 */
import { appendFileSync, closeSync } from "node:fs";
import { spawn } from "node:child_process";

const keepAlive = () => setInterval(() => {}, 1_000);

if (process.env.FAKE_CHILD_CLOSE_STDIN === "1") {
  // Force the parent's next writes to fail with EPIPE / ERR_STREAM_DESTROYED.
  process.stdin.destroy();
  try {
    closeSync(0);
  } catch {
    // Already closed.
  }
}

const pidFile = process.env.FAKE_CHILD_PID_FILE;
if (pidFile) appendFileSync(pidFile, `${process.pid}\n`);

const argsFile = process.env.FAKE_CHILD_ARGS_FILE;
if (argsFile) appendFileSync(argsFile, `${JSON.stringify(process.argv.slice(2))}\n`);

const grandchildPidFile = process.env.FAKE_CHILD_GRANDCHILD_PID_FILE;
if (grandchildPidFile) {
  // Inherits this process group, so a group kill must take it down too.
  const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  appendFileSync(grandchildPidFile, `${grandchild.pid}\n`);
}

const stderrLines = Number(process.env.FAKE_CHILD_STDERR_LINES ?? "0");
for (let index = 0; index < stderrLines; index++) {
  process.stderr.write(`stderr line ${index}\n`);
}

if (process.env.FAKE_CHILD_IGNORE_SIGTERM === "1") {
  process.on("SIGTERM", () => {});
}

if (process.env.FAKE_CHILD_ECHO_STDIN === "1") {
  const { createInterface } = await import("node:readline");
  const iface = createInterface({ input: process.stdin, crlfDelay: Infinity });
  iface.on("line", (line) => process.stdout.write(`echo:${line}\n`));
  iface.on("close", () => {
    if (process.env.FAKE_CHILD_IGNORE_STDIN_EOF !== "1") process.exit(Number(process.env.FAKE_CHILD_EXIT_CODE ?? "0"));
  });
} else if (process.env.FAKE_CHILD_IGNORE_STDIN_EOF !== "1") {
  process.stdin.on("end", () => process.exit(Number(process.env.FAKE_CHILD_EXIT_CODE ?? "0")));
  process.stdin.resume();
}

const exitAfter = Number(process.env.FAKE_CHILD_EXIT_AFTER_MS ?? "0");
if (exitAfter > 0) {
  setTimeout(() => process.exit(Number(process.env.FAKE_CHILD_EXIT_CODE ?? "0")), exitAfter);
}

keepAlive();
