# 主时间线信息架构与三档密度规范（定稿）

来源：Wayfinder 票据「定夺：主时间线信息架构与三档密度折叠规范」（GitHub issue #5，已确认）。

适用范围：`TuiAltScreen` 主 `ScrollView` 时间线、底部固定 Editor 下方的两行 Footer，以及结构化卡片的折叠/查看全文/复制交互。视觉细节将在后续视觉原型票据中验证微调，本文档的默认规则与数据结构约定为准。

## 1. 容器语言与间距

- **正文裸排留白**：
  - 用户消息：左侧 accent 竖条 `▎` + 加粗角色行，不套完整边框，正文占满剩余宽度。
  - 助手 `Markdown` 正文：无边框、左缩进 2 格，直接使用 pi-tui `Markdown`（流式只 `setText` + `requestRender()`）。
- **统一轻量容器的结构化 Item**（命令执行、文件修改、MCP、web search、Plan、Mermaid、图片附件卡片）支持 **两种可切换卡片容器样式（Card Style）**，通过 `tui.toml` 的 `appearance.card_style` 或 `/card-style` 切换，默认 `"framed"`：
  - `framed`（V1 细边框卡，默认基线）：圆角细边框 `╭─ 标题 … ─╮`，眉栏放名称/元信息/状态与操作提示，底部仅在有必要时放摘要提示（Plan 底框不重复进行中步骤文字）。
  - `rail`（V2 色条无框卡）：不画上下左右横向框线，只保留左侧粗色条 `┃`（按状态/类型着色：选中 accent、失败红、运行琥珀、MCP/Plan 紫、普通低饱和色）+ 加粗眉行，正文缩进对齐；更通透、框线噪音更少。
- **Reasoning Summary 不套卡片容器**：在两种 `card_style` 下都统一用左侧细竖线引用块 `│`（默认 accentSoft 暗蓝，选中时变 accent）+ dim/斜体弱化文字，右上角纯文本提示 `展开/收起 · 全文`。
- **边框配色层级**：默认低饱和灰蓝边框；仅「当前选中/焦点卡」用 accent 高亮、「运行中」用琥珀、「失败」用红边框 + 状态徽章。
- **间距**：相邻卡片、用户消息与后续 Turn 流之间默认留 **1 个空行**。
- **滚动条**：主 `ScrollView` 使用 `scrollbar: "always"` 固定预留 1 列专用滚动条槽位（原型实测 `"auto"` 的瞬态浮现滑块会覆盖卡片最右 1 列边框字符）。

## 2. 各 Item 卡片字段与眉栏规范

1. **Reasoning Summary**：不用重卡片框，用左侧暗色细竖线引用块 `│` + dim 弱化前景色；首行眉栏 `思考过程 · N 段`（右侧 `点击折叠/展开`），按 `summaryIndex` 分段，段间 1 空行。`raw reasoning`（`textDelta`）不单独建卡，仅「详细」档在有内容时追加在同一引用块末尾并标注 `原始推理`。
2. **命令执行**：眉栏 `$ <命令首行，超宽截断，多行标 +N 行>` + 右侧状态徽章（`⠋ 运行中` / `✓ 0.4s` 绿 / `✗ exit 1 · 3.2s` 红 / `⊘ declined` 灰）；命令本身由眉栏 `$ <首行>` 承载，正文**不重复打印单行命令**（多行命令可展示后续行或点全文查看完整命令）+ 直接展示输出预览；exit code 与耗时必显。
3. **文件修改（fileChange）**：同一 Item 的多个文件合在一张「文件修改」卡片中，眉栏 `修改 N 个文件 · +A −D`；内部按文件分节小标题（`M src/a.ts +32 −5`、`A src/b.ts +40`、`R old -> new`，取 `move_path`），每节可独立展开/收起。渲染前归一化协议差异：`add`/`delete` 的 `diff` 为无前缀全文，转为统一 +/- 行并标 `新增文件` / `删除文件`；更新源用 `item/fileChange/patchUpdated` 与 `turn/diff/updated`（`outputDelta` 已废弃）。
4. **MCP 工具调用**：眉栏 `⚒ <server>/<tool> · 参数一句话摘要` + 右侧耗时/状态；返回内 image content 交给图片分层组件，文本正常展示。
5. **web search**：眉栏 `⌕ 搜索：<query>` + 结果链接条数；展开列表的 URL 支持点击（`openUrl`）。
6. **错误 / turn failed**：独立红边告警卡，眉栏 `✗ Turn 失败 · <error.message>`，可展开看 `codexErrorInfo` / 诊断详情，预留 `[重试]` 视觉位（重试行为归生命周期策略定）。

