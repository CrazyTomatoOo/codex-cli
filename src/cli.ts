#!/usr/bin/env node
/**
 * `codex-tui` executable: argument parsing → `codex` version admission → backend handshake →
 * `thread/start` → alt-screen TUI.
 *
 * Ordering is deliberate: **every failure before the TUI starts is reported in the plain
 * terminal**, with the alt screen never entered, so the user keeps their scrollback and a
 * readable error. (Spec: `lifecycle-and-resume.md` §1.4, §2.)
 */
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { ProcessTerminal, type Terminal } from "@earendil-works/pi-tui";

import type { BackendClient, ThreadStartInfo } from "./backend/backend.js";
import { ConnectionManager, type ConnectionControl } from "./backend/connection-manager.js";
import { AppServerSupervisor } from "./backend/process-supervisor.js";
import { type CodexVersionProbe, evaluateCodexVersion, probeCodexVersion } from "./backend/version-gate.js";
import { type Clock, systemClock } from "./clock.js";
import { readTuiConfig, resolveConfigHome } from "./config/toml-config.js";
import { readGitBranch } from "./git-info.js";
import { createApp } from "./ui/app.js";
import { installSuspendGuard } from "./ui/suspend-guard.js";
import { readPackageVersion } from "./version.js";

const DEFAULT_CODEX_BIN = "codex";
/** `clientInfo.name` becomes the HTTP originator; ASCII and stable across clients. */
const CLIENT_NAME = "codex_pitui";

export const USAGE = [
  "codex-tui — 基于 pi-tui 的 Codex 终端界面",
  "",
  "用法:",
  "  codex-tui [--codex-bin <path>]",
  "",
  "选项:",
  "  --codex-bin <path>   指定 codex 可执行文件（默认使用 PATH 中的 codex）",
  "  -h, --help           显示本帮助",
  "  --version            显示 codex-tui 版本",
  "",
  "要求: codex >= 0.180.0。退出: /quit（或 /exit），空闲时 2 秒内双击 Ctrl+C。",
].join("\n");

export type CliArgs =
  | { readonly kind: "run"; readonly codexBin?: string }
  | { readonly kind: "help" }
  | { readonly kind: "version" }
  | { readonly kind: "error"; readonly message: string };

export function parseCliArgs(argv: readonly string[]): CliArgs {
  let codexBin: string | undefined;

  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index] ?? "";

    if (argument === "-h" || argument === "--help") return { kind: "help" };
    if (argument === "--version") return { kind: "version" };

    if (argument === "--codex-bin") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("-")) {
        return { kind: "error", message: "选项 --codex-bin 需要一个可执行文件路径" };
      }
      codexBin = value;
      index += 1;
      continue;
    }
    if (argument.startsWith("--codex-bin=")) {
      const value = argument.slice("--codex-bin=".length);
      if (value === "") return { kind: "error", message: "选项 --codex-bin 需要一个可执行文件路径" };
      codexBin = value;
      continue;
    }
    return { kind: "error", message: `未知参数：${argument}` };
  }

  return { kind: "run", ...(codexBin === undefined ? {} : { codexBin }) };
}

export interface OpenBackendOptions {
  codexBin: string;
  cwd: string;
  configHome: string;
  packageVersion: string;
  clock: Clock;
  env: NodeJS.ProcessEnv;
}

export interface CliDeps {
  terminal: Terminal;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env?: NodeJS.ProcessEnv;
  clock?: Clock;
  cwd?: string;
  homeDir?: string;
  gitBranch?: string | null;
  packageVersion?: string;
  /** Overrides `$CODEX_HOME` resolution. */
  configHome?: string;
  probeVersion?: (codexBin: string, options: { timeoutMs?: number }) => Promise<CodexVersionProbe>;
  openBackend?: (options: OpenBackendOptions) => Promise<BackendClient>;
}

