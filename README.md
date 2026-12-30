# codex-tui

基于 [pi-tui](https://github.com/earendil-works/pi) 构建的 Codex 终端界面（TUI）。

通过 pi-tui 的组件化终端渲染与差量更新能力，为 OpenAI Codex 提供更流畅、可定制的终端对话与编程体验。

> 当前进度：Phase 1（工程骨架 + 协议基座 + 最小纯文本对话闭环）已打通，后续阶段按 `docs/spec/README.md` §5 推进。

## 特性规划

- **终端对话界面**：基于 pi-tui 的流式消息时间线、底部输入框与固定两行状态栏
- **Codex 集成**：通过 stdio JSON-RPC 连接专属 `codex app-server` 子进程（ADR-0001）
- **工具调用展示**：清晰呈现命令执行、文件修改、补丁预览等 Agent 工具调用过程
- **审批与交互**：在终端内直接处理命令执行确认、权限审批等交互请求
- **会话管理**：支持会话恢复、历史记录与上下文管理

## 技术栈

- **运行时与语言**：Node.js >= 22.19.0 + TypeScript（ESM、`strict`、NodeNext）
- **终端 UI**：[pi-tui](https://www.npmjs.com/package/@earendil-works/pi-tui) `^1.12.0`（`TuiAltScreen`，ADR-0002）
- **后端 Agent**：[OpenAI Codex](https://github.com/openai/codex) CLI >= 0.180.0（`codex app-server`）
- **协议类型**：`codex app-server generate-ts --experimental` 生成并 vendor 在 `src/protocol/generated/`，来源版本见 `src/protocol/protocol-version.txt`

## 快速开始

### 环境要求

- Node.js >= 22.19.0
- 已安装 `codex` CLI **>= 0.180.0** 并已登录（`npm install -g @openai/codex@latest` 或 `brew upgrade codex`）

### 安装与构建

```bash
# 注意：若本机 npm 配置了 omit=dev，需要显式安装开发依赖
npm ci --include=dev

npm run build
node dist/cli.js            # 或 npm link 后直接运行 codex-tui
```

指定其他 codex 可执行文件：

```bash
node dist/cli.js --codex-bin /path/to/codex
```

版本不足时会在**纯终端 stderr** 打印当前版本、最低要求与升级方法并退出，不会进入全屏；高于目标 `0.180.x` 时仅提示一次并继续启动。

### 使用

- 输入文字后 `Enter` 发送；助手回复流式上屏
- `/quit`（或 `/exit`）退出；空闲时 **2 秒内双击 `Ctrl+C`** 退出
- Turn 运行中按 `Ctrl+C` 请求中断，再按一次强制退出
- 底部两行状态栏显示模型 / effort、审批 / 沙箱、缩短后的工作目录（git 分支），以及 Thread 与运行状态

### 本地开发

```bash
npm run dev            # tsx 直接运行 src/cli.ts
npm run typecheck      # tsc --noEmit（src + test）
npm test               # node:test + tsx（含真实 codex 契约冒烟，缺失时自动跳过）
npm run test:pty       # 先构建，再跑真实 PTY 冒烟（无 PTY 能力时自动跳过）

npm run protocol:generate -- --codex-bin /path/to/codex   # 手动升级 vendor 协议类型
```

运行期日志位于 `$CODEX_HOME/tui-logs/app-server-<时间戳>.log`，仅保留最新 20 个文件。

## 项目结构

```text
src/
├── cli.ts                  # bin 入口：参数解析、版本准入、握手、启动 TUI
├── clock.ts                # 可注入的时钟/定时器（测试用）
├── git-info.ts             # 读取 .git/HEAD 的分支名（不 spawn git）
├── version.ts              # 读取 package.json 版本
├── config/
│   └── toml-config.ts      # $CODEX_HOME/tui.toml 读写（原子写、损坏回退）
├── protocol/
│   ├── generated/          # vendor 的 app-server 协议类型（.d.ts）
│   ├── protocol-version.txt
│   ├── framing.ts          # JSON Lines 切行 / 非 JSON 行容忍 / 出站省略 jsonrpc
│   ├── rpc-client.ts       # 双向 id 空间分流、握手状态机、超时
│   └── parse.ts            # 宽松（超集）解析工具
├── backend/
│   ├── backend.ts          # UI 依赖的后端接口与领域事件
│   ├── codex-backend.ts    # thread/start、turn/start、通知 → 事件映射
│   ├── process-supervisor.ts # 专属进程组、stderr 落盘、退出分级回收
│   ├── log-file.ts         # 滚动日志（保留 20 个）
│   └── version-gate.ts     # codex 版本准入
├── render/
│   ├── styles.ts           # ANSI 样式与默认配色
│   └── markdown-theme.ts   # Markdown 主题
└── ui/
    ├── app.ts              # TuiAltScreen 组装、输入路由、流式投影、退出时序
    ├── footer.ts           # 两行自适应 Footer
    ├── slash-commands.ts   # 斜杠命令解析（/quit、/exit）
    └── cards/              # 用户消息、助手 Markdown、提示行
test/                       # node:test 用例与测试夹具（MockTerminal、假后端、假 codex）
scripts/generate-protocol.mjs
```

## Roadmap

- [x] 搭建 TypeScript 工程、vendor 协议类型与协议基座
- [x] 接通 Codex 后端，打通流式纯文本对话链路与干净退出
- [ ] 工具调用、Reasoning、Plan 与 diff 卡片
- [ ] 审批、提问、Steer 与完整快捷键/斜杠命令
- [ ] 断连重连、搜索/导出、主题与图片

## License

[MIT](./LICENSE)