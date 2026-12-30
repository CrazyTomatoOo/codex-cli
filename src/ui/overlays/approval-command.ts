import { asArray, asRecord, asString } from "../../protocol/parse.js";
import type { Theme } from "../../render/palette.js";
import { dim } from "../../render/styles.js";
import { ApprovalDialogBase, type ApprovalOption } from "./approval-dialog.js";

/**
 * `item/commandExecution/requestApproval` dialog (`interaction-approvals-steer.md` §1.1).
 *
 * Decisions come from `availableDecisions` when non-empty (server order preserved), else the
 * protocol's four defaults. Each entry carries the **verbatim** decision value to echo back;
 * `acceptWithExecpolicyAmendment` and `applyNetworkPolicyAmendment` keep their snake_case
 * inner keys untouched. `cancel` never answers to Esc or a letter.
 */

const PREVIEW_ROWS = 12;
const DEFAULT_DECISIONS: readonly CommandDecisionValue[] = ["accept", "acceptForSession", "decline", "cancel"];

type CommandDecisionValue =
  | "accept"
  | "acceptForSession"
  | { readonly acceptWithExecpolicyAmendment: { readonly execpolicy_amendment: readonly string[] } }
  | { readonly applyNetworkPolicyAmendment: { readonly network_policy_amendment: { readonly host: string; readonly action: string } } }
  | "decline"
  | "cancel";

/** Builds the ordered decision list for a command approval. */
export function buildCommandOptions(params: Readonly<Record<string, unknown>>): readonly ApprovalOption[] {
  const available = asArray(params.availableDecisions);
  const fromServer = (available ?? []).flatMap((decision) => {
    const option = commandOption(decision);
    return option === undefined ? [] : [option];
  });
  const mapped = fromServer.length > 0 ? fromServer : DEFAULT_DECISIONS.flatMap((decision) => {
    const option = commandOption(decision);
    return option === undefined ? [] : [option];
  });

  if (params.kind !== "humanCommand") return mapped;
  // The client did not declare `requiredHumanApproval`: if such a request still arrives, only
  // the one-time grant and the refusal may be offered.
  const oneTime = mapped.filter((option) => option.id === "accept" || option.id === "decline");
  if (oneTime.length > 0) return oneTime;
  return (["accept", "decline"] as const).flatMap((decision) => {
    const option = commandOption(decision);
    return option === undefined ? [] : [option];
  });
}

function commandOption(decision: unknown): ApprovalOption | undefined {
  if (decision === "accept") {
    return { id: "accept", hotkey: "y", label: "批准一次", description: "仅本次执行允许", result: { decision: "accept" } };
  }
  if (decision === "acceptForSession") {
    return {
      id: "acceptForSession",
      hotkey: "s",
      label: "本会话内允许同类命令",
      description: "当前会话后续同类不再询问",
      result: { decision: "acceptForSession" },
    };
  }
  if (decision === "decline") {
    return { id: "decline", hotkey: "n", label: "拒绝本次", description: "Agent 会换做法继续", result: { decision: "decline" } };
  }
  if (decision === "cancel") {
    return { id: "cancel", label: "中止当前 Turn", description: "取消整轮任务", result: { decision: "cancel" } };
  }

  const record = asRecord(decision);
  if (record === undefined) return undefined;

  const execpolicy = asRecord(record.acceptWithExecpolicyAmendment);
  if (execpolicy !== undefined) {
    const rules = (asArray(execpolicy.execpolicy_amendment) ?? []).flatMap((rule) => {
      const text = asString(rule);
      return text === undefined ? [] : [text];
    });
    const ruleText = JSON.stringify(rules);
    return {
      id: "acceptWithExecpolicyAmendment",
      hotkey: "p",
      label: "保存执行规则并允许",
      description: `持久写入 execpolicy · 规则: ${ruleText}`,
      result: { decision },
    };
  }

  const network = asRecord(record.applyNetworkPolicyAmendment);
  if (network !== undefined) {
    const amendment = asRecord(network.network_policy_amendment) ?? {};
    const host = asString(amendment.host) ?? "?";
    const action = asString(amendment.action) ?? "?";
    return {
      id: "applyNetworkPolicyAmendment",
      // No letter shortcut: the spec reserves the arrow/click path so a letter can never
      // silently persist a network rule.
      label: action === "deny" ? "保存网络规则并拒绝" : "保存网络规则并允许",
      description: `${host} · ${action}`,
      result: { decision },
    };
  }

  // Unknown object variant: keep server order and echo it verbatim rather than dropping a
  // decision the server explicitly offered.
  return {
    id: `custom-${String(Object.keys(record)[0] ?? "decision")}`,
    label: "允许（新决策类型）",
    description: JSON.stringify(record),
    result: { decision },
  };
}

