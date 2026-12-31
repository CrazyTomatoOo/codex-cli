import { readFile } from "node:fs/promises";

/** Reads the package version at runtime; works from both `src/` (tsx) and `dist/`. */
export async function readPackageVersion(): Promise<string> {
  try {
    const raw = await readFile(new URL("../package.json", import.meta.url), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && typeof (parsed as { version?: unknown }).version === "string") {
      return (parsed as { version: string }).version;
    }
  } catch {
    // Falling through to a placeholder keeps a version read from blocking startup.
  }
  return "0.0.0";
}