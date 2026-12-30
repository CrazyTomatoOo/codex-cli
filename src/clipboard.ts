import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { getNativeClipboard, type NativeClipboard } from "@earendil-works/pi-tui";

/**
 * Clipboard image/text reading for `Ctrl+V` (`keybindings-and-commands.md` §3.3).
 *
 * pi-tui's native clipboard is the first source. The OS fallbacks keep Linux and older macOS
 * setups working: macOS parses the clipboard's `PNGf` flavor through AppleScript into a temp
 * file (osascript cannot emit raw binary on stdout), Linux uses `wl-paste` then `xclip`.
 *
 * Everything external is injectable (`runner`, `native`, `platform`) so tests never touch the
 * real clipboard or spawn processes.
 */

export interface CommandResult {
  readonly code: number;
  readonly stdout: Uint8Array;
}

/** Runs one external command; resolves (never rejects) with the exit code and raw stdout. */
export type ClipboardRunner = (command: string, args: readonly string[]) => Promise<CommandResult>;

export interface ClipboardImage {
  readonly bytes: Uint8Array;
  readonly mimeType: string;
}

/** The app-facing seam; a fake implements this in tests. */
export interface ClipboardSource {
  getImage(): Promise<ClipboardImage | null>;
  getText(): Promise<string | null>;
}

export interface ClipboardReaderOptions {
  readonly platform?: NodeJS.Platform;
  /** `null` disables the native clipboard (tests); omitted means `getNativeClipboard()`. */
  readonly native?: NativeClipboard | null;
  readonly runner?: ClipboardRunner;
  readonly tmpDir?: string;
}

const EMPTY: CommandResult = { code: 1, stdout: new Uint8Array() };

const defaultRunner: ClipboardRunner = (command, args) =>
  new Promise((resolve) => {
    execFile(
      command,
      [...args],
      { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 },
      (error, stdout) => {
        if (error !== null) {
          resolve({ code: typeof error.code === "number" ? error.code : 1, stdout: stdout ?? Buffer.alloc(0) });
          return;
        }
        resolve({ code: 0, stdout: stdout ?? Buffer.alloc(0) });
      },
    );
  });

/** Magic-byte detection for the image types a clipboard realistically yields. */
export function sniffImageMime(bytes: Uint8Array): string | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return "image/gif";
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

const EXTENSIONS: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

/** Writes pasted bytes to a temp file the backend can read as a `localImage` path. */
export async function writeClipboardImage(
  bytes: Uint8Array,
  mimeType: string,
  dir = join(tmpdir(), "codex-tui-images"),
): Promise<string> {
  await mkdir(dir, { recursive: true });
  const extension = EXTENSIONS[mimeType] ?? "png";
  const path = join(dir, `clipboard-${randomUUID().slice(0, 8)}-${Date.now().toString(36)}.${extension}`);
  await writeFile(path, bytes);
  return path;
}

export class ClipboardReader implements ClipboardSource {
  private readonly platform: NodeJS.Platform;
  private readonly native: NativeClipboard | null;
  private readonly runner: ClipboardRunner;
  private readonly tmpDir: string;

  constructor(options: ClipboardReaderOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.native = options.native === null ? null : (options.native ?? safeNativeClipboard());
    this.runner = options.runner ?? defaultRunner;
    this.tmpDir = options.tmpDir ?? join(tmpdir(), "codex-tui-images");
  }

  /** The clipboard's image, or `null` when it holds text/empty content instead. */
  async getImage(): Promise<ClipboardImage | null> {
    const native = await this.readNativeImage();
    if (native !== null) return native;

    if (this.platform === "darwin") return this.readMacImage();
    if (this.platform === "linux") return this.readLinuxImage();
    return null;
  }

