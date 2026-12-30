import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { parse as parseToml } from "smol-toml";

import { readTuiConfig, tuiConfigPath, writeTuiConfig } from "../src/config/toml-config.js";

const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "codex-tui-appearance-"));
  tempDirs.push(dir);
  return dir;
}

after(async () => {
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true });
});

describe("tui.toml appearance", () => {
  it("resolves every appearance field to its documented default", async () => {
    const configHome = await tempDir();
    const loaded = await readTuiConfig({ configHome });

    assert.equal(loaded.config.appearance.theme, "tokyo");
    assert.equal(loaded.config.appearance.cardStyle, "framed");
    assert.equal(loaded.config.appearance.contextIndicator, "bar");
    assert.equal(loaded.config.appearance.defaultDensity, "standard");
    assert.deepEqual(loaded.config.themes, {});
    assert.deepEqual(loaded.warnings, []);
  });

  it("reads theme, card style, context indicator, density and custom theme overrides", async () => {
    const configHome = await tempDir();
    await writeFile(
      tuiConfigPath(configHome),
      [
        "[appearance]",
        'theme = "mine"',
        'card_style = "rail"',
        'context_indicator = "ring"',
        'default_density = "verbose"',
        "",
        "[themes.mine]",
        'accent = "#123456"',
        'border = "#654321"',
        "",
      ].join("\n"),
    );

    const loaded = await readTuiConfig({ configHome });

    assert.equal(loaded.config.appearance.theme, "mine");
    assert.equal(loaded.config.appearance.cardStyle, "rail");
    assert.equal(loaded.config.appearance.contextIndicator, "ring");
    assert.equal(loaded.config.appearance.defaultDensity, "verbose");
    assert.deepEqual(loaded.config.themes, { mine: { accent: "#123456", border: "#654321" } });
    assert.deepEqual(loaded.warnings, []);
  });

  it("falls back to tokyo with one warning when appearance.theme names an unknown theme", async () => {
    const configHome = await tempDir();
    await writeFile(tuiConfigPath(configHome), '[appearance]\ntheme = "sparkly"\n');

    const loaded = await readTuiConfig({ configHome });

    assert.equal(loaded.config.appearance.theme, "tokyo");
    assert.equal(loaded.warnings.length, 1);
    assert.match(loaded.warnings[0] ?? "", /sparkly/);
  });

  it("falls back to tokyo with one warning when the active custom theme has an invalid hex", async () => {
    const configHome = await tempDir();
    await writeFile(
      tuiConfigPath(configHome),
      '[appearance]\ntheme = "mine"\n[themes.mine]\naccent = "#zzzzzz"\n',
    );

    const loaded = await readTuiConfig({ configHome });

    assert.equal(loaded.config.appearance.theme, "tokyo");
    assert.equal(loaded.warnings.length, 1);
    assert.match(loaded.warnings[0] ?? "", /#zzzzzz/);
  });

  it("warns and falls back for invalid context_indicator / default_density values", async () => {
    const configHome = await tempDir();
    await writeFile(
      tuiConfigPath(configHome),
      '[appearance]\ncontext_indicator = "sparkles"\ndefault_density = "huge"\n',
    );

    const loaded = await readTuiConfig({ configHome });

    assert.equal(loaded.config.appearance.contextIndicator, "bar");
    assert.equal(loaded.config.appearance.defaultDensity, "standard");
    assert.equal(loaded.warnings.length, 2);
    assert.match(loaded.warnings.join("\n"), /sparkles/);
    assert.match(loaded.warnings.join("\n"), /huge/);
  });
});

describe("tui.toml persistence", () => {
  it("round-trips the full appearance section and custom themes", async () => {
    const configHome = join(await tempDir(), "codex-home");

    await writeTuiConfig(
      {
        appearance: {
          theme: "ocean",
          cardStyle: "rail",
          contextIndicator: "ring",
          defaultDensity: "verbose",
        },
        themes: { mine: { accent: "#123456" } },
      },
      { configHome },
    );

    const loaded = await readTuiConfig({ configHome });
    assert.equal(loaded.config.appearance.theme, "ocean");
    assert.equal(loaded.config.appearance.cardStyle, "rail");
    assert.equal(loaded.config.appearance.contextIndicator, "ring");
    assert.equal(loaded.config.appearance.defaultDensity, "verbose");
    assert.deepEqual(loaded.config.themes, { mine: { accent: "#123456" } });
    assert.deepEqual(await readdir(configHome), ["tui.toml"], "atomic write leaves no temp file");
  });

  it("merges into the existing file instead of dropping unrelated sections", async () => {
    const configHome = await tempDir();
    await writeFile(
      tuiConfigPath(configHome),
      [
        "[appearance]",
        'theme = "ocean"',
        'card_style = "rail"',
        "",
        "[themes.mine]",
        'accent = "#123456"',
        "",
        "[notifications]",
        "desktop = false",
        "",
        "[future]",
        "key = 1",
        "",
      ].join("\n"),
    );

    await writeTuiConfig({ appearance: { cardStyle: "framed", theme: "graphite" } }, { configHome });

    const table = parseToml(await readFile(tuiConfigPath(configHome), "utf8")) as Record<string, Record<string, unknown>>;
    assert.equal(table.appearance?.card_style, "framed");
    assert.equal(table.appearance?.theme, "graphite");
    assert.deepEqual(JSON.parse(JSON.stringify(table.themes)), { mine: { accent: "#123456" } });
    assert.deepEqual(JSON.parse(JSON.stringify(table.notifications)), { desktop: false });
    assert.deepEqual(JSON.parse(JSON.stringify(table.future)), { key: 1 });
  });
});