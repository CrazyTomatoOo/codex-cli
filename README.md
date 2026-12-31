# codex-tui

基于 [pi-tui](https://github.com/earendil-works/pi) 构建的 Codex 终端界面（TUI）。

通过 pi-tui 的组件化终端渲染与差量更新能力，为 OpenAI Codex 提供更流畅、可定制的终端对话与编程体验。

> 当前进度：Phase 1–4 的 13 个实现票据（#15–#27）已全部合入 `impl/codex-tui`。时间线、卡片与全文阅读器、审批/提问/插话、会话恢复与分页、断连重连对账、搜索/导出、主题/密度以及全局键位配置均已落地；`docs/spec/` 是权威规格，本 README 只描述**已发布**的行为。

## 功能

- **时间线**：用户消息、助手 Markdown（含 Mermaid 图表卡）、推理摘要、命令执行、文件修改（unified diff + 行内高亮）、MCP 工具调用、网页搜索、Plan、失败卡与图片卡；三档信息密度（紧凑 / 标准 / 详细）与可点击的卡片眉栏（展开/收起、`复制`、`全文`）。
- **长会话**：向上分页（`thread/turns/list`，每页 5 轮，点击顶部入口可提前触发）配合挂载窗口收拢（常驻上限 300 张卡片，整轮收拢），滚动锚点保证阅读位置不跳。
- **交互**：审批、`item/tool/requestUserInput` 提问与 MCP elicitation 弹窗；`Ctrl+T` 挂起/恢复请求；运行中 `Enter` 走 `turn/steer`，`Alt+Enter` 进入待发队列（本地 FIFO，可暂停/发送/清空）。
- **会话**：`/new`、`/resume`（选择器 + 两段式恢复）、`/fork`、只读会话视图（不抢写锁）、断连自动重连（1/2/4/8/16s 退避）、重连后权威对账（僵尸 spinner → `已中断（连接断开）`、漏项回填、活跃 Turn 重新接管）。
- **搜索与导出**：内建行搜索（`Ctrl+Shift+F`）、全文搜索（含折叠的命令输出与 diff，命中卡自动展开并滚动到位）、`/export` Markdown（`--compact` / `--images` / `--force`）与 `/export-clipboard`。
- **拷贝**：卡片眉栏 `[复制]`、选卡态 `c`、全文阅读器 `c` 均写 pi-tui 剪贴板（原生 / OSC 52），并 toast 字节数。
- **外观**：内置主题 `tokyo` / `graphite` / `ocean`，`[themes.*]` 自定义调色板，`card_style = framed|rail`，`context_indicator = bar|ring`，实时主题预览选择器。
- **键位**：单一 `KeybindingsManager`；`F1` 打开速查面板，`/reload-keys` 热重载 `[keybindings]`，冲突与非法键位降级并汇总提示。

## 技术栈

- **运行时与语言**：Node.js >= 22.19.0 + TypeScript（ESM、`strict`、NodeNext）
- **终端 UI**：[pi-tui](https://www.npmjs.com/package/@earendil-works/pi-tui) `^1.12.0`（`TuiAltScreen`，ADR-0002）
- **后端 Agent**：[OpenAI Codex](https://github.com/openai/codex) CLI >= 0.180.0（`codex app-server`，ADR-0001）
- **协议类型**：`codex app-server generate-ts --experimental` 生成并 vendor 在 `src/protocol/generated/`，来源版本见 `src/protocol/protocol-version.txt`

## 快速开始

### 环境要求

- Node.js >= 22.19.0
- 已安装 `codex` CLI **>= 0.180.0** 并已登录（`npm install -g @openai/codex@latest` 或 `brew upgrade codex`）

### 安装与构建

```bash
# 注意：若本机 npm 配置了 omit=dev，需要显式安装开发依赖
npm ci --include=dev

npm run build
node dist/cli.js            # 或 npm link 后直接运行 codex-tui
```

指定其他 codex 可执行文件：

```bash
node dist/cli.js --codex-bin /path/to/codex
```

版本不足时会在**纯终端 stderr** 打印当前版本、最低要求与升级方法并退出，不会进入全屏；高于目标 `0.180.x` 时仅提示一次并继续启动。

### 使用

- 输入文字后 `Enter` 发送；助手回复流式上屏（运行中 `Enter` 变为插话 `turn/steer`）
- `/quit`（或 `/exit`）退出；空闲时 **2 秒内双击 `Ctrl+C`** 退出
- Turn 运行中按 `Esc` / `Ctrl+C` 请求中断（1.5s 内合并为一次）；有草稿时 `Esc` 只清空输入
- 底部两行状态栏显示模型 / effort、审批 / 沙箱、缩短后的工作目录（git 分支）、context 用量、rate limit、Plan 进度与运行状态
- `F1` 打开快捷键与 `/` 命令速查面板（选卡态下按 `?`）

### 快捷键

全局（`codex.*` 动作名可在 `tui.toml` 的 `[keybindings]` 中重绑，详见[配置](#配置-codex-hometuitoml)）：

| 按键 | 动作 ID | 说明 |
|---|---|---|
| `Enter` | `tui.input.submit` | 发送 / 运行中插话 |
| `Alt+Enter` | `codex.queue-input` | 把当前文本与附件放入待发队列 |
| `Esc` / `Ctrl+C` | — | 唯一优先级树：有选区先复制，弹窗先交弹窗，选卡态退出，有草稿清空，空输入中断 Turn |
| `Ctrl+O` | `codex.card-mode-enter` | 进入/退出卡片选择态 |
| `Ctrl+G` | `codex.open-card-full` | 打开选中卡片的全文查看器 |
| `F5` | `codex.density-cycle` | 循环切换信息密度（会话级） |
| `Ctrl+T` | `codex.defer-request` | 挂起/恢复当前请求弹窗 |
| `F1` | `codex.help-open` | 快捷键与命令速查面板 |
| `Ctrl+Shift+F` | `tui.altScreen.search` | 内建行搜索（仅已渲染行） |
| `Ctrl+V` | — | 粘贴剪贴板：图片优先，文本兜底 |

卡片选择态（`Ctrl+O` 进入，`Esc` 退出，焦点归还输入框）：

| 按键 | 动作 ID | 说明 |
|---|---|---|
| `↓` / `j` / `Tab` | `codex.card-next` | 下一张已挂载卡片 |
| `↑` / `k` / `Shift+Tab` | `codex.card-prev` | 上一张已挂载卡片 |
| `Enter` / `Space` | `codex.card-toggle` | 展开/收起并写入手动固定态 |
| `f` | `codex.card-full` | 全文查看器 |
| `c` | `codex.card-copy` | 复制卡片纯文本 |
| `o` | `codex.card-open-external` | 外部打开卡片对应的文件/链接 |
| `r` | `codex.card-reset-pins` | 清除全部手动固定态 |
| `?` | `codex.card-help` | 速查面板 |

命令专用动作（默认无键，绑定后即生效）：`codex.search`、`codex.search-full`、`codex.prompt-prev`、`codex.prompt-next`、`codex.export`、`codex.export-clipboard`、`codex.reconnect`、`codex.reload-keys`、`codex.expand-collapsed-history`，以及全文搜索结果内的 `codex.load-older-and-search`。

### 斜杠命令

| 命令 | 说明 |
|---|---|
| `/new` | 开启新会话（当前有活跃 Turn 时需先完成或中断） |
| `/resume` `[threadId]` | 恢复历史会话（无参打开选择器） |
| `/retry` | 重试最近一个失败的 Turn |
| `/reconnect` | 手动触发断连重连（重置退避并立即尝试） |
| `/quit` | 立即优雅退出（绕开空闲双击 Ctrl+C）（别名 `/exit`） |
| `/model` `[modelId]` | 查看/切换当前会话模型（不写回配置） |
| `/density` `[compact\|standard\|verbose]` | 切换信息密度（无参循环，仅本次会话） |
| `/theme` `[themeName]` | 切换主题（无参打开实时预览选择器） |
| `/card-style` `[framed\|rail]` | 切换卡片容器（写回 `tui.toml`）（别名 `/style`） |
| `/context-style` `[bar\|ring]` | 切换 context 指示样式 |
| `/expand-all` | 当前已挂载卡片全部展开（含 diff 卡片的分节） |
| `/collapse-all` | 当前已挂载卡片全部收起（含 diff 卡片的分节） |
| `/reset-pins` | 清除全部手动固定态（同选卡态 `r`） |
| `/search` `[关键词]` | 内建行搜索（仅当前已渲染行） |
| `/search-full` `[关键词]` | 全文搜索卡片原始数据（含折叠的命令输出与 diff） |
| `/prompt-prev` / `/prompt-next` | 跳到上一条 / 下一条你的消息（OSC 133） |
| `/export` `[路径] [--compact] [--images] [--force]` | 导出 Markdown 会话记录（默认 cwd，未加 `--force` 不覆盖） |
| `/export-clipboard` | 把完整会话 Markdown 复制到剪贴板（别名 `/copy-session`） |
| `/reload-keys` | 重新读取 `[keybindings]` 并立即热生效 |
| `/logs` | 查看日志文件路径与末尾 20 行 |
| `/help` | 速查面板（同 `F1`） |
| `/fork`（扩展） | 分叉当前会话副本并继续（规格中的只读横幅与 legacy 提示也各有按钮） |
| `/expand-collapsed-history`（扩展） | 重新展开顶部被收拢的较早 Turn（别名 `/expand-history`；等价点击收拢占位条） |

> 表中标注「扩展」的两条命令超出 `keybindings-and-commands.md` §5 的权威命令表：`/fork` 只以 `thread/fork` 与冲突弹窗形式出现在规格中，`/expand-collapsed-history` 在 `performance-and-windowing.md` §2.2 中只是动作 `codex.expand-collapsed-history`。二者作为已文档化的扩展保留。

## 配置 `$CODEX_HOME/tui.toml`

TUI 的外观与键位配置独立于 Codex 自己的 `config.toml`（ADR-0004），随 `CODEX_HOME` 迁移（默认 `~/.codex/tui.toml`）。文件缺失、损坏或字段非法都不会阻断启动：逐项回退默认值并汇总为一条 toast + `/logs` 详情。

```toml
[appearance]
theme = "tokyo"                # tokyo | graphite | ocean | 自定义 [themes.*] 名称
card_style = "framed"          # framed（细边框卡）| rail（左侧色条无框卡）
context_indicator = "bar"      # bar（进度条）| ring（圆环）
default_density = "standard"   # compact | standard | verbose

[notifications]
desktop = true                 # 终端失焦时弹出桌面通知（best effort）

# 自定义主题：只需覆盖 USER_OVERRIDABLE_TOKENS 中的颜色（#rrggbb），其余自动派生
[themes.my-dark]
text = "#d5d9eb"
accent = "#7aa2f7"
border = "#2f354a"

# 键位：动作 ID → 单键字符串或键名数组；`[]` 表示解绑
[keybindings]
"tui.input.submit" = "ctrl+s"
"codex.help-open" = ["f1", "alt+h"]
"codex.export" = "f9"
"codex.card-exit" = "escape"
```

- **写入时机**：`/theme`、`/card-style`、`/context-style` 会原子写回 `tui.toml`（只改相应字段，其余内容与自定义主题原样保留）；`/density`、`/model` 只影响当前会话。
- **热重载**：编辑文件后执行 `/reload-keys`，无需重启；非法键名、未知动作 ID 与冲突会被忽略并提示数量。
- 可覆盖的颜色 token：`text`、`dimText`、`muted`、`accent`、`accentSoft`、`green`、`red`、`amber`、`purple`、`cyan`、`border`、`codeBg`、`diffAddBg`、`diffDelBg`。

### 权限审批工具（`request_permissions_tool`）

`item/permissions/requestApproval`（网络/文件系统权限审批）由 Codex 的模型侧 feature `request_permissions_tool` 控制，0.180.0 中默认关闭。TUI 只负责渲染审批弹窗，**绝不修改** Codex 的 `config.toml`；需要该流程时请自行开启：

```bash
# 方式一：官方开关，写入 $CODEX_HOME/config.toml 的 [features]
codex features enable request_permissions_tool
```

```toml
# 方式二：手动写入 $CODEX_HOME/config.toml
[features]
request_permissions_tool = true
```

开启后，Agent 申请额外权限时会出现三选弹窗：`仅本轮 Turn 授予`（`y`）、`本会话内授予`（`s`）、`拒绝授予`（`n` / `Esc`）。另外两种审批入口无需额外配置：命令/补丁审批走 `AskForApproval` 策略，`item/tool/requestUserInput` 的提问工具默认开启。

## 已知偏差与限制

- **完全输入的斜杠命令在补全菜单打开时仍可直接执行**：`/quit` 这类**完整且合法**的命令名不算补全候选，输入它的第一次 `Enter` 就执行（保证 `/quit` 一键退出，PTY 冒烟契约依赖这一点）。`keybindings-and-commands.md` §5.1 只描述了补全菜单关闭时的行为；这是有意保留的偏差，不是缺陷。
- **仅图片发送未经真实后端验证**：`Ctrl+V` 粘贴图片后清空文本再 `Enter`，会发出**不含 `text` 项**的 `input` 数组（`turn/start { input: [{type:"localImage", …}] }`）。该形状由假后端的契约测试覆盖，但尚未对着真实 `codex app-server` 验证（需要已登录账号与一次真实模型调用，不适合作为无模型调用的契约冒烟）。若遇到拒收，请在输入框中附带任意文本。
- **只读会话视图**不会发送任何 RPC，也不会抢写锁；重连后仅用 `thread/turns/list` 分页刷新历史。横幅上的 `[分叉为新会话继续]` 是继续工作的入口。
- 内建行搜索只看**已渲染**的行；折叠/收拢的内容请用 `/search-full`。顶部被收拢的 Turn 会以占位条提示，点击或 `/expand-collapsed-history` 可重新展开。

## 性能验收

`npm run bench`（开发基准机阈值）与 `npm run bench:ci`（阈值 ×2）直接调用 `renderLayoutFrame` 模拟 `contentChanged` 帧，覆盖 200/1000 轮内容变化、底部流式 `setText`、连续滚动，以及 5000 轮压力下的挂载上限与重新展开。

**判定方式（与规格 §1.2 基线 A 一致，D11 决策）**：脚本对每个测量组重复 `RUNS` 次（开发机 3 次、`--ci` 2 次），每次运行先做 1 帧预热、再采样 100 帧（底部流式 `setText` 组按规格取 50 帧），三组同权：

| 指标 | 判定口径 | 阈值（开发机 / `--ci`） |
|---|---|---|
| 均值 | **N 次运行均值的中位数** | ≤ 4ms / ≤ 8ms |
| P95 | **每一次运行各自的 P95**（最差一次必须达标） | ≤ 12ms / ≤ 24ms |
| 卡顿帧 | **全部运行中的最大单帧**（每一帧都不得超标） | ≤ 50ms / ≤ 100ms |

- `--ci` 只把阈值按 2 倍留出环境容差，不改变测量结构、组数或采样量。
- 均值之所以取中位数：单次运行的均值对 GC/JIT 抖动敏感（同一工件三次运行曾落在 3.12–5.13ms），中位数代表稳定状态；**P95 与 50ms 卡顿上限则逐次/逐帧判定**（`max` 为全部运行里的最大单帧）。
- 报告会打印每次运行的均值，并同时给出 P50、中位 P95、**最差一次 P95** 与 **最大单帧**，便于区分"稳定超标"与"单次尖峰"。
- 不再单独检查 16ms：`p95 ≤ 12ms` 更严格；规格 §1.1 的 16ms 流式峰值上限针对"搜索浮层同时打开导致一帧执行两次 layout"的场景，本基准不测该场景。
- 本基准的工件比规格 §0 原型更重（1000 轮 / 12 万视觉行 vs 6.9 万行），1000 轮的流式均值稳定在 ~3.5–3.6ms，**距 4ms 余量很小**：偶发失败按真实回归对待，不放宽阈值。

最近一次（开发基准机，128×42；连续两轮独立运行，两轮的 1000 轮流式中位均值 3.60ms / 3.57ms）结果：

| 组 | 200 轮 mean / p95最差 / max | 1000 轮 mean / p95最差 / max | 阈值 |
|---|---|---|---|
| contentChanged 帧 | 0.88 / 1.39 / 2.23ms | 3.02 / 5.84 / 8.35ms | mean ≤4ms · p95 ≤12ms · max ≤50ms |
| 底部流式 setText + 帧 | 0.92 / 1.01 / 2.32ms | 3.60 / 5.43 / 6.97ms | mean ≤4ms · p95 ≤12ms · max ≤50ms |
| 连续滚动 1 行 + 帧 | 0.83 / 0.91 / 2.02ms | 2.96 / 5.15 / 6.63ms | mean ≤4ms · p95 ≤12ms · max ≤50ms |

基线 B（开发机 5000 轮 / `--ci` 2000 轮）：灌入 12.4s，收拢 4700 轮，挂载 300 轮 / 900 卡片 / 36000 视觉行，单批收拢最慢 7.6ms，重新展开 20 轮 46ms；开发与 `--ci` 两种模式均 **27/27** 断言通过。

## 本地开发

```bash
npm run dev            # tsx 直接运行 src/cli.ts
npm run typecheck      # tsc --noEmit（src + test）
npm test               # node:test + tsx（含真实 codex 契约冒烟，缺失时自动跳过）
npm run test:pty       # 先构建，再跑真实 PTY 冒烟（无 PTY 能力时自动跳过）
npm run bench          # 帧预算与挂载上限基准（见上）

npm run protocol:generate -- --codex-bin /path/to/codex   # 手动升级 vendor 协议类型
```

运行期日志位于 `$CODEX_HOME/tui-logs/app-server-<时间戳>.log`，仅保留最新 20 个文件；`/logs` 可查看路径与末尾 20 行。

## 项目结构

```text
src/
├── cli.ts                  # bin 入口：参数解析、版本准入、握手、启动 TUI
├── clock.ts                # 可注入的时钟/定时器（测试用）
├── clipboard.ts            # 剪贴板图片/文本读取（原生 + OSC 52 + OS 兜底）
├── git-info.ts             # 读取 .git/HEAD 的分支名（不 spawn git）
├── version.ts              # 读取 package.json 版本
├── config/
│   └── toml-config.ts      # $CODEX_HOME/tui.toml 读写（原子写、损坏回退）
├── protocol/               # framing / rpc-client / 宽松解析 / vendor 类型
├── backend/
│   ├── backend.ts          # UI 依赖的后端接口与领域事件
│   ├── codex-backend.ts    # thread/turn/steer 与通知 → 事件映射
│   ├── session-store.ts    # 会话数据模型（时间线的唯一数据源）
│   ├── history-pager.ts    # thread/turns/list 分页与 legacy 兼容
│   ├── connection-manager.ts # 断连状态机、退避、重连恢复上下文
│   ├── reconciler.ts       # 重连后权威对账（纯函数计划）
│   └── process-supervisor.ts # 专属进程组、stderr 落盘、退出分级回收
├── render/                 # 配色/主题、高亮、diff 引擎、图片编解码、mermaid
└── ui/
    ├── app.ts              # TuiAltScreen 组装、输入路由、流式投影、退出时序
    ├── history-timeline.ts # 恢复历史的组合视图（分页、挂载窗口、鼠标转发）
    ├── timeline 组件        # footer / chips / 选卡态 / 覆盖层 / 搜索 / 导出
    └── cards/              # 各类卡片：命令、diff、MCP、WebSearch、Plan、图片……
test/                       # node:test 用例与测试夹具（MockTerminal、假后端、假 codex）
scripts/generate-protocol.mjs
```

## Roadmap

- [x] Phase 1：TypeScript 工程、vendor 协议类型、协议基座、最小纯文本对话闭环
- [x] Phase 2：流式时间线、卡片容器与分组、Plan / 推理 / 工具卡、diff 与全文阅读器
- [x] Phase 3：审批 / 提问 / elicitation、FIFO 待发队列、Steer 与中断、图片
- [x] Phase 4：断连重连与对账、会话恢复与分页、搜索与导出、主题/密度、全局键位配置
- [ ] Phase 5：按 `docs/spec/README.md` §5 的验收清单持续收口

## License

[MIT](./LICENSE)