# 调研：Diff/语法高亮与流式 Markdown 渲染工程方案

- 对应票据：[#4 调研：Diff/语法高亮与流式 Markdown 渲染工程方案](https://github.com/CrazyTomatoOo/codex-cli/issues/4)（Wayfinder 地图 [#1](https://github.com/CrazyTomatoOo/codex-cli/issues/1)，解锁原型票据 [#8](https://github.com/CrazyTomatoOo/codex-cli/issues/8)）。
- 关联 ADR：[`docs/adr/0001-codex-app-server-backend.md`](../adr/0001-codex-app-server-backend.md)（stdio JSON-RPC 对接 `codex app-server`，流式 delta 直接到达）、[`docs/adr/0002-tui-alt-screen-renderer.md`](../adr/0002-tui-alt-screen-renderer.md)（`pi-tui` `TuiAltScreen` 全屏 + 独立 `ScrollView` 时间线 + 固定底部输入区）。
- 调研日期：2026-12-30。
- 源码锚点：`earendil-works/pi` tag `v1.12.0`，commit [`145f6b3a1f9239e82e587ad60a17290227ae1b55`](https://github.com/earendil-works/pi/tree/145f6b3a1f9239e82e587ad60a17290227ae1b55)（与 npm `@earendil-works/pi-tui@1.12.0`、`@earendil-works/pi-coding-agent@1.12.0` 对应）。
- 关键依赖版本（上游 `package.json` 锁定值）：`marked` `18.0.11`、`marked-cjk-friendly` `0.1.2`、`highlight.js` `10.7.3`、`diff` `8.0.4`（pi-coding-agent 侧）；`pi-tui` 自身**不**依赖 `highlight.js` 或 `diff`，它把代码高亮作为 `MarkdownTheme.highlightCode` 回调注入。
- 实测环境：macOS arm64（Apple M4 Pro），Node `v24.21.0`；pi-tui `engines` 要求 Node `>=22.19.0`。本文所有性能数字均为该机器上的实测均值（脚本见文末附录，在 `/tmp` 临时目录运行，未进入仓库）。

> 链接约定：下文源码链接均使用上述 commit SHA 的 GitHub 永久链接与精确行号。`tui/` 指 `packages/tui/src/`，`agent/` 指 `packages/coding-agent/src/`。

---

## 0. 结论与选型速览

| 主题 | 明确选型 / 做法 | 核心理由（均已源码或实测核实） |
| --- | --- | --- |
| 流式 Markdown | 直接使用 pi-tui 内置 `Markdown`，**同一实例复用 + `setText(累积全文)` + `ui.requestRender()`**；主题/明暗变化才调 `invalidate()` | 1.12.0 已内置三层缓存（整帧结果、按块 `RenderedBlock`、跨块 inline 词法复用 `lexReusingInline`）+ `trimPartialClosingFences` 防代码块闪烁；非流式块不会重复高亮或换行 |
| 流式防闪与重绘 | `TuiAltScreen` 默认渲染路径：行级字符串 diff + 每次写入包 `CSI ?2026h … ?2026l`（synchronized output） | `TuiAltScreen.doRender()` 无条件以 `2026h`/`2026l` 包住整帧写入；未变化行完全不写；实测未变帧只输出约 22 字节、耗时约 0.09ms；自适应帧间隔 16–100ms（`2 × 最近5次内容帧中位耗时`） |
| 代码语法高亮 | **highlight.js 10.7.3**（`highlight.js/lib/core` + 按需注册常用语法子集），直接复用 pi-coding-agent 导出的 `highlightCode` 或自写同构 ANSI 渲染器；**显式语言，不做 `highlightAuto`**；主题用 `Theme.fg` token 映射（`39m` 前景重置） | pi 官方路线。hljs 500 行代码全块重高亮均值仅 2.87ms（pi `Markdown` 整帧含高亮/换行/补宽为 5.71ms），而 Shiki 3.20（oniguruma 与 JS regex 引擎）在 500 行上分别为 28.8ms / 35.1ms，冷启动初始化也更高，流式场景明显超标 |
| 代码高亮缓存 | 已闭合代码块依赖 `Markdown` 自带 `highlightedCode` 块缓存即可；超长代码块（>500 行）在自定义组件中采用“稳定行缓存 + 末尾有限窗口重算”并限速 | 活跃代码块在流式期间 `token.raw` 每次都变，会每帧整块重高亮（实测 100 行块 200 次分块共触发 208 次高亮）；多行注释/模板字符串跨行，不能简单逐行独立高亮 |
| Diff 计算与高亮 | **jsdiff (`diff`) `^8.0.4`**：行级 `diffLines`/`structuredPatch` 生成变更，hunk 内用 **`diffWordsWithSpace`**（必要时 `diffArrays` 词法 token）做行内差异，**必须传 `{ timeout: 8 }`（ms）兜底**；解析渲染用**自写容错 unified-diff 行扫描器**（完整快照可用 `parsePatch`） | `diff` 已是上游依赖，CJS/ESM 零原生依赖。`parsePatch` 对未达声明行数的流式尾部 hunk 直接抛异常；`diffChars` 对代码产生碎裂片段且在大块上可卡死（实测 1000 行块超 70s 未返回，`timeout` 参数可稳定截断） |
| Diff 视觉方案 | 双列行号槽 + `+`/`-` 标记 + 行级浅色背景 + **行内 `underline`/`bold` 强调**（保留语法前景色）；hunk 级折叠与未变更上下文折叠（默认 3–4 行上下文） | 行内强背景色块会把语法前景对比度压到 2.8–3.3（不达标）；行背景按 `lineAmt=0.08`（dark）/ `0.05`（light）OKLCH 混色时语法色最低对比度为 **5.68 / 4.59**，满足 WCAG AA。`256color` 模式下增/删背景量化到同一调色板索引（dark 都是 `235`），须退化为彩色前景 + 下划线 |
| 行宽与 ANSI 安全 | 自定义组件 `render(width): readonly string[]` 必须自行保证 `visibleWidth(line) <= width` 且返回缓存只读数组。软换行用 `wrapTextWithAnsi`，横向滚动用 `sliceByColumn(line, offset, w, /* strict */ true)`，省略截断用 `truncateToWidth` | 三者在 1.12.0 均处理 ANSI/grapheme/宽字符；但 `sliceByColumn` `strict=false` 可超宽 1 列，`strict=true` 可少 1 列（需按 `visibleWidth` 右补齐）；`wrapTextWithAnsi` 在 `width=1` 遇 CJK 会产生 2 宽行和空行（避免内容宽度 < 2） |
| 工具输出（`commandExecution`） | 自包含卡片组件（或 `Container` 子类）：折叠态固定行预算（如 head 5–10 行或 tail 20 视觉行）+ 省略提示；`Ctrl+O`/快捷键全局切换与 `MouseRegion` 点击切换 `expanded`；数据层用 `OutputAccumulator` 式滚动缓冲 + 超阈值临时文件落盘 | `pi-coding-agent` 的 `OutputAccumulator` 在内存只保留尾部约 `2 × maxBytes` 滚动缓冲，超限后流式写入临时文件，查看全文再按 offset 读回；`truncateToVisualLines` 每次全量换行，50,000 行时单次 25.4ms，须先做行数/字节预截断再换行 |
| 时间线与容器开销 | `ScrollView`（单 child）内放轻量 `Container`（或 `VStack` 列表）；控制嵌套层级，叶子组件缓存返回同一数组引用；`setExpanded` 时只替换子节点并调用 `ui.requestRender()` | `Container`/`Box` 已有基于 `ChildLines` 引用与 `joined` 记忆化的复用。实测 1000 张 20 行卡片（约 2 万行）向底部卡片流式更新，`TuiAltScreen` 整帧（含 layout/合成/行 diff）均值约 0.18ms；纯滚动（`requestViewRender`）复用上帧输出，复杂度 O(viewport) |

---

## 1. 流式 Markdown

### 1.1 `Markdown` 组件缓存结构与失效语义

源码：[`packages/tui/src/components/markdown.ts`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/tui/src/components/markdown.ts#L404-L542)。

`Markdown`（`implements Component`）持有 5 类缓存：

| 字段 | 缓存键 / 结构 | 生命周期与清理条件 | 作用 |
| --- | --- | --- | --- |
| `cachedText` / `cachedWidth` / `cachedLines` | 键为 `(this.text, width)` | 相同 `(text, width)` 直接返回**同一个** `readonly string[]`；`setText()`、`invalidate()` 清空 | 整帧缓存：完全无变化的重绘（如同行其他卡片状态刷新）0 重算 |
| `cachedTokens` | `WeakRef<{ source: normalizedText, tokens: TokensList }>` | 仅当 `normalizedText`（先过 `options.transform`，再把 `\t` 替换为 3 空格）相等时命中；**`invalidate()` 不清它** | token 树只依赖源码，主题切换、宽度变化时不必重新 lex（注释说明 token 树约为源码体积 10 倍，故用 `WeakRef` 防长 transcript 常驻内存） |
| `lexedBlocks` | `WeakRef<Map<string /* block.raw */, Token>>` | 每次实际 lex 后重建；`invalidate()` 不清 | `lexReusingInline` 复用未变顶层块的 **inline tokens** |
| `blocks` | `WeakRef<Map<string /* token.raw */, RenderedBlock>>` | **每次非整帧命中的 `render()` 都新建 Map**，只放入本次用到的块（自动丢弃流式中间版本）；`invalidate()` 将其置 `undefined` | 按块缓存 `lines`（已样式化、已换行、已补宽）和 `highlightedCode`（Map） |
| `RenderedBlock` 字段 | `width`、`nextTokenType`、`lines`、`highlightedCode` | 复用条件：`token.raw` 相同 **且** `block.width === width` **且** `block.nextTokenType === nextTokenType`；`highlightedCode` Map 随块走，宽度和间距变化仍复用 | 代码高亮缓存键为 `` `${token.lang ?? ""}\0${token.text}` ``（`markdown.ts:746`），主题 `highlightCode` 的返回值在 `invalidate()` 前一直被复用（`markdown.ts:360` 注释） |

**`setText(text)` vs `invalidate()` 的精确差异**（[`markdown.ts:448-464`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/tui/src/components/markdown.ts#L448-L464)）：

- `setText(text)`：设置新文本并调用 `clearRenderCache()`（仅清 `cachedText/Width/Lines`）。下一次 `render(width)` 会重新走块级 lex 和块渲染循环，但**未变化的块**通过 `lexedBlocks`（省 inline 词法）和 `blocks`（省样式化/换行/代码高亮）命中缓存。
- `invalidate()`：调用 `clearRenderCache()`，并额外清空 `this.blocks = undefined` 和 `this.defaultStylePrefix = undefined`。**保留** `cachedTokens` 和 `lexedBlocks`（因为 lex 结果不随主题变），从而强制所有块重新样式化、重新换行、重新执行 `highlightCode`。
- 上游测试 `highlights a code block once across streamed text and resizes, and again after invalidate` 明确断言：闭合代码块后流式追加后续段落、改变宽度渲染，都不会再次调用 `highlightCode`；调用 `invalidate()` 后才再次调用（[`test/markdown.test.ts:84-96`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/tui/test/markdown.test.ts#L84-L96)）。该机制自 pi-tui 1.5.0 引入（PR #10971，见 [`CHANGELOG.md`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/tui/CHANGELOG.md#L145)）。

#### 哪些情况下会整段重解析（lex）

只要 `text` 变了（流式中每个 delta 都会变），**块级扫描（block pass）一定对全文重跑**（`lexer.blockTokens(...)`），这是刻意设计：流式追加可能改变块边界（如未闭合 fence 内新起一行、表格分隔行补齐、引用式链接定义）。省掉的是 **inline pass**（marked 中最耗时的部分）。`lexReusingInline`（[`markdown.ts:267-296`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/tui/src/components/markdown.ts#L267-L296)）在以下任一条件满足时**不复用** inline 结果、回退全量 inline 解析：

1. 全文 `tokens.links` 非空（即文档任何地方出现 `[ref]: url` 引用式链接定义——因为任意块的 inline 文本都可能引用后文定义的链接）；
2. 前一个块留下了未闭合的 inline 状态（`lexer.state.inLink` 或 `lexer.state.inRawBlock`，如未闭合 `<a>` / `<pre>` 标签）；
3. 是最后一个顶层块（`isLast`，**永不复用也永不写入 `lexedBlocks`**，因为随后 `trimPartialClosingFences` 会原地改写最后一个 code token 的 `text`）；
4. 块 `raw` 变了（正常流式场景即最后一个块）。
5. 另外，`MarkdownOptions.transform(markdown, availableWidth)` 在每次非整帧缓存命中的 `render()` 都会先执行（`markdown.ts:474`），若扩展 transformer 很重需自行 memoize。

`setText` 路径的复杂度因此是 **O(全文 block pass + 末尾变化块的 inline pass + 样式/换行 + 尾部块代码高亮)**。pi-tui CHANGELOG 记录该优化（含 LaTeX 块起始检测不再每段重扫剩余全文）使 50KB 增长消息的单帧渲染快约 2.5 倍（[`CHANGELOG.md:47`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/tui/CHANGELOG.md#L47)）。

### 1.2 pi-coding-agent 的流式消息组织（可直接照搬的模式）

`AssistantMessageComponent`（[`assistant-message.ts`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/coding-agent/src/modes/interactive/components/assistant-message.ts#L18-L174)）的关键做法：

1. **组件插槽（slot）按位置复用**：`markdownSlots` 记录上一次 update 的 `{ kind: "text" | "thinking", markdown }`。每次 `updateContent(message, isStreaming)` 虽然 `this.contentContainer.clear()` 后重新按 `message.content` 顺序 `addChild`（Spacer 惰性插入避免空间距），但同位置的 `Markdown` 实例被复用，仅调用 `markdown.setText(text)`，从而完整保留 `Markdown` 内部的 WeakRef 块/词法缓存。
2. **`.trim()` 细节**：文本内容先判断 `content.text.trim()` 非空，再传入 `setText(content.text.trim())`（`assistant-message.ts:155-158`）。这在代码块内无影响，但在段落行尾会去掉尾随两空格（hard break 标记）——经实测 pi 的 Markdown 换行行为对此不敏感（见 1.3）。
3. **`transform` 与流式标记**：通过 `options.transform = createMarkdownTransform(...)` 把扩展的 `MarkdownTransformer` 串成 `string -> string`，每次执行时读取 `isStreaming()`（`() => this.isStreaming`），因此流式结束变为 `false` 后，下一次同一组件的 transform 就能看到新状态（[`markdown-transform.ts:4-36`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/coding-agent/src/modes/interactive/components/markdown-transform.ts#L4-L36)）。transformer 抛异常会被捕获并跳过该 transformer。
4. **`invalidate()` 覆写**：`super.invalidate()`（级联到所有子组件）后用 `lastMessage` 再跑一次 `updateContent`，保证主题变化后卡片内非 Markdown 的样式也刷新。
5. **OSC 133 语义区标记**：无工具调用的助手消息在 `render()` 输出首尾行加 `\x1b]133;A\x07` / `\x1b]133;B\x07\x1b]133;C\x07`（`assistant-message.ts:15-17, 107-121`），用于终端/渲染器“跳到上一条提示”导航；`TuiAltScreen` 在绘制前会剥离这些前缀（`layout.ts:345`、`tui-alt-screen.ts:1718`），所以自定义卡片若加 OSC 133 也不会占用列宽。缓存时注意：不要原地修改 `super.render()` 返回的数组（`Container.render()` 返回共享缓存数组），上游做法是先 `const zoned = [...lines]` 拷贝再缓存到 `zoneLines`。
6. **触发帧渲染的位置在调用方**：`interactive-mode.ts` 收到 `message_update` 事件时执行 `this.streamingComponent.updateContent(this.streamingMessage, true)` 并显式调用 `this.ui.requestRender()`（[`interactive-mode.ts:3790-3822`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L3790-L3822)）。`Markdown.setText` 自身**不会**调度重绘——这一点在自建组件时必须牢记。

映射到本项目（`codex app-server` 后端）：收到 `item/agentMessage/delta` 时追加到当前 Item 的字符串缓冲，调用对应 `Markdown` 实例的 `setText`（保留未 `trim` 原文也可）并 `ui.requestRender()`；`item/reasoning/summaryTextDelta` 同理映射到推理摘要的折叠/展开 `Markdown`。不要把累积 Markdown 按正则切分成多个 `Markdown` 实例来“增量渲染”——代码 fence 跨段、引用链接定义全局生效、列表/表格跨块都会因此被切断，反而破坏上游缓存键。

### 1.3 未完成代码块、表格、行尾两空格 hard break 的实测行为

除源码阅读外，我们用 npm `@earendil-works/pi-tui@1.12.0` 直接实例化 `Markdown` 跑了边界前缀测试（`paddingX=0, paddingY=0`，`render(60/80)`，去 ANSI 后打印）：

#### 代码块与部分闭合 fence

- **未闭合代码块**：`"```ts\nconst x = 1;"` 输出 3 行：`["```ts", "  const x = 1;", "```"]`。原因：`renderToken` 的 `case "code"` 总是先画 ```` ```lang ```` 顶栏、代码行（有 `highlightCode` 则调用之，否则用 `theme.codeBlock`）、最后**总是画一个 ```` ``` ```` 闭合栏**（[`markdown.ts:742-767`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/tui/src/components/markdown.ts#L742-L767)）。所以代码块在流式时**始终有一个视觉闭合底线**，不会“敞口”。
- **部分闭合 fence 防闪烁**（`trimPartialClosingFences`，[`markdown.ts:184-207`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/tui/src/components/markdown.ts#L184-L207)）：marked 会把代码块末尾不完整的反引号行（如 1 或 2 个 `` ` ``）当成代码内容放进 `token.text`，等第 3 个 `` ` `` 到达时 `token.text` 突然少一行，造成代码块瞬间收缩闪烁。pi 的处理是：当最后一个 token（含递归进入最后一个 list item / blockquote）为 `code` 且原始 `raw` 最后一行长度小于起始 fence marker 长度、且全部是同一 fence 字符时，把这部分从 `token.text` 裁掉。
  - 实测 `"```ts\nconst x = 1;\n`"`、`...\n``"`、`...\n```"` 三者渲染行数完全相同，均为 `["```ts", "  const x = 1;", "```"]`。
  - 注意该裁剪只在 `setText` 导致重新 lex 时执行一次（在 `trimPartialClosingFences(tokens)` 之后 token 树被 `cachedTokens` 缓存，不会在每次 `render()` 重复裁）。

#### 行尾两空格 hard break 与软换行

- `renderInlineTokens` 中：`br` token 输出 `"\n"`（[`markdown.ts:963-965`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/tui/src/components/markdown.ts#L963-L965)）；普通 `text` token 走 `applyTextWithNewlines`（`text.split("\n").map(applyText).join("\n")`，[`markdown.ts:883-886`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/tui/src/components/markdown.ts#L883-L886)）。随后 `renderBlock` 对每个返回行调用 `wrapTextWithAnsi`（内部按 `\n` 逐行处理，`utils.ts:1044`）。
- **结论**：pi-tui `Markdown` 把段落内的**软换行（单个 `\n`）和 hard break（行尾两空格 + `\n`）都渲染成真实换行**（即按 CommonMark 看软换行本可合并为空格，这里保留源文本行结构）。
- 实测：`"hello  "` → `["hello"]`；`"hello  \nworld"` → `["hello", "world"]`；`"hello\nworld"` → `["hello", "world"]`；`"hello  \n"` → `["hello"]`。尾随两空格在末尾时尚未形成 `br`，被 marked 规范化/trim 掉，不会留下可见空格或额外空行；等 `\n` 到达后行数保持不变。**因此 hard break 在流式中不会引起高度跳变。**

#### 表格（`renderTable`）

源码：[`markdown.ts:1096-1268`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/tui/src/components/markdown.ts#L1096-L1268)。GFM 表格必须出现合法分隔行（`TABLE_DELIMITER_ROW_REGEX`，如 `|---|---|`）才被 marked 识别为 `table`。实测序列：

| 输入前缀 | 渲染结果（`width=60`） | 视觉影响 |
| --- | --- | --- |
| `\| Col A \| Col B \|`（分隔行未到） | 1 行普通段落文本 `\| Col A \| Col B \|` | 短暂显示原始管道文本 |
| 追加 `\| --- \|`（分隔行不完整） | 2 行原文本 | 仍是普通段落 |
| 追加至 `\| --- \| --- \|` 完整 | 4 行盒线表格（顶框、表头、分隔线、底框） | **一次性从 2 行段落切换为 4 行表格**（结构跃迁，仅在表格所在块内发生，下方内容上移） |
| 追加不完整行 `\n\| 1 \| a` | 5 行（已解析出第 1 行数据） | 不完整行无需等结尾 `|` 就会被并入表格 |
| 第 2 列继续追加到更长文本 | 仍为 5 行，但列宽从 `Col B` 的 5 宽增长到 29 宽，边框横向重排 | **列宽抖动**：`naturalWidths` 随单元格文本实时增长，超宽后再按 `minWordWidths`（最长单词宽，封顶 30）比例压缩列宽并软换行单元格 |

其他表格护栏：边框开销为 `3 * numCols + 1`；若 `availableWidth - borderOverhead < numCols`（太窄放不下表格），回退为按宽度软换行的原始 Markdown 文本；宽度可容下时所有行（含单元格多行软换行）均补齐列宽、严格 `<= width`。

**降低表格抖动的可选做法**（优先级从简到繁）：
1. 接受它（表格属于最后一个块时只局部重绘；`TuiAltScreen` 按行 diff，且 `CSI 2026` 原子提交，不会有撕裂/半帧闪烁，只是表格内容本身在重新排版）。通常**最划算**。
2. 若原型阶段对表格抖动敏感，可给最后一个块自定义包装组件：当检测到末尾正在流式的表格（最后块为 `table` 且处于 `isStreaming`），列宽只在“行数变化或行尾 `|`/换行到达”时重算，行间字符流只更新单元格内可见文本并截断到既有列宽。这需要绕开内置 `renderTable`，成本较高，**建议先不做**。

#### 其他与流式相关的内建保护

- **HTML 注释隐藏**：`removeHtmlCommentBlocks` / `stripHtmlComments`（`markdown.ts:209-237`）用非贪婪正则 `<!--[\s\S]*?(?:-->|$)` 匹配未闭合注释到文末，流式中的未闭合 HTML 注释不会显示为乱码；纯注释块连同相邻多余空行一起删除（PR #11710）。
- **未闭合 LaTeX**：自定义 marked 扩展（`latex` / `latexBlock`）支持 `pending: true` 状态；未闭合且像公式时才挂起，遇到表格起始行（`containsTableStart`）则停止吞并（避免 `$` 后文里的表格被吃掉，issue #11159）。未完成的 pending 公式回退渲染 `raw` 原文；闭合公式若 2D Unicode 排版超宽也回退 `raw`（`markdown.ts:723-740`）。
- **代码高亮语言不明确时的兜底**：见第 2 节——pi 不做自动语言猜测。
- **CJK 排版**：`marked-cjk-friendly` 处理 CJK 标点旁 `**粗体**`/`_斜体_`；裸 URL 遇到 CJK 标点截断（`MarkdownTokenizer.url`）；严格删除线正则避免单个 `~` 误判（`markdown.ts:8-35`）。

### 1.4 `TuiAltScreen` 差量渲染、CSI 2026 与帧调度触发条件

#### 渲染循环与节流（`TuiBase` / `TUI`）

源码：[`tui.ts:1396-1495`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/tui/src/tui.ts#L1396-L1495)。

- `requestRender(force = false)`：
  - `force = false`：设置 `contentChanged = true` 并调用 `requestFrame()`（若 `renderRequested` 已为 true 则直接返回——多个 delta 在同一 tick 合并为一次排程）；`requestFrame` 用 `process.nextTick(() => this.scheduleRender())` 排入定时器。
  - `force = true`：`resetRenderState()` 并 `requestImmediateRender()`（同样 `process.nextTick` 执行 `renderFrame()`，且会取消已排队的节流 timer，**用于用户按键抢占内容节流**）。
- **自适应内容帧间隔**（`tui.ts:861-866, 1436-1451`）：
  - 常量：`MIN_RENDER_INTERVAL_MS = 16`、`MAX_RENDER_INTERVAL_MS = 100`、`FRAME_COST_SAMPLES = 5`。
  - 每帧记录 `doRender()` 实测耗时（仅统计 `contentChanged` 为 true 的内容帧），取最近最多 5 次内容帧耗时排序后的中位数，乘以 2，clamp 到 `[16, 100]` ms。即渲染越慢帧间隔自动拉长，给高亮/换行留足 CPU。
- **纯视图变化（如滚动位置变化）**：`requestViewRender()`（protected）设置 `viewChangeRequested = true`，直接使用 16ms 最小间隔（不等较长的内容帧间隔），并在 `doRender` 时 `contentChanged` 为 false——`TuiAltScreen` 会把上一帧的 `renderCache` 传给 `renderLayoutFrame(root, width, height, requestViewRender, reusableOutput)` 复用全部组件 `render()` 输出（[`tui-alt-screen.ts:1705-1716`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/tui/src/tui-alt-screen.ts#L1705-L1716)）。
- `renderNow(force = false)` 立即同步渲染一帧（用于启动、resize 后等即时场景）。

#### `TuiAltScreen.doRender()` 的行级差量与 CSI 2026

源码：[`tui-alt-screen.ts:1705-1814`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/tui/src/tui-alt-screen.ts#L1705-L1814)。

1. 每帧以终端固定宽高构造屏幕数组：`height = this.terminal.rows`，`width = this.terminal.columns`。流程为 `renderLayoutFrame` → 搜索高亮（如有）→ 滚到底部提示浮层 → overlays 合成 → 超出高度时截尾 `screen.slice(screen.length - height)` → 选区反白 → flash 提示合成。
2. `applyLineResets`（`tui.ts:1865-1871`）给每个非图片行追加 `SEGMENT_RESET = "\x1b[0m\x1b]8;;\x07"`（清样式 + 关闭可能未闭合的 OSC 8 超链接），并确保不泄漏光标占位符；随后对任何 `visibleWidth(line) > width` 的行做最后兜底 `sliceByColumn(line, 0, width, true)`（`tui-alt-screen.ts:1727-1730`）。**注意这是最终安全网，不是让组件随意超宽的许可**（超宽行在 `HStack`/`measureWidth`/鼠标命中计算中仍会出问题）。
3. **差量判定**：
   - `fullRedraw = previousScreen.length === 0 || previousScreenWidth !== width || previousScreenHeight !== height`（首帧或终端尺寸变化）。
   - 非全量时逐行比较字符串：`changedRows = screen.map((line, row) => line !== this.previousScreen[row])`。
   - 图片协议（Kitty/iTerm2）涉及锚点行或图片占位行变化时触发 `imagesNeedRedraw` 走图片清理/重放分支。
4. **CSI 2026 synchronized output 触发条件**：在 `TuiAltScreen` 中**无条件开启**——`let buffer = BEGIN_SYNCHRONIZED_OUTPUT`（`\x1b[?2026h`），结尾 `buffer += END_SYNCHRONIZED_OUTPUT`（`\x1b[?2026l`），最后**单次 `this.terminal.write(buffer)`** 写入。不依赖终端能力探测门控（不支持 2026 的终端会按 DEC 私有模式规范忽略未知 mode 设置序列）。
5. **写入内容**：非全量且无图片变化时，仅对 `changedRows[row]` 为 true 的行追加 `\x1b[${row + 1};1H\x1b[2K${line}`（移动到行首 + 擦除整行 EL2 + 写入新行内容）。全量时额外加 `\x1b[2J`（清屏，Kitty 下若只删 placement 可免 ED2 保图片数据）。
   - **为什么这样不会闪烁**：差量只重画屏幕坐标（row 1..height）内变化的行，不滚屏、不清整屏（非全量时）；内容追加时若滚动跟随底部，上方已固定的历史行在 `screen[row]` 坐标上保持不变，只有底部若干行变化；整帧被包在一次 `write()` 的 `2026h..2026l` 中，支持同步输出的终端会等整块缓冲原子呈现。
   - **实测数据**（FakeTerminal 120×40，300 张工具卡）：未变内容连续 `renderNow()` 平均每帧 0.091ms、每次写入仅 22 字节（`\x1b[?2026h` + `\x1b[?2026l` + `\x1b[?25l` 光标隐藏等控制序列）；修改底部一张 10 行卡片时平均每帧约 0.107ms、每次写入约 1672 字节（只写变化的几行）。
6. **对比 `TuiMainScreen`**（本项目 ADR 0002 不采用，仅作理解参考）：`tui-main-screen.ts` 同样使用 `2026h`/`2026l`（[`tui-main-screen.ts:374,397,499,531,555,668`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/tui/src/tui-main-screen.ts#L553-L668)），但它模拟终端 scrollback，全量/宽度变化时用 `fullRender` 重写整个缓冲，局部更新从首个变化行写到末尾；并用 `BoundedTerminalWriter` 按 `MAX_RENDER_WRITE_CHARS = 1024 * 1024`（1 MiB）分块写入。`TuiAltScreen` 每帧输出大小恒受 `rows × width` 上界约束，天然更适合固定布局 + 长滚动历史。

#### 流式 Markdown 无闪烁工程清单（针对本项目）

1. 时间线放进 `ScrollView`（`follow: "end"`, `primary: true`）的单一子组件（`VStack` 或 `Container`），外层根用 `VStack`（transcript `grow: 1, basis: 0` + 底部固定 dock `basis: "auto", grow: 0`），通过 `ui.setLayoutRoot(root)` 挂载（参考上游 `chat-viewport.ts`，[`chat-viewport.ts:22-46`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/coding-agent/src/modes/interactive/chat-viewport.ts#L22-L46)）。
2. 助手消息流式 delta 到达：只更新对应 slot 的 `Markdown.setText` + `ui.requestRender()`（普通调用，不要每个 delta 都 `force=true` 或 `renderNow()`）。pi-tui 的 16ms 最小间隔与自适应节流会自然合帧；底层 socket/stdio 高频 delta（如每秒 100+ 次）也会被合并到 ≤60fps。
3. **不要在每次 delta 调 `ui.invalidate()` / `markdown.invalidate()`**：那会清空 `blocks` 和 `highlightedCode`，把所有历史代码块重新高亮并重换行。只有主题切换、明暗外观切换或语法包异步加载完成这类全局视觉变化才调一次（上游在 `onThemeChange` 和 `loadAllHighlightLanguages().then(...)` 中各调一次 `this.ui.invalidate(); this.ui.requestRender()`，见 [`interactive-mode.ts:1163-1167, 1293-1297`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L1293-L1297)）。
4. 若某个组件的 `render(width)` 非幂等或依赖 `isStreaming` 变化但字符串未变，主动调用该组件的 `invalidate()`（或自身清理宽度缓存）再 `ui.requestRender()`。
5. 自定义组件若覆写 `render` 对 `super.render()` 结果做加工，必须 `[...lines]` 拷贝后再改，绝不原地改共享只读数组。

---

## 2. 代码语法高亮

### 2.1 pi-tui 与 pi-coding-agent 实际用什么库

- **pi-tui `Markdown` 本身不含任何语法高亮库**。它的 `package.json` 依赖只有 `get-east-asian-width`、`marked`、`marked-cjk-friendly`（[`package.json:54-58`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/tui/package.json#L54-L58)）。高亮完全通过可选回调 `MarkdownTheme.highlightCode?: (code: string, lang?: string) => string[]` 注入（[`markdown.ts:360-363`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/tui/src/components/markdown.ts#L360-L363)）。不注入时退化为 `code.split("\n").map(line => theme.codeBlock(line))`。
- **pi-coding-agent 使用 `highlight.js` `10.7.3`**（`package.json` 锁 `10.7.3`）。`getMarkdownTheme()` 把 `highlightCode` 接给 `Markdown`（[`theme.ts:1066-1084`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/coding-agent/src/modes/interactive/theme/theme.ts#L1066-L1084)）。
  - 源码实现位于 [`src/utils/syntax-highlight.ts`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/coding-agent/src/utils/syntax-highlight.ts#L1-L227)。注意它是**直接用 `highlight.js/lib/core.js` 拿 HTML 字符串（`.value`），再自写 HTML `<span>` 解析器转成 ANSI**，而不是调用 `cli-highlight` 库（源码里几处注释还残留 “cli-highlight” 字样，属于历史命名，实际并无此依赖）。`pi-coding-agent` 的 `package.json` 里也没有 `cli-highlight` 依赖。
  - ** eager 语法 21 个**（`python, java, go, javascript, json, cpp, typescript, php, ruby, c, csharp, nix, bash, rust, scala, kotlin, swift, dart, groovy, perl, lua`）在模块加载时静态 import 并 `registerLanguage`（`syntax-highlight.ts:25-51`）。其余语言通过 `loadAllHighlightLanguages()` 延迟动态 `import("highlight.js/lib/index.js")` 全量注册，返回共享 Promise；上游在交互 UI 初始化后用 `void loadAllHighlightLanguages().then(() => { this.ui.invalidate(); this.ui.requestRender(); })` 补齐全部 192+ 语言（`interactive-mode.ts:1293-1297`），并因此失效一次缓存以重高亮新支持的语法。
  - `getHighlightLanguageCount()` 返回 `hljs.listLanguages().length`，供 `CodeHighlighter` 缓存键感知“延迟语法加载完成”事件。

### 2.2 高亮 HTML → ANSI 的作用域与主题映射

链路：`hljs.highlight(code, { language, ignoreIllegals: true }).value` 得到形如 `<span class="hljs-keyword">const</span>` 的 HTML 字符串，然后：

1. **`renderHighlightedHtml(html, theme)`**（[`syntax-highlight.ts:148-205`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/coding-agent/src/utils/syntax-highlight.ts#L148-L205)）：
   - 维护一个 scope 栈 `scopes: Array<string | undefined>`，遇到 `<span class="hljs-xxx">` push，遇 `</span>` pop，并用 `decodeHtmlEntityAt` 解码 HTML 实体（`&lt;`、`&amp;` 等）。
   - 每次 flush 一段纯文本时取 `getActiveFormatter`：从栈顶向下找第一个有映射的 scope；scope 名称匹配顺序为**精确名 → `.` 前前缀（如 `title.function` → `title`）→ `-` 前前缀**（`getScopeFormatter`，`syntax-highlight.ts:101-124`）；都找不到则用 `theme.default`。
   - 对 buffer 按 `\n` 拆分后**逐行调用 formatter**（空行不加色），所以产出的每一行都是独立闭合了前景色的完整行——跨行多行字符串/注释的每一段也各自带颜色码，行内拼接不会串色到相邻文本。
2. **scope → 主题色 token 映射**（`buildCliHighlightTheme`，[`theme.ts:892-922`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/coding-agent/src/modes/interactive/theme/theme.ts#L892-L922)）：

| hljs scope | 主题 token | dark 解析示例 | light 解析示例 |
| --- | --- | --- | --- |
| `default` | `text` | `okhsl(234 3% 89%)` → `#dee0e1` | 浅色主题文本色 |
| `keyword`, `name` | `syntaxKeyword` | `blue`（`#69add0`） | `blue`（`#2f7899`） |
| `built_in`, `class`, `type` | `syntaxType` | `violet`（`#a798d7`） | `violet`（`#7459b4`） |
| `literal`, `number` | `syntaxNumber` | `green`（`#68b78d`） | `green` |
| `regexp`, `string` | `syntaxString` | `okhsl(52 67% 67%)`（`#de8d5a`） | `okhsl(52 84% 46%)` |
| `subst` | `text` | 正文色 | 正文色 |
| `comment`, `doctag` | `syntaxComment` | `muted`（`#9da5a9`） | `muted` |
| `meta` | `muted` | 弱化灰 | 弱化灰 |
| `function`, `title` | `syntaxFunction` | `yellow`（`#cd9a22`） | `yellow`（`#8f6802`） |
| `attr`, `variable`, `params` | `syntaxVariable` | 青蓝（`#5db3ba`） | 青蓝（`#287a81`） |
| `tag` | `syntaxPunctuation` | `muted` | `muted` |
| `operator`, `punctuation` | `syntaxOperator` / `syntaxPunctuation` | `muted` | `muted` |
| `emphasis` / `strong` / `link` | `italic` / `bold` / `underline` | 文本属性 | 文本属性 |
| `addition` / `deletion` | `toolDiffAdded` / `toolDiffRemoved` | diff 绿/红 | diff 绿/红 |

   - `default`、`subst` 若返回 `t.fg("text", s)` 会给普通文本也包上颜色；想节省 ANSI 字节也可让默认文本直接返回原样（`undefined` scope 不 formatter 即原样输出），两种做法视觉等价。
3. **颜色到 ANSI 的转换与重置纪律**（`colors.ts` + `theme.ts`）：
   - `parseColor` 支持 `#hex`、数字索引、`oklch(...)` 和 `okhsl(...)`；`mixColors(a, b, t)` 默认在 OKLCH 空间插值并做 sRGB gamut 裁剪（`colors.ts:190-257`）。
   - `foregroundAnsi(color, mode)` / `backgroundAnsi(color, mode)`：`TerminalColorMode` 是 `"truecolor" | "256color"`（**注意字面量是 `"256color"`**，`colors.ts:25`）。`truecolor` 生成 `38;2;r;g;bm` / `48;2;r;g;bm`；`256color` 经 `rgbToAnsi256` 在 6×6×6 立方体与灰阶 ramp 中找最近色生成 `38;5;N` / `48;5;N`（`colors.ts:279-315`）。
   - `Theme` 构造函数把所有 token 的 fg/bg ANSI 码预算进 `Map`，运行期 `theme.fg(token, text)` 只是 `prefix + text + "\x1b[39m"`（dim token 额外加 `\x1b[2m` / 关闭 `\x1b[22m`）（[`theme.ts:191-243, 297-312`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/coding-agent/src/modes/interactive/theme/theme.ts#L191-L312)）。
   - **关键好处：统一用 `\x1b[39m`（仅重置前景）而不是 `\x1b[0m`（重置全部属性）**。因此在 Diff 行背景色或 Box 背景色内部嵌入语法高亮文本时，行背景不会被 `0m` 中途洗掉，一行结束后还会由 `TuiAltScreen` 的 `SEGMENT_RESET` 兜底。

### 2.3 语言选择、逐行高亮缓存与代码块缓存的真实成本

#### `highlightCode` 的语言策略（强烈建议沿用）

[`theme.ts:936-955`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/coding-agent/src/modes/interactive/theme/theme.ts#L936-L955)：

- 先用 `supportsLanguage(lang)` 校验 `lang`（undefined / 未注册语法 → 直接按纯文本 `mdCodeBlock` 颜色分行返回）。
- **明确不做 `highlightAuto`**：注释指出自动识别不可靠，会把普通英文 prose 误判成 AppleScript、LiveCodeServer 等而乱染关键字。这对无语言标记的 ```` ``` ```` 块尤其重要。
- `ignoreIllegals: true` + `try/catch`：遇到半截非法 token 或语言定义抛错时不让渲染崩溃，回退到纯文本色。
- 文件路径转语言：上游 `getLanguageFromPath`（[`theme.ts:994-1064`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/coding-agent/src/modes/interactive/theme/theme.ts#L994-L1064)）维护扩展名→hljs 语言名映射（含 `tsx/ts→typescript`、`sh/zsh→bash`、`yml→yaml`、`dockerfile` 等约 60 个扩展名），可直接复制扩充；hljs 内部 `registerLanguage` 还会注册别名（如 `ts` → `typescript`、`shell` → `bash`），所以也可调用 `hljs.getLanguage(lang)` 做别名解析。

#### 缓存层级 1：`Markdown` 内部代码块缓存（上文 1.1 已详述）

- 缓存位置：当前 `RenderedBlock.highlightedCode`（`Map<lang + "\0" + codeText, string[]>`）。
- 命中时机：**块 `token.raw` 完全未变时**（含后续段落流式增长、窗口 resize 导致 `block.width` 变化而块本身不变）根本不会重跑 `highlightCode`。我们实测：100 行已闭合代码块后接一段流式变化的文字，连续 16 次 `setText` + `render`，`highlightCode` 调用次数为 **0 次新增**（初始 1 次）。
- 未命中时机（即成本所在）：**正在流式增长的活跃代码块本身**。因为 `token.raw` 每次都在变，`blocks` 里查不到旧块，`RenderedBlock` 每次新建，导致 `highlightCode` 对**从第一行到当前最后一行的全部 `token.text`** 重跑。实测 100 行代码按 200 个分块流入，`highlightCode` 被调用 208 次（总计累计处理了 10,630 行高亮）。
- `highlightedCode` Map 本身的内存开销：对闭合块只存 1 个 key（`lang\0code`），且随旧 `blocks` Map 被新 Map 替换而丢弃流式中间版本，不会跨流式会话累积（配合 WeakRef 与 GC）。

#### 缓存层级 2：`CodeHighlighter`（适合非 Markdown 的单代码块组件）

[`theme.ts:962-989`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/coding-agent/src/modes/interactive/theme/theme.ts#L962-L989)：

- 每个拥有者（如一个工具卡片实例）持有一个 `CodeHighlighter`，内部只缓存**最近一次** `{ code, lang, theme: getGlobalTheme(), languageCount, lines }`。
- 4 个键（代码全文、语言、全局 theme 对象身份、已注册语言数）都相等才返回缓存数组；否则调 `highlightCode` 重算全文并覆盖。
- 特点：不是跨块全局 Map（避免长会话把大量不同代码的高亮结果都留在堆里，源码注释特意说明这点）；成本是**只防重复渲染同一内容，不防内容增长**——流式追加 1 个字也重算全部代码。

#### 缓存层级 3：逐行高亮缓存 vs 上游 `write.ts` 的折中方案（多行状态陷阱）

如果我们自己做“按行缓存高亮结果，流式时只重算最后一行”，会踩一个根本性问题：**hljs 语法状态跨行**。例如 `/* 多行注释`、模板字符串 `` `...${ `内层` } ...` ``、Python `"""docstring`、正则字面量等都可能跨行开始并在若干行后才闭合。单独对第 `i` 行 `hljs.highlight(line, {language})` 不知道它正处于字符串/注释内部，会把后半截代码染成普通代码或字符串。

上游 `write.ts` 工具参数流式渲染器实现了一个务实的增量方案（[`write.ts:25-100`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/coding-agent/src/core/tools/renderers/write.ts#L25-L100)）：

- `WriteCallRenderComponent extends Text` 持有 `cache: { rawPath, lang, rawContent, normalizedLines, highlightedLines }` 和一个 `CodeHighlighter`。
- 若 `fileContent` 以前缀方式增长（`fileContent.startsWith(cache.rawContent)`）且 `lang` 与 `rawPath` 没变：只把新增的 delta 切行，**只对新行和正在变化的最后一行做单行 `highlightCode`**（O(增量行)），同时每次调 `refreshWriteHighlightPrefix` 对**前 `WRITE_PARTIAL_FULL_HIGHLIGHT_LINES = 50` 行**做一次完整块 `highlighter.highlight` 并覆盖前 50 行缓存（修正前 50 行内刚闭合/刚开启的多行结构，如文件头块注释或开头模板字符串）。
- 前缀重算借助 `CodeHighlighter` 的 last-value 缓存：当前 50 行源码不变时这一步是 O(1) 缓存命中。
- 一旦 `lang`/`path` 改变或非追加写入（编辑回退），退回 `rebuildWriteHighlightCacheFull` 全块高亮。
- 局限：前 50 行之外的跨行结构（例如第 100 行开始的块注释）在流式过程中仍可能用单行高亮误判，直到流结束（`argsComplete`）后 `component.cache = undefined` 做一次完整全块高亮才完全准确。

**建议策略**：

1. 主时间线助手消息直接交给 `Markdown` 内置块缓存——在常规代码块（< 300 行）下，活跃块全量重高亮实测只有 1–3ms，已低于 16ms 最小帧预算，**没必要自造逐行缓存去换准确率**。
2. 对巨型代码块（如 `write` 工具流式写 1000+ 行文件、`read` 展开大文件）：推荐比 `write.ts` 更稳的“**稳定前缀按行/段缓存 + 尾部窗口全块重算**”：将行号 `< K`（如 `N - 60` 行，或留最近 4KB 源码作为回看窗口）的已闭合行缓存固定，只把从第 `K` 行（最好对齐到最近的空行/函数边界）到末尾的子串交给 `hljs.highlight` 重高亮。这样跨行块注释/字符串只要在回看窗口内就能正确闭合，同时把每帧工作量限制在常数级。流结束（非 `isPartial`）时做一次全文精确高亮落缓存。
3. 无论是哪一层缓存，渲染器拿到的 `string[]` 都应视为只读。

### 2.4 候选高亮方案对比与实测性能

候选库：pi 同款 `highlight.js@10.7.3`（直接 core 或 `cli-highlight` 封装）、`shiki@3.20.0`（TextMate 文法，Oniguruma WASM 引擎或 JS 正则引擎）。实测对比：

#### 冷启动模块成本（每个配置在独立新起 `node` 进程内测 `performance.now()`，单位 ms）

| 方案 | 模块 import | 语言注册/初始化 | 首次高亮 | 说明 |
| --- | ---: | ---: | ---: | --- |
| Node 空进程 spawn 基线 | — | — | — | 进程级 `spawnSync` 实测平均约 21.2ms/次（含系统进程创建） |
| `hljs/lib/core` + 28 个常用语言 import 注册 | 1.2–1.5 | 8.6–10.9 | 3.45–3.6 | 模块加载后注册总耗时约 **9.8–12.4ms**；之后同步高亮，无异步初始化 |
| `cli-highlight@2.1.11` | 33.3 | （内部初始化） | 4.2 | 自带默认主题/样式表初始化较重；只是对 hljs 的简单包装，无额外收益 |
| Shiki 3.20 默认（`createHighlighter`，oniguruma WASM，2 主题 + 8 语言） | 14–15 | 27.1–28.2（`await` 初始化） | 33.56–35.85（首次调用含编译/预热） | 首次拿到可用高亮结果总等待约 **75–79ms**（未含外层 node 进程启动），且 `createHighlighter` 为异步 |
| Shiki 3.20 `createHighlighterCore` + `createJavaScriptRegexEngine()`（单语言 TS + 2 主题） | 14.3 | 加载语言/主题 1.8 + 初始化 1.4 | **70–72ms** | JS regex 引擎免编译 WASM，但首次 tokenize 慢约 70ms |

#### 流式活跃代码块运行时成本（同一段 TS 代码按 120 步等长增量流入，每步全量重高亮当前前缀，取平均 ms/步）

测试代码为 5 种典型 TS 行模板（含泛型、模板字符串内嵌表达式、async/await、注释、数字运算），步数 120，每步代码长度线性增长至目标行数：

| 目标代码块规模 | hljs 原始 `.highlight`（仅高亮） | pi `Markdown` + `getMarkdownTheme().highlightCode` 整帧 `render(120)`（含 ANSI 渲染、词法、块缓存、软换行、补宽） | Shiki oniguruma `codeToTokens` | Shiki JS engine `codeToTokens` |
| --- | ---: | ---: | ---: | ---: |
| 50 行（约 2.4KB） | 0.336 ms | 0.634 ms | 3.309 ms | 3.720 ms |
| 100 行（约 4.7KB） | 0.615 ms | 1.135 ms | 6.082 ms | 7.366 ms |
| 200 行（约 9.5KB） | 1.153 ms | 2.292 ms | 11.643 ms | 14.184 ms |
| 500 行（约 23.8KB） | 2.874 ms | 5.713 ms | 28.797 ms | 35.147 ms |

另测 pi `highlightCode` 单独在更大块上的表现：150 行（7KB）均值 2.23ms，600 行（28KB）5.98ms，1500 行（71KB）15.28ms，3000 行（143KB）31.31ms。

**选型结论**：

1. **明确推荐 `highlight.js`（10.7.3）+ pi 的 scope→token 映射方式作为唯一默认流式高亮器**：
   - 与 pi-coding-agent/pi-tui 零适配摩擦；无 WASM 异步初始化；同步返回（适合放在纯函数式 `render(width)` 中——**这点极重要**：`Markdown.render(width)` 和 `Component.render(width)` 是同步接口，Shiki `createHighlighter` 异步 init 要求组件先存 placeholder 再异步完成后 `requestRender`，增加“先素色后跳色”的视觉闪变）。
   - 性能余量充足：500 行活跃代码块在 pi-tui 自适应帧间隔（16ms 起，慢则放宽）下整帧约 5.7ms，远好于 Shiki 的 28.8ms。
2. **`cli-highlight` 不选**：它只是 `hljs` + 固定 CSS 类→chalk 颜色映射的薄封装，主题定制不如 pi 的 `renderHighlightedHtml` 灵活，冷 import 还更慢。
3. **Shiki 的定位**：只有在未来必须支持 hljs 文法薄弱的小众语言/精确 TextMate 文法（且只做非流式的静态快照、后台预热、懒加载）时才值得引入；不建议作为流式主高亮器。
4. 依赖建议：项目侧显式声明 `highlight.js` 依赖并锁定 `10.7.3`（避免跨大版本 scope 类名或文法行为漂移），语言集合初期注册约 30 个常用语言（在 pi 的 21 个基础上加 `yaml`, `sql`, `diff`, `markdown`, `xml`, `css`, `scss`, `toml`, `ini` 等），需要时再后台异步 `import('highlight.js/lib/index.js')` 扩展。若不想自己写 HTML span 解析器，可直接从 `@earendil-works/pi-coding-agent` 根导出导入 `highlightCode` 和 `getMarkdownTheme`（已核实其 `src/index.ts:486-490` 导出这两项，前提是项目不介意引入 coding-agent 包体积与初始化副作用；**若希望精简依赖，更推荐把第 2.5 节的轻量实现直接放进项目内**——只需 `highlight.js` 和 `pi-tui` 的颜色函数）。

### 2.5 参考实现：可直接复用的 ANSI 高亮器（约 60 行）

下面这段代码把第 2.2 节机制浓缩为无外部重依赖的实现（只用 `highlight.js/lib/core` 与 pi-tui 颜色函数），特点是**不产生裸 `\x1b[0m`、只用 `39m` 关闭前景色以保留外层行背景、多行 scope 按行各自闭合**，可直接作为 `MarkdownTheme.highlightCode` 或 Diff/Code 组件的高亮源。本段代码已在 Node 24 以 `.mts` 实测运行通过。

```ts
import hljs from "highlight.js/lib/core.js";
import { foregroundAnsi, getTerminalColorMode } from "@earendil-works/pi-tui";
import ts from "highlight.js/lib/languages/typescript.js";
import js from "highlight.js/lib/languages/javascript.js";
import py from "highlight.js/lib/languages/python.js";
import bash from "highlight.js/lib/languages/bash.js";
import json from "highlight.js/lib/languages/json.js";

for (const [name, lang] of [["typescript", ts], ["javascript", js], ["python", py], ["bash", bash], ["json", json]] as const) {
  if (!hljs.getLanguage(name)) hljs.registerLanguage(name, lang);
}

export interface TokenPalette {
  text: string; keyword: string; string: string; number: string; comment: string;
  title: string; built_in: string; variable: string; type: string; meta: string;
}

const HTML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", "#39": "'" };

function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const n = parseInt(hex.replace("#", ""), 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

export function createAnsiHighlighter(palette: TokenPalette) {
  const mode = getTerminalColorMode();
  const openCache = new Map<string, string>();
  const openFg = (hex: string): string => {
    let seq = openCache.get(hex);
    if (seq === undefined) {
      seq = foregroundAnsi({ kind: "rgb", ...hexToRgb(hex) }, mode);
      openCache.set(hex, seq);
    }
    return seq;
  };
  const scopeOpen = new Map<string, string | undefined>();
  const resolveOpen = (scope: string): string | undefined => {
    if (scopeOpen.has(scope)) return scopeOpen.get(scope);
    const table: Record<string, string | undefined> = {
      keyword: openFg(palette.keyword), name: openFg(palette.keyword),
      string: openFg(palette.string), regexp: openFg(palette.string),
      number: openFg(palette.number), literal: openFg(palette.number),
      comment: openFg(palette.comment), doctag: openFg(palette.comment),
      title: openFg(palette.title), function: openFg(palette.title),
      built_in: openFg(palette.built_in), class: openFg(palette.type), type: openFg(palette.type),
      attr: openFg(palette.variable), variable: openFg(palette.variable), params: openFg(palette.variable),
      meta: openFg(palette.meta),
    };
    const seq = table[scope] ?? table[scope.split(".")[0]] ?? table[scope.split("-")[0]];
    scopeOpen.set(scope, seq);
    return seq;
  };

  function highlightCode(code: string, lang?: string): string[] {
    if (!lang || !hljs.getLanguage(lang)) return code.split("\n");
    let html: string;
    try {
      html = hljs.highlight(code, { language: lang, ignoreIllegals: true }).value;
    } catch {
      return code.split("\n");
    }
    const fallbackOpen = openFg(palette.text);
    const stack: (string | undefined)[] = [];
    let out = "", buf = "";
    const flush = () => {
      if (!buf) return;
      const pre = [...stack].reverse().find((s) => s !== undefined) ?? fallbackOpen;
      out += buf.split("\n").map((line) => (line ? `${pre}${line}\x1b[39m` : "")).join("\n");
      buf = "";
    };
    for (let i = 0; i < html.length;) {
      if (html.startsWith("<span", i)) {
        const end = html.indexOf(">", i);
        if (end < 0) { buf += html[i++]; continue; }
        flush();
        const cls = /class="hljs-([^"]+)"/.exec(html.slice(i, end))?.[1] ?? "";
        stack.push(resolveOpen(cls));
        i = end + 1;
      } else if (html.startsWith("</span>", i)) {
        flush();
        stack.pop();
        i += 7;
      } else if (html[i] === "&") {
        const semi = html.indexOf(";", i);
        const key = semi > i ? html.slice(i + 1, semi) : "";
        if (key in HTML_ENTITIES) { buf += HTML_ENTITIES[key]; i = semi + 1; }
        else buf += html[i++];
      } else { buf += html[i++]; }
    }
    flush();
    return out.split("\n");
  }
  return { highlightCode };
}
```


---

## 3. Diff 渲染

### 3.1 先看清输入协议：pi 的 `diff.ts` 不是 unified diff 渲染器

这是调研中最容易误判的一点：

1. **pi-coding-agent 的 `renderDiff(diffText)` 接收的不是标准 unified diff patch**，而是一种自定义的“带行号的紧凑文本格式”（[`diff.ts:4-19`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/coding-agent/src/modes/interactive/components/diff.ts#L4-L19)）：
   - 解析正则 `^([+-\s])(\s*\d*)\s(.*)$`：形如 `-12     const x = 1` / `+12     const y = 2` / ` 12     ctx`，以及不含行号的 ` ...` 省略行。
   - 该格式由 `core/tools/edit-diff.ts` 的 `generateEditDiff` / `formatDisplayDiff` 生成：默认 `contextLines = 4`，每处编辑外扩窗口 margin `DIFF_WINDOW_MARGIN_LINES = 32` 行，窗口相交合并；行号宽度取文件总行数位数对齐；未展示的上下文中段插入 `` ` `...` `` 形式的跳过行（`edit-diff.ts:450, 582-606`）。它不生成 `@@ -a,b +c,d @@` hunk 头。
2. **pi `renderDiff` 的行内差异（intra-line）逻辑**（[`diff.ts:25-155`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/coding-agent/src/modes/interactive/components/diff.ts#L25-L155)）：
   - 遇到连续 `-` 块紧跟连续 `+` 块时收集两组行；**只有当 `removedLines.length === 1 && addedLines.length === 1`（严格 1 删 1 增）** 才调用 `renderIntraLineDiff`；否则先原样输出全部删行、再输出全部增行。
   - `renderIntraLineDiff`：先把 tab 替换为 3 空格（`replaceTabs`），提取两侧**公共缩进**剥离出来不参与 diff（注释说明：防止前导插入把缩进吃掉）；剩余部分用 `Diff.diffWords(...)` 计算词级差异，变更片段用 `theme.inverse(value)`（SGR 7 反显）包裹，未变更片段保持原色；最后整行套 `theme.fg("toolDiffRemoved", ...)` / `theme.fg("toolDiffAdded", ...)`。首段 removed/added 的前导空白也特意不加 inverse（`diff.ts:46-63`）。
3. **它不做的事情**：不解析 `@@` hunk、不做 hunk 折叠、没有双列行号、不做语法高亮、**不按宽度换行或截断**（直接 `return result.join("\n")`，调用方如 `edit.ts:110` 把字符串交给 `Text` 组件去软换行——一软换行，折行处就会顶到最左边、丢掉行号和缩进对齐）。
4. 对本项目的启示：上游 `diff.ts` 的“公共缩进剥离 + `theme.fg` 包裹 `inverse` 片段”思路值得借鉴，但由于 Codex app-server 给我们的 `fileChange` 等数据是标准 unified diff patch（`--- a/...`、`+++ b/...`、`@@ -l,c +l,c @@` 及多文件 diff），**必须自建 Diff 组件解析 unified diff，不能直接套用 `renderDiff`**。

### 3.2 Node/TS 生态库选型与 `diff` 库行为核实

| 库 / 方案 | 作用与实测/核实结果 | 是否推荐 |
| --- | --- | --- |
| **`diff`（jsdiff）`8.0.4`**（pi-coding-agent 已依赖） | 纯 JS 零原生依赖，支持 ESM/CJS。提供 `diffLines`, `diffWords`, `diffWordsWithSpace`, `diffChars`, `diffArrays`, `structuredPatch`, `parsePatch`, `applyPatch`, `createPatch`；所有 diff 函数支持 `{ timeout: ms }` 选项（`diff.js:44` `const maxExecutionTime = options.timeout ?? Infinity`） | **强烈推荐**作为 diff 算法引擎 |
| **`Diff.parsePatch`（jsdiff 自带 unified patch 解析）** | 完整 patch 解析可靠：实测能处理 `diff --git` 头、`new file mode`/`old mode`/`new mode` 模式变更、`Binary files ... differ`（返回 `hunks: []`）、`\ No newline at end of file`；返回 `{ oldFileName, newFileName, hunks: [{ oldStart, oldLines, newStart, newLines, lines: string[] }] }`。但解析器对 hunk 内字符行数和非法行**严格抛异常**（`parse.js` `parseHunk`） | 完整快照可用；**流式/不完整 patch 不可裸用**，需自写容错扫描（见下） |
| `diff2html` | 输出 HTML + CSS 字符串（面向浏览器 DOM），样式体系庞大，非终端 ANSI 路线 | 不选（仅 HTML 导出场景才有意义） |
| `unidiff` / `parse-diff` 等第三方纯解析器 | 只做文本 hunk 切分，解析逻辑简单（正则 `@@` + 行前缀），且多文件/非标准行处理与维护质量参差；自写约 60 行扫描器即可覆盖且完全可控 | 不单独引入，自写容错扫描器更稳 |
| Shiki 的 diff 高亮（`shiki` `diff` lang / transformer） | Shiki `diff` 语法只做整行 +/- 染色，不做 intra-line 字符对比；其 notation diff transformer 面向 `[!code ++]` 标注的 Markdown 代码块而非 patch | 不选 |

#### 实测 `parsePatch` 对不完整/真实 patch 的边界

1. 流式截断抛错：完整 patch 末尾最后一行 body 已经够 hunk 声明计数时，`parseHunk` 循环在读到 `split("\n")` 产生的末尾空串 `""` 之前退出，正常通过。但如果 hunk 声明 `+3` 行而当前只流式收到 2 行，且字符串以 `\n` 结尾（split 后最后一项为 `""` 而 `i === diffstr.length - 1`），`operation = (diffstr[i].length == 0 && i != diffstr.length - 1) ? ' ' : diffstr[i][0]` 得到 `undefined`，直接 `throw new Error("Hunk at line ... contained invalid line")`。实测同样一份合法 patch 截掉最后一行上下文就抛错。
2. 非标准 diff 行：hunk 体内出现 `\ No newline...` 以外的未加 `+ - \\` 前缀的行、或者把 patch 直接塞进带 ANSI 颜色码的字符串（如外部工具彩色 diff 输出未先 `stripAnsi`），都会触发 `contained invalid line`。
3. `0 hunks` 的文件条目（二进制文件、纯文件模式变更）：不能当作“无变更”静默丢弃，应渲染卡片标题（如 `Binary files differ`、`mode 100644 → 100755`）。

**因此建议自写约 60 行容错 unified-diff 扫描器作为渲染数据源**（输入先归一化 `\r\n -> \n`、可选 `stripAnsi` 外部来源）：

- 识别文件边界：`diff --git ...` 或 `--- a/...` / `+++ b/...` 配对（记录 `oldPath`/`newPath`，`/dev/null` 映射为新增/删除文件语义）。
- 识别 hunk 头正则：`/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:\s?(.*))?$/`，未写 count 时默认 1（git 对单行增删可省略 `,1`）。同时保存 hunk 头尾部的函数名上下文（`@@ ... @@ funcName`）作为折叠态摘要！
- 维护 `oldLineNo` / `newLineNo` 游标和本 hunk 内已消费行计数；遇到行首字符 `' '` 则双游标 +1，`'-'` 只推 `oldLineNo`，`'+'` 只推 `newLineNo`，`'\\'`（No newline at end of file）附加标记到上一行而不推游标；**不强制要求已消费数等于 header 声明数**（只用于显示“未完成/不完整 hunk”提示或达到目标计数后遇到非 diff 行才关闭当前 hunk）。遇到空行（hunk 内空 context 行有时被外层 trim 成 `""`）按 context 行处理；遇到无法识别的非空行结束当前 hunk 并作为原始行展示。
- 计算代码块级 diff（没有现成 unified patch 只有前后文本时）：用 `Diff.structuredPatch(oldPath, newPath, oldText, newText, "", "", { context: 3 })` 直接生成结构化 hunks，跳过手写 `@@` 解析。

#### jsdiff 算法选型与最坏情况防护（实测）

| 对比 | 实测观察 | 建议 |
| --- | --- | --- |
| `diffChars`（字符级） | 在代码上结果碎裂：`result` → `output` 被拆成删 `res`、保 `u`、删 `l`、增 `put` 之类；在 1000 行约 100KB 且大量重复片段的块上运行 10 次**超过 70 秒仍未跑完**（我们不得不 kill 进程）。传 `{ timeout: 20 }` 后 23.8ms 返回 | **不要**对整块或大段多行用 `diffChars`；即使在单行配对中它也比词法 diff 噪 |
| `diffWords` / `diffWordsWithSpace`（jsdiff 8） | 代码上输出干净的词边界（`result`→`output`、`3000`→`5000, retry: 3`）；中文文本上实测 jsdiff 8 会按 CJK 字符粒度切分（`今天` 变 `明天` 时 diff part 为单字 `今`/`明` 和 `出门`/`在家`），不会把整句当一个词。`diffWords` 忽略空白差异，`diffWordsWithSpace` 把空白变化也作为差异，20 行混排 diff 实测 `diffWordsWithSpace` 平均 0.04ms/次、`diffWords` 0.12ms/次 | 默认用 **`diffWordsWithSpace`**（或 `diffWords` 如果不想高亮纯空格变化）；追求代码标识符边界可自写 tokenizer（把标识符、字符串片段、运算符各视为 token）后用 `diffArrays` |
| N:M 连续删增行配对（如 3 删 2 增） | pi 直接放弃行内 diff。若简单按下标 1 对 1 硬配，整行重写时会把完全不同的两行互相 diff，导致满屏高亮 | 只在配对行**有足够相似度**时做行内高亮：对 hunk 内连续删段 `D` 和增段 `A`（建议 `D.length * A.length <= 400` 的小矩阵），用基于 token 重叠（Dice/Jaccard 或 LCS 长度）算相似度，相似度 `< 0.35`（可调）不配，余下用贪心/LCS 找配对。每对行 `diffWordsWithSpace(old, new, { timeout: 8 })` |

### 3.3 语法高亮 + 行内差异 + 配色对比度的组合方案

#### 三种行内强调方式的对比度实测

我们用 pi-tui 的 `parseColor`/`mixColors`/`colorToRgb` 计算了 pi 默认 `dark.json`/`light.json` 语法 token 的 WCAG 相对亮度对比度（公式：线性化 sRGB 亮度 `L = 0.2126R + 0.7152G + 0.0722B`，对比度 `(L1+0.05)/(L2+0.05)`），基准背景 dark 取 `#1e1e1e`、light 取 `#ffffff`：

1. 原始 pi token 在基础背景上的最低对比度已经不错：dark 主要语法色在 4.9–6.9 区间（如 `syntaxKeyword` `#69add0` 为 6.74，`syntaxFunction` `#cd9a22` 为 6.54）；light 在 4.92–5.48 区间（`syntaxKeyword` `#2f7899` 为 4.92）。
2. 行背景与行内高亮背景如果都用“往红/绿方向混更多颜色”的方式加深，行内 span 背景会严重吃掉前景对比度：
   - dark 下行底色 `lineAmt=0.12`（`#272e2a`）语法色最低对比度尚有 5.34，但 span 底色再混 38% 绿到 `#405e4d` 后，`syntaxKeyword` 对比度跌到 **2.90**，`text` 也只 5.42；
   - light 下 `lineAmt=0.12`（`#e6efea`）已经把 `syntaxKeyword` 压到 **4.19**（跌破 4.5），span 底色 `#b5cfbf` 上更跌到 **2.96**。

#### 推荐配色参数（已实测满足对比度）

| 层级 | dark（base `#1e1e1e`） | light（base `#ffffff`） | 实测最低语法前景对比度 |
| --- | --- | --- | --- |
| Diff 行背景 `mixColors(baseBg, diffRedOrGreen, amt)` | `amt = 0.08`（增行 `#242926`，删行 `#2c2525`） | `amt = 0.05`（增行 `#f5f8f6`，删行 `#fef5f5`） | dark 增行 **5.68** / 删行 **5.77**；light 增行 **4.60** / 删行 **4.59**（均 > WCAG AA 4.5） |
| 行内变更强调（保留语法前景色方案，**首选**） | 在上述行背景上仅追加 **SGR `underline`（`\x1b[4m`，可叠加 `\x1b[1m` bold）** | 同左 | **完全不变**，继续 ≥4.59。视觉层级：底色说明整行增删，下划线精确定位字符差异 |
| 行内变更强调（纯色胶囊方案，可选，不保留语法色） | 胶囊底 `mixColors(bg, addedGreen, 0.45)`（如 `#405e4d`），胶囊内文字**强制用白色** `#ffffff` | 胶囊底 `mixColors(bg, addedGreen, 0.4)`（如 `#aecab9`），胶囊内文字**强制用黑色** `#000000` | dark 白字对比度 **7.18:1**，light 黑字对比度 **11.95:1**（达 WCAG AAA）。适用于纯文本 diff（无语法色）模式 |
| 行号与 gutter | 行号用 `muted`/`syntaxComment` 弱化；增删前缀符 `+`/`-` 用 `toolDiffAdded`/`toolDiffRemoved` 加粗 | 同左 | 背景仍然按上行 `amt` 统一铺色，不能行号区无底色、内容区有底色导致断裂 |

通用选字公式（若允许自定义任意胶囊背景色）：对胶囊背景色 `B`，直接比较 `contrast(#000000, B)` 与 `contrast(#ffffff, B)` 并取较大者——由亮度公式可证，任意背景色下二者最大值都 **≥ 4.58:1**。

#### `256color` 模式陷阱（实测，必须分支处理）

在 `getTerminalColorMode() === "256color"` 下，`backgroundAnsi(mixColors(bg, green, 0.05~0.10), "256color")` 经过 RGB 立方体最近邻量化后：

- dark 主题 5%–10% 的增行/删行背景色**全部量化为同一个 `48;5;235m`**；
- light 主题 5%–6% 的增行/删行背景色也分别都量化成 `48;5;231m` 或 `255m`（增删同色！）。

也就是说在 256 色终端里铺淡彩行背景，增行和删行会变成同一个灰底，失去区分度。因此 Diff 组件必须读取 `getTerminalColorMode()` 分支：

- `"truecolor"`：用上面的 OKLCH `mixColors` 行背景 + 下划线行内强调。
- `"256color"`：**不做淡彩行背景**（或只做左缘竖条 `▍` 染色），行内用明确的 256 色前景（如增行 `38;5;114` 绿、删行 `38;5;203` 红、上下文 `muted`）+ 变更词 `\x1b[4m` 下划线。高亮语言与 256 色 ANSI 调色板冲突时可关闭 diff 行内语法色，优先保证增/删语义清晰。

#### 语法高亮与行内 diff 区间如何合并（不互相覆盖掉颜色）

如果同时开语法高亮和行内 diff 强调，不能简单把高亮后的 ANSI 字符串再用 `slice` 切开插下划线（会切断 `\x1b[38;2;...m` 转义序列！）。正确做法是**在纯文本区间层面合并样式**：

1. 用 `hljs.highlight(line, { language, ignoreIllegals: true })` 得到带 scope 的片段（或者复用 2.5 的 span 栈思路输出 `{ text, scope }[]`），展平成每个 grapheme/字符索引的 `scope` 数组；同时词法 diff 把行拆成若干段（每段标 `changed: boolean`）。
2. 按字符边界对两个分段数组求交集（sweep line），得到若干连续 run：`{ text: string, scope: string, emphasized: boolean }[]`。
3. 对每个 run 拼接 SGR：先 fg 色（若主题有 scope 色），再 bg 色（整行 `addBg`/`delBg` 在 run 内保持不变，或者整行用一次 bg open + 内部只切 fg 和 `24m`/`4m` 下划线——**后者 ANSI 序列最少，强烈推荐**），最后拼接 run 文本；切下一段时只发对应的增量 SGR（关旧色 `39m`、开新色 `38;2...`、按下划线状态变化发 `4m`/`24m`）。
4. 行首一次发 `bgAnsi`（行背景色）+ 左槽缩进，所有内容渲染完最后统一 `\x1b[0m`（或者 `49m` + `39m` + `24m`）再补右侧空格？——注意顺序：**若希望右侧剩余列也有行背景色，必须在行尾 `\x1b[0m` 之前就补齐空格**，或者先右补齐空格到 `width` 再统一收尾。TuiAltScreen 写入行时会 `\x1b[2K` 清掉行尾残留，因此行尾如果不铺满背景色，右侧会出现一截默认底色，影响卡片观感。推荐每行都铺满到 `width` 再关闭背景（或直接由外层 `Box` 的 `bgFn` 处理——但外层 Box 只会给一个统一 `bgFn`，无法按增/删行给不同 `bgFn`，所以 Diff 卡片建议自己逐行铺 `addBg/delBg/contextBg`）。

### 3.4 在 `render(width)` 不超宽约束下：软换行 vs 截断/横向滚动

#### `Component` 契约与内置工具的真实边界

`Component` 接口（[`tui.ts:131-162`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/tui/src/tui.ts#L131-L162)）：

- `render(width: number): readonly string[]`：返回要绘制的行；**可以返回缓存数组，但调用方绝不能修改它**，因此组件自己返回缓存时也不能在下一次渲染中原地改写同一个数组（上游 `AssistantMessageComponent` 的注释 “copy it once per change instead of mutating it” 即为此意）。
- `invalidate(): void`：主题或外部缓存失效时调用。可选方法：`handleInput?`、`handleMouse?`、`wantsKeyRelease?`、`capturesViewportInput?`（置 true 后聚焦组件可接管全屏 viewport 滚动键，适合“聚焦代码/Diff 查看器内部横向滚动或上下滚动”模式）。

内置 ANSI 工具函数（均由 `@earendil-works/pi-tui` 根导出）实测行为：

| 工具 | 源码 | 实测/源码确认的特性与坑 | 适用场景 |
| --- | --- | --- | --- |
| `truncateToWidth(text, maxWidth, ellipsis = "...", pad = false)` | [`utils.ts:1270-1406`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/tui/src/utils.ts#L1270-L1406), [`156-176`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/tui/src/utils.ts#L156-L176) | 按 grapheme（`Intl.Segmenter` + 快速单码元路径）和 `get-east-asian-width` 测宽；ANSI 码零宽不计；tab 按宽 3 算。发生截断时调用 `finalizeTruncatedResult`：自动补 OSC8 关闭 `\x1b]8;;\x07` 并插入 `\x1b[0m` 再输出省略号，省略号首尾也是 `\x1b[0m`。`pad=true` 时把补齐空格放在**结尾 `\x1b[0m` 之后**——因此背景色不会延伸进补齐区。未发生截断时原样返回 `text`（不强制加 reset） | 单行头部、文件路径、短标题；diff 行若用它截断后想铺满背景色，须把 `ellipsis=""` 自己切片或用下面的 `sliceByColumn` |
| `sliceByColumn(line, startCol, length, strict = false)` / `sliceWithWidth` | [`utils.ts:1412-1480`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/tui/src/utils.ts#L1412-L1480) | 按可视列区间切取，自动携带 `startCol` 之前仍处于激活状态的 ANSI 码（不含 APC 位置码 `\x1b_...`）。**`strict=false` 时宽字符即使越过右边界也会保留，输出宽度可能超出 `length`（实测请求 3 宽得到 4 宽）**；`strict=true` 丢弃跨右边界宽字符，但输出宽度可能小于 `length`（实测请求 3 宽得到 2 宽，右侧空 1 格） | **横向滚动**：`sliceByColumn(line, scrollX, availW, true)` 后按 `availW - visibleWidth(sliced)` 右补空格即可严格不超宽 |
| `wrapTextWithAnsi(text, width)` | [`utils.ts:1037-1155`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/tui/src/utils.ts#L1037-L1155) | 处理换行符时跨行携带激活 SGR 码（`AnsiCodeTracker`），软换行处做行尾处理（如 `\x1b[24m` 仅关 underline 以保留背景色），超长无空格 token 逐字符断行。实测英文/CJK/emoji 混合在 `width>=2` 时所有行均 `<= width`；**`width = 1` 遇到 CJK（宽 2）会产生空行和宽 2 的行**（`"你好世界"` 在 `w=1` 输出 `0:"" \| 2:"你" \| ...`） | 软换行；自定义卡片务必 `Math.max(2, width)` 作为内容宽度下限 |

另外：pi-tui `Markdown` 自身的代码块策略是**软换行**——`renderToken` 给代码行加 `codeBlockIndent`（默认 `"  "`）后，`renderBlock` 统一对每行 `wrapTextWithAnsi(line, contentWidth)` 并补空格到 `width`（`markdown.ts:558-575, 742-766`）。它的代码块没有行号、没有横向滚动，折行后的第二行也只对齐到 `codeBlockIndent`（不挂接额外缩进）。

#### Diff 行展示模式取舍建议

Diff 与代码的本质诉求是**保留列对齐和缩进结构**，与 prose 不同：

| 模式 | 优点 | 缺点 | 建议 |
| --- | --- | --- | --- |
| 截断（`truncateToWidth` / `sliceByColumn` 固定从 0 切） | 1 逻辑行 = 1 屏幕行，行号一一对应、高度稳定、长 diff 折叠预览极省行数 | 右侧代码看不到（Diff 上下文常偏右），需要额外展开机制 | **不适合默认展开态**；适合**单行预览/极窄宽度（< 50 列）** |
| **默认：悬挂缩进软换行** | 不丢任何代码信息，窄终端也能完整阅读 | 1 个逻辑行可能占多行，行号只显示在该逻辑行第一视觉行（或续行显示 `↳` / 空白槽） | **Diff 卡片默认模式**。做法：先给每行代码做好语法+行内 diff 高亮（纯样式字符串），前缀加 gutter（如 ` 12  ` 或 `-13 `），然后整体调 `wrapTextWithAnsi(fullLine, width)`；再把第一行与后续行分开处理——后续行补与 gutter 等宽的空白（`" ".repeat(visibleWidth(gutter))`），并在行首补回 `bgAnsi`（因为 `wrapTextWithAnsi` 只在 ANSI 激活栈里追踪 fg 不一定追踪我们想要的整行背景——实测确认背景码若跨 run 未闭合也会保留，最稳做法是对**去掉行级背景、仅保留 fg/underline 的内容部分**调 `wrapTextWithAnsi(content, contentWidth)`，然后每段拼 `gutter + contentSlice` 再整体铺行背景到 `width`）。这样软换行绝不会破坏背景色！ |
| 横向滚动（`offset` + `sliceByColumn`） | 长单行（minified 代码、长 SQL、不折行的日志）保持单行结构 | 需要持有 `scrollX` 状态、按键/鼠标滚轮交互与可视宽度提示 | **提供为可选切换模式**（例如 `DiffCard` 支持按键切 `wrap`/`scroll`，或在组件获得焦点且 `capturesViewportInput = true` 时用左右方向键调 `scrollX`，并在状态栏提示 `←/→ 横向滚动`）。实现最简单可靠：每逻辑行 `full = gutterPrefix + styledCode`，`seg = sliceByColumn(full, scrollX, contentWidth, true)`，再铺背景补齐到 `contentWidth` |

**强烈推荐的 Diff 行构造顺序（保证不超宽 + 背景完整 + 下划线不断）**：
1. 先把 tab 固定替换（代码里 tab 宽度取决于列位置，硬转 3 或 4 空格最简单一致；pi 全局也是替换 3 空格或按 tab stop——保持与 pi 一致的 3 空格或团队配置的 2/4 空格，避免 tab 宽与 `visibleWidth` 的固定 3 宽口径不一致，因为 pi-tui `visibleWidth`/`truncateToWidth` 把 tab 当 3 宽）。
2. 生成不带行级 `bg` 的 styledCode（只有 fg + diff 变更词 underline/bold），末尾清掉 fg（`\x1b[39m`）与 underline（`\x1b[24m`）即可。
3. 软换行：`wrapTextWithAnsi(styledCode, Math.max(2, contentWidth))`；每行前面拼 `gutterLines[k] ?? continuationGutter`（如 ` 123 │ + ` / `     │   `），再计算可见宽 `vw = visibleWidth(joined)`，在字符串末尾（此时 `underline`/`fg` 已关闭或仍可安全闭合）追加 `" ".repeat(width - vw)` 形成 `plainPadded`，最后包上整行 `bgOpen + plainPadded + "\x1b[49m\x1b[0m"`。
   - 注意：如果 `plainPadded` 内部含有未闭合的 `\x1b[48...`（我们刻意不让 styledCode 带 `bg`，就不会有这个问题）或内部含裸 `\x1b[0m`（我们刻意只用 `39m`/`49m`/`24m`/`27m` 局部重置），内层局部 reset 不会洗掉外层 bg，所以最终整行背景连续无断点，且长度严格等于 `width`（除极端 `width < gutterWidth` 时直接用 `truncateToWidth` 截断或压缩 gutter）。

### 3.5 `DiffCardComponent` 结构与折叠设计参考

建议的组件状态与数据模型（面向 Codex app-server unified diff）：

- 解析结果缓存：`ParsedFileDiff { oldPath, newPath, hunks: ParsedHunk[], binary?: boolean, modeChange?: string }[]`。`setPatch(patch: string)` 时：
  - 解析一次得到结构化 hunks（轻量行扫描，10,000 行 patch 也是亚毫秒级）；
  - **增量高亮与 diff 样式缓存**：对每个逻辑行预计算 `{ oldNo?, newNo?, kind: "add"|"del"|"ctx", rawText, styledCode }`，缓存在行对象上；intra-line 配对也在 `setPatch` 时做一次（而不是每帧做！只有 `setPatch` 或展开隐藏的行对时重算，并且只对当前会显示的行或全部变更对跑带 `timeout` 的配对）。**这样流式或高频 `render(width)` 只做字符串拼接与宽度裁剪，不在 render 热路径跑 Myers diff 或 hljs。**
  - 高亮 `styledCode` 同样在行对象上缓存一次（语言由 `newPath`/`oldPath` 经扩展名映射推断）。注意：主题切换调 `invalidate()` 时重算所有可见行/缓存行的高亮样式（或清 `styleCache` 让 `render(width)` 按行惰性重算并回填——**惰性按行缓存最适合长 diff**：只计算滚进视口或展开部分的行）。
- 折叠状态：
  - 文件级：多文件 diff 超过 N 个文件时，默认只展开前几个或当前活跃文件，其余折叠为 `src/foo.ts (+24 -6)` 一行摘要；
  - hunk 级：hunk 默认展开（若单 hunk 超 80 行可默认折叠或只预览前 30 行）；点击 hunk 头或聚焦按键切换 `hunkExpanded[i]`；
  - 上下文折叠：hunk 内连续 context 行超过 `contextLines + contextLines`（如 8 行）时，保留头 `contextLines`（如 3）和尾 `contextLines`（如 3），中间折叠为一条 `  ⋯ (隐藏 42 行上下文，点击展开)` 行——这比上游静态 `...` 更进一步，支持点击展开回完整上下文；
  - 行状态区分“渲染模型”（folded/expanded 的逻辑行数组）与“宽度包装后行缓存”：缓存键为 `(width, displayModelVersion)`，其中 `displayModelVersion` 在 `setPatch`/`toggleHunk`/`expandContext` 时自增。任何未变时 `render(width)` 直接返回同一个 `readonly string[]`。
- 软换行导致的行号稳定性：显示模型按“逻辑行”构建，缓存按 `(width, version)` 缓存包装后的完整视觉行数组。展开一个 hunk 会改变下方行的屏幕位置，但 `TuiAltScreen` 按屏幕行字符串比较只重画变化行并原子提交，不会闪烁。

---

## 4. 工具输出与长列表（`commandExecution`）

### 4.1 pi-coding-agent 的内建组织方式（参考基准）

Codex app-server 的 `commandExecution` Item 通常包含命令文本、执行状态、`exitCode`、流式 stdout/stderr delta 与聚合输出，以及可能的截断信息。pi-coding-agent 有两套可参考的展示实现：

#### A. `ToolExecutionComponent`（通用工具卡片容器，面向自定义 `renderCall`/`renderResult`）

源码：[`tool-execution.ts`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/coding-agent/src/modes/interactive/components/tool-execution.ts#L20-L170)。

- 自身 `extends Container`，内部维护：
  - 顶部 `Spacer(1)`；
  - 三种 shell 容器（构造时一次性都创建好，只挂载当前需要的一种）：`contentBox = new Box(1, 1, bgFn)`（默认外壳，`theme.bg("toolPendingBg")` 等状态色随 pending/running/success/error 变化）、`contentText`（无 renderer 时的兜底，外包 `MouseRegion`）、`selfRenderContainer`（当工具声明 `renderShell: "self"` 时自己画边框背景，由组件自身 `render` 缓存行）；
  - 每次 `updateDisplay` 把 call renderer 与 result renderer 返回的组件包进 `MouseRegion` 后加入渲染容器；**点击 `MouseRegion` 触发 `this.setExpanded(!this.expanded)`**（[`tool-execution.ts:168-172`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/coding-agent/src/modes/interactive/components/tool-execution.ts#L168-L172)）。
- `RenderContext` 提供 `lastComponent` 让 renderer **复用上一次组件实例**（如 `Text` 直接 `setText`，`Container` 重建子节点后调 `invalidate()`），并提供 `invalidate: () => { this.invalidate(); this.ui.requestRender(); }`、`argsComplete`、`isPartial`、`expanded`、`isError`、`showImages` 等上下文（[`tool-execution.ts:124-146`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/coding-agent/src/modes/interactive/components/tool-execution.ts#L124-L146)）。
- 全局展开快捷键：`interactive-mode.ts` 绑定 `app.tools.expand`（默认 Ctrl+O）到 `toggleToolOutputExpansion()` → `setToolsExpanded(expanded)`，遍历 `chatContainer` / `pendingMessagesContainer` 等对实现了 `isExpandable`（含 `setExpanded`）的子组件调 `child.setExpanded(expanded)`，再统一刷新 UI（[`interactive-mode.ts:4920-4940`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L4920-L4940)）。
- 各内建工具的折叠预览预算（非常可参考的“高信息密度”默认值）：
  - `bash`（[`renderers/bash.ts:18,106-111`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/coding-agent/src/core/tools/renderers/bash.ts#L18-L111)）：折叠只显示 **`BASH_PREVIEW_LINES = 5` 个视觉行**（`keep: "end"` 保留尾部，提示 `... N more lines` 放在预览上方），`BASH_UPDATE_THROTTLE_MS = 100` 节流流式刷新；`renderResult` 复用传入的 `Container`，调用 `rebuildBashResultRenderComponent`（内部 `component.clear()` 后按折叠/展开和截断信息重建少量子节点），最后 `component.invalidate()`。展开的完整输出若仍被模型上下文截断，在警告里附 `Full output: ${fullOutputPath}`。
  - `read`（[`renderers/read.ts:122-138`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/coding-agent/src/core/tools/renderers/read.ts#L122-L138)）：折叠态只显示 `read path (Lx-Ly)` 紧凑标题（**直接 return，不占输出行**）；展开态显示前 10 行（`highlightCode` 高亮），超出加 `... (N more lines, ... to expand)`。
  - `write`（[`renderers/write.ts:129-136`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/coding-agent/src/core/tools/renderers/write.ts#L129-L136)）：折叠预览前 10 行，流式参数尚未闭合（`!context.argsComplete`）时走增量高亮缓存，完成后全量缓存。
  - 通用无 renderer fallback：`FALLBACK_PREVIEW_LINES = 10` 行（`tool-execution.ts:23, 158-165`）。
- 上下文截断（给模型看的）与预览截断（给用户看的）分离：
  - 工具执行侧（[`core/tools/truncate.ts:11-12`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/coding-agent/src/core/tools/truncate.ts#L11-L12)）：`DEFAULT_MAX_LINES = 2000`、`DEFAULT_MAX_BYTES = 50 * 1024`（50KB）。文件类用 `truncateHead`（保留头部），命令输出用 `truncateTail`（保留尾部错误信息更有价值）；首行就超字节上限时有专门的 `firstLineExceedsLimit` 标记。
  - UI 预览侧只显示 5–20 行视觉行，展开态也只显示工具结果里已有的（已受上下文截断约束的）内容，或者按需从全量数据加载。

#### B. `BashExecutionComponent`（流式 shell 卡片，`extends Container`）

[`bash-execution.ts`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/coding-agent/src/modes/interactive/components/bash-execution.ts#L20-L130)：

- 结构固定为：`Spacer(1)` + 顶 `DynamicBorder(borderColor)` + `contentContainer`（中间动态内容唯一挂载点）+ `Loader`（运行中显示旋转器）+ 底 `DynamicBorder`。
- `appendOutput(chunk)`：先 `stripAnsi(chunk)` 去掉外部 ANSI 颜色（防止外部命令颜色污染边框/卡片底色，也避免不完整 SGR 序列跨 chunk），归一化 `\r\n`/`\r` 为 `\n`；第一行接到 `outputLines` 最后一行（半行拼接），其余 push 入数组；然后 `updateDisplay()`。
- `updateDisplay()` 重建 `contentContainer` 子节点：命令行文本 + 预览区（折叠时用 `truncateToVisualLines(styledInput, PREVIEW_LINES = 20, width, outputPad, ...)`，展开时用全量）+ 状态行（`exit N` / `(cancelled)` / 截断提示如 `Truncated: showing X of Y lines` 或 `Full output: path`）。
- 注意：上游 `BashExecutionComponent` 把 `outputLines` 全量留在内存数组里，并对外暴露 `getOutput()`；如果命令输出十万行且展开，内存和布局都会吃紧——本项目应结合下述 `OutputAccumulator` 设计设防。

### 4.2 `visual-truncate.ts` 的实现要点与实测开销

源码：[`visual-truncate.ts`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/coding-agent/src/modes/interactive/components/visual-truncate.ts#L28-L98)。

- `truncateToVisualLines(text, maxVisualLines, width, paddingX = 0, keep = "end")`：
  - 创建**临时 `new Text(text, paddingX, 0)`** 并调用 `tempText.render(width)` 得到全部视觉行；
  - 若视觉行总数 `<= maxVisualLines` 全部返回；否则 `keep === "start"` 取前 `maxVisualLines` 行，`keep === "end"` 取后 `maxVisualLines` 行；`skippedCount = allVisualLines.length - maxVisualLines`。
  - 之所以是“视觉行”而不是逻辑行：一条 500 列宽的超长日志行在 `width=100` 下会软换行为 5 行，按逻辑行截断会导致预览区爆高，而按视觉行截断能保证预览区高度稳定（折叠卡高度只随宽度变化，不随日志里某行多长变化）。
- `VisualLinePreview` 组件（`implements Component`）：按 `(text, maxVisualLines, width, keep)` 只缓存 `width` 维度的失效（`this.cachedWidth !== width` 时重算，`invalidate()` 清 `cachedWidth`），有省略时在首/尾拼一行 `truncateToWidth(formatHint(preview.skippedCount), width, "...")` 提示，返回缓存只读数组。
- **实测成本与使用前提**：`truncateToVisualLines` 每次重算是 **O(全文软换行)**，不是 O(预览行数)。实测 `keep="end", max=20` 在 120 列宽度下：

| 输入规模 | 单次 `truncateToVisualLines` 平均耗时 |
| ---: | ---: |
| 2,000 逻辑行（约 110 字节/行） | 1.27 ms |
| 10,000 逻辑行 | 5.14 ms |
| 50,000 逻辑行 | **25.39 ms**（已超过 16ms 最小帧预算） |

**工程结论**：
1. 上游之所以敢这么写，是因为喂给 `VisualLinePreview` 的 `text` 已经在工具结果层被 `truncateTail` 截断到最多 2000 行 / 50KB（`bash.ts` renderer 取的是工具返回的 `output`）。
2. **在流式 `commandExecution` 中**，原始聚合输出还没结束时可能远大于 50KB（命令还在跑）。若每次都把全量字符串 `join` 再 `truncateToVisualLines`，同时叠加了 O(N) 字符串拷贝和 O(N) 换行，输出几十 MB 时必卡帧。
3. 正确做法：**保留双层数据 + 预览预窗口**——
   - 流式数据层用一个滚动尾缓冲（见 4.3），只保留最近 `max(maxBytes * 2, 64KB)` 字节或最近 `max(200, maxVisualLines * 20)` 逻辑行作为“预览原料窗口”；
   - 折叠态只对这 1–2KB~64KB 的预览窗口调用 `truncateToVisualLines`（耗时 < 0.3ms），超出的隐藏行数估算用总行数差值显示即可（不需要精确视觉隐藏行数时可以写 `已隐藏 N 行（共 M 行）`，显示**逻辑行数**比每次精确折算视觉隐藏行数更便宜且信息更清楚）；
   - 展开态也**绝不一次性渲染全部几万行 `Text`**：只把当前“已展开窗口”（如最多渲染前 2000 视觉行，底部提示 `输入 PgDn 加载更多 / 或在查看器中打开`）放进组件，或用虚拟化列表。

### 4.3 超长输出全文管理：照搬 `OutputAccumulator` 的“内存滚动尾 + 磁盘临时文件 + 按段读回”

pi-coding-agent 在工具运行层已经有成熟实现（[`core/tools/output-accumulator.ts`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/coding-agent/src/core/tools/output-accumulator.ts#L40-L150) 与 `utils/output-files.ts`）：

- 内存只常驻：`rawChunks`（仅落盘前暂存）、`tailText` 滚动尾文本（`maxRollingBytes = max(maxBytes * 2, 1)`，默认约 100KB）和计数统计（`totalRawBytes`, `totalDecodedBytes`, `totalLines`）。同时用流式 `TextDecoder`（`decode(data, { stream: true })`）处理跨 chunk 的多字节 UTF-8 字符，避免汉字从中间劈开出现 U+FFFD（``）替换字符。
- 一旦 `shouldUseTempFile()`（累计原始字节数或解码后字节数超过 `maxBytes`，或行数超过 `maxLines`）或显式 `snapshot({ persistIfTruncated: true })` 请求持久化，调用 `ensureTempFile()`：创建临时文件流（`createOutputFileStream` 默认放 `os.tmpdir()`，文件名 `${prefix}-${randomBytes(8).toString("hex")}.log`），先把已攒的 `rawChunks` 一次性写入再清空数组，之后每个新 chunk 直接流式写盘。
- `snapshot()` 每次返回：基于尾部保留文本算的 `truncateTail` 结果 + `totalLines`/`totalBytes`/`truncated` 元信息 + `fullOutputFile`（`{ kind: "saved", path }` 或 `{ kind: "failed", error }`）。
- 查看全文：`readFullOutput(maxBytes)`（`output-accumulator.ts:127-150`）——文件大小 `<= maxBytes` 时全量 `readFile`；超过 `maxBytes` 时用文件句柄 `file.read` 分别读取**头部 `maxBytes/2` 字节和尾部 `maxBytes - headBytes` 字节**，中间拼省略标记返回，内存开销恒定。
- 在本项目 `commandExecution` 中的落地建议：
  1. `commandExecution` 的 stdout/stderr 流式通知到达时（注意 Codex app-server 的事件频率，也可能是一条聚合 `aggregatedOutput` 更新），喂给自己的 `OutputAccumulator`（或等价组件），UI 更新仍走节流 `requestRender`。
  2. 卡片上清晰区分三种信息：
     - **用户预览截断**：`显示最后 20 视觉行 / 共 8,432 行`（折叠态常态）；
     - **卡片最大展开预算**：展开后最多一次渲染 2,000 视觉行，超出底部给“继续加载”或“用 `$PAGER`/外部编辑器打开临时文件”提示（本项目可以起一个全屏 overlay 查看器或调用系统编辑器/分页器——pi-coding-agent 已有 `app.tools.expand` 折叠切换先例，而更长的全文查看也可提供“复制全文到剪贴板”按钮/命令）；
     - **给模型的上下文截断**：如果后端本身已截断，卡片注明 `[上下文已截断: 仅前/后 2,000 行 (50 KB)]`；完整原始输出若我们自己保存了临时文件，提供临时文件路径供查看或 `read`。
  3. **清理责任**：pi 的 `createOutputFileStream` 文件名在 `os.tmpdir()` 下且代码中未见进程退出自动删除钩子（依赖 OS 清理 `/tmp`）。若我们自建临时文件落盘，建议会话结束时（或卡片从时间线淘汰时，或进程 `exit` 钩子里同步 `unlinkSync`）主动清理自己创建的空闲临时文件，避免长用机器堆积 GB 级日志。

### 4.4 `ScrollView`、虚拟化边界与 `Container`/`Box` 嵌套开销

#### `ScrollView` 的精确工作机制（容易误读的地方）

源码：[`components/scroll-view.ts`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/tui/src/components/scroll-view.ts)、[`layout.ts`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/tui/src/layout.ts#L75-L175)。

1. **只能有一个 child**：`ScrollView` 构造时接收 `child`；之后调 `addChild` 直接 `throw new Error("ScrollView has exactly one child")`（`scroll-view.ts:252-254`）。要放多个卡片，必须在 `ScrollView` 里面先套一个 `Container` 或 `VStack`。
2. **`ScrollView.render(width)` 返回子组件的全部行，不在这里切片**（`scroll-view.ts:264-268`：调 `this.child.render(contentWidth)`，如果有滚动条占位则给每行末尾加一个空格）。真正的裁剪在 layout/paint 层：
   - `getLayoutNode(component)` 对 `ScrollView` 返回 `LAYOUT_NODE`（`{ type: "scroll", ... }`，由 `[LAYOUT_NODE]()` 提供）；对普通 `Container` 返回 undefined（作为普通叶子/容器树节点处理）。
   - `layoutComponent` 遇到 `node.type === "scroll"` 时（`layout.ts:143-175`）：递归以 `height = undefined`（自然高度）布局子组件得到 `contentHeight`（为此会测量/渲染子组件全部内容行数）；然后调 `node.state.updateLayout(contentHeight, viewportHeight, context.requestRender)`；按最终 `scrollTop` 平移 `childBox`；最后 `paintBox` 只遍历 `firstRow = Math.max(rect.y, clip.y, 0)` 到 `lastRow = Math.min(rect.y + rect.height, clip.y + clip.height, screen.length)` 之间的可见屏幕行画到 `screen` 上（`layout.ts:337-363`）。
   - **纯滚动帧（`contentChanged === false`）**：`TuiAltScreen.doRender` 把上一帧的 `renderCache` 作为 `reusableOutput` 传入 `renderLayoutFrame`，`renderCached` 直接复用上帧组件的 `render()` 输出（`layout.ts:75-88`），源码注释明确说明：**此时一帧成本是 O(viewport) 而不是重新渲染整个文档**（`layout.ts:390-396`）。
   - **内容变化帧（流式 delta）**：`contentChanged = true`，`reusableOutput = undefined`，所有子组件的 `render(width)` 和测量都会正常跑一遍。因为 `Container`/`Text`/`Markdown`/`Box` 各自有内部缓存，未变化的卡片大多命中缓存，成本主要是 O(卡片数) 的指针比较 + 可见窗口合成。但若你把 5 万行输出全展开成一堆未缓存自定义行组件，每次流式内容帧的 layout 仍会遍历全部子组件——所以**长输出折叠 + 展开窗口上限**才是根本保障。
3. **滚动跟随与阅读位置保持**（`scroll-view.ts:206-250` 一带）：
   - 选项 `follow: "end"`：当用户当前就在底部（`isFollowingEnd`）时，新内容自动吸底跟随；一旦用户向上滚离底部（`currentScrollTop < maxScrollTop`），`followSuppressedAtEnd` 置位，新流式输出**不会**把视口拽回底部（用户安心往上翻历史，底部可以显示 `TuiAltScreen` 内建的“滚到底部”浮层提示，`compositeScrollToEndIndicator`）。这一点 `TuiAltScreen` + `ScrollView` 已经白送，不需要自己写吸底逻辑。
   - `scrollbar: "hidden" | "auto" | "always"`：若开启占位（非 `overlay` 覆盖模式时），`getContentWidth(width)` 会让子组件宽度减 1，子组件 `render` 得到的 width 就是扣除滚动条后的净宽——组件只需严格按入参 `width` 渲染即可，无需感知滚动条。
4. `VStack` 的 `visible?: (viewport) => boolean` 钩子（[`stack.ts:5-7, 82-87`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/tui/src/components/stack.ts#L5-L7)）：`visibleStackEntries` 会在 `layoutComponent` 里把 `visible` 返回 false 的 entry 直接过滤掉，再参与 `measureHeight` 和布局。**但注意它不提供高度补偿**：`VStack` 直接用被过滤后可见 entry 的高度之和作为总内容高度，所以如果拿 `visible` 隐藏 `ScrollView` 内的屏幕外卡片而不提供占位高度，总滚动高度会算错！**不要**把它当成即插即用的 scrollback 虚拟列表——`visible` 适合 dock 区随视口隐藏的装饰栏（它本来的设计用途），不适合拿来做 `ScrollView` 内按行坐标裁剪的虚拟化。长 transcript 的可扩展性要靠“未展开组件保持低高度 + 自身渲染缓存”解决。

#### `Container` / `Box` 缓存机制与嵌套成本（源码 + 实测）

源码：[`tui.ts:392-716`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/tui/src/tui.ts#L392-L716)、[`components/box.ts`](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/tui/src/components/box.ts#L93-L140)。

1. `Container` 核心是 `ChildLines`（`width`、`children`、`entries`、`height`，外加一个私有 `joined` 字段做 `joinLines()` 记忆化）：
   - `renderChildLines(children, width, previous)` 逐个调子组件 `render(width)`：
     - 若子组件是“未覆写 `render` 的纯 `Container`”（`isPlainContainer`：比较 `component.render === Container.prototype.render`），走 `child[RENDER_CHILD_LINES]` 拿嵌套 `ChildLines` 不立即 join，父级只记一个 `{ kind: "nested", childLines }` 条目——**多层纯 `Container` 嵌套不会每层 join 一次字符串**，只在最外层 `Container.render()` 或 `Box` 需要时 join 一次；
     - 若子组件本次返回的行数组引用和上次相同（`previous.lines === lines`），复用上次 entry 对象；
     - 若子组件返回了新数组但元素逐一 `sameLines` 相等，仍复用旧的 `ChildLines`（`reusable`），让 `joined` 缓存继续命中——源码注释专门解释了这避免了长 transcript 每帧“每个嵌套层级拷贝一遍所有行”（`tui.ts:580-591`）。
   - 只有出现**第一个内容变化**的 child 才会触发 `entries = previous.entries.slice(0, index)` 复制后半段 entry 并新建一个 `ChildLines`；祖先容器只要持有它的子节点数组里那一项变了才各自新建一层 `ChildLines`。因此嵌套成本与**变更节点数 × 平均深度**成正比，而与未变兄弟子树的行数基本无关。
2. `Box`（`extends` 非继承，是 `implements Component` 的包装容器）：
   - 先调 `renderChildLines(this.children, contentWidth, this.childLines)`，取 `this.childLines.joinLines()`；
   - 缓存判定是 `cache?.childLines === childLines && cache.width === width`（`box.ts:111-114`）——**依赖 `childLines` 数组身份相等**。未变时直接返回 `cache.lines`，连 padding 字符串都不生成（注释说明：“Padding here would create new strings every frame”）；变化时才逐行 `leftPad + line` 后 `applyBg` 计算 `visibleWidth` 补齐右侧空格并套 `bgFn`。
   - **含义**：`Box` 里如果放一个每次 `render` 都返回全新字符串的组件（比如内部不做缓存的自写组件），`Box` 就会每次对全部行重新测宽补空格。若再嵌套 3 层 `Box`，同一行会被重复测宽 3 次。建议：**一张工具卡片最多一层 `Box` 背景壳 + 内部扁平 `Text`/自定义渲染行**（就像 `ToolExecutionComponent` 用单层 `contentBox` 包内容那样），不要给每行 diff 再套一个 `Box`。
3. `invalidate()` 的开销：`Container.invalidate()` 会递归调用所有子孙的 `invalidate()`（`tui.ts:681-685`）；`Box.invalidate()` 还会把自己的缓存清掉并递归子节点。在几千个组件的时间线上调 `ui.invalidate()` 是一次 O(全部组件) 的全量缓存清空，下一帧所有组件重算（包括所有 Markdown 代码块重新 `highlightCode`）。上游 `ToolExecutionComponent` 的 `renderResult` 每次更新调用 `component.invalidate()` 只作用在**该卡片自己的容器子树**上（`renderers/bash.ts:110`），作用域控制得很好。我们在卡片局部更新时也应**优先精确清自己的状态缓存**，而不是动不动 `ui.invalidate()`。

**实测嵌套与长列表开销汇总**（同 M4 Pro 机器，FakeTerminal 120×40，纯文本/简单色字符串）：

| 场景 | 实测结果 |
| --- | --- |
| 300 张卡片，每张 `Container -> Box(1,1,bg) -> Text(10 行)`（约 3,000 行输出），全部缓存热身后 `Container.render(120)` | 均值 **0.049 ms/次**（命中 `ChildLines` 与 `Box` 缓存，返回同一数组引用） |
| 1000 张同样的卡片（约 2 万逻辑行）放进 `TuiAltScreen`（隐式 `ScrollView`），底部 1 张卡片每帧修改文本再 `requestRender()` + `renderNow()`，共 50 帧 | 整帧（layout + paint + row diff + 拼终端字符串）均值 **0.18 ms/帧** |
| 300 张卡片时未变化的 `TuiAltScreen` 帧 | **0.091 ms/帧**，写终端仅约 **22 字节** |

（上述结果说明：只要卡片缓存设计得当、折叠行数克制，几千条历史卡片对 `TuiAltScreen` 完全不是瓶颈；真正危险的是**单个大卡片内塞几万行未折叠行**或**每帧让所有卡片返回全新未缓存的大字符串数组**。）

---

## 5. 面向本项目的落地架构与验收指标

结合 ADR 0001（`codex app-server` JSON-RPC）与 ADR 0002（`TuiAltScreen` + 独立 `ScrollView` 时间线 + 固定底部 composer/footer），给出推荐组件树与文件切分：

```text
TuiAltScreen (ui.setLayoutRoot(root))
└── VStack (root)
    ├── ScrollView { follow: "end", primary: true, overscroll: "chain", scrollbar: "auto" }
    │   └── TimelineContainer (Container)
    │       ├── TurnUserMessageComponent          (Text / 自定义轻量行)
    │       ├── TurnAssistantItemComponent        (extends Container)
    │       │   └── MarkdownSlot[]                (按 content 块位置复用 pi-tui Markdown，setText 增量流式)
    │       ├── ReasoningSummaryComponent         (折叠时显示标题/摘要 Tail，展开时用独立 Markdown 实例)
    │       ├── DiffCardComponent                 (fileChange / patch 应用卡片；自写 unified-diff 解析 + jsdiff 行内 diff)
    │       ├── CommandExecutionCardComponent     (extends Container；Box 单层壳 + 标题行 + 预览视觉行 + 折叠/展开状态)
    │       └── PlanComponent                     (列表项状态图标 + 文本，更新时原地 setText 复用)
    └── BottomDock (VStack, basis: "auto", grow: 0)
        ├── ApprovalRequestCard (如有待裁决审批)
        ├── StatusLine (当前模型/状态/快捷键提示)
        └── Composer / Footer (Editor + Token/上下文状态)
```

### 选型与工程决策清单

1. **Markdown**：直接用 `@earendil-works/pi-tui` 的 `Markdown`（它支持 LaTeX Unicode 渲染、CJK 粗斜体、表格自动列宽/回退、代码块缓存、未闭合 fence 防缩）。`MarkdownTheme` 直接照 `getMarkdownTheme()` 的结构实现，对接我们自己的主题 token，**`highlightCode` 指向我们的 hljs 高亮器**。不 fork `Markdown`。
2. **语法高亮**：依赖 `highlight.js@10.7.3`（显式 `package.json` 声明）。初期 25–30 个常用语言静态注册，支持文件扩展名映射表（参考 `getLanguageFromPath` 精简扩充）；无 `lang` 时不自动识别（返回纯文本色）；所有颜色函数生成 `\x1b[39m` / `\x1b[49m` 局部重置，绝不在代码高亮内输出裸 `\x1b[0m`。延迟全量语言加载完成后（如后台 1s 空闲后 import 全量包）只 `ui.invalidate()` 一次。
3. **Diff**：`diff@^8.0.4`（显式声明，不依赖上游传递依赖提升）+ 自写容错 unified-diff 扫描器 + 自写 `DiffCardComponent`：
   - 双列行号（old/new 各一列，宽度自适应最大行号位数）+ `+`/`-`/空格槽；
   - hunk 折叠/展开 + hunk 内长上下文折叠（默认保留上下文 3 行）+ 文件级折叠；
   - 行内差异：`diffWordsWithSpace` + `{ timeout: 8 }` 预算，限制只在相似度达标的配对行上算，且**在 `setPatch` 时预计算**而非每帧 `render` 重算；
   - 配色：truecolor 下行背景 OKLCH mix `0.08`（dark）/ `0.05`（light），行内变更用 `underline`（可选 bold）叠加，保住语法高亮 ≥4.5 对比度；`256color` 模式退化为彩色 fg + underline、不铺淡彩背景。
4. **代码块预览卡片**（如 `read`/`write` 展开或独立代码展示）与 Markdown 内代码块的区分：Markdown 内代码块沿用 pi 风格（顶/底细框或弱化 fence 栏 + `highlightCode` 软换行）；工具附件代码块若想要完整文件行号/横向滚动，使用自定义 `CodePreviewComponent`（复用同一个 hljs 高亮函数 + 4.4 的宽度缓存模式）。
5. **工具输出**：折叠默认显示尾部 5–20 视觉行（bash/`commandExecution` 看尾部错误），提示行含 `app.tools.expand` 快捷键提示；`MouseRegion` 包裹内容区支持点击展开/收起；`Ctrl+O` 全局切换。数据侧采用 `OutputAccumulator` 模式（内存滚动尾 ~100KB + 超 50KB/2000 行落临时文件），卡片展开设最大视觉行预算（如 2,000 行），绝不把未截断的十万行原始输出塞进一个 `Text`。
6. **超宽处理**：优先软换行（悬挂 gutter）保证代码可读；对超长无空格单行或特定查看模式提供 `wrap ↔ hscroll` 切换（用 `sliceByColumn(..., true)` + `visibleWidth` 右补齐）；所有自定义组件在 `render(width)` 出口自检（测试里断言）`lines.every(l => visibleWidth(l) <= width)`，返回数组一律缓存复用、不改写已返回数组。

### 建议编写的验证测试（实现阶段）

1. **宽度不变量属性测试**：用固定随机种子生成包含 CJK（宽 2）、emoji ZWJ、组合字符（NFD/NFC）、tab、OSC8 超链接、长 URL、未闭合 ANSI 的文本和随机 unified diff，在 `width ∈ [2, 3, 5, 20, 40, 80, 120]` 下断言每个组件 `render(width)` 返回每行 `visibleWidth(line) <= width`；`DiffCard` 在横向滚动模式下对每个合法 `scrollX` 同样断言。
2. **流式等价性测试**（仿 pi `markdown.test.ts:163`）：对一段含代码块/表格/引用/列表/链接的长 Markdown，每次按 1–7 字节随机切片增量 `setText` 渲染，最终一行行的结果（去尾空格）必须与一次性 `new Markdown(full)` 渲染完全一致（对 `trimPartialClosingFences` 边界跑回归）。
3. **缓存命中测试**：自定义计数 `highlightCode` 与包装 `renderBlock`，断言：已闭合代码块在后续 500 次段落 delta 中 `highlightCode` 调用次数为 0；`invalidate()` 后才重新调用；主题 `fg` 用 `\x1b[39m` 而 diff 行背景完整铺满整行 `width`。
4. **Diff 容错测试**：`parsePatch` 会抛错的截断 patch（hunk 只收一半、末尾以 `\n` 结尾）、`new file mode`、`Binary files differ`、`\ No newline at end of file`、无 `,1` 单行 hunk 头，在自写扫描器下都不抛错、行号连续正确、折叠计数正确；恶意/退化输入（500 行全不同块）配合 `{ timeout: 8 }` 单行内 diff 总耗时在设定预算内完成。
5. **渲染帧冒烟测试**：使用 pi-tui `TuiAltScreen` + 测试用 headless terminal（上游测试使用 `@xterm/headless`，见 `packages/tui/test/virtual-terminal.ts`），模拟 50 条消息 + 30 个工具卡同时流式更新，验证：无异常、屏幕行宽不越界、非变化区域字节写入占比低、命令失败时退出码/错误色正确且 `commandExecution` 滚动在手动上翻后不被自动吸底打断。

### 建议性能预算（供原型票据 #8 对照）

- 流式内容帧中位耗时 `< 8ms`（让 pi-tui 自适应间隔稳定停在 16ms）；长 transcript（200 条卡片）内容帧 P95 `< 16ms`。
- 折叠态工具卡片高度 ≤ 预览上限 + 标题/边框（例如 ≤ 12–24 行）；默认不把所有工具输出展开堆高时间线。
- `setPatch` / 语言高亮等预计算工作单次 `< 10ms`（超长 patch 分批惰性计算离屏行高亮）。

---

## 附录：调研方法与可复现脚本

所有实验均在 `/tmp/pi-research-render` 下完成（未污染 worktree 与主工作区）：

- 源码：`git clone --depth 1 --branch v1.12.0 --filter=blob:none --sparse https://github.com/earendil-works/pi.git`，`git sparse-checkout set packages/tui packages/coding-agent`，HEAD 为 `145f6b3a1f9239e82e587ad60a17290227ae1b55`。
- npm 包与基准依赖：`npm pack @earendil-works/pi-tui@1.12.0 @earendil-works/pi-coding-agent@1.12.0`，并在 `/tmp/pi-research-render/bench` 安装 `@earendil-works/pi-tui@1.12.0`、`@earendil-works/pi-coding-agent@1.12.0`、`diff@8.0.4`、`highlight.js@10.7.3`、`shiki@3.20.0`、`cli-highlight@2.1.11`。

### A. 流式 Markdown 行为与代码高亮频率验证脚本要点

使用 `new Markdown(text, 0, 0, theme).render(width)`（`theme` 中样式函数为恒等函数以便观察行结构）分别测试：
- `["hello  ", "hello  \nworld", "hello\nworld", "hello  \n"]`；
- `["```ts\nconst x = 1;", "```ts\nconst x = 1;\n`", "...\n``", "...\n```"]`；
- 表头 → 不完整分隔行 → 完整分隔行 → 无结尾 `|` 的部分行 → 长单元格文本；
- 计数 `highlightCode` 包装：闭合代码块后流式追加后续段落 16 次 vs 活跃代码块流式追加 200 个分块。
- pi `highlightCode` 用 `initTheme('dark')` 初始化主题后直接导入 `@earendil-works/pi-coding-agent` 根导出的 `highlightCode` 调用。

### B. 冷启动测量脚本模板（每个模式独立子进程运行）

```js
const t0 = performance.now();
// 分支 A：highlight.js
const hljs = (await import('highlight.js/lib/core.js')).default;
const tCore = performance.now();
// for (const m of langFiles) hljs.registerLanguage(name, (await import(`highlight.js/lib/languages/${m}.js`)).default);
const tReg = performance.now();
hljs.highlight('const x: number = 1;', { language: 'typescript' });
console.log({ importMs: tCore - t0, registerMs: tReg - tCore, firstHighlightMs: performance.now() - tReg });

// 分支 B：Shiki
// const { createHighlighter } = await import('shiki');
// const hl = await createHighlighter({ themes: ['github-dark'], langs: ['typescript', ...] });
// hl.codeToTokens('const x: number = 1;', { lang: 'typescript', theme: 'github-dark' });
// Shiki JS 引擎分支：createHighlighterCore + createJavaScriptRegexEngine（来自 'shiki/core' 和 'shiki/engine/javascript'）
```

### C. 流式运行时高亮对比循环

对 50/100/200/500 行目标 TS 代码生成固定字符串，分 120 步等长切前缀 `code.slice(0, Math.floor(len * s / 120))`，分别测量：
- `hljs.highlight(partial, { language: 'typescript', ignoreIllegals: true })`；
- `shiki.codeToTokens(partial, { lang: 'typescript', theme: 'github-dark' })`；
- `shikiJs.codeToTokens(...)`；
- `md.setText('```ts\n' + partial + '\n```'); md.render(120)`（其中 `md = new Markdown('', 0, 0, getMarkdownTheme())` 复用同一实例）。每轮先 warm-up 一次。

### D. 对比度计算要点

- 从上游 `theme/dark.json`、`theme/light.json` 读取 `colors` 并展开 `vars` 引用，用 `parseColor` 转 `Color` 后 `colorToRgb`（返回值域为 `0..255` 浮点）；
- 行背景用 `mixColors(parseColor(bgHex), colors.toolDiffAdded, amt)`（默认 OKLCH 空间）；
- WCAG 相对亮度：先把每个通道 `s = c / 255` 做 `s <= 0.04045 ? s/12.92 : ((s+0.055)/1.055)**2.4` 线性化，再加权 `0.2126, 0.7152, 0.0722`；对比度 `(max(L1,L2)+0.05)/(min(L1,L2)+0.05)`；遍历所有 `syntax*` token 取最小值得到上表数值。
