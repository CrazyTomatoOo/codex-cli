# 时间线搜索、Prompt 跳转与会话导出策略（定稿）

来源：Wayfinder 票据「定夺：时间线搜索、Prompt 跳转与会话导出策略」（GitHub issue #10，用户已确认全部推荐方案）。

## 1. 搜索：内建行搜索 + 卡片全文搜索补充

### 1.1 内建搜索（已渲染行搜索 Rendered-line Search）

- 直接复用 `TuiAltScreen` 内建搜索（不定制替代它的右上角搜索框）。已核实源码事实：
  - 索引来源为主 `ScrollView` 的 `scrollContentLines`（当前已加载且已被组件 `render()` 输出的所有行，跨整个视口），大小写不敏感的 Unicode 字面匹配（`giu`），自动滚入选中命中并高亮。
  - 卡片因折叠而未 `render()` 出来的行**不在索引内**。
- **默认键位与入口**：
  - 保留默认键位 `tui.altScreen.search` = **`ctrl+shift+f`**（**不改绑 `ctrl+f`**：`tui.editor.cursorRight` 默认占用了 `["right", "ctrl+f"]`，保留输入框光标右移习惯）。
  - 搜索框打开时焦点归内建搜索 `Input`，草稿 `Editor` 内容不动；导航用默认键位 `searchNext`（`enter` / `ctrl+g`）、`searchPrevious`（`shift+enter` / `ctrl+shift+g`）、`searchClose`（`escape`）；鼠标点击上下箭头按钮沿用内建 `handleSearchMouseEvent`。
  - 斜杠命令 `/search`：无参数打开空搜索框；`/search <关键词>` 打开并预填关键词（调用内建 `toggleSearch` / `updateSearchQuery` 机制实现预填，若内建公开 API 仅 `toggleSearch`/`updateSearchQuery` 则先确保打开再调 `updateSearchQuery(query)` 并填充搜索框 Input 文本）。
- **主题样式对接**：`TuiAltScreen` options 中提供：
  - `searchMatchStyle`：非当前命中用当前主题琥珀/青色下划线 + 前景提亮（从当前激活 `Palette` 计算，切换主题时更新回调）。
  - `searchCurrentMatchStyle`：当前命中用反色或高对比底色突出。
  - `searchNavigationButtonStyle(text, hovered)`：悬停态用主题 accent 加粗。
- **范围提示文案**：每次打开内建搜索时在底部状态/toast 给 1 行 dim 提示（非模态）：`搜索范围：当前已加载的展开行（查折叠全文用 /search-full）`；快捷键速查面板中也固定写明同一句说明。

### 1.2 卡片全文搜索（`/search-full` 与动作 `search-full`）

- **数据源**：直接遍历所有已加载卡片的**原始文本数据**（不含 ANSI 码），覆盖折叠隐藏内容：
  - 命令执行：完整命令原文 + 完整聚合输出（若已落 `OutputAccumulator` 临时文件则流式/分页读取磁盘文件匹配，不要求全部展开在屏幕）。
  - 文件修改：完整 unified diff 文本与文件路径。
  - MCP 工具调用：参数 JSON 文本与文本返回。Web search：查询与结果文本。
  - Reasoning Summary：summary 文本（及已收到的 raw text）。Plan：步骤文本。用户与助手消息：原文文本（助手含未渲染源码文本）。
- **交互形态**：提供 `/search-full [关键词]` 命令与动作 `search-full`（默认快捷键由全局快捷键总表分配）：
  - 不带参数时弹出轻量单字段关键词输入小 Overlay（支持输入即预览命中计数、Enter 跳到首个/下一处命中、Esc 关闭）。
  - 带参数 `/search-full <关键词>` 直接搜索并定位第一处命中。
- **命中定位与展开**：命中卡片后自动将命中处所在卡片（若是 diff 卡则对应文件分节）设为 `pinned-open`（写入 Pin Override 手动固定展开），并 `scrollTo` 将命中卡滚入视口。
- **结果导航提示行**：底部临时结果状态行显示：`全文搜索 "<词>"：第 i/N 处（<卡片摘要>） · <下一处键> 下一个 / <上一处键> 上一个 / Esc 退出`。动作 `search-next-full` / `search-prev-full` 在命中列表中前后循环（快捷键由快捷键总表票据定，候选 `n` / `Shift+N` 仅在结果导航提示激活态生效，平时不占用输入字母）。

### 1.3 跨历史分页与渐进扩搜

