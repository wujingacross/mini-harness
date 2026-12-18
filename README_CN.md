# Mini Harness (DeepSeek Harness / dsh 极简架构复现实战)

[English](README.md) | [简体中文](README_CN.md)

<p align="center">
  <a href="https://github.com/wujingacross/mini-harness"><img src="https://img.shields.io/badge/GitHub-mini--harness-blue?logo=github" alt="GitHub"></a>
  <a href="https://github.com/wujingacross/mini-harness/releases"><img src="https://img.shields.io/badge/Release-v1.9.0-green" alt="Release"></a>
  <a href="https://github.com/wujingacross/mini-harness/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow" alt="License"></a>
  <a href="https://api.deepseek.com"><img src="https://img.shields.io/badge/LLM-DeepSeek--V3%20%7C%20DeepSeek--R1-4D6BFE" alt="DeepSeek"></a>
  <a href="https://zed.dev"><img src="https://img.shields.io/badge/Protocol-ACP%20(Zed%20Editor)-orange" alt="ACP"></a>
  <a href="https://cordis.moe"><img src="https://img.shields.io/badge/Framework-Cordis%204%20Microkernel-purple" alt="Cordis"></a>
</p>

> 🚀 一个从 0 到 1 纯手写复现 **DeepSeek Harness (`deepseek-harness` / `dsh` / DeepSeek Code)** 核心架构的教学与实战项目。

**Mini Harness** 是 DeepSeek 官方 Coding Agent 产品（**DeepSeek Code** / **`deepseek-harness`**）底层核心架构的轻量级、无冗余的 Clean-room 重建版本。

本项目旨在用最清晰的代码结构、详尽的中文架构解析与完整的测试套件，完整展现如何利用 **微内核架构（Cordis 4）**、**事件溯源（Event Sourcing）**、**ReAct Loop 状态机**、**专业代码读写工具链** 以及 **ACP（Agent Client Protocol）协议** 构建一个工业级的 AI 编程智能体框架。

---

## 🗺️ 与官方 `deepseek-harness (dsh)` 模块映射

Mini Harness 将官方 Monorepo 中庞杂的 `@deepseek-ai/dsh-*` 多包体系高度凝练为直观的单包架构，同时 100% 保留了其核心设计精髓：

