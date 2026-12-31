import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { SessionStore } from "../src/backend/session-store.js";
import {
  buildSessionMarkdown,
  defaultExportFileName,
  type ExportMeta,
} from "../src/ui/export/markdown-export.js";

const THREAD = "01a2c761-9004-7892-bd68-22997978cdaa";
const META: ExportMeta = {
  threadId: THREAD,
  exportedAt: new Date("2026-03-04T05:06:07.000Z"),
  model: "gpt-6.3-astra",
  reasoningEffort: "medium",
  cwd: "/tmp/codex-tui-work",
  gitBranch: "ticket/24-search-export",
  codexVersion: "0.180.0",
};

const outputLines = Array.from({ length: 200 }, (_, index) => `output line ${String(index + 1)}`);

function buildStore(): SessionStore {
  const store = new SessionStore({ threadId: THREAD, historyMode: "paginated" });
  store.applyNotification("turn/started", {
    threadId: THREAD,
    turn: { id: "turn-1", status: "inProgress", items: [], error: null, startedAt: null, completedAt: null },
  });
  store.applyNotification("item/completed", {
    threadId: THREAD,
    turnId: "turn-1",
    item: {
      type: "userMessage",
      id: "u1",
      clientId: null,
      content: [
        { type: "text", text: "把 **README** 补上安装说明" },
        { type: "localImage", path: "/tmp/shots/before.png" },
      ],
    },
  });
  store.applyNotification("item/completed", {
    threadId: THREAD,
    turnId: "turn-1",
    item: {
      type: "userMessage",
      id: "u2",
      clientId: "steer-1",
      content: [{ type: "text", text: "顺便跑一下测试" }],
    },
  });
  store.applyNotification("item/completed", {
    threadId: THREAD,
    turnId: "turn-1",
    item: { type: "reasoning", id: "r1", summary: ["先读 README", "再补安装段落"], content: ["RAW 推理不导出"] },
  });
  store.applyNotification("item/completed", {
    threadId: THREAD,
    turnId: "turn-1",
    item: {
      type: "commandExecution",
      id: "c1",
      command: "npm test",
      cwd: "/tmp/codex-tui-work",
      status: "completed",
      aggregatedOutput: outputLines.join("\n"),
      exitCode: 0,
      durationMs: 1_234,
    },
  });
  store.applyNotification("item/completed", {
    threadId: THREAD,
    turnId: "turn-1",
    item: {
      type: "fileChange",
      id: "f1",
      status: "completed",
      changes: [
        {
          path: "README.md",
          kind: { type: "update" },
          diff: "@@ -1,2 +1,4 @@\n # Demo\n+## 安装\n+npm ci\n",
        },
      ],
    },
  });
  store.applyNotification("item/completed", {
    threadId: THREAD,
    turnId: "turn-1",
    item: {
      type: "mcpToolCall",
      id: "m1",
      server: "github",
      tool: "get_issue",
      status: "completed",
      arguments: { number: 24 },
      result: { content: [{ type: "text", text: "ticket body" }, { type: "image", data: "AAA", mimeType: "image/png" }] },
      error: null,
      durationMs: 88,
    },
  });
  store.applyNotification("item/completed", {
    threadId: THREAD,
    turnId: "turn-1",
    item: { type: "webSearch", id: "w1", query: "markdown details 语法", action: null, results: [{ title: "Details", url: "https://example.com/details" }] },
  });
  store.applyNotification("item/completed", {
    threadId: THREAD,
    turnId: "turn-1",
    item: { type: "agentMessage", id: "a1", text: "已补好：\n\n```bash\nnpm ci\n```\n", phase: null },
  });
  store.applyNotification("turn/plan/updated", {
    threadId: THREAD,
    turnId: "turn-1",
    plan: [
      { step: "读 README", status: "completed" },
      { step: "补安装段落", status: "completed" },
      { step: "跑测试", status: "pending" },
    ],
  });
  store.applyNotification("turn/completed", {
    threadId: THREAD,
    turn: { id: "turn-1", status: "completed", items: [], error: null, startedAt: null, completedAt: null },
  });

  store.applyNotification("turn/started", {
    threadId: THREAD,
    turn: { id: "turn-2", status: "inProgress", items: [], error: null, startedAt: null, completedAt: null },
  });
  store.applyNotification("item/completed", {
    threadId: THREAD,
    turnId: "turn-2",
    item: { type: "userMessage", id: "u3", clientId: null, content: [{ type: "text", text: "再补一个进阶段落" }] },
  });
  store.applyNotification("item/completed", {
    threadId: THREAD,
    turnId: "turn-2",
    item: { type: "agentMessage", id: "a2", text: "写完了。", phase: null },
  });
  store.applyNotification("turn/plan/updated", {
    threadId: THREAD,
    turnId: "turn-2",
    plan: [{ step: "补进阶段落", status: "inProgress" }],
  });
  store.applyNotification("turn/completed", {
    threadId: THREAD,
    turn: {
      id: "turn-2",
      status: "failed",
      items: [],
      error: { message: "rate limited", codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 429 } }, additionalDetails: null },
      startedAt: null,
      completedAt: null,
    },
  });
  return store;
}

