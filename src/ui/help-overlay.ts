import {
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Component,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";

import type { Theme } from "../render/palette.js";
import { bold } from "../render/styles.js";
import type { SlashCommandSpec } from "./slash-commands.js";
import { bottomBorder, contentRow, topBorder } from "./overlays/modal-chrome.js";

/**
 * The speed-reference panel (`keybindings-and-commands.md` §4.3), shared by `F1`, `/help` and
 * the card-selection `?`.
 *
 * The key column is read through `keysFor()` at **render** time, so a `/reload-keys` or a
 * pending conflict strip is reflected without rebuilding the overlay. The component owns the
 * filter and the list scrolling itself (the filter is not a focusable child), which is what
 * lets `↑↓`/`PgUp`/`PgDn` scroll while the user is typing a filter, and lets a bare `q` be a
 * filter character instead of a close key.
 */

export interface HelpKeyRow {
  /** Keybinding id read live from the manager, or `undefined` for a static dialog row. */
  readonly id?: string;
  readonly label: string;
  readonly description: string;
  /** Literal keys for the fixed dialog scopes (`approval`, `MCP URL`, …). */
  readonly staticKeys?: readonly string[];
}

export interface HelpKeyGroup {
  readonly id: string;
  readonly title: string;
  readonly rows: readonly HelpKeyRow[];
}

/** Groups in their spec order; the current context is moved to the front at render time. */
export const HELP_KEY_GROUPS: readonly HelpKeyGroup[] = [
  {
    id: "global",
    title: "全局与搜索",
    rows: [
      { id: "codex.queue-input", label: "放入待发队列", description: "运行中暂存当前文本，Turn 结束后发送" },
      { id: "codex.help-open", label: "快捷键速查", description: "打开本面板（同 /help）" },
      { id: "codex.card-mode-enter", label: "卡片选择态", description: "进入/退出选卡态" },
      { id: "codex.open-card-full", label: "卡片全文", description: "打开选中卡片的全文查看器" },
      { id: "codex.density-cycle", label: "切换密度", description: "紧凑/标准/详细循环（会话级）" },
      { id: "codex.defer-request", label: "挂起请求", description: "有弹窗时挂起，无弹窗时恢复队首" },
      { id: "tui.altScreen.search", label: "内建搜索", description: "搜索当前已加载的展开行" },
      { id: "codex.search-full", label: "全文搜索", description: "搜索卡片原始数据（含折叠内容）" },
      { id: "codex.search", label: "内建搜索命令", description: "/search 的键位（默认仅命令）" },
      { id: "codex.search-next-full", label: "下一条命中", description: "全文搜索结果浮层内" },
      { id: "codex.search-prev-full", label: "上一条命中", description: "全文搜索结果浮层内" },
      { id: "codex.load-older-and-search", label: "多拉 10 轮继续搜", description: "全文搜索结果浮层按钮" },
      { id: "codex.reload-keys", label: "重载键位", description: "重读 [keybindings] 并热生效" },
      { id: "codex.reconnect", label: "重新连接", description: "手动触发断连重连" },
      { id: "codex.export", label: "导出会话", description: "导出 Markdown（/export）" },
      { id: "codex.export-clipboard", label: "复制会话", description: "完整 Markdown 进剪贴板" },
      { id: "codex.expand-collapsed-history", label: "展开收拢历史", description: "默认仅命令/按钮" },
    ],
  },
  {
    id: "viewport",
    title: "时间线视口与 Prompt 跳转",
    rows: [
      { id: "tui.altScreen.pageUp", label: "向上翻页", description: "主时间线滚一页" },
      { id: "tui.altScreen.pageDown", label: "向下翻页", description: "主时间线滚一页" },
      { id: "tui.altScreen.halfPageUp", label: "向上半页", description: "默认未绑定" },
      { id: "tui.altScreen.halfPageDown", label: "向下半页", description: "默认未绑定" },
      { id: "tui.altScreen.lineUp", label: "向上滚动一行", description: "默认未绑定" },
      { id: "tui.altScreen.lineDown", label: "向下滚动一行", description: "默认未绑定" },
      { id: "tui.altScreen.top", label: "滚到顶部", description: "回到底部用 Scroll to end 指示器" },
      { id: "tui.altScreen.bottom", label: "滚到底部", description: "并恢复吸底" },
      { id: "tui.altScreen.previousPrompt", label: "上一条我的消息", description: "OSC 133 跳转" },
      { id: "tui.altScreen.nextPrompt", label: "下一条我的消息", description: "OSC 133 跳转" },
      { id: "codex.prompt-prev", label: "Prompt 上一条", description: "/prompt-prev 的键位" },
      { id: "codex.prompt-next", label: "Prompt 下一条", description: "/prompt-next 的键位" },
    ],
  },
  {
    id: "card-mode",
    title: "卡片选择态",
    rows: [
      { id: "codex.card-next", label: "下一张卡片", description: "已挂载普通卡片" },
      { id: "codex.card-prev", label: "上一张卡片", description: "已挂载普通卡片" },
      { id: "codex.card-toggle", label: "展开/收起", description: "写入 pinned-open / pinned-closed" },
      { id: "codex.card-full", label: "选中卡全文", description: "打开全文查看器" },
      { id: "codex.card-copy", label: "复制选中卡", description: "纯文本原文进剪贴板" },
      { id: "codex.card-open-external", label: "外部打开", description: "文件/图片用系统查看器" },
      { id: "codex.card-reset-pins", label: "清除固定态", description: "同 /reset-pins" },
      { id: "codex.card-help", label: "打开本面板", description: "选卡态下唯一允许的裸 ?" },
      { id: "codex.card-exit", label: "退出选卡态", description: "焦点归还输入框" },
    ],
  },
  {
    id: "dialogs",
    title: "审批与请求弹窗",
    rows: [
      { label: "批准一次", description: "仅本轮允许（审批）", staticKeys: ["y"] },
      { label: "本会话允许", description: "授予本会话权限", staticKeys: ["s"] },
      { label: "持久规则", description: "execpolicy 持久规则，仅存在该项时", staticKeys: ["p"] },
      { label: "拒绝", description: "最小否定，Esc / Ctrl+C 同义", staticKeys: ["n"] },
      { label: "展开/收起预览", description: "就地看完整命令或 diff", staticKeys: ["v"] },
      { label: "选中第 N 项", description: "文本输入态数字照常输入", staticKeys: ["1-9"] },
      { label: "选择并确认", description: "纵向选项列表", staticKeys: ["↑↓", "enter"] },
      { label: "MCP URL", description: "o 打开浏览器 / y 完成 / n 拒绝", staticKeys: ["o", "y", "n"] },
    ],
  },
  {
    id: "editor",
    title: "内置编辑键（精简常用）",
    rows: [
      { id: "tui.editor.cursorLeft", label: "光标左移", description: "编辑态" },
      { id: "tui.editor.cursorRight", label: "光标右移", description: "编辑态" },
      { id: "tui.editor.cursorLineStart", label: "行首", description: "编辑态" },
      { id: "tui.editor.cursorLineEnd", label: "行尾", description: "编辑态" },
      { id: "tui.editor.deleteWordBackward", label: "删除前一个词", description: "编辑态" },
      { id: "tui.editor.deleteWordForward", label: "删除后一个词", description: "编辑态" },
      { id: "tui.editor.undo", label: "撤销", description: "编辑态" },
      { id: "tui.input.newLine", label: "换行", description: "also 行尾 \\ + 回车", staticKeys: undefined },
      { id: "tui.input.tab", label: "补全", description: "原生 tab 补全" },
      { id: "tui.input.submit", label: "提交/插话", description: "运行中即 Steer" },
    ],
  },
];

export interface HelpOverlayOptions {
  readonly theme: Theme;
  /** Live key list for one action id (`manager.getKeys`). */
  readonly keysFor: (actionId: string) => readonly string[];
  readonly isConflicted?: (actionId: string) => boolean;
  readonly isEditorOverride?: (actionId: string) => boolean;
  /** Which group is the current context and therefore badged `当前` and shown first. */
  readonly currentContext?: () => string;
  readonly commands: readonly SlashCommandSpec[];
  readonly screenRows: () => number;
  readonly onClose: () => void;
}

type Section = "keys" | "commands";

const TITLE = "快捷键与命令";
const COMMAND_HINT = "提示：从菜单选中命令后，无参命令直接 Enter 执行；Esc 关闭菜单或面板";
const KEYS_HINT = "提示：↑↓ / PgUp / PgDn 滚动，Tab 切换分区，Esc 先清空过滤再关闭";
const FILTER_PLACEHOLDER = "输入以筛选（名称 / 说明 / 键位）";

/** Fixed chrome rows: top border, tabs, spacer, filter, hint, bottom border. */
const CHROME_ROWS = 6;

/** `│ ` before the inner content of every framed row. */
const FRAME_PREFIX = 2;

export class HelpOverlay implements Component {
  /** Page/arrow keys must reach the panel, not the alt screen's viewport listener. */
  readonly capturesViewportInput = true;

  private readonly options: HelpOverlayOptions;
  private section: Section = "keys";
  private filter = "";
  private offset = 0;
  private lastVisible = 1;
  private tabs: { keys: [number, number]; commands: [number, number]; close: [number, number] } | undefined;

  constructor(options: HelpOverlayOptions) {
    this.options = options;
  }

  // ── input ────────────────────────────────────────────────────────────────

  handleInput(data: string): void {
    if (matchesKey(data, "ctrl+c")) {
      this.options.onClose();
      return;
    }
    if (matchesKey(data, "escape")) {
      if (this.filter !== "") {
        this.filter = "";
        this.offset = 0;
      } else {
        this.options.onClose();
      }
      return;
    }
    if (matchesKey(data, "tab")) {
      this.switchSection(this.section === "keys" ? "commands" : "keys");
      return;
    }
    if (matchesKey(data, "shift+tab")) {
      this.switchSection(this.section === "commands" ? "keys" : "commands");
      return;
    }
    if (matchesKey(data, "right")) {
      this.switchSection("commands");
      return;
    }
    if (matchesKey(data, "left")) {
      this.switchSection("keys");
      return;
    }
    if (matchesKey(data, "up")) {
      this.scroll(-1);
      return;
    }
    if (matchesKey(data, "down")) {
      this.scroll(1);
      return;
    }
    if (matchesKey(data, "pageUp")) {
      this.scroll(-this.lastVisible);
      return;
    }
    if (matchesKey(data, "pageDown")) {
      this.scroll(this.lastVisible);
      return;
    }
    if (matchesKey(data, "home")) {
      this.offset = 0;
      return;
    }
    if (matchesKey(data, "end")) {
      this.offset = Number.MAX_SAFE_INTEGER;
      return;
    }
    if (matchesKey(data, "backspace")) {
      this.filter = [...this.filter].slice(0, -1).join("");
      this.offset = 0;
      return;
    }
    if (isPrintable(data)) {
      this.filter += data;
      this.offset = 0;
    }
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type !== "click" || event.button !== "left") return undefined;
    const regions = this.tabs;
    if (regions === undefined || event.y !== 1) return undefined;
    if (within(event.x, regions.close)) {
      this.options.onClose();
      return { handled: true };
    }
    if (within(event.x, regions.keys)) {
      this.switchSection("keys");
      return { handled: true };
    }
    if (within(event.x, regions.commands)) {
      this.switchSection("commands");
      return { handled: true };
    }
    return undefined;
  }

  invalidate(): void {}

  // ── render ───────────────────────────────────────────────────────────────

  render(width: number): readonly string[] {
    const theme = this.options.theme;
    const full = Math.max(24, Math.floor(width));
    const inner = Math.max(12, full - 4);

    const content = this.contentRows(inner);
    const maxList = Math.max(3, Math.floor(this.screenRows() * 0.8) - CHROME_ROWS);
    this.lastVisible = Math.min(Math.max(1, maxList), Math.max(content.length, 1));
    this.lastVisible = Math.max(1, this.lastVisible);
    const maxOffset = Math.max(0, content.length - this.lastVisible);
    this.offset = Math.min(Math.max(0, this.offset), maxOffset);
    const visible = content.slice(this.offset, this.offset + this.lastVisible);

    const rows: string[] = [];
    rows.push(topBorder(theme, full, TITLE));
    rows.push(contentRow(theme, this.tabsLine(inner), inner));
    rows.push(contentRow(theme, "", inner));
    for (const row of visible) rows.push(contentRow(theme, row, inner));
    rows.push(contentRow(theme, this.filterLine(inner), inner));
    rows.push(contentRow(theme, theme.muted(this.section === "commands" ? COMMAND_HINT : KEYS_HINT), inner));
    rows.push(bottomBorder(theme, full));
    return rows;
  }

  private screenRows(): number {
    const rows = this.options.screenRows();
    return Number.isFinite(rows) && rows > 0 ? rows : 24;
  }

  private switchSection(section: Section): void {
    if (this.section === section) return;
    this.section = section;
    this.offset = 0;
    this.filter = "";
  }

  private scroll(delta: number): void {
    const maxOffset = Math.max(0, this.filteredContentLength() - this.lastVisible);
    this.offset = Math.min(Math.max(0, this.offset + delta), maxOffset);
  }

  private filteredContentLength(): number {
    // Render recomputes the real window; this only needs the filter's row count.
    return this.contentRows(Math.max(12, 1)).length;
  }

  private tabsLine(inner: number): string {
    const theme = this.options.theme;
    const keys = this.section === "keys" ? theme.accent("[快捷键]") : theme.muted("[快捷键]");
    const commands = this.section === "commands" ? theme.accent("[/ 命令]") : theme.muted("[/ 命令]");
    const left = `${keys}  ${commands}`;
    const close = theme.amber("[关闭]");
    const leftWidth = visibleWidth(left);
    const closeWidth = visibleWidth(close);
    const gap = Math.max(1, inner - leftWidth - closeWidth);
    const line = `${left}${" ".repeat(gap)}${close}`;
    // Mouse x is component-relative; the content starts after the `│ ` frame prefix.
    const origin = FRAME_PREFIX;
    this.tabs = {
      keys: [origin, origin + visibleWidth(keys)],
      commands: [origin + leftWidth - visibleWidth(commands), origin + leftWidth],
      close: [origin + leftWidth + gap, origin + leftWidth + gap + closeWidth],
    };
    return line;
  }

  private filterLine(inner: number): string {
    const theme = this.options.theme;
    if (this.filter === "") {
      return `${theme.muted("过滤:")} ${theme.muted(FILTER_PLACEHOLDER)}`;
    }
    return `${theme.muted("过滤:")} ${theme.accent(this.filter)}${theme.accent("▏")}`;
  }

  /** Unframed content rows for the current section, already filtered. */
  private contentRows(inner: number): string[] {
    return this.section === "keys" ? this.keyRows(inner) : this.commandRows(inner);
  }

  private keyRows(inner: number): string[] {
    const theme = this.options.theme;
    const current = this.options.currentContext?.() ?? "global";
    const ordered = [...HELP_KEY_GROUPS].sort((left, right) => {
      if (left.id === current) return -1;
      if (right.id === current) return 1;
      return HELP_KEY_GROUPS.indexOf(left) - HELP_KEY_GROUPS.indexOf(right);
    });

    const rows: string[] = [];
    for (const group of ordered) {
      const matching = group.rows.filter((row) => this.rowMatches(row));
      if (matching.length === 0) continue;
      const badge = group.id === current ? `  ${theme.accent("[当前]")}` : "";
      rows.push(`${group.id === current ? theme.accent(group.title) : theme.muted(group.title)}${badge}`);
      for (const row of matching) rows.push(this.keyRow(row, inner));
    }
    return rows;
  }

  private keyRow(row: HelpKeyRow, inner: number): string {
    const theme = this.options.theme;
    const keys = row.staticKeys ?? (row.id === undefined ? [] : this.options.keysFor(row.id));
    const conflicted = row.id !== undefined && (this.options.isConflicted?.(row.id) ?? false);
    const override = row.id !== undefined && (this.options.isEditorOverride?.(row.id) ?? false);
    return this.columns(row.label, conflicted, keys, override, row.description, inner);
  }

  private commandRows(inner: number): string[] {
    const rows: string[] = [];
    for (const command of this.options.commands) {
      if (!this.commandMatches(command)) continue;
      const alias = command.aliases.length === 0 ? "" : ` (${command.aliases.map((name) => `/${name}`).join(" ")})`;
      rows.push(
        this.columns(`/${command.name}${alias}`, false, [], false, command.description, inner, command.argumentHint ?? ""),
      );
    }
    return rows;
  }

  /** Three columns: name / current key (or argument hint) / description. */
  private columns(
    name: string,
    conflicted: boolean,
    keys: readonly string[],
    override: boolean,
    description: string,
    inner: number,
    hint = "",
  ): string {
    const theme = this.options.theme;
    const nameWidth = Math.max(14, Math.min(30, Math.floor(inner * 0.3)));
    const keyWidth = Math.max(10, Math.min(26, Math.floor(inner * 0.26)));

    const label = conflicted ? `${name} ${theme.red("[配置冲突]")}` : name;
    const nameCell = truncateToWidth(bold(label), nameWidth, "…", true);

    let keyText = hint;
    if (hint === "") {
      keyText = keys.length === 0 ? theme.muted("未绑定") : keys.map((key) => theme.cyan(key)).join(theme.muted(" / "));
      if (override) keyText = `${keyText} ${theme.dimText("[覆盖编辑键]")}`;
    }
    const keyCell = truncateToWidth(keyText, keyWidth, "…", true);

    const remaining = inner - nameWidth - keyWidth - 2;
    if (remaining < 8) return `${nameCell} ${keyCell}`;
    const descCell = truncateToWidth(theme.muted(description), remaining, "…", true);
    return `${nameCell} ${keyCell} ${descCell}`;
  }

  private rowMatches(row: HelpKeyRow): boolean {
    const needle = this.filter.trim().toLowerCase();
    if (needle === "") return true;
    const keys = row.staticKeys ?? (row.id === undefined ? [] : this.options.keysFor(row.id));
    const haystack = [row.label, row.description, row.id ?? "", ...keys].join(" ").toLowerCase();
    return haystack.includes(needle);
  }

  private commandMatches(command: SlashCommandSpec): boolean {
    const needle = this.filter.trim().toLowerCase();
    if (needle === "") return true;
    const haystack = [
      command.name,
      ...command.aliases,
      command.description,
      command.argumentHint ?? "",
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(needle);
  }
}

function within(column: number, range: readonly [number, number]): boolean {
  return column >= range[0] && column < range[1];
}

function isPrintable(data: string): boolean {
  if (data.length !== 1) return false;
  const code = data.charCodeAt(0);
  return code >= 0x20 && code !== 0x7f;
}