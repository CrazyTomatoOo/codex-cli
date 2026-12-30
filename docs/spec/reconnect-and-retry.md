# 子进程断连重连、崩溃恢复与失败重试状态机（定稿）

来源：Wayfinder 票据「定夺：子进程断连重连、崩溃恢复与失败重试状态机」（GitHub issue #11，用户已确认全部推荐方案）。

边界继承：正常退出 TUI 的子进程回收（先 `tui.stop()` 再 EOF→TERM→KILL）与 SIGTSTP 禁用、`turn/completed` 各终态 UI 与「中断/失败自动暂停待发队列」、`willRetry: true` 临时琥珀状态行均已由 `lifecycle-and-resume.md` 冻结；本规范只覆盖**非预期**崩溃、断管与僵死恢复及失败重试。

## 1. 连接状态机与断连检测

### 1.1 连接四态（独立于 Turn 状态）

`connectionState` 取以下四态之一：

- `connecting`：首次启动子进程、进行 `initialize` 握手中。
- `connected`：连接正常。**单次 Turn 失败（`turn/completed` `failed`）、`willRetry:false` 错误、限流或单次业务请求 `-32600`/`-32602` 错误一律保持 `connected`**，绝不重启子进程；`willRetry:true` 继续按生命周期规格显示临时琥珀状态行。
- `reconnecting`：已确认连接断开或进程僵死，正在自动或手动重连中。
- `offline-error`：5 次自动重连全部耗尽（熔断）后的稳定停等态，不再后台无限重试，等待用户手动干预。

### 1.2 立即断连触发（非 `shuttingDown` 时）

以下任一事件触发即**立即**从 `connected`（或 `connecting`）切入 `reconnecting` 并启动清理与重启流程，不等心跳超时：

- 子进程 `child` 触发 `exit` 或 `close`（被杀死/崩溃）。
- 子进程 `stdout` 触发 `end`（EOF）或 `error`。
- 向子进程 `stdin` 写入失败（回调 error 或 `'error'` 事件）出现 `EPIPE`、`ERR_STREAM_DESTROYED` 等不可写错误。

### 1.3 心跳探活（检测进程活着但事件循环僵死）

- 周期：每 **15 秒**发送一次轻量只读 ping——有当前 `threadId` 时发 `thread/read { threadId, includeTurns: false }`，未建会话时发 `model/list { limit: 1 }`。
- 单次超时 **8 秒**；**连续 2 次 ping 超时**判连接僵死，进入 `reconnecting` 并先杀旧进程组再重启。
- 判活严格以 **ping 请求本身的响应到达**为准：仅收到其他业务响应/通知流但 ping 不回，不清零连续超时计数（防止事件循环半卡死误判健康）。
- ping 使用独立的内部请求 ID（走同一 pending 表），超时/失败时从 pending 表移除，不向用户弹单条 ping 错误 toast（状态由连接横幅统一表达）。

### 1.4 连接代数隔离（`connectionEpoch`）

- 客户端维护单调递增整数 `connectionEpoch`：初始连接为 1，每次新建/重启连接时 +1。
- 所有客户端请求的 pending 回调与入站 stdout 数据解析分发均绑定其所属连接的 `epoch`。一旦重连推进到新 `epoch`：
  - 属于旧 `epoch` 的迟到响应/通知/stdout 残余字节一律**忽略**。
  - 旧子进程的迟到 `exit` 回调不再重复触发新一轮重连（通过捕获创建时的进程实例/`epoch` 比对）。

## 2. 自动重启退避、熔断与手动恢复