| 官方 `deepseek-harness` 模块 | Mini Harness 对应实现 | 核心架构职责 |
| :--- | :--- | :--- |
| `@deepseek-ai/dsh-agent-loop` | [`src/agent-loop/`](src/agent-loop/) | ReAct Loop 核心状态机（Turn ➔ Step ➔ Tool 驱动循环） |
| `@deepseek-ai/dsh-session` | [`src/session/`](src/session/) | 事件溯源会话系统、`deriveMessages` 投影与崩溃恢复 |
| `@deepseek-ai/dsh-session-projection` | [`src/session-projection/`](src/session-projection/) | 增量状态投影 Capability Seam、Watermark Cell、Checkpoints 与 SSE 增量推送 |
| `@deepseek-ai/dsh-session-persistence` | [`src/session-persistence/`](src/session-persistence/) | Write-Behind 缓冲池与 JSONL / SQLite 双持久化后端 |
| `@deepseek-ai/dsh-compaction` | [`src/compaction/`](src/compaction/) | 上下文压缩能力 Seam、Tool 配对保护、三段式事务锁与 `/compact` 指令 |
| `@deepseek-ai/dsh-plan-mode` | [`src/plan/`](src/plan/) | 规划模式状态机、`plan:policy` 提示词约束、`/plan` 指令与 `exit_plan_mode` 审查流 |
| `@deepseek-ai/dsh-tool-todo` | [`src/todo/`](src/todo/) | 结构化 `todo_write` 工具、全量置换防漂移、单/并发状态管控与 `deriveTodos` 投影 |
| `@deepseek-ai/dsh-user-approval` | [`src/approval/`](src/approval/) | Fail-closed `ctx.approval` 权限审批、`approval/request` waterfall、仅审计日志与高危工具守卫 |
| `@deepseek-ai/dsh-user-questions` / `tool-ask-user` | [`src/interaction/`](src/interaction/) | `ctx.userQuestions` 人机问答、`ask_user_question` 工具与统一 `plan-review` 计划待审卡片 |
| `@deepseek-ai/dsh-skill` / `skill-filesystem` / `tool-skill` | [`src/skill/`](src/skill/) | `.dsh/skills` / `.agents/skills` 优先级发现、`skill` 渐进加载、`modelInvocable` / `userInvocable` 双策略与 `/skill-name` 触发 |
| `@deepseek-ai/dsh-subagent` / `tool-subagent` / `control` | [`src/subagent/`](src/subagent/) | 同进程 `spawn` / `fork` 协作树、非阻塞委派、`send_message` / `list_agents` / `wait_agent` / `interrupt_agent` |
| `@deepseek-ai/dsh-tools` | [`src/tools/`](src/tools/) | 工具注册表、`isConcurrencySafe` 并发批调度与 `pre/post/result` 三段执行管线 |
| `@deepseek-ai/dsh-fs` / `fs-local` / `fs-observation-policy` | [`src/fs/`](src/fs/) | 文件系统 `ctx.fs` 串行锁与 CAS 版本校验、会话级读取新鲜度防护 (`FS_NOT_OBSERVED` / `FS_STALE_VERSION`) |
| `@deepseek-ai/dsh-ptc-runtime` / `ptc-runtime-node` | [`src/ptc-runtime/`](src/ptc-runtime/) | 类型擦除 `node:vm` TypeScript 沙箱、`inspect(...)` 输出账本与 `ToolCallError` |
| `@deepseek-ai/dsh-tool-registry-ptc` / `native` | [`src/tool-registry-ptc/`](src/tool-registry-ptc/) | Root 注册表切换、`run_code` 入口、`tools:sdk` 声明生成与嵌套受控调度 |
| `@deepseek-ai/dsh-tool-fs` / `tool-str-replace-editor` | [`src/tools/file.ts`](src/tools/file.ts) | `view_file` 切片查看、`replace_file_content` 精确局部替换、`write_to_file` |
| `@deepseek-ai/dsh-tool-fs-search` | [`src/tools/search.ts`](src/tools/search.ts) | `find_by_name` Glob 文件查找、`grep_search` 正则代码检索 |
| `@deepseek-ai/dsh-acp` | [`src/acp/`](src/acp/) | JSON-RPC 2.0 双工网关，连接 **Zed** 等现代 IDE 编辑器 |
| `@deepseek-ai/dsh-llm-deepseek` | [`src/llm/deepseek.ts`](src/llm/deepseek.ts) | 真实 DeepSeek API SSE 流式协议与 R1 思考流解析 |
| `@deepseek-ai/dsh-tool-bash` / `bash-local` | [`src/bash/`](src/bash/) & [`src/tools/bash.ts`](src/tools/bash.ts) | Bash 进程组隔离（`detached`）、超时强杀与 64KB 截断保护 |
| `@deepseek-ai/dsh-invariants` | [`src/invariants/`](src/invariants/) | 运行时状态机不变量校验守卫与事件 `Deep Freeze` 冻结 |

---

## 🌟 核心设计哲学与架构支柱

1. **微内核与一切皆插件（Microkernel & Everything is a Plugin）**：
   - 基于 Cordis 微内核容器构建。所有的核心能力（`ctx.llm` 模型服务、`ctx.sessions` 会话存储、`ctx.sessionPersistence` 持久化、`ctx.tools` 工具流水线、`ctx.systemPrompt` 提示词装配、`ctx.bash` 本地执行器、`ctx.acpBridge` IDE 网关、`ctx.agents` Agent 注册表、`ctx.agentLoop` 循环引擎）都是解耦的独立插件。
   - 横切关注点（如用户权限二次确认、Docker 沙箱隔离、事件流审计、状态机不变式检查）均通过 Cordis 的 `waterfall` 中间件拦截注入，**无需修改主循环代码**。

2. **专业代码读写与检索工具链（Dedicated Code & Search Tools）**：
   - 提供 `view_file`（行号切片查看，规避上下文溢出）、`replace_file_content`（唯一性匹配局部修改，自带 Diff 预览）与 `write_to_file`（递归新建文件）；
   - 提供 `find_by_name`（Glob 快速定位文件）与 `grep_search`（正则跨文件检索代码）。

