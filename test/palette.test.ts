import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  BUILTIN_PALETTES,
  USER_OVERRIDABLE_TOKENS,
  createTheme,
  isHexColor,
  resolveTheme,
} from "../src/render/palette.js";
import { ThemeManager } from "../src/render/theme-manager.js";

describe("built-in palettes", () => {
  it("ships the three spec palettes with the prototype's semantic tokens", () => {
    assert.deepEqual(Object.keys(BUILTIN_PALETTES).sort(), ["graphite", "ocean", "tokyo"]);

    assert.equal(BUILTIN_PALETTES.tokyo.text, "#d5d9eb");
    assert.equal(BUILTIN_PALETTES.tokyo.accent, "#7aa2f7");
    assert.equal(BUILTIN_PALETTES.tokyo.border, "#2f354a");
    assert.equal(BUILTIN_PALETTES.graphite.accent, "#d97757");
    assert.equal(BUILTIN_PALETTES.ocean.accent, "#38bdf8");
    assert.equal(BUILTIN_PALETTES.ocean.border, "#1e3a4f");
  });

  it("exposes exactly the spec's user-overridable token set", () => {
    assert.deepEqual(
      [...USER_OVERRIDABLE_TOKENS].sort(),
      [
        "accent",
        "accentSoft",
        "amber",
        "border",
        "codeBg",
        "cyan",
        "diffAddBg",
        "diffDelBg",
        "dimText",
        "green",
        "muted",
        "purple",
        "red",
        "text",
      ].sort(),
    );
  });

  it("turns a palette into styling functions that emit truecolor foreground codes", () => {
    const theme = createTheme(BUILTIN_PALETTES.tokyo, "tokyo");

    assert.match(theme.accent("x"), /^\x1b\[38;2;122;162;247mx\x1b\[39m$/);
    assert.match(theme.red("x"), /38;2;247;118;142/);
    // The existing card `Palette` aliases stay available.
    assert.equal(theme.ok, theme.green);
    assert.equal(theme.warn, theme.amber);
    assert.equal(theme.error, theme.red);
    assert.match(theme.heading("标题"), /\x1b\[1m/);
  });

  it("treats a palette token as a background where the design needs one", () => {
    const theme = createTheme(BUILTIN_PALETTES.tokyo, "tokyo");
    assert.match(theme.codeBg("code"), /^\x1b\[48;2;28;34;48mcode\x1b\[49m$/);
  });
});

describe("theme resolution", () => {
  it("accepts a built-in name with no overrides", () => {
    const resolved = resolveTheme("graphite", {});
    assert.equal(resolved.name, "graphite");
    assert.equal(resolved.hex.accent, "#d97757");
    assert.equal(resolved.warning, undefined);
  });

  it("inherits unset keys from the base dark palette for a custom theme", () => {
    const resolved = resolveTheme("custom", { custom: { accent: "#112233", border: "#445566" } });

    assert.equal(resolved.name, "custom");
    assert.equal(resolved.hex.accent, "#112233");
    assert.equal(resolved.hex.border, "#445566");
    assert.equal(resolved.hex.text, BUILTIN_PALETTES.tokyo.text, "unset keys inherit the base");
    assert.equal(resolved.warning, undefined);
  });

  it("falls back to tokyo with a warning for an unknown theme name", () => {
    const resolved = resolveTheme("nope", {});

    assert.equal(resolved.name, "tokyo");
    assert.equal(resolved.hex, BUILTIN_PALETTES.tokyo);
    assert.match(resolved.warning ?? "", /nope/);
  });

  it("falls back to tokyo with a warning when an override is not a hex color", () => {
    const resolved = resolveTheme("custom", { custom: { accent: "#zzzzzz" } });

    assert.equal(resolved.name, "tokyo");
    assert.match(resolved.warning ?? "", /#zzzzzz/);
  });

  it("validates only the active theme's overrides", () => {
    const resolved = resolveTheme("ocean", { broken: { accent: "not-a-color" } });
    assert.equal(resolved.name, "ocean");
    assert.equal(resolved.warning, undefined);
  });

  it("recognises three- and six-digit hex colors", () => {
    assert.equal(isHexColor("#abc"), true);
    assert.equal(isHexColor("#aabbcc"), true);
    assert.equal(isHexColor("#AABBCC"), true);
    assert.equal(isHexColor("aabbcc"), false);
    assert.equal(isHexColor("#abcd"), false);
    assert.equal(isHexColor("red"), false);
  });
});

describe("ThemeManager", () => {
  it("starts on the configured theme and reports resolution warnings", () => {
    const manager = new ThemeManager({ theme: "missing", themes: {} });

    assert.equal(manager.name, "tokyo");
    assert.equal(manager.warnings.length, 1);
    assert.match(manager.warnings[0] ?? "", /missing/);
  });

  it("swaps the whole palette at once, including Markdown callbacks", () => {
    const manager = new ThemeManager({ theme: "tokyo", themes: {} });
    const markdown = manager.markdownTheme();
    const before = markdown.code("x");

    const result = manager.setTheme("graphite");

    assert.equal(result.fallback, false);
    assert.equal(manager.name, "graphite");
    assert.notEqual(markdown.code("x"), before, "existing Markdown themes read the live palette");
    assert.match(markdown.code("x"), /138;77;54|217;119;87/);
    assert.ok(manager.version > 0);
  });

  it("falls back to tokyo when switching to an invalid theme", () => {
    const manager = new ThemeManager({ theme: "ocean", themes: {} });
    const result = manager.setTheme("sparkly");

    assert.equal(result.fallback, true);
    assert.match(result.warning ?? "", /sparkly/);
    assert.equal(manager.name, "tokyo");
  });

  it("previews on cursor move and restores the original theme on cancel", () => {
    const manager = new ThemeManager({ theme: "tokyo", themes: {} });

    manager.previewTheme("ocean");
    assert.equal(manager.name, "ocean");
    assert.equal(manager.isPreviewing, true);

    manager.previewTheme("graphite");
    assert.equal(manager.name, "graphite");

    manager.cancelPreview();
    assert.equal(manager.name, "tokyo", "Esc restores the theme that was active before the picker");
    assert.equal(manager.isPreviewing, false);

    manager.previewTheme("ocean");
    assert.equal(manager.commitPreview(), "ocean");
    assert.equal(manager.isPreviewing, false);
    assert.equal(manager.name, "ocean");
  });

  it("keeps custom themes available for later switches", () => {
    const manager = new ThemeManager({ theme: "mine", themes: { mine: { accent: "#123456" } } });

    assert.equal(manager.name, "mine");
    assert.match(manager.theme.accent("x"), /18;52;86/);

    manager.setTheme("tokyo");
    manager.setTheme("mine");
    assert.match(manager.theme.accent("x"), /18;52;86/);
  });
});