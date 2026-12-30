# 协议版本兼容、进程生命周期与会话恢复规格（定稿）

来源：Wayfinder 票据「定夺：协议版本兼容、进程生命周期与会话恢复策略」（GitHub issue #7，用户已确认全部推荐方案）。

实测基线：本机 `codex-cli 0.180.0`；协议事实结合 `codex app-server generate-ts --experimental` 生成注释、协议研究报告与对本机真实持久化线程的只读分页实测（`thread/turns/list` 读数据不获取 writer 锁）。

## 1. 协议类型、握手与版本准入

### 1.1 类型 Vendor 策略

- 开发期一次性执行 `codex app-server generate-ts --out <dir> --experimental`，将产物 **vendor 提交进仓库**（如 `src/protocol/generated/`），并记录来源版本文件（`protocol-version.txt` 写明 `0.180.0`）。提供脚本 `npm run protocol:generate` 供手动升级类型。
- 日常开发、CI、npm 包构建与运行时均不现场调用 `generate-ts`。类型版本升级通过显式运行脚本 + diff 审查完成。

### 1.2 `initialize` 参数与握手顺序

- 启动子进程后首先且唯一发送 `initialize` 请求：

  ```json
  {
    "method": "initialize",
    "id": 0,
    "params": {
      "clientInfo": { "name": "codex_pitui", "title": null, "version": "<package version>" },
      "capabilities": {
        "experimentalApi": true,
        "requestAttestation": false,
        "mcpServerOpenaiFormElicitation": false,
        "optOutNotificationMethods": []
      }
    }
  }
  ```

  - 显式不设 `requiredHumanApproval`（不开 `humanCommand` 特殊路由）、不声明 `mcpServerOpenaiFormElicitation`。`clientInfo.name` 用 ASCII 作为合法 HTTP originator。
- 收到 `id` 匹配的 `initialize` 响应后发送 `{ "method": "initialized" }`（无 `id`、无 `params`），此后才发送其他 `ClientRequest`。握手超时 **10 秒**未完成判启动失败；绝不重复发送 `initialize`（换 `experimentalApi` 必须新起连接）。

### 1.3 Wire framing 与消息路由纪律

- 换行分隔 JSON（JSON Lines，UTF-8），按 `\n` 切行（剥离末尾 `\r`），保留未完整行缓冲，跳过空行。客户端发出的请求**省略 `"jsonrpc": "2.0"` 字段**。
- 双向 `id` 空间独立，严格按消息形状路由：
  - 有 `method` + 有 `id` → 服务端请求（按 `method` 分发，响应原样带回同一个 `id`）。
  - 有 `method` + 无 `id` → 通知（直接分发，忽略 `id` 匹配表；顶层额外 `emittedAtMs` 字段忽略或单独读取，不作崩溃假设）。
  - 无 `method` + 有 `id`（含 `result` 或 `error`）→ 客户端请求的响应（按 `id` 查 `pending` Map）。
- 错误码处理约定：`-32600`（invalid request：含未初始化、experimental 门控、active writer 冲突、`no active turn to steer`/`interrupt`、优雅停机 `data.reason === "serverShuttingDown"`）、`-32601`（method not found，**也可能**是 store 不支持操作而非版本老，如 `thread/items/list` 的 `Unsupported` 映射）、`-32602`（参数错误）、`-32603`（内部错误）、`-32001`（server overloaded，可退避重试）。
- **请求侧保守、响应侧宽松**：请求默认不传 `deferImages`、`deferOutput`、`useSearchMcp`、`allowProviderModelFallback`、`experimentalRawEvents` 等无关实验字段；响应一律超集解析（容忍 `Thread` 上的实验字段、turn 上的 `metadata: null`、`TurnsPage` 响应的额外字段等），禁止对响应额外字段做非空断言或 exhaustive 崩溃分支。
- 分页游标一律当作不透明字符串原样回传（绝不 `JSON.parse` 或改造格式；游标为 `null` 即无下一页）。

### 1.4 本机版本准入与 `--codex-bin`

