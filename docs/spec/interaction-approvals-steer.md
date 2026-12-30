# 审批、用户提问与运行中 Steer 交互闭环规范（定稿）

来源：Wayfinder 票据「定夺：审批、用户提问与运行中 Steer 交互闭环」（GitHub issue #6，用户已确认全部推荐方案）。

适用范围：基于 stdio JSON-RPC 对接 `codex app-server`（目标 `0.180.x`）的 `TuiAltScreen` TUI。所有 wire 字段名、枚举拼写与回包结构以 `codex app-server generate-ts`（含 `--experimental`）产物及本规范示例为准。

## 0. 全局原则与前提

- **Esc 最小否定原则**：所有模态请求弹窗内按 `Esc` 一律执行「最小副作用的否定回答」——审批回 `decline`、提问回空 `answers`、elicitation 回 `decline`、阅读器关闭。`cancel`（中止当前任务/Turn）永不绑定到 `Esc`，只能在列表中显式选中后回车确认。
- **请求 ID 隔离**：JSON-RPC 请求 `id`（`RequestId`）与通知 `itemId` 属于不同空间，绝不混用。客户端维护 `pendingServerRequests: Map<RequestId, PendingEntry>`（entry 同时记录 `threadId`）作为所有挂起请求的单一事实源。
- **回包走 `result` 不用 `error`**：审批拒绝使用协议定义的拒绝结果（如 `{ decision: "decline" }` 或 `{ permissions: {}, scope: "turn" }`），不要回 JSON-RPC `error`（否则服务端按“审批请求失败”处理，可能导致任务直接失败中断）。
- **experimentalApi 前提**：连接默认开启 `capabilities.experimentalApi: true`（具体版本兼容细节归生命周期票据），以获得 `item/commandExecution/requestApproval` 的 `availableDecisions`。
- **键位聚焦隔离**：模态弹窗打开时焦点归弹窗组件，单字母快捷键由弹窗消费，绝不进入 `Editor`。文本输入框（如自由回答、elicit string/number 字段）聚焦时，所有字母键一律作为字符输入，不触发选项快捷键。

## 1. 审批类 Server Request

### 1.1 命令审批（`item/commandExecution/requestApproval`）

- **容器与布局**：居中模态卡，圆角边框用琥珀 `amber`（或主题 accent），宽度 `min(84 列, 可用宽 × 92%)`，弹窗总高不超过终端高度的 **75%**（超高内容在弹窗内部自切片滚动，不叠第二层全文 Overlay）。
- **决策项渲染：纵向选项列表**（不横向挤一排按钮）。每项一行：`快捷键徽标` + `名称` + dim `一句后果说明`。用 `↑↓` 移动、`Enter` 确认；也支持直接按快捷键字母或鼠标单击。默认高亮 `"accept"` 所在项（若不存在则第 1 项）。
- **`availableDecisions` 驱动**：非空时**只渲染数组中给出的决策项**（保持服务端给的有序性）；为 `undefined`/`null` 时回退 `["accept", "acceptForSession", "decline", "cancel"]`。
- **决策枚举映射表**：

  | `CommandExecutionApprovalDecision` | 显示名称与说明 | 快捷键 |
  |---|---|---|
  | `"accept"` | `批准一次`（仅本次执行允许） | `y` |
  | `"acceptForSession"` | `本会话内允许同类命令`（当前会话后续同类不再询问） | `s` |
  | `{ acceptWithExecpolicyAmendment: { execpolicy_amendment: string[] } }` | `保存执行规则并允许`（持久写入 execpolicy；下方/说明行展示具体数组如 `["git","status"]`） | `p` |
  | `{ applyNetworkPolicyAmendment: { network_policy_amendment: { host, action } } }` | `保存网络规则并允许/拒绝`（展示 `host` 与 `action`） | 方向键选择（不抢字母） |
  | `"decline"` | `拒绝本次（Agent 会换做法继续）` | `n`（**`Esc` 同效**） |
  | `"cancel"` | `中止当前 Turn（取消整轮任务）` | **无单字母键**，仅 `↑↓` 选中回车或鼠标点击 |

  - 回包精确结构：`{ id: reqId, result: { decision: <原样枚举值> } }`（注意对象变体内键名精确为下划线 `execpolicy_amendment`、`network_policy_amendment`，外层 key 为 camelCase）。
