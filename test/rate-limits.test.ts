import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { RateLimitPoller, parseRateLimits, rateWindowLabel } from "../src/ui/rate-limits.js";

const response = {
  rateLimits: {
    limitId: "codex",
    primary: { usedPercent: 18, windowDurationMins: 300, resetsAt: 1 },
    secondary: { usedPercent: 36, windowDurationMins: 10_080, resetsAt: 2 },
  },
  rateLimitsByLimitId: null,
};

describe("parseRateLimits", () => {
  it("maps the primary/secondary windows to labels and remaining percentages", () => {
    assert.deepEqual(parseRateLimits(response), [
      { label: "5h", remainingPercent: 82 },
      { label: "周", remainingPercent: 64 },
    ]);
  });

  it("falls back to the multi-bucket view when the flat payload is absent", () => {
    const parsed = parseRateLimits({
      rateLimitsByLimitId: {
        codex: { primary: { usedPercent: 95, windowDurationMins: 60 } },
      },
    });
    assert.deepEqual(parsed, [{ label: "1h", remainingPercent: 5 }]);
  });

  it("clamps and skips malformed windows instead of throwing", () => {
    assert.deepEqual(parseRateLimits({ rateLimits: { primary: { usedPercent: 130 }, secondary: {} } }), [
      { label: "额度", remainingPercent: 0 },
    ]);
    assert.deepEqual(parseRateLimits("nope"), []);
    assert.deepEqual(parseRateLimits({}), []);
  });

  it("labels common quota windows", () => {
    assert.equal(rateWindowLabel(300), "5h");
    assert.equal(rateWindowLabel(60), "1h");
    assert.equal(rateWindowLabel(1440), "24h");
    assert.equal(rateWindowLabel(10_080), "周");
    assert.equal(rateWindowLabel(90), "90m");
    assert.equal(rateWindowLabel(null), "额度");
  });
});

describe("RateLimitPoller", () => {
  it("fetches at most once per 30 seconds", async () => {
    let requests = 0;
    const updates: unknown[] = [];
    const poller = new RateLimitPoller({
      request: () => {
        requests += 1;
        return Promise.resolve(response);
      },
      onUpdate: (windows) => updates.push(windows),
    });

    assert.equal(await poller.poll(1_000), true);
    assert.equal(await poller.poll(1_000 + 10_000), false, "inside the coalescing window");
    assert.equal(requests, 1);

    assert.equal(await poller.poll(1_000 + 30_000), true);
    assert.equal(requests, 2);
    assert.equal(updates.length, 2);
  });

  it("coalesces concurrent calls into the same in-flight request", async () => {
    let resolveRequest: (value: unknown) => void = () => {};
    let requests = 0;
    const poller = new RateLimitPoller({
      request: () => {
        requests += 1;
        return new Promise((resolve) => {
          resolveRequest = resolve;
        });
      },
      onUpdate: () => {},
    });

    const first = poller.poll(0);
    const second = poller.poll(0);
    resolveRequest(response);

    assert.deepEqual(await Promise.all([first, second]), [true, true]);
    assert.equal(requests, 1);
  });

  it("swallows request failures and lets a later poll retry", async () => {
    let calls = 0;
    const poller = new RateLimitPoller({
      request: () => {
        calls += 1;
        return calls === 1 ? Promise.reject(new Error("offline")) : Promise.resolve(response);
      },
      onUpdate: () => {},
    });

    assert.equal(await poller.poll(0), false);
    assert.equal(await poller.poll(31_000), true);
  });
});