- 默认从 `PATH` 找 `codex`，支持 CLI 参数 `--codex-bin <path>` 指定可执行文件路径（覆盖默认）。
- 进 TUI 前先执行 `<codexBin> --version` 并正则提取 `(\d+)\.(\d+)\.(\d+)`：
  - 找不到二进制、命令失败/超时（5 秒）或版本 **< 0.180.0**：在纯终端 stderr 输出清晰提示（当前检测结果、最低要求 `0.180.0`、升级指引），以非 0 退出码退出，**不进入 `TuiAltScreen`**。
  - 版本 **>= 0.180.0** 允许继续；高于目标 `0.180.x`（如未来 0.181+）启动时给一次非致命 toast 警告（`当前 codex 为 X，适配目标为 0.180.x`），依靠宽松响应解析与未知通知忽略运行。若核心方法返回 `-32601` 导致基础功能不可用，展示明确的不兼容提示（纯终端或 TUI 错误页）。

## 2. 专属子进程模型、stdio 健壮性与退出回收

### 2.1 Spawn 与 stdio 通道

- 每个 TUI 实例 **spawn 一个专属子进程**：`spawn(codexBin, ["app-server"], { stdio: ["pipe", "pipe", "pipe"], detached: true })`。不传 `--listen`（默认即 `stdio://`），不使用 `-c` CLI 覆盖（0.180.0 帮助已标 Deprecated），首版不支持连接共享 daemon。
- **stdout 非 JSON 行容忍**：非 JSON 行跳过并写入调试日志（计数），绝不抛异常中断事件循环；握手完成前非 JSON 行累计 **>20 行**或握手超时则杀掉子进程并按启动失败退出。
- **stderr 持续 drain + 落盘日志**：必须持续读取 stderr 防止管道缓冲区写满导致子进程假死。stderr 内容不进入 TUI 主界面，追加写入 `$CODEX_HOME/tui-logs/app-server-<启动时间戳>.log`（目录自动创建）。
  - 非 JSON 异常行同样记入该日志。
  - 每次启动时清理目录下旧日志，仅保留**最新 20 个**文件。
  - 提供 `/logs` 斜杠命令（最终名称并入快捷键/命令总表核对）显示日志文件完整路径与末尾 20 行内容。

### 2.2 退出时序与进程组回收（防残留）

按严格顺序执行，保证终端先恢复且幂等：

1. 原子置位 `shuttingDown = true`：拒绝新的 `turn/start`/`turn/steer` 请求与新的请求弹窗弹出。
2. **先调用 `tui.stop()` 恢复终端**（AltScreen、光标、鼠标模式全部还原），清理所有 UI 定时器（spinner、流式模拟等定时器 `clearInterval`/`clearTimeout` 或 `.unref()`）。
3. 关闭子进程 stdin（`child.stdin.end()`）并等待 `'exit'` 事件最多 **2 秒**。
4. 未退出：向进程组发 `SIGTERM`（`process.kill(-child.pid, "SIGTERM")`）并再等最多 **1 秒**。
5. 仍未退出：向进程组发 `SIGKILL`（`process.kill(-child.pid, "SIGKILL")`）并最多等待 **1 秒**后不再阻塞进程退出。
- 注册 `process.on("exit")` 兜底：若子进程句柄仍在且未退出，做最后一次同步 `child.kill("SIGKILL")`。
- 首版**禁用 `Ctrl+Z`（SIGTSTP）挂起**：拦截挂起信号并 toast 提示「不支持挂起运行，请使用 `/quit` 或空闲时双击 Ctrl+C 退出」，避免 TUI 暂停期间 app-server 后台输出写满 stdout 管道造成死锁。

## 3. 新会话默认参数与历史选择器

### 3.1 `thread/start` 默认参数

- 显式传：

  ```json
  {
    "cwd": "<process.cwd() 绝对路径>",
    "config": { "tools.update_plan.enabled": true },
    "historyMode": "paginated",
    "ephemeral": false
  }
  ```

  - `config` map 用点分键开启 `update_plan` 工具以收到 `turn/plan/updated` 步骤数组；`historyMode: "paginated"` 显式走分页存储（避开 legacy 每次分页全量重放 rollout 的路径）。
- **`model`、`modelProvider`、`approvalPolicy`、`sandbox` 默认省略不传**：由 app-server 从用户本机 `~/.codex/config.toml` 读取默认值与登录态。从 `ThreadStartResponse` 读取实际生效的 `model`、`reasoningEffort`、`approvalPolicy`、`sandbox`（注意返回的 `sandbox` 是对象而非字符串短横线枚举）回填 Footer 与状态显示。

### 3.2 启动入口与 `/resume` 会话选择器

