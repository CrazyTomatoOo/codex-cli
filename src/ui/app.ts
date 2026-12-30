import {
  Container,
  Editor,
  Markdown,
  ScrollView,
  Spacer,
  TuiAltScreen,
  VStack,
  matchesKey,
  type Component,
  type EditorTheme,
  type SelectListTheme,
  type Terminal,
  type TuiInputListener,
} from "@earendil-works/pi-tui";

import type { BackendClient, BackendEvent, StreamItem, ThreadStartInfo } from "../backend/backend.js";
import { type Clock, systemClock, type TimerId } from "../clock.js";
import { createMarkdownTheme } from "../render/markdown-theme.js";
import { type Palette, defaultPalette, dim } from "../render/styles.js";
import { AssistantMarkdownCard } from "./cards/assistant-markdown.js";
import { NoticeCard } from "./cards/notice-line.js";
import { UserMessageCard } from "./cards/user-message.js";
import { Footer, type DensityPreset, type FooterActivity } from "./footer.js";
import { findSlashCommand, isQuitCommand, parseSlashCommand } from "./slash-commands.js";

/**
 * The TUI shell: assembly, input routing, streaming projection and shutdown ordering.
 *
 * Everything external is injected — the `Terminal` (a `MockTerminal` in tests) and the
 * `BackendClient` (a scripted fake in tests). This module never touches `process.stdout`
 * and never spawns anything.
 *
 * Shutdown order is frozen by `lifecycle-and-resume.md` §2.2: set the shutdown flag, clear
 * every timer, **restore the terminal first**, then let the backend terminate its process
 * group.
 */

export interface StartupNotice {
  readonly level: "warning" | "info";
  readonly text: string;
}

export interface CreateAppOptions {
  terminal: Terminal;
  backend: BackendClient;
  /** Snapshot of the Thread opened before the UI started. */
  threadInfo: ThreadStartInfo;
  cwd: string;
  packageVersion: string;
  clock?: Clock;
  /** Home directory used to shorten the cwd; defaults to `$HOME`. */
  homeDir?: string;
  gitBranch?: string | null;
  startupNotices?: readonly StartupNotice[];
  palette?: Palette;
  /** Window for the idle double-Ctrl+C exit, default 2000ms. */
  doubleCtrlCWindowMs?: number;
}

export interface AppExit {
  readonly code: number;
  readonly reason: string;
}

export interface App {
  /** Starts the TUI and resolves once shutdown has fully completed. */
  start(): Promise<AppExit>;
  /** Renders one frame synchronously (the public pi-tui test hook). */
  renderNow(): void;
  /** Rows of the last frame, ANSI included. */
  screenLines(): string[];
}

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const SPINNER_INTERVAL_MS = 120;

export function createApp(options: CreateAppOptions): App {
  return new TuiApp(options);
}

class TuiApp implements App {
  private readonly options: CreateAppOptions;
  private readonly clock: Clock;
  private readonly palette: Palette;
  private readonly doubleCtrlWindowMs: number;
  private readonly tui: TuiAltScreen;
  private readonly editor: Editor;
  private readonly footer: Footer;
  private readonly timeline = new Container();
  private readonly scroll: ScrollView;
  private readonly exitPromise: Promise<AppExit>;
  private resolveExit: (exit: AppExit) => void = () => {};

  private unsubscribeBackend: (() => void) | undefined;
  private readonly userItems = new Set<string>();
  private readonly agentCards = new Map<string, AssistantMarkdownCard>();
  private activeTurnId: string | null = null;
  private lastCtrlCAt: number | undefined;
  private spinnerTimer: TimerId | undefined;
  private spinnerIndex = 0;
  private transient: string | null = null;
  private shuttingDown = false;
  private started = false;

