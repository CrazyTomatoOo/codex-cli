# Codex TUI 实现规格总纲（交付实现会话动工版）

本文是基于 `@earendil-works/pi-tui` 开发高信息密度 Codex TUI 的**总入口设计规格说明**，汇总 Wayfinder 地图（[GitHub issue #1](https://github.com/CrazyTomatoOo/codex-cli/issues/1)）全部已关闭决策票据的结论。地图上的 12 张子票据（3 张调研、2 张原型、7 张定夺）均已闭环，`Not yet specified` 已清空。

> 给实现会话的阅读方式：先读本文第 1–5 节（目标、架构模块、不可违背的不变量与分阶段计划），再按对应阶段打开下方分册规格精读细节。规格冲突时以各分册内标注的「唯一权威索引」小节为准（特别是按键优先级以 `keybindings-and-commands.md` 第 3 节为准）。

---

## 1. 目标、固定前提与范围边界

### 1.1 目标

打造一个美观、高信息密度、键盘一等公民的 Codex TUI，解决现有流式/表格抖动、diff 可读性差、工具输出信息丢失或刷屏等痛点，并把 **Reasoning Summary**、**Plan 步骤进度**、**Mermaid 图**、**图片内联与降级**作为一级体验呈现，提供审批/提问/插话（Steer）/中断完整闭环与可靠的后端进程生命周期管理。

### 1.2 固定技术前提（不可随意更改）

- **运行时与语言**：Node.js >= 22.19.0 + TypeScript，支持 macOS / Linux，通过 npm CLI 分发（提供 `bin` 可执行入口）。
- **终端渲染器**：`@earendil-works/pi-tui`（锁定 ^1.12.0 兼容版本），使用 **`TuiAltScreen`**（ADR-0002）。布局根用 `VStack`：主 `ScrollView`（`follow: "end", primary: true, scrollbar: "always"`）+ Editor 上方 Chip 附件栏/待发预览条 + `Editor` + 固定两行 Footer。
- **后端通道**：通过 stdio JSON-RPC（换行 JSON，省略 `"jsonrpc": "2.0"`）连接运行时 spawn 的专属 `codex app-server` 子进程（ADR-0001），目标协议版本 **`codex 0.180.x`**（本机实测 `codex-cli 0.180.0`）。复用本机 `codex` 登录态与 `~/.codex/config.toml` 模型/审批默认配置。
- **协议 TS 类型**：构建前用 `codex app-server generate-ts --out <dir> --experimental` 生成并 **vendor 进仓库**（记录来源版本 `0.180.0`），实现会话若首次搭建骨架可在本机运行一次该命令填充 `src/protocol/generated/`（本仓库 main 当前只有规格文档，vendor 代码由实现阶段首次生成并提交）。
- **核心第三方库选型**（已在调研与原型中验证，避免随意替换）：
  - Markdown：pi-tui 内置 `Markdown`（流式只 `setText` + `requestRender()`，代码块高亮用 `highlightCode` 钩子接入 `highlight.js`）。
  - 代码/语法高亮：`highlight.js`（`hljs`），不用 Shiki（体积与启动慢，实测 hljs 快数个数量级）。
  - Diff 与行内词差异：自写容错 unified-diff 扫描器 + `diff`（jsdiff）的 `diffLines` / `diffWordsWithSpace`（必须传 `{ timeout: 8 }`），行内强调用 **underline** 而非深背景。
  - Mermaid：`lovely-mermaid` 渲染成 Unicode 盒线字符画（`render()` / `toAnsi()`），不走 headless 浏览器/mermaid.js。
  - 图片与半块缩略图：Kitty 用 pi-tui 原生 `Image`；非 PNG 通过 `setImageTranscoder` 用 `@silvia-odwyer/photon-node` 转 PNG；受限终端用 `pngjs` 解码 + `▀` 半块真彩字符行（ADR-0003）。

### 1.3 明确不做（Out of scope，继承自地图）

- 多会话并行管理看板（首版聚焦单会话高质量闭环；只读浏览非当前 thread 历史除外）。
- MCP 服务器配置管理 UI。
- 内置账号登录流程 UI（直接复用本机 codex 已有登录态）。
- Windows 平台兼容性保证（只保证 macOS / Linux）。
- 捆绑分发 Codex 二进制（运行时依赖 PATH 中 `codex` 或 `--codex-bin` 指定）。
- Fork 或修改官方 Rust TUI（见 ADR-0001）。

## 2. 分册规格索引与阅读顺序

| 顺序 | 规格文件 | 覆盖内容（对应已定稿票据） |
|---|---|---|
| 1 | [`timeline-layout.md`](./timeline-layout.md) | 容器语言（`framed`/`rail` 双 `card_style`、Reasoning 引用线、用户裸排）、六类 Item 眉栏与字段、三档密度默认规则表、Pin Override、Plan 原地更新、两行自适应 Footer、全文 Overlay 与复制、外观配置 `tui.toml` 与三套主题/自定义主题格式 |
| 2 | [`interaction-approvals-steer.md`](./interaction-approvals-steer.md) | 审批（command/fileChange/permissions）纵向选项列表与精确回包、提问向导（`isSecret` 掩码、`autoResolutionMs` 本地计时）、MCP form/url elicit、FIFO 模态队列、`defer-request` 暂挂、`settleServerRequest` 幂等清理、Steer/排队与 `-32600` 零丢字兜底、`clientUserMessageId` 去重 |
| 3 | [`lifecycle-and-resume.md`](./lifecycle-and-resume.md) | 版本准入 ≥0.180.0 与 `--codex-bin`、握手与宽松解析、专属进程组 spawn 与 stderr 日志（保留 20 个）、退出先 `tui.stop()` 再 EOF→TERM→KILL、`update_plan` 经 `config` 开启且继承本机配置、`/resume` 选择器、`thread/turns/list` `full` 分页恢复与游标向上翻页锚点、writer/provider 冲突三选与只读浏览、`willRetry` 与三终态 UI、限流分档与节流 |
| 4 | [`reconnect-and-retry.md`](./reconnect-and-retry.md) | 四态连接机与心跳判活（15s/8s×2）、`connectionEpoch` 隔离、`1/2/4/8/16s` 5 次自动退避与熔断 `offline-error`、重连后最新 2 轮权威对账与僵尸 spinner 清理、Steer `clientId` 对账、断连输入入队暂停、挂起弹窗 `localOnly` 批量清理、OSC 99/9 桌面通知与 `[notifications].desktop`、`[重试]`/`/retry` 重发语义 |
| 5 | [`search-and-export.md`](./search-and-export.md) | 内建搜索（`ctrl+shift+f`）与 `/search-full` 卡片全文搜索、10 轮步长渐进扩搜 `load-older-and-search`、OSC 133 首行 `\x1b]133;A\x07` 注入与 Prompt 跳转、`/export` 完整 `<details>` 版/`--compact`/`--images`/防覆盖/导出前数据层拉全历史、`/export-clipboard` 与 >32KB 原生剪贴板防截断 |
| 6 | [`performance-and-windowing.md`](./performance-and-windowing.md) | 帧预算（均值 ≤4ms / P95 ≤12ms，流式硬线 ≤16ms）与基准实测数据、单批冷挂载 ≤300 卡分片、不自造视口虚拟化、挂载软上限与顶部整轮收拢占位及阅读保护期、Overlay 绑数据层/Pin 存外层 Map、高度变化锚点补偿与 4 项强制吸底白名单 |
| 7 | [`keybindings-and-commands.md`](./keybindings-and-commands.md) | 单一 `KeybindingsManager`（`TUI_KEYBINDINGS` + `codex.*` 声明合并 + `setKeybindings`）、默认焦点在 Editor 与 `Ctrl+O` 模态选卡、全局唯一 `Esc`/`Ctrl+C` 优先级树、`Ctrl+V` 图文兼容粘贴、各作用域键位总表、实时读键双分区速查面板、21+ 组 `/` 命令表与 `CombinedAutocompleteProvider` 补全/未知命令兜底、`tui.toml` `[keybindings]` 格式与冲突容错及 `/reload-keys` |

**架构决策记录（ADR）**：`docs/adr/` 下 ADR-0001（后端用 codex app-server stdio）、ADR-0002（用 `TuiAltScreen`）、ADR-0003（受限终端图片降级用半块缩略图）、ADR-0004（外观与卡片样式开放可配并独立存 `tui.toml`）。
**领域词汇**：根目录 `GLOSSARY.md`（统一术语命名，避免混用别名）。
**底层事实研究报告**（已从调研分支归档进本目录，实现遇到协议/库细节疑问时查阅原始证据）：
- 协议：[../research/app-server-protocol.md](../research/app-server-protocol.md)
- 渲染高亮：[../research/rendering-highlighting.md](../research/rendering-highlighting.md)
- Mermaid 与图片：[../research/tui-media-mermaid.md](../research/tui-media-mermaid.md)

## 3. 建议代码模块边界（供实现会话参考）

```
src/
  cli.ts                     # bin 入口：解析 --codex-bin 等参数，执行 codex --version 准入检查，启动 TUI
  config/
    toml-config.ts           # 读写 $CODEX_HOME/tui.toml（原子写），合并 [appearance]/[notifications]/[keybindings]
  protocol/
    generated/               # 首次实现时运行 generate-ts --experimental vendor 生成并提交
    framing.ts               # JSON Lines 切行/半行缓冲/非 JSON 行日志兜底；出站省略 jsonrpc 字段
    rpc-client.ts            # 双向 id 空间隔离路由、pending Map、initialize 状态机、超时与错误码封装
  backend/
    process-supervisor.ts    # spawn 专属 codex app-server（detached:true）、stderr drain 落盘滚动日志、退出进程组回收
    connection-manager.ts    # 四态连接机、心跳 ping、connectionEpoch、自动重连退避与熔断、重连后权威对账协调
    session-store.ts         # Thread/Turn/Item 数据模型与流式 delta reducer（summaryIndex 分段、patchUpdated 更新、plan 更新）
    history-pager.ts         # thread/resume(excludeTurns) + thread/turns/list(desc, full) 游标分页、只读浏览、/resume 列表
    pending-requests.ts      # pendingServerRequests Map、FIFO 队列、defer 挂起与 settleServerRequest(localOnly) 幂等函数
    output-buffer.ts         # OutputAccumulator 模式：内存滚动尾 + 超阈值临时文件落盘 + 按窗口读回供全文/导出
  render/
    theme-manager.ts         # 内置 tokyo/graphite/ocean + 自定义主题语义色解析与回退；Mermaid/highlight.js 主题联动
    diff-engine.ts           # add/delete 全文归一化、unified-diff 解析、highlight.js 高亮、diffWordsWithSpace 行内下划线
    image-codec.ts           # photon 非 PNG 转 PNG（setImageTranscoder）、PNG 解码与等比 fit-box 半块缩略图行
    mermaid-engine.ts        # lovely-mermaid render/toAnsi 包装、palette 映射、宽/高预算判定
  ui/
    app.ts                   # TuiAltScreen 组装、VStack 布局根、全局输入监听（Esc/Ctrl+C 优先级树）
    cards/                   # UserMessage(含 OSC133 行首标记)、AssistantMarkdown、Reasoning、Command、Diff、MCP、Search、Plan、Error、Mermaid、Image 卡片
    footer.ts                # 两行自适应 Footer（模型/审批/cwd 分支 + context/限流/Plan，纯文本密度按钮）
    chips.ts                 # Chip 附件栏与待发队列预览条（含暂停态提示与取消）
    overlays/                # 审批、提问向导、elicit form/url、全文查看器、内建主题/模型/会话选择器、全文搜索结果浮层、帮助面板、日志面板
    actions.ts               # 所有 codex.* 动作执行函数（供快捷键与斜杠命令共同调用，保证行为只有一份实现）
    keybindings.ts           # TUI_KEYBINDINGS + CUSTOM_KEYBINDINGS 合并、sanitizeKeybindings、冲突摘除、/reload-keys
    slash-commands.ts        # SlashCommand[] 定义（含参数补全）、CombinedAutocompleteProvider 配置、onSubmit 分词解析
  clipboard.ts               # writeClipboardText：>32KB 走 pbcopy/wl-copy/xclip，<=32KB 走 OSC 52；统一 toast
```

## 4. 不可违背的横切不变量清单（实现评审逐项检查）

1. **宽度安全**：所有非 Kitty 图像行组件 `render(width)` 的每一行必须满足 `visibleWidth(line) <= width`，CJK 与 emoji 宽度通过 pi-tui `visibleWidth`/`truncateToWidth`/`sliceByColumn` 处理，不自写 `.length` 截断。
2. **组件缓存**：卡片 `render(width)` 缓存结果并返回同一数组引用；流式 `Markdown` 只调 `setText` + `requestRender()`，不每帧 `invalidate()`。
3. **图像协议纪律**：`TuiAltScreen` 内 iTerm2 原生位图已被框架禁用为 `null`，**绝不手写 `\x1b]1337` 绕过**；非 Kitty 走 ADR-0003 半块缩略图/纯卡片；Kitty 图像行原样输出不加边框包装；主滚动条固定 `scrollbar: "always"` 预留槽位防瞬态遮挡。
4. **Esc/Ctrl+C 唯一路由**：严格按 `keybindings-and-commands.md` 第 3 节顺序判定（选区复制 > 弹窗最小否定 > 选卡态退出 > 中断/清草稿/空闲双击退出）；`cancel` 永不绑 Esc。
5. **挂起请求单一事实源**：所有请求弹窗状态只看 `pendingServerRequests` Map；本地回包成功、`serverRequest/resolved`、`turn/completed` 兜底、子进程断连（`localOnly` 模式）全部调用同一个幂等 `settleServerRequest`；审批拒绝回 `result` 而非 JSON-RPC `error`。
6. **零丢字与对账去重**：Steer/排队在 `-32600` 或断连时自动兜底或转暂停待发队列，不擅自丢弃草稿，断连重连后不自动把用户排队的消息偷跑出去；乐观插话卡按 `clientUserMessageId`/`clientId` 对账不重复；TS 组装 text 输入带 `text_elements: []`。
7. **历史恢复用 `full` 分页**：默认不用 `itemsView: "summary"` 当主时间线数据源（它只有用户和助手文本，会丢命令/diff 卡片）；恢复首屏 `excludeTurns: true` + `thread/turns/list`（`full`, `desc`, `limit: 5`），游标原样回传，向上翻页插入后补偿 `scrollTop`。
8. **Mermaid 首行 OSC 133 与全文阅读器切片**：`UserMessageView` 第 0 行第 0 字节为 `\x1b]133;A\x07`；Overlay 内长文本阅读器使用自切片渲染（不依赖 pi-tui Overlay 内 ScrollView 滚动）。
9. **生命周期顺序**：退出先原子 `shuttingDown=true` 再 `tui.stop()` 恢复终端，最后 EOF→SIGTERM→SIGKILL 进程组回收并 `.unref()`/清掉所有定时器；首版拦截 SIGTSTP 不允许 Ctrl+Z 挂起。
10. **配置安全**：`tui.toml` 原子写；主题名/hex 非法回退 `tokyo`；`[keybindings]` 非法项警告忽略回退默认、同作用域冲突键摘除；所有配置错误都不阻断 TUI 启动。

## 5. 分阶段实现建议与验收标准

### Phase 1 · 骨架、协议与配置底座
- 搭建 npm 包 + TypeScript 工程（Node >=22.19），添加依赖（`@earendil-works/pi-tui`、`highlight.js`、`diff`、`lovely-mermaid`、`pngjs`、`@silvia-odwyer/photon-node` 等）。
- 运行 `codex app-server generate-ts`（含 `--experimental`）vendor 类型进 `src/protocol/generated/`；实现 `framing.ts`、`rpc-client.ts`、`toml-config.ts` 初版与 `process-supervisor.ts` spawn/stderr 日志/进程组清理。
- **验收**：版本准入单测（0.179 拒启、0.180.0 通过、未来 0.181 通过给警告）；非 JSON 行混入流测试不崩；正常 `/quit` 或双击 Ctrl+C 退出后系统无残留 `codex app-server` 子进程且终端 AltScreen/光标完全恢复。

### Phase 2 · 会话模型、历史恢复与流式 Item 投影
- 实现 `session-store`（`turn/started`、`item/started`、delta、`item/completed`、`turn/completed` 三终态、`summaryIndex` 分段）、`history-pager`（首屏 5 轮 full、向上预拉/点击扩页、只读模式、冲突三选）、`/resume` 选择器、`turn/start` 参数继承与 `config.update_plan`。
- **验收**：对本机真实 Codex 线程（含大量工具调用）执行 `/resume` 能恢复出命令/diff/Reasoning 卡片且首屏 <100ms；滚动到顶部能继续翻更早轮且阅读位置不跳动；活跃 writer 冲突弹三选不崩溃。

### Phase 3 · 视觉组件、三档密度与 Diff/Markdown 渲染
- 实现 `theme-manager`（三主题+自定义+`tui.toml`）、`diff-engine`、全部卡片组件（`framed`/`rail` 双样式）、`Markdown` 代码块 `highlightCode` 接 hljs、两行 Footer 与 Chip 附件栏、`tui.altScreen` 搜索样式接入。
- **验收**：对照 `docs/spec/timeline-layout.md` 的容器、边框、配色与卡片规范核对视觉呈现；用视觉原型断言逐行检查 64/80/128 列下 `visibleWidth <= width`；模拟长表格连续流式输出时无词法重排抖动。

### Phase 4 · 审批/提问、Steer 交互与键位/斜杠命令
- 实现 `pending-requests.ts`、全部审批与提问/elicit 弹窗、FIFO 队列与 `defer-request`、`turn/steer` + `queue-input` 与失败兜底、单一 `KeybindingsManager`（`TUI_KEYBINDINGS` + `codex.*`）与 `sanitizeKeybindings`/冲突检查/`/reload-keys`、全部 `/` 命令与 `CombinedAutocompleteProvider`、速查面板。
- **验收**：Mock ServerRequest 回放测试（命令 `availableDecisions` 各枚举、权限空授予回包 `scope:"turn"`、提问嵌套 `answers` 结构与本地超时回 `{}`、form 校验与 url 两步按钮）；用真实脚本注入并发 3 个 server request 验证 FIFO 单弹窗不抢焦点、回包后自动推进、`serverRequest/resolved` 重复到达幂等；按 `keybindings-and-commands.md` 表逐键断言默认配置下无同作用域冲突。

### Phase 5 · 断连重连、搜索/导出与性能窗口化收尾
- 实现 `connection-manager`（心跳、退避熔断、`connectionEpoch`、重连权威对账）、桌面通知、`/search-full` 与渐进扩搜、OSC 133 注入与 Prompt 跳转、`/export` 与 `/export-clipboard`、挂载窗口收拢占位与高度锚点补偿。
- **验收**：
  - 用 `--codex-bin` 传入包装脚本模拟子进程运行中途被 `kill -9`：验证横幅自动按 1/2/4/8/16s 重连、重连成功后僵尸 spinner 变「已中断（连接断开）」、本地未落盘 Steer 标「发送失败」可重发、重连成功不自动发出断连期输入队列。
  - 运行性能基准脚本（仓库内置脚本 `npm run bench:ci`）达到基线 A（200/1000 轮 `contentChanged` 帧均值 ≤4ms / P95 ≤12ms，阈值按 CI 环境合理设定）与基线 B（5000 轮收拢上限生效）。
  - OSC 133 单测：每条用户消息首行 `startsWith("\x1b]133;A\x07")` 且 `visibleWidth` 与无标记时一致；内建 `Ctrl+Shift+↑`/`↓` 能跳到上/下一条用户消息。
  - `/export` 在只加载了部分历史页时导出文件包含完整会话轮次（数 Turn 数核对），且导出后用户滚动位置不变；`/export-clipboard` 复制 >50KB 会话在 macOS 用 `pbpaste` 核对字节数完全一致（验证原生剪贴板无截断）。

## 6. 原型与验证资产说明

- 寻路与原型阶段的两个一次性分支（`prototype/visual-timeline` 主视觉原型与 `prototype/media-tui` Mermaid/图片原型）已在正式实现合并后按用户要求清理删除，本地 worktree 与远端分支均已移除，不再作为实现依据。
- 正式实现、测试套件与性能基准脚本均已合并在 `main` 分支：日常回归运行 `npm test` 与 `npm run test:pty`，性能预算验收运行 `npm run bench` 或 CI 版 `npm run bench:ci`。
- 协议与工程调研报告已归档进 `main` 分支的 `docs/research/` 目录（见第 2 节相对链接），原 `research/*` 分支已清理，报告内容在仓库内长期保留备查。
