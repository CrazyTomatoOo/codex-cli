import type { SessionItem, SessionPlanStep, SessionTurn } from "../../backend/session-store.js";

/**
 * Session → Markdown, built **only** from the session data model (`search-and-export.md` §3.3).
 *
 * Rendering never participates: no ANSI, no card borders, no `… 已省略` tails, no width
 * truncation. Everything the timeline folds away is exported in full — the whole aggregated
 * command output, every unified diff, MCP arguments/returns (inline images marked) and web
 * search links. Reasoning summaries go into `<details>` so a pasted archive stays readable;
 * the raw reasoning text is deliberately never exported.
 */

export interface ExportMeta {
  readonly threadId: string;
  readonly exportedAt: Date;
  readonly model: string | null;
  readonly reasoningEffort: string | null;
  readonly cwd: string;
  readonly gitBranch: string | null;
  readonly codexVersion: string | null;
}

export interface ExportOptions {
  /** Lightweight share version: user messages + assistant replies + the final plan only. */
  readonly compact?: boolean;
  /** Map a local attachment path to the text written into the document (`--images`). */
  readonly imagePath?: (path: string) => string;
  /**
   * Reads the complete command output (e.g. a spilled `OutputAccumulator` read back from disk).
   * Falls back to the data model's `aggregatedOutput` when omitted or when it throws.
   */
  readonly commandOutput?: (item: Extract<SessionItem, { kind: "commandExecution" }>) => Promise<string>;
  /** Marks the archive as incomplete; the warning blockquote lands above the metadata list. */
  readonly partial?: { readonly loadedTurns: number; readonly error: string } | null;
}

type CommandItem = Extract<SessionItem, { kind: "commandExecution" }>;
type FileChangeItem = Extract<SessionItem, { kind: "fileChange" }>;
type McpItem = Extract<SessionItem, { kind: "mcpToolCall" }>;
type WebSearchItem = Extract<SessionItem, { kind: "webSearch" }>;

export async function buildSessionMarkdown(
  turns: readonly SessionTurn[],
  meta: ExportMeta,
  options: ExportOptions = {},
): Promise<string> {
  const blocks: string[] = ["# Codex 会话记录", ""];

  if (options.partial !== undefined && options.partial !== null) {
    blocks.push(
      `> 注意：本导出仅包含最近已加载的 ${String(options.partial.loadedTurns)} 轮（更早历史拉取失败未完成）：${options.partial.error}`,
      "",
    );
  }
  blocks.push(...metadataLines(turns, meta), "", "---");

  const compact = options.compact === true;
  for (const [index, turn] of turns.entries()) {
    blocks.push("", `## 第 ${String(index + 1)} 轮`, "");
    if (!compact) {
      const interrupted = turn.status === "interrupted";
      const failed = turn.status === "failed";
      for (const item of turn.items) {
        blocks.push(...(await exportItem(item, turn, options)));
      }
      if (turn.plan !== null && turn.plan.length > 0) blocks.push(...planSection(turn.plan));
      if (failed) blocks.push(`> Turn 失败：${turn.error?.message ?? "未知错误"}`, "");
      else if (interrupted) blocks.push("> Turn 已中断", "");
    } else {
      const users = turn.items.filter((item) => item.kind === "userMessage");
      for (const [userIndex, item] of users.entries()) {
        blocks.push(...userSection(item, userIndex > 0, options));
      }
      for (const item of turn.items) {
        if (item.kind === "agentMessage" && item.text !== "") blocks.push("### 助手", "", item.text.trimEnd(), "");
      }
    }
  }

  if (compact) {
    const finalPlan = finalPlanSteps(turns);
    if (finalPlan !== null) blocks.push("## 最终 Plan", "", ...planItems(finalPlan), "");
  }

  return `${normalizeBlankLines(blocks.join("\n"))}\n`;
}

function metadataLines(turns: readonly SessionTurn[], meta: ExportMeta): string[] {
  const effort = meta.reasoningEffort === null ? "" : `（reasoning effort：${meta.reasoningEffort}）`;
  const branch = meta.gitBranch === null ? "" : `（git branch：\`${meta.gitBranch}\`）`;
  return [
    `- 会话 ID：\`${meta.threadId}\``,
    `- 导出时间：${meta.exportedAt.toISOString()}`,
    `- 模型：${meta.model ?? "未知"}${effort}`,
    `- 工作目录：\`${meta.cwd}\`${branch}`,
    `- codex 版本：${meta.codexVersion ?? "未知"}`,
    `- 导出范围：共 ${String(turns.length)} 轮`,
  ];
}