3. **事件溯源会话系统（Event-Sourced Session Log）**：
   - 采用**单向追加的事件日志（Append-only Event Log）**作为唯一事实来源。
   - 在每次向大模型发起请求前，通过纯函数 `deriveMessages()` 从事件流中**动态投影计算**出标准的消息数组。天然具备崩溃恢复、断点重放、会话分支（Fork）能力。

4. **工业级持久化与智能崩溃恢复（Persistence & Crash Recovery）**：
   - 写后缓冲池（Write-Behind Buffering）与 Turn 结束检查点（Flush Checkpoint）批量落盘，保障流式极速响应；
   - 智能崩溃修补算法（`interruptedTurnClosers`）：异常中断时自动闭合悬挂的 tool-calls，确保重新加载时历史转录 100% 合法；
   - 支持 JSONL 与原生 SQLite 双后端，提供 `ctx.agentLoop.resumeAgent()` 跨进程无缝断点续聊。

5. **现代化 IDE 原生接入（Agent Client Protocol - ACP）**：
   - 基于 JSON-RPC 2.0 stdio 双工协议构建，原生支持接入 **Zed** 等现代化编辑器；
   - 多会话多任务并发多路复用（Multi-Session Multiplexing）；
   - 结构化分流推送深度思考流（`agent_thought_chunk`）、回复正文与富交互工具执行卡片（`tool_call` / `tool_call_update`）。

6. **系统韧性与高级交互控制（Resilience & Hardening）**：
   - 运行时不变量守卫（`Invariants Guard`）：序号单调性校验与事件不可变深度冻结（`Deep Freeze`），杜绝历史日志被篡改；
   - 中途干预与航向纠偏（`Mid-turn Steering`）：允许用户在执行中途注入 `<steering>` 指令动态修正任务方向；
   - 优雅级联取消（`Graceful Cancellation`）：进程组级联清理与状态机安全复位。

7. **上下文自动压缩与 Token 管理（Context Compaction & Token Management）**：
   - 三段式原子事务日志锁（`compaction/start`、`compaction/summary`、`compaction/end`），杜绝并发压缩冲突；
   - Tool 成对边界保护算法（`balanceToolPairingRange`），防止截断未闭合的 tool-call / tool-result；
   - 单向日志零破坏（Append-only），结合纯函数消息投影层 `deriveMessages()` 动态应用 `shadowedSeqs` 遮蔽历史并无缝置换结构化摘要；
   - 三重触发机制：每步前置 Token 压力自检、运行期超窗（Context Overflow）异常容灾自愈与随时可触发的用户 `/compact` 交互指令。

8. **现代化 React 19 Web 控制台（Web GUI Console）**：
   - 轨迹流事件级实时渲染、工具执行卡片折叠/展开、Token 实时遥测底栏；
   - 动态无感模型热切换（DeepSeek-V3 / DeepSeek-R1 / Mock LLM）与按需压缩操作。

9. **任务规划模式与结构化待办管理（Plan Mode & Structured Todo Tracking）**：
   - 规划模式（`Plan Mode`）：采用面向日志的协作状态机，通过 `plan/mode` 事件记录激活/退出状态；结合 `plan:policy` 动态提示词引导大模型在执行破坏性代码变更前先探查、构思并输出结构化方案；
   - 确定性步骤边界生效（`pendingIntents`）：在 `agent/step-start` 边界统一落盘状态，避免打断当前推理步的原子性；
   - 计划人机审查流（`exit_plan_mode`）：强制标题格式校验，拦截未批准计划，支持用户直接批准生效或注入修订反馈促使模型重新思考；
   - 待办追踪（`todo_write`）：贯彻全量置换哲学（Whole-list replacement），严格防范任务漂移；限制默认单一 `in_progress` 并发推进纪律；纯函数 `deriveTodos()` 零成本还原任务清单并在 Web 进度条实时呈现。

---

## 📂 项目结构概览