- **先清理旧进程组**：非预期断连进入 `reconnecting` 时，若旧子进程仍存活，立即向旧进程组发 `SIGKILL`（`process.kill(-oldPid, "SIGKILL")`）确保无残留进程，同时**立即用断连错误 reject 所有客户端 pending 请求**（不遗留悬挂 Promise）。
- **自动退避序列**：`1s → 2s → 4s → 8s → 16s`（最多 **5 次自动尝试**，累计退避等待约 31 秒；每次握手超时上限 10s，整轮自动恢复窗口控制在约 80 秒内）。
- **单次尝试流程**：spawn 新子进程（沿用 `detached: true`、stderr 落盘新日志等规格）→ `initialize`（参数同 `lifecycle-and-resume.md`，超时 10s）→ `initialized` 通知 → 执行会话恢复与对账（第 3 节）。任一步失败立即清理本次子进程并进入下一次退避计数；最后一次失败则进入 `offline-error`。
- **重连状态横幅（底部固定 1 行，不弹模态框遮挡阅读）**：
  - `reconnecting` 中：琥珀横幅 `连接已断开，正在重连… 第 k/5 次（Ns 后重试） · [立即重试] · [停止重连]`。
  - `[立即重试]`：若当前正处于退避 sleep，立即取消 sleep 马上执行下一次尝试（**不递增额外尝试之外的并发**——若当前正在握手中/正在 spawn 中，点击忽略防抖，保证任何时刻最多只有一个在启动的子进程）。
  - `[停止重连]`：取消剩余自动重试与 sleep，立即进入 `offline-error`。
  - `offline-error` 中：稳定的红/琥珀横幅 `连接已断开（自动重连未成功） · 日志 <日志目录> · [立即重连]`。手动入口包括点击按钮、`/reconnect` 斜杠命令与动作名 `reconnect` 绑定的快捷键（最终键位归全局快捷键总表票据定）。
  - 手动触发重连时**重置尝试计数为第 1 次**，并**立即开始第 1 次尝试**（不先等 1s），失败后按剩余退避序列继续自动尝试直到再次熔断。重连成功进入 `connected` 后横幅自动消失。
- **只读会话视图断连**：同样允许自动重连，但重连恢复后仍保持**只读会话视图**（不调用 `thread/resume` 抢写锁，只用 `thread/turns/list` 分页刷新历史）。

## 3. 重连后的会话恢复与权威状态对账

### 3.1 恢复原会话

- 若非只读会话且存在当前 `threadId`，新连接握手完成后调用 `thread/resume({ threadId, excludeTurns: true })`，并在调用前清空本地旧 `activeTurnId`（不预设旧 Turn 仍在运行）。
- 若 `thread/resume` 失败：
  - 会话不存在/不可恢复类错误：**保留本地时间线现有内容作为只读快照**（可滚动浏览与复制，不清空屏幕），弹轻量提示提供 `[开启新会话]` 按钮；用户确认后调 `thread/start` 建立干净新会话。
  - `already has an active writer`：沿用 `lifecycle-and-resume.md` 第 4.4 节的冲突三选（`thread/fork` 分叉 / 只读查看 / 取消），不覆盖外部活跃 writer。

### 3.2 权威对账算法（resume 成功后立即执行）

1. 读取 `response.thread.status`（`active` / `idle` / `systemError` / `notLoaded`）并调 `thread/turns/list { threadId, limit: 2, sortDirection: "desc", itemsView: "full" }` 取服务端最新 2 轮的 `turn.status` 与 `items`。
2. **收敛僵尸运行态**：遍历本地所有仍显示 spinner 的 `inProgress` 工具卡、流式中 Reasoning/Markdown 等——若对应 `item.id` 未在服务端最新 2 轮里被确认为 `inProgress`，一律就地收尾为 **`已中断（连接断开）`** 终态（沿用灰/琥珀中断样式，不画成红色 exit 1 失败卡）。
3. **服务端仍有活跃 Turn 的分支**：若 `response.thread.status.type === "active"` 且最新 Turn 为 `inProgress`，将本地 `activeTurnId` 设为该 `turn.id`；把返回 items 按 `item.id` 与本地卡片合并（保留本地已有卡片的位置、手动固定态 Pin Override 与滚动锚点，插入缺失 items），后续继续正常接收该 Turn 的流式通知。
4. **常规分支（旧 Turn 已终止）**：保持 `activeTurnId = null`（Turn 状态转空闲），在时间线末尾插入 dim 分隔标记 `── 连接曾中断，已自动重连并恢复会话 ──`。
5. **断连窗口漏项补齐**：将最新 2 轮的 `items` 与本地已加载的 `itemId` 集合比对，把本地缺失的 items 按原时间顺序补插到对应 Turn 内正确位置；已存在 items 不重复插入、不重排用户已加载的更早历史，也不改变卡片手动固定状态。

### 3.3 未确认 Steer 乐观卡对账

按 `clientUserMessageId` 对照服务端最近 items 中 `userMessage` 的 `clientId` 字段：

- 找到对应服务端消息：移除本地卡片的「发送中」状态并绑定正式 `itemId`。
- 未找到（断连前未落盘送达）：眉标改为 `发送失败（断连未送达）`（琥珀/红小标记），消息文本与附件标记保留可见，卡片提供 `[重新发送]` 点击入口（点击后按当前是否可 steer/空闲规则作为正常输入重新发送，并复用防连点锁定）。

## 4. 断连期间的输入、挂起请求清理与桌面通知

### 4.1 输入与待发队列

