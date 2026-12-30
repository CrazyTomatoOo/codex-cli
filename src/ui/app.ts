import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, unlink } from "node:fs/promises";
import { basename, resolve } from "node:path";

import {
  CombinedAutocompleteProvider,
  Container,
  Editor,
  Markdown,
  ScrollView,
  Spacer,
  TuiAltScreen,
  VStack,
  getImageDimensions,
  matchesKey,
  type Component,
  type EditorTheme,
  type OverlayHandle,
  type SelectListTheme,
  setKeybindings,
  type Terminal,
  type TuiInputListener,
  type TuiInputListenerResult,
} from "@earendil-works/pi-tui";

import { clipboardSuccessMessage, writeClipboardText, type ClipboardDeps, type ClipboardResult } from "../clipboard.js";

import {
  backendErrorCode,
  type BackendClient,
  type BackendEvent,
  type SteerTurnInput,
  type StreamItem,
  type ThreadStartInfo,
} from "../backend/backend.js";
import { asArray, asRecord, asString } from "../protocol/parse.js";
import { HistoryPager, type RestoreOutcome } from "../backend/history-pager.js";
import { InputQueue, type QueuedInput } from "../backend/input-queue.js";
import {
  type ConnectionControl,
  type ConnectionEvent,
  type ConnectionStatus,
  type RestoreContext,
} from "../backend/connection-manager.js";
import { mapItem } from "../backend/codex-backend.js";
import { DesktopNotifier } from "../backend/notifications.js";
import { planReconciliation } from "../backend/reconciler.js";
import { latestFailedTurn, retryInputForTurn } from "../backend/retry.js";
import { isExpectedTurnMismatchError, isNoActiveTurnError, isNotSteerableError } from "../backend/request-errors.js";
import { parseFileChanges, SessionStore, type SessionItem, type SessionNotice, type SessionTurn } from "../backend/session-store.js";
import { TurnTracker } from "../backend/turn-tracker.js";
import { buildUserInput } from "../backend/user-input.js";
import { createClipboardReader, writeClipboardImage, type ClipboardImage, type ClipboardSource } from "../clipboard.js";
import { type Clock, systemClock, type TimerId } from "../clock.js";
import {
  DEFAULT_TUI_CONFIG,
  readKeybindings,
  writeTuiConfig,
  type CardStyle,
  type ContextIndicator,
  type TuiConfig,
} from "../config/toml-config.js";
import { createHighlightCode } from "../render/highlight.js";
import { registerImageTranscoder } from "../render/image-codec.js";
import { MermaidEngine } from "../render/mermaid-engine.js";
import { BUILTIN_THEME_NAMES, type Theme } from "../render/palette.js";
import {
  DENSITY_LABELS,
  isDensityPreset,
  nextDensity,
  type DensityPreset,
} from "./density.js";
import { type Palette, dim } from "../render/styles.js";
import { BaseCard, createCardContext, type CardContext, type FullViewDocument } from "./cards/base-card.js";
import { AttachmentChipBar, AttachmentStore, type ImageAttachment } from "./chips.js";
import { CommandCard } from "./cards/command.js";
import { ImageCard, type ImageSource, type ImageViewerSource } from "./cards/image.js";
import { AssistantMarkdownCard } from "./cards/assistant-markdown.js";
import { FileChangeCard } from "./cards/file-change.js";
import { McpCard } from "./cards/mcp.js";
import { messageOf } from "../errors.js";
import { NoticeCard } from "./cards/notice-line.js";
import { TurnErrorCard } from "./cards/turn-error.js";
import { PlanCard, PlanTextCard } from "./cards/plan.js";
import { ReasoningCard } from "./cards/reasoning.js";
import { UserMessageCard } from "./cards/user-message.js";
import { WebSearchCard } from "./cards/web-search.js";
import { Footer, type FooterActivity, type FooterState } from "./footer.js";
import type { PlanSummary, RateWindowSummary } from "./footer-segments.js";
import {
  createHistoryItemViews,
  HistoryTimeline,
  type HistoryImageActions,
} from "./history-timeline.js";
import { EvictionPlaceholder } from "./eviction-placeholder.js";
import { MOUNT_LIMITS, mountStats, planEviction, type MountedTurn } from "./mount-window.js";
import {
  accumulateCardSpans,
  runAnchoredChange,
  shouldForceFollow,
  topDeltaChange,
  type CardSpan,
  type ForceFollowReason,
  type ScrollPortLike,
} from "./scroll-anchor.js";
import { installSuspendGuard, isSuspendKey, SUSPEND_TOAST } from "./suspend-guard.js";
import { createBuiltInSearchBridge, createSearchStyles, SEARCH_SCOPE_HINT, type BuiltInSearchBridge } from "./alt-search.js";
import { InterruptGate } from "./interrupt-gate.js";
import {
  assetsDirectoryFor,
  exportFileNotice,
  parseExportArgs,
  resolveExportPath,
  writeExportFile,
  type ParsedExportArgs,
} from "./export/export-path.js";
import { buildSessionMarkdown, type ExportMeta } from "./export/markdown-export.js";
import { ExportHistoryLoader, exportProgressMessage } from "./export/history-loader.js";
import {
  CUSTOM_KEYBINDING_ACTIONS,
  dispatchScopedAction,
  SEARCH_RESULT_SCOPE,
  type KeybindingAction,
} from "./keybinding-actions.js";
import { findPromptJumpTarget } from "./prompt-jump.js";
import { searchSessionFull, type FullSearchResult } from "./search-full.js";
import { openExternalUrl, openLocalFile } from "./open-external.js";
import { ApprovalQueue } from "./overlays/approval-queue.js";
import { ConflictDialog, type ConflictChoice, type ConflictVariant } from "./overlays/conflict-dialog.js";
import { ExportTriageOverlay, type ExportTriageChoice } from "./overlays/export-triage.js";
import { FullViewOverlay } from "./overlays/full-view.js";
import { SearchInputOverlay } from "./overlays/search-input.js";
import { SearchResultOverlay, type SearchResultState } from "./overlays/search-result.js";
import { ImageViewerOverlay } from "./overlays/image-viewer.js";
import { MermaidZoomOverlay } from "./overlays/mermaid-zoom.js";
import { SessionPicker } from "./overlays/session-picker.js";
import { QueuePreviewBar } from "./queue-preview.js";
import { ThemePickerOverlay, type ThemePickerItem } from "./overlays/theme-picker.js";
import { PinStore } from "./pins.js";
import { RateLimitPoller } from "./rate-limits.js";
import { ReadOnlyBanner } from "./read-only-banner.js";
import { SuspendedBanner } from "./suspended-banner.js";
import { ConnectionBanner, type BannerAction, type ConnectionBannerState } from "./connection-banner.js";
import { trackTerminalFocus } from "./terminal-focus.js";
import {
  buildSlashCommandCandidates,
  createModelCompletions,
  findSlashCommand,
  SLASH_COMMANDS,
} from "./slash-commands.js";
import { parseCommandInput, unknownCommandMessage, type ParsedCommand } from "./command-parse.js";
import { resolveKeybindings, type ResolvedKeybindings } from "./keybindings.js";
import { routePriorityKey, type GlobalInputHost } from "./input-priority.js";
import { CardSelection } from "./card-mode.js";
import { EditorClickRegion } from "./editor-region.js";
import { HelpOverlay } from "./help-overlay.js";
import { LogsOverlay } from "./overlays/logs.js";
import { ModelPickerOverlay } from "./overlays/model-picker.js";
import { ThemeManager } from "../render/theme-manager.js";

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

/**
 * One live Turn's components in document order. The mount window evicts whole blocks, so a
 * detachment never leaves half a Turn (or an orphan separator) behind.
 */
