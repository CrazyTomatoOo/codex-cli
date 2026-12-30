# 全局快捷键总表、斜杠命令清单与自定义键位配置（定稿）

来源：Wayfinder 票据「定夺：全局快捷键总表、斜杠命令清单与自定义键位配置」（GitHub issue #13，用户已确认全部推荐方案）。本规范是全局按键路由优先级、快捷键与 `/` 命令表的**唯一权威索引**；其他规格中的审批最小否定、Steer 回车等具体行为与本表的优先级层级配合使用。

## 1. 集成架构：单一 `KeybindingsManager`

- 把 pi-tui 的 `TUI_KEYBINDINGS` 与本 TUI 自定义动作定义 `CUSTOM_KEYBINDINGS`（动作 ID 统一使用 `"codex.*"` 前缀，如 `"codex.card-mode-enter"`）合并成 `KeybindingDefinitions`，通过 TypeScript 声明合并（`declare module "@earendil-works/pi-tui"` 扩展 `Keybindings` 接口，遵循库官方 downstream declaration merging 约定）获得类型支持。
- 在创建 `TuiAltScreen` **之前**：
  1. 读取 `$CODEX_HOME/tui.toml` 的 `[keybindings]` 得到用户覆盖；
  2. 经过本文第 4 节的校验、冲突清理后构造 `KeybindingsManager`（使用 `new KeybindingsManager(definitions, sanitizedUserBindings)`）；
  3. 调用 `setKeybindings(manager)` 设为 pi-tui 全局单例。这样 `Editor`、`TuiAltScreen` 内部调用的 `getKeybindings()` 也会读取同一份配置（包括用户对 `tui.altScreen.*` 等内建键的修改）。
- **pi-tui 内建监听优先级事实（实现时遵守）**：`TuiAltScreen` 在构造函数中通过 `this.addInputListener((data) => this.handleViewportInput(data))` 注册了第一个输入监听器（早于应用层后续注册的监听器，`Set` 按插入顺序执行且 `{ consume: true }` 中止传播）。
  - 因此 `tui.altScreen.*` 键位（`search`、`pageUp`/`pageDown`、`previousPrompt`/`nextPrompt`、`top`/`bottom`）由库优先消费，应用自定义监听器**不要重复绑定同一键位**。
  - 全屏下 `pageUp`/`pageDown` 滚主时间线视口是 pi-tui 刻意设计（shadow Editor 的未修饰 `pageUp`/`pageDown`），本规范保留。用户若想还给输入框可自己在 `tui.toml` 把 `"tui.altScreen.pageUp"` 设为 `[]`。
  - `tui.altScreen` 的 `searchNext`/`searchPrevious`/`searchClose` 只在 `activeSearch` 搜索浮层聚焦时消费，故普通态的全局 `Ctrl+G` 打开全文阅读器不会与其冲突。
  - 应用层的全局按键监听统一在 `tui` 上注册（在 `tui.stop()` 或退出清理时调用 `addInputListener` 返回的取消订阅函数解绑，防泄漏）。

## 2. 焦点模型与卡片选择态（Card Selection Mode）

### 2.1 三种焦点状态