## 3. 三档密度默认规则表

所有预览行数均指**视觉行（visual rows）**；命令输出预览默认取**尾部 N 行**，上方用 dim 行标注 `… 已省略上方 K 行（共 M 行）`。

| Item 类型 | 紧凑（Compact） | 标准（Standard，默认档） | 详细（Verbose） |
|---|---|---|---|
| 助手 Markdown 正文 | 完整显示 | 完整显示 | 完整显示 |
| Reasoning Summary | 折叠 1 行（段数 + 首句前 40 字） | 展开全部 summary | 展开全部 summary（含可用 raw text） |
| 命令输出 | 尾部 5 行 | 尾部 15 行 | 尾部 80 行（更多进 Overlay 看全文） |
| 命令失败额外规则 | 尾部 10 行 | 自动放宽至尾部 40 行并高亮非零 exit | 尾部 150 行 |
| Diff（单文件） | ≤10 行全显；超出仅统计头 | ≤80 行全显；超出折叠摘要 | ≤400 行全显；超出折叠摘要 |
| 大 Diff 折叠形态 | 仅统计头 + `共 N 行 diff [展开]` | 统计头 + 最多 5 个 `@@` hunk 位置行 + `共 N 行 [展开]` | 首尾 hunk 各前 8 行 + 中间省略统计 |
| MCP 参数 / 返回预览 | 1 行摘要 / 不显示正文 | 参数摘要 2 行 / 文本返回前 8 行 | 参数美化预览 15 行 / 返回前 30 行 |
| web search 结果 | 1 行（query + 条数） | 前 3 条结果 | 全部结果（上限 20 条，超出进 Overlay） |
| Mermaid（继承原型结论） | 3 行紧凑摘要卡 | 内嵌上限自适应（硬顶 120 列）且 ≤26 行，超限回退 3 行摘要卡（图元 `border`/`edge`/`text` 色映射当前主题 palette，不用库默认色） | 同标准档宽度自适应（硬顶 120 列）与 26 行预算；选中态放大 Overlay 看全图 |
| 图片（继承 ADR-0003） | 纯信息卡片 | Kitty 原生内联 / 受限 ANSI 半块缩略图（等比高度 ≤14 行）；连续多图 1 空行 + caption | 图片内联宽度上限适度放宽（≤96 列且高度 ≤50% 视口）；连续多图 1 空行 + caption |

注：输入附件统一使用 Editor 上方独立 Chip 附件栏（结构化存储，对应 `turn/start` 多模态 `input` 中的 `localImage` 项），紧凑档同样保留 chip 栏。

## 4. 手动固定态（Pin Override）与密度切换

- 每张卡片记录三态：`auto`（跟随当前档位默认）/ `pinned-open`（手动展开）/ `pinned-closed`（手动收起）。
- 用户点击眉栏或快捷键手动切换展开态时写入 `pinned-*`；切换密度档时 `pinned-*` 保持用户选择，`auto` 卡片按新档重算。
- 提供「恢复全部卡片为当前档默认（清除手动固定）」入口。
- 切换入口：Footer 附近可点击的密度指示器（如 `密度: 标准`，点击循环切换）+ `/density` 斜杠命令 + 快捷键；具体快捷键由「全局快捷键总表与 / 命令清单」统一编排去重。

## 5. Plan 卡片与 Footer 状态栏