interface LiveTurnBlock {
  readonly turnId: string;
  readonly components: Component[];
  complete: boolean;
}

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
  /** Resolved `$CODEX_HOME/tui.toml`; omitted means the default tokyo/framed/standard set. */
  tuiConfig?: TuiConfig;
  /** When set, appearance switches are written back to `$CODEX_HOME/tui.toml`. */
  configHome?: string;
  /** Raw top-level `[keybindings]` table; validated here and never fatal (ticket #27). */
  keybindings?: unknown;
  /** Window for the idle double-Ctrl+C exit, default 2000ms. */
  doubleCtrlCWindowMs?: number;
  /** Clipboard seams; tests inject a fake so nothing touches the real system clipboard. */
  clipboardWriter?: ClipboardDeps;
  /** `codex` binary version, shown in the `/export` metadata header. */
  codexVersion?: string | null;
  /** Clipboard source for `Ctrl+V`; defaults to the native + OS fallback reader. */
  clipboard?: ClipboardSource;
  /** Directory for pasted attachment temp files; defaults to a folder under the OS temp dir. */
  attachmentDir?: string;
  /** Force the restricted image preview even on Kitty terminals (tests / user override). */
  forceImageFallback?: boolean;
  /** Opens web links (OSC 8 clicks and MCP URL elicitations); defaults to the OS launcher. */
  openUrl?: (url: string) => void;
  /** Reconnect state machine (ticket #25); omitted means "always connected". */
  connection?: ConnectionControl;
  /** `TERM_PROGRAM`; defaults to the process environment. */
  termProgram?: string;
  /** Overrides `tui.toml [notifications] desktop`. */
  desktopNotifications?: boolean;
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
  private readonly themeManager: ThemeManager;
  private readonly tuiConfig: TuiConfig;
  private readonly configHome: string | undefined;
  private readonly pins = new PinStore();
  private readonly cardContext: CardContext;
  /** One engine per app so every diagram shares the parse/ANSI caches. */
  private readonly mermaidEngine = new MermaidEngine();
  private readonly structuredCards = new Map<string, Component>();
  private readonly commandCards = new Map<string, CommandCard>();
  private readonly reasoningCards = new Map<string, ReasoningCard>();
  private readonly mcpCards = new Map<string, McpCard>();
  private readonly webSearchCards = new Map<string, WebSearchCard>();
  private readonly planTextCards = new Map<string, PlanTextCard>();
  private readonly fileChangeCards = new Map<string, FileChangeCard>();
  private readonly fileChangeTurns = new Map<string, string>();
  private ratePoller: RateLimitPoller;
  private density: DensityPreset;
  private cardStyle: CardStyle;
  private contextIndicator: ContextIndicator;
  private activePlanCard: PlanCard | undefined;
  private activePlanTurnId: string | null = null;
  private themePickerOverlay: OverlayHandle | undefined;
  private themePickerInstance: ThemePickerOverlay | undefined;
  private fullViewOverlay: OverlayHandle | undefined;
  private fullViewInstance: { dispose(): void } | undefined;
  private readonly doubleCtrlWindowMs: number;
  private readonly tui: TuiAltScreen;
  private readonly editor: Editor;
  private readonly approvals: ApprovalQueue;
  private readonly queue = new InputQueue();
  private readonly queuePreview: QueuePreviewBar;
  private readonly suspendedBanner: SuspendedBanner;
  private readonly attachments = new AttachmentStore();
  private readonly chips: AttachmentChipBar;
  private readonly clipboard: ClipboardSource;
  private readonly attachmentDir: string | undefined;
  /** Temp image files this app wrote for `Ctrl+V`; only these are ever deleted (D2). */
  private readonly clipboardImagePaths = new Set<string>();
  private readonly forceImageFallback: boolean;
  private readonly openUrlHandler: (url: string) => void;
  private readonly imageCards = new Set<string>();
  /** Image card objects by stable id, so a re-sent payload can be replaced in place (D5). */
  private readonly imageCardById = new Map<string, ImageCard>();
  /** Payload fingerprint of each MCP image card, to detect a same-index replacement. */
  private readonly mcpImageFingerprints = new Map<string, string>();
  private imageViewerOverlay: OverlayHandle | undefined;
  private imageViewerInstance: ImageViewerOverlay | undefined;
  private readonly footer: Footer;
  private readonly timeline = new Container();
  private readonly scroll: ScrollView;
  /**
   * Always document child 0 (`performance-and-windowing.md` §2.3): renders zero rows while
   * nothing is collapsed, one row once the mount window detached the oldest Turns. Being
   * first is what keeps every later upward page insert below it.
   */
  private readonly evictionPlaceholder: EvictionPlaceholder;
  /** Live Turn blocks in document order, for mount accounting and whole-Turn eviction. */
  private liveTurnBlocks: LiveTurnBlock[] = [];
  private currentLiveBlock: LiveTurnBlock | undefined;
  /** Live-mode Turns detached by the mount window (oldest first), for re-expansion. */
  private liveEvictedTurnIds: string[] = [];
  /** Cursor that can page the evicted region back in when the data layer no longer holds it. */
  private evictedCursor: string | null = null;
  private disposeSuspendGuard: () => void = () => {};
  private readonly exitPromise: Promise<AppExit>;
  private resolveExit: (exit: AppExit) => void = () => {};

  private unsubscribeBackend: (() => void) | undefined;
  private readonly session: SessionStore;
  private readonly pager: HistoryPager;
  private readonly readOnlyBanner: ReadOnlyBanner;
  private readonly userItems = new Set<string>();
  /** Live user-message cards by item id, so `/search-full` can scroll a hit into view. */
  private readonly userMessageCards = new Map<string, UserMessageCard>();
  private readonly agentCards = new Map<string, AssistantMarkdownCard>();
  private readonly inProgressItems = new Set<string>();
  private readonly turns = new TurnTracker();
  private readonly pendingSteerCards = new Map<string, UserMessageCard>();
  /** Steer cards reconciled as never delivered; they stay clickable for `[重新发送]`. */
  private readonly undeliveredSteerCards = new Map<string, UserMessageCard>();
  private readonly pendingSteerInputs = new Map<string, { readonly text: string; readonly images: readonly string[] }>();
  private readonly retriedTurns = new Map<string, string>();
  private readonly connection: ConnectionControl | undefined;
  private readonly connectionBanner: ConnectionBanner;
  private readonly focusTracker: ReturnType<typeof trackTerminalFocus>;
  private readonly notifier: DesktopNotifier;
  private unsubscribeConnection: (() => void) | undefined;
  private snapshotMode = false;
  private currentThread: ThreadStartInfo;
  private historyTimeline: HistoryTimeline | undefined;
  private readOnly = false;
  private pickerOverlay: OverlayHandle | undefined;
  private conflictOverlay: OverlayHandle | undefined;
  private conflictInstance: ConflictDialog | undefined;

  private readonly altSearch: BuiltInSearchBridge;
  private searchInputOverlay: OverlayHandle | undefined;
  private searchInputInstance: SearchInputOverlay | undefined;
  private searchResultOverlay: OverlayHandle | undefined;
  private searchResultInstance: SearchResultOverlay | undefined;
  private searchHintActive = false;
  private lastFullSearch: FullSearchResult | undefined;
  private searchIndex = -1;
  private searchLoading = false;
  /** How many explicit 10-turn expansions ran for the current term. */
  private searchExpandSteps = 0;
  private exportTriageOverlay: OverlayHandle | undefined;
  private exportTriageInstance: ExportTriageOverlay | undefined;
  private exportRetry: (() => Promise<void>) | undefined;
  private switchingSession = false;
  private lastCtrlCAt: number | undefined;
  private readonly interruptGate: InterruptGate;
  private spinnerTimer: TimerId | undefined;
  private spinnerIndex = 0;
  private transient: string | null = null;
  private shuttingDown = false;
  private started = false;
  private keybindingsState: ResolvedKeybindings;
  private readonly keybindingWarnings: readonly string[];
  private readonly cardSelection = new CardSelection();
  private helpOverlay: OverlayHandle | undefined;
  private helpInstance: HelpOverlay | undefined;
  private helpReturnToCards = false;
  private logsOverlay: OverlayHandle | undefined;
  private logsInstance: LogsOverlay | undefined;
  private modelPickerOverlay: OverlayHandle | undefined;
  private modelPickerInstance: ModelPickerOverlay | undefined;
  /** Session-level `/model` override for subsequent `turn/start`; never written to config. */
  private modelOverride: string | undefined;
  /** `/resume` text kept for the conflict path (`keybindings-and-commands.md` §5.2). */
  private pendingCommandText: string | undefined;
  /** The draft restored for the conflict dialog; cleared when the dialog resolves. */
  private restoredCommandText: string | undefined;

  constructor(options: CreateAppOptions) {
    this.options = options;
    this.clock = options.clock ?? systemClock;
    this.tuiConfig = options.tuiConfig ?? DEFAULT_TUI_CONFIG;
    this.configHome = options.configHome;
    this.themeManager = new ThemeManager({
      theme: this.tuiConfig.appearance.theme,
      themes: this.tuiConfig.themes,
    });
    this.palette = options.palette ?? this.themeManager.theme;
    this.density = this.tuiConfig.appearance.defaultDensity;
    this.cardStyle = this.tuiConfig.appearance.cardStyle;
    this.contextIndicator = this.tuiConfig.appearance.contextIndicator;
    this.ratePoller = new RateLimitPoller({
      request: () => this.options.backend.request("account/rateLimits/read"),
      onUpdate: (windows) => this.updateFooter({ rateLimits: windows }),
    });
    this.doubleCtrlWindowMs = options.doubleCtrlCWindowMs ?? 2_000;
    this.interruptGate = new InterruptGate(this.clock);
    this.connection = options.connection;
    this.focusTracker = trackTerminalFocus(options.terminal);
    this.notifier = new DesktopNotifier({
      enabled: options.desktopNotifications ?? this.tuiConfig.notifications?.desktop ?? true,
      termProgram: options.termProgram ?? process.env.TERM_PROGRAM,
      write: (data) => {
        try {
          this.focusTracker.terminal.write(data);
        } catch {
          // Desktop notifications are best effort and must never break the TUI.
        }
      },
    });

    const info = options.threadInfo;
    this.currentThread = info;
    this.session = new SessionStore({ threadId: info.threadId, historyMode: info.historyMode });
    this.pager = new HistoryPager({ port: options.backend, store: this.session });
    this.readOnlyBanner = new ReadOnlyBanner({
      // `lifecycle-and-resume.md` §4.4: one click forks a copy and continues there.
      onFork: () => {
        void this.forkCurrentSession();
      },
      requestRender: () => this.requestRender(),
      style: dim,
      actionStyle: (text) => this.themeManager.theme.accent(text),
    });

    // §1: the single manager exists **before** any component. `Editor` and the alt screen's
    // built-in listeners both call `getKeybindings()`, so they must see the same config.
    this.keybindingsState = resolveKeybindings(options.keybindings);
    setKeybindings(this.keybindingsState.manager);
    this.keybindingWarnings = [...this.keybindingsState.warnings];

    this.openUrlHandler = options.openUrl ?? ((url: string) => void openExternalUrl(url));
    this.tui = new TuiAltScreen(this.focusTracker.terminal, false, undefined, {
      mouse: true,
      copyOnSelect: true,
      wheelScrollLines: "auto",
      scrollToEndIndicator: () => dim("↓ 回到底部"),
      openUrl: (url) => this.openUrlHandler(url),
      // Theme-mapped built-in search colours; the getter is read on every frame, so `/theme`
      // restyles matches without rebuilding the TUI.
      ...createSearchStyles(() => this.themeManager.theme),
    });
    this.altSearch = createBuiltInSearchBridge(this.tui, {
      // One dim, non-modal line in the footer: the built-in search only sees rendered rows.
      onOpen: () => {
        this.searchHintActive = true;
        // The built-in index only sees rows currently rendered in `scrollContentLines`, so a
        // collapsed window must be explained instead of silently searched (spec §2.4).
        const evicted = this.evictedTurnCount();
        const hint =
          evicted === 0
            ? SEARCH_SCOPE_HINT
            : `${SEARCH_SCOPE_HINT} · 上方 ${String(evicted)} 个较早 Turn 已收起，先点顶部占位条展开`;
        this.updateFooter({ transient: dim(hint) });
      },
    });

    this.editor = new Editor(this.tui, buildEditorTheme(this.palette), { paddingX: 1 });
    this.editor.onSubmit = (text) => this.handleSubmit(text);
    // §5: the command table as pi-tui `SlashCommand`s, so Enter confirms a candidate natively
    // and `Tab` still runs the Editor's own completion machinery.
    this.editor.setAutocompleteProvider(
      new CombinedAutocompleteProvider(
        buildSlashCommandCandidates({
          customThemeNames: Object.keys(this.tuiConfig.themes),
          modelCompletions: createModelCompletions({
            list: async () => (await this.listModels()).map((model) => model.value),
          }),
        }),
        options.cwd,
      ),
    );
    this.approvals = new ApprovalQueue({
      host: this.tui,
      editor: this.editor,
      backend: options.backend,
      theme: () => this.themeManager.theme as Theme,
      rows: () => this.options.terminal.rows || 24,
      columns: () => this.options.terminal.columns || 80,
      requestRender: () => this.requestRender(),
      isCurrentThread: (threadId) => threadId === this.currentThread.threadId,
      getFileChanges: (itemId) => this.fileChangeCards.get(itemId)?.changes ?? [],
      clock: this.clock,
      openUrl: (url) => this.openUrlHandler(url),
    });

    this.clipboard = options.clipboard ?? createClipboardReader();
    this.attachmentDir = options.attachmentDir;
    this.forceImageFallback = options.forceImageFallback ?? false;
    registerImageTranscoder();
    this.chips = new AttachmentChipBar({
      store: this.attachments,
      requestRender: () => this.requestRender(),
      onRemove: (attachment) => {
        this.attachments.remove(attachment.id);
        void this.releaseClipboardImage(attachment.path);
        this.requestRender();
      },
      onClear: () => {
        for (const attachment of this.attachments.attachments) void this.releaseClipboardImage(attachment.path);
        this.attachments.clear();
        this.requestRender();
      },
    });
    this.suspendedBanner = new SuspendedBanner({
      count: () => this.approvals.pendingWhileDeferred,
      theme: () => this.themeManager.theme as Theme,
      onRestore: () => {
        this.approvals.restoreDeferred();
        this.requestRender();
      },
    });
    this.queuePreview = new QueuePreviewBar({
      queue: this.queue,
      palette: this.palette,
      requestRender: () => this.requestRender(),
      onCancelFirst: () => {
        this.queue.shift();
      },
      onClear: () => {
        this.queue.clear();
      },
      onSend: () => {
        this.sendQueuedNow();
      },
    });
    this.connectionBanner = new ConnectionBanner({
      state: () => this.connectionBannerState(),
      now: () => this.clock.now(),
      palette: this.palette,
      requestRender: () => this.requestRender(),
      onAction: (action) => this.handleBannerAction(action),
    });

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
        density: this.density,
        contextIndicator: this.contextIndicator,
      },
      { theme: this.themeManager.theme, onDensityClick: () => this.cycleDensity() },
    );

    this.cardContext = createCardContext({
      density: this.density,
      cardStyle: this.cardStyle,
      theme: this.themeManager.theme,
      themeVersion: this.themeManager.version,
      pins: this.pins,
      requestRender: () => this.requestRender(),
      openFullView: (document) => this.openFullView(document),
      // The header's `[复制]` action (`timeline-layout.md` §6): the same clipboard + toast
      // path as card-mode `c`, bound to the clicked card rather than the selection.
      copyCard: (card) => {
        void this.copyCardText(card);
      },
      // A mouse click selects without forcing card mode. Inside card mode the click moves the
      // real selection (focus, sync and invalidation via `applyCardSelection`); outside it,
      // only the two affected cards' cache keys change — invalidating every card here would
      // re-highlight the whole mounted window on a single click.
      selectCard: (id) => {
        this.cardContext.selectedId = id;
        if (this.cardSelection.isActive) {
          this.cardSelection.select(id);
          this.applyCardSelection();
        } else {
          this.requestRender();
        }
      },
      // A non-TTY `rows` is `undefined`; `Math.floor(undefined * 0.5)` would make every image
      // card's cache key `NaN` and re-render it on every frame, so the app falls back to 24.
      viewportRows: () => this.options.terminal.rows ?? 24,
      // Card pin toggles are height-changing local actions: route them through the same
      // capture/restore transaction the timeline uses (spec §3.1).
      anchoredChange: (mutate) => this.runCardAnchoredChange(mutate),
    });

    this.evictionPlaceholder = new EvictionPlaceholder({
      count: 0,
      theme: this.themeManager.theme as Theme,
      onActivate: () => this.expandCollapsedHistory(),
    });
    this.scroll = new ScrollView(this.timeline, { follow: "end", primary: true, scrollbar: "always" });
    this.timeline.addChild(this.evictionPlaceholder);

    // `basis: "auto"` + `grow: 1` is load-bearing twice over: live frames hand the scroll
    // view the leftover height, while `tui.stop()` re-prints the document with intrinsic
    // sizing (the transcript must survive into the shell's scrollback). `shrink: 0` keeps
    // the chrome from being squeezed when the transcript overflows.
    const root = new VStack(
      [
        { component: this.scroll, basis: "auto", grow: 1 },
        { component: this.readOnlyBanner, basis: "auto", shrink: 0 },
        { component: this.queuePreview, basis: "auto", shrink: 0 },
        { component: this.suspendedBanner, basis: "auto", shrink: 0 },
        { component: this.connectionBanner, basis: "auto", shrink: 0 },
        { component: this.chips, basis: "auto", shrink: 0 },
        { component: new Spacer(1), basis: "auto", shrink: 0 },
        { component: new EditorClickRegion(this.editor, () => this.handleEditorClick()), basis: "auto", shrink: 0 },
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

    // `Ctrl+Z` must never suspend the TUI: a stopped process keeps the app-server writing
    // into a stopped stdout pipe until it deadlocks (`lifecycle-and-resume.md` §2.2).
    this.disposeSuspendGuard = installSuspendGuard({ toast: (message) => this.flash(message) });
    this.unsubscribeBackend = this.options.backend.onEvent((event) => this.handleBackendEvent(event));
    if (this.connection !== undefined) {
      this.connection.setRestoreHandler((context) => this.restoreAfterReconnect(context));
      this.unsubscribeConnection = this.connection.onConnectionEvent((event) => this.handleConnectionEvent(event));
    }

    const title = `codex-tui ${this.options.packageVersion} · ${this.options.cwd}`;
    try {
      this.options.terminal.setTitle(title);
    } catch {
      // Titles are cosmetic; a terminal without support must not break startup.
    }

    this.tui.start();
    for (const notice of this.options.startupNotices ?? []) this.tui.flash(notice.text);
    for (const warning of this.themeManager.warnings) this.tui.flash(warning);
    if (this.keybindingWarnings.length > 0) {
      // §6.2: log every detail and show exactly one non-fatal toast pointing at `/logs`.
      for (const warning of this.keybindingWarnings) this.options.backend.log(`# keybindings: ${warning}`);
      this.tui.flash(
        `快捷键配置有 ${String(this.keybindingWarnings.length)} 处问题已忽略并回退，详情见 /logs`,
      );
    }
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
    const keys = this.keybindingsState.manager;

    // Raw-mode `Ctrl+Z` never becomes SIGTSTP, so the byte is consumed here and the same
    // toast explains that suspending is unsupported.
    if (isSuspendKey(data)) {
      this.flash(SUSPEND_TOAST);
      return { consume: true };
    }

    // `codex.defer-request` works in both directions and must be checked before the modal
    // branch: with a dialog up it suspends (hide + focus the Editor), with one suspended it
    // restores it (`keybindings-and-commands.md` §4.1, `interaction-approvals-steer.md` §3).
    if (keys.matches(data, "codex.defer-request")) {
      if (this.approvals.toggleDefer() !== "none") {
        this.requestRender();
        return { consume: true };
      }
      return undefined;
    }

    // `codex.help-open` toggles the panel even while it owns focus (`F1` twice = closed).
    if (this.helpOverlay !== undefined && keys.matches(data, "codex.help-open")) {
      this.closeHelp();
      return { consume: true };
    }

    // Scoped search-result actions fire only while that overlay owns focus. The Editor keeps
    // its global Enter: `codex.search-next-full` is never registered outside this scope.
    if (this.searchResultOverlay !== undefined && this.searchResultOverlay.isFocused()) {
      // Effective keys come from the manager, so rebinding these scoped actions (or a
      // `/reload-keys`) is honoured even though the action table itself is static.
      const action = dispatchScopedAction(SEARCH_RESULT_SCOPE, data, matchesKey, this.effectiveActions(SEARCH_RESULT_SCOPE));
      if (action === "codex.search-next-full") {
        this.moveFullSearch(1);
        return { consume: true };
      }
      if (action === "codex.search-prev-full") {
        this.moveFullSearch(-1);
        return { consume: true };
      }
      if (action === "codex.load-older-and-search") {
        void this.loadOlderAndSearch();
        return { consume: true };
      }
      if (matchesKey(data, "escape") || data === "q") {
        this.closeSearchResult();
        return { consume: true };
      }
    }

    // Modal overlays own the keyboard. Esc/Ctrl+C still go through the one priority tree so a
    // live mouse selection wins, an app-owned reader closes, and the approval/question/
    // elicitation dialogs apply their own minimum-negative rule (§3.1/§3.2).
    if (this.tui.hasOverlay()) {
      const result = routePriorityKey(data, this.priorityHost());
      if (!matchesKey(data, "ctrl+c")) this.lastCtrlCAt = undefined;
      return result;
    }

    // Card selection mode owns the keyboard until `Esc` / `Ctrl+O` hands it back.
    if (this.cardSelection.isActive) return this.handleCardModeInput(data);

    // §5.1: with the completion menu open, Enter **confirms the candidate** and does not
    // submit. pi-tui itself submits a slash-command name completion on the same Enter, so the
    // app applies the selected item (the Editor's own Tab path) and consumes the key; the
    // next Enter runs the command / submits the text.
    if (
      this.editor.isShowingAutocomplete() &&
      (keys.matches(data, "tui.input.submit") || keys.matches(data, "tui.select.confirm"))
    ) {
      // A complete, valid command name is not a candidate: Enter executes it (so `/quit` is
      // still a single keypress). Only a prefix needs the extra Enter to confirm.
      if (this.isFullyTypedCommand()) {
        const draft = this.editor.getExpandedText();
        this.editor.setText("");
        this.handleSubmit(draft);
        return { consume: true };
      }
      this.editor.handleInput("\t");
      return { consume: true };
    }

    // §5.2 escape hatch: the Editor trims the text it hands to `onSubmit`, which would erase
    // the deliberate leading space. Detect it from the live draft and submit it ourselves.
    if (
      keys.matches(data, "tui.input.submit") &&
      !this.editor.isShowingAutocomplete() &&
      this.editorDraftHasLeadingSpaceBeforeSlash()
    ) {
      const draft = this.editor.getExpandedText();
      this.editor.setText("");
      this.handleSubmit(draft);
      return { consume: true };
    }

    if (matchesKey(data, "ctrl+v")) {
      // Consume immediately: the clipboard read is async. Text falls back to an explicit
      // insert, so the event is neither swallowed nor pasted a second time by the Editor.
      void this.pasteClipboard();
      return { consume: true };
    }
    if (this.searchHintActive && !this.altSearch.isOpen()) {
      this.searchHintActive = false;
      if (this.transient === null) this.updateFooter({ transient: null });
    }

    // §4.1 global actions come from the manager, so a rebind or `/reload-keys` just works.
    if (keys.matches(data, "codex.queue-input")) {
      this.handleQueueKey();
      return { consume: true };
    }
    if (keys.matches(data, "codex.help-open")) {
      this.openHelp(false);
      return { consume: true };
    }
    if (keys.matches(data, "codex.card-mode-enter")) {
      this.toggleCardMode();
      return { consume: true };
    }
    if (keys.matches(data, "codex.open-card-full")) {
      this.openSelectedCardFullView();
      return { consume: true };
    }
    if (keys.matches(data, "codex.density-cycle")) {
      this.cycleDensity();
      return { consume: true };
    }

    // `codex.*` actions with a `[]` default are command-only until the user binds them
    // (`keybindings-and-commands.md` §1). Once bound they must actually fire: the panel lists
    // them, so a configured key that did nothing would break that promise (D7).
    if (this.dispatchConfiguredAction(data)) return { consume: true };

    const result = routePriorityKey(data, this.priorityHost());

    // Any key other than Ctrl+C breaks the "two consecutive presses" reading of the exit.
    if (!matchesKey(data, "ctrl+c")) this.lastCtrlCAt = undefined;
    // Scrolling is handled by pi-tui's viewport listener; check after the event dispatch so
    // an upward wheel/page key can prefetch older history at the new scroll position.
    if (this.historyTimeline !== undefined) {
      queueMicrotask(() => {
        if (!this.shuttingDown) this.historyTimeline?.maybePrefetch(this.scroll.scrollTop);
      });
    }
    return result;
  };

  /**
   * The `codex.*` actions that have no default key. Dispatch is driven by the manager, so a
   * `/reload-keys` or a `[keybindings]` entry changes the key without touching this table.
   * Returns `true` when the key fired an action (the caller consumes it).
   */
  private dispatchConfiguredAction(data: string): boolean {
    const keys = this.keybindingsState.manager;
    if (keys.matches(data, "codex.search")) {
      this.handleSearchCommand([]);
      return true;
    }
    if (keys.matches(data, "codex.search-full")) {
      this.handleSearchFullCommand([]);
      return true;
    }
    if (keys.matches(data, "codex.prompt-prev")) {
      this.jumpPrompt(-1);
      return true;
    }
    if (keys.matches(data, "codex.prompt-next")) {
      this.jumpPrompt(1);
      return true;
    }
    if (keys.matches(data, "codex.export")) {
      void this.handleExportCommand([]);
      return true;
    }
    if (keys.matches(data, "codex.export-clipboard")) {
      void this.runExport({
        toClipboard: true,
        args: { path: undefined, compact: false, images: false, force: false },
      });
      return true;
    }
    if (keys.matches(data, "codex.reconnect")) {
      this.handleReconnectCommand();
      return true;
    }
    if (keys.matches(data, "codex.reload-keys")) {
      void this.reloadKeybindings();
      return true;
    }
    if (keys.matches(data, "codex.expand-collapsed-history")) {
      this.expandCollapsedHistory();
      return true;
    }
    return false;
  }

  private handleQueueKey(): void {
    if (this.readOnly) {
      this.flash("只读模式不可发送消息（可输入 /resume 切换或 /fork 分叉）");
      return;
    }
    const text = this.editor.getExpandedText().trim();
    const images = this.attachments.paths();
    if (text === "" && images.length === 0) return;
    this.queue.enqueue({ text, images });
    this.attachments.clear();
    this.editor.setText("");
    this.requestRender();
    this.flash(`已加入待发队列（${this.queue.size} 条）`);
  }

  private handleIdleCtrlC(): void {
    const now = this.clock.now();
    const isDouble = this.lastCtrlCAt !== undefined && now - this.lastCtrlCAt <= this.doubleCtrlWindowMs;

    if (isDouble) {
      this.lastCtrlCAt = undefined;
      this.requestShutdown(0, "ctrl-c");
      return;
    }
    this.lastCtrlCAt = now;
    this.flash("再按一次 Ctrl+C 退出");
  }

  /**
   * `Ctrl+V` (`keybindings-and-commands.md` §3.3): image first, text fallback. The caller
   * always consumes the key; text is inserted explicitly at the cursor so the Editor never
   * pastes it a second time.
   */
  private async pasteClipboard(): Promise<void> {
    let image: ClipboardImage | null = null;
    try {
      image = await this.clipboard.getImage();
    } catch {
      image = null;
    }
    if (image !== null) {
      await this.attachClipboardImage(image);
      return;
    }

    let text: string | null = null;
    try {
      text = await this.clipboard.getText();
    } catch {
      text = null;
    }
    if (text !== null && text !== "") {
      this.editor.insertTextAtCursor(text);
      this.requestRender();
    }
  }

  private async attachClipboardImage(image: ClipboardImage): Promise<void> {
    try {
      const path = await writeClipboardImage(image.bytes, image.mimeType, this.attachmentDir);
      this.clipboardImagePaths.add(path);
      const dimensions = getImageDimensions(Buffer.from(image.bytes).toString("base64"), image.mimeType);
      const attachment: ImageAttachment = {
        id: randomUUID(),
        path,
        name: basename(path),
        widthPx: dimensions?.widthPx ?? 0,
        heightPx: dimensions?.heightPx ?? 0,
        bytes: image.bytes.length,
        mimeType: image.mimeType,
      };
      this.attachments.add(attachment);
      this.requestRender();
      this.flash(`已附加图片：${attachment.name}（${String(attachment.widthPx)}×${String(attachment.heightPx)}）`);
    } catch (error) {
      this.flash(`读取剪贴板图片失败：${messageOf(error)}`);
    }
  }

  /** The shared interrupt path for Esc (empty Editor) and Ctrl+C while a Turn runs. */
  private interruptActiveTurn(): void {
    const turnId = this.turns.activeTurnId;
    if (turnId === null) return;
    if (!this.interruptGate.shouldTrigger()) return;

    this.flash("正在中断当前 Turn…");
    // Mask any pending approval dialog now; `serverRequest/resolved` (or the turn sweep)
    // settles it. The request is not removed locally here (`interaction-approvals-steer.md` §3).
    this.approvals.noteInterruptSent();
    void this.options.backend.interruptTurn(turnId).catch((error: unknown) => {
      // `-32600 no active turn to interrupt` means the turn already settled: not an error.
      if (isNoActiveTurnError(error)) return;
      this.flash(`中断失败：${messageOf(error)}`);
    });
  }

  private handleSubmit(raw: string): void {
    if (this.shuttingDown) return;

    // §5.2: only a line that starts with `/` is a command. A deliberate leading space is the
    // escape hatch for sending `/`-prefixed text to the model, so it must not be parsed here.
    this.pendingCommandText = undefined;
    const command = parseCommandInput(raw);
    if (command !== undefined) {
      this.handleSlashCommand(command, raw.trim());
      return;
    }

    const text = raw.trim();
    if (text === "" && this.attachments.size === 0) return;

    if (this.readOnly) {
      this.flash("只读模式不可发送消息（可输入 /resume 切换或 /fork 分叉）");
      return;
    }

    if (this.connection !== undefined && this.connection.connectionState !== "connected") {
      this.enqueueOfflineDraft(text);
      return;
    }

    if (this.turns.isRunning) {
      this.steer(text);
      return;
    }

    void this.startTurn(text, { attachments: [...this.attachments.attachments] });
  }

  /**
   * Executes one parsed command. The Editor already cleared itself on submit, so a command
   * that fails a precondition must restore the text (`/export` on an existing file,
   * `/resume` on a conflict, and any unknown command).
   */
  private handleSlashCommand(command: ParsedCommand, raw: string): void {
    const spec = findSlashCommand(command.name);
    if (spec === undefined) {
      this.flash(unknownCommandMessage(command.name));
      this.restoreDraft(raw);
      return;
    }

    const args = command.args;
    switch (spec.name) {
      case "quit":
        if (args.length === 0) this.requestShutdown(0, "slash-quit");
        return;
      case "theme":
        this.handleThemeCommand(args);
        return;
      case "card-style":
        this.handleCardStyleCommand(args);
        return;
      case "context-style":
        this.handleContextStyleCommand(args);
        return;
      case "density":
        this.handleDensityCommand(args);
        return;
      case "reset-pins": {
        const cleared = this.pins.clearAll();
        this.invalidateTimeline();
        this.flash(`已清除 ${String(cleared)} 张卡片的固定状态`);
        return;
      }
      case "expand-all":
        this.pinAllCards("pinned-open");
        return;
      case "collapse-all":
        this.pinAllCards("pinned-closed");
        return;
      case "model":
        this.handleModelCommand(args);
        return;
      case "new":
        void this.startNewSession();
        return;
      case "resume":
        // The conflict path restores `raw` once the backend reports the writer conflict.
        this.pendingCommandText = raw;
        this.handleResumeCommand(args);
        return;
      case "search":
        this.handleSearchCommand(args);
        return;
      case "search-full":
        this.handleSearchFullCommand(args);
        return;
      case "prompt-prev":
        this.jumpPrompt(-1);
        return;
      case "prompt-next":
        this.jumpPrompt(1);
        return;
      case "export":
        void this.handleExportCommand(args);
        return;
      case "export-clipboard":
        void this.runExport({
          toClipboard: true,
          args: { path: undefined, compact: false, images: false, force: false },
        });
        return;
      case "fork":
        void this.forkCurrentSession();
        return;
      case "reconnect":
        this.handleReconnectCommand();
        return;
      case "retry":
        this.handleRetryCommand();
        return;
      case "expand-collapsed-history":
        // #26: reachable from the collapsed-history placeholder and this command.
        this.expandCollapsedHistory();
        return;
      case "reload-keys":
        void this.reloadKeybindings();
        return;
      case "logs":
        void this.showLogs();
        return;
      case "help":
        this.openHelp(this.cardSelection.isActive);
        return;
      default:
        return;
    }
  }

  // ── keyboard system, card selection mode and the help panel (ticket #27) ──

  private effectiveActions(scope: string): readonly KeybindingAction[] {
    return CUSTOM_KEYBINDING_ACTIONS.filter((action) => action.scope === scope).map((action) => ({
      ...action,
      defaultKeys: this.keybindingsState.manager.getKeys(action.id as never),
    }));
  }

  private priorityHost(): GlobalInputHost {
    return {
      hasActiveSelection: () => this.tui.hasActiveSelection(),
      copyActiveSelection: () => {
        void this.tui.copyActiveSelectionToClipboard();
        this.tui.resetTextSelection();
        this.flash("已复制选中内容");
      },
      modalKeyDisposition: (data) => {
        if (this.tui.hasOverlay()) {
          if (data !== "\x03") return "deferred"; // Esc: the dialog applies its own rule.
          return this.dismissAppOverlay() === "dismissed" ? "dismissed" : "deferred";
        }
        if (this.altSearch.isOpen()) {
          this.altSearch.close();
          this.requestRender();
          return "dismissed";
        }
        return "none";
      },
      isCardMode: () => this.cardSelection.isActive,
      exitCardMode: () => this.exitCardMode(),
      hasActiveTurn: () => this.turns.activeTurnId !== null,
      interruptActiveTurn: () => this.interruptActiveTurn(),
      idleCtrlC: () => this.handleIdleCtrlC(),
      isAutocompleteOpen: () => this.editor.isShowingAutocomplete(),
      // Raw draft, not trimmed: a whitespace-only Editor still counts as "has text", so Esc
      // clears it instead of falling through to the interrupt layer (§3.2 layer 5, C2).
      editorText: () => this.editor.getExpandedText(),
      clearEditorText: () => {
        // Esc with text only clears the text: attachments (Chip bar) stay.
        this.editor.setText("");
        this.requestRender();
      },
    };
  }

  /**
   * `Ctrl+C` on an app-owned overlay closes it with its own cancel semantics (§3.1-2); the
   * approval/question/elicitation dialogs are left alone because their components already
   * implement the exact minimum-negative rule.
   */
  private dismissAppOverlay(): "dismissed" | "none" {
    if (this.helpOverlay !== undefined) {
      this.closeHelp();
      return "dismissed";
    }
    if (this.logsOverlay !== undefined) {
      this.closeLogs();
      return "dismissed";
    }
    if (this.modelPickerOverlay !== undefined) {
      this.modelPickerInstance?.handleInput("\x03");
      if (this.modelPickerOverlay !== undefined) this.closeModelPicker();
      return "dismissed";
    }
    if (this.fullViewOverlay !== undefined) {
      this.closeFullView();
      return "dismissed";
    }
    if (this.imageViewerOverlay !== undefined) {
      this.closeImageViewer();
      return "dismissed";
    }
    if (this.exportTriageOverlay !== undefined) {
      this.exportTriageInstance?.handleInput("\x03");
      if (this.exportTriageOverlay !== undefined) this.closeExportTriage();
      return "dismissed";
    }
    if (this.searchInputOverlay !== undefined) {
      this.closeSearchInput();
      return "dismissed";
    }
    if (this.searchResultOverlay !== undefined) {
      this.closeSearchResult();
      return "dismissed";
    }
    if (this.conflictOverlay !== undefined) {
      this.conflictInstance?.handleInput("\x1b"); // Esc === cancel
      if (this.conflictOverlay !== undefined) this.closeConflictDialog();
      return "dismissed";
    }
    if (this.pickerOverlay !== undefined) {
      this.closePicker();
      return "dismissed";
    }
    if (this.themePickerOverlay !== undefined) {
      this.themePickerInstance?.handleInput("\x03");
      if (this.themePickerOverlay !== undefined) this.closeThemePicker();
      return "dismissed";
    }
    return "none";
  }

  /**
   * Every card the two mount modes currently show, in document order. In history mode the
   * cards live inside the single `HistoryTimeline` composite rather than as timeline children,
   * so filtering `timeline.children` alone would report none of them (H1(b)).
   */
  private mountedCards(): readonly BaseCard[] {
    const cards: BaseCard[] = [...(this.historyTimeline?.mountedCards() ?? [])];
    for (const child of this.timeline.children) {
      if (child instanceof BaseCard) cards.push(child);
    }
    return cards;
  }

  private findMountedCard(id: string | null): BaseCard | undefined {
    if (id === null) return undefined;
    return this.mountedCards().find((card) => card.id === id);
  }

  private selectedCard(): BaseCard | undefined {
    return this.findMountedCard(this.cardSelection.selectedId);
  }

  private toggleCardMode(): void {
    if (this.cardSelection.isActive) this.exitCardMode();
    else this.enterCardMode();
  }

  private enterCardMode(): void {
    const cards = this.mountedCards();
    const ids = cards.map((card) => card.id);
    // Start from the card a click already selected, else the first mounted card (§2.1/§2.2).
    const clicked = cards.findIndex((card) => card.id === this.cardContext.selectedId);
    this.cardSelection.enter(ids, clicked >= 0 ? clicked : 0);
    this.applyCardSelection();
    this.updateFooter({ cardMode: true });
    this.requestRender();
  }

  private exitCardMode(): void {
    if (!this.cardSelection.isActive) return;
    this.cardSelection.exit();
    this.applyCardSelection();
    this.updateFooter({ cardMode: false });
    this.tui.setFocus(this.editor);
    this.requestRender();
  }

  /** Pushes the selection into the cards (accent border + `▸`) and the focused component. */
  private applyCardSelection(): void {
    this.cardContext.selectedId = this.cardSelection.selectedId;
    const card = this.selectedCard();
    if (card !== undefined && this.cardSelection.isActive) this.tui.setFocus(card);
    else if (this.cardSelection.isActive) this.tui.setFocus(this.editor);
    this.invalidateTimeline();
    this.requestRender();
  }

  /** Bare `"/name"` where `name` is a canonical command or alias (no arguments typed). */
  private isFullyTypedCommand(): boolean {
    const draft = this.editor.getExpandedText();
    if (!draft.startsWith("/") || /\s/.test(draft)) return false;
    return findSlashCommand(draft.slice(1).toLowerCase()) !== undefined;
  }

  /** True for `"  /cmd"`: whitespace before a `/` line is the send-as-text escape hatch. */
  private editorDraftHasLeadingSpaceBeforeSlash(): boolean {
    const draft = this.editor.getExpandedText();
    return !draft.startsWith("/") && draft.trimStart().startsWith("/");
  }

  private handleEditorClick(): void {
    // §2.2: one click into the input leaves card selection mode and starts typing.
    if (this.cardSelection.isActive) this.exitCardMode();
    this.tui.setFocus(this.editor);
  }

  private handleCardModeInput(data: string): TuiInputListenerResult {
    const keys = this.keybindingsState.manager;

    // A mouse click on a card writes `cardContext.selectedId` directly; follow it so the
    // keyboard continues from the card the user just clicked (§2.2).
    if (this.cardContext.selectedId !== this.cardSelection.selectedId) {
      this.cardSelection.select(this.cardContext.selectedId);
    }

    // Esc / Ctrl+C still travel the global priority tree (selection copy → exit).
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
      return routePriorityKey(data, this.priorityHost());
    }
    // `codex.card-exit` is configurable; the hardcoded Esc/Ctrl+C above stay as the spec's
    // priority-tree route, and a rebound key exits here (D7).
    if (keys.matches(data, "codex.card-exit")) {
      this.exitCardMode();
      return { consume: true };
    }
    if (keys.matches(data, "codex.card-mode-enter")) {
      this.exitCardMode();
      return { consume: true };
    }

    const ids = this.mountedCards().map((card) => card.id);
    if (keys.matches(data, "codex.card-next")) {
      this.cardSelection.next(ids);
      this.applyCardSelection();
      return { consume: true };
    }
    if (keys.matches(data, "codex.card-prev")) {
      this.cardSelection.prev(ids);
      this.applyCardSelection();
      return { consume: true };
    }
    if (keys.matches(data, "codex.card-toggle")) {
      this.selectedCard()?.togglePin();
      this.invalidateTimeline();
      this.requestRender();
      return { consume: true };
    }
    if (keys.matches(data, "codex.card-full")) {
      this.openSelectedCardFullView();
      return { consume: true };
    }
    if (keys.matches(data, "codex.card-copy")) {
      void this.copySelectedCard();
      return { consume: true };
    }
    if (keys.matches(data, "codex.card-open-external")) {
      this.openSelectedCardExternal();
      return { consume: true };
    }
    if (keys.matches(data, "codex.card-reset-pins")) {
      const cleared = this.pins.clearAll();
      this.invalidateTimeline();
      this.flash(`已清除 ${String(cleared)} 张卡片的固定状态`);
      return { consume: true };
    }
    if (keys.matches(data, "codex.card-help")) {
      this.openHelp(true);
      return { consume: true };
    }

    // §2.1: any other printable key is consumed with no action so it cannot leak anywhere.
    if (isPrintableInput(data)) return { consume: true };
    return undefined;
  }

  private openSelectedCardFullView(): void {
    const card = this.selectedCard() ?? this.mountedCards()[0];
    if (card === undefined) {
      this.flash("没有可打开的卡片");
      return;
    }
    const document = card.fullViewDocument();
    if (document === undefined) {
      this.flash("该卡片没有全文视图");
      return;
    }
    if (!this.cardSelection.isActive) this.cardContext.selectedId = card.id;
    this.openFullView(document);
  }

  private async copySelectedCard(): Promise<void> {
    const card = this.selectedCard();
    if (card === undefined) {
      this.flash("没有选中的卡片");
      return;
    }
    await this.copyCardText(card);
  }

  /**
   * Deletes one app-owned clipboard temp file unless a session item still references it
   * (`/export --images` and restored history read those paths, so they must survive).
   */
  private async releaseClipboardImage(path: string): Promise<void> {
    if (!this.clipboardImagePaths.has(path)) return;
    if (this.sessionReferencesPath(path)) return;
    this.clipboardImagePaths.delete(path);
    try {
      await unlink(path);
    } catch {
      // Already gone (or another process cleaned it): nothing to report.
    }
  }

  /** Every app-owned temp file still unreferenced at shutdown is removed. */
  private async releaseUnreferencedClipboardImages(): Promise<void> {
    for (const path of [...this.clipboardImagePaths]) await this.releaseClipboardImage(path);
  }

  private sessionReferencesPath(path: string): boolean {
    for (const turn of this.session.turns) {
      for (const item of turn.items) {
        if (item.kind === "userMessage" && item.images.includes(path)) return true;
      }
    }
    return false;
  }

  /** One copy path for card-mode `c` and the header's `[复制]` (`timeline-layout.md` §6). */
  private async copyCardText(card: BaseCard): Promise<void> {
    const text = await card.readPlainText();
    const result = await this.copyToClipboard(text);
    if (result !== undefined) {
      this.flash(clipboardSuccessMessage("卡片内容", Buffer.byteLength(text, "utf8")));
    }
  }

  private openSelectedCardExternal(): void {
    const card = this.selectedCard();
    const path = card?.externalPath();
    if (path === undefined) {
      this.flash("该卡片没有可外部打开的对象");
      return;
    }
    if (!openLocalFile(path)) this.flash(`无法打开：${path}`);
  }

  /** `/expand-all` and `/collapse-all`: every mounted normal card in one pin state. */
  private pinAllCards(state: "pinned-open" | "pinned-closed"): void {
    const cards = this.mountedCards();
    for (const card of cards) {
      card.setPin(state);
      // A diff card's per-file section pins are keyed `${itemId}::${path}`; leaving them alone
      // would show a pinned-open card whose sections stay pinned closed (C3).
      if (card instanceof FileChangeCard) card.setAllSectionPins(state);
    }
    this.invalidateTimeline();
    this.flash(`已${state === "pinned-open" ? "展开" : "收起"} ${String(cards.length)} 张卡片`);
  }

  // ── help panel ────────────────────────────────────────────────────────────

  /** One shared `HelpOverlay` instance for `F1`, `/help` and the card-mode `?`. */
  private openHelp(fromCards: boolean): void {
    if (this.helpOverlay !== undefined) return;
    const panel = new HelpOverlay({
      theme: this.themeManager.theme as Theme,
      keysFor: (actionId) => this.keybindingsState.manager.getKeys(actionId as never),
      isConflicted: (actionId) => this.keybindingsState.conflictedActions.has(actionId),
      isEditorOverride: (actionId) => this.keybindingsState.editorOverrides.has(actionId),
      currentContext: () => (this.cardSelection.isActive ? "card-mode" : "global"),
      commands: SLASH_COMMANDS,
      screenRows: () => this.options.terminal.rows || 24,
      onClose: () => this.closeHelp(),
    });
    this.helpInstance = panel;
    this.helpReturnToCards = fromCards && this.cardSelection.isActive;
    const columns = this.options.terminal.columns || 80;
    this.helpOverlay = this.tui.showOverlay(panel, {
      width: Math.min(96, Math.floor(columns * 0.94)),
      maxHeight: "80%",
      anchor: "center",
      margin: 1,
    });
    this.requestRender();
  }

  private closeHelp(): void {
    this.helpInstance?.invalidate();
    this.helpInstance = undefined;
    const overlay = this.helpOverlay;
    this.helpOverlay = undefined;
    overlay?.hide();
    if (this.helpReturnToCards && this.cardSelection.isActive) {
      const card = this.selectedCard();
      if (card !== undefined) this.tui.setFocus(card);
    } else {
      this.tui.setFocus(this.editor);
    }
    this.helpReturnToCards = false;
    this.requestRender();
  }

  // ── /reload-keys, /logs, /model ───────────────────────────────────────────

  /** §6.2 hot reload: re-read, same sanitise/conflict pipeline, `setUserBindings` in place. */
  private async reloadKeybindings(): Promise<void> {
    const raw = this.configHome === undefined ? undefined : await readKeybindings(this.configHome);
    const state = resolveKeybindings(raw);
    setKeybindings(state.manager);
    this.keybindingsState = state;
    // The panel reads `getKeys` live; invalidate drops its render cache.
    this.helpInstance?.invalidate();
    this.invalidateTimeline();
    this.requestRender();
    const applied = Object.keys(state.userBindings).length;
    this.flash(`已重载快捷键配置（生效 ${String(applied)} 项自定义，警告 ${String(state.warnings.length)} 条）`);
  }

  private async showLogs(): Promise<void> {
    if (this.logsOverlay !== undefined) return;
    const path = this.options.backend.logPath ?? `${this.configHome ?? ""}/tui-logs/app-server.log`;
    let lines: string[] = [];
    try {
      const content = await readFile(path, "utf8");
      lines = content.split(/\r?\n/).filter((line) => line !== "");
    } catch {
      lines = [];
    }
    const overlay = new LogsOverlay({
      path,
      lines: lines.slice(-20),
      theme: this.themeManager.theme as Theme,
      copyPath: (value) => {
        void this.copyToClipboard(value).then((result) => {
          if (result !== undefined) this.flash("已复制日志路径");
        });
      },
      openPath: (value) => {
        if (!openLocalFile(value)) this.flash(`无法打开日志文件：${value}`);
      },
      onClose: () => this.closeLogs(),
    });
    this.logsInstance = overlay;
    this.logsOverlay = this.tui.showOverlay(overlay, {
      width: "92%",
      maxHeight: "80%",
      anchor: "center",
      margin: 1,
    });
    this.requestRender();
  }

  private closeLogs(): void {
    this.logsInstance?.invalidate();
    this.logsInstance = undefined;
    const overlay = this.logsOverlay;
    this.logsOverlay = undefined;
    overlay?.hide();
    this.tui.setFocus(this.editor);
    this.requestRender();
  }

  private handleModelCommand(args: readonly string[]): void {
    const requested = args[0];
    if (requested !== undefined) {
      this.setModelOverride(requested);
      return;
    }
    void this.openModelPicker();
  }

  /** Session-level only: subsequent `turn/start` calls carry it, `tui.toml` is untouched. */
  private setModelOverride(model: string): void {
    this.modelOverride = model;
    this.updateFooter({ model });
    this.flash(`本会话模型：${model}`);
  }

  private async openModelPicker(): Promise<void> {
    if (this.modelPickerOverlay !== undefined) return;
    const models = await this.listModels();
    if (models.length === 0) {
      this.flash("没有可用的模型列表（可直接输入 /model <modelId>）");
      return;
    }
    const picker = new ModelPickerOverlay({
      items: models,
      theme: this.themeManager.theme as Theme,
      onSelect: (model) => {
        this.closeModelPicker();
        this.setModelOverride(model);
      },
      onCancel: () => this.closeModelPicker(),
    });
    this.modelPickerInstance = picker;
    this.modelPickerOverlay = this.tui.showOverlay(picker, {
      width: "56%",
      minWidth: 32,
      maxHeight: "70%",
      anchor: "center",
      margin: 1,
    });
    this.requestRender();
  }

  private closeModelPicker(): void {
    this.modelPickerInstance?.invalidate();
    this.modelPickerInstance = undefined;
    const overlay = this.modelPickerOverlay;
    this.modelPickerOverlay = undefined;
    overlay?.hide();
    this.tui.setFocus(this.editor);
    this.requestRender();
  }

  /** `model/list` ids for `/model`; a timeout or an error simply yields no candidates. */
  private async listModels(): Promise<readonly { readonly value: string; readonly label: string; readonly description?: string }[]> {
    let response: unknown;
    try {
      response = await withTimeout(this.options.backend.request("model/list", {}), 1_500);
    } catch {
      return [];
    }
    const data = asArray(asRecord(response)?.data) ?? [];
    const models: { value: string; label: string; description?: string }[] = [];
    for (const entry of data) {
      const record = asRecord(entry);
      const id = asString(record?.id) ?? asString(record?.model);
      if (id === undefined || record?.hidden === true) continue;
      const label = asString(record?.displayName) ?? id;
      const description = asString(record?.description);
      models.push({ value: id, label, ...(description === undefined ? {} : { description }) });
    }
    return models;
  }

  // ── backend → UI ──────────────────────────────────────────────────────────

  private handleBackendEvent(event: BackendEvent): void {
    if (this.shuttingDown) return;

    switch (event.type) {
      case "turn-started":
        this.session.applyNotification("turn/started", {
          threadId: event.threadId,
          turn: { id: event.turnId, status: "inProgress", items: [], error: null, startedAt: null, completedAt: null },
        });
        this.noteTurnStarted(event.turnId);
        return;
      case "turn-completed":
        this.session.applyNotification("turn/completed", {
          threadId: event.threadId,
          turn: {
            id: event.turnId,
            status: event.status,
            items: [],
            error: event.errorMessage === undefined ? null : { message: event.errorMessage },
            startedAt: null,
            completedAt: null,
          },
        });
        this.handleTurnCompleted(event);
        return;
      case "item-started":
        this.projectLiveItem(event, "item/started");
        if (event.item.kind === "file-change") this.fileChangeTurns.set(event.item.id, event.turnId);
        this.handleItemStarted(event.item);
        return;
      case "item-completed":
        this.projectLiveItem(event, "item/completed");
        if (event.item.kind === "file-change") this.fileChangeTurns.set(event.item.id, event.turnId);
        this.handleItemCompleted(event.item);
        return;
      case "agent-message-delta":
        if (this.session.getTurn(event.turnId) !== undefined) {
          this.session.applyNotification("item/agentMessage/delta", {
            threadId: event.threadId,
            turnId: event.turnId,
            itemId: event.itemId,
            delta: event.delta,
          });
        }
        this.handleDelta(event.itemId, event.delta);
        return;
      case "token-usage":
        this.updateFooter({
          contextUsage: { usedTokens: event.usedTokens, totalTokens: event.totalTokens },
        });
        return;
      case "warning":
        this.recordAndRenderNotice("warning", { message: event.message });
        return;
      case "error":
        // The terminal `turn/completed (failed)` frame owns the red card; until it lands,
        // keep one amber line instead of duplicating the same failure in two places.
        this.recordAndRenderNotice("error", { error: { message: event.message }, willRetry: event.willRetry });
        return;
      case "thread-status":
        return;
      case "thread-compacted":
        this.recordAndRenderNotice("thread/compacted", { threadId: event.threadId, turnId: event.turnId });
        return;
      case "reasoning-summary-part-added":
        this.applyToSession("item/reasoning/summaryPartAdded", {
          threadId: event.threadId,
          turnId: event.turnId,
          itemId: event.itemId,
          summaryIndex: event.summaryIndex,
        });
        this.reasoningCards.get(event.itemId)?.partAdded(event.summaryIndex);
        return;
      case "reasoning-summary-delta":
        this.applyToSession("item/reasoning/summaryTextDelta", {
          threadId: event.threadId,
          turnId: event.turnId,
          itemId: event.itemId,
          summaryIndex: event.summaryIndex,
          delta: event.delta,
        });
        this.reasoningCards.get(event.itemId)?.summaryDelta(event.summaryIndex, event.delta);
        return;
      case "reasoning-text-delta":
        this.applyToSession("item/reasoning/textDelta", {
          threadId: event.threadId,
          turnId: event.turnId,
          itemId: event.itemId,
          contentIndex: event.contentIndex,
          delta: event.delta,
        });
        this.reasoningCards.get(event.itemId)?.rawDelta(event.delta);
        return;
      case "command-output-delta":
        this.applyToSession("item/commandExecution/outputDelta", {
          threadId: event.threadId,
          turnId: event.turnId,
          itemId: event.itemId,
          delta: event.delta,
        });
        this.commandCards.get(event.itemId)?.appendOutput(event.delta);
        return;
      case "file-change-patch-updated":
        this.applyToSession("item/fileChange/patchUpdated", {
          threadId: event.threadId,
          turnId: event.turnId,
          itemId: event.itemId,
          changes: event.changes,
        });
        this.fileChangeCards.get(event.itemId)?.setChanges(parseFileChanges(event.changes));
        return;
      case "turn-diff-updated":
        for (const [itemId, turnId] of this.fileChangeTurns) {
          if (turnId === event.turnId) this.fileChangeCards.get(itemId)?.applyTurnDiff(event.diff);
        }
        return;
      case "plan-updated":
        this.applyToSession("turn/plan/updated", {
          threadId: event.threadId,
          turnId: event.turnId,
          explanation: event.explanation,
          plan: event.plan,
        });
        this.handlePlanUpdated(event);
        return;
      case "approval-request":
        this.approvals.enqueue(event);
        this.notifyModalArrival("Codex TUI · 审批请求", "Agent 正在等待你的审批");
        return;
      case "user-request":
        this.approvals.enqueue(event);
        this.notifyModalArrival("Codex TUI · 提问", "Agent 正在等待你的回答");
        return;
      case "server-request-resolved":
        // The server already settled it: local cleanup only, never a duplicate reply.
        this.approvals.settleServerRequest(event.requestId, { localOnly: true });
        return;
      case "backend-exited":
        this.handleBackendExited(event.expected, event.code, event.signal);
        return;
    }
  }

  private handleTurnCompleted(event: Extract<BackendEvent, { type: "turn-completed" }>): void {
    if (!this.turns.noteCompleted(event.turnId)) return;
    // Fallback sweep: a turn transition may have withdrawn approvals the server can no
    // longer answer, so any request left for this turn is settled here.
    this.approvals.settleTurn(event.turnId);
    this.transient = null;
    this.activePlanTurnId = null;
    this.activePlanCard = undefined;
    this.updateFooter({
      activity: this.turns.activeTurnId === null ? "idle" : "running",
      transient: null,
      plan: null,
    });

    if (event.status === "interrupted") {
      for (const itemId of this.inProgressItems) this.agentCards.get(itemId)?.markInterrupted();
      this.inProgressItems.clear();
      this.stopSpinner();
      this.updateFooter({ activity: "idle", transient: null });
      this.queue.pause("interrupted");
      this.appendNotice("— Turn 已中断 —", dim);
    } else if (event.status === "failed") {
      this.inProgressItems.clear();
      this.stopSpinner();
      this.updateFooter({ activity: "idle", transient: null });
      this.queue.pause("failed");
      const details: string[] = [];
      if (event.errorDetails?.codexErrorInfo !== undefined) {
        details.push(`codexErrorInfo: ${event.errorDetails.codexErrorInfo}`);
      }
      if (event.errorDetails?.additionalDetails !== undefined) {
        details.push(`additionalDetails: ${event.errorDetails.additionalDetails}`);
      }
      const card = new TurnErrorCard({
        message: `Turn 失败 · ${event.errorMessage ?? "未知错误"}`,
        details,
        palette: this.palette,
        requestRender: () => this.requestRender(),
        onRetry: () => void this.retryFailedTurn(event.turnId, card),
        onRetriedActivate: () => this.revealRetriedTurn(event.turnId),
      });
      this.appendToTimeline(card);
    } else {
      this.inProgressItems.clear();
      if (this.turns.activeTurnId === null) this.stopSpinner();
      this.updateFooter({ activity: this.turns.activeTurnId === null ? "idle" : "running", transient: null });
      // Never overlap two starts: a still-in-flight `turn/start` waits for its own completion.
      if (this.queue.state === "running" && this.queue.size > 0 && !this.turns.isStarting) this.sendNextQueued();
    }
    this.pollRateLimits();
    // The second safe moment for a mount-window collapse check (spec §2.2): the Turn is
    // settled, so no streaming delta can be interleaved with a detachment here.
    if (this.currentLiveBlock?.turnId === event.turnId) this.currentLiveBlock.complete = true;
    this.collectMountedTurns();
  }

  private handleItemStarted(item: StreamItem): void {
    switch (item.kind) {
      case "user-message": {
        const clientId = item.clientId;
        if (clientId !== undefined) {
          const optimistic = this.pendingSteerCards.get(clientId);
          if (optimistic !== undefined) {
            optimistic.markSent();
            this.pendingSteerCards.delete(clientId);
            this.userItems.add(item.id);
            this.userMessageCards.set(item.id, optimistic);
            this.requestRender();
            return;
          }
        }
        if (this.userItems.has(item.id)) return;
        this.userItems.add(item.id);
        const card = new UserMessageCard(item.text, { palette: this.palette });
        this.registerCard(item.id, card);
        this.appendToTimeline(card);
        this.appendUserImageCards(item.id, item.images ?? []);
        return;
      }
      case "agent-message": {
        const card = this.ensureAgentCard(item.id);
        if (item.text !== "") card.setText(item.text);
        this.inProgressItems.add(item.id);
        return;
      }
      case "reasoning": {
        const card = this.ensureReasoningCard(item);
        card.setSummary(item.summary);
        card.setRaw(item.content);
        return;
      }
      case "command": {
        const card = this.ensureCommandCard(item);
        if (item.aggregatedOutput !== "") card.update({ aggregatedOutput: item.aggregatedOutput });
        return;
      }
      case "mcp": {
        this.ensureMcpCard(item);
        return;
      }
      case "web-search":
        this.ensureWebSearchCard(item).setResults(item.results);
        return;
      case "plan-text":
        this.ensurePlanTextCard(item).setText(item.text);
        return;
      case "file-change":
        this.ensureFileChangeCard(item).update({ changes: item.changes, status: item.status });
        return;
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
        this.inProgressItems.delete(item.id);
        return;
      case "reasoning":
        this.ensureReasoningCard(item).update({
          ...(item.summary.length === 0 ? {} : { summary: item.summary }),
          ...(item.content.length === 0 ? {} : { content: item.content }),
        });
        return;
      case "command": {
        const card = this.ensureCommandCard(item);
        card.update({
          status: item.status,
          exitCode: item.exitCode,
          durationMs: item.durationMs,
          // The completed frame is authoritative only when it actually carries output;
          // otherwise the streamed deltas stay visible (history replay truncates sometimes).
          ...(item.aggregatedOutput === "" ? {} : { aggregatedOutput: item.aggregatedOutput }),
        });
        return;
      }
      case "mcp":
        this.ensureMcpCard(item).update({
          status: item.status,
          durationMs: item.durationMs,
          resultText: item.resultText,
          images: item.images,
          errorMessage: item.errorMessage,
          arguments: item.arguments,
        });
        this.appendMcpImageCards(item);
        return;
      case "web-search":
        this.ensureWebSearchCard(item).setResults(item.results);
        return;
      case "plan-text":
        this.ensurePlanTextCard(item).setText(item.text);
        return;
      case "file-change": {
        const card = this.ensureFileChangeCard(item);
        // The completed payload is authoritative only when it actually repeats the changes;
        // a streamed `patchUpdated` may already hold the final patch.
        card.update({
          status: item.status,
          ...(item.changes.length === 0 ? {} : { changes: item.changes }),
        });
        return;
      }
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

  private ensureReasoningCard(item: Extract<StreamItem, { kind: "reasoning" }>): ReasoningCard {
    const existing = this.reasoningCards.get(item.id);
    if (existing !== undefined) return existing;
    const card = new ReasoningCard({ id: item.id, context: this.cardContext });
    this.registerCard(item.id, card);
    this.appendToTimeline(card);
    return card;
  }

  private ensureCommandCard(item: Extract<StreamItem, { kind: "command" }>): CommandCard {
    const existing = this.commandCards.get(item.id);
    if (existing !== undefined) return existing;
    const card = new CommandCard({
      id: item.id,
      context: this.cardContext,
      command: item.command,
      status: item.status,
      exitCode: item.exitCode,
      durationMs: item.durationMs,
    });
    this.registerCard(item.id, card);
    this.appendToTimeline(card);
    return card;
  }

  private ensureMcpCard(item: Extract<StreamItem, { kind: "mcp" }>): McpCard {
    const existing = this.mcpCards.get(item.id);
    if (existing !== undefined) return existing;
    const card = new McpCard({
      id: item.id,
      context: this.cardContext,
      server: item.server,
      tool: item.tool,
      arguments: item.arguments,
      status: item.status,
      durationMs: item.durationMs,
      resultText: item.resultText,
      images: item.images,
      errorMessage: item.errorMessage,
    });
    this.registerCard(item.id, card);
    this.appendToTimeline(card);
    return card;
  }

  private ensureWebSearchCard(item: Extract<StreamItem, { kind: "web-search" }>): WebSearchCard {
    const existing = this.webSearchCards.get(item.id);
    if (existing !== undefined) return existing;
    const card = new WebSearchCard({ id: item.id, context: this.cardContext, query: item.query, results: item.results });
    this.registerCard(item.id, card);
    this.appendToTimeline(card);
    return card;
  }

  private ensurePlanTextCard(item: Extract<StreamItem, { kind: "plan-text" }>): PlanTextCard {
    const existing = this.planTextCards.get(item.id);
    if (existing !== undefined) return existing;
    const card = new PlanTextCard({ id: item.id, context: this.cardContext, text: item.text });
    this.registerCard(item.id, card);
    this.appendToTimeline(card);
    return card;
  }

  private ensureFileChangeCard(item: Extract<StreamItem, { kind: "file-change" }>): FileChangeCard {
    const existing = this.fileChangeCards.get(item.id);
    if (existing !== undefined) return existing;
    const card = new FileChangeCard({
      id: item.id,
      context: this.cardContext,
      changes: item.changes,
      status: item.status,
    });
    this.registerCard(item.id, card);
    this.appendToTimeline(card);
    return card;
  }

  private handlePlanUpdated(event: Extract<BackendEvent, { type: "plan-updated" }>): void {
    const steps = parsePlanSteps(event.plan);
    if (this.activePlanTurnId !== event.turnId || this.activePlanCard === undefined) {
      const card = new PlanCard({ id: `plan-${event.turnId}`, context: this.cardContext });
      this.activePlanCard = card;
      this.activePlanTurnId = event.turnId;
      this.registerCard(`plan-${event.turnId}`, card);
      this.appendToTimeline(card);
    }
    this.activePlanCard.setPlan({ steps, explanation: event.explanation });

    const completed = steps.filter((step) => step.status === "completed").length;
    const current = steps.find((step) => step.status === "inProgress")?.step ?? null;
    this.updateFooter({ plan: { completed, total: steps.length, currentStep: current } });
  }

  private handleBackendExited(expected: boolean, code: number | null, signal: string | null): void {
    this.stopSpinner();
    this.inProgressItems.clear();
    this.turns.reset();
    this.transient = null;
    const reason = signal === null ? `code=${String(code)}` : `signal=${signal}`;
    this.appendNotice(
      expected ? "后端进程已退出" : `✗ 后端连接已断开（${reason}），会话已结束`,
      expected ? dim : this.palette.warn,
    );
    this.updateFooter({ activity: "idle", transient: null });
    this.requestShutdown(0, "backend-exited");
  }

  // ── connection / reconnect (#25) ──────────────────────────────────────────

  private connectionConnected(): boolean {
    return this.connection === undefined || this.connection.connectionState === "connected";
  }

  private connectionBannerState(): ConnectionBannerState {
    const status: ConnectionStatus = this.connection?.connectionStatus ?? {
      state: "connected",
      epoch: 1,
      attempt: 0,
      maxAttempts: 5,
    };
    return {
      state: status.state,
      attempt: status.attempt,
      maxAttempts: status.maxAttempts,
      ...(status.phase === undefined ? {} : { phase: status.phase }),
      ...(status.retryAtMs === undefined ? {} : { retryAtMs: status.retryAtMs }),
      ...(this.connection?.logDir === undefined ? {} : { logDir: this.connection.logDir }),
      snapshot: this.snapshotMode,
    };
  }

  private handleBannerAction(action: BannerAction): void {
    switch (action) {
      case "retry-now":
      case "reconnect":
        this.connection?.reconnectNow();
        this.flash("正在重新连接…");
        return;
      case "stop":
        this.connection?.stopReconnecting();
        this.flash("已停止自动重连，可随时手动重连");
        return;
      case "new-session":
        void this.startNewSession();
        return;
    }
  }

  private handleConnectionEvent(event: ConnectionEvent): void {
    if (this.shuttingDown) return;
    if (event.type !== "state") return;
    const { status, previous } = event;

    if (status.state === "reconnecting" && previous !== "reconnecting") {
      this.closePendingOnDisconnect();
    }
    if (status.state === "offline-error" && status.offlineReason === "exhausted") {
      this.notifyDesktop(
        "Codex TUI · 连接断开",
        "后台进程自动重连 5 次均未成功，请在终端中手动重连或检查日志。",
      );
    }
    if (status.state === "connected" && previous === "reconnecting") {
      // Drafts typed while disconnected are NEVER sent automatically (spec §4.1).
      if (this.queue.size > 0) this.queue.pause("reconnected");
      this.flash(
        this.queue.size > 0
          ? `连接已恢复 · ${String(this.queue.size)} 条消息待发送，需确认发送`
          : "连接已恢复",
      );
    }
    this.requestRender();
  }

  /** Enters `reconnecting`: close every modal locally, count them, explain in the timeline. */
  private closePendingOnDisconnect(): void {
    const closed = this.approvals.clear({ localOnly: true });
    if (closed > 0) {
      this.flash(`已关闭 ${String(closed)} 个未完成的审批/提问请求`);
      this.appendNotice(
        `⚠ 连接断开：${String(closed)} 个未完成的审批/提问已关闭，重连后由 Agent 按需重新发起`,
        dim,
      );
    }
    this.requestRender();
  }

  /** Disconnect drafts: the Editor and attachments stay usable, Enter only enqueues. */
  private enqueueOfflineDraft(text: string): void {
    const images = this.attachments.paths();
    this.queue.enqueue({ text, images });
    this.attachments.clear();
    this.requestRender();
    this.flash(`已加入待发队列（${String(this.queue.size)} 条），连接恢复后需确认发送`);
  }

  private handleReconnectCommand(): void {
    if (this.connection === undefined) {
      this.flash("当前连接正常");
      return;
    }
    if (this.connection.connectionState === "connected") {
      this.flash("当前连接正常");
      return;
    }
    this.connection.reconnectNow();
    this.flash("正在重新连接…");
  }

  private notifyModalArrival(title: string, body: string): void {
    if (this.approvals.activeDialog === undefined) return;
    if (!this.focusTracker.supported || this.focusTracker.focused !== false) return;
    this.notifyDesktop(title, body);
  }

  private notifyDesktop(title: string, body: string): void {
    this.notifier.notify(title, body);
  }

  /**
   * The restore half of a reconnect attempt (`reconnect-and-retry.md` §3). Throwing counts the
   * attempt as failed; thread-gone and writer-conflict are connection-level successes handled
   * locally (read-only snapshot / the existing fork-read-only-cancel triage).
   */
  private async restoreAfterReconnect(context: RestoreContext): Promise<void> {
    this.snapshotMode = false;
    this.turns.clearActive();
    this.stopSpinner();
    this.updateFooter({ activity: "idle", transient: null });
    const threadId = this.currentThread.threadId;
    if (threadId === "") return;
    // A read-only session stays read-only: only the paging refresh, never `thread/resume`
    // (`reconnect-and-retry.md` §2 "只读会话视图断连").
    if (this.readOnly) {
      await this.refreshReadOnlyHistory(context.backend, threadId);
      this.requestRender();
      return;
    }
    let resumeStatus: string | null = null;

    try {
      const info = await context.backend.resumeThread(threadId, {
        modelProvider: this.currentModelProvider(),
      });
      this.adoptThread(info, false);
      resumeStatus = info.threadStatus ?? null;
    } catch (error) {
      const kind = classifyReconnectFailure(error);
      if (kind === "writer-conflict") {
        this.showConflictDialog("active-writer", threadId, messageOf(error));
        return;
      }
      if (kind === "provider-mismatch") {
        this.showConflictDialog("provider-mismatch", threadId, messageOf(error));
        return;
      }
      if (kind === "thread-gone") {
        // Keep the local timeline as a scrollable/copyable read-only snapshot.
        this.snapshotMode = true;
        this.flash("原会话已不可恢复，本地记录保留为只读快照");
        this.appendNotice(
          "⚠ 原会话已不可恢复，当前时间线保留为只读快照 · 可点击「开启新会话」重新开始",
          this.palette.warn,
        );
        this.requestRender();
        return;
      }
      throw error;
    }

    await this.reconcileAfterReconnect(context.backend, threadId, resumeStatus);
  }

  /**
   * Authoritative reconciliation: converge local spinners, reconcile optimistic steer cards,
   * backfill the disconnect window's items and re-claim a still-running Turn (§3.2/§3.3).
   */
  /**
   * Read-only reconnect (`reconnect-and-retry.md` §2): page the newest two turns with
   * `thread/turns/list` and merge what the disconnect window produced. It never resumes the
   * thread, never claims a running Turn and never sends anything.
   */
  private async refreshReadOnlyHistory(backend: BackendClient, threadId: string): Promise<void> {
    const page = await backend.request("thread/turns/list", {
      threadId,
      limit: 2,
      sortDirection: "desc",
      itemsView: "full",
    });
    const serverTurns = asArray(asRecord(page)?.data) ?? [];
    let changed = false;

    for (const rawTurn of [...serverTurns].reverse()) {
      const turnId = asString(asRecord(rawTurn)?.id);
      if (turnId === undefined) continue;
      if (this.session.getTurn(turnId) === undefined) changed = true;
      this.ensureSessionTurn(threadId, rawTurn);
    }
    for (const rawTurn of serverTurns) {
      const turn = asRecord(rawTurn);
      const turnId = asString(turn?.id);
      if (turnId === undefined) continue;
      for (const rawItem of asArray(turn?.items) ?? []) {
        const itemId = asString(asRecord(rawItem)?.id);
        if (itemId === undefined) continue;
        const known = this.session.getTurn(turnId)?.items.some((item) => item.id === itemId) ?? false;
        if (known) continue;
        try {
          this.session.applyNotification("item/completed", { threadId, turnId, item: rawItem });
        } catch {
          // A malformed item must not fail the whole refresh attempt.
          backend.log(`# reconnect: skipped malformed refresh item in ${turnId}`);
          continue;
        }
        changed = true;
      }
    }
    if (changed) this.historyTimeline?.refresh();
  }

  private async reconcileAfterReconnect(
    backend: BackendClient,
    threadId: string,
    threadStatus: string | null,
  ): Promise<void> {
    // `reconnect-and-retry.md` §3.2: the authoritative status rides on the resume reply, so
    // reconciliation costs one paging RPC and never an extra `thread/read` (C1).
    const page = await backend.request("thread/turns/list", {
      threadId,
      limit: 2,
      sortDirection: "desc",
      itemsView: "full",
    });
    const serverTurns = asArray(asRecord(page)?.data) ?? [];

    const plan = planReconciliation({
      localTurns: this.session.turns.map((turn) => ({
        id: turn.id,
        items: turn.items.map((item) => ({
          id: item.id,
          inProgress: this.isLocalItemInProgress(item),
        })),
      })),
      serverTurns,
      threadStatus,
      // Only cards still showing `发送中`: a confirmed steer is waiting for its server echo,
      // not for re-confirmation.
      pendingSteerClientIds: [...this.pendingSteerCards.entries()]
        .filter(([, card]) => card.isSending)
        .map(([clientId]) => clientId),
    });

    // 1. Steer cards first: a promoted card claims the server item id, so the backfill below
    //    cannot append a duplicate user message for it.
    for (const match of plan.steerMatched) {
      const card = this.pendingSteerCards.get(match.clientId);
      if (card === undefined) continue;
      card.markSent();
      this.userItems.add(match.itemId);
      this.registerCard(match.itemId, card);
      this.pendingSteerCards.delete(match.clientId);
      this.pendingSteerInputs.delete(match.clientId);
    }
    for (const clientId of plan.steerMissing) {
      const card = this.pendingSteerCards.get(clientId);
      if (card === undefined || !card.isSending) continue;
      card.markUndelivered();
      this.pendingSteerCards.delete(clientId);
      this.undeliveredSteerCards.set(clientId, card);
    }

    // 2. Converge every spinner the server did not confirm as `inProgress`.
    for (const itemId of plan.interruptedItemIds) this.markItemDisconnectedInterrupted(itemId);

    // 3. Backfill the disconnect window in original order (no duplicates, no reordering).
    for (const rawTurn of [...serverTurns].reverse()) {
      this.ensureSessionTurn(threadId, rawTurn);
    }
    for (const entry of plan.backfill) {
      for (const rawItem of entry.items) {
        try {
          this.session.applyNotification("item/completed", { threadId, turnId: entry.turnId, item: rawItem });
        } catch {
          // A malformed item must not fail the whole reconnection attempt.
          this.options.backend.log(`# reconnect: skipped malformed backfill item in ${entry.turnId}`);
        }
        const streamItem = mapItem(rawItem);
        if (streamItem !== undefined) {
          this.handleItemStarted(streamItem);
          this.handleItemCompleted(streamItem);
        }
      }
    }
    for (const rawTurn of serverTurns) {
      const turn = asRecord(rawTurn);
      const turnId = asString(turn?.id);
      if (turnId === undefined || asString(turn?.status) === "inProgress") continue;
      if (this.session.getTurn(turnId) === undefined) continue;
      this.session.applyNotification("turn/completed", { threadId, turn });
    }

    // 4. Re-claim an actually running Turn, or close it out with the dim divider.
    if (plan.activeTurnId !== null) {
      this.turns.noteStarted(plan.activeTurnId);
      this.startSpinner();
      this.updateFooter({ activity: "running", transient: null });
    } else {
      this.turns.clearActive();
      this.stopSpinner();
      this.updateFooter({ activity: "idle", transient: null });
      this.appendNotice("── 连接曾中断，已自动重连并恢复会话 ──", dim);
    }
    this.requestRender();
  }

  private isLocalItemInProgress(item: SessionItem): boolean {
    if (item.kind === "agentMessage") return this.inProgressItems.has(item.id);
    if (item.kind === "commandExecution" || item.kind === "fileChange" || item.kind === "mcpToolCall") {
      return item.status === "inProgress";
    }
    return false;
  }

  private markItemDisconnectedInterrupted(itemId: string): void {
    this.inProgressItems.delete(itemId);
    this.agentCards.get(itemId)?.markInterrupted("disconnect");
    this.commandCards.get(itemId)?.markInterrupted("disconnect");
    this.mcpCards.get(itemId)?.markInterrupted("disconnect");
  }

  /** Adds a server turn the client never knew about (only possible in the disconnect window). */
  private ensureSessionTurn(threadId: string, rawTurn: unknown): void {
    const turn = asRecord(rawTurn);
    const turnId = asString(turn?.id);
    if (turnId === undefined || this.session.getTurn(turnId) !== undefined) return;
    this.session.applyNotification("turn/started", {
      threadId,
      turn: {
        id: turnId,
        status: "inProgress",
        items: [],
        error: null,
        startedAt: turn?.startedAt ?? null,
        completedAt: null,
      },
    });
  }

  /** `[重试]` / `/retry`: one new `turn/start`, original input, new client message id. */
  private async retryFailedTurn(turnId: string, card?: TurnErrorCard): Promise<void> {
    if (this.readOnly) {
      this.flash("只读模式不可发送消息（可输入 /resume 切换或 /fork 分叉）");
      return;
    }
    if (!this.connectionConnected()) {
      this.flash("连接断开中，请等待重连成功后再重试");
      return;
    }
    if (this.turns.isRunning || this.turns.isStarting) {
      this.flash("当前有 Turn 正在运行，请先中断或等待完成");
      return;
    }
    const input = retryInputForTurn(this.session.turns, turnId, { requireFailed: true });
    if (input === undefined) {
      this.flash("该失败 Turn 没有可重试的输入");
      return;
    }
    await this.startTurn(input.text, {
      images: input.images,
      clientUserMessageId: randomUUID(),
      onStarted: (newTurnId) => {
        this.retriedTurns.set(turnId, newTurnId);
        card?.markRetried();
        this.flash("已重试，新的 Turn 已追加到时间线末尾");
      },
    });
  }

  private handleRetryCommand(): void {
    const target = latestFailedTurn(this.session.turns);
    if (target === undefined) {
      this.flash("没有可重试的失败 Turn");
      return;
    }
    void this.retryFailedTurn(target.id);
  }

  /** Second click on a locked `已重试 →` card: locate the Turn instead of resending. */
  private revealRetriedTurn(originalTurnId: string): void {
    const newTurnId = this.retriedTurns.get(originalTurnId);
    if (newTurnId === undefined) return;
    const turn = this.session.getTurn(newTurnId);
    const firstItem = turn?.items[0];
    if (firstItem === undefined || !this.revealItem(firstItem.id)) {
      this.forceFollowToEnd("scroll-to-latest");
      this.flash("已定位到重试产生的 Turn");
      return;
    }
    this.flash("已定位到重试产生的 Turn");
  }

  /** `[重新发送]` on an undelivered steer card: normal steer-or-start semantics, then gone. */
  private resendUndeliveredSteer(clientId: string): void {
    const input = this.pendingSteerInputs.get(clientId);
    const card = this.pendingSteerCards.get(clientId) ?? this.undeliveredSteerCards.get(clientId);
    if (input === undefined || card === undefined) return;
    if (this.readOnly) {
      this.flash("只读模式不可发送消息");
      return;
    }
    if (!this.connectionConnected()) {
      this.flash("连接断开中，请等待重连成功后再发送");
      return;
    }
    this.pendingSteerCards.delete(clientId);
    this.undeliveredSteerCards.delete(clientId);
    this.pendingSteerInputs.delete(clientId);
    this.removeTimelineItem(card);

    const expectedTurnId = this.turns.activeTurnId;
    if (expectedTurnId === null) {
      void this.startTurn(input.text, { images: input.images, clientUserMessageId: randomUUID() });
      return;
    }

    const nextClientId = randomUUID();
    const nextCard = new UserMessageCard(input.text, {
      roleLabel: "你",
      palette: this.palette,
      steer: true,
      sending: true,
      onResend: () => this.resendUndeliveredSteer(nextClientId),
    });
    this.pendingSteerCards.set(nextClientId, nextCard);
    this.pendingSteerInputs.set(nextClientId, input);
    this.appendToTimeline(nextCard);
    void this.sendSteer(
      { expectedTurnId, clientUserMessageId: nextClientId, input: buildUserInput(input.text, input.images) },
      nextCard,
      input.text,
      true,
    );
  }

  // ── timeline ──────────────────────────────────────────────────────────────

  private ensureAgentCard(itemId: string): AssistantMarkdownCard {
    const existing = this.agentCards.get(itemId);
    if (existing) return existing;

    // Every prose slice of one message needs its own Markdown; the theme callbacks stay
    // bound to the live palette, so a `/theme` switch reaches slices made later too.
    const makeMarkdown = (): Markdown =>
      new Markdown(
        "",
        2,
        0,
        this.themeManager.markdownTheme({ highlightCode: createHighlightCode(this.themeManager.theme) }),
      );
    const card = new AssistantMarkdownCard({
      markdown: makeMarkdown(),
      requestRender: () => this.requestRender(),
      mermaid: {
        context: this.cardContext,
        createMarkdown: makeMarkdown,
        engine: this.mermaidEngine,
        idPrefix: itemId,
      },
    });
    this.registerCard(itemId, card);
    this.appendToTimeline(card);
    return card;
  }

  /** One ImageCard per `localImage` path echoed in a user message (deduped by item id). */
  private appendUserImageCards(itemId: string, paths: readonly string[]): void {
    paths.forEach((path, index) => {
      const id = `${itemId}:image:${String(index)}`;
      if (this.imageCards.has(id)) return;
      this.imageCards.add(id);
      this.appendToTimeline(this.createImageCard(id, { kind: "file", path }));
    });
  }

  /**
   * One ImageCard per inline image payload in an MCP tool result. A re-sent result can replace
   * the payload at the same index, so the card is keyed by index *and* its bytes: a changed
   * payload replaces the image in place instead of leaving the stale one (D5). Indices the new
   * result no longer has are detached.
   */
  private appendMcpImageCards(item: Extract<StreamItem, { kind: "mcp" }>): void {
    const ids = new Set<string>();
    item.images.forEach((image, index) => {
      const id = `${item.id}:image:${String(index)}`;
      ids.add(id);
      const extension = image.mimeType === "image/jpeg" ? "jpg" : "png";
      const filename = `${item.server}-${item.tool}-${String(index + 1)}.${extension}`;
      const source: ImageSource = { kind: "inline", data: image.data, mimeType: image.mimeType, filename };
      const fingerprint = `${image.mimeType}|${String(image.data.length)}|${shortHash(image.data)}`;
      const existing = this.imageCardById.get(id);
      if (existing !== undefined) {
        if (this.mcpImageFingerprints.get(id) === fingerprint) return;
        this.mcpImageFingerprints.set(id, fingerprint);
        existing.setSource(source);
        return;
      }
      this.mcpImageFingerprints.set(id, fingerprint);
      this.imageCards.add(id);
      this.appendToTimeline(this.createImageCard(id, source));
    });

    // A shorter re-send means those images no longer exist: detach their cards.
    for (const [id, card] of this.imageCardById) {
      if (!id.startsWith(`${item.id}:image:`) || ids.has(id)) continue;
      this.imageCards.delete(id);
      this.mcpImageFingerprints.delete(id);
      this.imageCardById.delete(id);
      this.removeTimelineItem(card);
    }
  }

  private createImageCard(id: string, source: ImageSource): ImageCard {
    const card: ImageCard = new ImageCard({
      id,
      context: this.cardContext,
      source,
      openViewer: (viewer) => this.openImageViewer(viewer),
      openOriginal: (path) => this.openOriginalImage(path),
      ...(this.forceImageFallback ? { forceFallback: true } : {}),
    });
    this.registerCard(id, card);
    return card;
  }

  private appendNotice(
    text: string,
    style: (value: string) => string,
    action?: { readonly label: string; readonly onClick: () => void },
  ): void {
    this.appendToTimeline(
      new NoticeCard(text, {
        style,
        palette: this.palette,
        ...(action === undefined ? {} : { action }),
      }),
    );
  }

  /** `[分叉为新会话]`: the legacy session is unpaginatable, so continue in a fork. */
  private forkEntry(): { readonly label: string; readonly onClick: () => void } {
    return {
      label: "[分叉为新会话]",
      onClick: () => {
        void this.forkCurrentSession();
      },
    };
  }

  /** Appends with the 1 blank line the timeline spec asks for between items. */
  private appendToTimeline(component: Component): void {
    const block = this.currentTimelineBlock();
    const hasContent = this.timeline.children.length > 1 || this.liveTurnBlocks.some((entry) => entry.components.length > 0);
    if (hasContent) {
      const spacer = new Spacer(1);
      this.timeline.addChild(spacer);
      block.components.push(spacer);
    }
    this.timeline.addChild(component);
    block.components.push(component);
    this.requestRender();
  }

  /** Removes a component plus the blank line `appendToTimeline` inserted before it. */
  private removeTimelineItem(component: Component): void {
    const index = this.timeline.children.indexOf(component);
    if (index < 0) return;
    const previous = index > 0 ? this.timeline.children[index - 1] : undefined;
    if (previous instanceof Spacer) {
      this.timeline.removeChild(previous);
      this.dropFromLiveBlocks(previous);
    }
    this.timeline.removeChild(component);
    this.dropFromLiveBlocks(component);
    this.requestRender();
  }

  // ── mount window (performance-and-windowing.md §2) ────────────────────────

  /**
   * The Turn block the next appended card belongs to. A Turn block is the unit the mount
   * window evicts: detaching a whole Turn is what keeps the timeline top meaning "older
   * complete Turns were collapsed", never a half Turn.
   */
  private currentTimelineBlock(): LiveTurnBlock {
    if (this.currentLiveBlock !== undefined) return this.currentLiveBlock;
    const block: LiveTurnBlock = { turnId: "", components: [], complete: false };
    this.liveTurnBlocks.push(block);
    this.currentLiveBlock = block;
    return block;
  }

  /** `turn/start` accepted or `turn/started` arrived: later appends belong to this Turn. */
  private beginLiveTurnBlock(turnId: string): void {
    const current = this.currentLiveBlock;
    if (current?.turnId === turnId) return;
    if (current !== undefined) current.complete = true;
    const block: LiveTurnBlock = { turnId, components: [], complete: false };
    this.liveTurnBlocks.push(block);
    this.currentLiveBlock = block;
  }

  private dropFromLiveBlocks(component: Component): void {
    for (const block of this.liveTurnBlocks) {
      const index = block.components.indexOf(component);
      if (index >= 0) {
        block.components.splice(index, 1);
        return;
      }
    }
  }

  /**
   * The scroll surface used by every anchor transaction, with a `settleLayout` that
   * re-measures the document first: `ScrollView.scrollTo` clamps to the height known from
   * the last layout, so a compensation that grew the timeline would otherwise be clamped
   * away and the reader would jump.
   */
  private scrollPort(): ScrollPortLike {
    const app = this;
    return {
      get scrollTop() {
        return app.scroll.scrollTop;
      },
      scrollTo(position, options) {
        app.scroll.scrollTo(position, options);
      },
      settleLayout() {
        const width = app.documentWidth();
        app.scroll.updateLayout(app.documentLineCount(width), Math.max(1, app.scroll.viewportHeight), () =>
          app.requestRender(),
        );
      },
    };
  }

  private documentWidth(): number {
    return this.scroll.getContentWidth(Math.max(1, this.options.terminal.columns));
  }

  private documentLineCount(width = this.documentWidth()): number {
    return this.timeline.render(width).length;
  }

  /**
   * The single write gate for every item-card registry (J3). Creation, eviction and teardown
   * used to keep ten parallel maps in sync by hand; now they all funnel through here, and a
   * new card kind only needs one `instanceof` branch.
   */
  private registerCard<T extends Component>(itemId: string, card: T): T {
    if (card instanceof CommandCard) this.commandCards.set(itemId, card);
    else if (card instanceof ReasoningCard) this.reasoningCards.set(itemId, card);
    else if (card instanceof McpCard) this.mcpCards.set(itemId, card);
    else if (card instanceof WebSearchCard) this.webSearchCards.set(itemId, card);
    else if (card instanceof PlanTextCard) this.planTextCards.set(itemId, card);
    else if (card instanceof FileChangeCard) this.fileChangeCards.set(itemId, card);
    else if (card instanceof UserMessageCard) this.userMessageCards.set(itemId, card);
    else if (card instanceof AssistantMarkdownCard) this.agentCards.set(itemId, card);
    else if (card instanceof ImageCard) {
      this.imageCards.add(itemId);
      this.imageCardById.set(itemId, card);
      return card;
    }
    if (card instanceof BaseCard) this.structuredCards.set(itemId, card);
    return card;
  }

  /** Drops every registry entry an item owns, including its image-card ids (J3). */
  private forgetCard(itemId: string): void {
    this.structuredCards.delete(itemId);
    this.userMessageCards.delete(itemId);
    this.agentCards.delete(itemId);
    this.commandCards.delete(itemId);
    this.reasoningCards.delete(itemId);
    this.mcpCards.delete(itemId);
    this.webSearchCards.delete(itemId);
    this.planTextCards.delete(itemId);
    this.fileChangeCards.delete(itemId);
    this.fileChangeTurns.delete(itemId);
    const imagePrefix = `${itemId}:image:`;
    for (const id of [...this.imageCards]) {
      if (!id.startsWith(imagePrefix)) continue;
      this.imageCards.delete(id);
      this.mcpImageFingerprints.delete(id);
      this.imageCardById.delete(id);
    }
  }

  /** `/resume` teardown: every registry empties together (J3). */
  private forgetAllCards(): void {
    this.structuredCards.clear();
    this.userMessageCards.clear();
    this.agentCards.clear();
    this.commandCards.clear();
    this.reasoningCards.clear();
    this.mcpCards.clear();
    this.webSearchCards.clear();
    this.planTextCards.clear();
    this.fileChangeCards.clear();
    this.fileChangeTurns.clear();
    this.imageCards.clear();
    this.imageCardById.clear();
    this.mcpImageFingerprints.clear();
  }

  /** Component → stable item id, for pin/selection accounting and eviction cleanup. */
  private componentItemIds(): Map<Component, string> {
    const map = new Map<Component, string>();
    for (const [id, card] of this.structuredCards) map.set(card, id);
    for (const [id, card] of this.userMessageCards) map.set(card, id);
    for (const [id, card] of this.agentCards) map.set(card, id);
    return map;
  }

  private liveMountSnapshots(width: number): readonly MountedTurn[] {
    const ids = this.componentItemIds();
    let row = this.evictionPlaceholder.render(width).length;
    const snapshots: MountedTurn[] = [];
    for (const block of this.liveTurnBlocks) {
      let height = 0;
      let cards = 0;
      const itemIds: string[] = [];
      for (const component of block.components) {
        height += component.render(width).length;
        if (!(component instanceof Spacer)) cards += 1;
        const id = ids.get(component);
        if (id !== undefined) itemIds.push(id);
      }
      snapshots.push({
        turnId: block.turnId,
        top: row,
        height,
        cards,
        complete: block.complete && block.turnId !== "",
        itemIds,
      });
      row += height;
    }
    return snapshots;
  }

  private evictedTurnCount(): number {
    return this.historyTimeline === undefined
      ? this.liveEvictedTurnIds.length
      : this.historyTimeline.evictedCount;
  }

  private updateEvictionPlaceholder(): void {
    this.evictionPlaceholder.setCount(this.evictedTurnCount());
  }

  private historyPlaceholderRows(width: number): number {
    return this.evictionPlaceholder.render(width).length;
  }

  /**
   * The safe-moment mount-window check (`performance-and-windowing.md` §2.2). Called after an
   * upward page insert and after a `turn/completed` settles — never from a streaming delta or
   * a text-selection drag.
   */
  private collectMountedTurns(): void {
    if (this.shuttingDown || this.switchingSession) return;
    const width = this.documentWidth();
    const placeholderRows = this.historyPlaceholderRows(width);
    const snapshots =
      this.historyTimeline === undefined
        ? this.liveMountSnapshots(width)
        : this.historyTimeline.mountSnapshots(width).map((snapshot) => ({ ...snapshot, top: snapshot.top + placeholderRows }));
    if (snapshots.length === 0) return;

    // `scrollTop` is only refreshed during layout, and a burst of streaming events can run
    // many turns ahead of the last frame. While the view is stuck to the end the effective
    // viewport is the document bottom, which is exactly when "everything above the guard"
    // is safe to collapse (spec §2.2).
    const documentLines = this.documentLineCount(width);
    const viewportHeight = Math.max(1, this.scroll.viewportHeight);
    const followingEnd = this.scroll.isFollowingEnd;
    const scrollTop = followingEnd
      ? Math.max(0, documentLines - viewportHeight)
      : this.scroll.scrollTop;

    const turnIds = planEviction({
      turns: snapshots,
      stats: mountStats(snapshots),
      activeTurnId: this.turns.activeTurnId,
      scrollTop,
      followingEnd,
      viewportHeight,
      documentLines,
    });
    if (turnIds.length === 0) return;
    this.evictMountedTurns(turnIds);
  }

  /** Detaches the planned Turns and compensates the reader by the exact removed row count. */
  private evictMountedTurns(turnIds: readonly string[]): void {
    const width = this.documentWidth();
    const before = this.documentLineCount(width);
    let removedItemIds: readonly string[] = [];

    runAnchoredChange({
      scroll: this.scrollPort(),
      followingEnd: this.scroll.isFollowingEnd,
      change: () => topDeltaChange(this.documentLineCount(width) - before),
      mutate: () => {
        if (this.historyTimeline === undefined) {
          removedItemIds = this.evictLiveTurns(turnIds, width).itemIds;
        } else {
          const snapshots = this.historyTimeline.mountSnapshots(width);
          removedItemIds = snapshots
            .filter((snapshot) => turnIds.includes(snapshot.turnId))
            .flatMap((snapshot) => snapshot.itemIds ?? []);
          this.historyTimeline.evictTurns(turnIds);
        }
        // The evicted region can only be re-fetched through the cursor the session had when
        // the collapse happened; the data layer normally still holds the turns.
        this.evictedCursor = this.session.nextCursor;
        this.updateEvictionPlaceholder();
      },
    });

    // `selectedId` must never point at a detached card (`keybindings-and-commands.md` §2.2).
    if (this.cardContext.selectedId !== null && removedItemIds.includes(this.cardContext.selectedId)) {
      this.cardContext.selectedId = null;
    }
    this.requestRender();
  }

  /** Detaches whole Turn blocks from the live document; data-layer objects stay in the store. */
  private evictLiveTurns(
    turnIds: readonly string[],
    width: number,
  ): { readonly removed: number; readonly evicted: number; readonly itemIds: readonly string[] } {
    const targets = new Set(turnIds);
    const ids = this.componentItemIds();
    const removedIds: string[] = [];
    let removed = 0;
    let evicted = 0;
    const keep: LiveTurnBlock[] = [];

    for (const block of this.liveTurnBlocks) {
      if (block.turnId === "" || !targets.has(block.turnId)) {
        keep.push(block);
        continue;
      }
      evicted += 1;
      this.liveEvictedTurnIds.push(block.turnId);
      for (const component of block.components) {
        removed += component.render(width).length;
        const id = ids.get(component);
        if (id !== undefined) removedIds.push(id);
        this.timeline.removeChild(component);
      }
    }
    this.liveTurnBlocks = keep;
    if (this.currentLiveBlock !== undefined && targets.has(this.currentLiveBlock.turnId)) {
      this.currentLiveBlock = undefined;
    }

    // Drop the app-level references too: keeping the card objects alive would keep their
    // render caches (the actual memory) alive as well, defeating the collapse.
    for (const id of removedIds) this.forgetCard(id);
    return { removed, evicted, itemIds: removedIds };
  }

  /**
   * Placeholder click / `codex.expand-collapsed-history`: rebuild the 20 Turns adjacent to
   * the collapsed region from the data layer, update the placeholder count and keep the
   * viewport on the same content (`scrollTopBefore + addedLines`, `disableFollow: true`).
   */
  private expandCollapsedHistory(): void {
    if (this.evictedTurnCount() === 0) {
      this.flash("没有已收拢的历史");
      return;
    }
    const width = this.documentWidth();
    const before = this.documentLineCount(width);
    let expanded = 0;

    runAnchoredChange({
      scroll: this.scrollPort(),
      followingEnd: this.scroll.isFollowingEnd,
      change: () => topDeltaChange(this.documentLineCount(width) - before),
      mutate: () => {
        expanded = this.expandAdjacentBatch(MOUNT_LIMITS.expandTurns);
        this.updateEvictionPlaceholder();
      },
    });

    if (expanded > 0) this.flash(`已重新展开 ${String(expanded)} 个较早的 Turn`);
    this.requestRender();
  }

  /** Re-expands the newest evicted batch; returns the number of Turns that came back. */
  private expandAdjacentBatch(count: number): number {
    if (this.historyTimeline !== undefined) return this.historyTimeline.expandAdjacent(count).turnIds.length;
    return this.expandLiveAdjacent(count);
  }

  private historyImageActions(): HistoryImageActions {
    return {
      openImageViewer: (source) => this.openImageViewer(source),
      openOriginalImage: (path) => this.openOriginalImage(path),
      forceImageFallback: this.forceImageFallback,
    };
  }

  private expandLiveAdjacent(count: number): number {
    const take = this.liveEvictedTurnIds.slice(Math.max(0, this.liveEvictedTurnIds.length - Math.max(0, Math.floor(count))));
    if (take.length === 0) return 0;
    const rebuilt: LiveTurnBlock[] = [];
    const components: Component[] = [];
    const actions = this.historyImageActions();
    for (const turnId of take) {
      const turn = this.session.getTurn(turnId);
      if (turn === undefined) continue;
      const block: LiveTurnBlock = { turnId, components: [], complete: true };
      for (const item of turn.items) {
        const views = createHistoryItemViews(turn, item, this.cardContext, actions);
        const primary = views[0];
        // Register the rebuilt card so `/search-full` + `revealItem` can locate it again.
        if (primary !== undefined) this.registerCard(item.id, primary);
        for (const view of views) {
          if (block.components.length > 0) block.components.push(new Spacer(1));
          block.components.push(view);
        }
      }
      components.push(...block.components);
      rebuilt.push(block);
    }
    this.liveEvictedTurnIds = this.liveEvictedTurnIds.slice(0, this.liveEvictedTurnIds.length - take.length);
    if (rebuilt.length === 0) return 0;

    // Restored Turns go directly below the placeholder (or the pre-Turn notice block) and
    // above the previously mounted blocks, preserving document order.
    const anchorChild = this.liveTurnBlocks.find((block) => block.components.length > 0)?.components[0];
    const insertAt = anchorChild === undefined ? this.timeline.children.length : this.timeline.children.indexOf(anchorChild);
    this.timeline.children.splice(insertAt, 0, ...components);
    this.liveTurnBlocks = [...rebuilt, ...this.liveTurnBlocks];
    if (this.currentLiveBlock === undefined) this.currentLiveBlock = this.liveTurnBlocks.at(-1);
    return rebuilt.length;
  }

  /** Whether a Turn's cards are currently detached by the mount window. */
  private isTurnEvicted(turnId: string): boolean {
    return this.historyTimeline === undefined
      ? this.liveEvictedTurnIds.includes(turnId)
      : this.historyTimeline.evictedTurnIds().includes(turnId);
  }

  /**
   * `/search-full` contract (`search-and-export.md` §1.2): a hit inside a collapsed region
   * re-expands the containing batch before the pin + scroll, so the hit has a mounted card.
   */
  private ensureTurnMounted(turnId: string): boolean {
    let guard = 0;
    while (this.isTurnEvicted(turnId) && guard < 500) {
      const expanded = this.expandAdjacentBatch(MOUNT_LIMITS.expandTurns);
      if (expanded === 0) break;
      guard += 1;
    }
    this.updateEvictionPlaceholder();
    return !this.isTurnEvicted(turnId);
  }

  /**
   * The only road to a forced re-attach to the bottom
   * (`performance-and-windowing.md` §3.2). Any other height change goes through
   * `runAnchoredChange` / native `follow: "end"` and keeps the reader's position — in
   * particular a mid-Turn steer and reconnect reconciliation never pass through here.
   */
  private forceFollowToEnd(reason: ForceFollowReason): void {
    if (!shouldForceFollow(reason)) return;
    this.scroll.scrollToEnd();
  }

  /** Card pin toggles: same transaction, with card granularity for the anchor. */
  private runCardAnchoredChange<T>(mutate: () => T): T {
    const width = this.documentWidth();
    return runAnchoredChange({
      scroll: this.scrollPort(),
      followingEnd: this.scroll.isFollowingEnd,
      change: { kind: "card-height-change" },
      cardsBefore: () => this.documentCardSpans(width),
      cardsAfter: () => this.documentCardSpans(width),
      mutate,
    });
  }

  /**
   * Density / `card_style` switch: a global reflow. The first visible non-placeholder card's
   * stable `itemId` plus its in-card offset is captured before the switch and restored by its
   * new row afterwards, with `disableFollow` so the reader stays where they were.
   */
  private runRelayout<T>(mutate: () => T): T {
    const width = this.documentWidth();
    return runAnchoredChange({
      scroll: this.scrollPort(),
      followingEnd: this.scroll.isFollowingEnd,
      change: { kind: "relayout" },
      cardsBefore: () => this.documentCardSpans(width),
      cardsAfter: () => this.documentCardSpans(width),
      mutate,
    });
  }

  /** Stable card spans in document order, for anchor capture/restore. */
  private documentCardSpans(width: number): readonly CardSpan[] {
    if (this.historyTimeline !== undefined) {
      const offset = this.historyPlaceholderRows(width);
      return this.historyTimeline.cardSpans(width).map((span) => ({ ...span, top: span.top + offset }));
    }
    const ids = this.componentItemIds();
    return accumulateCardSpans(
      this.timeline.children.map((component) => {
        const itemId = ids.get(component);
        return itemId === undefined ? { component } : { component, itemId };
      }),
      width,
    );
  }

  private async startTurn(
    text: string,
    options: {
      clientUserMessageId?: string;
      card?: UserMessageCard;
      queueItem?: QueuedInput;
      /** Called once the new Turn is accepted (used to lock a retry button). */
      onStarted?: (turnId: string) => void;
      /** Queue items already carry their own attachment paths. */
      images?: readonly string[];
      /** Chip attachments of this message: removed only after the backend confirms the send. */
      attachments?: readonly ImageAttachment[];
    } = {},
  ): Promise<boolean> {
    const images = options.images ?? options.attachments?.map((attachment) => attachment.path) ?? [];
    this.turns.beginStart();
    this.updateFooter({ activity: "running", transient: null });
    this.startSpinner();

    try {
      const { turnId } = await this.options.backend.startTurn({
        text,
        ...(images.length === 0 ? {} : { input: buildUserInput(text, images) }),
        ...(options.clientUserMessageId === undefined ? {} : { clientUserMessageId: options.clientUserMessageId }),
        ...(this.modelOverride === undefined ? {} : { model: this.modelOverride }),
      });
      this.turns.endStart();
      this.noteTurnStarted(turnId);
      options.onStarted?.(turnId);
      options.card?.markSent();
      this.clearSentAttachments(options.attachments);
      // Whitelist 1: the user submitted a normal new Turn.
      this.forceFollowToEnd("user-turn-start");
      return true;
    } catch (error) {
      this.turns.endStart();
      this.stopSpinner();
      this.updateFooter({ activity: "idle" });
      if (options.card !== undefined && options.clientUserMessageId !== undefined) {
        this.withdrawSteerCard(options.clientUserMessageId, options.card);
      }
      if (options.queueItem !== undefined) {
        this.queue.unshift(options.queueItem);
        this.queue.pause("send-failed");
        this.requestRender();
        this.flash(`待发消息发送失败：${messageOf(error)}`);
        return false;
      }
      this.restoreDraft(text);
      this.appendNotice(`✗ 发送失败：${messageOf(error)}`, this.palette.error);
      return false;
    }
  }

  private noteTurnStarted(turnId: string): void {
    if (this.shuttingDown) return;
    this.turns.noteStarted(turnId);
    // New Turn boundary for the mount window: everything appended from here belongs to it.
    this.beginLiveTurnBlock(turnId);
    this.updateFooter({ activity: "running", transient: null });
    this.startSpinner();
  }

  /** `turn/steer` for a running Turn; the source of truth for optimistic reconciliation. */
  private steer(text: string): void {
    if (this.readOnly) {
      this.flash("只读模式不可发送消息（可输入 /resume 切换或 /fork 分叉）");
      return;
    }
    const expectedTurnId = this.turns.activeTurnId;
    if (expectedTurnId === null) {
      void this.startTurn(text);
      return;
    }

    const clientUserMessageId = randomUUID();
    const attachments = [...this.attachments.attachments];
    const images = attachments.map((attachment) => attachment.path);
    const card = new UserMessageCard(text, {
      roleLabel: "你",
      palette: this.palette,
      steer: true,
      sending: true,
      onResend: () => this.resendUndeliveredSteer(clientUserMessageId),
    });
    this.pendingSteerCards.set(clientUserMessageId, card);
    this.pendingSteerInputs.set(clientUserMessageId, { text, images });
    this.appendToTimeline(card);

    void this.sendSteer(
      { expectedTurnId, clientUserMessageId, input: buildUserInput(text, images) },
      card,
      text,
      true,
      attachments,
    );
  }

  /** One `turn/steer` attempt; a stale `expectedTurnId` is retried exactly once. */
  private async sendSteer(
    params: SteerTurnInput,
    card: UserMessageCard,
    text: string,
    mayRetry: boolean,
    attachments: readonly ImageAttachment[] = [],
  ): Promise<void> {
    try {
      await this.options.backend.steerTurn(params);
      card.markSent();
      this.pendingSteerInputs.delete(params.clientUserMessageId);
      this.clearSentAttachments(attachments);
      this.requestRender();
    } catch (error) {
      const latest = this.turns.activeTurnId;
      if (mayRetry && isExpectedTurnMismatchError(error) && latest !== null && latest !== params.expectedTurnId) {
        await this.sendSteer({ ...params, expectedTurnId: latest }, card, text, false, attachments);
        return;
      }
      if (isNotSteerableError(error)) {
        this.withdrawSteerCard(params.clientUserMessageId, card, {
          enqueue: { text, images: attachments.map((attachment) => attachment.path) },
          attachments,
        });
        this.flash("本轮不可插话，已转为本轮结束后发送");
        return;
      }
      if (isNoActiveTurnError(error)) {
        if (this.turns.isStarting) {
          this.withdrawSteerCard(params.clientUserMessageId, card, {
            enqueue: { text, images: attachments.map((attachment) => attachment.path) },
            attachments,
          });
          this.flash("当前 Turn 正在切换，已放入待发队列");
          return;
        }
        this.turns.clearActive();
        await this.startTurn(text, { clientUserMessageId: params.clientUserMessageId, card, attachments });
        return;
      }
      this.withdrawSteerCard(params.clientUserMessageId, card);
      this.restoreDraft(text);
      this.flash(`插话失败：${messageOf(error)}`);
    }
  }

  /**
   * Withdraws one optimistic steer card the server will never accept: the map entries, the
   * timeline card, and (when it becomes a queued turn) the chip attachments move together, so
   * the four failure branches cannot drift apart (J6).
   */
  private withdrawSteerCard(
    clientUserMessageId: string,
    card: UserMessageCard,
    options: {
      readonly enqueue?: { readonly text: string; readonly images: readonly string[] };
      readonly attachments?: readonly ImageAttachment[];
    } = {},
  ): void {
    this.pendingSteerCards.delete(clientUserMessageId);
    this.pendingSteerInputs.delete(clientUserMessageId);
    this.removeTimelineItem(card);
    if (options.enqueue !== undefined) this.queue.enqueue(options.enqueue);
    this.clearSentAttachments(options.attachments);
    this.requestRender();
  }

  /** Drops exactly the attachments the confirmed message carried; newer pastes survive. */
  private clearSentAttachments(attachments: readonly ImageAttachment[] | undefined): void {
    if (attachments === undefined || attachments.length === 0) return;
    for (const attachment of attachments) this.attachments.remove(attachment.id);
    this.requestRender();
  }

  /** Sends the queue head now (manual resume from the paused preview). */
  private sendQueuedNow(): void {
    if (!this.connectionConnected()) {
      this.flash("连接断开中，待发消息会在重连成功后等待你确认发送");
      return;
    }
    if (this.turns.isRunning || this.turns.isStarting) {
      this.flash("当前 Turn 运行中，结束或中断后再发送待发消息");
      return;
    }
    this.sendNextQueued();
  }

  private sendNextQueued(): void {
    if (!this.connectionConnected()) return;
    if (this.readOnly) {
      this.flash("只读模式不可发送待发消息（可输入 /resume 切换或 /fork 分叉）");
      return;
    }
    const item = this.queue.shift();
    if (item === undefined) return;
    this.queue.resume();
    void this.startTurn(item.text, { queueItem: item, images: item.images });
  }

  private restoreDraft(text: string): void {
    const current = this.editor.getText();
    if (current.trim() === "") {
      this.editor.setText(text);
    } else {
      this.editor.setText(`${text}\n${current}`);
    }
    this.requestRender();
  }

  /** Records one notification in the session store, then projects only its new notice(s). */
  private recordAndRenderNotice(method: string, params: unknown): void {
    const before = this.session.notices.length;
    this.session.applyNotification(method, params);
    for (const notice of this.session.notices.slice(before)) this.renderNotice(notice);
  }

  /**
   * The single live rendering path for store notices (`lifecycle-and-resume.md` §5.1):
   * warnings are amber lines, retry errors are the transient footer line (never a red card),
   * and compaction is a dim divider. `turn/completed` end states stay event-driven because
   * the store records them on the Turn itself.
   */
  private renderNotice(notice: SessionNotice): void {
    // Restored sessions render store notices from HistoryTimeline; never append a sibling
    // card as well (single source, no duplicate).
    if (this.historyTimeline !== undefined) {
      this.requestRender();
      return;
    }
    switch (notice.kind) {
      case "warning":
        this.appendNotice(`⚠ ${notice.text}`, this.palette.warn);
        return;
      case "error":
        this.transient = this.palette.warn(`⚠ ${notice.text}`);
        this.updateFooter({ transient: this.transient });
        return;
      case "compaction":
        this.appendNotice(`── ${notice.text} ──`, dim);
        return;
      case "info":
        this.appendNotice(notice.text, dim);
        return;
    }
  }

  /** Feeds one delta notification to the store only when it belongs to a live Turn. */
  private applyToSession(method: string, params: { threadId: string; turnId: string; [key: string]: unknown }): void {
    if (this.session.getTurn(params.turnId) === undefined) return;
    this.session.applyNotification(method, params);
  }

  private projectLiveItem(
    event: Extract<BackendEvent, { type: "item-started" | "item-completed" }>,
    method: "item/started" | "item/completed",
  ): void {
    if (this.session.getTurn(event.turnId) === undefined) return;
    const raw = streamItemRaw(event.item);
    if (raw === undefined) return;
    this.session.applyNotification(method, { threadId: event.threadId, turnId: event.turnId, item: raw });
  }

  // ── sessions ──────────────────────────────────────────────────────────────

  private guardSessionSwitch(): boolean {
    if (this.turns.activeTurnId === null) return true;
    this.flash("请先等待当前 Turn 完成或中断后再切换会话");
    return false;
  }

  private handleResumeCommand(args: readonly string[]): void {
    if (!this.guardSessionSwitch()) return;
    const threadId = args[0];
    if (threadId === undefined) this.openSessionPicker();
    else void this.restoreSession(threadId);
  }

  private openSessionPicker(): void {
    if (this.pickerOverlay !== undefined || this.switchingSession) return;
    const picker = new SessionPicker({
      port: this.options.backend,
      cwd: this.options.cwd,
      homeDir: this.options.homeDir ?? process.env.HOME ?? "",
      now: () => this.clock.now(),
      // A non-TTY `rows` is `undefined`: `Math.floor(undefined * 0.72)` is NaN and the picker
      // would compute a NaN capacity, slicing an empty list. Clamp like `viewportRows`.
      getRows: () => Math.max(8, Math.floor((this.options.terminal.rows ?? 24) * 0.72)),
      onSelect: (thread) => {
        this.closePicker();
        void this.restoreSession(thread.threadId);
      },
      onClose: () => this.closePicker(),
      requestRender: () => this.requestRender(),
      palette: this.palette,
    });
    this.pickerOverlay = this.tui.showOverlay(picker, {
      width: "82%",
      maxHeight: "72%",
      anchor: "center",
      margin: 1,
    });
    void picker.load().catch((error: unknown) => {
      this.flash(`读取会话列表失败：${messageOf(error)}`);
    });
    this.requestRender();
  }

  private closePicker(): void {
    const overlay = this.pickerOverlay;
    this.pickerOverlay = undefined;
    overlay?.hide();
    this.requestRender();
  }

  private async restoreSession(
    threadId: string,
    options: { modelProvider?: string | null } = {},
  ): Promise<void> {
    if (this.switchingSession) return;
    this.switchingSession = true;
    try {
      const outcome = await this.pager.restore(threadId, {
        ...(options.modelProvider === undefined ? {} : { modelProvider: options.modelProvider }),
        historyMode: this.currentThread.historyMode,
      });
      this.handleRestoreOutcome(outcome, threadId);
    } finally {
      this.switchingSession = false;
    }
  }

  private handleRestoreOutcome(outcome: RestoreOutcome, threadId: string): void {
    switch (outcome.kind) {
      case "restored": {
        const info = outcome.thread ?? { ...this.currentThread, threadId };
        this.adoptThread(info, false);
        this.resetTimeline();
        this.mountHistory();
        // Whitelist 3: a restored session lands on the newest Turn.
        this.forceFollowToEnd("session-restore");
        return;
      }
      case "writer-conflict":
        this.showConflictDialog("active-writer", threadId, outcome.message);
        return;
      case "provider-mismatch":
        this.showConflictDialog("provider-mismatch", threadId, outcome.message);
        return;
      case "legacy-unsupported":
        // `lifecycle-and-resume.md` §4.3: explain and offer the thread/fork entry.
        this.appendNotice(`⚠ ${outcome.message} · 建议分叉为新会话继续`, this.palette.warn, this.forkEntry());
        this.flash(outcome.message);
        return;
      case "error":
        this.appendNotice(`✗ ${outcome.message}`, this.palette.error);
        return;
    }
  }

  private async startNewSession(): Promise<void> {
    if (!this.guardSessionSwitch() || this.switchingSession) return;
    this.switchingSession = true;
    try {
      const info = await this.options.backend.startThread();
      this.session.reset();
      this.adoptThread(info, false);
      this.resetTimeline();
      this.appendNotice("已新建会话", dim);
      this.forceFollowToEnd("session-restore");
    } catch (error) {
      this.appendNotice(`✗ 新建会话失败：${messageOf(error)}`, this.palette.error);
    } finally {
      this.switchingSession = false;
    }
  }

  private async enterReadOnly(threadId: string): Promise<void> {
    if (this.switchingSession) return;
    this.switchingSession = true;
    try {
      const outcome = await this.pager.restore(threadId, {
        readOnly: true,
        historyMode: this.session.historyMode,
      });
      if (outcome.kind === "restored") {
        this.adoptThread({ ...this.currentThread, threadId }, true);
        this.resetTimeline();
        this.mountHistory();
        this.forceFollowToEnd("session-restore");
        return;
      }
      this.handleRestoreOutcome(outcome, threadId);
    } finally {
      this.switchingSession = false;
    }
  }

  private async forkCurrentSession(): Promise<void> {
    if (!this.guardSessionSwitch()) return;
    await this.forkThreadAndEnter(this.currentThread.threadId);
  }

  private async forkThreadAndEnter(threadId: string): Promise<void> {
    if (this.switchingSession) return;
    this.switchingSession = true;
    try {
      const info = await this.options.backend.forkThread(threadId);
      const outcome = await this.pager.restore(info.threadId, {
        skipResume: true,
        historyMode: info.historyMode,
      });
      if (outcome.kind === "restored") {
        this.adoptThread(info, false);
        this.resetTimeline();
        this.mountHistory();
        this.appendNotice("已分叉为新会话，可继续对话", dim);
        this.forceFollowToEnd("session-restore");
        return;
      }
      this.handleRestoreOutcome(outcome, info.threadId);
    } catch (error) {
      this.appendNotice(`✗ 分叉会话失败：${messageOf(error)}`, this.palette.error);
    } finally {
      this.switchingSession = false;
    }
  }

  private showConflictDialog(variant: ConflictVariant, threadId: string, message: string): void {
    if (this.conflictOverlay !== undefined) return;
    const dialog = new ConflictDialog({
      variant,
      message,
      palette: this.palette,
      onChoice: (choice) => {
        this.closeConflictDialog();
        this.handleConflictChoice(choice, threadId);
      },
    });
    this.conflictInstance = dialog;
    this.conflictOverlay = this.tui.showOverlay(dialog, {
      width: "72%",
      maxHeight: "60%",
      anchor: "center",
      margin: 1,
    });
    // `/resume` could not adopt the thread: keep the original command text editable while
    // the dialog is up (§5.2). Once it resolves the outcome is decided, so the line is
    // cleared again instead of leaving a stale command that would re-run on the next Enter.
    if (this.pendingCommandText !== undefined) {
      this.restoreDraft(this.pendingCommandText);
      this.restoredCommandText = this.pendingCommandText;
      this.pendingCommandText = undefined;
    }
    this.requestRender();
  }

  private closeConflictDialog(): void {
    const restored = this.restoredCommandText;
    this.restoredCommandText = undefined;
    if (restored !== undefined && this.editor.getExpandedText().trim() === restored.trim()) {
      this.editor.setText("");
    }
    this.conflictInstance = undefined;
    const overlay = this.conflictOverlay;
    this.conflictOverlay = undefined;
    overlay?.hide();
    this.requestRender();
  }

  private handleConflictChoice(choice: ConflictChoice, threadId: string): void {
    switch (choice) {
      case "fork":
        void this.forkThreadAndEnter(threadId);
        return;
      case "read-only":
        void this.enterReadOnly(threadId);
        return;
      case "retry":
        void this.restoreSession(threadId, { modelProvider: this.currentModelProvider() });
        return;
      case "cancel":
        this.flash("已取消恢复");
        return;
    }
  }

  private currentModelProvider(): string | null {
    return this.currentThread.modelProvider ?? this.options.threadInfo.modelProvider ?? null;
  }

  private adoptThread(info: ThreadStartInfo, readOnly: boolean): void {
    if (info.threadId !== this.currentThread.threadId) {
      // Approvals belong to the thread that asked; a session switch abandons them locally.
      this.approvals.clear({ localOnly: true });
    }
    this.currentThread = info;
    this.readOnly = readOnly;
    this.readOnlyBanner.setEnabled(readOnly);
    this.session.setThread({
      threadId: info.threadId,
      historyMode: info.historyMode,
      mode: readOnly ? "read-only" : "writable",
    });
    this.footer.update({
      model: info.model,
      reasoningEffort: info.reasoningEffort,
      approvalPolicy: info.approvalPolicy,
      sandbox: info.sandbox,
      cwd: info.cwd === "" ? this.options.cwd : info.cwd,
      threadId: info.threadId,
      activity: "idle",
      transient: null,
      plan: null,
      contextUsage: null,
    });
    this.requestRender();
  }

  private resetTimeline(): void {
    this.closeSearchInput();
    this.closeSearchResult();
    this.closeExportTriage();
    this.disposeSuspendGuard();
    this.historyTimeline?.dispose();
    for (const card of this.commandCards.values()) void card.dispose();
    this.timeline.clear();
    this.liveTurnBlocks = [];
    this.currentLiveBlock = undefined;
    this.liveEvictedTurnIds = [];
    this.evictedCursor = null;
    this.evictionPlaceholder.setCount(0);
    this.timeline.addChild(this.evictionPlaceholder);
    this.userItems.clear();
    this.userMessageCards.clear();
    this.agentCards.clear();
    this.inProgressItems.clear();
    this.pendingSteerCards.clear();
    this.undeliveredSteerCards.clear();
    this.pendingSteerInputs.clear();
    this.retriedTurns.clear();
    this.queue.clear();
    this.forgetAllCards();
    this.activePlanCard = undefined;
    this.activePlanTurnId = null;
    this.historyTimeline = undefined;
    this.turns.reset();
    this.stopSpinner();
    this.transient = null;
    this.snapshotMode = false;
    this.footer.update({ plan: null, contextUsage: null });
    this.requestRender();
  }

  private mountHistory(): void {
    this.timeline.clear();
    this.liveTurnBlocks = [];
    this.currentLiveBlock = undefined;
    this.liveEvictedTurnIds = [];
    this.evictionPlaceholder.setCount(0);
    // The placeholder is always document child 0, so a later upward page insert lands below it.
    this.timeline.addChild(this.evictionPlaceholder);
    const timeline = new HistoryTimeline({
      store: this.session,
      pager: this.pager,
      cardContext: this.cardContext,
      // The port also settles the document height before a compensation, so a sliced mount or
      // a page insert that grows the timeline is not clamped to the previous height.
      scroll: () => this.scrollPort(),
      requestRender: () => this.requestRender(),
      toast: (message) => this.flash(message),
      onLegacyPagingFailure: (message) => {
        this.appendNotice(`⚠ ${message} · 建议分叉为新会话继续`, this.palette.warn, this.forkEntry());
      },
      openImageViewer: (source) => this.openImageViewer(source),
      openOriginalImage: (path) => this.openOriginalImage(path),
      forceImageFallback: this.forceImageFallback,
      isFollowingEnd: () => this.scroll.isFollowingEnd,
      // Safe moment for the mount-window collapse check after an upward page insert.
      onPageInserted: () => this.collectMountedTurns(),
    });
    this.historyTimeline = timeline;
    this.timeline.addChild(timeline);
    this.requestRender();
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

  private updateFooter(patch: Partial<FooterState>): void {
    this.footer.update(patch);
    this.requestRender();
  }

  // ── appearance ─────────────────────────────────────────────────────────────

  private cycleDensity(): void {
    this.setDensity(nextDensity(this.density));
  }

  private setDensity(preset: DensityPreset): void {
    this.runRelayout(() => {
      this.density = preset;
      this.cardContext.density = preset;
      this.updateFooter({ density: preset });
      this.invalidateTimeline();
    });
  }

  private handleDensityCommand(args: readonly string[]): void {
    const requested = args[0];
    if (requested === undefined) {
      this.cycleDensity();
      return;
    }
    if (!isDensityPreset(requested)) {
      this.flash(`未知密度：${requested}（可选 compact | standard | verbose）`);
      return;
    }
    this.setDensity(requested);
  }

  private setCardStyle(style: CardStyle): void {
    this.runRelayout(() => {
      this.cardStyle = style;
      this.cardContext.cardStyle = style;
      this.invalidateTimeline();
      void this.persistAppearance();
    });
  }

  private handleCardStyleCommand(args: readonly string[]): void {
    const requested = args[0];
    if (requested !== undefined && requested !== "framed" && requested !== "rail") {
      this.flash(`未知卡片样式：${requested}（可选 framed | rail）`);
      return;
    }
    const next: CardStyle = requested ?? (this.cardStyle === "framed" ? "rail" : "framed");
    this.setCardStyle(next);
    this.flash(`卡片样式：${next === "framed" ? "framed（细边框）" : "rail（左侧色条）"}`);
  }

  private setContextIndicator(indicator: ContextIndicator): void {
    this.contextIndicator = indicator;
    this.updateFooter({ contextIndicator: indicator });
    void this.persistAppearance();
  }

  private handleContextStyleCommand(args: readonly string[]): void {
    const requested = args[0];
    if (requested !== undefined && requested !== "bar" && requested !== "ring") {
      this.flash(`未知 context 样式：${requested}（可选 bar | ring）`);
      return;
    }
    const next: ContextIndicator = requested ?? (this.contextIndicator === "bar" ? "ring" : "bar");
    this.setContextIndicator(next);
    this.flash(`Context 指示器：${next}`);
  }

  private handleThemeCommand(args: readonly string[]): void {
    const requested = args[0];
    if (requested === undefined) {
      this.openThemePicker();
      return;
    }
    const result = this.themeManager.setTheme(requested);
    this.applyTheme();
    if (result.warning !== undefined) this.flash(result.warning);
    else this.flash(`主题：${this.themeManager.name}`);
    void this.persistAppearance();
  }

  private openThemePicker(): void {
    if (this.themePickerOverlay !== undefined) return;
    const overrides = this.options.tuiConfig?.themes ?? {};
    const names = [...BUILTIN_THEME_NAMES, ...Object.keys(overrides).filter((name) => !BUILTIN_THEME_NAMES.includes(name as never))];
    const items: ThemePickerItem[] = names.map((name) => ({
      name,
      label: THEME_LABELS[name] ?? name,
      description: BUILTIN_THEME_NAMES.includes(name as never) ? "内置主题" : "自定义主题",
    }));

    const picker = new ThemePickerOverlay({
      items,
      theme: this.themeManager.theme,
      onPreview: (name) => {
        this.themeManager.previewTheme(name);
        this.applyTheme();
      },
      onConfirm: (name) => {
        this.themeManager.previewTheme(name);
        this.themeManager.commitPreview();
        this.closeThemePicker();
        this.applyTheme();
        this.flash(`主题：${this.themeManager.name}`);
        void this.persistAppearance();
      },
      onCancel: () => {
        this.themeManager.cancelPreview();
        this.closeThemePicker();
        this.applyTheme();
      },
    });
    this.themePickerInstance = picker;
    this.themePickerOverlay = this.tui.showOverlay(picker, {
      width: "46%",
      minWidth: 32,
      maxHeight: "70%",
      anchor: "center",
      margin: 1,
    });
    this.requestRender();
  }

  private closeThemePicker(): void {
    const overlay = this.themePickerOverlay;
    this.themePickerOverlay = undefined;
    this.themePickerInstance = undefined;
    overlay?.hide();
    this.tui.setFocus(this.editor);
    this.requestRender();
  }

  private applyTheme(): void {
    this.cardContext.themeVersion = this.themeManager.version;
    this.footer.invalidate();
    this.editor.invalidate();
    this.queuePreview.invalidate();
    this.imageViewerInstance?.invalidate();
    this.invalidateTimeline();
    this.requestRender();
  }

  private invalidateTimeline(): void {
    for (const child of this.timeline.children) child.invalidate();
    this.syncCardSelection();
    this.requestRender();
  }

  /**
   * Reconciles card mode with the mounted cards: an evicted selection becomes `null` while
   * the mode stays on (§2.2). The mount window (#26) can change the child list at any time,
   * and every such change funnels through a timeline invalidate/render.
   */
  private syncCardSelection(): void {
    if (!this.cardSelection.isActive) return;
    this.cardSelection.sync(this.mountedCards().map((card) => card.id));
    this.cardContext.selectedId = this.cardSelection.selectedId;
  }

  private async persistAppearance(): Promise<void> {
    if (this.configHome === undefined) return;
    try {
      await writeTuiConfig(
        {
          appearance: {
            theme: this.themeManager.name,
            cardStyle: this.cardStyle,
            contextIndicator: this.contextIndicator,
            defaultDensity: this.tuiConfig.appearance.defaultDensity,
          },
          themes: this.tuiConfig.themes,
        },
        { configHome: this.configHome },
      );
    } catch (error) {
      this.flash(`保存配置失败：${messageOf(error)}`);
    }
  }

  private pollRateLimits(): void {
    void this.ratePoller.poll(this.clock.now());
  }

  // ── full-view overlay ─────────────────────────────────────────────────────

  /** Large image overlay; closing re-renders the inline placement underneath. */
  private openImageViewer(source: ImageViewerSource): void {
    if (this.imageViewerOverlay !== undefined) return;
    const height = Math.max(6, Math.floor((this.options.terminal.rows || 24) * 0.85));
    const viewer = new ImageViewerOverlay({
      source,
      theme: this.themeManager.theme as Theme,
      height,
      onClose: () => this.closeImageViewer(),
      openOriginal: (path) => this.openOriginalImage(path),
      ...(this.forceImageFallback ? { forceFallback: true } : {}),
    });
    this.imageViewerInstance = viewer;
    this.imageViewerOverlay = this.tui.showOverlay(viewer, {
      width: "90%",
      maxHeight: "85%",
      anchor: "center",
      margin: 1,
    });
    this.requestRender();
  }

  private closeImageViewer(): void {
    const overlay = this.imageViewerOverlay;
    this.imageViewerOverlay = undefined;
    this.imageViewerInstance = undefined;
    overlay?.hide();
    this.tui.setFocus(this.editor);
    this.requestRender();
  }

  private openOriginalImage(path: string): void {
    if (!openLocalFile(path)) this.flash("无法用系统查看器打开该图片（仅支持本地绝对路径）");
  }

  private openFullView(document: FullViewDocument): void {
    if (this.fullViewOverlay !== undefined) return;
    const height = Math.max(6, Math.floor((this.options.terminal.rows || 24) * 0.85));
    const overlayOptions = {
      document,
      theme: this.themeManager.theme as Theme,
      height,
      requestRender: () => this.requestRender(),
      notify: (message: string) => this.flash(message),
      // Card `[复制]` / full-view `c` share the anti-truncation clipboard path. The overlay
      // prints its own "已复制 X" toast, so this call only reports a large-text fallback note.
      copyText: (text: string) => this.copyToClipboard(text).then(() => undefined),
      onClose: () => this.closeFullView(),
    };
    // Mermaid documents read untruncated diagram lines and pan instead of soft-wrapping.
    const overlay =
      document.variant === "mermaid"
        ? new MermaidZoomOverlay(overlayOptions)
        : new FullViewOverlay(overlayOptions);
    this.fullViewInstance = overlay;
    this.fullViewOverlay = this.tui.showOverlay(overlay, {
      width: "92%",
      maxHeight: "85%",
      anchor: "center",
      margin: 1,
    });
    this.requestRender();
  }

  private closeFullView(): void {
    const overlay = this.fullViewOverlay;
    this.fullViewOverlay = undefined;
    this.fullViewInstance?.dispose();
    this.fullViewInstance = undefined;
    overlay?.hide();
    this.tui.setFocus(this.editor);
    this.requestRender();
  }

  // ── transcript search, prompt jump and full-card search ───────────────────

  private handleSearchCommand(args: readonly string[]): void {
    if (!this.altSearch.supported) {
      this.flash("当前 pi-tui 版本不支持内建搜索");
      return;
    }
    const term = args.join(" ").trim();
    this.altSearch.open(term === "" ? undefined : term);
    this.requestRender();
  }

  private handleSearchFullCommand(args: readonly string[]): void {
    const term = args.join(" ").trim();
    if (term === "") {
      this.openSearchInput();
      return;
    }
    this.runFullSearch(term);
  }

  private openSearchInput(): void {
    if (this.searchInputOverlay !== undefined) return;
    const overlay = new SearchInputOverlay({
      theme: this.themeManager.theme,
      onSubmit: (term) => {
        this.closeSearchInput();
        this.runFullSearch(term);
      },
      onCancel: () => this.closeSearchInput(),
    });
    this.searchInputInstance = overlay;
    this.searchInputOverlay = this.tui.showOverlay(overlay, {
      width: "60%",
      minWidth: 40,
      anchor: "center",
      margin: 1,
    });
    this.requestRender();
  }

  private closeSearchInput(): void {
    const overlay = this.searchInputOverlay;
    this.searchInputOverlay = undefined;
    this.searchInputInstance = undefined;
    overlay?.hide();
    this.tui.setFocus(this.editor);
    this.requestRender();
  }

  private runFullSearch(term: string): void {
    this.lastFullSearch = searchSessionFull(this.session.turns, term);
    this.searchExpandSteps = 0;
    this.searchIndex = this.lastFullSearch.hits.length > 0 ? 0 : -1;
    this.showSearchResult();
    if (this.searchIndex >= 0) this.focusFullHit();
  }

  private showSearchResult(): void {
    const state = this.searchResultState();
    if (this.searchResultOverlay !== undefined) {
      this.searchResultInstance?.update(state);
      this.requestRender();
      return;
    }
    const overlay = new SearchResultOverlay({
      state,
      theme: this.themeManager.theme,
      onClose: () => this.closeSearchResult(),
      onLoadOlder: () => {
        void this.loadOlderAndSearch();
      },
    });
    this.searchResultInstance = overlay;
    this.searchResultOverlay = this.tui.showOverlay(overlay, {
      width: "92%",
      maxHeight: 4,
      anchor: "bottom-left",
      margin: { bottom: 1, left: 2 },
    });
    this.requestRender();
  }

  private searchResultState(): SearchResultState {
    const result = this.lastFullSearch;
    const hit = result === undefined ? undefined : result.hits[this.searchIndex];
    return {
      term: result?.term ?? "",
      index: this.searchIndex,
      total: result?.hits.length ?? 0,
      label: hit?.label ?? "",
      searchedTurns: this.session.turns.length,
      expanded: this.searchExpandSteps > 0,
      canLoadOlder: !this.searchLoading && this.session.nextCursor !== null,
      atBeginning: this.session.nextCursor === null,
      loadingOlder: this.searchLoading,
    };
  }

  private closeSearchResult(): void {
    const overlay = this.searchResultOverlay;
    this.searchResultOverlay = undefined;
    this.searchResultInstance = undefined;
    overlay?.hide();
    this.lastFullSearch = undefined;
    this.searchIndex = -1;
    this.searchLoading = false;
    this.tui.setFocus(this.editor);
    this.requestRender();
  }

  /** Pins the current hit's card open, scrolls it into view and refreshes the status line. */
  private focusFullHit(): void {
    const hit = this.lastFullSearch?.hits[this.searchIndex];
    if (hit === undefined) return;
    // A hit inside a collapsed region re-expands the containing batch first, then pins and
    // scrolls — otherwise there would be no mounted card to reveal (`search-and-export.md` §1.2).
    this.ensureTurnMounted(hit.turnId);
    this.pins.set(hit.itemId, "pinned-open");
    // A diff card can show the hit inside a per-file section that the reader pinned closed;
    // pinning only the card would scroll to a card whose matching text is still hidden.
    const card = this.findMountedCard(hit.itemId);
    const term = this.lastFullSearch?.term ?? "";
    if (card instanceof FileChangeCard) {
      for (const displayPath of card.sectionsMatching(term)) card.setSectionPin(displayPath, "pinned-open");
    }
    this.invalidateTimeline();
    this.revealItem(hit.itemId);
    this.showSearchResult();
    this.requestRender();
  }

  private moveFullSearch(direction: -1 | 1): void {
    const total = this.lastFullSearch?.hits.length ?? 0;
    if (total === 0) return;
    this.searchIndex = (this.searchIndex + direction + total) % total;
    this.focusFullHit();
  }

  /**
   * `codex.load-older-and-search`: one explicit step of 10 older turns, then the new page is
   * searched **first** and the search stops on a hit. Nothing here ever loads the whole history.
   */
  private async loadOlderAndSearch(): Promise<void> {
    if (this.searchLoading) return;
    const result = this.lastFullSearch;
    if (result === undefined) return;
    if (this.session.nextCursor === null) {
      this.flash("已检索至会话开头");
      this.showSearchResult();
      return;
    }
    if (this.historyTimeline?.isLoadingMore === true) {
      this.flash("正在加载更早历史，请稍候");
      return;
    }

    this.searchLoading = true;
    this.showSearchResult();
    const headBefore = this.session.turns[0]?.id;
    try {
      if (this.historyTimeline !== undefined) {
        await this.historyTimeline.loadOlder(SEARCH_EXPANSION_TURNS);
        if (this.historyTimeline.loadFailed) {
          this.searchLoading = false;
          this.showSearchResult();
          return;
        }
      } else {
        const outcome = await this.pager.loadOlderPage({ limit: SEARCH_EXPANSION_TURNS });
        if (outcome.kind === "error" || outcome.kind === "legacy-unsupported") {
          this.flash(outcome.message);
          this.searchLoading = false;
          this.showSearchResult();
          return;
        }
      }
    } finally {
      this.searchLoading = false;
    }

    const page = turnsBefore(this.session.turns, headBefore);
    const pageResult = searchSessionFull(page, result.term);
    this.searchExpandSteps += 1;
    this.lastFullSearch = {
      term: result.term,
      hits: [...pageResult.hits, ...result.hits],
      searchedTurns: this.session.turns.length,
    };
    this.searchIndex = pageResult.hits.length > 0 ? 0 : -1;
    this.showSearchResult();
    if (pageResult.hits.length > 0) this.focusFullHit();
    else this.flash(`已向上检索至 ${String(this.session.turns.length)} 轮，仍未找到匹配`);
    this.requestRender();
  }

  /** Scrolls the row holding an item's card to the top of the viewport. */
  private revealItem(itemId: string): boolean {
    const width = this.scroll.getContentWidth(Math.max(1, this.options.terminal.columns));
    let row = 0;
    for (const child of this.timeline.children) {
      if (this.historyTimeline !== undefined && child === this.historyTimeline) {
        const offset = this.historyTimeline.offsetOfItem(itemId, width);
        if (offset !== undefined) {
          this.scroll.scrollTo(row + offset, { disableFollow: true });
          return true;
        }
      } else if (this.liveComponentForItem(itemId) === child) {
        this.scroll.scrollTo(row, { disableFollow: true });
        return true;
      }
      row += child.render(width).length;
    }
    return false;
  }

  private liveComponentForItem(itemId: string): Component | undefined {
    return this.structuredCards.get(itemId) ?? this.agentCards.get(itemId) ?? this.userMessageCards.get(itemId);
  }

  /** `/prompt-prev` / `/prompt-next`: the OSC 133 jump, without touching private TUI state. */
  private jumpPrompt(direction: -1 | 1): void {
    const width = this.scroll.getContentWidth(Math.max(1, this.options.terminal.columns));
    const lines = this.timeline.render(width);
    const target = findPromptJumpTarget(lines, this.scroll.scrollTop, direction);
    if (target === undefined) {
      this.flash(direction < 0 ? "已到第一条你的消息" : "已到最后一条你的消息");
      return;
    }
    this.scroll.scrollTo(target, { disableFollow: true });
    this.requestRender();
  }

  // ── /export and /export-clipboard ─────────────────────────────────────────

  private async handleExportCommand(args: readonly string[]): Promise<void> {
    const parsed = parseExportArgs(args);
    if ("error" in parsed) {
      this.flash(parsed.error);
      this.restoreDraft(`/export ${args.join(" ")}`.trim());
      return;
    }
    await this.runExport({ toClipboard: false, args: parsed });
  }

  /**
   * Loads the remaining history in the data layer (never mounted), assembles the archive and
   * writes it — or hands the failure to the retry/partial/cancel triage instead of writing a
   * truncated file.
   */
  private async runExport(job: { toClipboard: boolean; args: ParsedExportArgs }): Promise<void> {
    this.exportRetry = () => this.runExport(job);
    if (this.session.nextCursor !== null) this.flash(exportProgressMessage(0));
    const loader = new ExportHistoryLoader({
      port: this.options.backend,
      store: this.session,
      onProgress: (count) => this.flash(exportProgressMessage(count)),
    });
    const outcome = await loader.loadRemaining();
    if (outcome.kind === "partial") {
      this.showExportTriage(job, { loadedTurns: this.session.turns.length, message: outcome.message });
      return;
    }
    if (outcome.kind === "cancelled") {
      this.session.clearExportHistory();
      this.flash("已取消导出");
      return;
    }
    await this.finishExport(job, null);
  }

  private showExportTriage(
    job: { toClipboard: boolean; args: ParsedExportArgs },
    partial: { loadedTurns: number; message: string },
  ): void {
    if (this.exportTriageOverlay !== undefined) return;
    const overlay = new ExportTriageOverlay({
      loadedTurns: partial.loadedTurns,
      message: partial.message,
      theme: this.themeManager.theme,
      onChoose: (choice: ExportTriageChoice) => {
        this.closeExportTriage();
        if (choice === "cancel") {
          this.session.clearExportHistory();
          this.flash("已取消导出");
          return;
        }
        if (choice === "retry") {
          void (this.exportRetry?.() ?? Promise.resolve());
          return;
        }
        void this.finishExport(job, { loadedTurns: partial.loadedTurns, error: partial.message });
      },
    });
    this.exportTriageInstance = overlay;
    this.exportTriageOverlay = this.tui.showOverlay(overlay, { width: "80%", anchor: "center", margin: 1 });
    this.requestRender();
  }

  private closeExportTriage(): void {
    const overlay = this.exportTriageOverlay;
    this.exportTriageOverlay = undefined;
    this.exportTriageInstance = undefined;
    overlay?.hide();
    this.tui.setFocus(this.editor);
    this.requestRender();
  }

  private async finishExport(
    job: { toClipboard: boolean; args: ParsedExportArgs },
    partial: { loadedTurns: number; error: string } | null,
  ): Promise<void> {
    const exportedAt = new Date(this.clock.now());
    const meta = this.exportMeta(exportedAt);
    const turns = this.session.exportTurns;

    if (job.toClipboard) {
      const markdown = await buildSessionMarkdown(turns, meta, {
        compact: false,
        commandOutput: (item) => this.readFullCommandOutput(item),
      });
      this.session.clearExportHistory();
      const result = await this.copyToClipboard(markdown);
      if (result !== undefined) this.flash(clipboardSuccessMessage("会话 Markdown", result.bytes));
      return;
    }

    const filePath = resolveExportPath({
      cwd: this.exportCwd(),
      threadId: meta.threadId,
      now: exportedAt,
      pathArg: job.args.path,
    });
    const imagePath = job.args.images ? await this.copyExportImages(filePath) : undefined;
    const markdown = await buildSessionMarkdown(turns, meta, {
      compact: job.args.compact,
      ...(imagePath === undefined ? {} : { imagePath }),
      commandOutput: (item) => this.readFullCommandOutput(item),
      ...(partial === null ? {} : { partial }),
    });
    const written = await writeExportFile(filePath, markdown, { force: job.args.force });
    this.session.clearExportHistory();

    if (written.kind === "exists") {
      // Guidance first (a long path would truncate it away in the 1-line flash), the exact
      // path in the timeline notice.
      this.flash("文件已存在（可加 --force 覆盖，或不传路径生成带新时间戳的文件）");
      this.appendNotice(`文件已存在：${written.path}`, dim);
      this.restoreDraft(exportCommandText(job.args));
      return;
    }
    // The notice carries the OSC 8 file:// link itself; never auto-launch an editor.
    this.appendNotice(exportFileNotice(written.path), (text) => text);
    this.flash(`已导出 Markdown：${written.path}`);
    this.requestRender();
  }

  private exportMeta(exportedAt: Date): ExportMeta {
    return {
      threadId: this.currentThread.threadId,
      exportedAt,
      model: this.currentThread.model,
      reasoningEffort: this.currentThread.reasoningEffort,
      cwd: this.options.cwd,
      gitBranch: this.options.gitBranch ?? null,
      codexVersion: this.options.codexVersion ?? null,
    };
  }

  private exportCwd(): string {
    return this.options.cwd;
  }

  /** `--images`: copy every local attachment into `<file>-assets/` and reference it relatively. */
  private async copyExportImages(filePath: string): Promise<(path: string) => string> {
    const directory = assetsDirectoryFor(filePath);
    const mapping = new Map<string, string>();
    for (const turn of this.session.exportTurns) {
      for (const item of turn.items) {
        if (item.kind !== "userMessage") continue;
        for (const path of item.images) {
          if (mapping.has(path)) continue;
          const name = basename(path);
          try {
            await mkdir(directory, { recursive: true });
            await copyFile(path, resolve(directory, name));
            mapping.set(path, `${basename(directory)}/${name}`);
          } catch {
            // A missing source keeps its literal path instead of losing the reference.
            mapping.set(path, path);
          }
        }
      }
    }
    return (path) => mapping.get(path) ?? path;
  }

  /** Live cards may have spilled to disk; read the whole buffer back, else use the data model. */
  private readFullCommandOutput(item: Extract<SessionItem, { kind: "commandExecution" }>): Promise<string> {
    const card = this.commandCards.get(item.id);
    if (card === undefined) return Promise.resolve(item.aggregatedOutput);
    return card.output.readFull().catch(() => item.aggregatedOutput);
  }

  private async copyToClipboard(text: string): Promise<ClipboardResult | undefined> {
    const injected = this.options.clipboardWriter;
    const deps: ClipboardDeps = {
      ...injected,
      osc52: injected?.osc52 ?? ((sequence: string) => this.options.terminal.write(sequence)),
    };
    try {
      const result = await writeClipboardText(text, deps);
      if (result.note !== undefined) this.flash(result.note);
      return result;
    } catch (error) {
      this.flash(`复制失败：${messageOf(error)}`);
      return undefined;
    }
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
    this.approvals.clear({ localOnly: true });
    this.pickerOverlay = undefined;
    this.conflictOverlay = undefined;
    this.themePickerOverlay = undefined;
    this.themePickerInstance = undefined;
    this.fullViewInstance?.dispose();
    this.fullViewOverlay = undefined;
    this.fullViewInstance = undefined;
    this.searchInputOverlay = undefined;
    this.searchInputInstance = undefined;
    this.searchResultOverlay = undefined;
    this.searchResultInstance = undefined;
    this.exportTriageOverlay = undefined;
    this.exportTriageInstance = undefined;
    this.disposeSuspendGuard();
    this.historyTimeline?.dispose();
    for (const card of this.commandCards.values()) void card.dispose();
    this.forgetAllCards();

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
        await this.releaseUnreferencedClipboardImages();
        if (this.unsubscribeBackend) {
          this.unsubscribeBackend();
          this.unsubscribeBackend = undefined;
        }
        if (this.unsubscribeConnection) {
          this.unsubscribeConnection();
          this.unsubscribeConnection = undefined;
        }
        this.resolveExit({ code, reason });
      }
    })();
  }
}

