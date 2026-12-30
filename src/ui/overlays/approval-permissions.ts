import { asArray, asRecord, asString } from "../../protocol/parse.js";
import type { Theme } from "../../render/palette.js";
import { dim } from "../../render/styles.js";
import { ApprovalDialogBase, type ApprovalOption } from "./approval-dialog.js";

/**
 * `item/permissions/requestApproval` dialog (`interaction-approvals-steer.md` §1.3).
 *
 * First version grants the **whole group** only — no per-item checkboxes. The three replies
 * echo the full requested `permissions` object for `scope: "turn"` / `"session"`, or
 * `{ permissions: {}, scope: "turn" }` for a refusal. This response has no `decision` field.
 */

const PREVIEW_PATHS = 6;

export interface PermissionsApprovalDialogOptions {
  readonly params: Readonly<Record<string, unknown>>;
  readonly theme: Theme;
  readonly maxHeight: number;
  readonly pendingCount: () => number;
  readonly requestRender: () => void;
  readonly onDecide: (result: unknown) => void;
}

export class PermissionsApprovalDialog extends ApprovalDialogBase {
  private readonly permissions: Readonly<Record<string, unknown>>;
  private readonly cwd: string;
  private readonly reason: string | undefined;

  constructor(options: PermissionsApprovalDialogOptions) {
    const permissions = asRecord(options.params.permissions) ?? {};
    const decline = { permissions: {}, scope: "turn" } as const;
    const options3: readonly ApprovalOption[] = [
      { id: "accept", hotkey: "y", label: "仅本轮 Turn 授予", description: "整组授予，仅本 Turn 有效", result: { permissions, scope: "turn" } },
      { id: "acceptForSession", hotkey: "s", label: "本会话内授予", description: "整组授予，当前会话有效", result: { permissions, scope: "session" } },
      { id: "decline", hotkey: "n", label: "拒绝授予", description: "不授予任何新权限", result: decline },
    ];

    super(
      {
        theme: options.theme,
        maxHeight: options.maxHeight,
        pendingCount: options.pendingCount,
        requestRender: options.requestRender,
        onDecide: options.onDecide,
        declineResult: decline,
      },
      options3,
    );
    this.permissions = permissions;
    this.cwd = asString(options.params.cwd) ?? "";
    this.reason = asString(options.params.reason) ?? undefined;
  }

  protected override title(): string {
    return "权限审批";
  }

  protected override previewBody(_width: number): readonly string[] {
    return this.permissionBody(PREVIEW_PATHS);
  }

  protected override fullBody(_width: number): readonly string[] {
    return this.permissionBody(undefined);
  }

  private permissionBody(limit: number | undefined): readonly string[] {
    const lines: string[] = [];
    if (this.reason !== undefined) lines.push(`原因: ${this.reason}`);
    if (this.cwd !== "") lines.push(`目录: ${this.cwd}`);

    const network = asRecord(this.permissions.network);
    const networkEnabled = network?.enabled === true;
    lines.push(`网络访问: ${networkEnabled ? "启用" : "未申请"}`);

    const fileSystem = asRecord(this.permissions.fileSystem);
    lines.push(...pathSection("读取路径", fileSystem?.read, limit));
    lines.push(...pathSection("写入路径", fileSystem?.write, limit));
    return lines;
  }
}

function pathSection(label: string, value: unknown, limit: number | undefined): readonly string[] {
  const paths = (asArray(value) ?? []).flatMap((entry) => {
    const path = asString(entry);
    return path === undefined ? [] : [path];
  });
  if (paths.length === 0) return [`${label}: 无`];

  const shown = limit === undefined ? paths : paths.slice(0, limit);
  const lines: string[] = [`${label}（${String(paths.length)}）`, ...shown.map((path) => `  ${path}`)];
  if (limit !== undefined && paths.length > limit) {
    lines.push(dim(`  … 共 ${String(paths.length)} 条（按 v 展开）`));
  }
  return lines;
}