export interface CommandApprovalDialogOptions {
  readonly params: Readonly<Record<string, unknown>>;
  readonly theme: Theme;
  readonly maxHeight: number;
  readonly pendingCount: () => number;
  readonly requestRender: () => void;
  readonly onDecide: (result: unknown) => void;
}

export class CommandApprovalDialog extends ApprovalDialogBase {
  private readonly params: Readonly<Record<string, unknown>>;
  private readonly commandLines: readonly string[];
  private readonly networkContext: Readonly<Record<string, unknown>> | undefined;
  private readonly reason: string | undefined;

  constructor(options: CommandApprovalDialogOptions) {
    super(
      {
        theme: options.theme,
        maxHeight: options.maxHeight,
        pendingCount: options.pendingCount,
        requestRender: options.requestRender,
        onDecide: options.onDecide,
        declineResult: { decision: "decline" },
      },
      buildCommandOptions(options.params),
    );
    this.params = options.params;
    this.commandLines = splitCommand(asString(options.params.command));
    this.networkContext = asRecord(options.params.networkApprovalContext) ?? undefined;
    this.reason = asString(options.params.reason) ?? undefined;
  }

  protected override title(): string {
    return this.networkContext === undefined ? "命令执行审批" : "网络访问审批";
  }

  protected override qualifier(): string | undefined {
    return this.params.kind === "humanCommand" ? "需本人一次性确认" : undefined;
  }

  protected override previewBody(_width: number): readonly string[] {
    if (this.networkContext !== undefined) return this.networkBody();
    const lines: string[] = [];
    if (this.reason !== undefined) lines.push(dim(`原因: ${this.reason}`));
    if (this.commandLines.length === 0) {
      lines.push(dim("（无命令内容）"));
      return lines;
    }
    if (this.commandLines.length > 1) {
      lines.push(dim(`多行脚本（共 ${String(this.commandLines.length)} 行）`));
    }
    lines.push(...this.commandBlock(this.commandLines.slice(0, PREVIEW_ROWS)));
    if (this.commandLines.length > PREVIEW_ROWS) {
      lines.push(dim("… 按 v 展开/滚动查看完整命令"));
    }
    return lines;
  }

  protected override fullBody(_width: number): readonly string[] {
    if (this.networkContext !== undefined) return this.networkBody();
    if (this.commandLines.length === 0) return [dim("（无命令内容）")];
    return this.commandBlock(this.commandLines);
  }

  private networkBody(): readonly string[] {
    const context = this.networkContext ?? {};
    const host = asString(context.host) ?? "?";
    const protocol = asString(context.protocol);
    const target = protocol === undefined ? `目标: ${host}` : `目标: ${host} (${protocol})`;
    const lines: string[] = [target];
    if (this.reason !== undefined) lines.push(dim(`原因: ${this.reason}`));
    return lines;
  }

  /** `$ ` on the first line, aligned continuation lines: never an empty `$` block. */
  private commandBlock(lines: readonly string[]): readonly string[] {
    return lines.map((line, index) => (index === 0 ? `$ ${line}` : `  ${line}`));
  }
}

function splitCommand(command: string | undefined): readonly string[] {
  if (command === undefined || command === "") return [];
  return command.split("\n");
}