# codex-cli

基于 [pi-tui](https://github.com/earendil-works/pi) 构建的 Codex 终端交互界面（TUI）。

通过 pi-tui 的组件化终端渲染与差量更新能力，为 OpenAI Codex 提供更流畅、可定制的终端对话与编程体验。

> 项目目前处于初始化阶段，功能与接口正在建设中。

## 特性规划

- **终端对话界面**：基于 pi-tui 构建的消息流、输入框、快捷键与滚动视图
- **Codex 集成**：连接 Codex（CLI / App Server / SDK），支持流式输出与多轮会话
- **工具调用展示**：清晰呈现命令执行、文件修改、补丁预览等 Agent 工具调用过程
- **审批与交互**：在终端内直接处理命令执行确认、权限审批等交互请求
- **会话管理**：支持会话恢复、历史记录与上下文管理

## 技术栈

- **运行时与语言**：Node.js (>= 20) + TypeScript
- **终端 UI**：[pi-tui](https://www.npmjs.com/package/@earendil-works/pi-tui)（`@earendil-works/pi-tui`）
- **后端 Agent**：[OpenAI Codex](https://github.com/openai/codex)（`@openai/codex`）

## 快速开始

### 环境要求

- Node.js >= 22.19.0
- 已安装并登录 Codex CLI，或配置了可用的 OpenAI API Key

### 本地开发

> 以下脚本为预期约定，待项目脚手架搭建完成后可用。

```bash
# 安装依赖
npm install

# 开发模式运行
npm run dev

# 构建
npm run build
```

## 项目结构（规划）

```text
src/
├── index.ts          # CLI 入口
├── app.ts            # 应用主循环与状态管理
├── ui/               # 基于 pi-tui 的界面组件（消息列表、输入框、状态栏等）
└── codex/            # Codex 后端通信与会话封装
```

## Roadmap

- [ ] 搭建 TypeScript 工程与 pi-tui 最小可运行 Demo
- [ ] 接入 Codex 后端，打通流式对话链路
- [ ] 实现工具调用与审批交互界面
- [ ] 完善快捷键、主题与会话持久化

## License

[MIT](./LICENSE)
