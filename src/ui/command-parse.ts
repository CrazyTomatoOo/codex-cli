/**
 * Slash-command detection and argument tokenisation (`keybindings-and-commands.md` §5.2).
 *
 * Only a line that *starts* with `/` is a command candidate. A leading space is the user's
 * escape hatch for sending `/`-prefixed text to the model, so it is deliberately not a
 * command; nothing here decides what to do with plain text.
 */

export interface ParsedCommand {
  readonly name: string;
  readonly args: readonly string[];
}

const WHITESPACE = /\s/;

/**
 * Returns the command name (already lowercased) plus its tokens, or `undefined` when the
 * line is not a command candidate at all.
 */
export function parseCommandInput(raw: string): ParsedCommand | undefined {
  const trimmedStart = raw.trimStart();
  if (!trimmedStart.startsWith("/")) return undefined;
  // The user typed whitespace before `/`: send it to the model as ordinary text.
  if (trimmedStart !== raw) return undefined;

  const body = raw.slice(1);
  const match = /^([^\s]+)\s*([\s\S]*)$/.exec(body);
  if (match === null) return undefined;

  return { name: match[1]!.toLowerCase(), args: splitCommandArguments(match[2] ?? "") };
}

/**
 * Lightweight shell-like splitter: double quotes preserve inner spaces, `\"` becomes `"` and
 * `\\` becomes `\`. An unterminated quote is tolerated (it simply runs to the end of input).
 */
export function splitCommandArguments(input: string): string[] {
  const args: string[] = [];
  let current = "";
  let started = false;
  let inQuotes = false;

  for (let index = 0; index < input.length; index += 1) {
    const char = input[index]!;

    if (inQuotes) {
      const next = input[index + 1];
      if (char === "\\" && (next === '"' || next === "\\")) {
        current += next;
        index += 1;
        continue;
      }
      if (char === '"') {
        inQuotes = false;
        continue;
      }
      current += char;
      continue;
    }

    if (char === '"') {
      inQuotes = true;
      started = true;
      continue;
    }
    if (WHITESPACE.test(char)) {
      if (started) {
        args.push(current);
        current = "";
        started = false;
      }
      continue;
    }
    const next = input[index + 1];
    if (char === "\\" && (next === '"' || next === "\\")) {
      current += next;
      index += 1;
      started = true;
      continue;
    }
    current += char;
    started = true;
  }

  if (started) args.push(current);
  return args;
}

/** §5.2 fallback: the toast text for a command that matches neither a name nor an alias. */
export function unknownCommandMessage(name: string): string {
  return `未知命令 /${name}（输入 /help 查看命令）`;
}