async function exportItem(
  item: SessionItem,
  turn: SessionTurn,
  options: ExportOptions,
): Promise<string[]> {
  switch (item.kind) {
    case "userMessage":
      return userSection(item, isSteer(turn, item), options);
    case "agentMessage":
      return item.text.trim() === "" ? [] : ["### 助手", "", item.text.trimEnd(), ""];
    case "reasoning": {
      const summary = item.summary.map((part) => part.trim()).filter((part) => part !== "").join("\n\n");
      if (summary === "") return [];
      return ["<details><summary>思考摘要</summary>", "", summary, "", "</details>", ""];
    }
    case "commandExecution":
      return commandSection(item, options);
    case "fileChange":
      return fileChangeSection(item);
    case "mcpToolCall":
      return mcpSection(item);
    case "webSearch":
      return webSearchSection(item);
    case "plan":
      return item.text.trim() === "" ? [] : ["### 计划", "", item.text.trimEnd(), ""];
    case "contextCompaction":
      return ["--- 上下文已压缩（compacted）---", ""];
    case "other":
      return [`> 未识别条目 \`${item.itemType}\``, ""];
  }
}

function userSection(
  item: Extract<SessionItem, { kind: "userMessage" }>,
  steer: boolean,
  options: ExportOptions,
): string[] {
  const lines = [steer ? "### 用户（插话）" : "### 用户", "", item.text.trimEnd() === "" ? "（空消息）" : item.text.trimEnd()];
  for (const path of item.imagePaths) {
    const target = options.imagePath === undefined ? `\`${path}\`` : `\`${options.imagePath(path)}\``;
    lines.push("", `- 图片附件：${target}`);
  }
  lines.push("");
  return lines;
}

function isSteer(turn: SessionTurn, item: Extract<SessionItem, { kind: "userMessage" }>): boolean {
  // A Turn starts with exactly one user message; any later user message in the same turn was
  // delivered with `turn/steer`. The data model has no dedicated steer flag, and this rule holds
  // for both live turns and restored history pages.
  let seen = false;
  for (const entry of turn.items) {
    if (entry.kind !== "userMessage") continue;
    if (entry.id === item.id) return seen;
    seen = true;
  }
  return false;
}

async function commandSection(item: CommandItem, options: ExportOptions): Promise<string[]> {
  let output = item.aggregatedOutput;
  if (options.commandOutput !== undefined) {
    try {
      output = await options.commandOutput(item);
    } catch {
      // Keep the data-model text: a failed disk read must never drop the content entirely.
    }
  }
  const lines = [`### 命令：\`$ ${firstLine(item.command)}\``, "", `- 状态：${statusLine(item)}`, ""];
  lines.push(fenced("bash", item.command), "");

  if (output === "") {
    lines.push("（无输出）", "");
    return lines;
  }
  const outputLines = output.replace(/\n$/, "").split("\n");
  lines.push(
    `<details><summary>输出（${String(outputLines.length)} 行）</summary>`,
    "",
    fenced("text", output.replace(/\n$/, "")),
    "",
    "</details>",
    "",
  );
  return lines;
}

function fileChangeSection(item: FileChangeItem): string[] {
  if (item.changes.length === 0) return [];
  const lines = [`### 文件修改（${String(item.changes.length)} 个文件）`, ""];
  for (const change of item.changes) {
    const stats = diffStats(change.diff);
    const kind = change.kind === "add" ? "新增" : change.kind === "delete" ? "删除" : "修改";
    const move = change.movePath === null ? "" : ` → \`${change.movePath}\``;
    lines.push(`- \`${change.path}\`${move}（${kind}，+${String(stats.added)} −${String(stats.deleted)}）`);
  }
  lines.push("");
  for (const change of item.changes) {
    if (change.diff.trim() === "") continue;
    lines.push(`#### \`${change.path}\``, "", fenced("diff", change.diff.replace(/\n$/, "")), "");
  }
  return lines;
}

