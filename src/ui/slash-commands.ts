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