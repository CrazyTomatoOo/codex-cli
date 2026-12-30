/**
 * Newline-delimited JSON framing for the `codex app-server` stdio channel.
 *
 * Wire facts this module encodes (measured against codex-cli 0.180.0):
 * - one JSON object per `\n`-terminated line, UTF-8, no `\r` (still stripped defensively),
 * - the client must not send `"jsonrpc": "2.0"` — the protocol is not JSON-RPC 2.0,
 * - a malformed line produces **no** reply at all (the server only writes stderr), so the
 *   reader must never block on a response for a line it could not parse.
 */

/** `RequestId` on the wire: the server emits numeric ids, clients may send strings. */
export type RequestId = string | number;

export type DecodedLine =
  | { kind: "frame"; value: unknown }
  | { kind: "invalid"; line: string; error: string };

/**
 * Splits a byte stream into JSON frames. Holds a partial trailing line until its
 * terminator arrives, drops empty lines, and reports unparseable lines instead of
 * throwing so a single bad line cannot tear down the event loop.
 */
export class JsonLinesDecoder {
  private buffer = "";

  push(chunk: string): DecodedLine[] {
    this.buffer += chunk;
    const lines: DecodedLine[] = [];

    let newline = this.buffer.indexOf("\n");
    while (newline !== -1) {
      const raw = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      const decoded = decodeLine(raw);
      if (decoded) lines.push(decoded);
      newline = this.buffer.indexOf("\n");
    }
    return lines;
  }

  /** Flushes a trailing partial line, e.g. when the child exits mid-frame. */
  end(): DecodedLine[] {
    const raw = this.buffer;
    this.buffer = "";
    const decoded = decodeLine(raw);
    return decoded ? [decoded] : [];
  }
}

function decodeLine(rawLine: string): DecodedLine | undefined {
  const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
  if (line.trim() === "") return undefined;
  try {
    return { kind: "frame", value: JSON.parse(line) as unknown };
  } catch (error) {
    return { kind: "invalid", line, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Serializes one frame as a single newline-terminated line. */
export function encodeFrame(frame: Record<string, unknown>): string {
  return `${JSON.stringify(frame)}\n`;
}

/**
 * Encodes a client request. Deliberately never includes `"jsonrpc"`, and omits `params`
 * entirely when the method's params type is `undefined` (sending `params: null` is treated
 * as a missing field by the server).
 */
export function encodeRequest(id: RequestId, method: string, params?: unknown): string {
  const frame: Record<string, unknown> = { id, method };
  if (params !== undefined) frame.params = params;
  return encodeFrame(frame);
}

/** Encodes a client notification (`initialized` is the only one that exists). */
export function encodeNotification(method: string, params?: unknown): string {
  const frame: Record<string, unknown> = { method };
  if (params !== undefined) frame.params = params;
  return encodeFrame(frame);
}