- **启动默认新开 `thread/start`** 开启干净会话，不自动弹恢复历史。空时间线显示 2–3 行 dim 欢迎提示（`/resume` 恢复历史、`/help` 查看快捷键、`Ctrl+V` 粘贴图片等）。
- `/resume`（无参数）打开居中模态会话选择器（`SelectList` 风格 + 顶部筛选切换 + 输入过滤）：
  - 请求参数：`{ sortKey: "updated_at", sortDirection: "desc", limit: 20, archived: false, cwd: process.cwd(), useStateDbOnly: true }`（`useStateDbOnly: true` 避免全磁盘扫 rollout；`nextCursor` 非空时滚动到底继续加载下一页，`cursor` 传 `nextCursor`）。
  - 顶部筛选：`当前目录`（默认传 `cwd`）↔ `全部目录`（不传 `cwd`）可切换；过滤输入框对已加载 `preview` 做本地即时过滤（或接 `searchTerm` 防抖查询，首版本地过滤优先简单即时）。
  - 列表项主行显示 `thread.preview`（截断超宽）+ 右侧相对更新时间（如 `3m 前`、`昨天`），次行 dim 显示缩短的 `cwd`。
- **活跃 Turn 保护**：若当前会话有正在运行的 `activeTurnId`，执行 `/resume` 或切换其他会话时不直接切换，toast 提示「请先等待当前 Turn 完成或中断后再切换会话」（防止事件流串台与 writer 冲突）。Esc 关闭选择器返回原会话且不影响原会话状态。

## 4. `thread/resume` 分页恢复与向上翻页

### 4.1 首屏恢复两步走（统一游标，不用 `initialTurnsPage`）

1. 调 `thread/resume` 传 `{ threadId, excludeTurns: true }`（stable 参数，响应 `thread.turns` 为 `[]`，不返回整段历史）。
2. 紧接着调 `thread/turns/list`：`{ threadId, limit: 5, sortDirection: "desc", itemsView: "full" }`。
   - 本机实测 3 轮 full（418 items）仅 **26ms**；必须用 `"full"` 才能恢复 `commandExecution`/`fileChange`/`reasoning`/`mcpToolCall`（`"summary"` 实测只含 `userMessage` 和 `agentMessage`）。
   - 将返回的最近 5 轮 `data` **在本地 `.slice().reverse()` 按时间正序**渲染。保存本页 `nextCursor`（`string | null`）用于继续翻更旧页。
   - 首版不请求 `initialTurnsPage`（避免专用 EXP 参数和游标格式差异；统一走 `thread/turns/list` 一套游标模型）。也不传 `backwardsCursor`、不做 `deferImages`/`deferOutput` 请求（内部模型保留兼容解析即可）。

### 4.2 向上翻页与位置锚定

- **触发条件**：`scrollView.scrollTop < 24`（视觉行）且 `nextCursor !== null` 且当前没有未完成的翻页请求时，自动预拉下一页；同时时间线当前已加载历史顶部提供可点击入口 `[加载更早 5 轮]`（`nextCursor === null` 时显示 dim `已到会话开头`）。
- 翻页请求参数：`{ threadId, cursor: nextCursor, limit: 5, sortDirection: "desc", itemsView: "full" }`（游标字符串原样传入）。
- 拉取期间在顶部显示 1 行 dim `↑ 正在加载更早的历史…`（不抢输入焦点）。返回后：
  - 将新页 `.slice().reverse()` 拼到已加载历史数组**最前面**并重新装配时间线容器。
  - **滚动锚点补偿**：插入前记录 `topBefore = scrollView.scrollTop` 与当前顶部可见内容锚点；新内容插入渲染后计算新增视觉行数 `addedLines`，执行 `scrollView.scrollTo(topBefore + addedLines, { disableFollow: true })`（必要时先用临时近似补偿再在渲染后校正一帧），确保用户正在阅读的行不跳动。
  - 翻页加载期间确保 `followingEnd` 为 false（不触发吸底自动拉回底部）。
  - 失败时 toast 提示加载失败并保留 `[重试加载]` 入口，`nextCursor` 保留不变可重试。

### 4.3 历史 Item 渲染与 legacy 线程兼容

- 历史 `full` items 直接套用 `timeline-layout.md` 的三档密度默认规则（命令输出取尾部行数上限、大 diff 折叠 hunk 摘要、标准档 Reasoning 展开等）。所有已结束 Turn 的 item **绝不显示运行中 spinner**：按 item 自身 `status`（如 `completed`/`failed`/`declined`）与所属 `turn.status` 定态，`interrupted` Turn 的未完成项显示「已中断」而非成功。
- **legacy（`historyMode !== "paginated"`）旧线程**：先 `thread/resume { excludeTurns: true }` 使其加载，随后分页请求严格串行（上一页返回才发下一页），避免 legacy 路径并发全量重放 rollout；若分页报 `-32600`（如 `"thread not loaded"`），提示「该旧格式会话无法直接分页，建议分叉为新会话继续」并提供 `thread/fork` 分叉按钮。