  constructor(options: CreateAppOptions) {
    this.options = options;
    this.clock = options.clock ?? systemClock;
    this.palette = options.palette ?? defaultPalette;
    this.doubleCtrlWindowMs = options.doubleCtrlCWindowMs ?? 2_000;

    const info = options.threadInfo;
    const markdownTheme = createMarkdownTheme(this.palette);

    this.tui = new TuiAltScreen(options.terminal, false, undefined, {
      mouse: true,
      copyOnSelect: true,
      wheelScrollLines: "auto",
      scrollToEndIndicator: () => dim("↓ 回到底部"),
    });

    this.editor = new Editor(this.tui, buildEditorTheme(this.palette), { paddingX: 1 });
    this.editor.onSubmit = (text) => this.handleSubmit(text);

    this.footer = new Footer(
      {
        model: info.model,
        reasoningEffort: info.reasoningEffort,
        approvalPolicy: info.approvalPolicy,
        sandbox: info.sandbox,
        cwd: info.cwd === "" ? options.cwd : info.cwd,
        homeDir: options.homeDir ?? process.env.HOME ?? "",
        branch: options.gitBranch ?? null,
        threadId: info.threadId,
        activity: "idle",
        density: "standard",
      },
      { palette: this.palette },
    );

    this.scroll = new ScrollView(this.timeline, { follow: "end", primary: true, scrollbar: "always" });

    // `basis: "auto"` + `grow: 1` is load-bearing twice over: live frames hand the scroll
    // view the leftover height, while `tui.stop()` re-prints the document with intrinsic
    // sizing (the transcript must survive into the shell's scrollback). `shrink: 0` keeps
    // the chrome from being squeezed when the transcript overflows.
    const root = new VStack(
      [
        { component: this.scroll, basis: "auto", grow: 1 },
        { component: new Spacer(1), basis: "auto", shrink: 0 },
        { component: this.editor, basis: "auto", shrink: 0 },
        { component: this.footer, basis: "auto", shrink: 0 },
      ],
      { gap: 0 },
    );

    this.tui.setLayoutRoot(root);
    this.tui.setFocus(this.editor);
    this.tui.addInputListener(this.handleInput);

    this.exitPromise = new Promise<AppExit>((resolve) => {
      this.resolveExit = resolve;
    });
  }

  start(): Promise<AppExit> {
    if (this.started) return this.exitPromise;
    this.started = true;

    this.unsubscribeBackend = this.options.backend.onEvent((event) => this.handleBackendEvent(event));

    const title = `codex-tui ${this.options.packageVersion} · ${this.options.cwd}`;
    try {
      this.options.terminal.setTitle(title);
    } catch {
      // Titles are cosmetic; a terminal without support must not break startup.
    }

    this.tui.start();
    for (const notice of this.options.startupNotices ?? []) this.tui.flash(notice.text);
    this.tui.requestRender();
    return this.exitPromise;
  }

  renderNow(): void {
    this.tui.renderNow();
  }

  screenLines(): string[] {
    return this.tui.getScreenLines();
  }

  // ── input ──────────────────────────────────────────────────────────────────

  /** Runs before focus forwarding, so Ctrl+C never reaches the Editor. */
  private readonly handleInput: TuiInputListener = (data) => {
    if (matchesKey(data, "ctrl+c")) {
      this.handleCtrlC();
      return { consume: true };
    }
    // Any other key breaks the "two consecutive presses" reading of the exit gesture.
    this.lastCtrlCAt = undefined;
    return undefined;
  };

  private handleCtrlC(): void {
    const now = this.clock.now();
    const isDouble = this.lastCtrlCAt !== undefined && now - this.lastCtrlCAt <= this.doubleCtrlWindowMs;

    if (this.activeTurnId !== null) {
      // While a Turn runs, the first press asks the server to interrupt; a second press
      // within the window is the escape hatch that always works.
      if (isDouble) {
        this.lastCtrlCAt = undefined;
        this.requestShutdown(0, "ctrl-c-force");
        return;
      }
      this.lastCtrlCAt = now;
      const turnId = this.activeTurnId;
      this.flash("正在中断当前 Turn…（再按一次 Ctrl+C 强制退出）");
      void this.options.backend.interruptTurn(turnId).catch(() => {
        // Interrupt failure is surfaced by the turn's own terminal status; never fatal.
      });
      return;
    }

    if (isDouble) {
      this.lastCtrlCAt = undefined;
      this.requestShutdown(0, "ctrl-c");
      return;
    }
    this.lastCtrlCAt = now;
    this.flash("再按一次 Ctrl+C 退出");
  }