- **拒绝与补充指示**：v2 `decline` 无文本载荷，弹窗**不提供“拒绝并填写理由”输入框**；拒绝后用户想补充说明直接在输入框发 Steer。
- **特殊参数形态**：
  - 网络审批（`networkApprovalContext` 非空，`command`/`cwd`/`commandActions` 为 null）：眉栏改为 `网络访问审批`，正文展示目标网络上下文（host/port 等字段）与 `reason`，**不渲染 `$` 空命令块**；配合 `applyNetworkPolicyAmendment` 选项给出规则预览。
  - `kind: "humanCommand"`：本客户端默认不在 `initialize` 声明 `requiredHumanApproval`（最终确认归生命周期票据）；若意外收到，强制过滤掉 `acceptForSession` 与 execpolicy 持久化项，只保留一次性批准与拒绝，眉栏标「需本人一次性确认」，绝不自动应答。

- **长命令预览**：默认预览前 **12 行**（多行标注 `多行脚本（共 N 行）`，超出提示 `… 按 v 展开/滚动查看完整命令`）。按 `v` 或点「展开全文」在弹窗内就地切换为全文自切片滚动视图（`↑↓` 滚动，`Esc` 在全文展开态先退回预览态而非直接拒绝！），再按一次 `Esc` 在预览态才执行 `decline`。

### 1.2 文件修改审批（`item/fileChange/requestApproval`）

- 协议无 `availableDecisions`，固定 4 项：`accept`（`y`）、`acceptForSession`（`s`）、`decline`（`n` / `Esc`）、`cancel`（仅方向键+回车或鼠标）。回包 `{ result: { decision } }`。
- 正文预览：复用主时间线 diff 渲染（高亮 + 文件分节统计），数据源取该 `itemId` 的 `changes` 或 `patchUpdated` 缓存；默认显示文件清单、`+A −D` 总统计与各文件**前 8 行 diff 预览**，按 `v` 切换为弹窗内全量 diff 自切片滚动（弹窗内同样遵循全态 `Esc` 先退回预览）。
- `grantRoot` 非空时显示 `授权根目录：<grantRoot>`。
- 弹窗内 diff 保持打开时的引用快照，不随后台 patch 追加实时跳动（后台时间线卡片照常更新）。

### 1.3 权限审批（`item/permissions/requestApproval`）

- 展示 `reason`、`cwd`、申请的权限摘要清单：网络 `network.enabled`、文件系统 `read`/`write` 路径列表（每列最多预览 6 条，超出显示 `… 共 N 条` 可展开）。
- 首版**只提供整组授予**（不做逐项 checkbox 勾选）。3 个选项：
  1. `仅本轮 Turn 授予`（键 `y`）→ 回 `{ permissions: <请求的完整 permissions>, scope: "turn" }`（不传或 false `strictAutoReview`）。
  2. `本会话内授予`（键 `s`）→ 回 `{ permissions: <请求的完整 permissions>, scope: "session" }`。
  3. `拒绝授予`（键 `n` / `Esc`）→ 回 `{ permissions: {}, scope: "turn" }`（此接口回包无 `decision` 字段；空 `permissions` 即未授予新权限）。
- 生命周期提示：模型侧 `request_permissions_tool` feature 默认关闭，使用文档说明开启方法，TUI 不擅自修改用户 Codex `config.toml`。

### 1.4 旧版 v1 兼容兜底

`execCommandApproval` / `applyPatchApproval` 在 `turn/start` 下不会发送，不做专门 UI。若跨版本收到，按参数对应类型回安全拒绝结果并记录日志，不弹窗也不悬挂。

## 2. 非审批类 Server Request

### 2.1 `item/tool/requestUserInput`（Agent 结构化提问）

- **向导式 Overlay**：一次只显示当前 1 题，眉栏 `提问 <header> · 第 i/N 题` + 右侧倒计时（若有 `autoResolutionMs` 则显示 `⏱ Ns`）。已核实 0.180.0 服务端只透传 `autoResolutionMs` 不跑计时器，**必须由客户端启动本地计时器**。
- **选项题（`options` 非空）**：纵向列出选项（`label` 加粗 + 下方 dim `description`），`↑↓` 移动，`Enter` 选定并自动进入下一题；**最后一题选定后立即提交全部答案**。`isOther === true` 时列表末尾追加 `其他（自定义输入）` 项。
- **自由文本（`options === null` 或选中 Other 项）**：内嵌单行/多行输入框；聚焦时字母全部输入文本，`Tab` 在选项列表与输入框间切换，`Enter` 提交当前题。按 `←`（文本输入框非光标编辑冲突时）或点「上一题」返回前题修改草稿。
- **密钥题（`isSecret === true`）**：输入框必须掩码显示 `••••`，不在屏幕渲染明文、不写任何日志或调试输出；仅在组装回包时读取真实字符串。
- **精确回包格式**：`{ id: reqId, result: { answers: { [question.id]: { answers: [选中 label 或输入文本] } } } }`（注意内层是 `{ answers: string[] }` 对象包数组，不是裸数组）。
- **跳过与超时**：`Esc` 或点「跳过」回 `{ answers: {} }`（空 map，服务端确认反序列化合法，表示跳过，不替用户默认选第一项）；`autoResolutionMs` 本地计时到期同样回 `{ answers: {} }` 并关闭。收到 `serverRequest/resolved` 时取消本地计时器并幂等关闭。`isBlocking` 不区分弹窗模式，首版统一模态处理。