### 4.4 恢复冲突与只读查看模式

- `already has an active writer`（`-32600` 且 message 含此短语）：弹轻量三选弹窗：
  1. `分叉一份副本继续 (thread/fork)`（默认推荐，调用 `thread/fork` 后在新线程继续）；
  2. `只读查看历史`；
  3. `取消`。
- `error.data.type === "modelProviderMismatch"`：弹三选弹窗：
  1. `以当前 provider 重试恢复`（在 `thread/resume` 显式传当前 `modelProvider` / `model`）；
  2. `分叉副本继续`（`thread/fork`）；
  3. `只读查看历史`。
- **只读查看模式**：不调用 `thread/resume`（避免 writer 冲突），直接 `thread/turns/list` 分页浏览历史（paginated 存储实测无需 resume 即可分页）。顶部或 Footer 上方显示 1 行 dim 横幅 `只读模式 · 仅供浏览历史 · /resume 可切换会话`；Editor 可打字但在按 Enter 提交时不发送 RPC，只 toast 提示「只读模式不可发送消息（可输入 `/resume` 切换或选择分叉）」，并提供一键「分叉为新会话继续」按钮。只读模式下收到的无活跃流式事件不影响视图。

## 5. 错误重试、Turn 终态与限流呈现

### 5.1 `error` / `warning` / compaction 通知

- `error` 通知（`{ error, willRetry, threadId, turnId }`）：
  - `willRetry === true`：服务端会自动重试且 Turn 保持 active——**不贴红色失败卡**，在时间线底部运行区/Footer 上方显示 1 行临时琥珀状态行（如 `⚠ 请求出错，服务端重试中：<错误摘要>`），Turn 保持运行态；收到后续正常流式 delta 或 Turn 正常结束后自动清除该行。
  - `willRetry === false`：若随后以 `turn/completed (failed)` 收尾则统一由失败卡呈现（避免重复告警）；否则作为一行琥珀告警写入时间线（可展开看 `TurnError` 详情）。
- `warning`：琥珀色一行轻提示写入时间线并给一次短暂 toast，不弹模态框。`deprecationNotice`：记 dim 提示（如全量 resume deprecated 提示，正常流程因 `excludeTurns: true` 不应触发）。
- `thread/compacted`：在时间线插入 dim 分隔标记 `── 上下文已压缩（compacted）──`，并触发一次 context token 用量刷新。

### 5.2 `turn/completed` 三终态收尾

- `turn.status === "completed"`：所有卡片按 item 终态收敛 spinner，Plan 原位定格；若本地待发队列非空，自动续发队首 1 条作为新 `turn/start`。
- `turn.status === "interrupted"`：所有 `inProgress` 项停止 spinner 标「已中断」，时间线末尾加一行 dim 标记 `— Turn 已中断 —`（不画成失败红卡）；**本地待发队列自动进入「暂停」状态且不自动续发**，待发预览条显示「队列已暂停（上次 Turn 被中断）· [发送] [清空]」，由用户显式点击发送或输入新消息恢复。
- `turn.status === "failed"`：清理全部 spinner，插入红边失败卡（`✗ Turn 失败 · <turn.error.message>`，可展开 `turn.error.codexErrorInfo` / 附加字段，右上保留 `[重试]` 入口）；**本地待发队列同样转暂停不自动续发**。`[重试]` 的具体重发语义与断连/崩溃自动重连状态机由下游票据[定夺：子进程断连重连、崩溃恢复与失败重试状态机](https://github.com/CrazyTomatoOo/codex-cli/issues/11)细化（本规范只冻结呈现位置、状态收尾与队列暂停规则）。

### 5.3 限流 Footer 提醒与拉取节流

- rate limit 数据经 `account/rateLimits/read` 及对应协议推送刷新；当任一主窗口剩余比例 **< 20%** 时该桶显示为琥珀色，**< 5%** 时显示为红色；只变色提醒不弹窗打断。
- 拉取合并节流：事件驱动触发刷新时加最小间隔合并（默认**最小 30 秒**间隔防抖合并，避免频繁 RPC；启动与 turn 完成后可各触发一次即时刷新）。
