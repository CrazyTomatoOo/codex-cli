import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isSafeLocalPath, openLocalFile, type SpawnLike } from "../src/ui/open-external.js";

describe("isSafeLocalPath", () => {
  it("accepts absolute local paths", () => {
    assert.equal(isSafeLocalPath("/tmp/screenshot.png"), true);
    assert.equal(isSafeLocalPath("/Users/tester/a b.jpg"), true);
  });

  it("rejects relative, empty and control-character paths", () => {
    assert.equal(isSafeLocalPath(""), false);
    assert.equal(isSafeLocalPath("relative.png"), false);
    assert.equal(isSafeLocalPath("./relative.png"), false);
    assert.equal(isSafeLocalPath("/tmp/evil\u0000.png"), false);
    assert.equal(isSafeLocalPath("/tmp/evil\n.png"), false);
    assert.equal(isSafeLocalPath("-dangerous"), false);
  });
});

describe("openLocalFile", () => {
  function recorder(): { calls: { command: string; args: readonly string[] }[]; spawn: SpawnLike } {
    const calls: { command: string; args: readonly string[] }[] = [];
    const spawn: SpawnLike = (command, args) => {
      calls.push({ command, args });
      return { unref: () => {}, on: () => {} };
    };
    return { calls, spawn };
  }

  it("uses open on macOS and xdg-open on Linux", () => {
    const mac = recorder();
    assert.equal(openLocalFile("/tmp/a.png", { platform: "darwin", spawn: mac.spawn }), true);
    assert.deepEqual(mac.calls, [{ command: "open", args: ["/tmp/a.png"] }]);

    const linux = recorder();
    assert.equal(openLocalFile("/tmp/a.png", { platform: "linux", spawn: linux.spawn }), true);
    assert.deepEqual(linux.calls, [{ command: "xdg-open", args: ["/tmp/a.png"] }]);
  });

  it("never launches for an unsafe path", () => {
    const { calls, spawn } = recorder();

    assert.equal(openLocalFile("relative.png", { platform: "darwin", spawn }), false);
    assert.equal(openLocalFile("/tmp/x\u0000.png", { platform: "linux", spawn }), false);
    assert.deepEqual(calls, []);
  });
});