```
mini-harness/
├── src/
│   ├── types/               # 核心类型词表 (ContentBlocks, StreamChunks, SessionEvents, SessionHeader)
│   ├── session/             # 事件溯源会话存储与消息派生 (deriveMessages 投影 + 崩溃修复 + 压缩遮蔽)
│   ├── session-persistence/ # 工业级会话持久化 Seam 架构 (Write-Behind 缓冲池 + 检查点)
│   ├── compaction/          # 上下文压缩 Seam 架构 (Engine, Tool Pairing 保护, Summarizer 摘要)
│   ├── plan/                # 【新增】规划模式 Seam 架构 (Engine 状态机, exit_plan_mode 人机审查, plan:policy 提示词)
│   ├── todo/                # 【新增】待办追踪 Seam 架构 (todo_write 全量置换工具 & deriveTodos 状态还原)
│   ├── acp/                 # 现代化 IDE 接入网关 (Agent Client Protocol - ACP)
│   ├── invariants/          # 运行时不变量守卫 (序号连续性断言 + Deep Freeze 深度冻结)
│   ├── system-prompt/       # 提示词按优先级分段装配与 Tool Schema 注册
│   ├── tools/               # 工具注册表与 tools/execute Waterfall 拦截流水线
│   │   ├── bash.ts          # 面向大模型的标准 bash 工具 (进程组安全)
│   │   ├── file.ts          # view_file / replace_file_content / write_to_file
│   │   └── search.ts        # find_by_name / grep_search
│   ├── bash/                # Bash 执行能力 Seam 架构 (Interface + Local 进程组实现)
│   ├── llm/                 # 统一模型服务抽象层 (Mock 适配器 + 真实 DeepSeek SSE 适配器)
│   ├── agent/               # Agent 接口规范、注册表与全局生命周期事件 (含 steer / cancel)
│   ├── agent-loop/          # ReAct Loop 核心状态机 (Turn -> Step -> Tool 调度 + resumeAgent + 压缩与 /plan 指令联动)
│   ├── web/                 # Web 控制台后端 (RESTful API + SSE 轨迹流实时长连接)
│   ├── ui/                  # 终端 Stdio 交互界面 (打字机流式输出与彩色卡片)
│   └── demo/
│       ├── echo.ts          # Milestone 1: 最简 Echo Agent Demo
│       ├── coding.ts        # Milestone 2, 3 & 6: 具备持久化与全套读写工具的终端 Coding Agent
│       ├── acp.ts           # Milestone 4 & 6: 面向 Zed / IDE 的全功能 ACP Server 服务
│       └── web.ts           # Milestone 7, 8 & 9: 生产级 React 19 Web 控制台服务
├── web/                     # React 19 + Vite 前端 SPA 控制台
│   ├── src/components/      # TrajectoryStream 轨迹流, TodoList 待办列表, 侧边栏, 模型切换器, 工具卡片
│   └── src/context/         # SessionContext 状态机与 SSE 实时同步管道 (含 Plan & Todo 状态)
├── docs/                    # 分阶段演进与架构设计过程文档 (全套 9 篇教程)
│   ├── 01-milestone1-echo-agent.md
│   ├── 02-milestone2-coding-agent.md
│   ├── 03-milestone3-session-persistence.md
│   ├── 04-milestone4-acp-ide-integration.md
│   ├── 05-milestone5-resilience-and-hardening.md
│   ├── 06-milestone6-code-editing-and-search-tools.md
│   ├── 07-milestone7-web-ui-interaction.md
│   ├── 08-milestone8-compaction-guide.md
│   └── 09-milestone9-plan-mode-and-todo-guide.md
├── tests/                   # 自动化测试套件 (14 个测试套件，52 个单测全部绿灯通过)
│   ├── echo.spec.ts         # ReAct 循环状态机测试
│   ├── bash.spec.ts         # Bash 执行器与安全特性测试
│   ├── file-tools.spec.ts   # 文件切片读写与局部精准替换测试
│   ├── search-tools.spec.ts # Glob 文件定位与正则代码检索测试
│   ├── deepseek-adapter.spec.ts # DeepSeek 协议解析测试
│   ├── session-persistence.spec.ts # JSONL / SQLite 双后端契约测试
│   ├── resume.spec.ts       # 跨进程持久化与无缝断点续聊测试
│   ├── acp.spec.ts          # ACP 协议网关与 IDE 交互测试
│   ├── invariants.spec.ts   # 运行时不变量守卫与不可变冻结测试
│   ├── steering.spec.ts     # Mid-turn Steering 动态纠偏测试
│   ├── cancellation.spec.ts # 优雅取消与级联清理测试
│   ├── web-server.spec.ts   # Web API 与 SSE 轨迹端点契约测试
│   ├── compaction.spec.ts   # 上下文压缩 Seam、Tool 配对保护与 /compact 指令测试
│   └── plan-and-todo.spec.ts # 【新增】规划模式、exit_plan_mode 人机审查与 todo_write 待办测试
├── package.json
└── tsconfig.json
```