1. **编辑态（默认，`cardMode === false`）**：焦点常驻 `Editor`，所有普通可打印字符直接进输入框，不拦截任何字母。`Tab` 交给 Editor 的 `tui.input.tab` 做原生补全；`Enter` 按输入规则提交/插话。
2. **卡片选择态（`cardMode === true`）**：通过动作 `codex.card-mode-enter`（默认键 **`Ctrl+O`**）进入或再次按 `Ctrl+O` 退出（toggle 对称开关）。
   - 进入时设置 `cardMode = true`，`selectedId` 选定为当前视口顶部最近的一张已挂载普通卡片（跳过顶部收拢占位条与空 `Spacer`），给卡片 accent 高亮边框和 `▸` 指示，并调用 `tui.setFocus(selectedCardComponent)`（同时由应用级输入监听根据 `cardMode` 统一路由选卡按键）。Footer 显示 `选卡中` 小徽标。
   - **选卡态按键表**（此时字母键不进入 Editor）：

     | 按键 | 行为 |
     |---|---|
     | `↓` / `j` / `Tab` | 下一张已挂载普通卡片 |
     | `↑` / `k` / `Shift+Tab` | 上一张已挂载普通卡片 |
     | `Enter` 或 `Space` | 展开/收起选中卡（写入 `pinned-open` / `pinned-closed`） |
     | `f` 或 `Ctrl+G` | 打开选中卡全文查看器（Full-view Overlay） |
     | `c` | 复制选中卡纯文本原文到剪贴板（走统一 `writeClipboardText` 防截断助手，弹 toast） |
     | `o` | 若卡片关联本地文件/图片则调用系统查看器外部打开；否则 toast 提示该卡片无外部打开对象 |
     | `r` | 清除全部手动固定态（Pin Override 全部恢复 `auto`，同 `/reset-pins`） |
     | `?` | 打开快捷键与 `/` 命令速查面板（仅选卡态允许裸 `?`） |
     | `Esc` 或 `Ctrl+O` | 退出选卡态，焦点归还 `Editor`（不清文字、不中断 Turn） |

   - 选卡态下未列出的普通字符按键由全局路由**消费掉但不做动作**（防止在选卡时误往别处插入字符），`Esc` 正常退出。
3. **模态 Overlay / 内建搜索态**：弹窗打开时焦点在弹窗组件；内建搜索打开时焦点在其内建 `Input`（`activeSearch.overlay`）。由 `TuiAltScreen` 自身的 `shouldDeferViewportInput()` 与内建键路由自然豁免全局视口滚动键；我们的应用监听在遇到弹窗或内建搜索聚焦时只处理本节明确列出的全局兜底（如 `Ctrl+C`），不抢弹窗按键。

### 2.2 鼠标与焦点联动

- 鼠标单击卡片眉栏始终展开/收起（不要求先进入选卡态）；鼠标单击卡片时顺带把 `selectedId` 设为该卡（但不强制进入 `cardMode`），卡片对应按钮区域（`全文`、`复制`、链接等）按各自按钮动作响应（`event.x` 命中区域优先于眉栏通用切换）。
- **鼠标点击 `Editor` 输入区**：立即退出 `cardMode` 并把焦点交回 `Editor`，让用户点一下就能直接打字。
- 若被选中的卡片因挂载窗口收拢（`performance-and-windowing.md`）被卸载，`selectedId` 清空为 `null` 并保持当前 `cardMode`（下次按 `↓`/`j` 自动定位到第一张可见卡）。

## 3. 统一 Esc 与 Ctrl+C 优先级总表（全局唯一权威）

### 3.1 `Ctrl+C` 优先级（从高到低，命中即返回 `{ consume: true }`）

1. **有活动鼠标选区文本**：`tui.hasActiveSelection()` 为 `true` → 调用 `await tui.copyActiveSelectionToClipboard()` 复制选中内容并 `tui.resetTextSelection()`，显示 toast `已复制选中内容`。不中断 Turn、不关弹窗、不退出。
2. **有模态弹窗或内建搜索浮层打开**：执行该弹窗的最小否定或关闭：
   - 审批/权限弹窗：等同其 `Esc`（若处于 `v` 全态预览，先退回预览；否则 `decline`；提问回空 `answers`；elicit 回 `decline`）。
   - 全文查看器 / 日志信息 Overlay / 选择器 Overlay：关闭弹窗（或等效 `tui.select.cancel`）。
   - 内建搜索浮层：关闭搜索（`closeSearch` 逻辑），`Editor` 草稿不动。
   - **绝不直接退出 TUI**。