- **Plan 卡片**：同一 Turn 内收到 `turn/plan/updated` 原地更新同一张卡片，Turn 结束在原位定格，不追加历史快照。步骤样式：`✔ 已完成`（dim 绿）、`▸ 进行中`（accent 加粗高亮）、`○ 待办`（muted）。已完成步骤默认全部保留显示但置灰；仅当已完成数 **>8** 时折叠为 `已折叠 N 个已完成步骤 [展开]`。若收到纯文本 `{type:"plan", text}` Item（Plan mode 提案文本），按 Markdown 文本卡展示，不强行解析为步骤数组。
- **Footer（Editor 下方固定 2 行）**：
  - 第 1 行：`模型 · effort` ｜ `审批/沙箱模式` ｜ `缩短cwd (git分支)`，右端放纯文本样式的可点击密度指示器（如 `密度:标准`，**不带亮底色块**，避免抢夺模型与状态信息的视觉焦点）。
  - 第 2 行：context 用量（默认 `bar` 进度条 + `45.2k/272k · 17% 已用`；可选 `ring` 圆环 `○ ◔ ◑ ◕` 同样带 `已用` 字样）｜ rate limit 摘要（明确带「剩」字，如 `5h 剩 82% · 周剩 64%`，与 context 的「已用」区分）｜ `Plan 2/5 · 当前步骤前 18 字`（无活跃 Plan 隐藏该段）。`context_indicator` 可通过配置切换为 `bar` 或 `ring`，默认 `bar`（1 格圆环象限字符分辨率太低，10 格进度条更易判断余量）。
  - 自适应：宽 <90 列省略次要分隔与非关键桶字段（优先保模型、context、分支、Plan），宽 <60 列压为单行核心项；所有输出 `visibleWidth <= width` 不折行。

## 6. 单卡片交互、全文阅读器与复制

- **展开/收起**：鼠标点击眉栏任意位置切换展开/收起并写入手动固定态；键盘默认焦点在 `Editor`（`Tab` 保留给输入补全），按 `Ctrl+O` 进入卡片选择态后用 `↑`/`k`、`↓`/`j`/`Tab` 移动选中，`Enter`/`Space` 展开收起，`Esc` 或 `Ctrl+O` 退出选卡态回输入框。提供 `/expand-all`、`/collapse-all`、`/reset-pins` 命令与入口（完整键位见 [`keybindings-and-commands.md`](./keybindings-and-commands.md)）。
- **全文查看器（Full-view Overlay）**：眉栏右侧固定 `[全文]` 按钮，打开宽 92%、高 85% 的大 Overlay 阅读器；根组件自切片窗口（因 pi-tui Overlay 内 `ScrollView` 不滚动），支持 `↑`/`↓`/`PgUp`/`PgDn` 滚动、`←`/`→` 横向平移、`m` 切换软换行/单行横滚、`q`/`Esc` 关闭。直接绑定卡片数据源（运行中的命令输出实时追加；超长已落临时文件的输出按窗口读回；diff 渲染完整高亮版本）。关闭弹窗须幂等兼容 `serverRequest/resolved`。
- **复制**：眉栏 `[复制]` 动作复制**纯文本原始内容**（命令输出、patch 原文、Markdown 原文等，不带 ANSI 颜色码），经 pi-tui 剪贴板/OSC 52 机制写入后显示 toast（如 `已复制 1.2 KB 到剪贴板`）。鼠标拖选划词仍由 `TuiAltScreen` 原生处理（click 与 drag 区分）。
- **附件 Chip 栏（Editor 上方固定区域）**：无附件时占 0 行完全收起；有附件时固定 1 行（微暗底色小块 chip，不套大边框，显示文件名与像素尺寸），附件过多或超宽时在行尾折叠为 `+N 个附件`，绝不无限换行挤压输入框。chip 只存结构化附件状态，不往 Editor 插临时路径。
- **审批与请求 Overlay 视觉**：圆角框，审批类边框用琥珀 `amber`（或主题 accent）以提示需要决策；宽度取 `min(84 列, 可用宽 × 92%)` 固定上限居中（避免宽屏下拉成通栏横幅），总高不超过屏高 75%，超高内容在弹窗内部自切片滚动（不叠第二层全文 Overlay）。命令高亮预览块用微暗底色块，决策项采用**纵向选项列表**（快捷键徽标 + 名称 + dim 说明，主批准项高亮，支持 `↑↓` 回车、字母快捷键与点击），底部一行 dim 快捷键提示。具体决策枚举映射、`Esc`/`Ctrl+C` 行为与提问表单规则全部见 [`interaction-approvals-steer.md`](./interaction-approvals-steer.md)。
- **Diff 渲染细节**（继承 Diff 研究结论）：语法高亮 `highlight.js`；行内差异 `jsdiff` `diffWordsWithSpace` 带 `{ timeout: 8 }`；行内强调用 underline 而非深背景；默认悬挂缩进软换行，可切换横向滚动；`render(width)` 返回缓存只读数组且所有行不超宽。

