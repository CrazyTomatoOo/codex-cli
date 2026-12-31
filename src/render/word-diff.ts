import { diffWordsWithSpace } from "diff";

import type { DiffRow, InlineSegment } from "./diff-engine.js";

/**
 * Intra-line word diff for adjacent `-`/`+` rows (`timeline-layout.md` §6).
 *
 * jsdiff runs with the spec's explicit `{ timeout: 8 }`. A timeout, a thrown error, an
 * over-long line or a near-total rewrite (unrelated lines, the prototype's pairing defect)
 * all yield `undefined`, and the row keeps plain line-level syntax highlighting.
 */

export interface WordDiffResult {
  /** Segments of the old line, in order. */
  readonly removed: readonly InlineSegment[];
  /** Segments of the new line, in order. */
  readonly added: readonly InlineSegment[];
}

export type WordDiffFn = (oldText: string, newText: string) => WordDiffResult | undefined;

/** jsdiff is not worth a timeout probe on huge lines; 2000 chars is far past readable diff. */
export const MAX_WORD_DIFF_CHARS = 2_000;

/** Above this share of changed characters a pair is a rewrite, not an edit. */
const MAX_CHANGED_RATIO = 0.8;

export const wordDiff: WordDiffFn = (oldText, newText) => {
  if (oldText.length > MAX_WORD_DIFF_CHARS || newText.length > MAX_WORD_DIFF_CHARS) return undefined;

  let changes;
  try {
    changes = diffWordsWithSpace(oldText, newText, { timeout: 8 });
  } catch {
    return undefined;
  }
  if (changes === undefined) return undefined;

  const removed: InlineSegment[] = [];
  const added: InlineSegment[] = [];
  let removedChanged = 0;
  let addedChanged = 0;

  for (const change of changes) {
    if (change.removed) {
      removed.push({ text: change.value, changed: true });
      removedChanged += change.value.length;
    }
    if (change.added) {
      added.push({ text: change.value, changed: true });
      addedChanged += change.value.length;
    }
    if (!change.added && !change.removed) {
      removed.push({ text: change.value, changed: false });
      added.push({ text: change.value, changed: false });
    }
  }

  if (isRewrite(removedChanged, oldText.length) && isRewrite(addedChanged, newText.length)) return undefined;
  return { removed, added };
};

function isRewrite(changedChars: number, length: number): boolean {
  return length > 0 && changedChars / length > MAX_CHANGED_RATIO;
}

/**
 * Pairs a contiguous `-` block with the `+` block that immediately follows it, 1:1 up to
 * `min(deletes, adds)`. Returns a copy; the input rows are never mutated.
 */
export function attachInlineSegments(rows: readonly DiffRow[], differ: WordDiffFn = wordDiff): DiffRow[] {
  const out = rows.map((row) => ({ ...row }));
  let index = 0;

  while (index < out.length) {
    if (out[index]?.kind !== "del") {
      index += 1;
      continue;
    }
    let delEnd = index;
    while (delEnd < out.length && out[delEnd]?.kind === "del") delEnd += 1;
    let addEnd = delEnd;
    while (addEnd < out.length && out[addEnd]?.kind === "add") addEnd += 1;
    const pairs = Math.min(delEnd - index, addEnd - delEnd);

    for (let pair = 0; pair < pairs; pair++) {
      const delRow = out[index + pair];
      const addRow = out[delEnd + pair];
      if (delRow === undefined || addRow === undefined) continue;

      let result: WordDiffResult | undefined;
      try {
        result = differ(delRow.text, addRow.text);
      } catch {
        result = undefined;
      }
      if (result === undefined) continue;
      out[index + pair] = { ...delRow, segs: result.removed };
      out[delEnd + pair] = { ...addRow, segs: result.added };
    }
    index = addEnd > delEnd ? addEnd : delEnd + 1;
  }
  return out;
}