import {
  matchesKey,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";

import type { Theme } from "../../render/palette.js";
import { bold, dim } from "../../render/styles.js";
import {
  elicitationAcceptResult,
  elicitationCancelResult,
  elicitationDeclineResult,
  type ElicitationAcceptResult,
  type ElicitationCancelResult,
  type ElicitationDeclineResult,
  type ElicitationField,
  type ElicitationFormRequest,
  type ElicitationNumberField,
} from "../../backend/user-questions.js";
import { bottomBorder, contentRow, topBorder } from "./modal-chrome.js";

/**
 * MCP `mode: "form"` elicitation (`interaction-approvals-steer.md` §2.2).
 *
 * Fields render in `requestedSchema.properties` order: string + `enum` as an option list,
 * plain string as an input, number/integer as a validated numeric input, boolean as a
 * two-value choice, with `*` on required fields. `Tab` (and `↑↓` from text fields) navigates
 * and letters type normally while a text field is focused. Submission is blocked until the
 * local schema check passes; decline is `n`/`Esc`, cancel is explicit only.
 */

export type ElicitationFormReply =
  | ElicitationAcceptResult
  | ElicitationDeclineResult
  | ElicitationCancelResult;

export interface ElicitationFormOptions {
  readonly theme: Theme;
  readonly maxHeight: number;
  readonly pendingCount: () => number;
  readonly requestRender: () => void;
  readonly request: ElicitationFormRequest;
  readonly onResult: (result: ElicitationFormReply) => void;
}

type FormFocus = { readonly kind: "field"; readonly index: number } | { readonly kind: "button"; readonly id: ButtonId };
type ButtonId = "submit" | "decline" | "cancel";

const BUTTONS: readonly { readonly id: ButtonId; readonly label: string }[] = [
  { id: "submit", label: "[提交]" },
  { id: "decline", label: "[拒绝]" },
  { id: "cancel", label: "[中止当前操作 (cancel)]" },
];

export class ElicitationFormDialog implements Component {
  readonly capturesViewportInput = true;

  private readonly options: ElicitationFormOptions;
  private readonly request: ElicitationFormRequest;
  private readonly enumIndexes: number[];
  private readonly booleanValues: boolean[];
  private readonly texts: string[];
  private readonly errors = new Map<string, string>();
  private focus: FormFocus = { kind: "field", index: 0 };
  private cursor = 0;
  private scrollStart = 0;
  private fieldStarts: number[] = [];
  private buttonRow = -1;
  private buttonRanges: { start: number; end: number; id: ButtonId }[] = [];
  private decided = false;

  constructor(options: ElicitationFormOptions) {
    this.options = options;
    this.request = options.request;
    this.enumIndexes = this.request.fields.map((field) => {
      if (field.kind !== "enum") return 0;
      const fallback = field.defaultValue;
      const index = fallback === undefined ? 0 : field.options.indexOf(fallback);
      return Math.max(0, index);
    });
    this.booleanValues = this.request.fields.map((field) => {
      if (field.kind !== "boolean") return false;
      return field.defaultValue ?? true;
    });
    this.texts = this.request.fields.map((field) => {
      if (field.kind === "text" || field.kind === "number") return "";
      return "";
    });
    const firstText = this.request.fields.findIndex((field) => field.kind === "text" || field.kind === "number");
    const firstField = firstText === -1 ? 0 : firstText;
    this.focus = { kind: "field", index: firstField };
  }

  invalidate(): void {
    // Rendered from dialog state each frame.
  }

  handleInput(data: string): void {
    if (this.decided) return;

    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
      this.emit(elicitationDeclineResult());
      return;
    }

    if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
      this.moveFocus(matchesKey(data, "shift+tab") ? -1 : 1);
      return;
    }

    if (matchesKey(data, "up")) {
      this.vertical(-1);
      return;
    }
    if (matchesKey(data, "down")) {
      this.vertical(1);
      return;
    }

    if (matchesKey(data, "left")) {
      this.horizontal(-1);
      return;
    }
    if (matchesKey(data, "right")) {
      this.horizontal(1);
      return;
    }
    if (matchesKey(data, "home")) {
      if (this.activeTextField() !== undefined) {
        this.cursor = 0;
        this.options.requestRender();
      }
      return;
    }
    if (matchesKey(data, "end")) {
      const field = this.activeTextField();
      if (field !== undefined) {
        this.cursor = this.texts[field.index]?.length ?? 0;
        this.options.requestRender();
      }
      return;
    }
    if (matchesKey(data, "backspace")) {
      this.deleteBefore();
      return;
    }
    if (matchesKey(data, "delete")) {
      this.deleteAfter();
      return;
    }

    if (matchesKey(data, "enter")) {
      this.confirm();
      return;
    }

    const field = this.activeTextField();
    if (field !== undefined) {
      this.insert(data, field);
      return;
    }
    // Outside a text field `n` is the explicit decline shortcut; every other letter is
    // swallowed so a form never leaks keystrokes to the Editor.
    if (data === "n" || data === "N") this.emit(elicitationDeclineResult());
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.decided) return undefined;
    if (event.button !== "left") return undefined;
    if (event.type === "press") {
      return event.y === this.buttonRow ? { handled: true } : undefined;
    }
    if (event.type !== "click") return undefined;
    if (event.y !== this.buttonRow) return undefined;
    const hit = this.buttonRanges.find((range) => event.x >= range.start && event.x <= range.end);
    if (hit === undefined) return undefined;
    this.focus = { kind: "button", id: hit.id };
    this.activateButton(hit.id);
    return { handled: true };
  }

  render(width: number): readonly string[] {
    const effectiveWidth = Math.max(20, Math.floor(width));
    const inner = Math.max(1, effectiveWidth - 4);

    const messageLines = wrapTextWithAnsi(this.request.message, inner).map((line) =>
      contentRow(this.options.theme, line, inner),
    );
    const body: string[] = [...messageLines];
    this.fieldStarts = [];

    this.request.fields.forEach((field, index) => {
      this.fieldStarts.push(body.length);
      for (const line of this.fieldLines(field, index, inner)) {
        body.push(contentRow(this.options.theme, line, inner));
      }
    });

    const reserved = 2 + (this.options.maxHeight >= 4 ? 1 : 0); // buttons + border + hint
    const budget = Math.max(1, this.options.maxHeight - reserved);
    const focusedRow = this.focusedBodyRow();
    if (body.length > budget) {
      this.scrollStart = Math.max(0, Math.min(focusedRow, body.length - budget));
      if (focusedRow < this.scrollStart) this.scrollStart = focusedRow;
    } else {
      this.scrollStart = 0;
    }
    const visible = body.slice(this.scrollStart, this.scrollStart + budget);

    const lines: string[] = [topBorder(this.options.theme, effectiveWidth, this.title())];
    for (const line of visible) lines.push(line);

    this.buttonRow = lines.length;
    lines.push(contentRow(this.options.theme, this.buttonsLine(), inner));
    if (this.options.maxHeight >= 4) {
      lines.push(contentRow(this.options.theme, dim("Tab 切换 · Enter 确认 · Esc 拒绝"), inner));
    }
    lines.push(bottomBorder(this.options.theme, effectiveWidth));
    return lines;
  }

  // ── rendering pieces ───────────────────────────────────────────────────────

  private title(): string {
    const pending = this.options.pendingCount() > 1 ? ` · 待处理 ${String(this.options.pendingCount())}` : "";
    return `MCP 授权请求 · ${this.request.serverName}${pending}`;
  }

  private fieldLines(field: ElicitationField, index: number, inner: number): readonly string[] {
    void inner;
    const focused = this.focus.kind === "field" && this.focus.index === index;
    const required = field.required ? this.options.theme.error(" *") : "";
    const description = field.description === undefined ? "" : ` ${dim(field.description)}`;
    const lines: string[] = [`${bold(this.options.theme.text(field.title))}${required}${description}`];

    if (field.kind === "enum") {
      field.options.forEach((option, optionIndex) => {
        const selected = this.enumIndexes[index] === optionIndex;
        lines.push(this.choiceRow(option, selected, focused && selected));
      });
    } else if (field.kind === "boolean") {
      const value = this.booleanValues[index] === true;
      lines.push(this.choiceRow("true", value, focused && value));
      lines.push(this.choiceRow("false", !value, focused && !value));
    } else {
      lines.push(this.textRow(field, index, focused));
    }

    const error = this.errors.get(field.key);
    if (error !== undefined) lines.push(this.options.theme.error(`  ${error}`));
    return lines;
  }

  private choiceRow(label: string, selected: boolean, cursor: boolean): string {
    const marker = cursor ? this.options.theme.accent("▸ ") : "  ";
    const text = cursor ? bold(this.options.theme.text(label)) : label;
    void selected;
    return `${marker}${text}`;
  }

  private textRow(field: ElicitationField, index: number, focused: boolean): string {
    const marker = focused ? this.options.theme.accent("▸ ") : "  ";
    const value = this.texts[index] ?? "";
    if (focused) {
      const rendered = `${value.slice(0, this.cursor)}${this.options.theme.accent("▏")}${value.slice(this.cursor)}`;
      return `${marker}${rendered}`;
    }
    return `${marker}${value === "" ? dim("（空）") : value}`;
  }

  private buttonsLine(): string {
    const segments: { text: string; styled: string }[] = [];
    let column = 2;
    this.buttonRanges = [];
    BUTTONS.forEach((button, index) => {
      const focused = this.focus.kind === "button" && this.focus.id === button.id;
      const styled = focused ? bold(this.options.theme.accent(button.label)) : button.label;
      if (index > 0) {
        segments.push({ text: "  ", styled: "  " });
        column += 2;
      }
      const cells = visibleWidth(button.label);
      this.buttonRanges.push({ start: column, end: column + cells - 1, id: button.id });
      segments.push({ text: button.label, styled });
      column += cells;
    });
    return segments.map((segment) => segment.styled).join("");
  }

  // ── navigation and editing ─────────────────────────────────────────────────

  private activeTextField(): { readonly field: ElicitationField; readonly index: number } | undefined {
    if (this.focus.kind !== "field") return undefined;
    const field = this.request.fields[this.focus.index];
    if (field === undefined || (field.kind !== "text" && field.kind !== "number")) return undefined;
    return { field, index: this.focus.index };
  }

  private focusedBodyRow(): number {
    if (this.focus.kind !== "field") return 0;
    return this.fieldStarts[this.focus.index] ?? 0;
  }

  private totalFocusCount(): number {
    return this.request.fields.length + BUTTONS.length;
  }

  private focusPosition(): number {
    const focus = this.focus;
    if (focus.kind === "field") return focus.index;
    return this.request.fields.length + BUTTONS.findIndex((button) => button.id === focus.id);
  }

  private setFocusPosition(position: number): void {
    const total = this.totalFocusCount();
    const normalized = ((position % total) + total) % total;
    if (normalized < this.request.fields.length) {
      this.focus = { kind: "field", index: normalized };
      const field = this.request.fields[normalized] as ElicitationField;
      this.cursor = field.kind === "text" || field.kind === "number" ? (this.texts[normalized]?.length ?? 0) : 0;
    } else {
      this.focus = { kind: "button", id: BUTTONS[normalized - this.request.fields.length]?.id ?? "submit" };
    }
  }

  private moveFocus(delta: number): void {
    this.setFocusPosition(this.focusPosition() + delta);
    this.options.requestRender();
  }

  private vertical(delta: number): void {
    if (this.focus.kind === "field") {
      const field = this.request.fields[this.focus.index] as ElicitationField;
      if (field.kind === "enum") {
        this.enumIndexes[this.focus.index] = clamp(
          (this.enumIndexes[this.focus.index] ?? 0) + delta,
          0,
          field.options.length - 1,
        );
      } else if (field.kind === "boolean") {
        this.booleanValues[this.focus.index] = delta < 0;
      } else {
        this.moveFocus(delta);
        return;
      }
      this.errors.clear();
      this.options.requestRender();
      return;
    }
    if (delta < 0) this.moveFocus(-1);
    else this.moveFocus(1);
  }

  private horizontal(delta: number): void {
    const field = this.activeTextField();
    if (field === undefined) return;
    this.cursor = clamp(this.cursor + delta, 0, this.texts[field.index]?.length ?? 0);
    this.options.requestRender();
  }

  private confirm(): void {
    if (this.focus.kind === "field") {
      this.moveFocus(1);
      return;
    }
    this.activateButton(this.focus.id);
  }

  private activateButton(id: ButtonId): void {
    if (id === "decline") {
      this.emit(elicitationDeclineResult());
      return;
    }
    if (id === "cancel") {
      this.emit(elicitationCancelResult());
      return;
    }
    this.submit();
  }

  // ── validation ─────────────────────────────────────────────────────────────

  private submit(): void {
    this.errors.clear();
    const content: Record<string, unknown> = {};
    let firstInvalid: number | undefined;

    this.request.fields.forEach((field, index) => {
      const validated = this.validateField(field, index);
      if (validated.error !== undefined) {
        this.errors.set(field.key, validated.error);
        if (firstInvalid === undefined) firstInvalid = index;
        return;
      }
      if (validated.include) content[field.key] = validated.value;
    });

    if (firstInvalid !== undefined) {
      // Refocus the offending field with the cursor at the end of its text so the user can
      // immediately repair it (Backspace works instead of silently appending).
      this.setFocusPosition(firstInvalid);
      this.options.requestRender();
      return;
    }
    this.emit(elicitationAcceptResult(content));
  }

  /** The content value, an omission for an empty optional field, or a blocking error. */
  private validateField(field: ElicitationField, index: number): FieldValidation {
    if (field.kind === "enum") {
      const value = field.options[this.enumIndexes[index] ?? 0] ?? field.options[0];
      return { include: true, value };
    }
    if (field.kind === "boolean") return { include: true, value: this.booleanValues[index] === true };

    const raw = (this.texts[index] ?? "").trim();
    if (raw === "") {
      return field.required ? { include: false, error: "必填" } : { include: false };
    }

    if (field.kind === "text") return { include: true, value: raw };

    const numeric = Number(raw);
    const error = numberError(field, numeric);
    return error === undefined ? { include: true, value: numeric } : { include: false, error };
  }

  // ── text editing ───────────────────────────────────────────────────────────

  private insert(data: string, field: { readonly index: number }): void {
    const printable = [...data].filter((char) => {
      const code = char.codePointAt(0) ?? 0;
      return code >= 0x20 && code !== 0x7f;
    });
    if (printable.length === 0) return;
    const inserted = printable.join("");
    const current = this.texts[field.index] ?? "";
    this.texts[field.index] = `${current.slice(0, this.cursor)}${inserted}${current.slice(this.cursor)}`;
    this.cursor += inserted.length;
    this.errors.delete((this.request.fields[field.index] as ElicitationField).key);
    this.options.requestRender();
  }

  private deleteBefore(): void {
    const field = this.activeTextField();
    if (field === undefined || this.cursor === 0) return;
    const current = this.texts[field.index] ?? "";
    this.texts[field.index] = `${current.slice(0, this.cursor - 1)}${current.slice(this.cursor)}`;
    this.cursor -= 1;
    this.errors.delete(field.field.key);
    this.options.requestRender();
  }

  private deleteAfter(): void {
    const field = this.activeTextField();
    if (field === undefined || this.cursor >= (this.texts[field.index]?.length ?? 0)) return;
    const current = this.texts[field.index] ?? "";
    this.texts[field.index] = `${current.slice(0, this.cursor)}${current.slice(this.cursor + 1)}`;
    this.errors.delete(field.field.key);
    this.options.requestRender();
  }

  private emit(result: ElicitationFormReply): void {
    if (this.decided) return;
    this.decided = true;
    this.options.onResult(result);
  }
}

interface FieldValidation {
  readonly include: boolean;
  readonly value?: unknown;
  readonly error?: string;
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.max(minimum, Math.min(maximum, value));
}

function numberError(field: ElicitationNumberField, value: number): string | undefined {
  if (!Number.isFinite(value)) return "请输入数字";
  if (field.integer && !Number.isInteger(value)) return "请输入整数";
  if (field.minimum !== undefined && value < field.minimum) return "超出范围";
  if (field.maximum !== undefined && value > field.maximum) return "超出范围";
  return undefined;
}
