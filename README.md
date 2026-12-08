# ⚡ Trigger — Multi-Agent Orchestration Panel

**English** | [中文文档](#中文文档)

A desktop app that turns **real AI-agent sessions** into nodes on a visual flow graph,
and the arrows you draw into actual information flow — parallel fan-out, iterative loops with
agent-decided convergence, conditional branches, and cross-vendor pipelines.

Unlike every "agent orchestration" framework that spawns isolated API calls, Trigger drives the
**actual vendor sessions** through their own control-plane protocols. The same session you see in
the panel is the one you can open in the vendor's native desktop app — watch it work live, take
over manually, or let the flow drive it. No screen scraping, no clipboard hacks, no parallel-universe
copies of your conversation.

```
     drag a session in           drag a session in
   ┌──────────────┐  complete  ┌──────────────┐
   │ paper writer  │ ─────────► │ reviewer B    │─┐
   │ (codex)       │            │ (devin)       │ │ complete
   └──────▲───────┘            └──────────────┘ ▼
          │  trigger:needs-revision      ┌──────────────┐
          └──────────────────────────────│ arbitrator    │  join: waits for
          ┌─────────────────────────────▶│ (dsh)         │  both reviewers
          ▼  trigger:published           └──────┬───────┘
   ┌──────────────┐                             │ trigger:published
   │ formatter     │ ◄───────────────────────────┘
   └──────────────┘                      (loop until a reviewer emits
                                          [[trigger:break]] — converged)
```

---

## Why this exists

Agent CLIs (devin, codex, dsh/DeepSeek Harness) all ship with their own desktop apps and session
stores. Orchestrating them usually means either screen-scraping or giving up on session continuity
entirely. Trigger takes a third path: **each vendor already exposes (or hides) a control-plane
protocol** — the same one their own desktop app uses. This project reverse-engineered all three
and unified them behind one flow engine:

| Vendor | Control plane | Transport | What you get |
|---|---|---|---|
| **devin** | ACP (`devin acp`) | JSON-RPC stdio | session/new, prompt injection, mid-turn steering, per-session model config |
| **codex** | app-server (`codex app-server`) | JSON-RPC stdio | thread/start, turn/start, streaming reasoning, per-turn effort override |
| **dsh** | ACP (`dsh --profile acp`) | JSON-RPC stdio | session/new, **resume of ANY session** (desktop-native included), prompt |

Because the panel speaks the same protocol as the vendor's own desktop app:

- **Sessions are first-class citizens everywhere** — one created by Trigger shows up in the
  vendor desktop app's session list as a normal session (`source: vscode` for codex), and vice
  versa: drag an existing desktop session onto the canvas and the panel drives it.
- **Writer-lock semantics are honored** — a session has exactly one writer. Trigger borrows it
  during a run and releases it when the run ends (protocol-verified: the desktop app can open it
  immediately after). If the desktop app is holding it, the run fails fast with an actionable
  message instead of hanging.
- **Streaming is real** — agent text (and codex reasoning streams) flow into the node's live tail
  while the turn executes, not after.

## Features

- **Visual flow editor** (React Flow): drag sessions from the sidebar, draw arrows, right-click
  an edge to delete it. Canvas persists across restarts.
- **Three edge types**: `complete` (fire on finish), `trigger:<name>` (agent picks branches by
  emitting `[[trigger:name]]` — multiple allowed), `fail` (error path).
- **Loops with semantic convergence**: nodes inside a cycle are automatically taught the
  `[[trigger:break]]` vocabulary — when the agent judges iteration has converged, the loop ends.
  Hard caps (`maxVisitsPerNode` / `maxTotalSteps`) remain as safety nets.
- **Join semantics**: a node with multiple incoming armed edges waits for all of them
  (armed-set convergence).
- **Arrows are information flow**: upstream output is injected into the downstream task text
  automatically — deduplicated per upstream visit.
- **Panel-native session creation**: create a codex/dsh/devin session right from the panel —
  it's protocol-native, appears in the vendor desktop app instantly, and the first task starts
  streaming there in real time.
- **Per-node reasoning effort** for codex (`config.effort`: low/medium/high/xhigh/ultra/max),
  because orchestration loops amplify a max-effort thinking habit into minutes per turn.
- **Unattended operation**: reverse permission requests (command execution, file change) are
  auto-approved — orchestration means nobody is there to click. This is a deliberate,
  security-relevant design decision; read it before connecting nodes you don't trust.
- **MCP fallback**: agents can still self-drive via the globally installed `trigger` MCP tools
  (`trigger_join` / `trigger_done` / `trigger_await`) — the legacy pull model, still useful for
  antigravity is driven through a self-installed bridge plugin inside its official sidecar trust boundary (zero reverse-engineering risk surface).

## Quick start

### Prerequisites

- Windows 10/11 or macOS. The Windows installer is available in Releases; build the macOS package locally.
- At least one vendor CLI installed and authenticated:
  - `devin` (Cognition) — uses your existing CLI credentials, no browser dance
  - `codex` (OpenAI) — works with custom providers (e.g. deepseek) configured in `~/.codex/config.toml`,
    no OpenAI login required in that case
  - `dsh` (DeepSeek Harness) — credentials appear after first desktop login

### Run the packaged app

Download `trigger-portable.exe` from Releases (or build it yourself — see below), double-click,
done. The panel UI opens; the orchestration server listens on `localhost:4319`.

### Build from source

```bash
npm install
npm run dev      # development: server :4319 + vite :4320

npm run pack     # current OS: Windows portable/NSIS; macOS .app and ZIP
```

On macOS, use Node.js 22.13+ to build from source. Run `npm run desktop` for the local Electron build or `npm run pack` for a ZIP with Trigger.app. Use an arm64 Node/Electron on Apple Silicon (x64 on Intel). A local package without a Developer ID is for testing; distribution needs signing and notarization. Shell nodes use `/bin/zsh` on macOS and the existing command interpreter on Windows. Prefer passing inputs through the quoted `"$TRIGGER_PROMPT"` environment variable on macOS. The Windows-specific Devin ACP host reset is not available on macOS; restart Devin manually if needed. The desktop shell and shell nodes can be validated without logging in to an agent: run `npm run test:platform` and, after packaging, `node tests/macos-desktop-smoke.mjs path/to/Trigger.app`.

### Verify your setup end-to-end

```bash
node e2e-verify.mjs          # full suite: codex 8/8 + dsh 7/7 on a healthy machine
node e2e-verify.mjs codex    # one vendor only
```

The suite covers the whole vision: protocol-native creation, desktop visibility set membership,
loop continuation on the same thread, writer-lock release after runs, fast failure on occupied
sessions, zero zombie processes, per-turn speed baselines (~2s codex / ~1.2s dsh on a warm setup).

## How it fits together

```
web/            React Flow panel — canvas, node config, session sidebar
server/
  src/engine.ts        flow engine: events, fan-out, joins, loops, quiescence
  src/triggers.ts      [[trigger:x]] protocol parsing + prompt preamble injection
  src/codexAppServer.ts  codex app-server client (thread/turn, approvals, writer lifecycle)
  src/dshAcpClient.ts    dsh ACP client (session/new-resume-prompt-close)
  src/acpClient.ts       devin ACP client (auth, sessions, config, mid-turn)
  src/mcpServer.ts       MCP tools for agent self-driving (fallback/pull model)
  src/inbox.ts           per-node task queue + pairing
  src/spawn.ts           panel-native session creation (protocol-first)
electron/       portable shell — embedded server, single-instance lock
skill/trigger/  the SKILL.md agents read when using the MCP fallback
probes/         reverse-engineering investigation scripts (read-only archaeology)
e2e-verify.mjs  end-to-end verification suite
```

### Design notes worth reading before contributing

`AGENTS.md` is the project's collective memory — three weeks of reverse-engineering conclusions,
each verified against live systems: writer-lock physics, why connections must die to release
codex writers, the dsh `end-seed` file-format health constraints, why cwd must travel as forward
slashes, the Electron-vs-real-node fingerprinting issue, and more. If you touch the vendor
integration layer, read it first. It will save you days.

## Security & trust notes

- **Auto-approval is on by design**: reverse permission requests from agents are accepted without
  a human in the loop. Only orchestrate agents and workspaces you trust — an agent in your flow
  can execute commands in its workspace.
- **No data leaves your machine** beyond what the agents themselves send to their providers.
  The panel server binds localhost only.
- Credentials are never stored by Trigger — it rides each vendor CLI's own authentication.

## Status

Working software, dogfooded daily on Windows: codex and dsh paths at 15/15 e2e green,
devin + antigravity paths proven in production flows. (legacy note:
the reverse engineering is ongoing). Contributions welcome, especially: macOS/Linux packaging,
additional vendor control planes, web-agent bridges (Gemini/ChatGPT web).

---

# 中文文档

把各厂商 AI agent 的**真实会话**变成画布上的节点，你画的箭头就是真实的信息流——并行扇出、
agent 自主判断收敛的迭代循环、条件分支、跨厂商流水线。

与所有"agent 编排"框架不同：Trigger 不起一堆孤立 API 调用，而是通过各厂商**自己的控制面协议**
驱动**真实会话**。面板里的会话和你在厂商桌面版里打开的是同一个——可以看它实时干活、随时手动接管、
或让流程继续驱动。无屏幕抓取、无剪贴板 hack、无平行宇宙的会话副本。

## 为什么做这个项目

各家 agent CLI 都有自己的桌面版和会话存储。编排它们通常要么屏幕抓取、要么放弃会话连续性。
Trigger 走第三条路：**每家厂商都暴露（或隐藏）了一个控制面协议**——就是他们桌面版自己用的那个。
本项目逆向了全部三家并统一到同一个流程引擎后面：

| 厂商 | 控制面 | 传输 | 能力 |
|---|---|---|---|
| **devin** | ACP（`devin acp`） | JSON-RPC stdio | 建会话、注入、回合中插话、按会话配模型 |
| **codex** | app-server（`codex app-server`） | JSON-RPC stdio | thread/turn、流式推理、按回合覆盖推理档位 |
| **dsh** | ACP（`dsh --profile acp`） | JSON-RPC stdio | 建会话、**resume 任意会话**（含桌面原生）、注入 |

因为面板说的是和厂商桌面版同一种协议：

- **会话在任何地方都是一等公民**——Trigger 创建的会话以正常身份出现在 codex 桌面版列表里
  （source: vscode）；反过来把桌面版已有会话拖上画布，面板就能驱动它
- **写者锁语义被尊重**——一个会话同时只有一个写者。Trigger 在运行期间借用、运行结束即释放
  （协议级验证：桌面版立刻可以打开）。桌面版占着时快速失败并给出可操作提示，而不是挂死
- **流式是真实的**——agent 文本（含 codex 推理流）在回合执行中就流进节点 tail，不是结束后才出现

## 功能

- **可视化流程编辑器**（React Flow）：侧栏拖入会话、画箭头、右键删箭头。画布跨重启持久化
- **三种箭头**：`complete`（完成即触发）、`trigger:<名>`（agent 输出 `[[trigger:名]]` 自选分支，可多选）、`fail`（失败路径）
- **语义收敛循环**：处于循环结构中的节点会被自动教会 `[[trigger:break]]` 词汇——agent 判断迭代收敛时循环即终止。
  硬上限（maxVisitsPerNode/maxTotalSteps）作为安全网兜底
- **join 汇合语义**：多条入边的节点等待全部到齐（armed-set 语义）
- **箭头即信息流**：上游产出自动注入下游任务文本，按上游访问次数去重
- **面板原生建会话**：codex/dsh/devin 会话直接在面板创建——协议级一等公民，
  立刻出现在厂商桌面版，首个任务实时可见
- **codex 按节点推理档位**（config.effort）——编排循环会把 max 档位的思考习惯放大成每回合数分钟
- **无人值守**：反向权限请求（命令执行、文件变更）自动批准——编排本来就没人盯着点。
  这是深思熟虑的安全相关设计决策，接入不可信节点前请三思
- **MCP 兜底**：agent 仍可通过全局安装的 trigger MCP 工具自驱动（trigger_join/done/await）——
  传统 pull 模型，对没有控制面的厂商仍然有用（回退路径）

## 快速开始

macOS 可以从源码运行：使用 Node.js 22.13+，执行 `npm ci`、`npm run desktop`；`npm run pack` 会按当前平台打包，Windows 保留便携版和 NSIS，macOS 生成含 Trigger.app 的 ZIP。Apple Silicon 使用 arm64 Node/Electron，Intel 使用 x64。macOS 的 Shell 节点走系统 `/bin/zsh`，可通过 `"$TRIGGER_PROMPT"` 读取输入。Devin 的 ACP 宿主重置仍是 Windows 专用。没有签名公证的本地构建仅用于测试。

### 前置条件

- Windows 10/11 或 macOS（Windows 安装包见 Releases，macOS 可本地打包）
- 至少一家 vendor CLI 已安装并认证：
  - `devin`（Cognition）——直接用 CLI 已有凭据，无浏览器舞蹈
  - `codex`（OpenAI）——支持自定义 provider（如 deepseek），在 `~/.codex/config.toml` 配置后**无需 OpenAI 登录**
  - `dsh`（DeepSeek Harness）——桌面版首次登录后自动生成凭据

### 运行

从 Releases 下载 `trigger-portable.exe`（或自行构建），双击即用。面板打开，编排服务器监听 `localhost:4319`。

### 源码构建

```bash
npm install
npm run dev      # 开发：server :4319 + vite :4320

npm run pack     # 生产：dist/win-unpacked/trigger-portable.exe（+ NSIS 安装包）
```

### 端到端验证

```bash
node e2e-verify.mjs          # 全套：健康机器上 codex 8/8 + dsh 7/7
node e2e-verify.mjs codex    # 单家
```

套件覆盖整个愿景：协议原生创建、桌面可见集成员身份、同线程循环续接、运行结束写者释放、
占用快速失败、零僵尸进程、每回合速度基线（热态 codex ~2s / dsh ~1.2s）。

## 架构

```
web/            React Flow 面板——画布、节点配置、会话侧栏
server/
  src/engine.ts        流程引擎：事件、扇出、join、循环、静止检测
  src/triggers.ts      [[trigger:x]] 协议解析 + prompt 前言注入
  src/codexAppServer.ts  codex app-server 客户端（thread/turn、批准、写者生命周期）
  src/dshAcpClient.ts    dsh ACP 客户端（session/new-resume-prompt-close）
  src/acpClient.ts       devin ACP 客户端（认证、会话、配置、回合中插话）
  src/mcpServer.ts       agent 自驱动 MCP 工具（兜底/pull 模型）
  src/inbox.ts           按节点任务队列 + 配对
  src/spawn.ts           面板原生建会话（协议优先）
electron/       便携外壳——内嵌 server、单实例锁
skill/trigger/  agent 走 MCP 兜底时读的 SKILL.md
probes/         逆向工程侦查脚本（只读考古）
e2e-verify.mjs  端到端验证套件
```

### 贡献前必读的设计笔记

`AGENTS.md` 是项目的集体记忆——三周围绕着活系统验证过的逆向结论：写者锁物理本质、
为什么 codex 写者必须连接死亡才释放、dsh `end-seed` 文件格式健康约束、为什么 cwd 必须正斜杠传输、
Electron-vs-真-node 指纹问题等等。要动 vendor 集成层，先读它，能省你好几天。

## 安全与信任

- **自动批准是刻意设计**：agent 的反向权限请求无人值守自动接受。只编排你信任的 agent 和工作区——
  流程中的 agent 可以在其工作区执行命令
- **数据不出本机**（除了 agent 自己发给其 provider 的部分）。面板服务器只绑 localhost
- Trigger 不存储任何凭据——完全借助各家 CLI 自己的认证

## 现状

可用的工作软件，Windows 上日常自用：codex/dsh 路径 15/15 e2e 全绿，devin 路径已在生产流程验证。
antigravity 经官方 sidecar 插件体系驱动（trigger-bridge 自动安装，凭据不出信任边界）。欢迎贡献：macOS/Linux 打包、
更多厂商控制面、web agent 桥接（Gemini/ChatGPT 网页版）。

## License

MIT
