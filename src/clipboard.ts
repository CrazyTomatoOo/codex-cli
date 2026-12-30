import { spawn } from "node:child_process";

import { getNativeClipboard } from "@earendil-works/pi-tui";

/**
 * One clipboard path for every caller (`/export-clipboard`, card `[复制]`, the full-view `c`).
 *
 * `search-and-export.md` §3.5: a bare OSC 52 write silently truncates long payloads in many
 * terminals, so text **over 32 KB** prefers a real system clipboard tool reading from stdin
 * (`pbcopy` on macOS; `wl-copy` → `xclip` → `xsel` on Linux). Only when no tool exists does it
 * fall back to OSC 52, and the caller is told to warn the user. Smaller text uses the existing
 * pi-tui clipboard (native `setText`, else OSC 52) because it is cheap and already proven.
 */

export const LARGE_CLIPBOARD_THRESHOLD_BYTES = 32 * 1024;

export type NativeClipboardRunner = (
  command: string,
  args: readonly string[],
  text: string,
) => Promise<boolean>;

export interface ClipboardDeps {
  readonly platform?: NodeJS.Platform;
  /** Runs one native clipboard tool with the text on stdin; resolves `true` on success. */
  readonly runNative?: NativeClipboardRunner;
  /** Writes an OSC 52 sequence to the terminal. */
  readonly osc52?: (text: string) => void;
  /** pi-tui's native clipboard (injectable for tests); `undefined` means unavailable. */
  readonly nativeClipboard?: { setText?(text: string): Promise<void> } | undefined;
}

export type ClipboardResult = { readonly bytes: number; readonly note?: string } & (
  | { readonly kind: "native"; readonly command: string }
  | { readonly kind: "pi-tui" }
  | { readonly kind: "osc52" }
);

interface NativeCandidate {
  readonly command: string;
  readonly args: readonly string[];
}

const MACOS_CANDIDATES: readonly NativeCandidate[] = [{ command: "/usr/bin/pbcopy", args: [] }];

const LINUX_CANDIDATES: readonly NativeCandidate[] = [
  { command: "wl-copy", args: [] },
  { command: "xclip", args: ["-selection", "clipboard"] },
  { command: "xsel", args: ["--clipboard", "--input"] },
];

export async function writeClipboardText(text: string, deps: ClipboardDeps = {}): Promise<ClipboardResult> {
  const bytes = Buffer.byteLength(text, "utf8");
  const osc52 = deps.osc52 ?? writeOsc52ToStdout;

  if (bytes > LARGE_CLIPBOARD_THRESHOLD_BYTES) {
    const runNative = deps.runNative ?? runNativeCommand;
    for (const candidate of candidatesFor(deps.platform ?? process.platform)) {
      if (await runNative(candidate.command, candidate.args, text)) {
        return { kind: "native", bytes, command: candidate.command };
      }
    }
    osc52(osc52Sequence(text));
    return { kind: "osc52", bytes, note: largeClipboardNote(bytes) };
  }

  const native = "nativeClipboard" in deps ? deps.nativeClipboard : getNativeClipboard();
  if (native?.setText !== undefined) {
    await native.setText(text);
    return { kind: "pi-tui", bytes };
  }
  osc52(osc52Sequence(text));
  return { kind: "osc52", bytes };
}

function candidatesFor(platform: NodeJS.Platform): readonly NativeCandidate[] {
  return platform === "darwin" ? MACOS_CANDIDATES : LINUX_CANDIDATES;
}

/** `已复制<label> 到剪贴板（X.X KB）`; an empty label yields the shorter form. */
export function clipboardSuccessMessage(label: string, bytes: number): string {
  const prefix = label === "" ? "已复制到剪贴板" : `已复制${label} 到剪贴板`;
  return `${prefix}（${formatKb(bytes)}）`;
}

export function largeClipboardNote(bytes: number): string {
  return `内容较大（${formatKb(bytes)}），如粘贴不全建议用 /export 写文件`;
}

export function formatKb(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

/** `\x1b]52;c;<base64>\x07` — the OSC 52 clipboard write. */
export function osc52Sequence(text: string): string {
  return `\x1b]52;c;${Buffer.from(text, "utf8").toString("base64")}\x07`;
}

/** Inverse of `osc52Sequence`, for tests and diagnostics. */
export function decodeOsc52(sequence: string): string {
  const payload = sequence.replace(/^\x1b\]52;c;/, "").replace(/\x07$/, "");
  return Buffer.from(payload, "base64").toString("utf8");
}

function writeOsc52ToStdout(sequence: string): void {
  process.stdout.write(sequence);
}

/** Default runner: the tool's exit status decides success; a missing binary is a failure. */
function runNativeCommand(command: string, args: readonly string[], text: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const settle = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    try {
      const child = spawn(command, [...args], { stdio: ["pipe", "ignore", "ignore"] });
      child.on("error", () => settle(false));
      child.on("close", (code) => settle(code === 0));
      // A tool that exits early produces EPIPE; that is already handled by `close`/`error`.
      child.stdin.on("error", () => {});
      child.stdin.end(text, "utf8");
    } catch {
      settle(false);
    }
  });
}