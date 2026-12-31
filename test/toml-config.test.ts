import assert from "node:assert/strict";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { parse as parseToml } from "smol-toml";

import {
  DEFAULT_TUI_CONFIG,
  readTuiConfig,
  resolveConfigHome,
  tuiConfigPath,
  writeTuiConfig,
} from "../src/config/toml-config.js";

const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "codex-tui-config-"));
  tempDirs.push(dir);
  return dir;
}

after(async () => {
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true });
});

describe("resolveConfigHome", () => {
  it("honors CODEX_HOME", () => {
    assert.equal(resolveConfigHome({ CODEX_HOME: "/custom/codex-home" }, "/home/user"), "/custom/codex-home");
  });

  it("falls back to <home>/.codex when CODEX_HOME is unset or blank", () => {
    assert.equal(resolveConfigHome({}, "/home/user"), "/home/user/.codex");
    assert.equal(resolveConfigHome({ CODEX_HOME: "   " }, "/home/user"), "/home/user/.codex");
  });
});

describe("readTuiConfig", () => {
  it("returns the defaults when tui.toml does not exist", async () => {
    const configHome = await tempDir();
    const loaded = await readTuiConfig({ configHome });

    assert.deepEqual(loaded.config, DEFAULT_TUI_CONFIG);
    assert.deepEqual(loaded.warnings, []);
    assert.equal(loaded.path, tuiConfigPath(configHome));
  });

  it("reads appearance.card_style", async () => {
    const configHome = await tempDir();
    await writeFile(tuiConfigPath(configHome), '[appearance]\ncard_style = "rail"\n');

    const loaded = await readTuiConfig({ configHome });

    assert.equal(loaded.config.appearance.cardStyle, "rail");
    assert.deepEqual(loaded.warnings, []);
  });

  it("falls back to defaults with a warning on invalid TOML instead of failing startup", async () => {
    const configHome = await tempDir();
    await writeFile(tuiConfigPath(configHome), "[appearance\ncard_style = ???\n");

    const loaded = await readTuiConfig({ configHome });

    assert.deepEqual(loaded.config, DEFAULT_TUI_CONFIG);
    assert.equal(loaded.warnings.length, 1);
    assert.match(loaded.warnings[0] ?? "", /tui\.toml/);
  });

  it("warns and falls back on an unknown card_style value", async () => {
    const configHome = await tempDir();
    await writeFile(tuiConfigPath(configHome), '[appearance]\ncard_style = "sparkly"\n');

    const loaded = await readTuiConfig({ configHome });

    assert.equal(loaded.config.appearance.cardStyle, "framed");
    assert.equal(loaded.warnings.length, 1);
    assert.match(loaded.warnings[0] ?? "", /sparkly/);
  });

  it("ignores unrelated keys and sections", async () => {
    const configHome = await tempDir();
    await writeFile(tuiConfigPath(configHome), '[appearance]\ncard_style = "rail"\ntheme = "ocean"\n[future]\nkey = 1\n');

    const loaded = await readTuiConfig({ configHome });

    assert.equal(loaded.config.appearance.cardStyle, "rail");
    assert.deepEqual(loaded.warnings, []);
  });
});

describe("writeTuiConfig", () => {
  it("creates the directory, writes valid TOML and round-trips", async () => {
    const configHome = join(await tempDir(), "nested", "codex-home");

    await writeTuiConfig({ appearance: { cardStyle: "rail" } }, { configHome });
    const raw = await readFile(tuiConfigPath(configHome), "utf8");
    assert.equal((parseToml(raw) as { appearance?: { card_style?: string } }).appearance?.card_style, "rail");

    const loaded = await readTuiConfig({ configHome });
    assert.equal(loaded.config.appearance.cardStyle, "rail");
  });

  it("replaces an existing file atomically and leaves no temp files behind", async () => {
    const configHome = await tempDir();
    await writeFile(tuiConfigPath(configHome), '[appearance]\ncard_style = "framed"\n');

    await writeTuiConfig({ appearance: { cardStyle: "rail" } }, { configHome });

    const entries = await readdir(configHome);
    assert.deepEqual(entries.sort(), ["tui.toml"], "only the final file remains");
    const loaded = await readTuiConfig({ configHome });
    assert.equal(loaded.config.appearance.cardStyle, "rail");
  });
});