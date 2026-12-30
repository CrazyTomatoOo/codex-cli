import { spawn } from "node:child_process";

/**
 * `codex` binary admission control.
 *
 * The TUI speaks a fast-moving private protocol, so starting against an unknown binary is
 * worse than refusing: a rejected binary exits non-zero *before* the alt screen is entered,
 * leaving the user's terminal untouched and their scrollback intact.
 *
 * Spec: `docs/spec/lifecycle-and-resume.md` §1.4.
 */

export const MINIMUM_CODEX_VERSION = "0.180.0";
/** The protocol types vendored under `src/protocol/generated/` were generated from this line. */
export const TARGET_CODEX_VERSION_LINE = "0.180.x";

export const VERSION_PROBE_TIMEOUT_MS = 5_000;

export type CodexVersionProbeStatus = "ok" | "missing" | "unparseable" | "failed" | "timeout";

export interface CodexVersionProbe {
  readonly status: CodexVersionProbeStatus;
  /** Parsed `major.minor.patch`, present iff `status === "ok"`. */
  readonly version?: string;
  /** Raw combined stdout+stderr, trimmed, for diagnostics. */
  readonly output?: string;
  /** Human-readable failure detail (ENOENT message, exit code, deadline). */
  readonly detail?: string;
  readonly timeoutMs?: number;
}

export interface CodexVersionGate {
  readonly ok: boolean;
  readonly version?: string;
  /** Non-fatal notice shown once when the binary is newer than the vendored types. */
  readonly warning?: string;
  /** Plain-terminal stderr text explaining a rejection. */
  readonly message?: string;
}

/** Extracts `major.minor.patch` from `codex --version` output. */
export function parseCodexVersion(text: string): string | undefined {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  return match ? `${match[1]}.${match[2]}.${match[3]}` : undefined;
}

export function compareVersions(a: string, b: string): number {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  for (let index = 0; index < 3; index++) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}

/** Runs `<codexBin> --version` with a hard deadline; never leaves the probe process behind. */
export function probeCodexVersion(
  codexBin: string,
  options: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<CodexVersionProbe> {
  const timeoutMs = options.timeoutMs ?? VERSION_PROBE_TIMEOUT_MS;

  return new Promise<CodexVersionProbe>((resolve) => {
    let settled = false;
    let stdout = "";
    let stderr = "";

    const finish = (probe: CodexVersionProbe): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(probe);
    };

    const child = spawn(codexBin, ["--version"], {
      stdio: ["ignore", "pipe", "pipe"],
      env: options.env ?? process.env,
    });

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({
        status: "timeout",
        timeoutMs,
        detail: `\`${codexBin} --version\` did not answer within ${timeoutMs}ms`,
      });
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") {
        finish({ status: "missing", detail: `找不到可执行文件 ${codexBin} (${error.code})` });
        return;
      }
      finish({ status: "failed", detail: error.message });
    });

    child.on("close", (code, signal) => {
      const output = `${stdout}${stderr}`.trim();
      if (code !== 0) {
        finish({
          status: "failed",
          output,
          detail: signal ? `被信号 ${signal} 终止` : `退出码 ${String(code)}`,
        });
        return;
      }
      const version = parseCodexVersion(output);
      if (!version) {
        finish({ status: "unparseable", output, detail: "输出中没有 x.y.z 版本号" });
        return;
      }
      finish({ status: "ok", version, output });
    });
  });
}

/** Turns a probe into an admission decision plus the exact plain-terminal rejection text. */
export function evaluateCodexVersion(probe: CodexVersionProbe): CodexVersionGate {
  if (probe.status !== "ok" || !probe.version) {
    return { ok: false, message: formatVersionRejection(probe) };
  }

  if (compareVersions(probe.version, MINIMUM_CODEX_VERSION) < 0) {
    return { ok: false, version: probe.version, message: formatVersionRejection(probe) };
  }

  const newerThanTarget = !probe.version.startsWith(`${TARGET_CODEX_VERSION_LINE.slice(0, -2)}.`);
  const warning = newerThanTarget
    ? `当前 codex 为 ${probe.version}，适配目标为 ${TARGET_CODEX_VERSION_LINE}；继续启动，遇到不兼容方法会明确提示。`
    : undefined;

  return { ok: true, version: probe.version, ...(warning ? { warning } : {}) };
}

export function formatVersionRejection(probe: CodexVersionProbe): string {
  const detected = describeProbe(probe);
  return [
    `codex-tui 无法启动：需要 codex >= ${MINIMUM_CODEX_VERSION}`,
    "",
    `  检测结果: ${detected}`,
    `  最低要求: ${MINIMUM_CODEX_VERSION} (适配目标 ${TARGET_CODEX_VERSION_LINE})`,
    "  升级方法: npm install -g @openai/codex@latest  或  brew upgrade codex",
    "  指定其他可执行文件: codex-tui --codex-bin /path/to/codex",
    "",
    "（未进入全屏界面，终端保持原样）",
  ].join("\n");
}

function describeProbe(probe: CodexVersionProbe): string {
  switch (probe.status) {
    case "ok":
      return probe.version ?? "未知版本";
    case "missing":
      return `未找到 codex（${probe.detail ?? "ENOENT"}）`;
    case "unparseable":
      return `无法解析版本号：${truncate(probe.output ?? "(无输出)")}`;
    case "timeout":
      return `\`codex --version\` 在 ${formatDeadline(probe.timeoutMs ?? VERSION_PROBE_TIMEOUT_MS)}内无响应`;
    case "failed":
      return `\`codex --version\` 执行失败（${probe.detail ?? "未知错误"}）${probe.output ? `：${truncate(probe.output)}` : ""}`;
  }
}

function truncate(text: string, max = 160): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length > max ? `${single.slice(0, max - 1)}…` : single;
}
function formatDeadline(ms: number): string {
  return ms >= 1000 ? `${ms / 1000} 秒` : `${ms} 毫秒`;
}