- **默认只搜已加载内容**：内建搜索与 `search-full` 默认只搜当前已加载到客户端模型/渲染树中的历史轮，结果提示中写明轮数范围（如 `已搜索当前加载的 N 轮，命中 M 处`）。
- **渐进式向更早扩搜（动作 `load-older-and-search`）**：
  - 协议无服务端 item 全文搜索接口（`thread/list` 的 `searchTerm` 只针对会话标题预览），因此**不做后台自动一次性拉全历史**。
  - 当 `search-full` 搜完当前已加载历史未找到（或用户手动点「继续向更早找」）且历史分页 `nextCursor !== null` 时，结果提示行提供 `[向更早多拉 10 轮继续搜]` 按钮/动作。
  - 每次触发调 `thread/turns/list`（`{ threadId, cursor: nextCursor, limit: 10, sortDirection: "desc", itemsView: "full" }`）拉 **10 轮**更早历史加入客户端历史数据（更新 `nextCursor`，按 `lifecycle-and-resume.md` 的游标与锚点补偿规则维护历史数据与已加载时间线；若仅纳入搜索缓存则须标明搜索池已包含扩展轮数）。
  - 拉到后在新扩展的 10 轮中优先搜索：命中则跳到首个新命中并停止多拉；未命中则更新提示 `已向上检索至 N 轮，仍未找到 · [继续向更早 10 轮扩搜]`。`nextCursor === null` 时提示 `已检索至会话开头（共 N 轮），未找到匹配`。
  - 内建搜索浮层本身不做自动分页扩搜。

## 2. Prompt 快速跳转（OSC 133）

- **启用 `TuiAltScreen` 原生 Prompt 跳转**：保留内建 `keybindings` 默认 `tui.altScreen.previousPrompt` = `["ctrl+shift+up", "ctrl+up"]`、`tui.altScreen.nextPrompt` = `["ctrl+shift+down", "ctrl+down"]`（经 `KeybindingsManager` 支持用户自定义覆盖）。
- **快捷键展示与 macOS 兼容**：
  - macOS 默认 Mission Control 常截获 `Ctrl+↑` / `Ctrl+↓`，因此快捷键速查面板**主标注 `Ctrl+Shift+↑` / `Ctrl+Shift+↓`**（说明「跳到上一条 / 下一条你的消息」），保留 `Ctrl+↑` / `Ctrl+↓` 作为备选键位（系统未截获时可用）。
  - 提供无键盘冲突兜底的斜杠命令 `/prompt-prev`、`/prompt-next`（调用内建 `scrollToPrompt(-1)` / `scrollToPrompt(1)` 等效逻辑，私有方法时用基于 `scrollContentLines` 与 `OSC133_PROMPT_START` 的同逻辑跳转实现，不依赖私有字段访问）。
- **OSC 133 标记注入硬约束**：
  - `UserMessageView`（普通用户消息与 Steer 插话消息均适用）**仅第 0 行**的第 **0 字节**位置以字面字符串 `\x1b]133;A\x07` 开头（严格匹配 `/^\x1b\]133;A(?:\x07|\x1b\\)/`）。其后紧跟该行原本样式码与 `▎ 你` 眉行内容，OSC 前不得有任何 SGR、空格或边框字符。
  - 其余行一律不加该标记。外层容器不得在首行行首补空格或前缀 SGR。已验证 `visibleWidth` 对该 OSC 计为 0 宽、不影响对齐。
  - 实现测试断言：每条用户消息首行满足 `line.startsWith("\x1b]133;A\x07")` 且以 `\x1b]133;A` 匹配行数等于时间线中用户消息数量。

## 3. 会话导出与复制到剪贴板

### 3.1 命令与参数

- `/export [文件路径] [--compact] [--images] [--force]`：将当前会话导出为 Markdown 文件。
- `/export-clipboard`（别名 `/copy-session`）：把完整归档版 Markdown 直接写入系统剪贴板（不写文件；若需参数区分紧凑版，首版保持简单只导完整版）。

### 3.2 数据源与导出前拉全历史

- **从会话数据模型导出**（遍历 Turn/Item 原始结构生成干净 Markdown），**严禁抓 `render()` 屏幕行**（避免 ANSI 颜色码、卡片边框、省略提示与宽度截断 `…` 混入导出内容）。
- **导出前自动拉全未加载历史**：若当前会话分页游标 `nextCursor !== null`（存在尚未加载进界面的更早历史）：
  - 在**数据模型层**循环调用 `thread/turns/list`（`{ threadId, cursor, limit: 20, sortDirection: "desc", itemsView: "full" }` 逐页串行拉取直到 `nextCursor === null`），与已加载数据按 `turn.id`/`item.id` 合并并按时间正序整理。**不把这些历史实例化进可见 UI 时间线容器**，导出前后用户屏幕滚动位置与内容保持不变。
  - 拉取期间显示进度 toast（如 `正在加载完整历史用于导出（已拉取 X 轮）…`）。
  - 若拉取中途失败：**不直接导出残缺文件冒充完整会话**，弹出选择提示 `历史未拉全： [重试拉取] / [仍导出已加载的 N 轮（文件内标注不完整）] / [取消]`；用户主动选择导出已加载部分时在文件元信息顶部用醒目 blockquote 标注 `> 注意：本导出仅包含最近已加载的 N 轮（更早历史拉取失败未完成）`。
  - 只读会话视图同样支持导出（导出只读数据，不触发新输入发送）。

