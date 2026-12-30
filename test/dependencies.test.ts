import { describe, it } from "node:test";
import assert from "node:assert/strict";

/**
 * The spec pins these libraries (they were chosen and benchmarked during research), so a
 * missing dependency must fail loudly here rather than surface in a later rendering ticket.
 */
describe("runtime dependencies", () => {
  it("exposes the pi-tui components the UI builds on", async () => {
    const piTui = await import("@earendil-works/pi-tui");
    for (const name of ["TuiAltScreen", "VStack", "ScrollView", "Markdown", "Editor", "visibleWidth", "truncateToWidth"]) {
      assert.equal(name in piTui, true, `pi-tui exports ${name}`);
    }
  });

  it("exposes highlight.js and jsdiff entry points", async () => {
    const hljs = await import("highlight.js");
    assert.equal(typeof (hljs.default.highlight ?? hljs.default.highlightAuto), "function");

    const diff = await import("diff");
    assert.equal(typeof diff.diffLines, "function");
    assert.equal(typeof diff.diffWordsWithSpace, "function");
  });

  it("exposes lovely-mermaid, pngjs and the photon transcoder", async () => {
    const mermaid = await import("lovely-mermaid");
    assert.equal(typeof mermaid.render, "function");

    const pngjs = await import("pngjs");
    assert.equal(typeof pngjs.PNG, "function");

    const photon = await import("@silvia-odwyer/photon-node");
    assert.ok(Object.keys(photon).length > 0, "photon-node exposes the wasm bindings");
  });

  it("uses an ESM TOML parser", async () => {
    const toml = await import("smol-toml");
    assert.equal(typeof toml.parse, "function");
    assert.equal(typeof toml.stringify, "function");
  });
});
