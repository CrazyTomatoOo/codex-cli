import { asString } from "../../protocol/parse.js";
import type { Theme } from "../../render/palette.js";
import { dim } from "../../render/styles.js";
import type { FileChangeInput } from "../../render/diff-engine.js";
import { renderDiffPreview } from "../cards/file-change.js";
import { ApprovalDialogBase, type ApprovalOption } from "./approval-dialog.js";

/**
 * `item/fileChange/requestApproval` dialog (`interaction-approvals-steer.md` §1.2).
 *
 * The protocol has no `availableDecisions` here: the four decisions are fixed. The body is
 * the #19 diff preview (file stats + the first 8 rows per file); `v` swaps in the full diff
 * and scrolls it inside the same dialog. The change list is copied on open, so a background
 * `patchUpdated` updates the timeline card but never makes the dialog's snapshot jump.
 */

const PREVIEW_ROWS_PER_FILE = 8;

const FIXED_DECISIONS: readonly ApprovalOption[] = [
  { id: "accept", hotkey: "y", label: "批准一次", description: "仅本次修改落盘", result: { decision: "accept" } },
  {
    id: "acceptForSession",
    hotkey: "s",
    label: "本会话内允许",
    description: "当前会话同类修改不再询问",
    result: { decision: "acceptForSession" },
  },
  { id: "decline", hotkey: "n", label: "拒绝本次", description: "Agent 会换做法继续", result: { decision: "decline" } },
  { id: "cancel", label: "中止当前 Turn", description: "取消整轮任务", result: { decision: "cancel" } },
];

export interface FileChangeApprovalDialogOptions {
  readonly params: Readonly<Record<string, unknown>>;
  /** Snapshot of the item's changes, taken when the request arrives. */
  readonly changes: readonly FileChangeInput[];
  readonly theme: Theme;
  readonly maxHeight: number;
  readonly pendingCount: () => number;
  readonly requestRender: () => void;
  readonly onDecide: (result: unknown) => void;
}

export class FileChangeApprovalDialog extends ApprovalDialogBase {
  private readonly changes: readonly FileChangeInput[];
  private readonly reason: string | undefined;
  private readonly grantRoot: string | undefined;

  constructor(options: FileChangeApprovalDialogOptions) {
    super(
      {
        theme: options.theme,
        maxHeight: options.maxHeight,
        pendingCount: options.pendingCount,
        requestRender: options.requestRender,
        onDecide: options.onDecide,
        declineResult: { decision: "decline" },
      },
      FIXED_DECISIONS,
    );
    // Snapshot: `patchUpdated` replaces the item's `changes` array while the dialog is open.
    this.changes = options.changes.map((change) => ({ ...change }));
    this.reason = asString(options.params.reason) ?? undefined;
    this.grantRoot = asString(options.params.grantRoot) ?? undefined;
  }

  protected override title(): string {
    return "文件修改审批";
  }

  protected override previewBody(width: number): readonly string[] {
    const lines: string[] = [];
    if (this.grantRoot !== undefined) lines.push(`授权根目录：${this.grantRoot}`);
    if (this.reason !== undefined) lines.push(dim(`原因: ${this.reason}`));
    if (this.changes.length === 0) {
      lines.push(dim("（暂无可预览的 diff 数据）"));
      return lines;
    }
    lines.push(
      ...renderDiffPreview(this.changes, {
        width: Math.max(8, width),
        theme: this.theme,
        rowsPerFile: PREVIEW_ROWS_PER_FILE,
      }),
    );
    return lines;
  }

  protected override fullBody(width: number): readonly string[] {
    if (this.changes.length === 0) return [dim("（暂无可预览的 diff 数据）")];
    return renderDiffPreview(this.changes, {
      width: Math.max(8, width),
      theme: this.theme,
      density: "verbose",
    });
  }
}