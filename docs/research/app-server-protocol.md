# Codex app-server 协议字段与渲染事件映射调研（0.180.x）

- 目标版本：Codex `0.180.0`（上游 tag `rust-v0.180.0`，本机 `codex --version` 实测 `codex-cli 0.180.0`）
- 调研日期：2026-12-30
- 目标客户端：Node.js / TypeScript + pi-tui `TuiAltScreen`，通过 stdio 与 `codex app-server` 双向通信（无 `"jsonrpc": "2.0"` 的 JSON-RPC 变体）
- 关联票据：[CrazyTomatoOo/codex-cli#2](https://github.com/CrazyTomatoOo/codex-cli/issues/2)

## 证据来源与核实方法

本报告所有字段名、类型、stable/experimental 归属与运行时行为均由以下三类一手证据交叉核实，未使用二手博客或记忆推断：

1. **本机 `0.180.0` 二进制导出的类型与 Schema**：
   - `codex app-server generate-ts --out <dir>`（默认，**不含** experimental）：生成 **849** 个 `.ts` 文件；与 tag 内置 `codex-rs/app-server-protocol/schema/typescript/` 执行 `diff -rq` 完全一致（退出码 0）。
   - `codex app-server generate-ts --experimental --out <dir>`：生成 **1040** 个 `.ts` 文件（`--experimental` CLI flag 源码说明为 "Include experimental methods and fields in the generated output"）。
   - `codex app-server generate-json-schema [--experimental] --out <dir>`：导出 JSON Schema。
2. **上游 `rust-v0.180.0` Rust 源码**：重点阅读 `codex-rs/app-server-protocol`、`codex-rs/app-server`、`codex-rs/app-server-transport`、`codex-rs/thread-store`、`codex-rs/features`。下文源码链接均固定到 `rust-v0.180.0` tag 与行号。
3. **本机真实 stdio JSONL 探针**（不发起模型推理请求，避免消耗额度/改变远端状态；临时会话使用 `ephemeral: true`，探测过程未在磁盘遗留 rollout 文件）：
   - 实测 `initialize` 握手（带/不带 `capabilities`）、握手前请求报错、`initialized` 通知、请求携带 `"jsonrpc": "2.0"` 的兼容性；
   - 实测 `experimentalApi: false`（或省略 capabilities）下发送实验字段时的错误码与精确 message；
   - 实测 `experimentalApi: false` 与 `true` 下普通响应对象的实际下发键集合；
   - 实测 `thread/list`、`thread/turns/list`、`thread/items/list`、`thread/resume`（`excludeTurns` + `initialTurnsPage`）、`thread/fork`、`turn/steer`、`turn/interrupt`、`model/list`、`account/read`、`account/rateLimits/read` 的真实 wire 返回。

交叉参考的官方在线文档为 [Codex App Server](https://developers.openai.com/codex/app-server)。注意：**在线文档是滚动最新版，与 `0.180.0` 二进制/源码存在多处漂移**（本文第 8 节集中列出差异），实现时以 `0.180.0` 类型导出与运行时源码为准。

---

## 0. 最重要的结论与坑（速览）

1. **`generate-ts` 默认剔除 experimental 方法和字段，必须显式加 `--experimental` 才能生成完整类型**。stable 导出只有 849 个文件（`ClientRequest` 114 个 method），`--experimental` 有 1040 个文件（`ClientRequest` 200 个 method）。
2. **`generate-ts` 的过滤在 `ServerNotification` 上有缺口**：默认导出与 `--experimental` 导出的 `ServerNotification.ts` 方法集合**完全相同（90 个）**，包含 `thread/queue/changed`、`thread/settings/updated` 等实验通知；但运行时连接若未开 `experimentalApi: true`，服务端会在投递前丢弃这些实验通知。而本票据关心的所有渲染/状态栏通知本身全部是 **stable**。
3. **普通响应里的 experimental 字段在 `experimentalApi: false` 下照样会下发！** 源码只对**入站请求**做 `experimental_reason()` 拦截，普通响应按实际 Rust struct 直接序列化，不做响应字段剥离。实测 `experimentalApi: false` 下 `Thread` 仍带 `environments`、`extra`、`canAcceptDirectInput`、`daybreakEnabled`、`daybreakProgramPropagationEnrolled`；`thread/start` 响应仍带 `activePermissionProfile`、`multiAgentMode`、`runtimeWorkspaceRoots`；`account/read` 仍带 `workspaceRouting`；`thread/turns/list` 元素仍带 `metadata`（常为空 `null`）。**唯一显式剥离出站实验字段的是命令审批请求参数**（`additionalPermissions` 和 `availableDecisions`）。
4. **命令审批的 `availableDecisions` 是 experimental 字段**（`CommandExecutionRequestApprovalParams.availableDecisions`），与当前在线文档容易给人留下的印象不符。不开 `experimentalApi` 时 stable TS 参数类型中没有它，运行时服务端也会把它剥掉；客户端必须自行提供默认候选决策（`accept` / `acceptForSession` / `decline` / `cancel`）。`item/fileChange/requestApproval` 则**从来没有** `availableDecisions` 字段。
5. **`thread/items/list` 参数陷阱**：`deferImages` 是 experimental 字段（不在 stable TS 中）；`deferOutput` 虽出现在 stable TS 参数类型中，但其内部字段 `commandExecution` / `mcpToolCall` 标了 `#[experimental]`，stable 下只要传非 false 值仍报 `-32600`（`thread/items/list.deferOutput.commandExecution requires experimentalApi capability`）。`thread/turns/list` 的 `itemsView` 默认是 `"summary"` 而不是 `"full"`。
6. **分页历史返回形态**：
   - `thread/resume` 的 `excludeTurns: true` 是 **stable**（实测 `thread.turns` 为 `[]`）；`initialTurnsPage` 是 experimental，开启后响应带 `initialTurnsPage: { data: Turn[], nextCursor, backwardsCursor }`（其中 `Turn` 无 `metadata`）。`turnsBackwardsCursor`、`itemsBackwardsCursor`、`itemsRevision` 本身在 stable TS 中就有。
   - `thread/turns/list` 对真实持久化的 paginated 线程**无需先 `thread/resume`** 即可分页（实测成功），返回 `data: ThreadTurnsListTurn[]`（运行时元素比 TS 多一个 `metadata` 键）；不存在的 threadId 会走 legacy 回放回退并报 `-32600 "thread not loaded: <id>"`，`ephemeral: true` 线程不支持并报 `-32600`。
   - `thread/items/list` 的 `cursor` 类型是 `string | { type: "item", itemId: string }`（**可以是对象**，实测响应返回的是不透明 JSON 字符串）。对不存在的假 threadId 实测返回 `-32601 "thread/items/list is not supported yet"`（底层 `ThreadStoreError::Unsupported` 被映射为 `-32601`）。
7. **Plan 有两套完全独立的通道，不要混为一谈**：
   - `turn/plan/updated`（stable）：payload `{ threadId, turnId, explanation: string | null, plan: [{ step, status }] }`，`status` 枚举为 `"pending" | "inProgress" | "completed"`。它由 **`update_plan` 工具**触发（源码注释明确说明它是 todo/checklist 工具，与 plan mode 无关），且 `update_plan` 工具需要配置 `tools.update_plan.enabled = true` 才注册（默认配置下未开启）。
   - Plan 模式的计划提案文本：**`ThreadItem` 的 `plan` item 是 `{ type: "plan", id, text }`（一整段文本，不是步骤数组！）**，流式增量走 `item/plan/delta`（`{ threadId, turnId, itemId, delta }`），最终以 `item/completed` 的 `plan.text` 为准（官方文档明确提示 delta 拼接结果不一定等于最终文本）。Plan 模式下 `thread/prepareApprovedPlan` 是 experimental 方法。
8. **推理通知没有 `partIndex`**：原始推理方法名是 `item/reasoning/textDelta`（不是 `rawTextDelta`），字段为 `contentIndex`（对应 `reasoning` item 的 `content: string[]`）；摘要方法是 `item/reasoning/summaryTextDelta`（`summaryIndex`）和 `item/reasoning/summaryPartAdded`（`summaryIndex`），对应 `reasoning` item 的 `summary: string[]`。
9. **审批/交互请求的真实稳定与兼容形态**：
   - 5 个 v2 审批/交互方法全部在 stable `ServerRequest` 中（`item/tool/requestUserInput` 注释和在线文档写 experimental，但**未加 `#[experimental]` 宏**，传输层不做 `experimentalApi` 门控；它默认由 core 工具开关 `tools.experimental_request_user_input.enabled` 注册，默认 true）。
   - `execCommandApproval` 和 `applyPatchApproval` 虽保留在 `ServerRequest` 类型定义中（10 个方法之一），但标记 `DEPRECATED`，**0.180.0 `app-server` 非测试代码没有任何发送调用点**，仅用于 legacy v1 turn 入口；走 `turn/start` 的 TUI 不会收到。`ApplyPatchApprovalRequest` 与 `ExecApprovalRequest` 核心事件在 app-server 中都映射为 v2 审批请求。
   - 审批类回包建议用 `{ id, result: { ... } }` 的正常 result（拒绝用 `decision: "decline"` 或 `"cancel"`），不要用 JSON-RPC `error` 回包代替拒绝——源码中收到 error 回包会被当作审批请求失败处理（`ReviewDecision::denied("approval request failed")` 或直接失败中断）。客户端回答后以及 turn 状态变化清理时都会收到 `serverRequest/resolved`（`{ threadId, requestId }`），弹窗关闭逻辑必须幂等。
   - `humanCommand` 类型的命令审批只发送给同时设置 `experimentalApi: true` **且** `requiredHumanApproval: true` 的连接。
10. **图片数据源形态多样，不能假设只有 URL**：
    - `imageGeneration` item 的数据是 untagged 二选一：`{ fileId: string }` 或 `{ result: string }`（`result` 可能是**裸 base64** 也可能是 `data:image/...;base64,...`），另有可选 `savedPath`（本地绝对路径，磁盘持久化图片）和 `failure`。
    - `imageView` item 只有本地 `path`；MCP 图片在 `mcpToolCall.result.content`（`JsonValue[]`）中以 MCP 标准 `{ type: "image", data: "<裸 base64>", mimeType: "image/png" }` 出现；`dynamicToolCall.contentItems` 用 camelCase `{ type: "inputImage", imageUrl }`，而 `functionCallOutput` 内嵌图片用 snake_case `{ type: "input_image", image_url }`。
    - `thread/images/read` 是 experimental 方法，入参为 `{ threadId, turnId, itemId, index, sourceKey? }`，返回 `{ url }` 或 `{ result }`，**只读内联图片**，不支持仅凭 `fileId` 读取。

---

## 1. `generate-ts` 导出、stdio 序列化与握手

### 1.1 `generate-ts` 与 stable / experimental 导出差异

CLI 命令：`codex app-server generate-ts --out <DIR> [--experimental]`。对应实现见 [`app-server-protocol/src/export.rs`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/src/export.rs)（`filter_experimental_ts`，第 287-302 行）和 [`app-server-protocol/src/protocol/common.rs`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/src/protocol/common.rs)（`export_client_responses` / `visit_client_response_types`，第 438-462 行）。

| 顶层导出 | stable（默认 `generate-ts`） | `--experimental` | 备注 |
| --- | --- | --- | --- |
| `ClientRequest` | 114 个 method 分支，`{ method: "...", id: RequestId, params: ... }` | 200 个 method 分支 | `ClientRequest.ts` 由 `filter_request_ts` 真正过滤；`RequestId = string \| number` |
| `ClientNotification` | 只有 `{ method: "initialized" }` | 同左 | 握手后的唯一客户端通知 |
| `ServerRequest` | 10 个 method 分支 | **相同的 10 个 method 分支** | `ServerRequest` 没有任何 `#[experimental]` 方法级变体；字段级过滤只影响内部字段 |
| `ServerNotification` | 90 个 method 分支 | **相同的 90 个 method 分支** | **导出过滤缺口**：`ServerNotification` 变体上的 `#[experimental]` 不会被 `filter_experimental_ts` 移除；运行时由传输层过滤 |

`ClientRequest` 在 stable 中的 114 个 method 已包含票据问到的全部方法（`thread/start`、`thread/resume`、`thread/fork`、`thread/turns/list`、`thread/items/list`、`turn/start`、`turn/steer`、`turn/interrupt`、`model/list`、`account/rateLimits/read`、`account/read` 等）。但注意：**方法在 stable `ClientRequest` 里不代表它的所有参数和返回子结构都在 stable 类型里**，详见第 2、6 节。

### 1.2 stdio 线协议格式（wire framing）

- `rpc.rs` 开头明确注释：`We do not do true JSON-RPC 2.0, as we neither send nor expect the "jsonrpc": "2.0" field.`（[`rpc.rs#L1-L12`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/src/rpc.rs#L1-L12)）。
- stdio 传输按 **换行分隔 JSON（JSON Lines，每行一个完整 JSON 对象，UTF-8）** 读写；实测输出一行一条紧凑 JSON（无 pretty 多行）。
- **发出的消息不要带 `"jsonrpc": "2.0"`，服务端发出的消息也永远没有它**（实测确认）。实测客户端发来的请求多带 `"jsonrpc": "2.0"` 时 serde 会忽略该未知字段并正常处理（兼容但不保证未来版本），因此客户端统一省略。
- 四类实际 wire 帧结构（定义见 [`rpc.rs#L17-L90`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/src/rpc.rs#L17-L90)）：

```ts
type RequestId = string | number;

// 1) 客户端 → 服务端 请求
{ "method": "model/list", "id": 1, "params": { "limit": 20 } }

// 2) 服务端 → 客户端 请求（必须回 { id, result } 或 { id, error }）
{ "method": "item/commandExecution/requestApproval", "id": 0, "params": { /* ... */ } }

// 3) 成功响应（无 method）
{ "id": 1, "result": { /* ClientResponse */ } }

// 4) 错误响应（无 method）
{ "id": 1, "error": { "code": -32600, "message": "..." /* , "data": ... 可选 */ } }

// 5) 通知（有 method，无 id）
// 注意：0.180.0 服务端实际发出的每条通知顶层还带 emittedAtMs（不在 ServerNotification 联合类型里）
{ "method": "item/agentMessage/delta", "params": { /* ... */ }, "emittedAtMs": 1798624255874 }
```

- **`emittedAtMs` 坑**：`ServerNotificationEnvelope` 用 `#[serde(flatten)]` 把 `notification` 平铺，再附加 `emitted_at_ms`（序列化为 camelCase `emittedAtMs`，注释说明 "Current app-server versions always populate it"）。见 [`common.rs#L2306-L2319`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/src/protocol/common.rs#L2306-L2319)。它不在生成的 `ServerNotification.ts` 联合类型中，客户端应按开放对象解析（忽略或单独读取 `emittedAtMs`）。
- **双向 ID 空间独立**：服务端发起请求的 ID 来自 `next_server_request_id: AtomicI64::new(0)`（从 0 开始递增的整数），客户端自己的请求 ID 也由客户端自定（例如同样从 0/1 开始整数）。因此**同一个数值 `id` 可以同时存在一笔客户端请求和一笔服务端请求**；路由规则必须是：
  - 有 `method` + 有 `id` → 服务端请求（按 `method` 分发并把 `id` 原样回传）；
  - 有 `method` + 无 `id` → 通知（忽略 `id` 查询表）；
  - 无 `method` + 有 `id` + `result`/`error` → 对客户端请求的响应（按 `id` 匹配 pending 表）。
- 常见 JSON-RPC 错误码（[`app-server/src/error_code.rs`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/error_code.rs)）：
  - `-32600`：invalid request。包括未初始化、重复 initialize、**experimentalApi 门控拒绝**、线程未加载/无 rollout/active writer 冲突、`turn/steer` 无活跃 turn、`turn/interrupt` 无活跃 turn 等。优雅停机拒绝新工作时也是 `-32600` 且 `data.reason = "serverShuttingDown"`。
  - `-32601`：method not found。未知 method、`thread/rollback`（已移除），以及某些 store 不支持操作（`method_not_found(format!("thread/items/{operation} is not supported yet"))`）。
  - `-32602`：invalid params（参数校验失败，如无效锚点/无效 thread id 等具体校验分支）。
  - `-32603`：internal error；`-32001`：server overloaded（`"Server overloaded; retry later."`）。

### 1.3 `initialize` / `initialized` 握手与参数

源码：[`InitializeParams` / `InitializeCapabilities`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/src/protocol/v1.rs)（`v1.rs` 第 46 行起）、[`initialize_processor.rs#L55-L155`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/request_processors/initialize_processor.rs#L55-L155)、[`common.rs` ClientRequest `Initialize`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/src/protocol/common.rs)。

1. 启动子进程：`codex app-server`（默认 `--listen stdio://`，可用 `codex app-server --help` 查看 `--listen`）。
2. 发送请求：

```json
{
  "method": "initialize",
  "id": 0,
  "params": {
    "clientInfo": { "name": "codex_pitui", "title": "pi-tui Codex Client", "version": "0.1.0" },
    "capabilities": {
      "experimentalApi": true,
      "requestAttestation": false,
      "optOutNotificationMethods": []
    }
  }
}
```

3. 收到 `id: 0` 响应后，**必须再发 `initialized` 通知（不带 `id`、不带 `params`）**：

```json
{ "method": "initialized" }
```

- `InitializeParams` 生成 TS（根目录 `InitializeParams.ts`）：

```ts
export type ClientInfo = { name: string, title: string | null, version: string };
export type InitializeParams = {
  clientInfo: ClientInfo,
  capabilities: InitializeCapabilities | null, // 注意 TS 未标 ?，但 serde 允许省略或为 null（实测省略成功）
};

export type InitializeCapabilities = {
  requiredHumanApproval?: boolean,               // serde default false；仅与 experimentalApi:true 同时成立才启用 humanCommand 路由
  explicitGatewayOauth?: boolean,                // serde default false
  experimentalApi: boolean,                      // serde default false；TS 未标 ?，显式传布尔值最稳妥
  requestAttestation: boolean,                   // serde default false；TS 未标 ?，可省略（实测传 capabilities 不含它成功）
  mcpServerOpenaiFormElicitation?: boolean,      // serde default false；接收 MCP elicitation 的 openai/form 变体
  optOutNotificationMethods?: Array<string> | null, // 按精确 method 字符串屏蔽通知
  extensions?: { [key in string]: JsonValue } | null,
};
export type InitializeResponse = {
  userAgent: string,
  codexHome: AbsolutePathBuf, // 字符串路径（ branded type ）
  platformFamily: string,     // 如 "unix" / "windows"
  platformOs: string,         // 如 "macos" / "linux" / "windows"
};
```

（`AbsolutePathBuf` 在运行时 JSON 中是字符串。）

- 握手强制顺序（源码 `message_processor.rs` 与 `initialize_processor.rs`）：
  - 在 `initialize` 完成并发送 `initialized` 前发送其他 `ClientRequest`，返回 `-32600` `{"message":"Not initialized"}`（实测 `model/list` 得到该响应）。
  - 重复 `initialize` 返回 `-32600` `"Already initialized"`（同一连接不能重开 `experimentalApi`，要换模式必须新建子进程/重连）。
  - `experimentalApi` 策略为**连接级**（`session.policy.experimental_api`），只影响该连接。
  - `clientInfo.name` 会作为 `originator` 写入 HTTP header，必须是合法 HTTP header value，否则 `-32600`；建议用简洁 ASCII 标识（如 `"codex_pitui"`）。不要用 `"Codex Desktop"` 伪装桌面端（会触发桌面专属行为分支）。
  - `ClientInfo.title` 在 TS 中是 `string | null` 非可选键，但 Rust `Option<String>` 允许 wire 省略或传 `null`；直接给 `null` 或字符串最省心。

---

## 2. `experimentalApi` 门控机制：三层行为与两个 TS 陷阱

理解本小节是理解后文每个字段归属的前提。

### 2.1 入站请求门控（严格拦截，报 `-32600`）

源码：[`message_processor.rs#L1054-L1065`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/message_processor.rs#L1054-L1065)、[`experimental_api.rs#L29-L32`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/src/experimental_api.rs#L29-L32)、proc macro [`codex-experimental-api-macros/src/lib.rs`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/codex-experimental-api-macros/src/lib.rs)。

- `ClientRequest` 分发前调用 `codex_request.experimental_reason()`。若返回 `Some(reason)` 且连接未开 `experimentalApi`，直接拒绝：

```ts
// error.code === -32600
// error.message === `${reason} requires experimentalApi capability`
// error.data 缺省
```

- 实测例子：
  - 传 `thread/start` 的 `mockExperimentalField` → `message: "thread/start.mockExperimentalField requires experimentalApi capability"`，`code: -32600`。
  - 传 `thread/start` 的 `experimentalRawEvents: true` → `"thread/start.experimentalRawEvents requires experimentalApi capability"`。
  - `thread/resume` 传 `initialTurnsPage` → `"thread/resume.initialTurnsPage requires experimentalApi capability"`。
  - `thread/items/list` 传 `deferOutput: { commandExecution: true }` → `"thread/items/list.deferOutput.commandExecution requires experimentalApi capability"`。
- **实验字段精确的触发条件（`experimental_presence_expr` / `presence_expr_for_access`，宏源码第 260-273 行）**：
  - `Option<T>` 字段：**只要 `.is_some()`（非 null 且非省略）就触发**——哪怕传的是 `Some(false)` 或 `Some("")`！传 JSON `null`（反序列化为 `None`）或省略字段不触发。
  - `Vec` / `Map` 字段：**非空（`!is_empty()`）才触发**（传 `[]` 或 `{}` 不触发，但不建议依赖此边界行为）。
  - 非 `Option` 的 `bool` 字段：**值为 `true` 才触发**，传 `false` 不触发。
  - 其他非 Option 类型：只要字段在 struct 上非 Option（必有值）就恒触发（因此这类实验字段本身设计上都是带默认值的 bool 或 `Option`）。
  - 最稳妥原则：**stable 模式下直接省略所有 experimental 字段键**，不要画蛇添足传 `false` 或 `""`（尤其 `Option<boolean>` 传 `false` 会因 `.is_some()` 触发门控）。实测本机 `thread/start` 未传任何实验字段在 `experimentalApi: false` 下正常成功。
- **`#[experimental(nested)]`（嵌套递归门控）**：字段本身类型在 stable TS 中出现，但其中嵌套子字段/枚举变体有 `#[experimental]`。两个直接影响票据的实例：
  1. `approvalPolicy`（`thread/start`、`thread/resume`、`thread/fork`、`turn/start` 参数里都是 `approvalPolicy?: AskForApproval | null`）：`AskForApproval` 为 `"untrusted" | "on-request" | "never"` 字符串时 stable；若传 `{ "granular": { sandbox_approval, rules, skill_approval, request_permissions, mcp_elicitations } }` 对象（内部字段名是下划线 snake_case），因 `Granular` 变体标了 `#[experimental("askForApproval.granular")]`，stable 下会报 `-32600` `askForApproval.granular requires experimentalApi capability`。
  2. `thread/items/list.deferOutput`：外层 `deferOutput` 未标 `#[experimental]`（所以在 stable TS 中），但内层 `commandExecution`/`mcpToolCall` 标了，如上实测 `-32600`。
  3. `McpServerElicitationRequestParams` 内层 `request` 标了 `#[experimental(nested)]`：其中 `openai/userVerification` 模式只在 experimental 下属于生成类型；服务端的 elicitation 构造也是按能力开关触发的（见 4.5）。

### 2.2 出站通知门控（静默丢弃，不报错）

源码：[`app-server/src/transport.rs#L129-L141`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/transport.rs#L129-L141)：

```rust
if !experimental_api && notification.experimental_reason().is_some() {
    return None; // 不向该连接发送此通知
}
if !policy.opted_out.is_empty() && policy.opts_out(&notification.to_string()) {
    return None; // 按 capabilities.optOutNotificationMethods 精确字符串过滤
}
```

因此实验通知在未开开关时是**静默收不到**，不会收到任何错误事件。票据第 3 题列出的全部渲染与状态栏通知都是 stable（`experimental_reason() == None`），不受此开关影响。

### 2.3 出站响应字段：**不自动按 experimentalApi 剥离**（与 TS schema 不一致的坑）

源码：[`ClientResponsePayload`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/src/protocol/common.rs#L345-L386) 是按实际 Rust `$response` 类型 `serde_json::to_value(self)` 序列化的；`stable_schema` / `experimental_schema` 只用于 `export_client_responses` 和 JSON Schema 导出（第 438-479 行）。传输层 [`transport.rs#L178-L185`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/transport.rs#L178-L185) 唯一手写的出站剥离是：

```rust
if !experimental_api
    && let OutgoingMessage::Request(ServerRequest::CommandExecutionRequestApproval { params, .. }) = &mut message
{
    params.strip_experimental_fields(); // 只移除 additional_permissions 与 available_decisions（见 item.rs:1780）
}
```

**本机实测对照（`experimentalApi: false` vs `true`，两者收到的顶层键完全相同）**：

- `thread/list` / `thread/start` 的 `Thread` 对象在 `experimentalApi: false` 下依然包含 experimental 字段 `environments`、`extra`、`attachedToThreadId`、`canAcceptDirectInput`、`daybreakEnabled`、`daybreakProgramPropagationEnrolled`。
- `thread/start` 响应在 `experimentalApi: false` 下依然包含 `activePermissionProfile`、`multiAgentMode`、`runtimeWorkspaceRoots`。
- `account/read` 响应在 `experimentalApi: false` 下依然包含 `workspaceRouting`。
- `thread/turns/list` 的 `data` 元素在 `experimentalApi: false` 下依然包含 `metadata`（实测为 `null`；Rust 字段标 `#[experimental("thread/turns/list.metadata")]`，见 [`thread.rs#L2048-L2056`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/src/protocol/v2/thread.rs#L2048-L2056)）。

**工程结论**：响应解析侧必须使用**宽松/超集类型**（推荐直接用 `--experimental` 导出的响应类型，并对额外字段保持结构化容忍），不能用“没开 experimentalApi 所以绝不会出现某字段”的逻辑做非空断言或 exhaustive 分支崩溃。反过来，**请求发送侧必须严格避免发送未开启能力的 experimental 字段**，否则 `-32600`。

### 2.4 `thread/turns/list` 与 `thread/items/list` 响应行的双形态（`ThreadList*` vs 原始行）

在 `common.rs` 第 971-995 行（[`common.rs#L971-L995`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/src/protocol/common.rs#L971-L995)）：
- `thread/turns/list` 运行时响应 Rust 类型为 `ThreadTurnsListPage<ThreadTurnRows>`，其中 `ThreadTurnRows = ThreadListRows<ThreadTurnsListTurn, ThreadListTurn>`（untagged enum：`Original(Vec<ThreadTurnsListTurn>)` 或 `Projected(Vec<ThreadListTurn>)`，序列化时都是 JSON 数组）。TS 导出时 stable 用 `ThreadTurnsListResponse`（`data: Array<ThreadTurnsListTurn>`），`--experimental` 生成的同名文件 `v2/ThreadTurnsListResponse.ts` 的 `data` 却写成 `Array<ThreadListTurn>`！
- 什么时候发 `Projected`（`ThreadListTurn` / `ThreadListEntry`）？源码 [`thread_processor.rs#L3639-L3683`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/request_processors/thread_processor.rs#L3639-L3683) 与 [`thread_image_references.rs#L125-L223`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/thread_image_references.rs#L125-L223)：
  - 只有当 `deferImages` 为 true（`deferImages` 参数本身是 experimental 字段，stable 不能传），且连接开了 `experimentalApi`、文件系统非 NFS（`can_defer_images()`），且页内确有可延迟的内联图片时才走投影；`thread/items/list` 同理（[`thread_processor.rs#L1134-L1149`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/request_processors/thread_processor.rs#L1134-L1149)）。
  - **默认不传 `deferImages` 时，即便 `experimentalApi: true`，wire 上返回的也是原始 `ThreadTurnsListTurn` 与 `ThreadItemEntry`**（实测 `thread/items/list` 首行就是 `{ turnId, item: { type: "userMessage", ... }, startedAtMs, completedAtMs }`，`item` 内无 `imageRef`）。
- 类型关系：`ThreadListItem = ThreadItem | <带 imageRef 的延迟变体>`，`ThreadListInput = UserInput | DeferredImageInput`，所以原始 `ThreadItem` 可赋值给 `ThreadListItem`，`ThreadItemEntry` 与 `ThreadListEntry` 的主要差异是 `outputDeferred?: boolean`。**建议 TUI 内部 item 模型同时支持 `imageRef` 分支（防止未来开启 `deferImages`），默认请求不传 `deferImages`**。

---

## 3. 首版 ClientRequest 方法：精确参数、返回与分页

记号约定：下文标 `[EXP]` 的字段表示带 `#[experimental]`，在 stable TS 类型中不存在，且非空/非默认值在 `experimentalApi: false` 下触发 `-32600`。未标 `[EXP]` 的字段在默认 `generate-ts` 的 TS 中即存在（stable 可用）。所有 Rust `Option<T>` 在 JSON wire 上均为可省略或 `null`（即便 ts-rs 生成 `field: T | null` 未加 `?`，例如 `ThreadResumeResponse.initialTurnsPage`）；所有 `Option` 可省字段在 TS 中显示为 `field?: ...`。

### 3.1 共享类型（`Thread`、`Turn`、`TurnError` 等）

- `Turn`（`v2/Turn.ts`，`thread.rs` 中 `pub struct Turn`；**全部字段 stable**，实测 10 个键）：

```ts
export type Turn = {
  id: string,
  clientTurnId: string | null,
  rootTurnId: string | null,
  items: Array<ThreadItem>,
  itemsView: TurnItemsView,      // "notLoaded" | "summary" | "full"
  status: TurnStatus,            // "completed" | "interrupted" | "failed" | "inProgress"
  error: TurnError | null,
  startedAt: number | null,      // Unix 秒（实测 1798615099）
  completedAt: number | null,    // Unix 秒
  durationMs: number | null,     // 毫秒
};
export type TurnStatus = "completed" | "interrupted" | "failed" | "inProgress";
export type TurnItemsView = "notLoaded" | "summary" | "full";
export type SortDirection = "asc" | "desc";
export type TurnError = {
  message: string,
  codexErrorInfo: CodexErrorInfo | null, // 含 "contextWindowExceeded" | "usageLimitExceeded" | "rateLimitExceeded" | ... | string | { [k: string]: unknown } 等宽松联合
  additionalDetails: string | null,
  misalignment: MisalignmentErrorDetails | null,
};
```

  - `itemsView` 语义（`TurnItemsView`）：`"notLoaded"` 时 `items` 为空或不含有效完整内容；`"summary"` 时返回摘要级 items（实测用户消息和 agentMessage 在 summary 下也返回了 text，但并非所有 item 都保证全量内容，工具大输出等可能被省略/摘要）；`"full"` 返回完整 items。TUI 要展示完整工具输出时历史分页应显式传 `itemsView: "full"`，不要依赖默认。

- `Thread`（`v2/Thread.ts`，[`thread_data.rs`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/src/protocol/v2/thread_data.rs)）：
  - stable TS 字段：`id: string`、`sessionId: string`、`forkedFromId: string | null`、`parentThreadId: string | null`、`preview: string`、`ephemeral: boolean`、`section: ThreadSection | null`、`sectionEnteredAt: number | null`、`projectId: string | null`、`historyMode: ThreadHistoryMode`（`"legacy" | "paginated"`）、`modelProvider: string`、`model: string | null`、`reasoningEffort: ReasoningEffort | null`（`ReasoningEffort = string`）、`createdAt: number`、`updatedAt: number`、`recencyAt: number | null`、`status: ThreadStatus`、`path: string | null`（rollout JSONL 路径，ephemeral 会话实测为 `null`）、`cwd: AbsolutePathBuf`、`cliVersion: string`、`originator: string | null`、`source: SessionSource`、`threadSource: ThreadSource | null`、`agentNickname: string | null`、`agentRole: string | null`、`gitInfo: GitInfo | null`、`name: string | null`、`turns: Array<Turn>`。
  - experimental 字段（但如 2.3 所述，stable 连接的响应里也会下发）：`environments: Array<ThreadEnvironment> | null`、`extra: ThreadExtra | null`、`attachedToThreadId: string | null`、`canAcceptDirectInput: boolean | null`、`daybreakEnabled: boolean | null`、`daybreakProgramPropagationEnrolled: boolean | null`。
  - `ThreadStatus`（tagged union，`"type"` 判别）：`{ type: "notLoaded" } | { type: "idle" } | { type: "systemError" } | { type: "active", activeFlags: Array<ThreadActiveFlag> }`。注意它**不是**简单的 `"idle"` 字符串，状态栏渲染必须读 `status.type`。

### 3.2 `thread/start`

- 请求：`{ method: "thread/start", id, params: ThreadStartParams }`（[`thread.rs#L66`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/src/protocol/v2/thread.rs#L66)）。
- `ThreadStartParams` **stable 字段**：`model?: string | null`、`modelProvider?: string | null`、`serviceTier?: string | null`、`cwd?: string | null`、`approvalPolicy?: AskForApproval | null`（嵌套 `granular` 为 EXP，见 2.1）、`approvalsReviewer?: ApprovalsReviewer | null`、`sandbox?: SandboxMode | null`（`"read-only" | "workspace-write" | "danger-full-access"`，注意这里是短横线字符串，与返回值的 `SandboxPolicy` 对象不同）、`config?: { [key: string]: JsonValue } | null`、`serviceName?: string | null`、`baseInstructions?: string | null`、`developerInstructions?: string | null`、`personality?: Personality | null`、`ephemeral?: boolean | null`、`sessionStartSource?: ThreadStartSource | null`、`threadSource?: ThreadSource | null`。
- `ThreadStartParams` **`[EXP]` 字段**：`useSearchMcp`、`allowProviderModelFallback`（非 Option bool，不要传）、`runtimeWorkspaceRoots`、`permissions`、`multiAgentMode`、`historyMode`（`"legacy" | "paginated"`；新线程实测默认已是 `"paginated"`，但旧版/兼容逻辑下应显式确认）、`projectId`、`daybreakEnabled`、`daybreakProgramPropagationEnrolled`、`environments`、`isolatedDynamicTools`、`dynamicTools`、`selectedCapabilityRoots`、`mockExperimentalField`、`experimentalRawEvents`（默认 false；传 true 才额外推送 raw response item 事件，见 `rawResponseItem/completed`、`rawResponse/completed`，日常 TUI 不需要）。
- 返回：`ThreadStartResponse`（[`thread.rs#L208`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/src/protocol/v2/thread.rs#L208)）。
  - stable TS 字段：`thread: Thread`、`model: string`、`modelProvider: string`、`serviceTier: string | null`、`disabledPluginIds: string[]`、`cwd: AbsolutePathBuf`、`instructionSources: LegacyAppPathString[]`、`approvalPolicy: AskForApproval`、`approvalsReviewer: ApprovalsReviewer`、`sandbox: SandboxPolicy`（对象，如 `{ type: "readOnly", networkAccess: false }`）、`reasoningEffort: ReasoningEffort | null`。
  - experimental 字段（实测 stable 连接也会下发）：`activePermissionProfile: ActivePermissionProfile | null`、`multiAgentMode: MultiAgentMode`（字符串，实测如 `"explicitRequestOnly"`）、`runtimeWorkspaceRoots: AbsolutePathBuf[]`、可选 `isolatedDynamicTools?: boolean`。
  - 新 `thread.start` 返回的 `thread.turns` 为 `[]`。同时会收到 `thread/started` 通知（`{ thread }`）。若配置中 required MCP 初始化失败，请求会失败。仅做本地临时测试可传 `ephemeral: true`（不会写持久 rollout）。

### 3.3 `thread/resume`（重点：`excludeTurns` 与分页历史形态）

- 请求：`ThreadResumeParams`（[`thread.rs#L411`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/src/protocol/v2/thread.rs#L411)）。
  - **stable 字段**：`threadId: string`（必填，**string 而非对象**）；`model?`、`modelProvider?`、`serviceTier?`、`cwd?`、`approvalPolicy?`（granular 为 EXP）、`approvalsReviewer?`、`sandbox?`（`SandboxMode`）、`config?`、`baseInstructions?`、`developerInstructions?`、`personality?`、**`excludeTurns?: boolean`（stable，已实测与官方文档双重确认）**。
  - **`[EXP]` 字段**：`initialTurnsPage?: ThreadResumeInitialTurnsPageParams | null`、`useSearchMcp?`、`history?: ResponseItem[] | null`、`path?: string | null`、`runtimeWorkspaceRoots?`、`permissions?`。
  - `ThreadResumeInitialTurnsPageParams`（`[EXP]` 整体，[`thread.rs#L576`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/src/protocol/v2/thread.rs#L576)）：
    ```ts
    { limit?: number | null, sortDirection?: SortDirection | null, itemsView?: TurnItemsView | null }
    ```
- 返回：`ThreadResumeResponse`（[`thread.rs#L502`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/src/protocol/v2/thread.rs#L502)）。
  - stable TS 字段：`thread`（`Thread`）、`model`、`modelProvider`、`serviceTier`、`disabledPluginIds`、`cwd`、`instructionSources`、`approvalPolicy`、`approvalsReviewer`、`sandbox`、`reasoningEffort`、`collaborationMode: CollaborationMode | null`、`turnsBackwardsCursor: string | null`、`itemsBackwardsCursor: string | null`、`itemsRevision?: string | null`。
  - experimental TS 字段：`initialTurnsPage: TurnsPage | null`（`TurnsPage = { data: Array<Turn>, nextCursor: string | null, backwardsCursor: string | null }`），以及 `activePermissionProfile`、`multiAgentMode`、`runtimeWorkspaceRoots`（后三者在实测 stable 连接响应里也会出现，前者的 `initialTurnsPage` 实测只在请求带该参数或满足条件时填充/出现；最稳妥按 `?? null` 读取）。
- **历史形态与推荐恢复流程（已实测验证）**：
  - 实测对已有持久化 paginated 线程传 `{ threadId, excludeTurns: true, initialTurnsPage: { limit: 2, itemsView: "summary" } }`（连接开 `experimentalApi: true`）：
    - `response.thread.turns.length === 0`（`excludeTurns: true` 生效）；
    - `response.initialTurnsPage` 存在，`keys = ["backwardsCursor", "data", "nextCursor"]`，`data[0]` 是标准 `Turn`（10 个键，无 `metadata`，`itemsView: "summary"`）；
    - `turnsBackwardsCursor` / `itemsBackwardsCursor` 为 string（游标值本身是不透明 JSON 字符串），`itemsRevision` 为 string。
  - **不开 `experimentalApi`** 时推荐：`thread/resume` 传 `{ threadId, excludeTurns: true }`（stable），随后调用 `thread/turns/list` 分页加载历史。
  - 不开 `excludeTurns` 而直接全量 resume 对 `historyMode: "paginated"` 线程**已被官方标记 deprecated**：会触发 `deprecationNotice` 通知（官方在线文档第 467-469 行亦明确说明 "Full-history responses from thread/resume and thread/fork are deprecated and emit deprecationNotice"）。
  - **恢复冲突坑**：
    - 线程已在另一个 app-server 进程中打开（活跃 writer）时，`thread/resume` 返回 `-32600` `message: "thread <id> already has an active writer"`（实测遇到）。TUI 需处理该冲突（提示用户在别处已打开，或只读 `thread/turns/list` 查看而不 resume/fork）。
    - 配置的 model provider 与线程保存的不一致时，`thread/resume` 返回 `-32600` 且 `error.data.type = "modelProviderMismatch"`（官方文档明确说明）；此时可先 `thread/turns/list` 读历史，或 `thread/fork` 分叉。

### 3.4 `thread/fork`

- 请求：`ThreadForkParams`（[`thread.rs#L620`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/src/protocol/v2/thread.rs#L620)）。
  - **stable 字段**：`threadId: string`（必填）、`lastTurnId?: string | null`（分叉到该 turn 为止，含该 turn，不能是 in-progress turn）、`excludeTurns?: boolean`（stable；新 fork 线程响应的 `thread.turns` 不含历史）、`ephemeral?: boolean`（stable；true 创建内存态分叉，不写 rollout）、`model?`、`modelProvider?`、`serviceTier?`、`cwd?`、`approvalPolicy?`（granular EXP）、`approvalsReviewer?`、`sandbox?`、`config?`、`baseInstructions?`、`developerInstructions?`、`threadSource?`。
  - **`[EXP]` 字段**：`beforeTurnId?: string | null`（分叉到某 turn 之前、不含该 turn；**不能与 `lastTurnId` 同传**）、`attachToSource?`、`deferGoalContinuation?`、`path?`、`permissions?`、`runtimeWorkspaceRoots?`、`useSearchMcp?`、`experimentalPredictionMode?`、`experimentalDisablePredictionMcp?`。
- 返回：`ThreadForkResponse`（字段集与 `ThreadStartResponse` 的稳定部分一致，额外差异同 `ThreadStartResponse`：`activePermissionProfile`、`multiAgentMode`、`runtimeWorkspaceRoots` 在响应中实测存在但属 experimental 标注；没有 `initialTurnsPage` 字段）。返回的 `thread.forkedFromId` 指向源线程（实测确认），并会广播 `thread/started`（新线程 id）。
- 若 `lastTurnId` 指向的 turn 仍在进行中会报错；不传 `lastTurnId` 则分叉当前已有历史（实测对非活跃源线程传 `{ threadId, excludeTurns: true, ephemeral: true }` 成功）。

### 3.5 `thread/turns/list`

- 请求：`ThreadTurnsListParams`（[`thread.rs#L2024`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/src/protocol/v2/thread.rs#L2024)）：

```ts
// stable TS：
export type ThreadTurnsListParams = {
  threadId: string,
  cursor?: string | null,                 // 首次省略；后续传上一页 nextCursor 或 backwardsCursor
  limit?: number | null,
  sortDirection?: SortDirection | null,   // "asc" | "desc"
  itemsView?: TurnItemsView | null,       // 注意：默认 "summary"，不是 "full"
  // [EXP] deferImages?: boolean          // experimental，stable 不传
};
```

- 返回：`ThreadTurnsListResponse`：
  - `{ data: Array<ThreadTurnsListTurn>, itemsRevision?: string | null, nextCursor: string | null, backwardsCursor: string | null }`。
  - `ThreadTurnsListTurn` TS 类型就是 `Turn` 的那 10 个字段展开（`id, clientTurnId, rootTurnId, items, itemsView, status, error, startedAt, completedAt, durationMs`）；**但 wire 上实测每个元素还带有 `metadata: null`**（见 2.3）。消费代码用 `Turn & { metadata?: unknown }` 或宽松接口承接。
  - `nextCursor` 为 `null` 表示没有下一页。`backwardsCursor` 用于按反向 `sortDirection` 继续翻页（源码注释说明“only populated when the page contains at least one item”）。
- 行为与边界（源码 [`thread_processor.rs#L3626-L3715`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/request_processors/thread_processor.rs#L3626-L3715) 与 `#L4178-L4190`）：
  - 对已持久化的 `historyMode === "paginated"` 线程直接走 `thread_store` 分页，**无需先 `thread/resume` 或加载到内存**（本机实测未 resume 的真实线程直接返回了数据）。
  - `itemsView` 默认 `params.items_view.unwrap_or(TurnItemsView::Summary)`。
  - 对非 paginated（legacy）线程或 store 未命中 paginated 分支的回退路径：legacy 路径每次请求仍会重放整个 rollout 重建 turn 列表（源码注释明确说明），且回退路径要求线程已在 `thread_manager` 加载，否则报 `-32600 "thread not loaded: <id>"`；`ephemeral` 线程报 `-32600 "ephemeral threads do not support thread/turns/list"`。

### 3.6 `thread/items/list`

- 请求：`ThreadItemsListParams`（[`thread.rs#L2103`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/src/protocol/v2/thread.rs#L2103)）：

```ts
export type ThreadItemsListParams = {
  threadId: string,
  turnId?: string | null,                  // 传则只列该 turn 的 items
  cursor?: ThreadItemsListCursor | null,   // string | { "type": "item", itemId: string }（untagged 联合！）
  limit?: number | null,
  sortDirection?: SortDirection | null,
  deferOutput?: ThreadItemOutputDeferral | null, // 在 stable TS 中，但内部字段全为 [EXP]，stable 实际不能启用！
  // [EXP] deferImages?: boolean          // stable 不能传
};
export type ThreadItemsListCursor = string | { "type": "item", itemId: string };
```

- 返回：`ThreadItemsListResponse`：
  - stable TS：`{ data: Array<ThreadItemEntry>, nextCursor: string | null, backwardsCursor: string | null }`（`ThreadItemsListResponse` 无 `itemsRevision` 字段）。
  - `ThreadItemEntry`（stable）：`{ turnId: string, item: ThreadItem, startedAtMs: number | null, completedAtMs: number | null }`。experimental 生成的 `ThreadItemEntry` 多 `outputDeferred?: boolean`，`ThreadListEntry` 则允许 `item` 为带 `imageRef` 的延迟投影（仅 `deferImages: true` 投影时产生）。
  - 实测 wire 返回示例（截断）：

```json
{ "data": [
    { "turnId": "01a2...", "item": { "type": "userMessage", "id": "01a2...", "clientId": "...", "content": [{"type":"text","text":"...","text_elements":[]}], "startedAtMs": 1798422460094, "completedAtMs": 1798422460094 }, "startedAtMs": 1798422460094, "completedAtMs": 1798422460094 }
  ],
  "nextCursor": "{\"requestedThreadId\":\"...\",\"rolloutOrdinal\":12,...}",
  "backwardsCursor": "{\"requestedThreadId\":\"...\",\"rolloutOrdinal\":11,...}" }
```

- 坑：
  - `cursor` 优先用上一页返回的**不透明字符串 `nextCursor` 原样回传**（不要自己 JSON.parse 或改格式）；`{ type: "item", itemId }` 是锚点 cursor（exclusive 起点），锚点校验失败报 `-32602`（源码 `anchor` 分支错误映射为 `invalid_params`，其他 `InvalidRequest` 映射为 `-32600`）。
  - 对不存在的 threadId，本机实测返回 `-32601` `"thread/items/list is not supported yet"`（底层 `ThreadStoreError::Unsupported` 统一被 `thread_processor.rs` 映射为 `method_not_found`，见 [`thread_processor.rs#L4125-L4135`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/request_processors/thread_processor.rs#L4125-L4135)）。因此 `-32601` 不一定是“协议版本太老不支持该方法”，也可能是线程/存储后端不支持该操作。
  - `deferOutput` 设计意图是让大命令输出/MCP 文本输出先省略、条目带 `outputDeferred: true`，再用 experimental 的 `thread/items/read` 按 `itemIds`（1-100 个）取回；因内部字段 experimental 门控，不开 `experimentalApi` 时不要使用。

### 3.7 `turn/start`（含 input 联合类型）

- 请求：`TurnStartParams`（[`v2/turn.rs#L187`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/src/protocol/v2/turn.rs#L187)）。
  - **stable 字段**：`threadId: string`（必填）、`input: Array<UserInput>`（必填）、`disabledPluginIds?`、`clientUserMessageId?: string | null`、`turnTrigger?: string | null`、`parentTurnId?: string | null`、`rootTurnId?: string | null`、`toolOutput?: TurnToolOutput | null`、`cwd?: string | null`、`approvalPolicy?: AskForApproval | null`（granular EXP）、`approvalsReviewer?`、`sandboxPolicy?: SandboxPolicy | null`（注意 `turn/start` 这里是 `sandboxPolicy` 对象，不是 `thread/start` 的 `sandbox` 短横线字符串）、`model?: string | null`、`serviceTier?: string | null`、`serviceTierForTurn?: string | null`、`effort?: ReasoningEffort | null`（string，如 `"low"|"medium"|"high"|...` 取决于 `model/list` 的 `supportedReasoningEfforts`）、`summary?: ReasoningSummary | null`（`"auto" | "concise" | "detailed" | "none"`）、`personality?`、`outputSchema?: JsonValue | null`。
  - **`[EXP]` 字段**：`responsesapiClientMetadata`、`responsesapiClientMetadataPatch`、`additionalContext`、`environments`、`runtimeWorkspaceRoots`、`permissions`、`collaborationMode`（**注意 `collaborationMode` 是 experimental 字段！如果首版 TUI 想显式传 collaborationMode 进入 Plan 模式，需要开 `experimentalApi: true`**）、`multiAgentMode`、`cyberAccessProgram`。
- `UserInput` 完整联合类型（[`v2/turn.rs#L495`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/src/protocol/v2/turn.rs#L495)，`UserInput.ts` **在 stable 与 `--experimental` 下完全一致，无任何 `[EXP]` 变体或字段**）：

```ts
export type UserInput =
  | { "type": "text", text: string, text_elements: Array<TextElement> } // text_elements 在 Rust 有 #[serde(default)]，wire 可省略（官方文档示例只传 {type,text}）；TS 类型标为必填，TS 代码里传 [] 即可
  | ({ "type": "image", detail?: ImageDetail } & ({ url: string } | { fileId: string }))
  | { "type": "localImage", detail?: ImageDetail, path: string }
  | ({ "type": "audio", } & ({ url: string } | { fileId: string }))
  | { "type": "localAudio", path: string }
  | { "type": "skill", name: string, path: string }
  | { "type": "mention", name: string, path: string };

export type ImageDetail = "auto" | "low" | "high" | "original";
```

  - 图片输入确认：`image`（支持 `{ url: string }` 或 `{ fileId: string }` 两种分支，`url` 可以是 `https://...` 或 `data:image/png;base64,...`）和 `localImage`（`path` 本地路径字符串）**都支持且都是 stable**。`detail` 可选。
  - 模型是否支持图片输入看 `model/list` 返回的 `Model.inputModalities`（如 `["text","image"]`）；在线文档提醒老模型目录若缺 `inputModalities` 字段，客户端应回退视为 `["text","image"]`（0.180.0 生成 TS 中 `inputModalities` 为必填键）。
- 返回：`TurnStartResponse = { turn: Turn }`（新 turn 初始通常 `status: "inProgress"`、`items: []`）。随后流式过程走 `turn/started`（若尚未收到或订阅时机差异，以事件到达顺序处理）、`item/*`、`turn/completed`。
- 参数 `summary` 与推理摘要事件的关系：`turn/start.summary`（`ReasoningSummary`）控制模型是否产出可读 reasoning summary；原始推理 `item/reasoning/textDelta` 则依赖模型是否支持 raw reasoning（官方文档："streams raw reasoning text (when supported by the model)"）。

### 3.8 `turn/steer`

- 请求：`TurnSteerParams`（[`v2/turn.rs#L339`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/src/protocol/v2/turn.rs#L339)）：

```ts
// stable：
{ threadId: string, input: Array<UserInput>, expectedTurnId: string, clientUserMessageId?: string | null }
// [EXP]：responsesapiClientMetadata, responsesapiClientMetadataPatch, additionalContext
```

  - `expectedTurnId` **必填**（客户端声明自己要插话的是哪一轮，防串轮）。
- 返回：`TurnSteerResponse = { turnId: string }`（返回被插话/接受的 turnId，不创建新 turn）。
- 错误（实测）：目标线程无运行中的活跃 turn 时返回 `-32600`，`message: "no active turn to steer"`。`expectedTurnId` 与当前活跃 turn 不匹配也属于不可 steer 状态（`CodexErrorInfo` 中亦有 `{ activeTurnNotSteerable: { turnKind } }` 错误信息变体）。TUI 发起 steer 前应跟踪当前 `activeTurnId`，并在收到 `-32600` 时把消息转为普通下一轮输入提示给用户，而不是丢失输入。

### 3.9 `turn/interrupt`

- 请求：`{ threadId: string, turnId: string }`（两字段均必填 stable）。
- 返回：`TurnInterruptResponse = Record<string, never>`，即 `{}`（`turn/interrupt` 请求在 transport 层会被映射为立即响应，真正收尾异步走 `turn/completed`（`turn.status = "interrupted"`）与 `item/completed`）。
- 错误（实测）：无活跃 turn 时返回 `-32600`，`message: "no active turn to interrupt"`（幂等点击停止按钮时需吞掉或忽略此错误）。打断后若仍有挂起的服务端审批/提问请求，会收到 `serverRequest/resolved` 清理通知。

### 3.10 `model/list`

- 请求：`ModelListParams = { modelProvider?: string | null, cursor?: string | null, limit?: number | null, includeHidden?: boolean | null }`（全部 stable）。
- 返回：`ModelListResponse = { data: Array<Model>, nextCursor: string | null }`（全部 stable）。
- `Model` 主要字段（`v2/Model.ts`，stable）：`id: string`、`model: string`（API model slug，传给 `thread/start.model` / `turn/start.model` 用 `model` 字段值更稳）、`displayName: string`、`description: string`、`hidden: boolean`、`isDefault: boolean`、`supportedReasoningEfforts: Array<ReasoningEffortOption>`、`defaultReasoningEffort: ReasoningEffort`、`inputModalities: Array<InputModality>`（如 `"text"`、`"image"`）、`serviceTiers`、`defaultServiceTier`、`additionalSpeedTiers`、`upgrade`、`upgradeInfo`、`availabilityNux`、`modelSpecialty`、`supportsPersonality`、`multiAgentVersion`、`availableAccessPrograms` 等。本机实测 `model/list { limit: 1 }` 返回正常。

### 3.11 `account/rateLimits/read`

- 请求：`GetAccountRateLimitsParams`（在 `ClientRequest.ts` 中 `params?: GetAccountRateLimitsParams | undefined` **可整个省略**，或传 `{}`）：`{ threadId?: string | null, supportsLunaReserve?: boolean, excludeResetCreditDetails?: boolean }`（3 个字段均 stable）。
- 返回：`GetAccountRateLimitsResponse`（[`account.rs#L392`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/src/protocol/v2/account.rs#L392)，全部 stable）：

```ts
export type GetAccountRateLimitsResponse = {
  ordinaryUsageAllowed: boolean | null,     // 后端对常规额度是否允许的判定；null 表示不可得，不能凭百分比/重置时间自行推断恢复
  rateLimits: RateLimitSnapshot,            // 兼容用的单桶视图（镜像 rateLimitsByLimitId 主桶）
  rateLimitsByLimitId: { [key in string]?: RateLimitSnapshot } | null, // 多桶视图，key 为 limit_id（如 "codex"）
  rateLimitResetCredits: RateLimitResetCreditsSummary | null,
  accountId: string | null,
  rateLimitUpsell: JsonValue | null,        // 后端下发的提示 banner，内部键保留后端 snake_case（如 banner_type、reset_at）
};

export type RateLimitSnapshot = {
  limitId: string | null,
  limitName: string | null,
  normalModelSlug: string | null,
  primary: RateLimitWindow | null,          // 5 小时窗口等主窗口
  secondary: RateLimitWindow | null,        // 周窗口等次窗口
  credits: CreditsSnapshot | null,          // { hasCredits: boolean, unlimited: boolean, balance: string | null }
  individualLimit: SpendControlLimitSnapshot | null,
  spendControlReached: boolean | null,
  planType: PlanType | null,                // 如 "plus" | "pro" 等（PlanType 枚举）
  rateLimitReachedType: RateLimitReachedType | null, // 如 "rate_limit_reached"
};
export type RateLimitWindow = {
  usedPercent: number,                      // 整数百分比（源码 i32，四舍五入）
  windowDurationMins: number | null,        // 如 300、10080
  resetsAt: number | null,                  // Unix 秒（实测 1798638185）
};
```

- 本机实测样例（字段真实值摘要）：`primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: ... }`，`secondary: { usedPercent: 31, windowDurationMins: 10080, resetsAt: ... }`，`credits: { hasCredits: false, unlimited: false, balance: "0" }`（注意 **`balance` 是字符串**）。

### 3.12 `account/read`

- 请求：`GetAccountParams = { refreshToken?: boolean }`（stable）。注意在 `ClientRequest` 中该方法的 `params` **必填**（`params: GetAccountParams`），调用时传 `{ method: "account/read", id, params: {} }`。
- 返回：`GetAccountResponse`（[`account.rs#L683`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/src/protocol/v2/account.rs#L683)）：

```ts
export type GetAccountResponse = {
  account: Account | null,
  userId: string | null,
  requiresOpenaiAuth: boolean,
  workspaceRouting: WorkspaceRouting | null, // 源码标 [EXP]（"account/read.workspaceRouting"），但实测 stable 连接也下发
};
export type Account =
  | { "type": "apiKey" }
  | { "type": "chatgpt", email: string | null, planType: PlanType, workspaceName: string | null }
  | { "type": "amazonBedrock", usesCodexManagedCredentials: boolean }
  | { "type": "gcp" };
```

- 本机实测 `experimentalApi:false` 下同样返回了 `workspaceRouting` 对象（含 `chatgptAccountId`、`backendOrigin`、`accountRoutingOverride`）。登录/登出后服务端会推 `account/updated` 通知（`AccountUpdatedNotification`，stable）。

---

## 4. 渲染与状态栏对应的 `ServerNotification`

### 4.1 通用生命周期与完整清单表

所有 item 都有两条通用通知（`common.rs` ServerNotification 列表）：

- `item/started` → `ItemStartedNotification`：`{ item: ThreadItem, threadId: string, turnId: string, startedAtMs: number }`（stable）
- `item/completed` → `ItemCompletedNotification`：`{ item: ThreadItem, threadId: string, turnId: string, contentTokenCount?: number | null, completedAtMs: number }`（stable，与 `v2/ItemCompletedNotification.ts` 生成类型一致；item 的开始时间看 `item.startedAtMs`）

**渲染铁律**：delta 只负责追加到正在进行的 item；`item/completed.item` 是该项的最终权威状态。`ThreadItemPayload` 上的公共字段 `startedAtMs?: number | null`、`completedAtMs?: number | null` 会被平铺到每个 item 顶层（实测 `item` 上确有这两个字段）。

下表覆盖票据第 3 题列出的全部通知/Item。除特别注明外，method 本身及下列 payload 字段均为 **stable**，无需 `experimentalApi`。

| Method / Item | Payload 或结构（精确 TS） | stable / experimental | 触发与语义 / 注意事项 |
| --- | --- | --- | --- |
| `turn/started` | `{ threadId: string, turn: Turn }` | stable | 新 turn 开始。`turn.status` 通常 `"inProgress"`。 |
| `item/agentMessage/delta` | `{ threadId: string, turnId: string, itemId: string, delta: string }` | stable | 由 core `AgentMessageContentDelta` 映射（`event_mapping.rs#L372-L381`）。按 `itemId` 追加文本。 |
| `item/plan/delta` | `{ threadId: string, turnId: string, itemId: string, delta: string }` | stable | 由 Plan 模式 proposed-plan 文本流 `EventMsg::PlanDelta` 映射（`event_mapping.rs#L382-L387`）。与 `turn/plan/updated` 无关。 |
| `item/reasoning/summaryTextDelta` | `{ threadId: string, turnId: string, itemId: string, delta: string, summaryIndex: number }` | stable | 由 `EventMsg::ReasoningContentDelta` 映射。追加到 `reasoning.summary[summaryIndex]`。 |
| `item/reasoning/summaryPartAdded` | `{ threadId: string, turnId: string, itemId: string, summaryIndex: number }` | stable | 由 `EventMsg::AgentReasoningSectionBreak` 映射（**新摘要段落边界**）。在 `summary[summaryIndex]` 预留空字符串槽位。 |
| `item/reasoning/textDelta` | `{ threadId: string, turnId: string, itemId: string, delta: string, contentIndex: number }` | stable | **原始推理文本**，由 `EventMsg::ReasoningRawContentDelta` 映射（`event_mapping.rs#L397-L405`）。追加到 `reasoning.content[contentIndex]`。模型支持 raw reasoning 时才发。 |
| `item/commandExecution/outputDelta` | `{ threadId: string, turnId: string, itemId: string, delta: string }` | stable | 由 `ExecCommandOutputDelta` 映射（`event_mapping.rs#L457-L468`）。stdout/stderr 合并为同一文本流（无 stream 字段），字节块按 UTF-8 lossy 解码（`String::from_utf8_lossy`），直接拼接展示。 |
| `item/commandExecution/terminalInteraction` | `{ threadId, turnId, itemId, processId, stdin }` | stable | 命令运行中的终端交互提示（TTY stdin 请求），可选展示。 |
| `item/fileChange/patchUpdated` | `{ threadId: string, turnId: string, itemId: string, changes: Array<FileUpdateChange> }` | stable | 由 `PatchApplyUpdated` 映射（`event_mapping.rs#L433-L440`）。**全量替换**该 fileChange item 的 `changes`（不是增量追加 delta）。`changes` 按 `path` 字典序排序（`item_builders.rs#L350-L360`）。 |
| `item/fileChange/outputDelta` | `{ threadId, turnId, itemId, delta }` | 类型 stable，但**当前不发送** | 遗留兼容通知。0.180.0 全仓库非测试代码**没有构造/发送点**（`app-server-protocol` 只出现在类型定义，app-server 只出现在 media 分类 match 臂），官方在线文档也明确写 “deprecated … Current app-server versions no longer emit it”。不要订阅它作为数据源。 |
| `item/mcpToolCall/progress` | `{ threadId: string, turnId: string, itemId: string, message: string }` | stable | MCP 工具执行进度文本（`EventMsg::McpToolCallProgress`）。按 `itemId` 更新进度行。 |
| `turn/plan/updated` | `{ threadId: string, turnId: string, explanation: string | null, plan: Array<TurnPlanStep> }` | stable | `update_plan` checklist 工具触发（`bespoke_event_handling.rs#L1397-L1415`）。注意**不带 `itemId`**（不是 item 流，不能按 itemId 合并到某个 plan item）。 |
| `turn/diff/updated` | `{ threadId: string, turnId: string, diff: string }` | stable | 该 turn 跨所有文件变更聚合后的 unified diff（`bespoke_event_handling.rs#L1386-L1392`）。直接渲染或更新 diff 面板。 |
| `thread/tokenUsage/updated` | `{ threadId: string, turnId: string, tokenUsage: ThreadTokenUsage }` | stable | 由 `TokenCount` 事件触发（`bespoke_event_handling.rs#L1682-L1695`），在模型产生 token 计数更新时推送。 |
| `account/rateLimits/updated` | `{ rateLimits: RateLimitSnapshot }` | stable | 由 `TokenCount` 事件同时携带的 `rate_limits` 触发（`bespoke_event_handling.rs#L1698-L1702`）。**payload 只有 `rateLimits` 单桶，没有 `threadId`、没有 `rateLimitsByLimitId`、没有 `ordinaryUsageAllowed`**。 |
| `turn/completed` | `{ threadId: string, turn: Turn }` | stable | turn 结束（status 为 `completed` / `interrupted` / `failed`）。错误详情在 `turn.error`（`TurnError | null`），**不是** `turn.error` 在顶层 payload，也没有顶层 `status`/`error`（在线文档简略写 `{ turn }` 且漏写 `threadId`，0.180.0 两者都有）。 |
| `serverRequest/resolved` | `{ threadId: string, requestId: RequestId }` | stable | 挂起的服务端请求已被回答或被清理（见 5.8）。 |
| `error` | `{ error: TurnError, willRetry: boolean, threadId: string, turnId: string }` | stable | 非 turn 状态错误通知。`willRetry: true` 时服务端会重试、turn 仍保持 active（`live_thread_projection.rs#L168-L177` 只在 `!willRetry` 时把快照标 failed）；`willRetry: false` 时通常随后有失败的 `turn/completed`。 |
| `warning` | `{ threadId: string \| null, message: string }` | stable | 非致命运行时警告（如换模型提示）。另有 `deprecationNotice` `{ summary: string, details: string \| null }`（stable，遇到旧版全量 resume 时发）与 `thread/compacted`（`ContextCompactedNotification` `{ threadId, turnId }`，stable）。 |

#### `ThreadItem` 联合类型中的相关分支（`v2/ThreadItem.ts`）

`ThreadItem` 在 Rust 中为 `ThreadItemPayload`，每个变体都会平铺可选公共字段 `startedAtMs?: number | null`、`completedAtMs?: number | null`，判别键是 `"type"`。源码 `item.rs` 的 `ThreadItemPayload` 枚举体内**没有任何 `#[experimental]`**（所有下列分支均为 stable）：

```ts
// 助手消息
{ type: "agentMessage", id: string, text: string, phase: MessagePhase | null, // "commentary" | "partial_answer" | "final_answer"
  moderation: AgentMessageModeration | null, memoryCitation: MemoryCitation | null,
  delivery: AgentMessageDelivery | null, questions: Array<AsyncUserInputQuestion> | null,
  fileEnvironment: MessageFileEnvironment | null }
// phase 为 null 按文档注释视为普通/未知阶段；partial_answer 是稳定的阶段性正文，后面可能还有工具或更多输出。

// 计划文本（Plan 模式的提案文本，不是 checklist！）
{ type: "plan", id: string, text: string }

// 推理：summary 是摘要分段数组，content 是原始推理文本分段数组
{ type: "reasoning", id: string, summary: Array<string>, content: Array<string> }

// 命令执行
{ type: "commandExecution", id: string, pluginId: string | null, scriptPath: string | null,
  command: string, cwd: LegacyAppPathString /* string */, processId: string | null,
  source: CommandExecutionSource, status: CommandExecutionStatus, // "inProgress" | "completed" | "failed" | "declined"
  commandActions: Array<CommandAction>, aggregatedOutput: string | null,
  exitCode: number | null, durationMs: number | null }

// 文件变更
{ type: "fileChange", id: string, changes: Array<FileUpdateChange>, status: PatchApplyStatus } // PatchApplyStatus: "inProgress" | "completed" | "failed" | "declined"

// MCP 工具调用
{ type: "mcpToolCall", id: string, server: string, environmentId: string | null, tool: string,
  status: McpToolCallStatus,          // "inProgress" | "completed" | "failed"
  arguments: JsonValue, result: McpToolCallResult | null, // { content: JsonValue[], structuredContent: JsonValue | null, _meta: JsonValue | null }
  error: McpToolCallError | null,     // { message: string }
  durationMs: number | null, appContext: McpToolCallAppContext | null,
  mcpAppResourceUri?: string, mcpAppUi: McpAppUi | null, pluginId: string | null, readOnlyHint: boolean | null }

// 客户端 dynamic tool 调用（区别于 mcpToolCall）
{ type: "dynamicToolCall", id: string, namespace: string | null, tool: string, arguments: JsonValue,
  status: DynamicToolCallStatus, contentItems: Array<DynamicToolCallOutputContentItem> | null,
  success: boolean | null, durationMs: number | null }

// Web 搜索
{ type: "webSearch", id: string, query: string, action: WebSearchAction | null, results: Array<JsonValue> | null }

// 图片查看 / 图片生成（详见第 6 节）
{ type: "imageView", id: string, path: LegacyAppPathString }
{ type: "imageGeneration", /* ... 见第 6 节 */ }

// 其他生命周期边界
{ type: "userMessage", id: string, clientId: string | null, content: Array<UserInput> }
{ type: "enteredReviewMode", id: string, review: string } | { type: "exitedReviewMode", id: string, review: string }
| { type: "contextCompaction", id: string }
```

`WebSearchAction`（`v2/WebSearchAction.ts`）完整联合：

```ts
export type WebSearchAction =
  | { "type": "search", query: string | null, queries: Array<string> | null }
  | { "type": "openPage", url: string | null }
  | { "type": "findInPage", url: string | null, pattern: string | null }
  | { "type": "other" };
```

`FileUpdateChange` 与 diff 格式（**极易误渲染的坑**）：

```ts
// v2/FileUpdateChange.ts
{ path: string, kind: PatchChangeKind, diff: string }
// v2/PatchChangeKind.ts（注意 type 值为小写，update 内层键是 snake_case move_path！）
type PatchChangeKind = { "type": "add" } | { "type": "delete" } | { "type": "update", move_path: string | null };
```

根据 `item_builders.rs#L350-L388` 的 `format_file_change_diff`：
- `kind.type === "add"`：`diff` **是新增文件的原始全文内容**，不是带 `+` 前缀的 unified diff！渲染器要自己按 `add` 逐行加 `+` 或全绿底色渲染。
- `kind.type === "delete"`：`diff` **是被删文件的原始全文内容**，同样不带 `-` 前缀！
- `kind.type === "update"`：`diff` 是 unified diff（hunk `@@` 格式）；若 `move_path` 非空，字符串末尾会拼接 `"\n\nMoved to: <path>"`（解析 unified diff 时需留意末尾这段非标准尾巴）。

### 4.2 reasoning 索引语义（`summaryIndex` / `contentIndex`，无 `partIndex`）

源码依据：[`event_mapping.rs#L388-L413`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/src/protocol/event_mapping.rs#L388-L413) 与 [`live_thread_projection.rs#L122-L150`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/src/protocol/live_thread_projection.rs#L122-L150)、`append_indexed_text`（`live_thread_projection.rs#L403-L415`）。

- **摘要**：维护 `string[] summary`。
  - 收到 `summaryPartAdded { summaryIndex }`：等价于 `append_indexed_text(summary, summaryIndex, "")`——如果数组长度小于等于 `summaryIndex`，用空字符串 `""` 补齐长度至 `summaryIndex + 1`。它的作用是确保该索引槽位存在（新摘要分段的开始），**不要**再额外手工 push 一个空串导致索引翻倍错位。
  - 收到 `summaryTextDelta { summaryIndex, delta }`：若 `summary.length <= summaryIndex` 先补空串到 `summaryIndex + 1`，然后 `summary[summaryIndex] += delta`。
  - 渲染时可把 `summary` 中非空段按顺序显示为多个摘要块（`summaryIndex` 可能跳号，空洞位置是 `""`）。
- **原始推理**：维护 `string[] content`。
  - 收到 `textDelta { contentIndex, delta }`：同样按 `contentIndex` 补齐数组并 `content[contentIndex] += delta`。
- 官方投影层对索引有防恶意上限（`index >= 1024` 直接忽略；负数忽略），客户端做同样防御可以避免异常服务端数据撑爆内存。
- 若连接有 `optOutNotificationMethods` 或用户在设置里只要摘要不要 raw 推理，可以用它精确屏蔽 `item/reasoning/textDelta`；`turn/start.summary = "none"` 时通常不会收到摘要流。

### 4.3 命令完成态与状态栏 token 统计

- 命令 `exitCode`、`durationMs`、`status`、`aggregatedOutput` 都从 **`item/completed` 的 `item`**（或 `thread/turns/list`、`thread/items/list` 返回的 item）读取；`item/commandExecution/outputDelta` 只有 `delta` 文本，**没有 `exitCode` 或 `duration`**。`status` 为 `"declined"` 表示用户拒绝审批后未执行或终止。
- 断线/重订阅回放投影中，命令 `aggregatedOutput` 有服务端 20,000 字符截断保护（`live_thread_projection.rs#L18-L21`，前缀 `"[output truncated]\n"`），全量历史仍以落盘 item 为准。
- token 统计 `ThreadTokenUsage`（`thread.rs#L2392-L2427`）：

```ts
export type ThreadTokenUsage = {
  total: TokenUsageBreakdown,               // 线程累计用量
  last: TokenUsageBreakdown,                // 最近一次模型响应（单次 API completion）用量，更适合近似当前上下文占用
  modelContextWindow: number | null,        // 模型上下文窗口 token 上限；可能为 null
};
export type TokenUsageBreakdown = {
  totalTokens: number,
  inputTokens: number,
  cachedInputTokens: number,
  cacheWriteInputTokens: number,            // 0.180.0 已稳定存在（Rust 带 #[serde(default)]，兼容老数据）
  outputTokens: number,
  reasoningOutputTokens: number,
};
```

  - 状态栏上下文占比建议按 `last` 的输入侧（常见客户端做法是 `last.totalTokens` 或 `inputTokens` 对比 `modelContextWindow`，具体口径属于产品策略）计算并处理 `modelContextWindow == null` 时隐藏百分比；本报告只确认字段名与类型，不替官方规定唯一公式。
- 限流状态栏合并逻辑：`account/rateLimits/updated` 只给 `{ rateLimits }` 单桶，源码注释（`account.rs#L875` 上方）明确建议：“Clients should merge available values into the most recent `account/rateLimits/read` response or refetch that snapshot. Nullable account metadata may be unavailable in a rolling update and does not clear a previously observed value.” 因此收到增量时**保留本地已知的非空 `limitName`、`planType` 等元数据**，需要多桶 `rateLimitsByLimitId` 时再 refetch `account/rateLimits/read`（可加防抖，避免每次 token 计数都发请求）。

---

## 5. 审批与交互类 `ServerRequest`（server → client 带 `id`）

### 5.1 总表与回包通则

`ServerRequest` 在 `0.180.0` 共 10 个 method（全部出现在 stable TS 中，没有方法级 `#[experimental]`）：

| Method | 参数类型 / 返回类型 | 传输层 stable/experimental | 实际是否发送及条件 |
| --- | --- | --- | --- |
| `item/commandExecution/requestApproval` | `CommandExecutionRequestApprovalParams` / `CommandExecutionRequestApprovalResponse` | 方法 stable；**params 的 `availableDecisions` 与 `additionalPermissions` 为 `[EXP]` 字段**（未开 experimentalApi 时服务端会剥离） | **会发送**。由 `turn/start` 发起的 turn 中 `ExecApprovalRequest` 事件映射（`bespoke_event_handling.rs#L688-L786`）。 |
| `item/fileChange/requestApproval` | `FileChangeRequestApprovalParams` / `FileChangeRequestApprovalResponse` | 方法及全部 params 字段 stable | **会发送**。由 `ApplyPatchApprovalRequest` 事件映射（`bespoke_event_handling.rs#L657-L687`），包括 legacy patch 审批事件在 v2 turn 中也走这里。 |
| `item/permissions/requestApproval` | `PermissionsRequestApprovalParams` / `PermissionsRequestApprovalResponse` | 方法及全部字段 stable | **条件触发，默认配置下通常不会发**。由 `RequestPermissions` 事件映射（`bespoke_event_handling.rs#L946-L975`），来自内置 `request_permissions` 工具；该工具注册要求 `Feature::RequestPermissionsTool`（feature key `request_permissions_tool`），本机 `codex features list` 实测其为 `under development` 且默认 `false`。需用户在 `[features]` 开启。 |
| `item/tool/requestUserInput` | `ToolRequestUserInputParams` / `ToolRequestUserInputResponse` | **方法及全部字段 stable**（Rust doc 注释写 `EXPERIMENTAL`，但未加 `#[experimental]` 宏） | **会发送（受工具开关约束）**。由 `RequestUserInput` 事件映射（`bespoke_event_handling.rs#L822-L869`）。内置 `request_user_input` 工具注册由 `experimental_request_user_input_enabled` 控制，配置键为 `[tools.experimental_request_user_input] enabled = ...`，代码 `is_none_or(\|config\| config.enabled)` 表明**默认开启**（可被显式设为 false 关闭）；工具具体对模型暴露还受 collaboration mode / features 影响。 |
| `mcpServer/elicitation/request` | `McpServerElicitationRequestParams` / `McpServerElicitationRequestResponse` | 方法 stable；`params` 的 `openai/userVerification` mode 为 `[EXP]` | **会发送**。MCP server 发起 elicitation 时触发；`openai/form` mode 需要 `initialize.capabilities.mcpServerOpenaiFormElicitation: true`（或 `capabilities.extensions` 声明相应扩展）才下发（源码 `initialize_processor.rs#L77-L80` 与官方文档第 1205 行）。`openai/userVerification` 见 5.5 特殊限制。 |
| `execCommandApproval`（v1 根目录） | `ExecCommandApprovalParams` / `ExecCommandApprovalResponse` | 类型在 stable `ServerRequest` 中，注释 `DEPRECATED APIs below` | **0.180.0 实际不再由 app-server 发送**。全仓 `send_request(ServerRequestPayload::ExecCommandApproval(...))` 非测试调用点为 **0**（仅 `common.rs` 单元测试构造过用于序列化测试）。源码注释说明仅用于 legacy `SendUserTurn` / `SendUserMessage`。 |
| `applyPatchApproval`（v1 根目录） | `ApplyPatchApprovalParams` / `ApplyPatchApprovalResponse` | 类型在 stable `ServerRequest` 中，`DEPRECATED` | **同上，0.180.0 非测试发送调用点为 0**（仅 `outgoing_message.rs` 单测构造过一次）。`ApplyPatchApprovalRequest` 实际映射到 v2 `item/fileChange/requestApproval`。 |

通用规则：
- 每条请求都带 `id`（0.180.0 服务端实际发的是从 0 递增的**数字** id，但类型 `RequestId = string | number`，回包原样回传即可）。按 `id` 存入 pending map，不要用 `itemId` 当 map 键（网络审批一个请求可能对应多个排队审批，或同一 item 多次审批）。
- 客户端回复帧格式：`{ "id": <原样 id>, "result": <下方各 Response 对象> }`（无 `"jsonrpc"`、无 `method`）。
- **不要用 JSON-RPC `error` 回包表达用户拒绝**：源码 `on_file_change_request_approval_response` 等处理函数中，`Ok(Err(err))` 会落入“approval request failed”分支（fileChange 直接 `ReviewDecision::denied("approval request failed")`；command 分支 `fail_exec_approval` 失败退出；userInput 视为 client rejected）。要表达用户拒绝/取消，应回复正常 `result`，分别用 `decision: "decline"`（拒绝本次）或 `decision: "cancel"`（取消/中止，command 的 `Cancel` 映射为 `ReviewDecision::Abort`）。
- 客户端回包 JSON 字段若无法反序列化为对应 Response 类型（例如把 `answers` 写成字符串数组而不是对象），服务端同样按拒绝/失败兜底处理。
- 回复后（以及被其他客户端应答、网络审批目标状态变化、turn 开始/完成/打断清理时）服务端会发 `serverRequest/resolved`（[`outgoing_message.rs#L299-L307`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/outgoing_message.rs#L299-L307)、[`thread_lifecycle.rs#L1475-L1491`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/request_processors/thread_lifecycle.rs#L1475-L1491)，广播给该 thread 的订阅连接）。收到后按 `requestId` 关闭对应弹窗（幂等：若该请求是自己刚回答的，收到它时弹窗可能已经关闭）。

### 5.2 `item/commandExecution/requestApproval`

Params（`CommandExecutionRequestApprovalParams`，[`item.rs#L1714`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/src/protocol/v2/item.rs#L1714)；stable 导出已确认）：

```ts
export type CommandExecutionRequestApprovalParams = {
  kind: CommandExecutionApprovalKind,          // "command" | "humanCommand" | "writeStdin"（全 stable）
  threadId: string,
  turnId: string,
  itemId: string,
  startedAtMs: number,                         // Unix 毫秒
  approvalId?: string | null,                  // 部分审批（如网络审批）有独立 approvalId；回包无需回传
  environmentId: string | null,                // TS 未加 ? 但 Rust 为 Option<String>，读时容忍 undefined/null
  reason?: string | null,
  networkApprovalContext?: NetworkApprovalContext | null, // 非空表示这是“托管网络访问审批”，不要拿 command 当普通 shell 命令展示
  command?: string | null,                     // 网络审批场景下服务端会把 command/cwd/commandActions 置为 null
  cwd?: LegacyAppPathString | null,
  commandActions?: Array<CommandAction> | null,
  proposedExecpolicyAmendment?: ExecPolicyAmendment | null,         // 根目录 ExecPolicyAmendment = string[]
  proposedNetworkPolicyAmendments?: Array<NetworkPolicyAmendment> | null,
  // 下面 2 个字段仅 --experimental TS 中存在，且未开 experimentalApi 时服务端显式 strip：
  additionalPermissions?: AdditionalPermissionProfile | null,       // [EXP] item/commandExecution/requestApproval.additionalPermissions
  availableDecisions?: Array<CommandExecutionApprovalDecision> | null, // [EXP] item/commandExecution/requestApproval.availableDecisions
};
```

- `CommandExecutionApprovalDecision` 完整枚举（`v2/CommandExecutionApprovalDecision.ts`）：

```ts
export type CommandExecutionApprovalDecision =
  | "accept"
  | "acceptForSession"
  | { "acceptWithExecpolicyAmendment": { "execpolicy_amendment": ExecPolicyAmendment } } // ExecPolicyAmendment 是 string[]！外层 key 和下划线 execpolicy_amendment 注意精确拼写
  | { "applyNetworkPolicyAmendment": { "network_policy_amendment": NetworkPolicyAmendment } } // NetworkPolicyAmendment = { host: string, action: "allow" | "deny" }，内层键也是下划线 network_policy_amendment
  | "decline"
  | "cancel";
```

  - 本报告逐一打开生成文件核实过：`import type { ExecPolicyAmendment } from "./ExecPolicyAmendment"` 指向 `v2/ExecPolicyAmendment.ts`，内容是 `export type ExecPolicyAmendment = Array<string>`（**不是** `permissions.rs` 里那个 `{ command: string[] }` 内部结构）。`NetworkPolicyAmendment.ts` 为 `{ host: string, action: NetworkPolicyRuleAction }`，`NetworkPolicyRuleAction = "allow" | "deny"`。

- 客户端回包 `result`（`CommandExecutionRequestApprovalResponse = { decision: CommandExecutionApprovalDecision }`）精确 JSON 示例：

```json
{ "id": 7, "result": { "decision": "accept" } }
{ "id": 7, "result": { "decision": "acceptForSession" } }
{ "id": 7, "result": { "decision": "decline" } }
{ "id": 7, "result": { "decision": "cancel" } }
{ "id": 7, "result": { "decision": { "acceptWithExecpolicyAmendment": { "execpolicy_amendment": ["git", "status"] } } } }
{ "id": 7, "result": { "decision": { "applyNetworkPolicyAmendment": { "network_policy_amendment": { "host": "example.com", "action": "allow" } } } } }
```

- `availableDecisions` 使用规则：
  - 服务端发出的参数中 `available_decisions` 总是由 `ev.effective_available_decisions()` 计算为非 null `Some(...)`（`bespoke_event_handling.rs#L690-L694`），但在未开 `experimentalApi` 的连接上会被 `strip_experimental_fields()` 剥成缺省。
  - 开了 `experimentalApi: true` 时，**优先只渲染 `availableDecisions` 数组里给出的决策选项**（有序列表）；为 `undefined`/`null` 时回退展示默认选项 `["accept", "acceptForSession", "decline", "cancel"]`。
- `kind: "humanCommand"` 与 `capabilities.requiredHumanApproval`（[`v1.rs#L46-L50`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/src/protocol/v1.rs#L46-L50)、[`outgoing_message.rs#L535-L546`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/outgoing_message.rs#L535-L546)、`#L1219-L1222`）：
  - `humanCommand` 要求连接在 `initialize` 时同时设 `capabilities.experimentalApi: true` 和 `capabilities.requiredHumanApproval: true`，否则服务端不会把请求发给该连接（若没有任何合格连接，服务端直接不发出该审批请求，见 `outgoing_message.rs#L543-L545`）。
  - 对 `humanCommand` 类型请求，文档注释要求“Present humanCommand approvals to a person and return only a one-time decision”（UI 只给一次性选项，不提供 session 级持久授权，且必须真人点击）。

### 5.3 `item/fileChange/requestApproval`

- Params（`FileChangeRequestApprovalParams`，全 stable）：

```ts
export type FileChangeRequestApprovalParams = {
  threadId: string, turnId: string, itemId: string, startedAtMs: number,
  reason?: string | null,
  grantRoot?: string | null, // 若用户授予目录写权限的根路径上下文
};
```

  - **没有 `availableDecisions`**。UI 固定提供 4 个决策即可。
- 决策枚举：`FileChangeApprovalDecision = "accept" | "acceptForSession" | "decline" | "cancel"`。
- 回包 `result`（`FileChangeRequestApprovalResponse = { decision: FileChangeApprovalDecision }`）示例：

```json
{ "id": 8, "result": { "decision": "accept" } }
{ "id": 8, "result": { "decision": "acceptForSession" } }
{ "id": 8, "result": { "decision": "decline" } }
{ "id": 8, "result": { "decision": "cancel" } }
```

- 顺序（官方文档一致）：`item/started`（`fileChange` item）→ `item/commandExecution/...` 无；这里是 `item/fileChange/requestApproval` → 客户端 `result` → `serverRequest/resolved` → `item/completed`（最终 `fileChange.status` 为 `completed | failed | declined`）。补丁 diff 预览可用该 item 的 `changes` 或最新 `item/fileChange/patchUpdated` 缓存。

### 5.4 `item/permissions/requestApproval`

- Params（`PermissionsRequestApprovalParams`，全 stable）：

```ts
export type PermissionsRequestApprovalParams = {
  threadId: string, turnId: string, itemId: string,
  environmentId: string | null,
  startedAtMs: number,
  cwd: LegacyAppPathString, // 字符串
  reason: string | null,
  permissions: RequestPermissionProfile,
};
// RequestPermissionProfile：
{ network: AdditionalNetworkPermissions | null, fileSystem: AdditionalFileSystemPermissions | null }
// AdditionalNetworkPermissions = { enabled: boolean | null }
// AdditionalFileSystemPermissions = { read: string[] | null, write: string[] | null, globScanMaxDepth?: number, entries?: Array<FileSystemSandboxEntry> }
```

  - 文件系统路径字段（`cwd`、`read`/`write` 数组元素）在线文档说明在 wire 上是绝对路径。
- Response（`PermissionsRequestApprovalResponse`）：

```ts
export type PermissionsRequestApprovalResponse = {
  permissions: GrantedPermissionProfile, // { network?: AdditionalNetworkPermissions, fileSystem?: AdditionalFileSystemPermissions }
  scope: PermissionGrantScope,           // "turn" | "session"。TS 必填；Rust 有 #[serde(default)] 默认 Turn，建议显式传
  strictAutoReview?: boolean,            // 可选；true 表示本 turn 后续每条命令先经 normal sandboxed review
};
```

- 回包示例：

```json
{ "id": 9, "result": { "permissions": { "network": { "enabled": true } }, "scope": "turn", "strictAutoReview": false } }
{ "id": 10, "result": { "permissions": { "fileSystem": { "write": ["/abs/path"] } }, "scope": "session" } }
{ "id": 11, "result": { "permissions": {}, "scope": "turn" } }
```

  - 空授予（`permissions: {}`）等价于未授予新权限（权限弹窗点拒绝时可回 `{}`）。
  - **只回授予的子集**：未请求的权限不要塞进去（会被忽略）；`scope: "session"` 在本 session 后续 turn 保留该授予，`"turn"` 仅当前 turn。用户拒绝也可选择回 `{}` 而非 error（`request_permissions` 响应解析失败在源码中也回退为默认空授予，见 `bespoke_event_handling.rs` `request_permissions_response_from_client_result`）。
- 再次提醒触发前提：默认 `request_permissions_tool` feature 为 `false`；若产品要保证此弹窗能出现，需在文档/规格里写明依赖 `[features] request_permissions_tool = true`（以及模型选择调用该工具）。

### 5.5 `item/tool/requestUserInput` 与 `mcpServer/elicitation/request`

#### `item/tool/requestUserInput`

- Params（`ToolRequestUserInputParams`，`v2/ToolRequestUserInputParams.ts`）：

```ts
export type ToolRequestUserInputParams = {
  threadId: string, turnId: string, itemId: string,
  questions: Array<ToolRequestUserInputQuestion>, // 通常 1-3 题（在线文档说明）
  isBlocking: boolean,
  autoResolutionMs: number | null, // 建议的超时毫秒数：0.180.0 app-server 源码只透传该值、没有基于它启动定时器（非测试 grep 仅见赋值透传）；在线文档说明由 host client 在到期后自行解决该 prompt。客户端应启动本地计时器并在到期时回包，同时监听 resolved 关闭弹窗
};
export type ToolRequestUserInputQuestion = {
  id: string, header: string, question: string,
  isOther: boolean,       // true 表示允许/需要自由文本输入（“Other”）
  isSecret: boolean,      // true 时输入框必须做密码掩码，不能明文回显
  options: Array<ToolRequestUserInputOption> | null, // { label: string, description: string }；自由输入题可为 null
};
```

- Response（`ToolRequestUserInputResponse`）：`{ answers: { [questionId: string]: ToolRequestUserInputAnswer } }`，每个 value 是 **`{ answers: Array<string> }`**（注意是对象包一层 `answers` 数组，不是 `answers[qid]: string`！），key 是问题的 `id`。core 收到后把整个 `{"answers": { "<qid>": {"answers": [...]} }}` 原样 JSON 序列化作为工具输出回给模型（`core/src/tools/handlers/request_user_input.rs`），因此通常放选中选项的 `label` 字符串或用户在 `isOther` 下输入的自由文本即可被模型理解。示例：

```json
{
  "id": 12,
  "result": {
    "answers": {
      "q_color": { "answers": ["Paul Tol High Contrast"] },
      "q_custom": { "answers": ["用户输入的自定义说明"] }
    }
  }
}
```

- 超时/跳过/取消的交互处理：`autoResolutionMs` 非空时客户端在本地计时到期后主动回包（例如回空 `answers: {}` 或回包含默认/跳过语义的答案，按产品交互选择）；若 turn 切换导致服务端提前清理请求，服务端会发 `serverRequest/resolved`，客户端收到后应取消本地计时器并关闭弹窗（幂等）。如果客户端想主动跳过某题，可按文档/core 约定对可空或非必填题回空数组，但更稳妥是弹窗提供“取消”回 `{}`（`answers: {}`）或按工具允许的最小答案回包——源码对 `{}` 反序列化合法（`HashMap` 默认空 map），随后交给 core `RequestUserInputResponse` 处理。

#### `mcpServer/elicitation/request`

- Params 联合类型（`McpServerElicitationRequestParams = { threadId: string, turnId: string | null, serverName: string, environmentId: string | null } & (<mode 分支>)`）：

| `mode` 值 | 分支额外字段 | stable / experimental | 下发前提 |
| --- | --- | --- | --- |
| `"form"` | `message: string, requestedSchema: McpElicitationSchema, _meta: JsonValue \| null` | stable | 默认模式，MCP 标准表单 elicitation |
| `"openai/form"` | `message: string, requestedSchema: JsonValue, _meta: JsonValue \| null` | stable | 需 `capabilities.mcpServerOpenaiFormElicitation: true`（或 `extensions` 声明 `openai/form`） |
| `"openaiForm"` | 同 `openai/form` | stable（legacy 别名形态，在生成 TS 中存在） | 兼容旧版客户端/服务端协商；文档主要提 `openai/form` |
| `"url"` | `message: string, url: string, elicitationId: string, _meta: JsonValue \| null` | stable | 打开浏览器/URL 让用户完成外部操作（如 OAuth）；UI 展示 URL 按钮而不是表单 |
| `"openai/userVerification"` | `title: string, description: string, challenge: string, _meta: JsonValue \| null` | **[EXP]** | 普通第三方 TUI **实际不会收到**：`initialize_processor.rs#L95-L103` 要求 `experimentalApi` 为 true、连接来源匹配（in-process `"codex-tui"` 或 stdio `clientInfo.name == "Codex Desktop"`）且设备支持验证。无需作为首版主路径实现。 |

- `McpElicitationSchema`（`mode: "form"` 的 `requestedSchema`）：`{ type: "object", properties: { [key: string]: McpElicitationPrimitiveSchema }, required?: string[], $schema?: string }`。`McpElicitationPrimitiveSchema` 是 `string`（含 enum 变体）/ `number` / `boolean` 4 种 primitive schema 联合（文件 `McpElicitationEnumSchema.ts`、`McpElicitationStringSchema.ts`、`McpElicitationNumberSchema.ts`、`McpElicitationBooleanSchema.ts`）。UI 按字段类型渲染文本框/下拉/数字框/开关即可。
- Response（`McpServerElicitationRequestResponse`）：

```ts
export type McpServerElicitationRequestResponse = {
  action: "accept" | "decline" | "cancel",
  content: JsonValue | null,  // accept 时填符合 requestedSchema 的对象；decline/cancel 填 null。Rust Option 允许省略，但显式给 null 最规范
  _meta: JsonValue | null,    // 可给 null
};
```

- 回包示例：

```json
{ "id": 13, "result": { "action": "accept", "content": { "apiKey": "..." }, "_meta": null } }
{ "id": 13, "result": { "action": "decline", "content": null, "_meta": null } }
{ "id": 13, "result": { "action": "cancel", "content": null, "_meta": null } }
```

- 工具/应用审批与 elicitation 的关系：MCP tool 本身若触发审批（如 side-effect 工具），官方文档说明可能通过 `mcpServer/elicitation/request` 或交互工具请求提示；用户拒绝后对应 `mcpToolCall` item 以 `error` 完成（`status: "failed"`）。当前 0.180.0 wire method 名只有 `item/tool/requestUserInput`，**没有**在线文档正文中偶尔简称的 `tool/requestUserInput` 这个独立 method。

### 5.6 兼容旧版 `execCommandApproval` / `applyPatchApproval` 的结论与兜底类型

- 结论：**针对 `turn/start` 驱动的现代 v2 TUI，0.180.0 不会发送这两个 v1 方法**（Rust 源码注释：`This request is used for Turns started via the legacy APIs (i.e. SendUserTurn, SendUserMessage)`，加上全仓非测试零发送点验证）。客户端可以在请求分发 switch 中为它们留一个“未知/不支持请求”的默认兜底（例如不弹旧版 UI，或收到时回复 decline/空拒绝并记日志），不必做首版交互主流程；如果担心未来跨小版本回退（目标 0.180.x），下面列出精确结构以便低成本兼容：

```ts
// 根目录 Params（注意字段命名是 camelCase conversationId，不是 threadId！）
export type ExecCommandApprovalParams = {
  conversationId: ThreadId, callId: string, approvalId: string | null,
  command: Array<string>, cwd: string, reason: string | null, parsedCmd: Array<ParsedCommand>,
};
export type ApplyPatchApprovalParams = {
  conversationId: ThreadId, callId: string, fileChanges: { [key in string]: FileChange },
  reason: string | null, grantRoot: string | null,
};
// FileChange（根目录）：
// { "type": "add", content: string } | { "type": "delete", content: string } | { "type": "update", unified_diff: string, move_path: string | null }

// 回包均为 { decision: ReviewDecision }，ReviewDecision（根目录 ReviewDecision.ts）：
export type ReviewDecision =
  | "approved"
  | { "approved_execpolicy_amendment": { proposed_execpolicy_amendment: string[] } } // 根目录 ExecPolicyAmendment = string[]
  | "approved_for_session"
  | "approved_mcp_policy_amendment"
  | { "network_policy_amendment": { network_policy_amendment: NetworkPolicyAmendment } }
  | { "denied": { rejection: string } }
  | "timed_out"
  | "abort";
// 例如拒绝：{ "id": reqId, "result": { "decision": { "denied": { "rejection": "user declined" } } } } 或 { "decision": "abort" }
```

### 5.7 为何一定要处理 `serverRequest/resolved`

源码 [`outgoing_message.rs#L299-L307`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/outgoing_message.rs#L299-L307) 中 `resolve_server_request` 会取消 pending callback 并向订阅该 thread 的所有连接广播 `ServerRequestResolvedNotification { threadId, requestId }`。触发场景包括：
1. 任一客户端提交了正常应答（`resolve_server_request_on_thread_listener` 在各 approval/userInput 响应处理函数中被调用）；
2. 网络审批已被解决（`NetworkApprovalResolved` 事件，`bespoke_event_handling.rs#L811-L820`）；
3. 提问请求被 withdraw（`outgoing_message.rs` / `thread_state.rs` 的 prompt withdraw 逻辑）；
4. turn 状态切换、打断或完成清理了挂起请求（`bespoke_event_handling.rs#L2985` 可见清理错误码 `-1` `"client request resolved because the turn state was changed"`、`data: { reason: "turnTransition" }` 的内部取消测试用例）。

因此 UI 状态机应把 `{ pendingServerRequests: Map<RequestId, ...> }` 作为单一事实源，收到 `serverRequest/resolved` 或本地回包成功时都执行同一个幂等删除函数。

---

## 6. 图片相关 Item、content 类型与数据源格式

### 6.1 Codex 产生的图片在协议中出现的位置

`ThreadItem` 中与图片直接相关的两个 Item 变体（均 stable），加上其他工具结果里的图片块：

1. **`imageView`（本地路径）**：`{ "type": "imageView", "id": string, "path": string }`。由 `ViewImageToolCall` 工具调用产生（`thread_history.rs` / `v2/item.rs` 中 `ThreadItemPayload::ImageView` 的 `path: LegacyAppPathString`，wire 为路径字符串）。这是 Codex 在查看某张图（如截图文件）时记录的图片引用，**没有内联 base64**。同机 TUI 可直接读 `path`；也可以通过协议 `fs/readFile` 获取文件 bytes（`fs/readFile` 响应含 base64 数据字段，见 `v2/fs.rs`）。
2. **`imageGeneration`（生成图，内联结果、fileId 与可选本地落盘路径）**：

```ts
// ThreadItem 分支：{ "type": "imageGeneration" } & ImageGenerationItem（根目录 ImageGenerationItem.ts / ext/items/src/image_generation.rs）
// 数据引用部分 GeneratedImageRef 是 untagged 二选一：
//   { "fileId": string }  或  { "result": string }   （注意若两个都有，Rust 注释要求 File 在前，以 fileId 为准）
type ImageGenerationThreadItem = {
  "type": "imageGeneration",
  id: string,
  status: string,                       // 字符串状态（如生成中/完成/失败状态值，非封闭 TS 枚举）
  revisedPrompt: string | null,
  failure: ImageGenerationFailure | null, // tagged union（type 字段判别），例如 usageLimitExceeded 等
  generationId: string | null,          // 后端图片生成 ID（非 imagegen_request_id，后者不上 wire）
  inputImages?: Array<ImageGenerationInputImage>, // 输入参考图：[{ path: LegacyAppPathString, ... }]（本地路径列表）
  transparentBackground?: boolean,
  savedPath?: string,                   // AbsolutePathBuf：图片扩展保存到本地的绝对路径（成功落盘时有值）
  imageMetadata?: { [key in string]: JsonValue },
} & ({ fileId: string } | { result: string });
```

   - 数据源优先级建议（渲染端）：
     a. 若 `savedPath` 存在：优先用本地路径加载（避免在 TUI 内存/渲染缓存里反复处理大 base64）；
     b. 若分支是 `result`：`result` **可能是裸 base64（无 `data:` 前缀），也可能是完整 `data:image/...;base64,...` data URL**（源码 `thread_image_references.rs#L80-L87` 的 `generated_body` 明确处理这两种情况：“Generated images can also be bare base64”）。客户端检测是否以 `data:` 开头，不是则拼 `data:image/png;base64,${result}`（或先 magic bytes 判 MIME，png 为常见默认）；
     c. 若只有 `fileId`：表示 durable attachment-store 身份引用（图片生成工具上传后返回 `UploadResult::File { file_id }` 时写入，`ext/image-generation/src/tool.rs#L380`）。**`thread/images/read` 不能直接按 `fileId` 读取**（其入参根本没有 `fileId`，内部 `read_image` 也只匹配 `GeneratedImageRef::Inline` / `ImageReference::Inline`，见 `thread_image_references.rs#L259-L291`）。遇到只有 `fileId` 且没有 `savedPath` 的 item，首版可做占位/延迟重试策略或依赖落盘 item 历史水合结果，不要假定能从 `result` 拿到数据。
   - 历史读取的 `result` 水合：本地持久化 store 在正常历史读取（`ImageHydration::Eager`，未延迟图片）时会调用 `fields.base64(result)` 把内部 rollout 图片引用还原为内联 base64 data URL（`thread-store/src/local/thread_history/images.rs`），所以历史分页默认拿到的 `result` 一般是可用的内联数据。

3. **MCP 工具返回的图片**：在 `mcpToolCall` item 的 `result.content`（`Array<JsonValue>`，wire 形状原样透传 MCP content blocks，见 `v2/mcp.rs#L261-L272` 注释）里，类型为 MCP image content block：

```json
{ "type": "image", "data": "Zm9v", "mimeType": "image/png" }
```

   - 字段名是 `data`（**裸 base64 字符串，不带 `data:` 前缀**）和 `mimeType`（MIME 类型字符串）——已核对 `core/src/mcp_tool_call_tests.rs#L1340-L1345` 的精确 fixture。渲染时拼 `data:${block.mimeType};base64,${block.data}`。
   - 同数组里也可能有 `{ "type": "text", "text": "..." }`、`{ "type": "audio", ... }` 或 resource 块，渲染器要按 `block.type` 判别，未知类型忽略或折叠显示。
   - `structuredContent`（`JsonValue | null`）里也可能有工具自定义结构，但不是标准 MCP 图片入口，不要优先依赖。

4. **其他工具输出里的图片**：
   - `dynamicToolCall` item 的 `contentItems`：`DynamicToolCallOutputContentItem` 为 `{ "type": "inputImage", imageUrl: string }`（**camelCase 的 `inputImage` 与 `imageUrl`**，`imageUrl` 可以是 data URI 或 URL），另有 `inputText` / `inputAudio`。
   - `functionCallOutput` item（通过 `turn/start.toolOutput` 提供的工具输出）：`output` 是 `string | Array<FunctionCallOutputContentItem>`，其中图片块是 Responses API 风格的 `{ "type": "input_image", image_url: string, detail?: ImageDetail }`（snake_case，可能是 `{ image_url }` 或 `{ file_id }` 联合）。

5. **用户消息里的图片**（渲染时间线历史 user bubble 时也要处理）：`userMessage` 的 `content: Array<UserInput>` 包含 `{ type: "image", url, detail? }`、`{ type: "image", fileId, detail? }` 或 `{ type: "localImage", path, detail? }`。

### 6.2 历史图片延迟加载（`deferImages` 与 `thread/images/read`，均为 experimental）

- 若希望避免历史分页一次拉回大量 base64，可在开 `experimentalApi: true` 后传 `deferImages: true`（`thread/turns/list` 或 `thread/items/list` 参数）。
- 满足投影条件时（见 2.4），响应中相关 item 会变成延迟变体（`ThreadListItem` / `ThreadListInput`）：
  - userMessage 的 content 项变为 `{ "type": "image", "imageRef": { "turnId": string, "itemId": string, "index": number, "width": number | null, "height": number | null, "sourceKey": string | null }, "detail": ImageDetail | null }`（`DeferredImageInput`）；
  - imageGeneration 项变为带 `"imageRef": ThreadImageRef` 的形状（其余字段保留，不带 `result`）。`index` 对 userMessage 是 content 数组下标（`imageRef` 构造时使用 content 位置 index），对 imageGeneration 恒为 `0`。
- 回读单张图调用 experimental 方法 **`thread/images/read`**（[`common.rs#L1004-L1009`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/src/protocol/common.rs#L1004-L1009)）：

```ts
// 请求 params（ThreadImageReadParams）：
{ threadId: string, turnId: string, itemId: string, index: number, sourceKey?: string } // sourceKey 若有 imageRef.sourceKey 就原样带回防错位
// 返回（ThreadImageReadResponse，untagged）：
{ "url": string } | { "result": string }
```

  - `{ url }` 对应用户输入内联图片（返回原 data URL 字符串），`{ result }` 对应生成图（返回原 `result` 字符串）。解析时看存在哪个键即可。
  - `index` 越界、`sourceKey` 不匹配或图片不可读时返回 `-32600`（`message: "image is unavailable"`，`thread_processor.rs#L1182-L1193`）。
- 默认不传 `deferImages` 时一切图片保持内联返回，TUI 首版若采用 `--experimental` 类型但请求不带 `deferImages`，解码逻辑主要处理 `result` / `url` / `path` / MCP `data` 即可，只需把 `imageRef` 作为防御性分支兼容。

---

## 7. 每一项 stable vs experimental 总核对表

汇总标记说明：
- **stable（请求/方法/通知级）**：在默认 `generate-ts` 中存在，且运行时 `experimental_reason()` 为 `None`；`initialize` 可不传 `capabilities.experimentalApi`（默认 false）。
- **字段 `[EXP]`**：所在方法本身 stable，但该字段标了 `#[experimental]`，不在 stable TS 中；`experimentalApi: false` 时发送会在分发前报 `-32600 "<reason> requires experimentalApi capability"`（或嵌套内层 reason）。
- **输出字段标 `[EXP]` 但 stable 连接也会下发**：响应侧无通用字段剥离（仅命令审批 params 两个字段例外）。

| 项目 | stable / experimental 精确结论 | 需要 `capabilities.experimentalApi: true` 吗？ |
| --- | --- | --- |
| `initialize` 方法、`initialized` 通知 | stable | 不需要（未初始化前其他请求报 `-32600`） |
| `capabilities.experimentalApi` 本身 | stable 字段（`InitializeCapabilities`） | 本身就是用来开启实验能力的开关，默认 false |
| `thread/start` 方法 | stable | 不需要 |
| `thread/start` 常用参数（`model`, `modelProvider`, `cwd`, `approvalPolicy` 非 granular, `sandbox`, `config`, `developerInstructions`, `ephemeral` 等） | stable（`approvalPolicy` 的 `granular` 变体为 `[EXP]`） | 基础字段不需要；granular approvalPolicy 需要 |
| `thread/start` 其他参数：`historyMode`, `permissions`, `dynamicTools`, `useSearchMcp`, `runtimeWorkspaceRoots`, `experimentalRawEvents` 等 | `[EXP]` 字段（完整列表见 3.2） | **需要**（传了未开开关会 `-32600`） |
| `thread/start` 响应中的 `activePermissionProfile`, `multiAgentMode`, `runtimeWorkspaceRoots` | 源码标 `[EXP]`，但实测 stable 连接也下发 | 不强制需要（建议解析类型容忍） |
| `thread/resume` 方法与 `excludeTurns` | stable（`excludeTurns: true` 实测返回 `thread.turns: []`） | 不需要 |
| `thread/resume` 的 `initialTurnsPage`（及 `path`、`history`、`useSearchMcp` 等参数） | `initialTurnsPage` 等标 `[EXP]` | `initialTurnsPage` **需要**（实测未开返回 `-32600 thread/resume.initialTurnsPage requires experimentalApi capability`） |
| `thread/resume` 返回的 `turnsBackwardsCursor`, `itemsBackwardsCursor`, `itemsRevision?` | stable TS 字段 | 不需要 |
| `thread/fork` 方法与 `lastTurnId`, `excludeTurns`, `ephemeral` | stable | 不需要 |
| `thread/fork` 的 `beforeTurnId`, `attachToSource`, `path` 等 | `[EXP]` 字段 | **需要** |
| `thread/turns/list` 方法与 `threadId, cursor, limit, sortDirection, itemsView` | 方法及这些参数 stable；`deferImages` 参数为 `[EXP]` | 不需要；用 `deferImages` 才需要 |
| `thread/turns/list` 返回的 `itemsRevision?`、`nextCursor`、`backwardsCursor` 及元素 `Turn` 字段 | stable；元素上的 `metadata` 字段源码标 `[EXP]` 但 wire 会带（常为 null） | 分页本身不需要 |
| `thread/items/list` 方法及 `turnId, cursor, limit, sortDirection` | 方法及这些参数 stable | 不需要 |
| `thread/items/list` 的 `deferImages` 与 `deferOutput` 的内部启用 | `deferImages` `[EXP]`；`deferOutput` 内部 `commandExecution`/`mcpToolCall` 为 `[EXP]`（外层 `deferOutput` 虽在 stable TS） | **两者启用都需要**（stable 传 `deferOutput.commandExecution:true` 实测 `-32600`） |
| `turn/start` 方法与 `input`（`text`, `image`（url/fileId）, `localImage`, `audio`, `localAudio`, `skill`, `mention`） | 方法及全部 `UserInput` 变体 stable | 不需要（传图片输入无需 experimentalApi，只要模型 `inputModalities` 支持） |
| `turn/start` 的 `collaborationMode`, `permissions`, `environments`, `runtimeWorkspaceRoots` 等 | `[EXP]` 字段（完整列表见 3.7） | **需要**（如 TUI 显式指定 Plan collaborationMode） |
| `turn/steer` 方法与 `input`, `expectedTurnId`, `clientUserMessageId` | stable | 不需要 |
| `turn/interrupt` 方法与 `threadId`, `turnId` | stable | 不需要 |
| `model/list`、`account/rateLimits/read`（及 `account/rateLimits/updated` 通知） | 全部 stable（含响应/通知内字段） | 不需要 |
| `account/read` 方法与 `account`, `userId`, `requiresOpenaiAuth` | stable；`workspaceRouting` 源码标 `[EXP]` 但 stable 连接也下发 | 基础功能不需要 |
| `item/agentMessage/delta` | stable | 不需要 |
| `item/reasoning/summaryTextDelta`（`summaryIndex`）, `summaryPartAdded`（`summaryIndex`）, `textDelta`（`contentIndex`） | 全部 stable（方法名是 `textDelta`，字段是 `contentIndex`） | 不需要（但 `textDelta` 是否推流取决于模型 raw reasoning 支持） |
| `item/commandExecution/outputDelta` 与 `commandExecution` 完成态（`exitCode`, `durationMs`, `status`, `aggregatedOutput`） | 全部 stable | 不需要 |
| `item/fileChange/patchUpdated`（`changes`）与 `fileChange` item | stable；`item/fileChange/outputDelta` 类型存在但当前版本不发送 | 不需要 |
| `mcpToolCall` item（含 `result.content` 图片块）与 `item/mcpToolCall/progress` | stable | 不需要 |
| `webSearch` item（`query`, `action`, `results`） | stable | 不需要 |
| `turn/plan/updated`（`explanation`, `plan[].step`, `plan[].status`） | stable 通知；但数据源 `update_plan` 工具需配置 `tools.update_plan.enabled = true` 才注册 | 通知不需要 experimentalApi；工具注册看本地 config |
| `item/plan/delta` 与 `plan` item（`{ type: "plan", id, text }`） | stable | 不需要 |
| `turn/diff/updated`（`diff`） | stable | 不需要 |
| `thread/tokenUsage/updated`（`total`, `last`, `modelContextWindow`, `cacheWriteInputTokens` 等） | stable | 不需要 |
| `turn/completed`（`threadId`, `turn.status`, `turn.error`） | stable | 不需要 |
| `item/commandExecution/requestApproval` 方法与基础 params、回包 `decision` | 方法 stable；`availableDecisions`、`additionalPermissions` 参数为 `[EXP]` 且未开开关时服务端剥离 | **要拿 `availableDecisions` 必须开 `experimentalApi: true`**；否则自己给默认决策 |
| `item/fileChange/requestApproval` | 全部 stable（无 `availableDecisions`） | 不需要 |
| `item/permissions/requestApproval` | 协议 stable；但 `request_permissions_tool` feature 默认 false | 协议层不需要；要触发需开启本地 feature/config |
| `item/tool/requestUserInput` | 协议与 params 全部 **stable**（注释/文档写 EXPERIMENTAL 是误导） | 协议层不需要；`tools.experimental_request_user_input.enabled` 默认 true（若被用户关掉则不触发） |
| `mcpServer/elicitation/request` 的 `form` / `url` mode | stable | 不需要；`openai/form` 需要 `capabilities.mcpServerOpenaiFormElicitation: true`（不是 `experimentalApi`） |
| `mcpServer/elicitation/request` 的 `openai/userVerification` mode | `[EXP]`，且服务端仅推给特定内建客户端 | 第三方 TUI 基本收不到 |
| `execCommandApproval` / `applyPatchApproval` | 类型在 stable `ServerRequest` 中，已标 DEPRECATED，0.180.0 非测试代码不发送 | 不需要（正常也收不到） |
| `serverRequest/resolved`（`threadId`, `requestId`） | stable | 不需要 |
| `thread/images/read` 与 `deferImages` 分页图片延迟投影 | 两者均为 `[EXP]` | **需要** |
| 非票据关注但 TS 默认导出里可见的实验通知（如 `thread/queue/changed`、`thread/settings/updated`、`thread/readState/changed` 等） | 在默认 `ServerNotification.ts` 中存在（导出过滤缺口），但运行时 `transport.rs` 对未开实验连接静默丢弃 | **推送需要 `experimentalApi: true`** |

### 首版 TUI 的实践建议（供后续规格定夺参考）

- **连接策略**：本 TUI 的高信息密度交互（命令审批 `availableDecisions`、`thread/resume.initialTurnsPage` 一次往返恢复首页、可选 `deferImages` 等）都从 `capabilities.experimentalApi: true` 受益，建议 `0.180.x` 目标下**默认开启 `experimentalApi: true`**，并在 `capabilities` 中同时带上 `requestAttestation: false`（或按需）以及把不关心的噪声通知放进 `optOutNotificationMethods`。
- **类型生成策略**：构建脚本固定对本机目标 `codex` 执行 `codex app-server generate-ts --experimental --out src/generated/codex` 并做版本钉死/CI 校验（生成结果与 `schema/typescript` 不同源，默认导出会丢 experimental 参数类型）。若未来想支持不开 `experimentalApi` 的纯净模式，另保留一份默认导出用于对比请求参数子集，或在代码里自定义 StrictStableParams 类型。
- **响应解码容忍度**：即便开了 `experimentalApi: true`，对历史版本/跨机器 daemon 返回结构仍做“未知 `ThreadItem.type` 不崩溃、缺省可空字段按 null/undefined 处理”的防御式 reducer。

---

## 8. 官方在线文档与 `0.180.0` 源码/实测的差异清单（避免照搬文档踩坑）

交叉比对 `https://developers.openai.com/codex/app-server`（2026-12-30 抓取）后发现的漂移：

1. `availableDecisions`：文档示例/叙述将其与可选字段并列，未强调它需要 experimentalApi；但 `0.180.0` 源码给 `CommandExecutionRequestApprovalParams.available_decisions` 加了 `#[experimental("item/commandExecution/requestApproval.availableDecisions")]`，且 `generate-ts` 默认不导出它、运行时 stable 连接也会剥离它。
2. `item/tool/requestUserInput`：文档在功能列表写 `tool/requestUserInput`（少了 `item/` 前缀）并在能力表标为 experimental；0.180.0 真实 method 常量是 `item/tool/requestUserInput`，且无 `#[experimental]` 门控。
3. `execCommandApproval` / `applyPatchApproval`：文档新客户端流程已不再强调它们；`0.180.0` 源码确认保留类型但不再从 app-server 发送（仅 legacy 入口概念与单测保留）。
4. `item/fileChange/outputDelta`：文档明确说“deprecated，当前版本不再发送”，`0.180.0` 源码核实确实没有发送点——这是文档与源码一致、但与旧教程/旧记忆冲突的一点。
5. `turn/completed`：文档正文简写 `{ turn }` 且说 `turn.status` / `error`；0.180.0 实际 payload 同时有顶层 `threadId` 与 `turn`，错误字段在 `turn.error`（含 `message`, `codexErrorInfo`, `additionalDetails`, `misalignment`）。
6. `turn/plan/updated` 与 plan item：文档把 `turn/plan/updated` 描述为 "whenever the agent shares or changes its plan"，但源码注释明确其来自 `update_plan` checklist 工具且与 plan-mode 更新无关；plan-mode 的提案正文走 `plan` item + `item/plan/delta`。
7. 通知顶层 `emittedAtMs`：文档示例的通知 JSON 未包含 `emittedAtMs`，0.180.0 实测所有通知顶层均附带该字段（来自 `ServerNotificationEnvelope`）。