### 2.2 `mcpServer/elicitation/request`

- **`mode: "form"`**：按 `requestedSchema.properties` 顺序竖排字段：
  - string 带 `enum` → 选项列表；普通 string → 单行 `Input`；number → 数字输入（非法数字红字提示并禁止提交）；boolean → `true/false` 二值选项；`required` 字段标题标 `*`。
  - 字段间用 `Tab`/`↑↓` 导航（文本框聚焦时字母正常输入），底部 `[提交]` 与 `[拒绝]` 按钮。
  - 本地 schema 校验（必填非空、类型匹配、enum 命中），通过后才发送 `{ action: "accept", content: <对象>, _meta: null }`。
  - 拒绝：`{ action: "decline", content: null, _meta: null }`（键 `n` 或 `Esc`）。显式 `中止当前操作 (cancel)` 选项回 `{ action: "cancel", content: null, _meta: null }`（无单字母直发，仅选中回车/点击）。
- **`mode: "url"`**：显示 `serverName`、`message` 与可点击 OSC 8 URL，三个操作：
  - `[打开链接]`（键 `o`）：调用 `openUrl` 打开浏览器，**不关闭弹窗**。
  - `[我已完成]`（键 `y`/`Enter`）：回 `{ action: "accept", content: null, _meta: null }` 并关闭。
  - `[拒绝]`（键 `n`/`Esc`）：回 `{ action: "decline", content: null, _meta: null }`。
- **不支持的 mode / 扩展**：
  - `initialize` **不声明** `mcpServerOpenaiFormElicitation` capability（因此服务端不下发 `openai/form` / `openaiForm`）。`openai/userVerification` 受客户端来源限制第三方 stdio 收不到，首版不实现。
  - 万一收到任何未知/未支持 mode，回 `{ action: "decline", content: null, _meta: null }` 并记日志。

## 3. 并发队列、暂挂查看与幂等清理

- **严格 FIFO 串行模态队列**：一次最多展示 1 个模态请求弹窗，其余请求进入 FIFO 队尾，弹窗眉栏右侧显示 `待处理 N`（N>1 时）。当前请求结束后自动弹下一个并转移焦点。
- **新请求不抢焦点、后台流式不断流**：新请求到达只入队，不替换当前正在看的弹窗、不抢输入焦点。弹窗打开期间后台时间线的命令输出、Markdown delta、diff 照常流式渲染。
- **非当前 thread 请求兜底**：首版聚焦单会话；若收到 `threadId` 非当前活跃会话的请求，不弹模态窗，记日志并回安全拒绝，防止其它连接卡死。
- **暂挂查看上下文（动作 `defer-request`）**：用户可把当前弹窗挂起而不回答（如 `Ctrl+T` 候选，具体默认键位由全局快捷键总表分配），焦点切回时间线/Editor 以自由滚动查看上下文；底部固定 1 行琥珀提示横幅 `⏸ N 个请求等待响应 · 按 <键> 或点击返回处理`，点击或快捷键恢复弹窗继续作答。挂起请求保留在 `pendingServerRequests` 中不删除。
- **统一幂等删除函数 `settleServerRequest(requestId)`**：在本地回包成功、收到 `serverRequest/resolved`、收到 `turn/completed`（兜底清理属于该 turn 的残留挂起项）时统一调用。重复调用无副作用，职责包括：从 Map 移除、清除本地计时器、若在屏则 `overlayHandle.hide()`、若它是 `focusedComponent` 则聚焦下一个队列项或归还 `Editor`。
- **中断收尾时序**：客户端发出 `turn/interrupt` 后**不立即本地删除 pending 项**，而是立即给弹窗加「正在中断…」遮罩并禁用按钮防重按，等待服务端 `serverRequest/resolved` 调用 `settleServerRequest` 关闭（若 `turn/completed` 先到则由其兜底清理）。