/** `/search-full` progressive expansion step (`search-and-export.md` §1.3). */
const SEARCH_EXPANSION_TURNS = 10;

/** Oldest-first turns that were prepended above `firstId` (the previous head). */
function turnsBefore(turns: readonly SessionTurn[], firstId: string | undefined): readonly SessionTurn[] {
  if (firstId === undefined) return [];
  const index = turns.findIndex((turn) => turn.id === firstId);
  return index <= 0 ? [] : turns.slice(0, index);
}

/** Rebuilds the `/export` line so a refused overwrite keeps the user's arguments editable. */
function exportCommandText(args: ParsedExportArgs): string {
  const parts = [
    "export",
    ...(args.path === undefined ? [] : [args.path]),
    ...(args.compact ? ["--compact"] : []),
    ...(args.images ? ["--images"] : []),
    ...(args.force ? ["--force"] : []),
  ];
  return `/${parts.join(" ")}`;
}

const THEME_LABELS: Record<string, string> = {
  tokyo: "TokyoNight 蓝调",
  graphite: "Graphite 暖炭灰",
  ocean: "Ocean 高对比深海",
};

/** Protocol payload for the data layer; user/agent keep their original compact shape. */
function parsePlanSteps(
  plan: readonly unknown[],
): readonly { readonly step: string; readonly status: "pending" | "inProgress" | "completed" }[] {
  return plan.flatMap((entry) => {
    if (typeof entry !== "object" || entry === null) return [];
    const record = entry as Record<string, unknown>;
    const step = typeof record.step === "string" ? record.step : undefined;
    if (step === undefined) return [];
    const status =
      record.status === "completed" || record.status === "inProgress" || record.status === "pending"
        ? record.status
        : "pending";
    return [{ step, status }];
  });
}

