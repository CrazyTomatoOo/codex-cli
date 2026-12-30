import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { DesktopNotifier, encodeDesktopNotification } from "../src/backend/notifications.js";

const title = "Codex TUI";
const body = "连接断开，自动重连失败";

describe("desktop notification encoding", () => {
  it("uses Kitty OSC 99 with base64 title and body for kitty", () => {
    const encoded = encodeDesktopNotification("kitty", title, body);
    assert.ok(encoded !== undefined);
    const titleB64 = Buffer.from(title, "utf8").toString("base64");
    const bodyB64 = Buffer.from(body, "utf8").toString("base64");
    assert.equal(
      encoded,
      `\x1b]99;i=codex-tui:d=0;${titleB64}\x1b\\` +
        `\x1b]99;i=codex-tui:d=1:p=body;${bodyB64}\x1b\\`,
    );
  });

  it("uses OSC 9 for iTerm, ghostty and WezTerm, never BEL", () => {
    for (const term of ["iTerm.app", "ghostty", "WezTerm"]) {
      const encoded = encodeDesktopNotification(term, title, body);
      assert.equal(encoded, `\x1b]9;${title}：${body}\x07`);
      assert.equal(encoded?.endsWith("\x07"), true, "OSC 9 terminates with BEL by protocol");
    }
  });

  it("sends nothing on unsupported terminals (no BEL fallback)", () => {
    assert.equal(encodeDesktopNotification("Apple_Terminal", title, body), undefined);
    assert.equal(encodeDesktopNotification("vscode", title, body), undefined);
    assert.equal(encodeDesktopNotification(undefined, title, body), undefined);
  });

  it("strips control characters from the OSC 9 payload", () => {
    const encoded = encodeDesktopNotification("WezTerm", "ti\x1b]0;tle", "bo\x07dy");
    assert.ok(encoded !== undefined);
    assert.equal(encoded.includes("\x1b]0;"), false);
    assert.equal(encoded.slice(6, -1).includes("\x07"), false);
  });

  it("honours the tui.toml desktop=false switch without touching the terminal", () => {
    const writes: string[] = [];
    const notifier = new DesktopNotifier({
      enabled: false,
      termProgram: "kitty",
      write: (data) => writes.push(data),
    });
    assert.equal(notifier.notify(title, body), false);
    assert.deepEqual(writes, []);
  });

  it("writes one silent notification when enabled and supported", () => {
    const writes: string[] = [];
    const notifier = new DesktopNotifier({
      enabled: true,
      termProgram: "iTerm.app",
      write: (data) => writes.push(data),
    });
    assert.equal(notifier.notify(title, body), true);
    assert.deepEqual(writes, [`\x1b]9;${title}：${body}\x07`]);

    const unsupported = new DesktopNotifier({
      enabled: true,
      termProgram: "xterm-256color",
      write: (data) => writes.push(data),
    });
    assert.equal(unsupported.notify(title, body), false);
    assert.equal(writes.length, 1, "unsupported terminals get no bytes at all");
  });
});