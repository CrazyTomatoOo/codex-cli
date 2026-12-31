import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

import { OutputAccumulator } from "../src/backend/output-buffer.js";
import { CommandCard, type CommandStatus } from "../src/ui/cards/command.js";
import { createCardContext, type CardContext } from "../src/ui/cards/base-card.js";

const tempDirs: string[] = [];

after(async () => {
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true });
});

async function tempBuffer(): Promise<OutputAccumulator> {
  const dir = await mkdtemp(join(tmpdir(), "codex-tui-command-"));
  tempDirs.push(dir);
  return new OutputAccumulator({ spillPath: join(dir, "out.log"), maxMemoryLines: 5000 });
}

function makeCard(options: { command?: string; status?: CommandStatus; exitCode?: number | null; durationMs?: number | null } = {}): {
  card: CommandCard;
  context: CardContext;
  buffer: OutputAccumulator;
} {
  const context = createCardContext({ density: "standard" });
  const buffer = new OutputAccumulator();
  const card = new CommandCard({
    id: "cmd-1",
    context,
    command: options.command ?? "npm run build",
    output: buffer,
    status: options.status ?? "completed",
    exitCode: options.exitCode === undefined ? 0 : options.exitCode,
    durationMs: options.durationMs === undefined ? 400 : options.durationMs,
  });
  return { card, context, buffer };
}

const plain = (lines: readonly string[]): string[] => lines.map((line) => stripTerminalSequences(line));

const outputLine = (index: number): string => `line ${String(index).padStart(3, "0")}`;

function appendLines(buffer: OutputAccumulator, count: number): void {
  for (let index = 0; index < count; index++) buffer.append(`${outputLine(index)}\n`);
}

function bodyRows(card: CommandCard, width = 80): string[] {
  const lines = plain(card.render(width));
  return lines.slice(1, -1).map((line) => line.slice(2, -2).trimEnd());
}

describe("CommandCard header", () => {
  it("shows $ <first line> and a +N 行 marker for multi-line commands", () => {
    const { card } = makeCard({ command: "npm run build\nnode dist/cli.js\n--help" });
    const header = plain(card.render(80))[0] ?? "";

    assert.match(header, /\$ npm run build/);
    assert.match(header, /\+2 行/);
  });

  it("does not repeat the single-line command in the body", () => {
    const { card, buffer } = makeCard({ command: "echo hello" });
    buffer.append("hello\n");

    assert.equal(bodyRows(card).some((row) => row.includes("echo hello")), false);
    assert.equal(bodyRows(card).some((row) => row.includes("hello")), true);
  });

  it("renders the spinner, success, failure and declined badges", () => {
    const running = makeCard({ status: "inProgress", durationMs: null });
    const runningHeader = running.card.render(80)[0] ?? "";
    assert.match(stripTerminalSequences(runningHeader), /⠋ 运行中/);
    assert.match(runningHeader, /38;2;224;175;104/, "running is amber");

    const success = makeCard({ status: "completed", durationMs: 400 });
    assert.match(stripTerminalSequences(success.card.render(80)[0] ?? ""), /✓ 0\.4s/);
    assert.match(success.card.render(80)[0] ?? "", /38;2;158;206;106/, "success is green");

    const failure = makeCard({ status: "failed", exitCode: 1, durationMs: 3200 });
    assert.match(stripTerminalSequences(failure.card.render(80)[0] ?? ""), /✗ exit 1 · 3\.2s/);
    assert.match(failure.card.render(80)[0] ?? "", /38;2;247;118;142/, "failure is red");

    const declined = makeCard({ status: "declined" });
    assert.match(stripTerminalSequences(declined.card.render(80)[0] ?? ""), /⊘ declined/);
  });
});

