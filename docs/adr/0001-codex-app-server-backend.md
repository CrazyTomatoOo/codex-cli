# 通过 stdio JSON-RPC 对接 codex app-server 而非 codex-sdk 或 fork Rust TUI

本项目是独立 Node.js/TypeScript TUI，通过 stdio 启动并与 `codex app-server`（JSON-RPC 2.0 变体）双向通信，协议类型用 `codex app-server generate-ts` 从本机二进制生成，并复用本机已有 Codex 登录态。

**Considered Options**: 放弃 `@openai/codex-sdk` / `codex exec --json`，因为其底层每轮重新 spawn `exec`，没有助手正文 token 级流式 delta，也没有交互式审批回调和运行中 `turn/steer` 插话。放弃 fork 官方 Rust TUI（ratatui），因为官方不接受外部 PR、私有 fork 需长期 rebase 快速演进的上游，且维护成本高。`codex app-server` 正是官方 TUI 自用的富客户端通道，原生支持流式增量、服务端审批请求、steer、fork 与历史分页。

**Consequences**: 需处理 stdio 消息不含 `"jsonrpc":"2.0"` 字段、审批是带 `id` 的 server→client request（必须回复）、部分方法需开启 `capabilities.experimentalApi`、以及跨版本 schema 兼容问题。目标版本锚定 Codex `0.180.x`。