## 4. 运行中输入：Steer 插话与排队输入

- **默认运行中按 `Enter` = 直接 `turn/steer` 插话**（前提：跟踪到有效 `activeTurnId`）。调用参数：

  ```json
  {
    "threadId": "<threadId>",
    "expectedTurnId": "<当前 activeTurnId>",
    "clientUserMessageId": "<新 UUID v4>",
    "input": [ { "type": "text", "text": "...", "text_elements": [] }, { "type": "localImage", "path": "..." } ]
  }
  ```

  - `input` 包含非空文本及当前 Chip 附件栏全部图片。发送成功确认后清空 Editor 文本与 Chip 附件栏。
- **排队动作（动作名 `queue-input`）**：默认候选键 `Alt+Enter`（最终键位在快捷键总表统一分配）。把文本与附件封装成队列项存入客户端本地待发队列；收到 `turn/completed` 且 `turn.status === "completed"` 时自动将队首 1 条作为普通新 `turn/start` 发送（一次发一条，让用户看到每条执行结果）；若 Turn 以 `interrupted` 或 `failed` 结束，队列自动转**暂停态**不自动续发（详见 [`lifecycle-and-resume.md`](./lifecycle-and-resume.md) 第 5 节）。
  - 队列非空时在 Editor 上方（附件 Chip 栏附近）显示 1 行精简待发条：`⏳ N 条待发：<首条前 30 字>… [取消首条] [清空]`，支持点击或命令取消；不占用多行高度。
- **Steer 错误兜底（零丢字原则）**：`turn/steer` 返回 `-32600` 时：
  - `no active turn to steer`（刚好无活跃 Turn）：若确认当前无活跃 Turn 则自动将该草稿转为普通 `turn/start` 发出（若 Turn 正处于切换尾期则先入本地待发队列自动续发）。
  - `expectedTurnId` 不匹配：用最新跟踪到的 `activeTurnId` 自动重试一次；若已无活跃 Turn 按上一条处理。
  - `activeTurnNotSteerable`（本轮类型不可插话）：自动转入本地待发队列，toast 提示「本轮不可插话，已转为本轮结束后发送」。
  - 任何未确认成功的失败：草稿引用保留在内存中，不清除用户输入；最终若无法自动发出则回填 Editor 并 toast 说明。
- **时间线标识与去重**：
  - 与 `UserMessageView` 共用裸排 `▎` 竖条结构，眉行改为 `你` + accent 小标签 `插话`（普通消息不加）。
  - 本地以 `clientUserMessageId` 乐观插入卡片（眉标暂带 `发送中`），收到 `turn/steer` 成功回执与服务端对应 `userMessage` item 后按 `clientUserMessageId` 对账替换/合并，移除 `发送中` 标记并绑定正式 `itemId`，绝不重复显示。

## 5. 按键优先级层级（无弹窗与弹窗、中断与退出）

> **全局权威索引**：完整的 `Esc` / `Ctrl+C` 优先级树（包含鼠标选区文本复制优先、卡片选择态 Esc/Ctrl+C、内建搜索浮层 Esc/Ctrl+C 与 Editor 各分支）统一以 [`keybindings-and-commands.md`](./keybindings-and-commands.md) 第 3 节为唯一权威实现顺序。本节仅补充本票负责的弹窗内部细节与不变原则：

- **不变原则 1（弹窗内 `Esc` 与 `Ctrl+C`）**：任何模态弹窗内按 `Esc` 或 `Ctrl+C` 只做最小否定（审批预览态 `decline`、审批 `v` 全态先退回预览、提问回 `{ answers: {} }`、elicit 回 `decline`、选择器取消、阅读器关闭），**绝不直接退出 TUI**（全局第 1 层：若存在鼠标活动选区文字，则 Ctrl+C 优先复制选区）。`cancel` 永不绑定到 `Esc` 或单字母直发键。
- **不变原则 2（无弹窗中断与退出）**：无弹窗时运行中按 `Ctrl+C` 中断当前 `activeTurnId`（`Esc` 在「非选卡态、无补全菜单、输入框文字已为空」时中断当前 Turn）；空闲时 `Ctrl+C` 2 秒内双击才退出。中断触发后按第 3 节给挂起弹窗加「正在中断…」遮罩等待 `serverRequest/resolved`。
- **不变原则 3（卡片选择态）**：`cardMode` 下 `Esc`/`Ctrl+C` 只退出选卡态回 `Editor`，不清输入草稿也不中断 Turn（除非已经退回 Editor 态后再按 Esc/Ctrl+C 才走后续层级）。