### 3.3 Markdown 格式内容

- **文件头**：`# Codex 会话记录` + 元信息列表（会话 ID `threadId`、导出时间 ISO/本地时间、当前模型与 `reasoningEffort`、`cwd` 与 git 分支、后端 codex 版本）+ `---` 分隔线。
- **默认完整归档版（`/export` 不带 `--compact`）**按时间顺序包含：
  - 用户消息：原 Markdown 文本（Steer 插话在标题标 `（插话）`）；图片附件写出本地路径引用。
  - 助手消息：原始 Markdown 全文（含表格与代码块围栏）。
  - Reasoning Summary：完整 summary 放进 `<details><summary>思考摘要</summary>\n\n...\n\n</details>` 折叠块；`raw` 原始推理不导出。
  - 命令执行：状态、`exitCode`、耗时；命令原文放 fenced `bash` 块；**完整未截断输出**放 `<details><summary>输出（N 行）</summary>` 的 fenced `text` 块（若已落临时文件则从磁盘读回全文；若缓存已淘汰仅余滚动尾，如实写明 `（原始完整输出已不在缓存中，以下为保留尾部）`）。
  - 文件修改：文件清单与 `+A −D` 统计 + 完整 unified diff 放 fenced `diff` 块。
  - MCP 工具调用：`server/tool`、状态与耗时、参数美化 JSON 与返回文本（非本地图片标 `[内联图片]`，`--images` 时尝试落盘，否则保留占位说明）。Web search 导出 query 与链接列表。Plan 导出最终步骤 checkbox 列表（`- [x]`/`- [ ]`）。Turn 失败/中断写简短 blockquote（如 `> Turn 失败：...`）。
- **`--compact` 轻量分享版**：只导出「用户消息（含附件引用与插话标记）+ 助手 Markdown 回复 + 最终 Plan 清单」，省略命令输出/diff/MCP 细节与 reasoning。

### 3.4 路径、文件名、图片打包与覆盖保护

- `/export` 无路径参数时写入 **`process.cwd()`**，默认文件名 `codex-session-<YYYYMMDD-HHmmss>-<threadId前8位>.md`。有路径参数时支持绝对路径或相对 `process.cwd()` 的相对路径，父目录不存在时自动 `mkdir -p`。
- **不覆盖保护**：目标文件已存在且未传 `--force` 时，不覆盖写入，提示 `文件已存在：<路径>（可加 --force 覆盖，或不传路径生成带新时间戳的文件）`。写成功后在时间线输出一行系统提示，含绝对路径文本与 OSC 8 `file://` 可点击链接，不擅自弹外部编辑器。
- **图片打包**：默认只写图片路径文本引用不复制图片文件。带 `--images` 时将所有本地存在的附件图片复制到 `<导出文件名去掉.md>-assets/` 目录并在 Markdown 中引用相对路径。`/export-clipboard` 不生成图片目录，始终写路径文本引用。

### 3.5 剪贴板写入与防截断规则

统一一个 `writeClipboardText(text)` 剪贴板助手（同时供 `/export-clipboard` 和大段卡片「复制全文」使用）：

- 文本 **> 32 KB**：优先调用系统原生剪贴板命令（macOS `/usr/bin/pbcopy`；Linux 按可用性探测 `wl-copy` → `xclip -selection clipboard` → `xsel --clipboard --input`）通过 stdin 管道写入 UTF-8 文本（避免 OSC 52 在终端中的 base64 长度上限截断）。原生工具均不可用时退回 OSC 52 并在 toast 中注明 `内容较大（X KB），如粘贴不全建议用 /export 写文件`。
- 文本 **≤ 32 KB**：可直接使用 OSC 52 / 原生工具均可（统一优先原生工具也可，实现路径一致更简单——本规范要求 ≤32 KB 走现有 OSC 52 与 pi-tui 剪贴板通路保持轻量）。
- 写入成功后弹 toast `已复制会话 Markdown 到剪贴板（X.X KB）`（卡片复制则沿用 `已复制 …` 文案）。