---

## 🚀 快速开始

### 1. 安装依赖
```bash
pnpm install
```

### 2. 运行全套自动化测试
```bash
pnpm test
```

### 3. 体验各种模式 Demo

#### 方式 A：运行离线 Echo Agent (无需 API Key)
```bash
pnpm run demo:echo
```

#### 方式 B：启动终端 Coding Agent (需要 DEEPSEEK_API_KEY)
```bash
export DEEPSEEK_API_KEY=sk-your-key-here
pnpm run demo:coding
```

#### 方式 C：在 Zed 编辑器中使用 ACP 服务
在 Zed 的 `settings.json` 中配置：
```json
{
  "agent_servers": {
    "Mini Harness (DeepSeek)": {
      "command": "pnpm",
      "args": ["--dir", "/path/to/mini-harness", "run", "demo:acp"]
    }
  }
}
```

#### 方式 D：启动现代化 Web 控制台 (浏览器)
```bash
pnpm run demo:web
# 浏览器访问 http://localhost:3000
```

---

## 🗺️ 阶段路线图 (Roadmap)

- [x] **Milestone 1**: 骨架、内核与最简 Echo Agent 闭环（Cordis 容器、事件溯源 Session、ReAct 状态机、Stdio CLI）
- [x] **Milestone 2**: 真实能力注入（真实 DeepSeek API SSE 适配器 + 本地 Bash 进程组执行器 + Coding Agent）
- [x] **Milestone 3**: 工业级持久化（JSONL / SQLite 追加日志、崩溃恢复修补与 `ctx.agentLoop.resumeAgent()`）
- [x] **Milestone 4**: 现代化 IDE 接入（基于 JSON-RPC 的 ACP - Agent Client Protocol，对接 Zed 编辑器）
- [x] **Milestone 5**: 系统韧性与高级控制（Invariants 不变量契约校验、中途打断 Steering、优雅取消 Cancellation）
- [x] **Milestone 6 (v1.1.0)**: 专业代码编辑与检索工具链（`view_file` 切片、`replace_file_content` 精准替换、`find_by_name`、`grep_search`）
- [x] **Milestone 7 (v1.2.0)**: 100% 对齐官方的 React 19 Web 控制台（轨迹流渲染、工具卡片折叠展开、实时遥测底栏、动态模型切换、一体化侧边栏）
- [x] **Milestone 8 (v1.3.0)**: 上下文自动压缩与截断管理（三段式原子事务锁、Tool 配对保护、无损日志投影遮蔽、`/compact` 交互指令与 Web 视图可视化）
- [x] **Milestone 9 (v1.4.0)**: 任务规划模式与结构化待办管理（`@deepseek-ai/dsh-plan-mode` / `dsh-tool-todo`，支持 `/plan` 指令拦截、`exit_plan_mode` 人工审查、全量置换 `todo_write` 与 Web 控制台任务进度面板）
- [x] **Milestone 10 (v1.5.0)**: 人机协同问答与敏感操作权限审批（拆分 `ctx.approval` fail-closed 高危拦截与 `ctx.userQuestions` + `ask_user_question`，并补齐 M9 Web 端 `PlanReviewPanel` 审查闭环）
- [x] **Milestone 11 (v1.6.0)**: 动态技能系统与渐进式扩展加载（`.dsh/skills` / `.agents/skills` 优先级发现、`skill` 加载工具、`modelInvocable` / `userInvocable` 双策略、`/skill-name` 手势与 Web 技能菜单）
- [x] **Milestone 12 (v1.7.0)**: 多智能体协同委派架构（同进程 `spawn` / `fork` 激活树、非阻塞 `subagent` / `subagent_fork`、`send_message` / `list_agents` / `wait_agent` / `interrupt_agent` 与 Web 会话树可视化）
- [x] **Milestone 13 (v1.8.0)**: 会话增量状态投影 Capability Seam（`ctx.sessionProjections`、`messages` / `inbox` / `plan` / `todos` / `approvalPolicy` / `subagentCatalog` 增量折叠、`checkpoint/restore`、SSE `session/projection` 推送与 Web `QueueDock`）
- [x] **Hardening Sprint (M13.5)**: 核心底座与细节对齐加固（`isConcurrencySafe` 工具并发批调度、`ctx.fs` + `fsObservationPolicy`、`agent/turn-stopping` / `request-error` / `assistant/attempt`、`SubagentCapacity`、持久化投影 Checkpoint 恢复与 SSE `?sinceSeq=` 增量追帧）
- [x] **Milestone 14 (v1.9.0)**: Programmatic Tool Calling (`ctx.ptcRuntime` + `run_code`)（Node VM TypeScript 类型擦除沙箱、Root Tool Registry 切换、确定性 `tools:sdk` 生成、嵌套并发/安全守卫与 Web 子调用可视化）

