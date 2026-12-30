import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  parseCommandInput,
  splitCommandArguments,
  unknownCommandMessage,
} from "../src/ui/command-parse.js";
import { findSlashCommand, SLASH_COMMANDS } from "../src/ui/slash-commands.js";

/**
 * §5.2 — command detection, tokenisation and the unknown-command fallback.
 *
 * The escape hatch matters as much as the happy path: a leading space must reach the model
 * as ordinary text, and an unknown command must neither be sent nor clear the Editor.
 */

describe("command detection", () => {
  it("treats only a line that starts with / as a command candidate", () => {
    const parsed = parseCommandInput("/quit");
    assert.deepEqual(parsed, { name: "quit", args: [] });
    assert.equal(parseCommandInput("hello /quit"), undefined);
    assert.equal(parseCommandInput(""), undefined);
  });

  it("sends an intentionally space-prefixed slash line to the model as plain text", () => {
    assert.equal(parseCommandInput(" /quit"), undefined, "the escape hatch");
    assert.equal(parseCommandInput("   /export a.md"), undefined);
  });

  it("lowercases the command name and stops at the first whitespace", () => {
    assert.deepEqual(parseCommandInput("/MODEL"), { name: "model", args: [] });
    assert.deepEqual(parseCommandInput("/export   out.md"), { name: "export", args: ["out.md"] });
    assert.deepEqual(parseCommandInput("/quit\n"), { name: "quit", args: [] });
  });

  it("keeps a bare slash from becoming a command", () => {
    assert.equal(parseCommandInput("/"), undefined);
    assert.equal(parseCommandInput("/   "), undefined);
  });
});

describe("argument tokenizer", () => {
  it("splits on whitespace", () => {
    assert.deepEqual(splitCommandArguments("a b  c"), ["a", "b", "c"]);
    assert.deepEqual(splitCommandArguments(""), []);
  });

  it("keeps spaces inside double quotes", () => {
    assert.deepEqual(splitCommandArguments('"my file.md" --force'), ["my file.md", "--force"]);
  });

  it("unescapes \\\" and \\\\", () => {
    assert.deepEqual(splitCommandArguments('"a \\"quote\\" b"'), ['a "quote" b']);
    assert.deepEqual(splitCommandArguments('"C:\\\\tmp"'), ["C:\\tmp"]);
  });

  it("keeps an explicit empty argument", () => {
    assert.deepEqual(splitCommandArguments('"" x'), ["", "x"]);
  });

  it("is forgiving with an unterminated quote", () => {
    assert.deepEqual(splitCommandArguments('"a b'), ["a b"]);
  });

  it("is used by the command parser for the argument tail", () => {
    assert.deepEqual(parseCommandInput('/export "my file.md" --force'), {
      name: "export",
      args: ["my file.md", "--force"],
    });
  });
});

describe("command table", () => {
  it("contains every command from §5", () => {
    const names = SLASH_COMMANDS.map((spec) => spec.name);
    for (const name of [
      "new",
      "resume",
      "retry",
      "reconnect",
      "quit",
      "model",
      "density",
      "theme",
      "card-style",
      "context-style",
      "expand-all",
      "collapse-all",
      "reset-pins",
      "search",
      "search-full",
      "prompt-prev",
      "prompt-next",
      "export",
      "export-clipboard",
      "reload-keys",
      "logs",
      "help",
    ]) {
      assert.ok(names.includes(name), `/${name} is registered`);
    }
  });

  it("records the documented aliases and argument hints", () => {
    assert.deepEqual(findSlashCommand("exit")?.name, "quit");
    assert.deepEqual(findSlashCommand("style")?.name, "card-style");
    assert.deepEqual(findSlashCommand("copy-session")?.name, "export-clipboard");
    assert.equal(findSlashCommand("model")?.argumentHint, "[modelId]");
    assert.equal(findSlashCommand("export")?.argumentHint, "[路径] [--compact] [--images] [--force]");
    assert.equal(findSlashCommand("logs")?.argumentHint, undefined);
  });

  it("formats the unknown-command toast exactly as the spec does", () => {
    assert.equal(unknownCommandMessage("nope"), "未知命令 /nope（输入 /help 查看命令）");
  });
});