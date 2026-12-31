# 调研：pi-tui AltScreen 下 Mermaid 与图片渲染方案

对应票据：<https://github.com/CrazyTomatoOo/codex-cli/issues/3>

## 0. 核查范围、版本与验证方法

本报告结论均核对到**源码与 npm 发布包**（不是二手博客）：

- 源码仓库：`earendil-works/pi`，commit `6549fef836a13f6e9e8a073761c809616e5dd19a`（2026-12-30，其 `packages/tui/package.json` 与 `packages/coding-agent/package.json` 版本号均为 `1.12.0`）。下文源码链接均固定到该 commit。
- 同时用 `npm pack` 解包核对了 npm 已发布的 `@earendil-works/pi-tui@1.12.0`、`@earendil-works/pi-coding-agent@1.12.0`，以及 `lovely-mermaid@0.3.3`、`beautiful-mermaid@1.1.3`、`mermaid-ascii@1.0.0` 的实际 `dist/` 代码与 `.d.ts`。
- 在临时目录（Node v24.21.0）安装了 `@earendil-works/pi-tui@1.12.0` + `lovely-mermaid@0.3.3`，对第 5 节原型代码执行了 `tsc --strict` 类型检查，并用实现 `Terminal` 接口的 Mock 终端实际启动 `TuiAltScreen` 做了 Kitty / iTerm2 两组端到端渲染验证。
- 本机环境（macOS）实测了 `getNativeClipboard()` 预编译原生模块加载、`/usr/bin/osascript` 剪贴板脚本调用，以及 `pngpaste` 是否存在。

> **运行环境前置警告**：`@earendil-works/pi-tui@1.12.0` 的 `package.json` 声明 `"engines": { "node": ">=22.19.0" }`（见 `packages/tui/package.json`），`pi-coding-agent@1.12.0` 同样要求 `>=22.19.0`。如果 `codex-cli` 计划支持 Node 20，需要先升级运行时要求到 Node >= 22.19.0（npm 上 pi-tui 的 `legacy-node20` dist-tag 停留在 `0.74.2`）。

### 一页结论

| 问题 | 结论 | 首版推荐 |
| --- | --- | --- |
| Mermaid 渲染 | pi-coding-agent 1.12.0 用 **`lovely-mermaid@0.3.3`**（纯 TS Unicode box-drawing，零运行时依赖），**不是** beautiful-mermaid / mermaid-ascii / 浏览器 SVG。不支持 gantt/pie 以外更多扩展类型中的 gantt/xychart 等，宽度和语法失败均回退为代码原文 | 直接用 **`lovely-mermaid@0.3.3`**，自研轻量 `MermaidBlock` 组件（宽度上限、原文切换、Overlay 放大、点击交互），不必依赖 pi-coding-agent 内部未导出的 transformer |
| 图片显示（Kitty 系） | Kitty / Ghostty / WezTerm / Warp 等在 `TuiAltScreen` 中**完整支持** `Image` 内联渲染和上下滚动裁剪（`cropKittyImageLine`），并有 Kitty placement 复用与重绘优化 | 直接 `new Image(...)` 放入 `ScrollView` 文档流；非 PNG 格式需先注册 `setImageTranscoder` 转为 PNG |
| 图片显示（iTerm2） | **无条件降级，不是“滚动时才退化”**。进入 `TuiAltScreen` 时在 `beforeTerminalStart()` 立即执行 `setCapabilities({ ...capabilities, images: null })`，整个 AltScreen 生命周期内 `getCapabilities().images` 全局为 `null`（包括静态区域和 Overlay），`Image` 直接渲染 `[Image: ...]` 文本占位（带 `file://` OSC 8 链接），退出时恢复原能力 | iTerm2 下在 `TuiAltScreen` 内展示**占位卡片（路径、MIME、尺寸、可点击链接 + 按键调外部预览）**；需要看原图时调 `open` / `xdg-open` 外部查看器，或退出 AltScreen 后用 `TuiMainScreen` 展示。不建议伪造原始 iTerm2 序列硬塞进 AltScreen |
| 图片输入（剪贴板） | pi-tui `Editor` **只处理文本 bracketed paste**，不处理图片，也不绑定 `Ctrl+V`。pi 自己在应用层绑定 `app.clipboard.pasteImage` 调 `readClipboardImage()`。macOS 首选 pi-tui 内置 `getNativeClipboard().getImage()`（原生 NSPasteboard，自动 TIFF→PNG），**不需要 `pngpaste`**；Linux 按 Wayland `wl-paste` → `xclip` 顺序读取 | 首选 `getNativeClipboard().getImage()` + macOS `osascript` / Linux `wl-paste`/`xclip` 兜底；把图片存临时 PNG 文件并 `editor.insertTextAtCursor(路径)`（与 pi 官方一致）或插入自管理的 `[Image #n]` 标记 |

---

## 1. Mermaid 方案

### 1.1 pi-coding-agent 1.12.0 的实际做法