export async function runCli(argv: readonly string[], deps: CliDeps): Promise<number> {
  const parsed = parseCliArgs(argv);
  if (parsed.kind === "error") {
    deps.stderr(`${parsed.message}\n\n${USAGE}\n`);
    return 2;
  }
  if (parsed.kind === "help") {
    deps.stdout(`${USAGE}\n`);
    return 0;
  }

  const env = deps.env ?? process.env;
  const clock = deps.clock ?? systemClock;
  const cwd = deps.cwd ?? process.cwd();
  const configHome = deps.configHome ?? resolveConfigHome(env);
  const packageVersion = deps.packageVersion ?? (await readPackageVersion());

  if (parsed.kind === "version") {
    deps.stdout(`codex-tui ${packageVersion}\n`);
    return 0;
  }

  // 1. Admission. A rejected binary must never switch the terminal.
  const codexBin = parsed.codexBin ?? DEFAULT_CODEX_BIN;
  const probe = await (deps.probeVersion ?? probeCodexVersion)(codexBin, {});
  const gate = evaluateCodexVersion(probe);
  if (!gate.ok) {
    deps.stderr(`${gate.message ?? ""}\n`);
    return 1;
  }
  if (gate.warning !== undefined) deps.stderr(`${gate.warning}\n`);

  // 2. Local config: a broken `tui.toml` warns and degrades, it never blocks startup.
  const loadedConfig = await readTuiConfig({ configHome });
  for (const warning of loadedConfig.warnings) deps.stderr(`配置警告: ${warning}\n`);

  // 3. Backend: spawn, handshake, then open a fresh Thread — all before the alt screen.
  let backend: BackendClient;
  try {
    backend = await (deps.openBackend ?? openRealBackend)({
      codexBin,
      cwd,
      configHome,
      packageVersion,
      clock,
      env,
    });
  } catch (error) {
    deps.stderr(
      `codex-tui 启动失败：${messageOf(error)}\n日志目录: ${join(configHome, "tui-logs")}\n`,
    );
    return 1;
  }

  let threadInfo: ThreadStartInfo;
  try {
    threadInfo = await backend.startThread();
  } catch (error) {
    deps.stderr(`codex-tui 启动失败：thread/start 失败：${messageOf(error)}\n`);
    await backend.shutdown().catch(() => undefined);
    return 1;
  }

  // 4. UI.
  const app = createApp({
    terminal: deps.terminal,
    backend,
    threadInfo,
    cwd: threadInfo.cwd === "" ? cwd : threadInfo.cwd,
    packageVersion,
    clock,
    homeDir: deps.homeDir ?? env.HOME ?? homedir(),
    gitBranch: deps.gitBranch === undefined ? await readGitBranch(cwd) : deps.gitBranch,
    startupNotices:
      gate.warning === undefined ? [] : [{ level: "warning", text: gate.warning }],
    tuiConfig: loadedConfig.config,
    configHome,
    keybindings: loadedConfig.keybindingsRaw,
    codexVersion: gate.version ?? null,
    ...(isConnectionControl(backend) ? { connection: backend } : {}),
    termProgram: env.TERM_PROGRAM,
  });

  // `Ctrl+Z` must never leave the alt screen half-suspended (ticket #27).
  const disposeSuspendGuard = installSuspendGuard({ notify: (message) => app.notify(message) });
  try {
    const exit = await app.start();
    return exit.code;
  } finally {
    disposeSuspendGuard();
  }
}

/** Default backend: one supervised child in its own process group, one RPC connection. */
async function openRealBackend(options: OpenBackendOptions): Promise<BackendClient> {
  const logsDir = join(options.configHome, "tui-logs");
  return ConnectionManager.open({
    clock: options.clock,
    logDir: logsDir,
    transportFactory: async () =>
      AppServerSupervisor.spawn({
        codexBin: options.codexBin,
        cwd: options.cwd,
        logsDir,
        env: options.env,
        clock: options.clock,
      }),
    backendOptions: {
      cwd: options.cwd,
      clientInfo: { name: CLIENT_NAME, version: options.packageVersion },
      clock: options.clock,
    },
  });
}

function isConnectionControl(value: BackendClient): value is BackendClient & ConnectionControl {
  const candidate = value as Partial<ConnectionControl>;
  return typeof candidate.onConnectionEvent === "function" && typeof candidate.reconnectNow === "function";
}

/** Real entry point for the npm bin. */
export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const code = await runCli(argv, {
    terminal: new ProcessTerminal(),
    stdout: (text) => {
      process.stdout.write(text);
    },
    stderr: (text) => {
      process.stderr.write(text);
    },
  });
  process.exitCode = code;
}

/** True when this module is the process entry point (resolves bin symlinks). */
function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  await main();
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
