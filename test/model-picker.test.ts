import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripTerminalSequences } from "@earendil-works/pi-tui";

import { BUILTIN_PALETTES, createTheme } from "../src/render/palette.js";
import { ModelPickerOverlay } from "../src/ui/overlays/model-picker.js";

const theme = createTheme(BUILTIN_PALETTES.tokyo, "tokyo");

function makePicker(): { overlay: ModelPickerOverlay; chosen: string[]; cancelled: { count: number } } {
  const chosen: string[] = [];
  const cancelled = { count: 0 };
  const overlay = new ModelPickerOverlay({
    items: [
      { value: "gpt-6.3-astra", label: "gpt-6.3-astra", description: "默认" },
      { value: "gpt-6.3-mini", label: "gpt-6.3-mini" },
    ],
    theme,
    onSelect: (model) => chosen.push(model),
    onCancel: () => {
      cancelled.count += 1;
    },
  });
  return { overlay, chosen, cancelled };
}

const text = (overlay: ModelPickerOverlay): string =>
  overlay.render(60).map((line) => stripTerminalSequences(line)).join("\n");

describe("ModelPickerOverlay", () => {
  it("renders the model list", () => {
    const { overlay } = makePicker();
    const shown = text(overlay);
    assert.match(shown, /^╭─ 选择模型/);
    assert.match(shown, /gpt-6\.3-astra/);
    assert.match(shown, /gpt-6\.3-mini/);
    assert.match(shown, /Enter 应用 · Esc 取消/);
  });

  it("confirms the highlighted model on Enter", () => {
    const harness = makePicker();
    harness.overlay.handleInput("\r");
    assert.deepEqual(harness.chosen, ["gpt-6.3-astra"]);
  });

  it("moves the selection and confirms the second model", () => {
    const harness = makePicker();
    harness.overlay.handleInput("\x1b[B");
    harness.overlay.handleInput("\r");
    assert.deepEqual(harness.chosen, ["gpt-6.3-mini"]);
  });

  it("cancels on Esc without choosing", () => {
    const harness = makePicker();
    harness.overlay.handleInput("\x1b");
    assert.equal(harness.cancelled.count, 1);
    assert.deepEqual(harness.chosen, []);
  });
});