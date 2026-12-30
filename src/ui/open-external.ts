import { spawn as nodeSpawn } from "node:child_process";
import { isAbsolute } from "node:path";

/**
 * Opens an image in the system viewer (`open` on macOS, `xdg-open` on Linux).
 *
 * Only absolute local paths are handed to the launcher: a card must never be able to turn an
 * arbitrary protocol string or a relative path into a process argument. The executable is
 * always a fixed name and the path is a single argv entry, so there is no shell in the loop.
 */

export interface Launch {
  unref(): void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

export type SpawnLike = (command: string, args: readonly string[], options: { detached: boolean; stdio: "ignore" }) => Launch;

export interface OpenLocalOptions {
  readonly platform?: NodeJS.Platform;
  readonly spawn?: SpawnLike;
}

/** Absolute, no NUL/C0 controls, and not something a CLI would read as a flag. */
export function isSafeLocalPath(path: string): boolean {
  if (path === "" || !isAbsolute(path)) return false;
  if (path.startsWith("-")) return false;
  // eslint-disable-next-line no-control-regex
  return !/[\u0000-\u001f\u007f]/.test(path);
}

/** Returns false (and launches nothing) when the path is not safe or no launcher exists. */
export function openLocalFile(path: string, options: OpenLocalOptions = {}): boolean {
  if (!isSafeLocalPath(path)) return false;
  const platform = options.platform ?? process.platform;
  const spawn = options.spawn ?? (nodeSpawn as unknown as SpawnLike);

  const command = platform === "darwin" ? "open" : platform === "linux" ? "xdg-open" : null;
  if (command === null) return false;

  try {
    const child = spawn(command, [path], { detached: true, stdio: "ignore" });
    child.on("error", () => {
      // A missing launcher must not crash the TUI; the card already showed the path.
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}