---

## 📚 详细设计文档全集

每个阶段的技术细节、时序图与设计决策已沉淀在文档中：
* 📖 [Milestone 1 详细架构设计与实现指南](docs/01-milestone1-echo-agent.md)
* 📖 [Milestone 2 真实 DeepSeek 接入与本地 Bash 执行器指南](docs/02-milestone2-coding-agent.md)
* 📖 [Milestone 3 工业级持久化、双后端与崩溃恢复指南](docs/03-milestone3-session-persistence.md)
* 📖 [Milestone 4 现代化 IDE 接入与 ACP 协议网关指南](docs/04-milestone4-acp-ide-integration.md)
* 📖 [Milestone 5 系统韧性、Invariants 不变量与高级控制指南](docs/05-milestone5-resilience-and-hardening.md)
* 📖 [Milestone 6 专业代码读写与检索工具链指南](docs/06-milestone6-code-editing-and-search-tools.md)
* 📖 [Milestone 7 React 19 Web 控制台与轨迹流实战指南](docs/07-milestone7-web-ui-interaction.md)
* 📖 [Milestone 8 上下文自动压缩与截断管理指南](docs/08-milestone8-compaction-guide.md)
* 📖 [Milestone 9 任务规划模式与结构化待办实战指南](docs/09-milestone9-plan-mode-and-todo-guide.md)
* 📖 [Milestone 10 人机协同问答与敏感操作权限审批指南](docs/10-milestone10-approval-and-interaction-guide.md)
* 📖 [Milestone 11 动态技能系统与渐进式扩展加载指南](docs/11-milestone11-skill-system-guide.md)
* 📖 [Milestone 12 同进程多智能体树状协同实战指南](docs/12-milestone12-subagent-tree-guide.md)
* 📖 [Milestone 13 会话增量状态投影 (SessionProjection) 实战指南](docs/13-milestone13-session-projection-guide.md)
* 🔧 [Hardening Sprint (M13.5) 核心底座与细节对齐加固指南](docs/13.5-hardening-sprint-guide.md)
* ⚙️ [Milestone 14 Programmatic Tool Calling (PTC / run_code) 实战指南](docs/14-milestone14-ptc-guide.md)
* 🧭 [Mini Harness 核心架构演进路线图 (Architecture Roadmap)](docs/architecture-roadmap.md)

---

## ⚖️ 免责声明 (Disclaimer)

**Mini Harness** 是一个由社区发起的独立教学与技术研究开源项目，旨在探索与传播微内核 Coding Agent 的底层架构设计。本项目非 DeepSeek 官方产品，与 DeepSeek AI 官方无任何商业隶属或背书关系。
