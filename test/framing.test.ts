import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { JsonLinesDecoder, encodeNotification, encodeRequest } from "../src/protocol/framing.js";

const framesOf = (decoder: JsonLinesDecoder, chunk: string) =>
  decoder.push(chunk).filter((line) => line.kind === "frame");

const invalidOf = (decoder: JsonLinesDecoder, chunk: string) =>
  decoder.push(chunk).filter((line) => line.kind === "invalid");

describe("protocol framing: inbound", () => {
  it("buffers a half line until the terminator arrives", () => {
    const decoder = new JsonLinesDecoder();

    assert.deepEqual(decoder.push('{"id":1,"result"'), []);
    assert.deepEqual(framesOf(decoder, ":{}"), []);
    const [line] = decoder.push("}\n");
    assert.equal(line?.kind, "frame");
    assert.deepEqual(line?.kind === "frame" ? line.value : undefined, { id: 1, result: {} });
  });

  it("splits several frames delivered in one chunk", () => {
    const decoder = new JsonLinesDecoder();
    const lines = decoder.push('{"id":1,"result":{}}\n{"method":"initialized"}\n');

    assert.equal(lines.length, 2);
    assert.deepEqual(
      lines.map((line) => (line.kind === "frame" ? line.value : line.kind)),
      [{ id: 1, result: {} }, { method: "initialized" }],
    );
  });

  it("strips a trailing carriage return", () => {
    const decoder = new JsonLinesDecoder();
    const [line] = decoder.push('{"id":7,"result":{"ok":true}}\r\n');

    assert.deepEqual(line?.kind === "frame" ? line.value : undefined, { id: 7, result: { ok: true } });
  });

  it("skips blank lines without reporting them", () => {
    const decoder = new JsonLinesDecoder();
    const lines = decoder.push('\n\n{"id":1,"result":{}}\n\n');

    assert.deepEqual(lines.map((line) => line.kind), ["frame"]);
    assert.deepEqual(decoder.push("\n"), []);
  });

  it("tolerates a non-JSON line, reports it, and keeps decoding", () => {
    const decoder = new JsonLinesDecoder();
    const lines = decoder.push('not json at all\n{"id":2,"result":{}}\n');

    assert.deepEqual(lines.map((line) => line.kind), ["invalid", "frame"]);
    const invalid = lines[0];
    assert.equal(invalid?.kind === "invalid" ? invalid.line : undefined, "not json at all");
    assert.ok(invalid?.kind === "invalid" && invalid.error.length > 0);
  });

  it("reports a truncated final line when the stream ends", () => {
    const decoder = new JsonLinesDecoder();
    assert.deepEqual(decoder.push('{"id":1,"resu'), []);

    const [line] = decoder.end();
    assert.equal(line?.kind, "invalid");
    assert.equal(line?.kind === "invalid" ? line.line : undefined, '{"id":1,"resu');

    assert.deepEqual(decoder.end(), []);
  });
});

describe("protocol framing: outbound", () => {
  const parse = (encoded: string): Record<string, unknown> => {
    assert.ok(encoded.endsWith("\n"), "every outbound frame is newline terminated");
    assert.equal(encoded.indexOf("\n"), encoded.length - 1, "one frame per line");
    return JSON.parse(encoded) as Record<string, unknown>;
  };

  it("omits the jsonrpc field on requests", () => {
    const frame = parse(encodeRequest(3, "thread/start", { cwd: "/tmp" }));

    assert.deepEqual(frame, { id: 3, method: "thread/start", params: { cwd: "/tmp" } });
    assert.equal("jsonrpc" in frame, false);
  });

  it("omits the params key when a request takes none", () => {
    assert.deepEqual(parse(encodeRequest(0, "initialize")), { id: 0, method: "initialize" });
  });

  it("encodes the initialized notification with no id and no params", () => {
    assert.deepEqual(parse(encodeNotification("initialized")), { method: "initialized" });
  });

  it("encodes a notification with params and keeps them", () => {
    assert.deepEqual(parse(encodeNotification("thread/started", { threadId: "t" })), {
      method: "thread/started",
      params: { threadId: "t" },
    });
  });
});