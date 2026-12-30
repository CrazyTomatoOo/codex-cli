# 采用 pi-tui 的 TuiAltScreen 全屏渲染模型

界面基于 pi-tui `1.12.x` 的 `TuiAltScreen`，使用固定底部 composer/footer 加独立 `ScrollView` 时间线布局，而不是依赖终端原生 scrollback 的 `TuiMainScreen`。

**Considered Options**: `TuiMainScreen` 保留终端原生滚动与 Cmd+F（pi-coding-agent 采用此路线），但不利于固定状态栏/固定输入区、精细折叠交互与高信息密度仪表盘布局，且宽度变化时可能整段重绘。`TuiAltScreen` 自管 viewport 与滚动，pi-tui 已内建鼠标滚动、滚动条、OSC 133 跳转、OSC 52 拖选复制与 overlay，可规避官方 Codex alt-screen 在滚动/复制上的实现缺陷，上限更贴合“美观 + 高信息密度”的目标。

**Consequences**: 所有主时间线组件必须遵守 `render(width)` 宽度约束与缓存失效语义；iTerm2 图片在 AltScreen 滚动重绘下的限制需要专门方案处理；终端原生 Find 只能搜到可见行，需评估应用内搜索或导出方案（列入规格范围考量）。
