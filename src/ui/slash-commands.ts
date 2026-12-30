/**
 * Slash-command parsing.
 *
 * Ticket #25 ships the full command table, parameter completion and the autocomplete
 * provider; this slice only freezes the parser shape and the quit aliases the lifecycle
 * spec requires (`/quit`, `/exit`).
 */

export interface SlashCommandSpec {
  readonly name: string;
  readonly aliases: readonly string[];
  readonly description: string;
}

export const SLASH_COMMANDS: readonly SlashCommandSpec[] = [
  { name: "quit", aliases: ["exit"], description: "退出 TUI（别名 /exit）" },
  { name: "new", aliases: [], description: "新建会话" },
  { name: "resume", aliases: [], description: "恢复历史会话（无参打开选择器，/resume <threadId> 直接恢复）" },
  { name: "fork", aliases: [], description: "分叉当前会话副本并继续" },
  { name: "theme", aliases: [], description: "切换主题（无参数打开选择器，Enter 持久化）" },
  { name: "card-style", aliases: ["style"], description: "切换卡片容器 framed / rail（别名 /style）" },
  { name: "context-style", aliases: [], description: "切换 context 指示器 bar / ring" },
  { name: "density", aliases: [], description: "切换信息密度 compact / standard / verbose（仅本次会话）" },
  { name: "reset-pins", aliases: [], description: "清除所有卡片的手动固定状态" },
  { name: "search", aliases: [], description: "打开内建搜索；/search <关键词> 打开并预填" },
  { name: "search-full", aliases: [], description: "全文搜索卡片原始数据（含折叠的命令输出与 diff）" },
  { name: "prompt-prev", aliases: [], description: "跳到上一条你的消息（OSC 133）" },
  { name: "prompt-next", aliases: [], description: "跳到下一条你的消息（OSC 133）" },
  { name: "export", aliases: [], description: "导出 Markdown 会话记录（默认 cwd，未加 --force 不覆盖）" },
  { name: "export-clipboard", aliases: ["copy-session"], description: "把完整会话 Markdown 复制到剪贴板（别名 /copy-session）" },
  { name: "reconnect", aliases: [], description: "重新连接后台进程（自动重连失败后手动恢复）" },
  { name: "retry", aliases: [], description: "重试最近一次失败的 Turn" },
  {
    name: "expand-collapsed-history",
    aliases: ["expand-history"],
    description: "重新展开顶部被收起的较早 Turn（等价点击收拢占位条）",
  },
];

export interface ParsedSlashCommand {
  readonly name: string;
  readonly args: readonly string[];
}

/** Returns the command name and args for a `/…` input, `undefined` otherwise. */
export function parseSlashCommand(input: string): ParsedSlashCommand | undefined {
  const trimmed = input.trim();
  if (!trimmed.startsWith("/")) return undefined;

  const [head = "", ...args] = trimmed.slice(1).split(/\s+/);
  if (head === "") return undefined;
  return { name: head.toLowerCase(), args };
}

export function findSlashCommand(name: string): SlashCommandSpec | undefined {
  return SLASH_COMMANDS.find((spec) => spec.name === name || spec.aliases.includes(name));
}

export function isQuitCommand(name: string): boolean {
  return findSlashCommand(name)?.name === "quit";
}