describe("CommandCard output preview", () => {
  it("shows the spec's compact / standard / verbose tail budgets", () => {
    const { card, context, buffer } = makeCard();
    appendLines(buffer, 100);

    const expected: Record<string, number> = { compact: 5, standard: 15, verbose: 80 };
    for (const density of ["compact", "standard", "verbose"] as const) {
      context.density = density;
      const rows = bodyRows(card);
      const dataRows = rows.filter((row) => row.includes("line "));
      assert.equal(dataRows.length, expected[density], `${density} tail lines`);
      assert.match(rows[0] ?? "", new RegExp(`… 已省略上方 ${String(100 - (expected[density] ?? 0))} 行（共 100 行）`));
      assert.equal(dataRows.at(-1)?.trim(), outputLine(99));
    }
  });

  it("widens failed previews to 10 / 40 / 150 and keeps the red exit emphasis in standard", () => {
    const { card, context, buffer } = makeCard({ status: "failed", exitCode: 3, durationMs: 1000 });
    appendLines(buffer, 200);

    const expected: Record<string, number> = { compact: 10, standard: 40, verbose: 150 };
    for (const density of ["compact", "standard", "verbose"] as const) {
      context.density = density;
      const rows = bodyRows(card);
      assert.equal(rows.filter((row) => row.includes("line ")).length, expected[density], `${density} failure lines`);
    }

    context.density = "standard";
    assert.match(card.render(80)[0] ?? "", /38;2;247;118;142/, "failure border + exit are red");
  });

  it("uses the 200-row expanded budget when the user pins the card open", () => {
    const { card, buffer } = makeCard();
    appendLines(buffer, 500);
    card.togglePin();

    const rows = bodyRows(card);
    assert.equal(rows.filter((row) => row.includes("line ")).length, 200);
    assert.match(rows[0] ?? "", /已省略上方 300 行/);
  });

  it("reports no omitted-line marker when all output fits", () => {
    const { card, buffer } = makeCard();
    buffer.append("one\ntwo\n");

    const rows = bodyRows(card);
    assert.deepEqual(rows, ["one", "two"]);
  });

  it("reads only the tail budget, never the whole spilled buffer", () => {
    const { card, buffer } = makeCard();
    for (let index = 0; index < 6000; index++) buffer.append(`${outputLine(index)}\n`);

    assert.equal(buffer.spilled, true);
    const rows = bodyRows(card);
    assert.equal(rows.filter((row) => row.includes("line ")).length, 15);
    assert.match(rows[0] ?? "", /已省略上方 5985 行（共 6000 行）/);
  });
});

describe("CommandCard data sources", () => {
  it("updates in place when output and status change", () => {
    const { card, buffer } = makeCard({ status: "inProgress", durationMs: null });
    const first = card.render(80);

    buffer.append("building\n");
    assert.notEqual(card.render(80), first);

    card.update({ status: "completed", exitCode: 0, durationMs: 900 });
    const header = plain(card.render(80))[0] ?? "";
    assert.match(header, /✓ 0\.9s/);
  });

  it("replaces the streamed deltas with the authoritative completed output", async () => {
    const { card, buffer } = makeCard({ status: "inProgress" });
    buffer.append("partial garbage\n");
    card.update({ status: "completed", aggregatedOutput: "real output\n" });

    assert.equal(await card.readPlainText(), "npm run build\nreal output\n");
  });

  it("exposes a full-view document bound to the live buffer", async () => {
    const { card, buffer } = makeCard({ status: "inProgress" });
    const document = card.fullViewDocument();
    assert.ok(document);
    buffer.append("one\ntwo\n");

    assert.deepEqual(document.lines(), ["one", "two"]);
    assert.equal(await document.readPlainText?.(), "npm run build\none\ntwo\n");
  });

  it("exports ANSI-free raw command + output for search", async () => {
    const { card, buffer } = makeCard();
    buffer.append("ok\n");
    assert.equal(card.plainText(), "npm run build\nok\n");
    assert.equal(await card.readPlainText(), "npm run build\nok\n");
  });
});

describe("CommandCard width safety", () => {
  it("stays inside every width with a long CJK command and wide output", () => {
    const { card, buffer } = makeCard({ command: `中文字符命令 ${"x".repeat(120)}\nsecond line` });
    buffer.append(`${"中文输出内容".repeat(40)}\n`);

    for (let width = 1; width <= 64; width++) {
      for (const line of card.render(width)) {
        assert.ok(visibleWidth(line) <= width, `${width} columns: ${visibleWidth(line)}`);
      }
    }
  });
});