import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

import { BUILTIN_PALETTES, createTheme } from "../src/render/palette.js";
import { ThemePickerOverlay, type ThemePickerItem } from "../src/ui/overlays/theme-picker.js";

const theme = createTheme(BUILTIN_PALETTES.tokyo, "tokyo");
const items: ThemePickerItem[] = [
  { name: "tokyo", label: "TokyoNight 蓝调", description: "默认暗色" },
  { name: "graphite", label: "Graphite 暖炭灰", description: "暖橙 accent" },
  { name: "ocean", label: "Ocean 高对比深海", description: "高对比青调" },
  { name: "mine", label: "我的主题", description: "自定义" },
];

function makePicker(): {
  picker: ThemePickerOverlay;
  previews: string[];
  confirms: string[];
  cancels: () => number;
} {
  const previews: string[] = [];
  const confirms: string[] = [];
  let cancels = 0;
  const picker = new ThemePickerOverlay({
    items,
    theme,
    onPreview: (name) => previews.push(name),
    onConfirm: (name) => confirms.push(name),
    onCancel: () => (cancels += 1),
  });
  return { picker, previews, confirms, cancels: () => cancels };
}

const plain = (lines: readonly string[]): string[] => lines.map((line) => stripTerminalSequences(line));

describe("ThemePickerOverlay", () => {
  it("captures viewport input and renders a bordered theme list", () => {
    const { picker } = makePicker();
    assert.equal(picker.capturesViewportInput, true);

    const lines = picker.render(50);
    const text = plain(lines).join("\n");
    assert.match(text, /选择主题/);
    for (const item of items) assert.match(text, new RegExp(item.label));
    assert.match(text, /Enter 应用 · Esc 取消/);
    for (const line of lines) assert.equal(visibleWidth(line), 50);
  });

  it("previews the theme as the cursor moves", () => {
    const { picker, previews } = makePicker();
    picker.render(50);

    picker.handleInput("\x1b[B");
    picker.handleInput("\x1b[B");
    assert.deepEqual(previews, ["graphite", "ocean"], "cursor moves preview the highlighted theme");
  });

  it("confirms on Enter and cancels on Esc", () => {
    const { picker, confirms, cancels } = makePicker();
    picker.render(50);

    picker.handleInput("\r");
    assert.deepEqual(confirms, ["tokyo"], "Enter applies the cursor theme");

    picker.handleInput("\x1b");
    assert.equal(cancels(), 1, "Esc restores the previous theme");
  });

  it("keeps the cursor inside the list at the ends", () => {
    const { picker, previews } = makePicker();
    picker.render(50);

    picker.handleInput("\x1b[A");
    assert.deepEqual(previews, ["mine"], "SelectList wraps up to the last entry");
    picker.handleInput("\x1b[B");
    picker.handleInput("\x1b[B");
    assert.deepEqual(previews, ["mine", "tokyo", "graphite"], "the cursor stays inside the list");
  });

  it("stays within narrow widths", () => {
    const { picker } = makePicker();
    for (const width of [5, 10, 20, 30, 50]) {
      for (const line of picker.render(width)) assert.ok(visibleWidth(line) <= width);
    }
  });
});