describe("full archive markdown", () => {
  it("writes the metadata header from the session model", async () => {
    const markdown = await buildSessionMarkdown(buildStore().turns, META, {});
    assert.match(markdown, /^# Codex 会话记录\n/);
    assert.match(markdown, /01a2c761-9004-7892-bd68-22997978cdaa/);
    assert.match(markdown, /2026-03-04T05:06:07\.000Z/);
    assert.match(markdown, /gpt-6\.3-astra/);
    assert.match(markdown, /medium/);
    assert.match(markdown, /\/tmp\/codex-tui-work/);
    assert.match(markdown, /ticket\/24-search-export/);
    assert.match(markdown, /0\.180\.0/);
  });

  it("exports users (steer marked), attachments, assistant source and reasoning in details", async () => {
    const markdown = await buildSessionMarkdown(buildStore().turns, META, {});
    assert.match(markdown, /### 用户/);
    assert.match(markdown, /（插话）/);
    assert.match(markdown, /\/tmp\/shots\/before\.png/);
    assert.match(markdown, /已补好：/);
    assert.match(markdown, /```bash\nnpm ci\n```/);
    assert.match(markdown, /<details><summary>思考摘要<\/summary>/);
    assert.match(markdown, /先读 README/);
    assert.equal(markdown.includes("RAW 推理不导出"), false, "raw reasoning is never exported");
  });

  it("writes the full untruncated command output, complete diff, MCP and web-search details", async () => {
    const markdown = await buildSessionMarkdown(buildStore().turns, META, {});
    assert.match(markdown, /```bash\nnpm test\n```/);
    assert.match(markdown, /<details><summary>输出（200 行）<\/summary>/);
    assert.match(markdown, /output line 1\n/);
    assert.match(markdown, /output line 200/);
    assert.match(markdown, /exit 0/);
    assert.match(markdown, /```diff\n@@ -1,2 \+1,4 @@/);
    assert.match(markdown, /\+## 安装/);
    assert.match(markdown, /github\/get_issue/);
    assert.match(markdown, /"number": 24/);
    assert.match(markdown, /ticket body/);
    assert.match(markdown, /\[图片 image\/png\]/, "inline images use the same marker as the card");
    assert.match(markdown, /\[Details\]\(https:\/\/example\.com\/details\)/);
    assert.match(markdown, /- \[x\] 读 README/);
    assert.match(markdown, /- \[ \] 跑测试/);
    assert.match(markdown, /> Turn 失败：rate limited/);
  });

  it("contains no ANSI escapes, box drawing or truncation ellipsis from rendered rows", async () => {
    const markdown = await buildSessionMarkdown(buildStore().turns, META, {});
    assert.equal(markdown.includes("\x1b["), false);
    assert.equal(markdown.includes("\x1b]"), false);
    for (const glyph of ["╭", "╮", "│", "╰", "┃", "▎"]) {
      assert.equal(markdown.includes(glyph), false, `no card chrome (${glyph})`);
    }
    assert.equal(markdown.includes("… 已省略"), false);
  });

  it("uses an injected full-output reader (spilled buffer read back from disk)", async () => {
    const read: string[] = [];
    const markdown = await buildSessionMarkdown(buildStore().turns, META, {
      commandOutput: (item) => {
        read.push(item.id);
        return Promise.resolve("disk line 1\ndisk line 2");
      },
    });
    assert.deepEqual(read, ["c1"]);
    assert.match(markdown, /disk line 2/);
    assert.match(markdown, /<details><summary>输出（2 行）<\/summary>/);
  });

  it("copies image attachments with a resolver and references them relatively", async () => {
    const markdown = await buildSessionMarkdown(buildStore().turns, META, {
      imagePath: (path) => `codex-session-assets/${path.split("/").pop() ?? "image"}`,
    });
    assert.match(markdown, /codex-session-assets\/before\.png/);
    assert.equal(markdown.includes("/tmp/shots/before.png"), false);
  });

  it("flags a partial archive with a prominent blockquote before the metadata", async () => {
    const markdown = await buildSessionMarkdown(buildStore().turns, META, {
      partial: { loadedTurns: 2, error: "timeout" },
    });
    const warning = markdown.indexOf("> 注意：本导出仅包含最近已加载的 2 轮");
    const metadata = markdown.indexOf("- 会话 ID：");
    assert.ok(warning > 0, "warning present");
    assert.ok(warning < metadata, "warning sits above the metadata list");
    assert.match(markdown, /更早历史拉取失败未完成/);
  });
});

describe("compact markdown", () => {
  it("exports only user + assistant + the final plan", async () => {
    const markdown = await buildSessionMarkdown(buildStore().turns, META, { compact: true });
    assert.match(markdown, /把 \*\*README\*\* 补上安装说明/);
    assert.match(markdown, /再补一个进阶段落/);
    assert.match(markdown, /已补好：/);
    // The final plan comes from the newest turn that has one.
    assert.match(markdown, /- \[ \] 补进阶段落/);
    // Everything heavy is gone.
    for (const absent of ["npm test", "output line 1", "@@ -1,2", "思考摘要", "github/get_issue", "详情", "Details"]) {
      assert.equal(markdown.includes(absent), false, `compact omits ${absent}`);
    }
  });
});

describe("default file name", () => {
  it("uses the timestamp and the first eight thread id characters", () => {
    assert.equal(defaultExportFileName(THREAD, new Date(2026, 2, 4, 5, 6, 7)), "codex-session-20260304-050607-01a2c761.md");
  });
});