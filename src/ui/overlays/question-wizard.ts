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
  buildUserInputResult,
  emptyUserInputResult,
  type UserInputQuestion,
  type UserInputRequest,
  type UserInputResult,
} from "../../backend/user-questions.js";
import { bottomBorder, contentRow, topBorder } from "./modal-chrome.js";

/**
 * `item/tool/requestUserInput` wizard (`interaction-approvals-steer.md` §2.1).
 *
 * One question on screen at a time, strictly in array order. Option questions move with
 * `↑↓` and submit on `Enter`, which advances automatically; the last answer submits the whole
 * nested map at once. Free-text questions (or the appended Other entry) type into an inline
 * buffer where every printable key is text, never a shortcut. Secrets render as bullets and
 * are read only when assembling the reply. `Esc`, `跳过` and the client-side
 * `autoResolutionMs` deadline all reply with the empty map — never a fabricated option.
 */

export interface QuestionWizardOptions {
  readonly theme: Theme;
  readonly maxHeight: number;
  readonly pendingCount: () => number;
  readonly requestRender: () => void;
  readonly request: UserInputRequest;
  readonly onAnswer: (result: UserInputResult) => void;
}

interface OptionEntry {
  readonly label: string;
  readonly description: string;
  readonly isOther: boolean;
}

type InputFocus = "options" | "input";

interface HintAction {
  readonly start: number;
  readonly end: number;
  readonly action: "skip" | "back";
}

export class QuestionWizardDialog implements Component {
  readonly capturesViewportInput = true;

  private readonly options: QuestionWizardOptions;
  private readonly request: UserInputRequest;
  private current = 0;
  private selected = 0;
  private focus: InputFocus = "options";
  private readonly answers = new Map<string, string>();
  private readonly drafts = new Map<string, string>();
  private readonly selections = new Map<string, number>();
  private text = "";
  private cursor = 0;
  private remainingSeconds: number | null;
  private decided = false;
  private optionRows: number[] = [];
  private inputRow = -1;
  private hintRow = -1;
  private hintActions: readonly HintAction[] = [];
  private visibleStart = 0;

  constructor(options: QuestionWizardOptions) {
    this.options = options;
    this.request = options.request;
    this.remainingSeconds =
      this.request.autoResolutionMs === null ? null : Math.ceil(this.request.autoResolutionMs / 1000);
    this.loadQuestion(0);
  }

  invalidate(): void {
    // Rendered from dialog state each frame.
  }

  /** Queue-driven countdown; the server forwards `autoResolutionMs` but runs no timer. */
  setRemainingSeconds(seconds: number): void {
    if (this.remainingSeconds === null) return;
    this.remainingSeconds = Math.max(0, Math.ceil(seconds));
    this.options.requestRender();
  }

  /** Index of the question currently on screen (a restored dialog continues where it was). */
  get questionIndex(): number {
    return this.current;
  }

  handleInput(data: string): void {
    if (this.decided) return;

    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
      this.skip();
      return;
    }