  private handleSubmit(raw: string): void {
    if (this.shuttingDown) return;
    const text = raw.trim();
    if (text === "") return;

    if (text.startsWith("/")) {
      this.handleSlashCommand(text);
      return;
    }

    if (this.activeTurnId !== null) {
      this.flash("当前 Turn 运行中，请稍候（排队输入由后续票据提供）");
      return;
    }

    this.startTurn(text);
  }

  private handleSlashCommand(text: string): void {
    const parsed = parseSlashCommand(text);
    if (!parsed) return;

    const spec = findSlashCommand(parsed.name);
    if (!spec) {
      this.flash(`未知命令：/${parsed.name}`);
      return;
    }
    if (isQuitCommand(spec.name) && parsed.args.length === 0) {
      this.requestShutdown(0, "slash-quit");
    }
  }

  // ── backend → UI ──────────────────────────────────────────────────────────

  private handleBackendEvent(event: BackendEvent): void {
    if (this.shuttingDown) return;

    switch (event.type) {
      case "turn-started":
        this.noteTurnStarted(event.turnId);
        return;
      case "turn-completed":
        this.handleTurnCompleted(event);
        return;
      case "item-started":
        this.handleItemStarted(event.item);
        return;
      case "item-completed":
        this.handleItemCompleted(event.item);
        return;
      case "agent-message-delta":
        this.handleDelta(event.itemId, event.delta);
        return;
      case "warning":
        this.appendNotice(`⚠ ${event.message}`, this.palette.warn);
        return;
      case "error":
        if (event.willRetry) {
          this.transient = `⚠ ${event.message}`;
          this.updateFooter({ transient: this.transient });
        } else {
          this.appendNotice(`✗ ${event.message}`, this.palette.error);
        }
        return;
      case "thread-status":
        return;
      case "backend-exited":
        this.handleBackendExited(event.expected, event.code, event.signal);
        return;
    }
  }

  private handleTurnCompleted(event: Extract<BackendEvent, { type: "turn-completed" }>): void {
    if (this.activeTurnId === event.turnId) this.activeTurnId = null;
    if (this.activeTurnId === null) this.stopSpinner();
    this.transient = null;
    this.updateFooter({ activity: this.activeTurnId === null ? "idle" : "running", transient: null });

    if (event.status === "interrupted") {
      this.appendNotice("— Turn 已中断 —", dim);
    } else if (event.status === "failed") {
      this.appendNotice(`✗ Turn 失败 · ${event.errorMessage ?? "未知错误"}`, this.palette.error);
    }
  }

  private handleItemStarted(item: StreamItem): void {
    switch (item.kind) {
      case "user-message": {
        if (this.userItems.has(item.id)) return;
        this.userItems.add(item.id);
        this.appendToTimeline(new UserMessageCard(item.text, { palette: this.palette }));
        return;
      }
      case "agent-message": {
        const card = this.ensureAgentCard(item.id);
        if (item.text !== "") card.setText(item.text);
        return;
      }
      case "other":
        return;
    }
  }

  private handleItemCompleted(item: StreamItem): void {
    switch (item.kind) {
      case "user-message": {
        // The optimistic/echo dedupe key is the protocol item id; the server always sends
        // `item/started` then `item/completed` for the same user message.
        if (!this.userItems.has(item.id)) this.handleItemStarted(item);
        return;
      }
      case "agent-message":
        this.ensureAgentCard(item.id).setText(item.text);
        return;
      case "other":
        return;
    }
  }

  private handleDelta(itemId: string, delta: string): void {
    if (this.transient !== null) {
      this.transient = null;
      this.updateFooter({ transient: null });
    }
    this.ensureAgentCard(itemId).append(delta);
  }

  private handleBackendExited(expected: boolean, code: number | null, signal: string | null): void {
    this.stopSpinner();
    this.activeTurnId = null;
    this.transient = null;
    const reason = signal === null ? `code=${String(code)}` : `signal=${signal}`;
    this.appendNotice(
      expected ? "后端进程已退出" : `✗ 后端连接已断开（${reason}），会话已结束`,
      expected ? dim : this.palette.warn,
    );
    this.updateFooter({ activity: "idle", transient: null });
    this.requestShutdown(0, "backend-exited");
  }