3. **卡片选择态（`cardMode === true` 且无弹窗）**：退出选卡态回到 `Editor`。
4. **有活跃 `activeTurnId`（Turn 运行中）**：发送 `turn/interrupt` 中断当前 Turn（1.5 秒本地防抖，忽略 `-32600 no active turn`）。
5. **空闲（无活跃 Turn）**：第一次按仅显示 toast/状态提示 `再按一次 Ctrl+C 退出`（2 秒时间窗内第二次按才执行优雅退出流程；时间窗外重新计为第一次）。

### 3.2 `Esc` 优先级（从高到低）

1. **模态弹窗**：按弹窗自身规则（审批在 `v` 全态先退回预览、预览态 `Esc`=`decline`；提问 `Esc` 回 `{ answers: {} }`；elicit `Esc`=`decline`；elicit/审批的 `cancel` 永不绑 `Esc`；全文查看器关闭；`SelectList` 选择器取消）。
2. **内建搜索浮层聚焦**：关闭搜索框（内建 `tui.altScreen.searchClose` = `escape` 已处理；应用监听检测到已关闭后同样 `consume` 防漏进 Editor 清草稿）。注意 `interaction-approvals-steer.md` 提到审批弹窗全态 `Esc` 退回预览属第 1 层弹窗规则，与此完全一致。
3. **卡片选择态**：退出选卡态回 `Editor`。
4. **Editor 补全菜单打开**：关闭补全菜单（交 Editor 原生处理）。
5. **Editor 有文字**：只清空 `Editor` 文字（保留 Chip 附件栏，不中断运行中 Turn）。
6. **Editor 为空且有 `activeTurnId`**：发送 `turn/interrupt` 中断当前 Turn（同防抖规则）。
7. **其他情况**：无操作（若事件未被前面组件消费则不额外做事）。

### 3.3 剪贴板图片粘贴 `Ctrl+V` 细则（对齐修正原型行为）

- `Ctrl+V` 触发剪贴板读图（pi-tui `getNativeClipboard().getImage()` 优先，macOS `osascript` 或 Linux `wl-paste`/`xclip` 兜底，沿用既有规范）。
- 读到图片数据 → **返回 `{ consume: true }`**，图片落临时文件加入 Chip 附件栏。
- 未读到图片（剪贴板是文本或为空）→ **返回 `undefined` 不消费该事件**，交给终端原生 bracketed paste 或 Editor 默认路径处理，绝不吞掉用户粘贴纯文本的操作。`Ctrl+V` 图片结果返回是异步 Promise 时的处理：在 `addInputListener` 中同步先返回 `undefined` 仅当确定无图不便，推荐采用**终端 bracketed paste 原生处理文本粘贴，同时鼠标右键粘贴或快捷键 `Ctrl+V` 在检测到图片时拦截**——为保证异步不竞态，首版采用实现上可靠的策略：全局监听遇到 `Ctrl+V` 先消费（`consume: true`）并异步读剪贴板：**读到图片入 Chip 附件栏；读不到图片时把剪贴板文本（经原生剪贴板读文本或 `getNativeClipboard().getText()` 若存在则插入文本）插入 Editor 光标处作为文本粘贴**（即手动实现文本回退插入 `editor.insertTextAtCursor(text)`，而不是把事件留给 Editor 二次处理导致双份粘贴或吞字）。这样 Ctrl+V 既能贴图又能贴文本，且无竞态无双份。

## 4. 快捷键总表与键位作用域

### 4.1 普通编辑态 / 全局动作键表

