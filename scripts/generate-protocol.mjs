#!/usr/bin/env node
/**
 * Regenerate the vendored `codex app-server` protocol types.
 *
 * This is a **manual** tool. Nothing in build/test/runtime calls it; the generated
 * types are committed under `src/protocol/generated/` and must stay reproducible.
 *
 *   npm run protocol:generate -- --codex-bin /path/to/codex
 *
 * Why the output is `.d.ts`:
 *   `generate-ts` emits type-only modules (`export type { X } from "./X"`) with
 *   extensionless relative specifiers. Importing them must never run them, so they
 *   are stored as declaration files: no runtime output, no dead JS in `dist/`.
 *
 * Why `generated/package.json` says `"type": "commonjs"`:
 *   Under `moduleResolution: nodenext`, an ESM-format TypeScript file may not use the
 *   extensionless relative imports that `generate-ts` produces. Marking the vendored
 *   tree as CommonJS-format TypeScript (it is only ever type-imported) is the one
 *   switch that lets the files stay byte-identical to the generator's output.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(repoRoot, "src", "protocol", "generated");
const versionFile = join(repoRoot, "src", "protocol", "protocol-version.txt");

const argv = process.argv.slice(2);
const binFlag = argv.indexOf("--codex-bin");
const codexBin = binFlag >= 0 ? argv[binFlag + 1] : process.env.CODEX_BIN || "codex";
if (binFlag >= 0 && !codexBin) {
  console.error("protocol:generate: --codex-bin requires a path");
  process.exit(2);
}

function run(args) {
  const result = spawnSync(codexBin, args, { encoding: "utf8" });
  if (result.error) {
    console.error(`protocol:generate: failed to run ${codexBin}: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) {
    console.error(`protocol:generate: ${codexBin} ${args.join(" ")} exited ${String(result.status)}`);
    if (result.stdout) console.error(result.stdout);
    if (result.stderr) console.error(result.stderr);
    process.exit(1);
  }
  return result.stdout ?? "";
}

const versionOutput = run(["--version"]);
const versionMatch = /(\d+)\.(\d+)\.(\d+)/.exec(versionOutput);
if (!versionMatch) {
  console.error(`protocol:generate: could not parse a version out of: ${versionOutput.trim()}`);
  process.exit(1);
}
const version = `${versionMatch[1]}.${versionMatch[2]}.${versionMatch[3]}`;

const scratch = mkdtempSync(join(tmpdir(), "codex-protocol-"));
try {
  run(["app-server", "generate-ts", "--out", scratch, "--experimental"]);

  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts")) files.push(relative(scratch, full));
    }
  };
  walk(scratch);
  if (files.length === 0) {
    console.error("protocol:generate: generator produced no .ts files");
    process.exit(1);
  }

  rmSync(outDir, { recursive: true, force: true });
  for (const rel of files) {
    const target = join(outDir, rel.replace(/\.ts$/, ".d.ts"));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, readFileSync(join(scratch, rel), "utf8"));
  }
  writeFileSync(
    join(outDir, "package.json"),
    `${JSON.stringify(
      {
        "//":
          "Vendored `codex app-server generate-ts` output is type-only TypeScript with extensionless relative imports; marking it CommonJS-format lets NodeNext resolution accept them. Never imported at runtime.",
        type: "commonjs",
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(versionFile, `${version}\n`);

  console.log(`protocol:generate: wrote ${files.length} type files for codex ${version} into ${relative(repoRoot, outDir)}`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}