入口文件：[`packages/coding-agent/src/modes/interactive/components/mermaid.ts`](https://github.com/earendil-works/pi/blob/6549fef836a13f6e9e8a073761c809616e5dd19a/packages/coding-agent/src/modes/interactive/components/mermaid.ts)

依赖声明（[`packages/coding-agent/package.json`](https://github.com/earendil-works/pi/blob/6549fef836a13f6e9e8a073761c809616e5dd19a/packages/coding-agent/package.json)）：

- `"lovely-mermaid": "0.3.3"`。
- **没有** `beautiful-mermaid`、`mermaid-ascii`、`mermaid`、`mermaid-cli` 或 Puppeteer/Chromium。
- `lovely-mermaid` 包信息（npm `lovely-mermaid@0.3.3` tarball 实测）：
  - 仓库：<https://github.com/xl0/lovely-mermaid>（`packages/lovely-mermaid`），许可证 Apache-2.0（核心派生自 xai-org/grok-build 中 Rust Mermaid 渲染器的 Sugiyama 布局算法）。
  - **运行时 `dependencies` 为 0（完全自包含）**；tgz 体积约 **178 KB**，解包约 **1.0 MB**。
  - 纯 TypeScript 布局引擎，直接输出 Unicode box-drawing 字符画（`┌─┐ │ └─┘ ▶` 等），无浏览器、无 DOM、无 headless Chrome、无 WASM。
  - 导出：`render`、`toAnsi`、`DEFAULT_THEME`、`diagramKind`、`sourceBox`、`classSgr`、`resolveClassStyle`（见 `lovely-mermaid@0.3.3/dist/index.d.ts`）。

#### `mermaid.ts` 完整转换流程（第 16–110 行）

1. **代码块识别**：用 pi-tui 导出的 `Marked`（`markdownParser = new Marked()`）对 Markdown 全文 `lexer`。只处理**顶层** `type === "code"` 且 `lang?.trim().split(/\s+/, 1)[0]?.toLowerCase() === "mermaid"` 的 fence（即 ```` ```mermaid ````）。
2. **快速短路（CPU 优化）**：模式为 `off`、消息类型不在 `user` / `assistant` / `summary` 内（**thinking 块不渲染 Mermaid**）、或流式中但模式不是 `streaming`、或文本不含 `mermaid`（`/mermaid/i.test(markdown)`）时，原样返回 `markdown`。
3. **渲染与解析**：对每个 mermaid 代码块调用 `render(token.text)`：
   - `render` 返回 `null`（空输入、不支持的图类型 header，或首条语句就无法解析）：直接 `return token.raw`，保留原始 ```` ```mermaid ```` 代码块交给 `Markdown` 高亮。
   - `art.warnings` 非空（宽松解析丢掉的行、未闭合 label 等，会给出如 `node "A": label is missing its closing \`]\`` 的 warning）：
     - **非流式（`!context.isStreaming`）且 `art.warnings.length > 0`**：**不展示图**，返回 `token.raw` + 一行 `warning` 主题色行内代码样式的警告 `Mermaid diagram not rendered: <warning>[ (+N more)]`。
     - **流式中（`isStreaming === true`）**：忽略 warning，直接渲染当前能画出来的部分图（宽松流式渲染）。
   - **宽度超限检查**：`art.width > context.availableWidth`（`availableWidth` 来自 `Markdown` 的 `contentWidth = max(1, width - paddingX * 2)`，见 `packages/tui/src/components/markdown.ts:473`）：
     - 流式中：`return token.raw`（原文）。
     - 非流式：`return token.raw` + warning `Mermaid diagram not rendered: needs ${art.width} columns, ${context.availableWidth} available`。
     - 注意优先级注释（第 91–93 行）：**warnings 判断在宽度判断之前**，同时超宽又有 warning 的非流式图报 warning 而不是宽度。
4. **防折行编码（`codeSpan`，第 20–38 行）**：把每一行图编码成 CommonMark **行内代码 span**（`` `...` ``），使 Markdown 保留内部空格与制表字符：
   - 空行用不换行空格 `\u00a0` 填充；
   - 反引号分隔符取比内容中连续反引号最大长度多 1 的 `` ` `` 串（避免 label 自带反引号破坏 span）；
   - 内容以反引号开头/结尾时两侧补空格；
   - 行间用 `"  \n"`（两个尾随空格 + 换行，即 Markdown hard break）拼接，保证每行图不被合并或按空格折行。
5. **主题色与超链接（`themedLines`，第 40–63 行）**：
   - 从 pi 主题取 `borderMuted`（边框）、`text`（正文/边标签）、`accent`（连线、标题加粗 `1;`），用 `theme.getFgAnsi(color).slice(2, -1)` 去掉 `\x1b[` 和 `m` 提取 **SGR 参数串**（如 `38;5;45`）传入 `toAnsi(art, ansiTheme)`。注意：`lovely-mermaid` 的 `AnsiTheme` 类型是 `Partial<Record<Role, string>>`，值是 SGR 参数（如 `"2"`、`"38;5;39"`），**不是完整 ANSI 字符串**（见 `lovely-mermaid/dist/ansi.d.ts`）。
   - 作者写的 `classDef` / `:::class` 通过 `classSgr`（`fill`/`stroke`/`color`/`font-weight`）作用于 span，优先级高于主题色；有 `fill` 无 `color` 时自动选黑/白前景保证对比度。
   - 超链接：Mermaid 中 `click` 生成的链接保存在 `span.href`，`toAnsi` 会输出 OSC 8 hyperlink。pi 在 `getCapabilities().hyperlinks === true` 时只保留 `role === "text"` 文本 span 的链接（避免整个框都变成链接），不支持 OSC 8 时剥掉 `href`。
6. **渲染模式配置**：`markdown.mermaid` 支持 `"off" | "final" | "streaming"`（`settings-schema.ts:135-141`），默认 **`"streaming"`**（`settings-defaults.ts:50`，`getMermaidRenderingMode()` 在 `settings-manager.ts:1441-1444`）。
7. **与 pi-tui `Markdown` 的接线**：`MarkdownOptions.transform?: (markdown: string, availableWidth: number) => string`（`packages/tui/src/components/markdown.ts:379`）在每帧渲染前、`lex` 之前调用。pi-coding-agent 在 `AssistantMessage` 中把注册的 `MarkdownTransformer` 包装进这个 `transform`，注入 `messageType`、`isStreaming`、`messageId` 等 `MarkdownTransformContext`（见 `assistant-message.ts:168` 与 `core/extensions/types.ts:1619`）。
   - **注意**：`createMermaidMarkdownTransformer` **没有**从 `@earendil-works/pi-coding-agent` 包根导出（`dist/index.d.ts` 中无此导出），且 pi-tui 自己的 `MarkdownOptions.transform` 签名只给 `(markdown, availableWidth)`，**不传 `isStreaming`**。所以 `codex-cli` 若要使用，最干净的方式是自己写约 60 行的转换函数（自己传入 `isStreaming` 闭包），或直接做独立组件（见第 1.4 节）。

### 1.2 `lovely-mermaid` 支持的图类型与限制

依据 `lovely-mermaid@0.3.3/dist/registry.js`、`dist/diagrams/*.js` 和实测运行结果：

| 图类型 | 支持的 header（大小写不敏感） |
| --- | --- |
| 流程图（含 `subgraph`） | `graph`、`flowchart`（如 `flowchart LR`、`graph TD`） |
| 状态图 | `stateDiagram`、`stateDiagram-v2` |
| 类图 | `classDiagram`、`classDiagram-v2` |
| ER 图 | `erDiagram` |
| 时序图 | `sequenceDiagram` |
| 饼图 | `pie` |
| 思维导图 | `mindmap` |
| 时间线 | `timeline` |
| Git 图 | `gitGraph`（header 表为 `gitgraph`、`gitgraph:`） |

**不支持**（`diagramKind(src)` 返回 `null`，`render(src)` 返回 `null`）：`gantt`、`xychart` / `xychart-beta`、`quadrantChart`、`journey`、`C4*`、`block-beta` 等（已在 Node 中对 `xychart-beta`、`quadrantChart`、`journey`、`C4Context`、`block-beta`、`gantt` 实测全部返回 `null`）。

其他限制：

- **布局规模上限**：`lovely-mermaid/dist/graph.js:7-8` 固定 `MAX_NODES = 128`、`MAX_EDGES = 512`；超限或结构过大时产出截断类 `warnings`（或无法绘制部分）。
- **宽度自适应的真实含义**：布局引擎按内容计算自然宽度 `art.width`（单位是终端显示列，内置 grapheme/CJK 宽度表），**不会为了塞进窄屏而自动重新布局成竖排或缩字号**。宽度不够时调用方只有两条路：回退原文，或放进可放大/换行查看的 Overlay。实测 `flowchart LR`（3 节点 2 边）自然宽度约 41 列、高度 3–9 行；40 个并行节点对的流程图 `render` 首次耗时约 2.6 ms，普通小图约 0.3–2 ms，渲染开销极低。
- **与 `diagramKind` 配合区分错误类型**：`render(src) === null && diagramKind(src) !== null` 表示“类型支持但语法无法出图”；`diagramKind(src) === null` 表示“类型本身不支持”。pi 的 `mermaid.ts` 没有细分这两种情况，统一回退原文。
- `sourceBox(src, maxWidth)` 是 `lovely-mermaid` 自带的“把源码画进圆角框”的导出函数（会生成带 `mermaid` 标签的边框文本），但 **pi 的 `mermaid.ts` 并未使用它**（pi 直接用 `token.raw` 走 Markdown 代码块渲染）。

### 1.3 可选 npm 方案对比

| 方案 | 版本 / 体积与依赖 | 图类型与输出 | 失败行为 / 流式友好度 | 评价 |
| --- | --- | --- | --- | --- |
| **`lovely-mermaid`** | `0.3.3`；178 KB tgz / ~1.0 MB 解包；**0 依赖** | 9 类（flowchart/subgraph、state v1/v2、class、er、sequence、pie、mindmap、timeline、gitGraph）；Unicode box-drawing + 语义 span + ANSI / OSC 8 | `render` 不抛异常，返回 `null` 或带 `warnings` 的 `MermaidArt`；专为流式宽松解析设计 | **首版首选**（与 pi 官方同源、零依赖、宽度字段明确、颜色可映射主题） |
| `beautiful-mermaid` | `1.1.3`；450 KB tgz / ~2.5 MB 解包，另加运行时依赖 `elkjs ^0.11.0`（解包 **~7.7 MB**）+ `entities ^7.0.1` | `renderMermaidAscii` / `renderMermaidASCII` 支持 `graph`/`flowchart`（TD/TB/LR/BT/RL）、`sequenceDiagram`、`classDiagram`、`erDiagram`、`xychart`；另有 `renderMermaidSVG` 输出 SVG | **遇到不支持 header 直接 `throw new Error("Invalid mermaid header...")`**（实测 `gantt`、`pie` 抛错）；对未闭合 label 等宽松输入不报错但静默漏节点（实测 `A[Start --> B` 只画出 `A` 单框） | 字符画不如 lovely-mermaid 稳（不支持 pie/mindmap 等且抛异常），但 **SVG 输出** 可作为后续“渲染 SVG→PNG 位图给 Kitty 显示”的可选路线；依赖明显更重 |
| `mermaid-ascii` | `1.0.0`；35 KB tgz，依赖 `commander ^11.1.0`（CLI 库定位） | README 明确 “Currently supports: Basic flowcharts (`graph TD`, `graph LR`, etc.)”；ASCII/Unicode box 输出 | 仅基础流程图，图类型覆盖太窄 | 不推荐（除基础 flowchart 外无覆盖，且 1.0.0 单版本） |
| 官方 `mermaid`（+ `@mermaid-js/mermaid-cli` / Puppeteer / Playwright） | 官方包本体数十 MB，mermaid-cli 需下载 Chromium（数百 MB） | 官方最全图类型（含 gantt、xychart、C4 等），输出 SVG/PNG 位图 | 渲染一次需起浏览器或用 jsdom/shim，冷启动秒级、单图几十~几百 ms，完全不适合逐 token 流式 | 不适合首版对话流内嵌；若未来必须支持 gantt 等复杂图，可在**静态完成后**用 SVG/PNG + 本地转换器离线转码显示 |
| 自研 Unicode box-drawing | 0 外部依赖 | 自己维护解析器与布局 | 维护成本高 | 不推荐；`lovely-mermaid` 已是成熟自研等价物 |

> 补充路线（二期增强而非首版依赖）：若在 Kitty 终端希望把 Mermaid 显示为**真正的图形位图**而非字符画，可对 `lovely-mermaid` 不支持的类型，用 `beautiful-mermaid.renderMermaidSVG` 或预构建渲染服务生成 SVG，再用 `@resvg/resvg-js`（预编译 napi 二进制、无 Chromium）栅格化为 PNG，喂给 pi-tui `Image` 在 Kitty 下内联显示。iTerm2 在 AltScreen 中仍然无法内联显示位图（见下节）。

### 1.4 首版 Mermaid 交互设计建议（内嵌宽度、原文切换、Overlay 放大）

推荐**直接做独立的 `MermaidBlock` 组件**（放进消息 `Container`），而不是把图塞进 `Markdown` 的行内 code span：

- 行内 code span 方案完全照搬 pi 时必须把每行包反引号、处理 backtick run、依赖 `MarkdownTheme.code` 包裹行为，且 pi-tui 自带 `MarkdownOptions.transform` 不暴露 `isStreaming`。
- 独立 `MermaidBlock` 直接返回 `readonly string[]`（不折行，超出宽度用 `truncateToWidth` 截断或直接回退源码），宽度与行数完全可控，方便包 `MouseRegion` 做点击，以及按键切换源码。
- 拆分含 Mermaid 的回复文本时，用 pi-tui 导出的 `Marked`（`import { Marked } from "@earendil-works/pi-tui"`）做 lexer，把非 Mermaid 片段交给 `new Markdown(...)`，Mermaid 代码块交给 `MermaidBlock`——比正则切 fence 更能正确处理 `~~~`、缩进代码块和嵌套 fence。
- **内嵌宽度上限**：建议 `limit = Math.min(contentWidth, maxInlineWidth ?? 120)`。`art.width <= limit` 渲染图，否则显示一行说明（`需要 N 列，内嵌上限 M 列`）+ 代码原文（或紧凑卡片）。
- **原文切换**：`m` 快捷键或鼠标单击切换 `showSource`。注意 `TuiAltScreen` 开启鼠标捕获后，终端原生的拖拽选择由 `TuiAltScreen` 自己接管，自定义组件通过 `MouseRegion` 处理 `event.type === "click"` 不冲突。
- **Overlay 放大查看的两个源码陷阱**：
  1. **`maxHeight` 只是粗暴截断行数**：`compositeOverlays`（[`tui.ts:1813-1818`](https://github.com/earendil-works/pi/blob/6549fef836a13f6e9e8a073761c809616e5dd19a/packages/tui/src/tui.ts#L1813-L1818)）直接 `component.render(width)` 后 `overlayLines.slice(0, maxHeight)`。
  2. **`ScrollView` 放进 `showOverlay` 里不能滚动**：`layout.ts` 完全不处理 overlay 树（`ScrollView` 的视口偏移与裁剪是在 `renderLayoutFrame` / `paintBox` 里做的，见 `layout.ts:337-388`），而 `ScrollView.render(width)` 本身返回全部子行（`scroll-view.ts:264-268`）。因此 overlay 内的 `ScrollView` 滚动无效、超出 `maxHeight` 的部分被截掉。
  - **正确做法**：Overlay 根组件自己实现 `Component` + `handleInput(data)` + `readonly capturesViewportInput = true`：内部保存 `offset`，在 `render(width)` 中用 `lines.slice(offset, offset + visibleRows)` 返回窗口行；用 `handleInput` 响应 `Up`/`Down`/`m`/`Esc`（Overlay 默认获得焦点后，`TuiBase` 会把键盘输入直接发给 `focusedComponent.handleInput`，见 `tui.ts:1561-1566`；`capturesViewportInput` / `isOverlayFocused` 阻止 transcript 滚动，见 `tui-alt-screen.ts:690-694`）。

---

## 2. 图片显示：`Image` 组件、协议检测与 AltScreen 行为

### 2.1 `Image` 组件真实 API 与内部行为

源码：[`packages/tui/src/components/image.ts`](https://github.com/earendil-works/pi/blob/6549fef836a13f6e9e8a073761c809616e5dd19a/packages/tui/src/components/image.ts)，均已对照 npm 包 `dist/components/image.d.ts` 核对。

签名与导出（全部可从 `@earendil-works/pi-tui` 根导入，见 `src/index.ts`）：

```ts
new Image(
  base64Data: string,                       // 不含 data:image/...;base64, 前缀
  mimeType: string,                         // 如 "image/png"
  theme: ImageTheme,                        // { fallbackColor: (str: string) => string }
  options?: ImageOptions,                   // 可选
  dimensions?: ImageDimensions,             // 可选 { widthPx, heightPx }，不传则解析头
)
```

- `ImageTheme`（`image.ts:40-42`）：只有必填字段 `fallbackColor: (str: string) => string`。
- `ImageOptions`（`image.ts:44-50`）：`maxWidthCells?`、`maxHeightCells?`、`filename?`、`imageId?`（固定 Kitty image ID 便于复用/更新；不传时 `Image` 首次渲染自动 `allocateImageId()`）。
- 默认尺寸（`image.ts:79, 98-101`）：
  - 像素尺寸解析不到时兜底 `{ widthPx: 800, heightPx: 600 }`。
  - `maxWidthCells` 默认 **60**，且被钳制到 `min(renderWidth - 2, maxWidthCells)`（最小 1）。`renderImage` 里的 `?? 80` 只在直接调用底层 `renderImage()` 而不经 `Image` 时生效。
  - `maxHeightCells` 默认 `ceil(maxWidth * cellWidthPx / cellHeightPx)`（防止极端竖图占满屏）；`getCellDimensions()` 初始默认 `{ widthPx: 9, heightPx: 18 }`（`terminal-image.ts:40`），`TuiBase` 在支持的终端启动时发送 `\x1b[16t` 查询单元格像素尺寸（`tui.ts:1376`），收到回复后 `setCellDimensions` 并 `invalidate()` 全部组件重算。
- **格式支持的坑（重要）**：
  - Kitty graphics protocol 只接受 PNG 数据。`image.ts:106-111`：当 `caps.images === "kitty"` 且 `mimeType !== "image/png"` 时，必须调用全局注册的 `imageTranscoder` 把字节转 PNG；**未注册 transcoder 时 `data` 变成 `null`，即使终端支持 Kitty 也直接渲染文本占位 `[Image: ...]`**（第 153–159 行）。
  - 像素头解析支持 PNG/JPEG/GIF/WebP（`getImageDimensions`，`terminal-image.ts:730-744`），BMP/TIFF 等尺寸解析不到会退回 800×600。
  - pi-coding-agent 的解法是 `ensurePngTranscoder`（`packages/coding-agent/src/utils/image-convert.ts`）：在 Kitty 终端用 `@silvia-odwyer/photon-node@0.3.4`（WASM 图像库）注册 `setImageTranscoder(...)`，转码成功后 `requestRender` 刷新原本显示占位的组件。原型若直接给 `Image` 传 PNG（例如剪贴板已统一转 PNG）则不依赖任何 transcoder。
- 返回值行数：Kitty 下第一行是 `result.sequence`（带 `C=1` 不移动光标），后面补 `rows - 1` 个空行（`image.ts:131-139`），让 TUI 的行数账本为图像预留空间。
- 终端不支持时文本占位格式（`imageFallback`，`terminal-image.ts:835-847`）：`[Image: <filename或缩短后的路径> [mime] WxH]`；若 `filename` 为绝对路径且 `getCapabilities().hyperlinks` 为 true，路径部分包 OSC 8 `file://` 超链接。

### 2.2 终端能力检测逻辑（源码级矩阵）

源码：[`packages/tui/src/terminal-image.ts:71-186`](https://github.com/earendil-works/pi/blob/6549fef836a13f6e9e8a073761c809616e5dd19a/packages/tui/src/terminal-image.ts#L71-L186)。

- 检测依据环境变量（`TERM_PROGRAM`、`TERM`、`COLORTERM`、`KITTY_WINDOW_ID`、`ITERM_SESSION_ID`、`WEZTERM_PANE` 等），结果缓存在 `cachedCapabilities`（`getCapabilities()` 首次调用时计算，后续走缓存；`setCapabilities(caps)` 直接覆写缓存；`resetCapabilitiesCache()` 清缓存下次重测）。
- 常见终端映射：
  - `images: "kitty"`：Kitty（`KITTY_WINDOW_ID` 或 `TERM_PROGRAM=kitty`）、Ghostty（`TERM_PROGRAM=ghostty` 或 `TERM` 含 `ghostty` 或 `GHOSTTY_RESOURCES_DIR`）、WezTerm（`WEZTERM_PANE` 或 `TERM_PROGRAM=wezterm`）、Warp、Herdr、Rex、Orca（需 `TERM_PROGRAM=orca` 且 `ORCA_IMAGE_PROTOCOL=kitty`）。
  - `images: "iterm2"`：`ITERM_SESSION_ID` 存在或 `TERM_PROGRAM=iterm.app`（iTerm2 的 `TERM` 常为 `xterm-256color`，所以主要看这两个变量）。
  - `images: null`：tmux（`TMUX` 或 `TERM` 以 `tmux` 开头）、`screen*`（含多数 GNU screen / 部分复用器）、Windows Terminal（`WT_SESSION`）、Alacritty、VSCode、Zed、JetBrains JCEF terminal，以及未识别的终端（保守回退）。tmux 下 `PI_IMAGE_PROTOCOL=kitty` 可强制覆写为 kitty（`terminal-image.ts:168-175`），但在 tmux 内图像协议不稳定是 pi 默认禁用它的原因。
- 手动覆写优先级与陷阱：
  - 环境变量：`PI_IMAGE_PROTOCOL=kitty|iterm2|none|0`、`PI_TRUE_COLOR=0|1`、`PI_HYPERLINKS=0|1`。
  - API：`setCapabilityOverrides(partial)`（合并进 `getCapabilities()` 的计算结果）与 `setCapabilities(caps)`（直接替换缓存）。
  - **陷阱**：`TuiAltScreen` 停止时用 `setCapabilities(this.savedCapabilities)` 恢复（`tui-alt-screen.ts:434-437`），这会直接重置 `cachedCapabilities`，绕过并覆盖运行期间后续 `setCapabilityOverrides` 的效果（直到下次 `resetCapabilitiesCache()`）。

### 2.3 iTerm2 在 `TuiAltScreen` 下“退化为文本占位”的确切真相

**结论：在 pi-tui 1.12.0 中，iTerm2 内联图片在 `TuiAltScreen` 里是无条件、全程禁用的，不是“静态时显示图片、滚动重绘时才退化”。“只在滚动/重绘时退化”是旧版本/外部猜测留下的不准确线索。**

源码铁证（[`packages/tui/src/tui-alt-screen.ts:356-396`](https://github.com/earendil-works/pi/blob/6549fef836a13f6e9e8a073761c809616e5dd19a/packages/tui/src/tui-alt-screen.ts#L356-L396)）：

```ts
protected override beforeTerminalStart(): void {
  // ...
  const capabilities = getCapabilities();
  this.imageProtocol = capabilities.images;        // 先存下 "iterm2"
  this.uploadedKittyImages.clear();
  if (capabilities.images === "iterm2") {
    this.savedCapabilities = capabilities;
    setCapabilities({ ...capabilities, images: null }); // ← 立即把全局图片能力改成 null！
    this.invalidate();
  }
  // ...
}
```

- 进入 AltScreen（`tui.start()`）的那一刻，`getCapabilities().images` 就变成 `null`，并保持到 `afterTerminalStop()` 才恢复（`tui-alt-screen.ts:434-437`）。
- 因为是改的全局 `capabilities`，所以**主 `ScrollView`、固定 `VStack` 静态区域、`showOverlay` Overlay 里的 `new Image(...)` 全部只能拿到文本占位**。`Image.render()` 在 `image.ts:103,114,158` 读到 `caps.images === null` 后走 `imageFallback(...)`，一个像素字节都不会发给终端。
- 官方 README 明确写明这一点（[`packages/tui/README.md:690-692`](https://github.com/earendil-works/pi/blob/6549fef836a13f6e9e8a073761c809616e5dd19a/packages/tui/README.md#L690-L692)）：
  > `TuiAltScreen` supports inline images and partial viewport cropping in terminals that implement the Kitty graphics protocol, including Kitty and Ghostty. iTerm2's inline-image protocol does not provide operations to delete an existing placement or crop its source while scrolling. To prevent stale images from remaining over repainted content, `TuiAltScreen` renders image components as text placeholders in iTerm2. `TuiMainScreen` continues to render iTerm2 inline images normally.
- 单元测试直接断言了该行为：`packages/tui/test/tui-alt-screen.test.ts:1102` 的 `"does not emit Kitty graphics commands or OSC 133 zones in iTerm2"` 构造 `Image` 后断言输出不含 `\x1b]1337;File=` 且含 `[Image:` 文本。

**为什么 pi 要这么做（协议根因）与残留代码：**

1. iTerm2 inline image 协议（`OSC 1337 ; File=... : base64 BEL`）没有 Kitty 那样的“按 image ID 删除 placement / 删除 placement 但保留像素数据 / 按源像素区域裁剪重放”指令；图像位图会盖在文本层上方，且发序列时光标向上回移 `rows - 1` 行绘制（`image.ts:145-151`），把光标定位、overlay 覆盖和文本擦除搞得很容易留残影。
2. 对比 Kitty 在 `TuiAltScreen` 中的支持：
   - 垂直滚动源裁剪：`layout.ts:346-351`（底部被视口裁切）和 `layout.ts:366-385`（顶部滚出视口时 `cropKittyImageLine(imageLine, hiddenRows, visibleRows)`）——**只有 Kitty metadata 走这个裁剪，iTerm2 没有任何源码级 crop**。
   - 重绘优化：`tui-alt-screen.ts:1732-1771` 只在 `fullRedraw` 或图像锚点行变化（Kitty 还会检查图像覆盖行）时重绘；全量重绘 Kitty 有已上传图像时用 `deleteAllKittyPlacements()` 避免 `ED 2` 释放图像数据（注释 1762–1763 行），非全量重绘 Kitty 发 `deleteAllKittyPlacements()`。
   - 滚动条 / 搜索高亮 / 文本选中跳过图像行（`layout.ts:263`、`tui-alt-screen.ts:1581, 1649`）。
   - 代码里确实仍保留了 `if (this.imageProtocol === "iterm2") buffer += "\x1b[2J"`（`tui-alt-screen.ts:1769`）和测试 `"clears stale iTerm2 image placements when they leave the viewport"`（`tui-alt-screen.test.ts:1127` 起）：这是给**手工直接产出原始 `\x1b]1337` 序列的组件**（不经过 `Image` 和 `getCapabilities()`）准备的兜底全屏清屏逻辑——一旦有图像行变化就清整屏再重绘所有行，开销大且不能裁剪半屏外的图。
3. Overlay 覆盖 Kitty/iTerm2 图像的规则（`tui.ts:757-782` `hideImagesUnderOverlay` + `tui.ts:1849`）：
   - 终端把图像画在文本上层，Overlay 盖不住图像，所以 pi 的做法是把与 overlay 矩形相交的图像行上的图像序列 strip 掉（关闭 overlay 后再画回来）。
   - 在 `overlay-terminal-image.test.ts` 与注释（`tui.ts:762`）中注意：如果 overlay 与某张图**共享锚点行但在其右侧（不重叠其矩形）**，由于 `compositeTuiLine` 对图像行直接透传，那一行的 overlay 文本不会被画上（旁边空白）。做带边框或复杂卡片时，避免让图像行穿过 overlay 的非覆盖区。

**规避手段与推荐方案（按推荐度排序）：**

1. **终端为 Kitty 协议（`getCapabilities().images === "kitty"` 且在 AltScreen 启动后仍为 `"kitty"`）**：放心用 `Image` 放进 `ScrollView` 主文档流（支持上下滚动裁剪、Overlay 打开时自动避让重绘）。图片过大时在 Overlay 中展示更大的 `Image`（在 Kitty 下 Overlay 里 `Image` 同样正常工作，已在源码与 Overlay 测试中确认 Kitty overlay 共存逻辑）。
2. **终端为 iTerm2（启动前检测 `images === "iterm2"`，或平台为 iTerm2 用户）——占位卡片 + 外部原图查看**：
   - 在 `TuiAltScreen` 内渲染自定义“图片卡片”组件（普通文本行，可随文本流滚动/折行/选中，绝无残影）：显示缩略文件图标/名称、MIME、`widthPx × heightPx`、来源路径、操作提示（如 `按 o 或点击 在预览中打开`）。
   - 如果想用 `imageFallback` 自带的 `file://` OSC 8 链接或卡片里的 OSC 8 链接：**必须给 `TuiAltScreen` 传 `openUrl` 回调**。源码 `tui-alt-screen.ts:1365` 是 `if (clickedUrl && this.openUrl)` 才触发，不传 `openUrl` 时点击 OSC 8 链接毫无反应。安全打开示例：
     ```ts
     // macOS 优先用 fileURLToPath 后 execFile("open", [path])，不要拼 shell 字符串
     import { execFile } from "node:child_process";
     import { fileURLToPath } from "node:url";
     function openTarget(url: string) {
       const u = new URL(url);
       if (u.protocol === "file:") {
         const p = fileURLToPath(u);
         if (process.platform === "darwin") execFile("/usr/bin/open", [p], () => {});
         else execFile("xdg-open", [p], () => {});
       } else if (u.protocol === "https:" || u.protocol === "http:") {
         if (process.platform === "darwin") execFile("/usr/bin/open", [url], () => {});
         else execFile("xdg-open", [url], () => {});
       }
     }
     // new TuiAltScreen(terminal, false, undefined, { openUrl: openTarget })
     ```
   - 收到外部打开请求时，若图片数据来自工具结果（内存 base64），先写入临时 `.png` 文件再 `open`。
3. **备选增强：iTerm2 下用 ANSI 半块字符画显示缩略图**：若希望 iTerm2 用户在流内也能看到“彩色预览图”而不是纯文字卡片，可用外部工具（如 `chafa --format symbols --size 60x20 file.png`）或内置 JS 解码缩放到半块字符 `▀` + 前景/背景真彩色 SGR，生成**普通文本行**。这些行在 `TuiAltScreen` 里就是普通字符串，可正常滚动、裁剪、覆盖，完全不碰 iTerm2 图形协议；缺点是只占色块精度、且需外部工具或像素解码依赖。
4. **不推荐 / 不稳定的 hack**：通过 `PI_IMAGE_PROTOCOL=iterm2`、`setCapabilityOverrides({ images: "iterm2" })` 或手写自定义 `Component` 输出 `encodeITerm2(...)` 来绕过 `Image` 回退。前两者完全无效（会被 `beforeTerminalStart` 的 `setCapabilities({...images: null})` 盖掉）；后者只能依赖 AltScreen 的全屏 `\x1b[2J` 重绘兜底，半图滚出视口不会被 `cropKittyImageLine` 裁剪、图像行与 Overlay 相交即被 strip，用户滚动体验会明显抖动或留残影。
5. **若必须原生 iTerm2 内联位图**：改用 `TuiMainScreen`（常规屏幕模式，`README.md:692` 明确 iTerm2 在 `TuiMainScreen` 下正常渲染），或退出/挂起 AltScreen 后查看。这与“全程 `TuiAltScreen` 会话流”的架构目标冲突，首版不建议为它切换渲染器。

---

## 3. 图片输入侧：剪贴板读 PNG 与 pi-tui `Editor` 现状

### 3.1 pi-tui `Editor` 对粘贴与图片的现状

源码：[`packages/tui/src/components/editor.ts`](https://github.com/earendil-works/pi/blob/6549fef836a13f6e9e8a073761c809616e5dd19a/packages/tui/src/components/editor.ts)。

- **Bracketed paste（文本）**：`handleInput` 识别 `\x1b[200~` / `\x1b[201~`（`editor.ts:789-806`）进入 `isInPaste` 缓冲，结束后交给 `handlePaste(pastedText)`（第 1211 行起）：
  - 解码 bracketed paste 中的 CSI-u `Ctrl+字母` 序列（第 1219–1223 行），清理控制字符、规范化换行与 Tab。
  - 超过 10 行的大文本不直接展开到行里，而是存入 `this.pastes: Map<number, string>`，在光标处插入原子标记 `[paste #N +X lines]` 或 `[paste #N Y chars]`；光标移动/删除把这些标记当单个 grapheme 处理；`getExpandedText()`（`editor.ts:1055`）会把所有 `[paste #n]` 替换回原文。
- **图片粘贴：pi-tui 的 `Editor` 完全不支持**。它不读系统剪贴板、不生成图片 token、不绑定 `Ctrl+V`（在 `packages/tui/src` 全文检索不到 `ctrl+v` 绑定）。`onRightClickPaste` 选项也只注明 “Currently enabled on Windows only”（`tui-alt-screen.ts:190`）。
- pi-coding-agent 是在**应用层**做的图片粘贴（`core/keybindings.ts:76-78` 注册 `"app.clipboard.pasteImage"`：macOS/Linux 默认 `ctrl+v`，Windows `alt+v` 与 `ctrl+v`；`interactive-mode.ts:3383-3448` 处理）：
  1. 先 `readClipboardFilePaths()`（Finder/资源管理器复制的文件）：把文件路径（带首尾空格分隔，防控制字符）`this.editor.insertTextAtCursor(paths)`。
  2. 再 `readClipboardImage()`：写入临时文件 `${tmpdir()}/pi-clipboard-${randomUUID()}.${ext}`，然后 **`this.editor.insertTextAtCursor(filePath)`——直接把临时 PNG 文件路径字符串插进输入框**（`interactive-mode.ts:3422-3435`），不在编辑器里显示缩略图。
- **对我们原型的启示**：pi-tui `Editor` 提供 `insertTextAtCursor(text: string)`（`dist/components/editor.d.ts:127`，官方注释明确 “Used for programmatic insertion (e.g., clipboard image markers)”）和 `getText()` / `getExpandedText()` / `onSubmit`。我们可以：
  - 沿用 pi 的方案：剪贴板图片落盘临时 PNG → `editor.insertTextAtCursor(filePath)`（最省事，发送给 Codex 时直接作为本地图片附件路径或转 base64）；
  - 或在编辑器插入 `[Image #1]` 标记、在编辑器上方用一行 `Text` 组件展示附件缩略列表（`📎 [Image #1] 1280x720 PNG`），`onSubmit` 时收集未删除标记对应的图片对象并清理临时文件。注意自定义 `[Image #1]` 标记不具备 `[paste #n]` 的原子删除保护，退格会按字符删；如果在意原子删除体验，插入文件路径或只读附件芯片更稳。

### 3.2 macOS / Linux 读取剪贴板图片的具体工具、命令与可用性核实

#### A. pi-tui 1.12.0 内置原生剪贴板（macOS 首选，推荐）

pi-tui 自带 N-API 原生模块（随 npm 包附带 prebuilds，无需用户另装工具）：

- API（`packages/tui/src/native-platform.ts`，`index.ts:114` 导出 `getNativeClipboard`）：
  ```ts
  interface NativeClipboard {
    getText(): Promise<string | null | undefined>;
    getImage(): Promise<Uint8Array | null | undefined>;
    getFilePaths?(): Promise<string[] | null | undefined>;
    setText?(text: string): Promise<void>;
  }
  ```
  - 返回 `undefined` 表示后端不可用/失败，`null` 表示剪贴板没有图像，有图返回字节 `Uint8Array`（需用 `detectSupportedImageMimeType` 或 magic bytes 判断实际格式，macOS 原生模块保证 PNG）。
  - macOS / Windows 调 `getNativePlatformHelper()`；Linux 仅当 `process.env.DISPLAY` 存在时加载 `-x11` 原生模块（**纯 Wayland 下 `getNativeClipboard()` 在 Linux 返回 `undefined`**，见 `native-platform.ts:56-62`）。
- macOS 实现（`native/darwin/src/darwin-platform.m:100-129`）：读取 `NSPasteboardTypePNG`，若无则取 `NSPasteboardTypeTIFF` 经 `NSBitmapImageRep` 转成 PNG 字节返回。这也意味着**截图工具只放了 TIFF 进剪贴板时原生模块照样能拿到 PNG**。
- **本机实测**：在本机 Node v24 加载 `@earendil-works/pi-tui@1.12.0`，`getNativeClipboard()` 返回非空对象，`getImage` 和 `getFilePaths` 均为函数（当前剪贴板无图时 `await getImage()` 正常返回 `null`/空值，不抛未捕获异常）。
- pi-coding-agent 1.12.0 在 macOS 上**只调 `getNativeClipboard().getImage()`**（`clipboard-image.ts:222-224`），已经不再调 `osascript` 或 `pngpaste`。

#### B. macOS 外部命令备选

1. `osascript`（系统自带，已核实路径 `/usr/bin/osascript`）：
   - 常用写法：
     ```bash
     osascript -e 'set outPath to POSIX file "/tmp/clip.png"' \
               -e 'set f to open for access outPath with write permission' \
               -e 'write (the clipboard as «class PNGf») to f' \
               -e 'close access f'
     ```
     （更稳妥的 try/on error 写法见第 5 节 `readClipboardPng` 完整代码，避免中途报错导致文件句柄未关闭或残留半截文件。）
   - 已在本机实测：脚本能正确编译并执行；当前剪贴板无 PNG 时抛出本地化“不能将某些数据转换为预期的类型”错误（非语法错误，捕获后按“剪贴板无图”处理即可）。
   - **局限**：要求剪贴板里直接有 `«class PNGf»` flavor。只含 TIFF 或 PDF 矢量数据的剪贴板内容（某些绘图软件截图）`«class PNGf»` 会失败；此时可用系统自带 `sips -s format png <in> --out <out>` 转换，或直接用上面的原生 `getNativeClipboard()`（自带 TIFF→PNG）。也可以用 JXA (`osascript -l JavaScript`) 调 `$.NSPasteboard` 做更细粒度转换。
2. `pngpaste`（第三方 Homebrew 工具）：
   - 命令：`pngpaste /tmp/clip.png`（或 `pngpaste -` 输出到 stdout，注意二进制 stdout 必须 `execFile` 以 `Buffer` 接收）。
   - **可用性核实**：macOS **不预装** `pngpaste`。本机实测 `which pngpaste` 与 `/opt/homebrew/bin/pngpaste` 均不存在（本机装有 Homebrew 但未安装它）。要求用户 `brew install pngpaste` 增加 onboarding 摩擦，**既然 pi-tui 已内置原生 NAPI 读取，`pngpaste` 没有必要作为首选依赖**。

#### C. Linux 外部命令（Wayland `wl-paste` / X11 `xclip`）

pi-coding-agent 的实现（`clipboard-image.ts:22-24, 91-111, 172-191, 213-222`）是目前验证过的最佳实践，直接照抄顺序即可：

1. 判断是否 Wayland：`WAYLAND_DISPLAY` 非空 **或** `XDG_SESSION_TYPE === "wayland"`（`isWaylandSession`）。
2. Wayland（及 WSL）：先 `wl-paste --list-types`（超时 1000ms，命令失败返回 `undefined`）。
   - 解析输出的 MIME 列表，按 `["image/png", "image/jpeg", "image/webp", "image/gif"]` 优先级挑第一个匹配项，都不匹配则看有没有任意 `image/*`（例如 `image/bmp`）。
   - 有则执行 `wl-paste --type <selectedMime> --no-newline`（默认超时 3000ms）。`--no-newline` 防止 `wl-paste` 在数据末尾补换行符污染字节。
3. X11（或 Wayland 工具失败回退）：`xclip -selection clipboard -t TARGETS -o` 列出支持的 target，同样按优先级选 MIME，再执行 `xclip -selection clipboard -t <selectedMime> -o`。
4. WSL 补充：`isWSL` 时若前两者都没拿到图，用 `powershell.exe` 读 Windows 剪贴板 `GetImage()` 存临时 PNG（pi 里也有现成参考，见 `clipboard-image.ts:118-169`）。
5. **区分 `undefined`（工具缺失/执行失败）与 `null`（剪贴板成功查询但确实无图）**：pi 源码注释强调（`clipboard-image.ts:90`）“An empty Wayland clipboard must not fall through to stale X11 clipboard contents”——Wayland 查询成功但没有图片时**不要**再退到 X11 的 `xclip` 去读到旧图。
6. 执行子进程细节（参考 `clipboard-command.ts`）：用 `spawn(command, args)`（避免 shell 转义），监听 `error` 事件处理 ENOENT（工具未安装），设置超时 kill（默认 3000ms）和最大缓冲上限（pi 默认 50 MB），设置 `cwd: "/"` 与 POSIX `detached` 防剪贴板守护进程继承 fd / 被 SIGTSTP 影响。

另外，若读到的是非 PNG（JPEG/WebP/BMP/TIFF）：
- 喂给 Codex 多模态输入时 PNG/JPEG/WebP/GIF 通常都支持，但 BMP/TIFF 建议先转 PNG；
- 若还要把这张图立即显示在 Kitty 内联预览里，也必须转 PNG（见 2.1 节 `setImageTranscoder`），或保存后用 `sips`（macOS）/ `@silvia-odwyer/photon-node`（跨平台 WASM）转 PNG。

---

## 4. 外部依赖清单与工程落地建议

### 首版最小依赖清单

```jsonc
{
  "engines": {
    "node": ">=22.19.0"
  },
  "dependencies": {
    "@earendil-works/pi-tui": "1.12.0",
    "lovely-mermaid": "0.3.3"
    // 若需要把非 PNG 图片转成 PNG 用于 Kitty 内联预览 / 剪贴板格式归一，再按需加：
    // "@silvia-odwyer/photon-node": "0.3.4"   // pi 1.12.0 同款 WASM 图像库（跨平台、预编译 WASM）
    // 注意：pi-tui 的 dependencies 已含 marked@18.0.11，可通过 pi-tui 根导出的 `Marked` 直接使用，
    // 不必单独声明 marked（除非需要直接 import marked 的类型）。
  }
}
```

- **运行时外部工具**：macOS 零额外工具（剪贴板用 pi-tui 原生模块，外部查看用系统自带 `/usr/bin/open`，格式转换可用自带 `/usr/bin/sips`）；Linux 图片剪贴板需 `wl-clipboard`（`wl-paste`）或 `xclip`（建议 README 写明安装提示，程序内捕获 ENOENT 优雅回退）；可选 `chafa`（仅当要做 iTerm2 色块缩略图时）。
- **不需要**：Puppeteer / Chromium、`mermaid` 官方浏览器库、`pngpaste`（macOS 已被原生模块覆盖）。

### 架构与陷阱清单（原型开发前对照）

1. `pi-tui@1.12.0` 需要 **Node >= 22.19.0**。
2. `Image` 构造参数顺序是 `(base64Data, mimeType, theme, options?, dimensions?)`，别按旧教程把 `options` 和 `theme` 对调；`theme` 必填且至少有 `fallbackColor`。
3. Kitty 下非 PNG 必须先 `setImageTranscoder` 转 PNG，否则在支持 Kitty 的终端里也显示 `[Image: ...]`。
4. `TuiAltScreen` 里 iTerm2 图片 100% 文本占位，别试图用环境变量或 overlay 绕过；做卡片 + 外部打开即可。
5. 给 `TuiAltScreen` 传 `openUrl`，否则鼠标点击卡片里的 OSC 8 `file://` 链接（包括 `imageFallback` 生成的链接）不会打开。
6. Overlay 里放 `ScrollView` 不生效（overlay 不走 `renderLayoutFrame`），`maxHeight` 只会切掉尾部行；放大查看器自己切片 `offset` 并在 `handleInput` 里处理 `Up`/`Down`/`Esc`。
7. 用 `setLayoutRoot(root)` 时，主 transcript 的 `ScrollView` 要加 `{ primary: true }`（参考 pi-coding-agent 自己的 `chat-viewport.ts`），这样 `tui.viewportTop`、`scrollBy`、PageUp/PageDown、滚动条、“回到底部”提示等都作用到正确的视口；固定输入框用 `VStack` 包 `ScrollView`（`grow: 1`）+ `Editor`（`shrink: 1, minSize: 3`）。
8. `Ctrl+V` 在 pi-tui 中不会自动粘贴图片也不会弹系统粘贴：自己在 `tui.addInputListener`（或包装 `editor.handleInput`）中匹配 `matchesKey(data, "ctrl+v")` 并返回 `{ consume: true }`，然后异步读完剪贴板再 `editor.insertTextAtCursor(...)` + `tui.requestRender()`。注意区分终端 bracketed paste（`\x1b[200~`）与直接按 Ctrl+V 按键——两者在终端配置不同的情况下都可能发生，代码路径互不冲突。
9. 临时 PNG 文件（剪贴板粘贴、外部查看器打开）命名带 `crypto.randomUUID()`，程序退出或会话清理时删除，避免 `/tmp` 堆积敏感截图。

---

## 5. 可直接照做的最小 TS 原型代码骨架

下面代码已在临时目录针对真实安装的 `@earendil-works/pi-tui@1.12.0` 与 `lovely-mermaid@0.3.3` 通过 `tsc --strict --types node` 编译检查，并用 Mock `Terminal` 实际运行验证了 Kitty 图像序列输出、iTerm2 文本占位与能力恢复、Mermaid 渲染、Overlay 打开/关闭。

文件建议拆成 `media.ts`（Mermaid、剪贴板）和 `main.ts`（装配启动）。下面合并展示：

```ts
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  Container,
  Editor,
  type EditorTheme,
  type Component,
  getCapabilities,
  getNativeClipboard,
  Image,
  type ImageTheme,
  Markdown,
  type MarkdownTheme,
  matchesKey,
  MouseRegion,
  type OverlayHandle,
  ProcessTerminal,
  ScrollView,
  type SelectListTheme,
  TuiAltScreen,
  truncateToWidth,
  VStack,
} from "@earendil-works/pi-tui";
import { DEFAULT_THEME, render, toAnsi, type AnsiTheme, type MermaidArt } from "lovely-mermaid";

const execFileAsync = promisify(execFile);
const passthrough = (s: string) => s;

const markdownTheme: MarkdownTheme = {
  heading: passthrough, link: passthrough, linkUrl: passthrough,
  code: passthrough, codeBlock: passthrough, codeBlockBorder: passthrough,
  quote: passthrough, quoteBorder: passthrough, hr: passthrough, listBullet: passthrough,
  bold: passthrough, italic: passthrough, strikethrough: passthrough, underline: passthrough,
};
const selectListTheme: SelectListTheme = {
  selectedPrefix: passthrough, selectedText: passthrough, description: passthrough,
  scrollInfo: passthrough, noMatch: passthrough,
};
const editorTheme: EditorTheme = { borderColor: passthrough, selectList: selectListTheme };
const imageTheme: ImageTheme = { fallbackColor: passthrough };

// ---------- Mermaid 组件（宽度上限、源码回退、点击切换原文） ----------
export class MermaidBlock implements Component {
  private showSource = false;
  private art: MermaidArt | null;

  constructor(
    public readonly source: string,
    private readonly opts: { maxWidth?: number } = {},
  ) {
    this.art = render(source);
  }

  toggleSource(): void { this.showSource = !this.showSource; }
  invalidate(): void { this.art = render(this.source); }

  render(width: number): readonly string[] {
    const limit = Math.max(10, Math.min(width, this.opts.maxWidth ?? 120));
    if (this.showSource) {
      return [
        "\x1b[2m── mermaid source ──\x1b[0m",
        ...this.source.split("\n").map((l) => truncateToWidth(l, limit)),
      ];
    }
    const art = this.art;
    if (!art) {
      return [
        "\x1b[33m[mermaid] unsupported diagram type; showing source\x1b[0m",
        ...this.source.split("\n").map((l) => truncateToWidth(l, limit)),
      ];
    }
    if (art.width > limit) {
      return [
        `\x1b[33m[mermaid] needs ${art.width} cols (limit ${limit}); showing source\x1b[0m`,
        ...this.source.split("\n").map((l) => truncateToWidth(l, limit)),
      ];
    }
    const ansiTheme: AnsiTheme = { ...DEFAULT_THEME, border: "2", edge: "38;5;39", title: "1;38;5;39" };
    return [
      ...toAnsi(art, ansiTheme).map((l) => truncateToWidth(l, limit)),
      ...art.warnings.map((w) => `\x1b[33m⚠ ${w}\x1b[0m`),
    ];
  }
}

// Overlay 根组件必须自己做窗口切片（overlay 不走 renderLayoutFrame，ScrollView 不会滚动）
class MermaidOverlayViewer implements Component {
  readonly capturesViewportInput = true;
  private offset = 0;

  constructor(
    private readonly block: MermaidBlock,
    private readonly tui: TuiAltScreen,
    private readonly close: () => void,
  ) {}

  invalidate(): void {}

  handleInput(data: string): void {
    const maxOffset = Math.max(0, this.block.render(1000).length - 8);
    if (matchesKey(data, "up")) this.offset = Math.max(0, this.offset - 1);
    else if (matchesKey(data, "down")) this.offset = Math.min(maxOffset, this.offset + 1);
    else if (matchesKey(data, "m")) { this.block.toggleSource(); this.offset = 0; }
    else if (matchesKey(data, "escape") || matchesKey(data, "q")) { this.close(); return; }
    this.tui.requestRender();
  }

  render(width: number): readonly string[] {
    const height = Math.max(8, Math.floor(this.tui.terminal.rows * 0.8));
    const lines = this.block.render(Math.max(20, width - 4));
    this.offset = Math.min(this.offset, Math.max(0, lines.length - (height - 4)));
    return [
      "\x1b[1m Mermaid zoom (Up/Down scroll, m source, Esc/q close)\x1b[0m",
      "",
      ...lines.slice(this.offset, this.offset + height - 4),
      `\x1b[2m line ${this.offset + 1}/${Math.max(1, lines.length)}\x1b[0m`,
    ];
  }
}

export class MermaidCard extends Container {
  private overlay?: OverlayHandle;

  constructor(private readonly block: MermaidBlock, private readonly tui: TuiAltScreen) {
    super();
    this.addChild(new MouseRegion(block, (event) => {
      if (event.type === "click" && event.button === "left") {
        block.toggleSource();
        tui.requestRender();
        return { handled: true };
      }
      return undefined;
    }));
  }

  openOverlay(): void {
    if (this.overlay) return;
    const close = () => { this.overlay?.hide(); this.overlay = undefined; };
    this.overlay = this.tui.showOverlay(new MermaidOverlayViewer(this.block, this.tui, close), {
      width: "90%", anchor: "center", margin: 1,
    });
  }
}

// ---------- 剪贴板读图（原生优先，命令行兜底） ----------
export async function readClipboardPng(): Promise<Uint8Array | null> {
  const native = getNativeClipboard();
  if (native) {
    try {
      const bytes = await native.getImage();
      if (bytes && bytes.length > 0) return bytes;
    } catch {
      // 继续尝试外部工具
    }
  }
  if (process.platform === "darwin") {
    const out = join(tmpdir(), `codex-clip-${randomUUID()}.png`);
    const script = [
      `set outPath to POSIX file "${out}"`,
      "try",
      "set pngData to the clipboard as «class PNGf»",
      "set f to open for access outPath with write permission",
      "write pngData to f",
      "close access f",
      "return \"ok\"",
      "on error",
      "return \"none\"",
      "end try",
    ].join("\n");
    try {
      const { stdout } = await execFileAsync("/usr/bin/osascript", ["-e", script], { timeout: 3000 });
      if (stdout.trim() !== "ok") return null;
      const bytes = new Uint8Array(await readFile(out));
      return bytes.length > 0 ? bytes : null;
    } catch {
      return null;
    } finally {
      await unlink(out).catch(() => {});
    }
  }
  if (process.platform === "linux") {
    const candidates: Array<[string, string[]]> = [];
    if (process.env.WAYLAND_DISPLAY) {
      candidates.push(["wl-paste", ["--no-newline", "--type", "image/png"]]);
    }
    if (process.env.DISPLAY) {
      candidates.push(["xclip", ["-selection", "clipboard", "-t", "image/png", "-o"]]);
    }
    for (const [cmd, args] of candidates) {
      try {
        const { stdout } = await execFileAsync(cmd, args, {
          encoding: "buffer",
          timeout: 3000,
          maxBuffer: 50 * 1024 * 1024,
        });
        if (stdout.length > 0) return new Uint8Array(stdout);
      } catch {
        // 工具未安装或剪贴板无 PNG；继续尝试下一个后端
      }
    }
  }
  return null;
}

// ---------- 图片展示：Kitty 内联，iTerm2 卡片 + 外部预览 ----------
async function openFileExternal(filePath: string): Promise<void> {
  if (process.platform === "darwin") {
    await execFileAsync("/usr/bin/open", [filePath], { timeout: 5000 });
  } else {
    execFile("xdg-open", [filePath], () => {});
  }
}

function makeImageCard(filePath: string, bytes: Uint8Array): Component {
  const textLines = [
    `\x1b[1m[Image]\x1b[0m ${(bytes.byteLength / 1024).toFixed(1)} KB PNG`,
    `\x1b[34;4m${filePath}\x1b[0m`,
    "\x1b[2m(click card or press Alt+o to open in Preview/external viewer)\x1b[0m",
  ];
  return new MouseRegion(
    {
      render: (w: number) => textLines.map((l) => truncateToWidth(l, w)),
      invalidate: () => {},
    },
    (ev) => {
      if (ev.type === "click") { void openFileExternal(filePath); return { handled: true }; }
      return undefined;
    },
  );
}

// ---------- 装配 TuiAltScreen + ScrollView + Editor ----------
export function createPrototype(tui: TuiAltScreen) {
  const document = new Container();
  document.addChild(new Markdown("# Codex CLI\n\n`Ctrl+V` 粘贴图片，`/mermaid` 插入图，`Alt+o` 外部预览最后一张图。", 0, 1, markdownTheme));

  const firstBlock = new MermaidBlock("flowchart LR\n  A[User] --> B{Codex}\n  B -->|Tool| C[Shell]\n  C --> B");
  const firstCard = new MermaidCard(firstBlock, tui);
  document.addChild(firstCard);

  const transcript = new ScrollView(document, { follow: "end", primary: true, scrollbar: "auto" });
  const editor = new Editor(tui, editorTheme, { paddingX: 1 });
  const root = new VStack([
    { component: transcript, grow: 1, minSize: 3 },
    { component: editor, shrink: 1, minSize: 3 },
  ]);
  tui.setLayoutRoot(root);
  tui.setFocus(editor);

  let lastImage: Uint8Array | null = null;

  editor.onSubmit = (text) => {
    editor.setText("");
    if (text.trim() === "/mermaid") {
      document.addChild(new MermaidCard(
        new MermaidBlock("sequenceDiagram\n  User->>TUI: message\n  TUI->>Agent: run"), tui,
      ));
      tui.requestRender();
    }
  };

  tui.addInputListener((data) => {
    if (matchesKey(data, "ctrl+v")) {
      void readClipboardPng().then(async (bytes) => {
        if (!bytes) return;
        lastImage = bytes;
        const tmpPath = join(tmpdir(), `codex-clip-${randomUUID()}.png`);
        await writeFile(tmpPath, bytes);
        if (getCapabilities().images === "kitty") {
          // Kitty 支持内联与滚动裁剪
          document.addChild(new Image(Buffer.from(bytes).toString("base64"), "image/png", imageTheme, { maxWidthCells: 72 }));
        } else {
          // iTerm2 或未知终端：文本占位卡片（避免 iTerm2 残影问题），并提供原图路径
          document.addChild(makeImageCard(tmpPath, bytes));
        }
        editor.insertTextAtCursor(tmpPath + " ");
        tui.requestRender();
      });
      return { consume: true };
    }
    if (matchesKey(data, "alt+o") && lastImage) {
      const p = join(tmpdir(), `codex-view-${randomUUID()}.png`);
      void writeFile(p, lastImage).then(() => openFileExternal(p));
      return { consume: true };
    }
    if (matchesKey(data, "ctrl+g")) {
      firstCard.openOverlay();
      return { consume: true };
    }
    return undefined;
  });

  return { document, transcript, editor, root, firstCard };
}

export function main() {
  const terminal = new ProcessTerminal();
  const tui = new TuiAltScreen(terminal, false, undefined, {
    mouse: true,
    wheelScrollLines: "auto",
    // 可选：启用 OSC 8 点击打开（若不传 openUrl，卡片或占位里的超链接点击无效）
  });
  createPrototype(tui);
  tui.start();
}
```

> 上面代码块可直接保存为 `src/media-demo.ts`（项目 `package.json` 需 `"type": "module"` 与 `"engines": { "node": ">=22.19.0" }`）编译运行；`main()` 已在入口文件中显式导出，接入真实入口时直接调用即可。

---

## 6. 原型实测记录（在临时目录 `/tmp/pi-research-mermaid/test-app` 执行）

1. **类型检查**：`tsc --strict --types node --module nodenext --moduleResolution nodenext --target es2022 --skipLibCheck` 对骨架代码（直接 import `getCapabilities` 的版本）0 错误通过。编译结果确认：
   - `Editor(tui, theme, options)`、`TuiAltScreen(terminal, showHardwareCursor?, logDirectory?, options?)`、`ScrollView(child, options)`、`VStack(entries, options?)` 构造参数签名全部正确；
   - `matchesKey` 支持 `"ctrl+v"`、`"ctrl+c"`、`"ctrl+g"`、`"alt+o"`、`"up"`、`"down"`、`"escape"`、`"m"`、`"q"` 等 `KeyId`；
   - `TuiInputListener` 返回 `{ consume: true }` 类型合法。
2. **Mock `Terminal` 运行 `TuiAltScreen` 实测**（`columns=110, rows=36`，预置 1×1 PNG 的 `new Image(...)` + Mermaid `Markdown`/Block，启动后 `Ctrl+G` 开 overlay、`Esc` 关 overlay 再 `stop({ preserveScreen: true })`）：

| 检测协议 | AltScreen 运行中 `getCapabilities().images` | `stop` 后 `getCapabilities().images` | 输出含图像序列 | 输出含 `[Image:` 文本 | Mermaid 框线渲染 | Overlay 开/关 |
| --- | --- | --- | --- | --- | --- | --- |
| `kitty` | `"kitty"` | `"kitty"` | 是（`\x1b_G`） | 否 | 是 | 正常（开 1 个，Esc 后 0 个） |
| `iterm2` | **`null`** | `"iterm2"`（恢复） | **否（无任何 `\x1b]1337;File=`）** | **是** | 是 | 正常 |

这直接复现并证实了 2.3 节的源码结论：**iTerm2 下 `TuiAltScreen` 从启动那一刻就关掉图像能力，全程只输出文本占位，退出后能力恢复为 `iterm2`**。

3. **剪贴板命令实测**：
   - `getNativeClipboard()` 在本机加载成功并具备 `getImage` / `getFilePaths`；剪贴板无图时安全返回空。
   - `osascript` 的 `«class PNGf»` 脚本语法在本机正确执行，剪贴板无 PNG 时进入 `on error` 分支，不生成残留文件（实现中加 `finally { unlink }` 进一步保证清理）。
   - `pngpaste` 在本机未安装（macOS 系统不预装），证实依赖它会要求用户额外 `brew install pngpaste`。
