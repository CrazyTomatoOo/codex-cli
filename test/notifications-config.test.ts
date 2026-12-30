import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { readTuiConfig, tuiConfigPath, writeTuiConfig } from "../src/config/toml-config.js";

const dirs: string[] = [];

async function tempHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "codex-tui-notifications-"));
  dirs.push(dir);
  return dir;
}

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

describe("[notifications] desktop config", () => {
  it("defaults to desktop notifications on when tui.toml has no [notifications] table", async () => {
    const home = await tempHome();
    const loaded = await readTuiConfig({ configHome: home });
    assert.equal(loaded.config.notifications?.desktop, true);
  });

  it("honours [notifications] desktop = false", async () => {
    const home = await tempHome();
    await mkdir(home, { recursive: true });
    await writeFile(tuiConfigPath(home), "[notifications]\ndesktop = false\n", "utf8");

    const loaded = await readTuiConfig({ configHome: home });
    assert.equal(loaded.config.notifications?.desktop, false);
    assert.deepEqual(loaded.warnings, []);
  });

  it("keeps the notifications table when appearance settings are written back", async () => {
    const home = await tempHome();
    await mkdir(home, { recursive: true });
    await writeFile(
      tuiConfigPath(home),
      '[notifications]\ndesktop = false\n\n[appearance]\ntheme = "graphite"\n',
      "utf8",
    );

    await writeTuiConfig({ appearance: { cardStyle: "rail" } }, { configHome: home });
    const text = await readFile(tuiConfigPath(home), "utf8");
    assert.match(text, /\[notifications\]/);
    assert.match(text, /desktop = false/);

    const loaded = await readTuiConfig({ configHome: home });
    assert.equal(loaded.config.notifications?.desktop, false);
    assert.equal(loaded.config.appearance.cardStyle, "rail");
  });
});