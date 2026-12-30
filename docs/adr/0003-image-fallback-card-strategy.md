# 受限终端使用半块缩略图降级而非原生位图或纯文本占位

图片展示按终端能力分层：在 Kitty graphics 协议终端（Kitty / Ghostty / WezTerm 等）下，使用 pi-tui 原生 `Image` 内联（非 PNG 经 `photon-node` 转码）；在 iTerm2、Terminal.app 等不支持或受限的终端下，标准密度默认用 ANSI 半块字符 `▀` + 真彩色渲染纯文本缩略图，紧凑密度档或极窄屏（<40 列）降级为纯文本信息卡片。两种非 Kitty 形态都提供一键调用系统查看器打开原图。

**Considered Options**: pi-tui 的 `TuiAltScreen` 在启动时会将 iTerm2 图片能力无条件覆写为 `null`（因其协议无法删除 placement 或按源裁剪，重绘易留残影），因此在 `TuiAltScreen` 内使用原生 iTerm2 内联位图不可行。纯文本占位卡片虽然简单，但对编码 Agent 高频的截图调试场景“只有路径、没有视觉信息”，违背高信息密度目标。直接手写 `\x1b]1337` 序列绕过框架会半图越界、残影或闪烁，明确排除。ANSI 半块缩略图本质是普通彩色字符串行，天然支持滚动、视口裁剪、Overlay 遮挡且零残影。

**Consequences**: 需要引入轻量 PNG/JPEG 解码与等比 fit-box 缩放逻辑（禁止触达高度上限后拉伸纵横比），建议内嵌半块缩略图默认高度预算在 12–14 行内；非 PNG 数据在转码/解码时与 Kitty 转码器复用同一解码路径。
