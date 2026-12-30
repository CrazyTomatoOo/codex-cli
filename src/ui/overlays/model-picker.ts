import {
  truncateToWidth,
  visibleWidth,
  SelectList,
  type Component,
  type SelectItem,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";

import type { Theme } from "../../render/palette.js";
import { selectListTheme } from "./theme-picker.js";

/**
 * `/model` without an argument — a `SelectList` over `model/list`
 * (`keybindings-and-commands.md` §5). The chosen model is a **session-level** override for
 * subsequent `turn/start` calls; nothing here writes `tui.toml`.
 */

export interface ModelPickerItem {
  readonly value: string;
  readonly label: string;
  readonly description?: string;
}

export interface ModelPickerOverlayOptions {
  readonly items: readonly ModelPickerItem[];
  readonly theme: Theme;
  readonly onSelect: (modelId: string) => void;
  readonly onCancel: () => void;
  readonly maxVisible?: number;
}

export class ModelPickerOverlay implements Component {
  readonly capturesViewportInput = true;

  private readonly list: SelectList;
  private readonly theme: Theme;

  constructor(options: ModelPickerOverlayOptions) {
    this.theme = options.theme;
    this.list = new SelectList(
      options.items.map<SelectItem>((item) => ({
        value: item.value,
        label: item.label,
        ...(item.description === undefined ? {} : { description: item.description }),
      })),
      options.maxVisible ?? 10,
      selectListTheme(options.theme),
    );
    this.list.onSelect = (item) => options.onSelect(item.value);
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
    const lines: string[] = [borderTop(effectiveWidth, "选择模型")];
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
    return this.list.handleMouse({ ...event, x: event.x - 2, y: event.y - 1 });
  }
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