  /** The clipboard's text, or `null` when it is empty/unavailable. */
  async getText(): Promise<string | null> {
    if (this.native !== null) {
      try {
        const text = await this.native.getText();
        if (typeof text === "string" && text !== "") return text;
      } catch {
        // Fall through to the OS helpers.
      }
    }

    if (this.platform === "darwin") {
      return this.textFrom("pbpaste", []);
    }
    if (this.platform === "linux") {
      return this.textFrom("wl-paste", ["--no-newline"]) ?? this.textFrom("xclip", ["-selection", "clipboard", "-o"]);
    }
    return null;
  }

  // ── sources ───────────────────────────────────────────────────────────────

  /** Every shell-out goes through here: a missing binary is an empty result, never a crash. */
  private async run(command: string, args: readonly string[]): Promise<CommandResult> {
    try {
      return await this.runner(command, args);
    } catch {
      return EMPTY;
    }
  }

  private async readNativeImage(): Promise<ClipboardImage | null> {
    if (this.native === null) return null;
    try {
      const bytes = await this.native.getImage();
      if (bytes instanceof Uint8Array && bytes.length > 0) {
        const mimeType = sniffImageMime(bytes);
        if (mimeType !== null) return { bytes, mimeType };
      }
    } catch {
      // A missing platform helper is not an error: try the shell fallbacks.
    }
    return null;
  }

  private async readMacImage(): Promise<ClipboardImage | null> {
    await mkdir(this.tmpDir, { recursive: true });
    const path = join(this.tmpDir, `osascript-${randomUUID()}.png`);
    const quoted = path.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
    const script = [
      `set theFile to (open for access POSIX file "${quoted}" with write permission)`,
      "try",
      "  set theData to (the clipboard as «class PNGf»)",
      "  write theData to theFile",
      "finally",
      "  close access theFile",
      "end try",
    ].join("\n");

    try {
      const result = await this.run("osascript", ["-e", script]);
      if (result.code !== 0) return null;
      const bytes = await readFile(path);
      if (bytes.length === 0) return null;
      return { bytes, mimeType: sniffImageMime(bytes) ?? "image/png" };
    } catch {
      return null;
    } finally {
      await unlink(path).catch(() => {});
    }
  }

  private async readLinuxImage(): Promise<ClipboardImage | null> {
    const listed = await this.run("wl-paste", ["--list-types"]);
    const types = Buffer.from(listed.stdout).toString("utf8").split(/\r?\n/);
    const imageTypes = types.map((type) => type.trim()).filter((type) => type.startsWith("image/"));
    const mimeType = imageTypes.find((type) => type === "image/png") ?? imageTypes[0];

    if (listed.code === 0 && mimeType !== undefined) {
      const result = await this.run("wl-paste", ["--type", mimeType]);
      if (result.code === 0 && result.stdout.length > 0) {
        return { bytes: result.stdout, mimeType: sniffImageMime(result.stdout) ?? mimeType };
      }
    }

    // X11: xclip needs an explicit image target.
    for (const type of imageTypes.length > 0 ? imageTypes : ["image/png"]) {
      const result = await this.run("xclip", ["-selection", "clipboard", "-t", type, "-o"]);
      if (result.code === 0 && result.stdout.length > 0) {
        return { bytes: result.stdout, mimeType: sniffImageMime(result.stdout) ?? type };
      }
    }
    return null;
  }

  private async textFrom(command: string, args: readonly string[]): Promise<string | null> {
    try {
      const result = await this.run(command, args);
      if (result.code !== 0) return null;
      const text = Buffer.from(result.stdout).toString("utf8").replace(/\r?\n$/, "");
      return text === "" ? null : text;
    } catch {
      return null;
    }
  }
}

function safeNativeClipboard(): NativeClipboard | null {
  try {
    return getNativeClipboard() ?? null;
  } catch {
    return null;
  }
}

/** Convenience factory used by the app (keeps the composition root free of class noise). */
export function createClipboardReader(options?: ClipboardReaderOptions): ClipboardReader {
  return new ClipboardReader(options);
}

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