- 在 `reconnecting` 与 `offline-error` 状态下，**Editor 保持可输入**，Chip 附件粘贴/添加也正常可用；横幅或状态行提示 `连接已断开…（可正常输入草稿）`。
- 断连期间用户按 `Enter`：将文本与图片附件封装为待发项放入本地待发队列，但**不在断连态尝试发送**；横幅提示「已加入待发队列，连接恢复后需确认发送」。
- **重连成功进入 `connected` 后，断连期间积累的待发队列一律保持「暂停」状态**（不自动发出），待发条显示 `连接已恢复 · N 条消息待发送 · [发送] [清空]`，只有用户显式点击发送（或快捷键/命令确认发送）才逐条启动 `turn/start`。只读视图下依旧禁止发送（仅 toast 提示只读）。

### 4.2 挂起审批/提问弹窗清理

- 进入 `reconnecting` 的第一时间：遍历 `pendingServerRequests` 全部条目，逐个调用 `interaction-approvals-steer.md` 中的统一清理函数 `settleServerRequest(requestId, { localOnly: true })`（`localOnly` 模式**不向已死旧连接发回包**，只执行本地 Map 移除、清 `autoResolutionMs` 计时器、`handle.hide()` 关弹窗、若被关弹窗为当前焦点则归还 `Editor`）。pi-tui `OverlayHandle.hide()` 幂等。
- 清理完成后给一次短暂 toast（如有弹窗被关，如 `已关闭 1 个未完成的审批请求`），并在时间线插入 1 行 dim 记录：`⚠ 连接断开：N 个未完成的审批/提问已关闭，重连后由 Agent 按需重新发起`（N>0 时）。
- 重连成功后若服务端在新会话上重新发起审批/提问，作为全新请求正常进入 FIFO 队列；客户端**绝不使用旧 `requestId` 往新连接补发回答**。

### 4.3 桌面通知（best-effort，静默不蜂鸣）

- 首版仅以下两类触发：
  1. 自动重连 5 次全部失败进入 `offline-error`（需要人介入）。
  2. 模态审批/提问弹窗到达且**终端明确报告窗口未聚焦**（基于 pi-tui 终端焦点上报事件；终端不支持焦点事件时不触发该类通知，避免前台弹窗也乱弹通知）。普通 Turn 完成与单次重试成功默认不发。
- 发送方式按 `TERM_PROGRAM` 适配：
  - `kitty`：使用 Kitty 桌面通知协议 **OSC 99** 标准编码发送标题与正文。
  - `iTerm.app`、`ghostty`、`WezTerm`：发送 **OSC 9**（`\x1b]9;<text>\x07`，正文转义控制字符）。
  - 其他终端：不发送 OSC 也不发响铃 BEL。
- 配置开关：`$CODEX_HOME/tui.toml` 新增 `[notifications]` 表 `desktop = true`（默认 `true`，设 `false` 完全关闭桌面通知）。

## 5. 失败卡 `[重试]` 与 `/retry` 语义

- **协议事实**：0.180.0 `ClientRequest` 中无 `turn/retry` 专用接口，因此重试采用客户端重发原输入方式。
- **重试来源与形态**：从目标失败 Turn 的 `userMessage` item `content` 数组提取原始 `type: "text"` 文本与 `type: "localImage"` 图片路径，组装为新的 `input`（文本项带 `text_elements: []`），作为一次**新的 `turn/start`** 发送（生成新的 Turn 与 `clientUserMessageId`），新 Turn 正常追加到时间线末尾；原失败卡保留不改写。若目标 Turn 内找不到用户输入，则 fallback 取该 Turn 之前最近一条 `userMessage`；仍找不到则禁用按钮/提示无输入可重试。
- **按钮防连点与状态**：`failed` 错误卡右上 `[重试]` 点击成功后立即在该卡记录 `retriedTurnId`，按钮文案变为 `已重试 →`；再次点击该按钮改为**滚动定位并高亮重试产生的新 Turn**，绝不重复发送 RPC。
- **`/retry` 命令**：只重试**最近一次 `status === "failed"` 的 Turn**（没有则 toast `没有可重试的失败 Turn`）。`interrupted` 中断标记不显示 `[重试]` 按钮，`/retry` 也不以 `interrupted` 为目标（防止一键误重跑用户主动停下的操作）。
- **前置状态拒绝**：
  - 当前有运行中的 `activeTurnId`：拒绝执行 `[重试]` 或 `/retry`，toast「当前有 Turn 正在运行，请先中断或等待完成」（不自动排队重试）。
  - 当前连接处于 `reconnecting` / `offline-error`：不发 RPC，toast「连接断开中，请等待重连成功后再重试」（不静默缓存重连后偷跑）。