    if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
      this.toggleFocus();
      return;
    }

    if (matchesKey(data, "left")) {
      this.left();
      return;
    }
    if (matchesKey(data, "right")) {
      if (this.focus === "input" && this.cursor < this.text.length) {
        this.cursor += 1;
        this.options.requestRender();
      }
      return;
    }
    if (matchesKey(data, "home")) {
      if (this.focus === "input") {
        this.cursor = 0;
        this.options.requestRender();
      }
      return;
    }
    if (matchesKey(data, "end")) {
      if (this.focus === "input") {
        this.cursor = this.text.length;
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

    if (matchesKey(data, "up")) {
      if (this.focus === "options") this.move(-1);
      return;
    }
    if (matchesKey(data, "down")) {
      if (this.focus === "options") this.move(1);
      return;
    }
    if (matchesKey(data, "enter")) {
      this.confirm();
      return;
    }

    if (this.focus === "input") this.insert(data);
    // Every other printable key is swallowed so it can never reach the Editor.
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.decided) return undefined;
    if (event.button !== "left") return undefined;

    // Claim the press inside an interactive row so the release resolves into a click on this
    // dialog (the same contract `queue-preview.ts` uses).
    if (event.type === "press") {
      const interactive =
        this.optionRows.includes(event.y) ||
        (event.y === this.inputRow && this.inputRow !== -1) ||
        (event.y === this.hintRow && this.hintRow !== -1);
      return interactive ? { handled: true } : undefined;
    }
    if (event.type !== "click") return undefined;

    const index = this.optionRows.indexOf(event.y);
    if (index !== -1) {
      this.focus = "options";
      this.selected = this.visibleStart + index;
      this.confirm();
      return { handled: true };
    }
    if (event.y === this.inputRow && this.inputRow !== -1) {
      this.focus = "input";
      this.options.requestRender();
      return { handled: true };
    }
    if (event.y === this.hintRow && this.hintRow !== -1) {
      const hit = this.hintActions.find((action) => event.x >= action.start && event.x <= action.end);
      if (hit?.action === "skip") this.skip();
      else if (hit?.action === "back") this.back();
      return { handled: true };
    }
    return undefined;
  }

  render(width: number): readonly string[] {
    const effectiveWidth = Math.max(20, Math.floor(width));
    const inner = Math.max(1, effectiveWidth - 4);

    const question = this.currentQuestion();
    const entries = this.entriesFor(question);
    const showInput = question.options === null || question.isOther;
    const hintRows = this.options.maxHeight >= 4 ? 1 : 0;
    const budget = Math.max(1, this.options.maxHeight - 2 - hintRows);

    const questionLines = wrapTextWithAnsi(question.question, inner);
    const inputRows = showInput ? 1 : 0;
    const optionBudget = Math.max(1, budget - questionLines.length - inputRows);
    const visible = this.visibleEntries(entries, optionBudget);

    const lines: string[] = [topBorder(this.options.theme, effectiveWidth, this.title())];
    for (const line of questionLines) lines.push(contentRow(this.options.theme, line, inner));

    this.optionRows = [];
    visible.rows.forEach((entry, offset) => {
      this.optionRows.push(lines.length);
      const absolute = visible.start + offset;
      lines.push(contentRow(this.options.theme, this.optionRow(entry, absolute === this.selected), inner));
    });

    this.inputRow = -1;
    if (showInput) {
      this.inputRow = lines.length;
      lines.push(contentRow(this.options.theme, this.inputRowText(), inner));
    }

    this.hintRow = -1;
    this.hintActions = [];
    if (hintRows === 1) {
      this.hintRow = lines.length;
      const hint = this.buildHint();
      this.hintActions = hint.actions;
      lines.push(contentRow(this.options.theme, this.paintHint(hint.segments), inner));
    }
    lines.push(bottomBorder(this.options.theme, effectiveWidth));
    return lines;
  }

  // ── state ──────────────────────────────────────────────────────────────────

  private currentQuestion(): UserInputQuestion {
    return this.request.questions[this.current] as UserInputQuestion;
  }

  private loadQuestion(index: number): void {
    this.current = index;
    const question = this.currentQuestion();
    this.selected = Math.min(this.selections.get(question.id) ?? 0, Math.max(0, this.entriesFor(question).length - 1));
    this.focus = question.options === null ? "input" : "options";
    this.text = this.drafts.get(question.id) ?? "";
    this.cursor = this.text.length;
  }

  private saveQuestionState(): void {
    const question = this.currentQuestion();
    this.selections.set(question.id, this.selected);
    if (question.options === null || question.isOther) this.drafts.set(question.id, this.text);
  }

  private title(): string {
    const question = this.currentQuestion();
    const header = question.header === "" ? "问题" : question.header;
    const progress = `第 ${String(this.current + 1)}/${String(this.request.questions.length)} 题`;
    const countdown = this.remainingSeconds === null ? "" : ` · ⏱ ${String(this.remainingSeconds)}s`;
    const pending = this.options.pendingCount() > 1 ? ` · 待处理 ${String(this.options.pendingCount())}` : "";
    return `提问 ${header} · ${progress}${countdown}${pending}`;
  }

  private entriesFor(question: UserInputQuestion): readonly OptionEntry[] {
    const base = (question.options ?? []).map((option): OptionEntry => ({
      label: option.label,
      description: option.description,
      isOther: false,
    }));
    if (question.isOther) {
      base.push({ label: "其他（自定义输入）", description: "输入你的答案", isOther: true });
    }
    return base;
  }

  private visibleEntries(
    entries: readonly OptionEntry[],
    capacity: number,
  ): { readonly rows: readonly OptionEntry[]; readonly start: number } {
    if (entries.length <= capacity) {
      this.visibleStart = 0;
      return { rows: entries, start: 0 };
    }
    const start = Math.max(0, Math.min(this.selected - Math.floor(capacity / 2), entries.length - capacity));
    this.visibleStart = start;
    return { rows: entries.slice(start, start + capacity), start };
  }

  private optionRow(entry: OptionEntry, selected: boolean): string {
    const marker = selected && this.focus === "options" ? this.options.theme.accent("▸ ") : "  ";
    const label = selected && this.focus === "options"
      ? bold(this.options.theme.text(entry.label))
      : bold(entry.label);
    const description = entry.description === "" ? "" : ` ${dim(entry.description)}`;
    return `${marker}${label}${description}`;
  }

  private inputRowText(): string {
    const question = this.currentQuestion();
    const marker = this.focus === "input" ? this.options.theme.accent("▸ ") : "  ";
    if (question.isSecret) {
      const bullets = "•".repeat(this.text.length);
      const cursor = this.focus === "input" ? this.options.theme.accent("▏") : "";
      return `${marker}${bullets}${cursor}`;
    }
    const value = this.focus === "input" ? this.withCursor() : this.text;
    return `${marker}${value}`;
  }

  private withCursor(): string {
    const before = this.text.slice(0, this.cursor);
    const after = this.text.slice(this.cursor);
    return `${before}${this.options.theme.accent("▏")}${after}`;
  }

  private buildHint(): {
    readonly segments: readonly { readonly text: string; readonly styled: string }[];
    readonly actions: readonly HintAction[];
  } {
    const question = this.currentQuestion();
    const segments: { text: string; styled: string }[] = [];
    const actions: HintAction[] = [];
    let column = 2; // `│ ` prefix rendered by contentRow.

    const add = (text: string, action?: HintAction["action"]): void => {
      const styled = action === undefined ? dim(text) : this.options.theme.accent(text);
      segments.push({ text, styled });
      const cells = visibleWidth(text);
      if (action !== undefined) {
        actions.push({ start: column, end: column + cells - 1, action });
      }
      column += cells;
    };

    if (this.focus === "input") {
      add("输入答案");
      add(" · ");
      if (question.options !== null && question.isOther) add("Tab 切换");
      else add("Enter 提交");
      add(" · ");
    } else {
      add("↑↓ 选择 · Enter 确认");
      if (question.isOther) add(" · Tab 输入");
      add(" · ");
    }
    add("[跳过]", "skip");
    if (this.current > 0) {
      add(" · ");
      add("[上一题]", "back");
    }
    return { segments, actions };
  }

  private paintHint(segments: readonly { readonly text: string; readonly styled: string }[]): string {
    return segments.map((segment) => segment.styled).join("");
  }

  // ── actions ────────────────────────────────────────────────────────────────

  private move(delta: number): void {
    const question = this.currentQuestion();
    const count = this.entriesFor(question).length;
    if (count === 0) return;
    this.selected = Math.max(0, Math.min(count - 1, this.selected + delta));
    this.options.requestRender();
  }

  private toggleFocus(): void {
    const question = this.currentQuestion();
    if (question.options === null) return;
    if (!question.isOther) return;
    this.focus = this.focus === "options" ? "input" : "options";
    this.options.requestRender();
  }

  private left(): void {
    if (this.focus === "input") {
      if (this.cursor > 0) {
        this.cursor -= 1;
        this.options.requestRender();
        return;
      }
    }
    // In the option list, or at the start of the inline input, Left is "上一题".
    if (this.current > 0) this.back();
  }

  private back(): void {
    if (this.current === 0) return;
    this.saveQuestionState();
    this.loadQuestion(this.current - 1);
    this.options.requestRender();
  }

  private confirm(): void {
    const question = this.currentQuestion();
    if (question.options === null || this.focus === "input") {
      this.submitText();
      return;
    }
    const entry = this.entriesFor(question)[this.selected];
    if (entry === undefined) return;
    if (entry.isOther) {
      this.focus = "input";
      this.options.requestRender();
      return;
    }
    this.record(question, entry.label);
  }

  private submitText(): void {
    const value = this.text.trim();
    if (value === "") return;
    this.record(this.currentQuestion(), value);
  }

  private record(question: UserInputQuestion, value: string): void {
    this.answers.set(question.id, value);
    this.saveQuestionState();
    if (this.current + 1 < this.request.questions.length) {
      this.loadQuestion(this.current + 1);
      this.options.requestRender();
      return;
    }
    this.emit(buildUserInputResult(this.request.questions, this.answers));
  }

  private insert(data: string): void {
    const printable = [...data].filter((char) => {
      const code = char.codePointAt(0) ?? 0;
      return code >= 0x20 && code !== 0x7f;
    });
    if (printable.length === 0) return;
    const inserted = printable.join("");
    this.text = `${this.text.slice(0, this.cursor)}${inserted}${this.text.slice(this.cursor)}`;
    this.cursor += inserted.length;
    this.drafts.set(this.currentQuestion().id, this.text);
    this.options.requestRender();
  }

  private deleteBefore(): void {
    if (this.focus !== "input" || this.cursor === 0) return;
    this.text = `${this.text.slice(0, this.cursor - 1)}${this.text.slice(this.cursor)}`;
    this.cursor -= 1;
    this.drafts.set(this.currentQuestion().id, this.text);
    this.options.requestRender();
  }

  private deleteAfter(): void {
    if (this.focus !== "input" || this.cursor >= this.text.length) return;
    this.text = `${this.text.slice(0, this.cursor)}${this.text.slice(this.cursor + 1)}`;
    this.drafts.set(this.currentQuestion().id, this.text);
    this.options.requestRender();
  }

  private skip(): void {
    this.emit(emptyUserInputResult());
  }

  private emit(result: UserInputResult): void {
    if (this.decided) return;
    this.decided = true;
    this.options.onAnswer(result);
  }
}
