import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { mapItem } from "../src/backend/codex-backend.js";

/**
 * A user message's `localImage` attachments must survive the protocol→StreamItem mapping; the
 * `/export --images` pipeline reads them from the session data model, so dropping them at the
 * seam would silently lose every attachment.
 */
describe("user message attachments", () => {
  it("keeps localImage paths from the protocol content array", () => {
    const item = mapItem({
      type: "userMessage",
      id: "u1",
      clientId: "c1",
      content: [
        { type: "text", text: "看这两张图", text_elements: [] },
        { type: "localImage", path: "/tmp/a.png" },
        { type: "image", url: "https://example.com/remote.png" },
        { type: "localImage", path: "/tmp/b.png" },
      ],
    });
    assert.equal(item?.kind, "user-message");
    if (item?.kind !== "user-message") return;
    assert.equal(item.text, "看这两张图");
    assert.deepEqual(item.imagePaths, ["/tmp/a.png", "/tmp/b.png"]);
  });

  it("omits the field for messages without local attachments", () => {
    const item = mapItem({ type: "userMessage", id: "u2", clientId: null, content: [{ type: "text", text: "hi" }] });
    assert.equal(item?.kind, "user-message");
    if (item?.kind !== "user-message") return;
    assert.equal(item.imagePaths, undefined);
  });
});