function streamItemRaw(item: StreamItem): Readonly<Record<string, unknown>> | undefined {
  if (item.kind === "user-message") {
    return {
      type: "userMessage",
      id: item.id,
      clientId: item.clientId ?? null,
      content: [
        ...(item.text === "" ? [] : [{ type: "text", text: item.text, text_elements: [] }]),
        ...(item.images ?? []).map((path) => ({ type: "localImage", path })),
      ],
    };
  }
  if (item.kind === "agent-message") {
    return { type: "agentMessage", id: item.id, text: item.text };
  }
  return item.raw;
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


/**
 * Post-reconnect `thread/resume` failure classes. Only `other` fails the reconnection attempt;
 * thread-gone and writer-conflict are handled locally per `reconnect-and-retry.md` §3.1.
 */
function classifyReconnectFailure(
  error: unknown,
): "writer-conflict" | "provider-mismatch" | "thread-gone" | "other" {
  const rawCode = (error as { readonly code?: unknown }).code;
  const code = backendErrorCode(error) ?? (typeof rawCode === "number" ? rawCode : undefined);
  const message = messageOf(error);
  const data = (error as { readonly data?: unknown }).data;
  if (code === -32600 && /already has an active writer/i.test(message)) return "writer-conflict";
  if (asRecord(data)?.type === "modelProviderMismatch") return "provider-mismatch";
  if (
    (code === -32600 || code === -32601) &&
    /no rollout found|thread not found|thread not loaded|not supported yet/i.test(message)
  ) {
    return "thread-gone";
  }
  return "other";
}

/** One printable character (no control bytes) — used by card selection's swallow rule. */
function isPrintableInput(data: string): boolean {
  if (data.length !== 1) return false;
  const code = data.charCodeAt(0);
  return code >= 0x20 && code !== 0x7f;
}

/** Bounds a best-effort request so a slow backend never blocks a UI path. */
function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("timeout"));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** FNV-1a over the payload, so a replacement is detected without retaining a second copy. */
function shortHash(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16);
}