function mcpSection(item: McpItem): string[] {
  const lines = [`### MCP 工具：\`${item.server}/${item.tool}\``, "", `- 状态：${mcpStatusLine(item)}`, ""];
  const args = prettyJson(item.arguments);
  if (args !== "") {
    lines.push("**参数**", "", fenced("json", args), "");
  }
  const result = mcpResult(item.result);
  if (result.text !== "" || result.images > 0) {
    lines.push("**返回**", "");
    const body = [result.text, ...Array.from({ length: result.images }, () => "[内联图片]")].filter((part) => part !== "");
    lines.push(fenced("text", body.join("\n")), "");
  }
  if (item.error !== null) lines.push(`> 错误：${item.error.message}`, "");
  return lines;
}

function webSearchSection(item: WebSearchItem): string[] {
  const lines = [`### 网页搜索：\`${item.query}\``, ""];
  const results = (item.results ?? []).flatMap((entry) => {
    if (typeof entry !== "object" || entry === null) return [];
    const record = entry as Record<string, unknown>;
    const title = typeof record.title === "string" ? record.title : undefined;
    const url = typeof record.url === "string" ? record.url : undefined;
    if (title !== undefined && url !== undefined) return [`- [${title}](${url})`];
    if (url !== undefined) return [`- ${url}`];
    return [`- ${JSON.stringify(record)}`];
  });
  lines.push(...(results.length > 0 ? results : ["（无结果）"]), "");
  return lines;
}

function planSection(plan: readonly SessionPlanStep[]): string[] {
  return ["### 计划", "", ...planItems(plan), ""];
}

function planItems(plan: readonly SessionPlanStep[]): string[] {
  return plan.map((step) => `- [${step.status === "completed" ? "x" : " "}] ${step.step}`);
}

function finalPlanSteps(turns: readonly SessionTurn[]): readonly SessionPlanStep[] | null {
  for (let index = turns.length - 1; index >= 0; index--) {
    const plan = turns[index]?.plan;
    if (plan !== null && plan !== undefined && plan.length > 0) return plan;
  }
  return null;
}

/** `+A −D` counts from a unified diff body, ignoring hunk headers and file markers. */
export function diffStats(diff: string): { added: number; deleted: number } {
  let added = 0;
  let deleted = 0;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("+") && !line.startsWith("+++")) added += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) deleted += 1;
  }
  return { added, deleted };
}

/** Picks a fence longer than any backtick run in the body so content can never close it early. */
export function fenced(language: string, body: string): string {
  const longest = Math.max(0, ...(body.match(/`+/gu) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}${language}\n${body}\n${fence}`;
}

function statusLine(item: CommandItem): string {
  const parts: string[] = [item.status];
  if (item.exitCode !== null) parts.push(`exit ${String(item.exitCode)}`);
  if (item.durationMs !== null) parts.push(formatDuration(item.durationMs));
  return parts.join(" · ");
}

function mcpStatusLine(item: McpItem): string {
  return item.durationMs === null ? item.status : `${item.status} · ${formatDuration(item.durationMs)}`;
}

function formatDuration(ms: number): string {
  return ms >= 1_000 ? `${(ms / 1_000).toFixed(1)}s` : `${String(ms)}ms`;
}

function mcpResult(value: unknown): { text: string; images: number } {
  if (typeof value !== "object" || value === null) return { text: "", images: 0 };
  const content = (value as { content?: unknown }).content;
  if (!Array.isArray(content)) return { text: prettyJson(value), images: 0 };
  const texts: string[] = [];
  let images = 0;
  for (const entry of content) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.text === "string") texts.push(record.text);
    else if (record.type === "image") images += 1;
  }
  return { text: texts.join("\n"), images };
}

function prettyJson(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? "";
  } catch {
    return "";
  }
}

function firstLine(text: string): string {
  return text.split(/\r?\n/)[0] ?? text;
}

/** Collapses runs of blank lines and trims trailing whitespace so the archive stays tidy. */
function normalizeBlankLines(markdown: string): string {
  return markdown
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/\n{3,}/gu, "\n\n");
}

/** `codex-session-<YYYYMMDD-HHmmss>-<first 8 of threadId>.md` in **local** time. */
export function defaultExportFileName(threadId: string, now: Date): string {
  return `codex-session-${formatTimestamp(now)}-${threadId.slice(0, 8)}.md`;
}

export function formatTimestamp(now: Date): string {
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${String(now.getFullYear())}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}