  // ── timeline ──────────────────────────────────────────────────────────────

  private ensureAgentCard(itemId: string): AssistantMarkdownCard {
    const existing = this.agentCards.get(itemId);
    if (existing) return existing;

    const markdown = new Markdown("", 2, 0, createMarkdownTheme(this.palette));
    const card = new AssistantMarkdownCard({ markdown, requestRender: () => this.requestRender() });
    this.agentCards.set(itemId, card);
    this.appendToTimeline(card);
    return card;
  }

  private appendNotice(text: string, style: (value: string) => string): void {
    this.appendToTimeline(new NoticeCard(text, { style, palette: this.palette }));
  }

  /** Appends with the 1 blank line the timeline spec asks for between items. */
  private appendToTimeline(component: Component): void {
    if (this.timeline.children.length > 0) this.timeline.addChild(new Spacer(1));
    this.timeline.addChild(component);
    this.requestRender();
  }

  private startTurn(text: string): void {
    this.updateFooter({ activity: "running", transient: null });
    this.startSpinner();

    void this.options.backend.startTurn({ text }).then(
      ({ turnId }) => this.noteTurnStarted(turnId),
      (error: unknown) => {
        this.activeTurnId = null;
        this.stopSpinner();
        this.updateFooter({ activity: "idle" });
        this.appendNotice(`✗ 发送失败：${messageOf(error)}`, this.palette.error);
      },
    );
  }

  private noteTurnStarted(turnId: string): void {
    if (this.shuttingDown) return;
    if (this.activeTurnId === null) this.activeTurnId = turnId;
    this.updateFooter({ activity: "running", transient: null });
    this.startSpinner();
  }

  // ── rendering state ───────────────────────────────────────────────────────

  private startSpinner(): void {
    if (this.spinnerTimer !== undefined || this.shuttingDown) return;
    const tick = (): void => {
      if (this.shuttingDown) return;
      this.spinnerIndex = (this.spinnerIndex + 1) % SPINNER_FRAMES.length;
      this.updateFooter({ spinner: SPINNER_FRAMES[this.spinnerIndex] ?? "⠋" });
      this.spinnerTimer = this.clock.setTimeout(tick, SPINNER_INTERVAL_MS);
    };
    this.spinnerTimer = this.clock.setTimeout(tick, SPINNER_INTERVAL_MS);
  }

  private stopSpinner(): void {
    if (this.spinnerTimer === undefined) return;
    this.clock.clearTimeout(this.spinnerTimer);
    this.spinnerTimer = undefined;
  }

  private updateFooter(patch: Partial<{ transient: string | null; activity: FooterActivity; spinner: string; density: DensityPreset }>): void {
    this.footer.update(patch);
    this.requestRender();
  }

  private requestRender(): void {
    if (this.shuttingDown) return;
    this.tui.requestRender();
  }

  private flash(message: string): void {
    if (this.shuttingDown) return;
    this.tui.flash(message);
  }

  // ── shutdown ──────────────────────────────────────────────────────────────

  private requestShutdown(code: number, reason: string): void {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    this.stopSpinner();

    // 1. Restore the terminal *first*: the alt screen, cursor and mouse modes are the
    //    user's terminal, and a wedged backend must never keep it hostage.
    try {
      this.tui.stop();
    } catch {
      // If restoring throws we still must terminate the backend below.
    }

    // 2. Then terminate the backend (stdin EOF → group SIGTERM → group SIGKILL) and resolve.
    void (async () => {
      try {
        await this.options.backend.shutdown();
      } catch {
        // Shutdown is best effort; the supervisor's exit hook is the last line of defence.
      } finally {
        if (this.unsubscribeBackend) {
          this.unsubscribeBackend();
          this.unsubscribeBackend = undefined;
        }
        this.resolveExit({ code, reason });
      }
    })();
  }
}

function buildEditorTheme(palette: Palette): EditorTheme {
  const selectList: SelectListTheme = {
    selectedPrefix: palette.accent,
    selectedText: (text) => palette.accent(text),
    description: dim,
    scrollInfo: dim,
    noMatch: dim,
  };
  return { borderColor: (text) => palette.border(text), selectList };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}