## 7. 性能与渲染约束（继承研究结论）

- 每个卡片组件缓存渲染结果（仅在外部 props/状态或宽度变化时重算），向父容器返回同一数组引用以命中 `Container`/`Box` 缓存。
- 单卡片预览绝不渲染数千行字符串；超长输出走 `OutputAccumulator` 模式（内存滚动尾 + 超阈值临时文件落盘），展开也受最大视觉行预算约束。

## 8. 外观配置、主题格式与运行时切换（定稿）

- **配置文件位置与格式**：`$CODEX_HOME/tui.toml`（默认 `~/.codex/tui.toml`），使用 **TOML**，独立于 Codex 官方 `config.toml`，随 `CODEX_HOME` 环境变量迁移。外观与默认密度配置写在这里。
- **核心配置字段**：

  ```toml
  [appearance]
  theme = "tokyo"              # 内置: tokyo | graphite | ocean，或自定义主题名
  card_style = "framed"        # framed（V1 细边框卡） | rail（V2 左侧色条无框卡）
  context_indicator = "bar"    # bar（进度条） | ring（圆环）
  default_density = "standard" # 启动默认密度: compact | standard | verbose

  [notifications]
  desktop = true               # 桌面通知开关（断连熔断与后台审批提醒，见 reconnect-and-retry.md）
  ```

  自定义快捷键放在顶层 `[keybindings]` 表（键名含 `.` 需加引号，值为键字符串、字符串数组或 `[]` 禁用），具体见 [`keybindings-and-commands.md`](./keybindings-and-commands.md) 第 6 节。

- **内置与自定义主题**：
  - 首版内置三套暗色主题：`tokyo`（TokyoNight 蓝调）、`graphite`（暖炭灰，暖橙 accent）、`ocean`（高对比深海青调）。
  - 自定义主题写在同文件 `[themes.<名称>]` 表下，值为 hex 颜色字符串，只需填写想覆盖的键，未填键继承基础暗色默认。可覆盖的语义色 token 集合：`text`、`dimText`、`muted`、`accent`、`accentSoft`、`green`、`red`、`amber`、`purple`、`cyan`、`border`、`codeBg`、`diffAddBg`、`diffDelBg`。
  - `appearance.theme` 指向不存在的主题或 hex 非法时，回退到 `tokyo` 并在启动时显示一条非致命警告（不阻止 TUI 启动）。
- **运行时切换与持久化**：
  - `/theme`（无参数）：弹出内置 `SelectList` 主题列表，光标移动时实时预览应用主题，Enter 确认后应用并**写回 `tui.toml`**（Esc 取消并恢复原主题）；`/theme <name>` 直接切换并持久化。
  - `/card-style`（别名 `/style`）：在 `framed` 与 `rail` 之间切换并写回 `tui.toml`；`context_indicator` 支持通过配置或斜杠命令（如 `/context-style`）切换并持久化。
  - `/density`（或快捷键）切换密度只作用于**当前会话**（保持手动固定态规则），启动默认密度读 `default_density`，避免临时操作污染配置文件。
- **自定义快捷键配置文件格式**：与全局快捷键总表一起在后续「全局快捷键总表与 / 命令清单」票据中统一编排后并入配置规范（不在此提前冻结）。
