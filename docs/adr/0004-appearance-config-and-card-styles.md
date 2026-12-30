# 卡片样式与外观主题开放可配并独立存放于 tui.toml

结构化卡片的视觉容器样式不做单一固定形态，而是同时内建 `framed`（圆角细边框轻卡片）与 `rail`（左侧色条无框卡片）两种 `Card Style`；暗色主题同时内建 `tokyo`、`graphite`、`ocean` 三套并允许用户在 TOML 中覆盖语义色扩展。用户外观配置（主题、`card_style`、context 指示样式、启动默认密度）存放在 `$CODEX_HOME/tui.toml`（默认 `~/.codex/tui.toml`），运行时用 `/theme`、`/card-style` 等命令切换后写回该文件，而 `/density` 仅作用于当前会话。

**Considered Options**: 只保留单一固定外观（实现最简单，但不同用户对框线密度与色彩冷暖的偏好差异很大，原型评审中用户对 V1/V2 两种风格都表示可接受并要求可切换）；或者把外观字段直接写进 Codex 官方 `~/.codex/config.toml`（会与官方 CLI/app-server 的配置 schema 冲突或污染上游配置，升级风险高）。独立 `tui.toml` 既能随 `CODEX_HOME` 迁移，又隔离了官方配置演进风险。语义色 token 覆盖（而非让用户写整套组件样式）保证自定义主题不会破坏卡片层级与对比度约束。

**Consequences**: 所有组件渲染必须从当前激活的主题 palette 取语义色（包括代码高亮、diff 行内差异与 Mermaid 图元颜色），切换主题时需重新生成代码高亮样式，但流式 Markdown 仍不得用 `invalidate()` 触发词法全量重排（应按 `theme` 版本号使外观缓存失效）。配置文件写入需原子替换，避免半写状态导致下次启动解析失败回退。
