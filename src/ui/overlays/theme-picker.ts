import { truncateToWidth, visibleWidth, SelectList, type Component, type SelectItem, type SelectListTheme, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";

import type { Theme } from "../../render/palette.js";

export interface ThemePickerItem {
  readonly name: string;
  readonly label: string;
  readonly description?: string;
}

export interface ThemePickerOverlayOptions {
  readonly items: readonly ThemePickerItem[];
  readonly theme: Theme;
  /** Cursor movement: apply the highlighted theme without persisting. */
  readonly onPreview: (name: string) => void;
  /** Enter: persist the chosen theme. */
  readonly onConfirm: (name: string) => void;
  /** Esc: restore the theme that was active before the picker opened. */
  readonly onCancel: () => void;
  readonly maxVisible?: number;
}

/**
 * `/theme` picker: a bordered `SelectList` whose cursor moves preview the palette live
 * (`timeline-layout.md` §8). Enter confirms/persists, Esc restores the previous theme.
 */
export class ThemePickerOverlay implements Component {
  readonly capturesViewportInput = true;

  private readonly list: SelectList;
  private readonly theme: Theme;

  constructor(options: ThemePickerOverlayOptions) {
    this.theme = options.theme;
    this.list = new SelectList(
      options.items.map<SelectItem>((item) => ({
        value: item.name,
        label: `${item.label}`,
        ...(item.description === undefined ? {} : { description: item.description }),
      })),
      options.maxVisible ?? 10,
      selectListTheme(options.theme),
    );
    this.list.onSelectionChange = (item) => options.onPreview(item.value);
    this.list.onSelect = (item) => options.onConfirm(item.value);
    this.list.onCancel = () => options.onCancel();
  }

  invalidate(): void {
    this.list.invalidate();
  }

  render(width: number): readonly string[] {
    const effectiveWidth = Math.max(1, Math.floor(width));
    if (effectiveWidth < 8) {
      return this.list.render(effectiveWidth).map((line) => truncateToWidth(line, effectiveWidth, "", true));
    }

    const inner = effectiveWidth - 4;
    const lines: string[] = [borderTop(effectiveWidth, "选择主题")];
    for (const row of this.list.render(inner)) {
      lines.push(`│ ${truncateToWidth(row, inner, "", true)} │`);
    }
    lines.push(`│ ${truncateToWidth(this.theme.muted("Enter 应用 · Esc 取消"), inner, "", true)} │`);
    lines.push(`╰${"─".repeat(Math.max(0, effectiveWidth - 2))}╯`);
    return lines.map((line) => truncateToWidth(line, effectiveWidth, "", true));
  }

  handleInput(data: string): void {
    this.list.handleInput(data);
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    return this.list.handleMouse({
      ...event,
      x: event.x - 2,
      y: event.y - 1,
    });
  }
}

/** SelectList theme derived from the active palette. */
export function selectListTheme(theme: Theme): SelectListTheme {
  return {
    selectedPrefix: theme.accent,
    selectedText: theme.accent,
    description: theme.muted,
    scrollInfo: theme.muted,
    noMatch: theme.muted,
  };
}

function borderTop(width: number, title: string): string {
  const prefix = "╭─ ";
  const suffix = "╮";
  const available = width - visibleWidth(prefix) - 1 - visibleWidth(suffix);
  if (available < 1) return truncateToWidth(`${prefix}${title}`, width, "", true);

  const titleCut = visibleWidth(title) > available ? truncateToWidth(title, available, "…") : title;
  const dashes = Math.max(1, width - visibleWidth(prefix) - visibleWidth(titleCut) - 1 - visibleWidth(suffix));
  return `${prefix}${titleCut} ${"─".repeat(dashes)}${suffix}`;
}