| 动作 ID | 类型 | 默认键（`KeyId`） | 作用 |
|---|---|---|---|
| `codex.queue-input` | 自定义 | `alt+enter` | 运行中把当前文本+Chip 附件放入本地待发队列（消费 `\x1b\r` 优先于 Editor 换行分支；换行用 `shift+enter`、`ctrl+j` 或行尾 `\`+回车） |
| `codex.card-mode-enter` | 自定义 | `ctrl+o` | 进入/退出卡片选择态 |
| `codex.open-card-full` | 自定义 | `ctrl+g` | 打开当前选中卡（无选中卡则视口顶部第一张普通卡）的全文查看器（仅非内建搜索态） |
| `codex.density-cycle` | 自定义 | `f5` | 循环切换三档密度（会话级） |
| `codex.defer-request` | 自定义 | `ctrl+t` | 对称切换：有请求弹窗时挂起回上下文；无弹窗但有挂起请求时恢复队首挂起请求（对应动作别名概念 `resume-deferred-request` 由同一绑定兼顾，不单占键） |
| `codex.help-open` | 自定义 | `f1` | 打开快捷键与 `/` 命令速查面板（同 `/help`） |
| `tui.altScreen.search` | 内建 | `ctrl+shift+f` | 打开内建搜索（`Ctrl+F` 留给 Editor 光标右移） |
| `tui.altScreen.previousPrompt` | 内建 | `["ctrl+shift+up", "ctrl+up"]` | 上一条你的消息（OSC 133） |
| `tui.altScreen.nextPrompt` | 内建 | `["ctrl+shift+down", "ctrl+down"]` | 下一条你的消息 |
| `tui.altScreen.pageUp` | 内建 | `pageUp` | 主时间线向上滚一页 |
| `tui.altScreen.pageDown` | 内建 | `pageDown` | 主时间线向下滚一页 |
| `tui.altScreen.top` | 内建 | `ctrl+home` | 滚到最顶部 |
| `tui.altScreen.bottom` | 内建 | `ctrl+end` | 滚到底部并恢复吸底（白名单场景） |

- 内建以下默认空数组 `defaultKeys: []` 的键位保持 `[]`（用户可在 `tui.toml` 自行赋值）：`tui.altScreen.halfPageUp`、`tui.altScreen.halfPageDown`、`tui.altScreen.lineUp`、`tui.altScreen.lineDown`、`tui.editor.historyPrevious`、`tui.editor.historyNext`。
- `/reload-keys` 和 `/reconnect` 等少数动作默认**不绑全局快捷键**（只走 `/` 命令与界面按钮，避免占用稀缺的 Ctrl 组合；用户可在 `tui.toml` 自行给 `"codex.reconnect"` 分配键，例如其配置模板中可自定义）。`codex.reconnect`、`codex.search-full`、`codex.expand-collapsed-history` 等命令型动作若纳入 `CUSTOM_KEYBINDINGS` 供用户配置，其 `defaultKeys` 设为 `[]`（默认走 `/` 命令触发，用户想绑键时在 `tui.toml` 配置即可）。

### 4.2 其他作用域键表（与全局/编辑态完全隔离）

- **卡片选择态**：见第 2.1 节选卡态表。
- **审批 / 权限弹窗态**：`y`（批准一次/仅本轮）、`s`（本会话允许/授予）、`p`（execpolicy 持久规则，仅存在该项时）、`n`（拒绝）、`v`（就地展开/收起完整命令或 diff 预览）、`1`–`9`（直接选中第 N 个决策项并确认；文本输入态数字正常进输入框）、`↑↓`+`Enter`、鼠标点击、`Esc`/`Ctrl+C`（最小否定）。规则细节见 `interaction-approvals-steer.md`。
- **MCP URL elicit 弹窗态**：`o`（打开浏览器链接不关窗）、`y`/`Enter`（我已完成）、`n`/`Esc`（拒绝）。
- **全文查看器态**（根组件 `capturesViewportInput = true`）：`↑`/`↓` 滚动 1 行，`←`/`→` 横移 12 列，`PageUp`/`PageDown` 翻页，`Home`/`End` 顶/底，`0` 横向复位，`m` 切换软换行/横向滚动，`c` 复制纯文本，`q`/`Esc`/`Ctrl+C` 关闭。
- **`/search-full` 全文搜索结果浮层态**（自定义小悬浮结果窗）：
  - 该浮层内动作 ID：`codex.search-next-full`（默认键 `enter`，仅此浮层作用域内生效）与 `codex.search-prev-full`（默认键 `shift+enter`，仅此浮层内生效）；`Esc`/`q` 关闭结果浮层并退出结果导航态。
  - 浮层底部按钮 `[向更早多拉 10 轮]` 对应动作 `codex.load-older-and-search`（`defaultKeys: []` 默认仅鼠标点击按钮触发，也可由用户配置；在浮层打开期间也可按 `ctrl+l` 若用户自定义，默认不绑定额外 Ctrl 键）。
- **Editor 受保护默认键（我们的自定义默认键不占用）**：`ctrl+a`、`ctrl+b`、`ctrl+e`、`ctrl+f`、`ctrl+d`、`ctrl+k`、`ctrl+u`、`ctrl+w`、`ctrl+y`、`alt+y`、`alt+b`、`alt+f`、`alt+d`、`ctrl+-`、`ctrl+]`、`ctrl+alt+]`、`shift+enter`、`ctrl+j`、`tab`（编辑态）、`backspace`、`delete` 与方向键。

### 4.3 快捷键速查面板（Help Overlay，与 `/help` 合并）

- **同一组件**：按 `F1`（或选卡态 `?`）与执行 `/help` 打开完全相同的 Overlay 实例。
- **尺寸与外观**：居中圆角框，宽度 `min(96 列, 可用宽 × 94%)`，高度 `min(屏高 × 80%, 内容需要高度)`，低饱和或 accent 细边框，跟随当前主题 `cardBg` 背景。
- **两个分区标签**：顶部 `[快捷键]` 与 `[/ 命令]`，用 `Tab` / `Shift+Tab` 或 `←`/`→` 切换，也支持鼠标点击切换。
- **快捷键分区内容**：按分组显示三列（名称列 + 当前键位列 + 说明列），**键位列实时读取 `manager.getKeys(actionId)`**（用户改过配置或重载后显示真实当前键位，空数组显示 `未绑定`）：
  1. 当前上下文对应分组排最前，带 `当前` 小徽标。
  2. 其余分组顺序：`全局与搜索` → `时间线视口与 Prompt 跳转` → `卡片选择态` → `审批与请求弹窗` → `内置编辑键（精简常用）`。
  - 编辑态内置键精简展示：光标移动（方向键/`Ctrl+B`/`Ctrl+F`/`Ctrl+A`/`Ctrl+E`）、换行（`Shift+Enter`/`Ctrl+J`/行尾 `\`+回车）、撤销（`Ctrl+-`）、删除词（`Ctrl+W`/`Alt+D`）、补全（`Tab`）与 `Ctrl+V` 粘贴（图或文）。
- **`/` 命令分区内容**：列出全部斜杠命令（含别名注在名称后括号里）、`argumentHint` 参数提示与一句话说明；分区底部固定 1 行 dim 说明：`提示：从菜单选中命令后，无参命令直接 Enter 执行；Esc 关闭菜单或面板`。
- **底部过滤与导航交互**：
  - 面板底部有 1 行过滤框：直接输入字母/数字即作为过滤子串（匹配动作名、命令名、说明或当前键位名，大小写不敏感）即时过滤当前分区列表。
  - `↑`/`↓`/`PageUp`/`PageDown` 滚动列表（过滤框聚焦时 `↑↓` 仍用于滚动列表），`Home`/`End` 首末行。
  - `Esc`：过滤框非空时先清空过滤文字并保留面板；过滤框为空时关闭面板并归还打开前的焦点。`Ctrl+C` 遵循第 3.1 节弹窗规则关闭面板。右上角 `[关闭]` 按钮可鼠标点击关闭。面板内不绑定裸 `q` 关闭（避免无法输入 `q` 做过滤，如过滤 `quit`），统一用 `Esc` 或鼠标关闭。

## 5. 首版 `/` 斜杠命令完整表

存储对象格式：pi-tui `SlashCommand`（`name` 不含前导 `/`，字段 `name`、`description`、`argumentHint`、`getArgumentCompletions`），传入 `new CombinedAutocompleteProvider(commands, process.cwd())` 后调用 `editor.setAutocompleteProvider(...)`。

| 命令（别名） | `name` / 别名 | `argumentHint` | 行为与执行时机 | 参数补全 `getArgumentCompletions` |
|---|---|---|---|---|
| `/new` | `new` | — | 开启新会话（`thread/start`；当前有活跃 Turn 时按生命周期规则提示先完成/中断，不强制切） | — |
| `/resume` | `resume` | `[threadId]` | 无参打开 `/resume` 历史会话选择器；带 `threadId` 直接走恢复流程 | — |
| `/retry` | `retry` | — | 重试最近一个 `failed` Turn（同失败卡 `[重试]` 语义与前置保护） | — |
| `/reconnect` | `reconnect` | — | 手动触发断连重连（重置退避计数并立即开始第 1 次尝试；已连接时 toast 提示连接正常） | — |
| `/quit`（`/exit`） | `quit`（别名 `exit`） | — | 立即执行优雅退出（绕开空闲双击 Ctrl+C 确认） | — |
| `/model` | `model` | `[modelId]` | 无参弹出 `model/list` 模型 `SelectList` 选择器；选定或带参时设置**当前会话后续 `turn/start` 的 model 覆盖**（不写回 `tui.toml`），Footer 更新显示 | 异步调 `model/list` 返回 `{ label: modelId, value: modelId }` 候选（设超时与缓存） |
| `/density` | `density` | `[compact\|standard\|verbose]` | 无参循环切档（同 `F5`），带参切到指定档（仅会话级，保留 Pin Override） | 三项档位（带简短中文说明） |
| `/theme` | `theme` | `[themeName]` | 无参弹 `SelectList` 实时预览（光标移动即切，Esc 恢复原主题，Enter 确认写回 `tui.toml`）；带参直接切换并原子写回 `tui.toml` | 内置 `tokyo`/`graphite`/`ocean` + 配置中的自定义主题名 |
| `/card-style`（`/style`） | `card-style`（别名 `style`） | `[framed\|rail]` | 无参在两种卡片样式间切换并写回 `tui.toml`；带参切到指定样式并持久化 | `framed`、`rail` |
| `/context-style` | `context-style` | `[bar\|ring]` | 无参循环切换 context 指示样式并写回 `tui.toml`；带参切到指定样式 | `bar`、`ring` |
| `/expand-all` | `expand-all` | — | 当前已挂载普通卡片全部设为 `pinned-open` | — |
| `/collapse-all` | `collapse-all` | — | 当前已挂载普通卡片全部设为 `pinned-closed` | — |
| `/reset-pins` | `reset-pins` | — | 清除全部手动固定态（同选卡态 `r`），恢复当前密度档默认 | — |
| `/search` | `search` | `[关键词]` | 无参打开内建搜索；带参打开并预填关键词 | — |
| `/search-full` | `search-full` | `[关键词]` | 无参打开全文搜索输入浮层；带参直接搜并跳首个命中卡 | — |
| `/prompt-prev` | `prompt-prev` | — | 跳到上一条用户消息（OSC 133 逻辑） | — |
| `/prompt-next` | `prompt-next` | — | 跳到下一条用户消息 | — |
| `/export` | `export` | `[路径] [--compact] [--images] [--force]` | 导出 Markdown 文件（路径默认 cwd，未加 `--force` 不覆盖已存在文件；规则见 `search-and-export.md`） | 不提供文件路径参数补全（避免慢 IO 卡顿，用户自行输入路径） |
| `/export-clipboard`（`/copy-session`） | `export-clipboard`（别名 `copy-session`） | — | 将完整归档版 Markdown 写入系统剪贴板 | — |
| `/reload-keys` | `reload-keys` | — | 重新读取 `tui.toml` 的 `[keybindings]` 并调用 `manager.setUserBindings(...)` 立即热生效，更新速查面板显示与冲突警告 | — |
| `/logs` | `logs` | — | 弹出只读信息 Overlay 显示 stderr 日志文件绝对路径与末尾 20 行（`c` 复制路径、`o` 外部打开日志文件、`Esc`/`q` 关闭） | — |
| `/help` | `help` | — | 打开快捷键与 `/` 命令速查面板（与 `F1` 同一组件） | — |

- 别名展开：在 `CombinedAutocompleteProvider` 的候选列表中把别名也作为独立候选项（`value`/`label` 用别名，说明里标 `别名，同 /xxx`），提交解析时统一映射回主命令名处理。

### 5.1 补全菜单与 Enter/Esc 行为

- 使用 pi-tui `Editor` 原生补全状态机：补全菜单打开时按 `Enter` 走 `autocompleteState` 分支**确认补全项**（把命令文本填入输入框），而不是直接提交执行。
  - 无参命令从菜单选中填入后再按一次 `Enter` 即提交执行；已在输入框输全命令且菜单关闭时按一次 `Enter` 执行。
  - 带参命令选中后光标位于参数输入位置（`argumentHint` 提示），输入参数后按 `Enter` 提交。
  - `Tab`（未开菜单时）触发原生 `handleTabCompletion`；`↑↓` 在菜单内移动选择；`Esc` 关闭补全菜单（走 Esc 层级第 4 位）。
- **行尾反斜杠换行**：Editor 原生支持光标前为 `\` 时按 `Enter` 删掉 `\` 并插入换行（源码已确认），作为除 `Shift+Enter`/`Ctrl+J` 之外的第三个换行方式。

### 5.2 `onSubmit` 命令解析与未知命令兜底

- 当 `text.trimStart().startsWith("/")` 时视为命令候选：先 `trim()`，若前面有用户刻意加的前导空格则**不当命令处理**，直接当普通消息文本发给模型（这是给模型发送以 `/` 开头文本的 escape hatch）。
- 命令拆分：第一个空白字符前为命令名（去掉前导 `/`），剩余部分用支持双引号与转义的轻量分词器拆成参数 token 数组（双引号内空格保留， `\"` 转义为 `"`，`\\` 转义为 `\`）。
- 匹配主命令名或别名（大小写敏感，统一小写）。匹配成功：消费并执行对应逻辑，**清空 `Editor`**（但若执行因前置保护失败且需要保留参数修改，如 `/export` 文件已存在失败，保留原文并在 toast 提示原因——定规则：`/export`、`/resume` 因用户路径/冲突未成功时保留输入框原文方便改；`/quit`、`/density`、`/theme` 等已明确执行的清空输入框）。
- 匹配不到命令：**不发送给模型**，在底部 toast 提示 `未知命令 /<name>（输入 /help 查看命令）`，**保留 Editor 原文不清空**。

## 6. `$CODEX_HOME/tui.toml` 中 `[keybindings]` 规范与容错

### 6.1 TOML 格式

位于顶层 `[keybindings]` 表（与 `[appearance]`、`[notifications]` 平级）。动作 ID 含 `.`，TOML 键名**必须加双引号**。三种合法值：

```toml
[keybindings]
"codex.card-mode-enter" = "ctrl+o"                              # 1. 单个键字符串
"tui.altScreen.previousPrompt" = ["ctrl+shift+up", "ctrl+up"]   # 2. 多候选键字符串数组
"codex.density-cycle" = []                                      # 3. 空数组 [] = 禁用该动作快捷键
# 不写某行 = 继承代码内置 defaultKeys
```

- 键位字符串使用 pi-tui `KeyId` 语法（如 `"ctrl+g"`、`"alt+enter"`、`"shift+tab"`、`"f5"`）。加载时做轻量归一化：修饰符统一转小写并排序规范（如 `"Ctrl+Shift+F"` → `"ctrl+shift+f"`），首尾空白 trim。修饰符仅允许 `ctrl`、`alt`、`shift`（不支持用户随便写 `cmd`/`super` 到 TOML 字段——提示用终端可识别的修饰符）。

### 6.2 校验、容错与 `/reload-keys` 热重载

- 清洗函数 `sanitizeKeybindings(raw: unknown): { userBindings: KeybindingsConfig; warnings: string[] }`：
  - `raw` 非对象（例如数组）→ 整体忽略返回 `{}` 并记警告。
  - 遍历每个键值对：
    - 键名（动作 ID）不在合并定义表中（`TUI_KEYBINDINGS` 与 `CUSTOM_KEYBINDINGS` 之外）→ 忽略该项并记录警告 `未知快捷键动作 ID: <id>`。
    - 值是字符串或字符串数组（或空数组 `[]`）→ 校验每个元素为非空合法 `KeyId` 形式（不含内嵌空格除 `"space"` 外、修饰符拼写正确、可匹配主键名/特殊键枚举）；合法的元素保留，非法的元素剔除并记警告。
    - 其他类型（数字、布尔、表）→ 忽略该项并记警告。
  - 空数组 `[]` 直接保留（含义为显式禁用此键绑定）。
- **启动时机**：启动读取并 `setKeybindings(...)` 在 `TuiAltScreen` 创建前完成；若 warnings 非空，写入日志文件并在 TUI 首屏就绪后弹一次非致命 toast（如 `快捷键配置有 N 处问题已忽略并回退，详情见 /logs`），绝不阻断启动。
- **冲突检测与处理（两级）**：
  1. 作用域级自写检查（比库内建 `getConflicts()` 更完整，因为库内建只检查用户自定义条目之间直接同键、不管默认键交叉）：
     - 用 `manager.getResolvedBindings()` 获取清洗后各动作的最终键列表，按动作所属键位作用域分组（`全局编辑态`、`卡片选择态`、`内建搜索框态`、`审批弹窗态`、`MCP URL 态`、`全文阅读器态`、`全文搜索浮层态`）。
     - 同一作用域内若两个不同动作分到同一个键（且这两个键位都由用户配置引发冲突，或用户配置与另一用户配置冲突）→ **把该冲突键从这两个动作在用户配置里的赋值中同时移除**（若移除后用户列表为空则回退检查是否仍冲突，若仍冲突则该动作键列表置空禁用）并记入警告。内建 `TuiAltScreen` 监听先于应用监听消费的场景（如用户把自定义 `codex.*` 键改绑成 `ctrl+shift+f`）也归为冲突并从自定义动作上摘除该键，避免按键被内建静默吃掉。
  2. 对**用户显式把全局动作绑到 Editor 保护键**（如 `"ctrl+f"`）：**允许生效**（用户显式覆盖内建编辑键是正当需求），不摘除，但记入非致命提示列表并在速查面板该行键位旁显示 dim 徽标 `[覆盖编辑键]`。
- **冲突视觉标记**：存在被摘除冲突键的动作在速查面板中名称旁标红色 `[配置冲突]`，详情提示去 `tui.toml` 修改或运行 `/reload-keys`。
- **热重载**：执行 `/reload-keys` 时重新读取 `$CODEX_HOME/tui.toml` 的 `[keybindings]` 表 → 走同一个 `sanitizeKeybindings` 与冲突摘除逻辑 → 调用 `manager.setUserBindings(cleaned)` 立即生效（不重建 `Editor` 或时间线）→ 清除 `/help` 缓存并重算当前键位显示 → toast 汇报「已重载快捷键配置（生效 N 项自定义，警告 M 条）」。改 `tui.toml` 其他表（外观等）仍推荐重启或用对应外观命令即时改。
