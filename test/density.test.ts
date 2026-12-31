import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  DENSITY_SPECS,
  densityIndicatorLabel,
  densitySpec,
  isDensityPreset,
  nextDensity,
} from "../src/ui/density.js";

describe("density preset table", () => {
  it("matches the spec's command and failure preview row counts exactly", () => {
    assert.deepEqual(
      ["compact", "standard", "verbose"].map((preset) => DENSITY_SPECS[preset as "compact"].commandOutputTail),
      [5, 15, 80],
    );
    assert.deepEqual(
      ["compact", "standard", "verbose"].map((preset) => DENSITY_SPECS[preset as "compact"].commandFailureTail),
      [10, 40, 150],
    );
  });

  it("matches the MCP parameter/return budgets", () => {
    assert.deepEqual(
      ["compact", "standard", "verbose"].map((preset) => DENSITY_SPECS[preset as "compact"].mcpParamLines),
      [1, 2, 15],
    );
    assert.deepEqual(
      ["compact", "standard", "verbose"].map((preset) => DENSITY_SPECS[preset as "compact"].mcpResultLines),
      [0, 8, 30],
    );
  });

  it("matches the web-search and diff budgets", () => {
    assert.deepEqual(
      ["compact", "standard", "verbose"].map((preset) => DENSITY_SPECS[preset as "compact"].webSearchResults),
      [0, 3, 20],
    );
    assert.deepEqual(
      ["compact", "standard", "verbose"].map((preset) => DENSITY_SPECS[preset as "compact"].diffSingleFileBudget),
      [10, 80, 400],
    );
  });

  it("matches the reasoning summary behaviour", () => {
    assert.equal(DENSITY_SPECS.compact.reasoning, "collapsed");
    assert.equal(DENSITY_SPECS.standard.reasoning, "expanded");
    assert.equal(DENSITY_SPECS.verbose.reasoning, "expanded-raw");
    assert.equal(DENSITY_SPECS.compact.reasoningCompactChars, 40);
  });
});

describe("density helpers", () => {
  it("cycles compact → standard → verbose → compact", () => {
    assert.equal(nextDensity("compact"), "standard");
    assert.equal(nextDensity("standard"), "verbose");
    assert.equal(nextDensity("verbose"), "compact");
  });

  it("recognises valid preset names only", () => {
    assert.equal(isDensityPreset("compact"), true);
    assert.equal(isDensityPreset("standard"), true);
    assert.equal(isDensityPreset("verbose"), true);
    assert.equal(isDensityPreset("huge"), false);
    assert.equal(isDensityPreset(undefined), false);
  });

  it("renders the plain-text footer indicator label", () => {
    assert.equal(densityIndicatorLabel("compact"), "密度:紧凑");
    assert.equal(densityIndicatorLabel("standard"), "密度:标准");
    assert.equal(densityIndicatorLabel("verbose"), "密度:详细");
  });

  it("looks up a preset's spec", () => {
    assert.equal(densitySpec("verbose").commandOutputTail, 80);
  });
});