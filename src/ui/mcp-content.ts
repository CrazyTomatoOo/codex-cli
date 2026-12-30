/**
 * The one text form of an MCP tool result (`timeline-layout.md` §2.4).
 *
 * The card renders inline images through dedicated `ImageCard` siblings, so every *text*
 * source of the same item — the card's `plainText()`, the full-view reader, `/export` and
 * full-card search — uses this module for the returned text and the image markers. One
 * marker format everywhere keeps copy, search and export from disagreeing with each other
 * (D4).
 */

export interface McpResultSummary {
  readonly text: string;
  /** MIME type of every inline image, in result order. */
  readonly images: readonly string[];
}

/** Splits a `{ content: [...] }` result into its text and its image MIME types. */
export function summarizeMcpResult(value: unknown): McpResultSummary {
  if (typeof value !== "object" || value === null) return { text: "", images: [] };
  const content = (value as { content?: unknown }).content;
  if (!Array.isArray(content)) return { text: "", images: [] };

  const texts: string[] = [];
  const images: string[] = [];
  for (const entry of content) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.text === "string") texts.push(record.text);
    else if (record.type === "image") {
      images.push(typeof record.mimeType === "string" ? record.mimeType : "image/png");
    }
  }
  return { text: texts.join("\n"), images };
}

/** The marker line for one inline image; empty MIME falls back to the bare marker. */
export function mcpImageMarker(mimeType: string | undefined): string {
  return mimeType === undefined || mimeType === "" ? "[图片]" : `[图片 ${mimeType}]`;
}
