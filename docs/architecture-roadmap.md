# Mini Harness 核心架构演进路线图 (Architecture Roadmap)

> **当前基线**: `v1.8.0`（已完成 Milestone 1 ~ 13 全景路线：Cordis 4 微内核、事件溯源 Session、JSONL/SQLite 持久化、ACP IDE 网关、系统韧性守卫、专业代码读写与检索工具链、React 19 Web 控制台、上下文自动压缩、Plan Mode & Todo、人机协同问答与权限审批、动态技能系统、同进程多智能体树状协同、持久化双队列 Inbox 与会话增量状态投影）
> **演进方针**: 持续对齐最新版官方 `deepseek-harness` 的底层微内核本质（Cordis 插件容器、事件溯源日志、`deriveMessages()` 投影、Capability Seams），聚焦核心 Agent 基础设施，剥离商业化与产品外围复杂度。

---

## 🗺️ 里程碑全景概览

| 里程碑 | 状态 | 架构职责 | 对标官方最新包 | 核心交付成果 |
| :--- | :--- | :--- | :--- | :--- |
| **Milestone 1 ~ 7** | ✅ 已完成 | 微内核、持久化、ACP、韧性、代码工具链、React 19 Web 控制台 | `dsh-agent-loop`, `dsh-session`, `dsh-acp`, `dsh-tool-fs` 等 | 完整单机 Coding Agent 与 Web/IDE 双端闭环 (`v1.2.0`) |
| **Milestone 8** | ✅ 已完成 | 上下文自动压缩与 Token 管理 | `@deepseek-ai/dsh-compaction` | 三段式事务锁、Tool 成对保护、无损投影遮蔽、`/compact` (`v1.3.0`) |
| **Milestone 9** | ✅ 已完成 | 任务规划模式与结构化待办管理 | `@deepseek-ai/dsh-plan-mode`<br>`@deepseek-ai/dsh-tool-todo` | `plan/mode` 状态机、`plan:policy` 硬拦截、`todo_write` 全量置换 (`v1.4.0`) |
| **Milestone 10** | ✅ 已完成 | 人机协同问答与敏感操作权限审批 | `@deepseek-ai/dsh-user-approval`<br>`@deepseek-ai/dsh-user-questions`<br>`@deepseek-ai/dsh-tool-ask-user` | 拆分 `ctx.approval` 与 `ctx.userQuestions` 双接缝、`ask_user_question` 工具、高危操作 fail-closed 拦截、补齐 M9 `PlanReviewPanel` 审查闭环 (`v1.5.0`) |
| **Milestone 11** | ✅ 已完成 | 动态技能系统与渐进式扩展加载 | `@deepseek-ai/dsh-skill`<br>`@deepseek-ai/dsh-skill-filesystem`<br>`@deepseek-ai/dsh-tool-skill` | `SKILL.md` 目录发现与优先级覆盖、`skill` 按需加载工具、`modelInvocable` / `userInvocable` 双调用策略 (`v1.6.0`) |
| **Milestone 12** | ✅ 已完成 | 多智能体协同与树状任务委派 | `@deepseek-ai/dsh-subagent`<br>`@deepseek-ai/dsh-subagent-spawn-in-process`<br>`@deepseek-ai/dsh-tool-subagent` / `control` | 同进程父子激活（共享 `SessionStore`）、非阻塞委派与控制工具拆分（`subagent` / `subagent_fork` / `send_message` / `list_agents` / `wait_agent` / `interrupt_agent`） (`v1.7.0`) |
| **Milestone 13** | ✅ 已完成 | 增量状态投影 Capability Seam | `@deepseek-ai/dsh-session-projection`<br>`@deepseek-ai/dsh-session/surface` | `ctx.sessionProjections` 统一注册表与 Watermark Cell、`messages` / `inbox` / `plan` / `todos` / `approvalPolicy` / `subagentCatalog` 迁移、SSE `session/projection` 推送与 Web `QueueDock` (`v1.8.0`) |
| **Milestone 14+** | 🔭 远期探索 | 代码编排工具调用与高阶运行 | `@deepseek-ai/dsh-ptc-runtime`<br>`@deepseek-ai/dsh-tool-executor-ptc` | Programmatic Tool Calling (PTC) 受限脚本编排多步工具调用 |

---

## 🛡️ 里程碑 10：人机协同问答与敏感操作权限审批 (Approval & User Questions)

### 1. 对标最新官方的架构拆分
新版 `deepseek-harness` 已将人机交互明确拆分为**两个职责正交的 Capability Seams**，避免“模型提问”与“权限闸门”相互污染：

1. **权限审批接缝（`src/approval/`，对标 `@deepseek-ai/dsh-user-approval`）**
   - **服务与事件**：`ctx.approval` + `approval/request` waterfall 中间件；
   - **仅审计事件**：`approval/asked` 与 `approval/decided` 写入 Session 日志用于审计和前端状态还原，**绝不进入 `deriveMessages()` 模型上下文**；
   - **Fail-Closed 结果枚举**：`type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'`，无回答器、超时、异常或非法返回值一律按拒绝处理；
   - **会话级策略**：`type ApprovalPolicy = 'ask' | 'never'`（记录在 `approval/policy` 事件中），`'never'` 策略在进入 waterfall 前直接确定性返回 `'rejected'`（适配无头自动化/CI 场景）；
   - **工具执行守卫**：在 `tools/execute` waterfall 中对高危命令（如 `bash` 危险命令、`write_to_file`/`replace_file_content` 敏感路径或按策略拦截）发起 `ctx.approval.request(...)`。

2. **人机问答接缝（`src/interaction/`，对标 `@deepseek-ai/dsh-user-questions` + `tool-ask-user`）**
   - **服务与事件**：`ctx.userQuestions` + `user-questions/request` waterfall 中间件；
   - **模型工具**：`ask_user_question`，支持单选/多选选项、推荐项与自由文本补充（`custom`）；
   - **Presentation Intent 协议**：通过 `intent?: { kind: 'plan-review', approve: string } | { kind: 'approval', ... }` 让前端根据语义渲染专用交互卡片，而底层协议与应答结构完全统一；
   - **反哺 M9 Plan Mode 闭环**：将 M9 的 `exit_plan_mode` 接入 `ctx.userQuestions.ask({ intent: { kind: 'plan-review' } })`，在 Web 端弹出官方风格的 `PlanReviewPanel`（计划待审卡片：确认执行 / 拒绝并附带反馈 / 去聊天里说）。

```mermaid
sequenceDiagram
    participant ReactAgent as ReactLoopAgent
    participant ToolPipe as ToolsPipeline
    participant Approval as ApprovalService
    participant Questions as UserQuestionsService
    participant WebClient as WebConsole

    ReactAgent->>ToolPipe: execute(bash / write_to_file)
    ToolPipe->>Approval: request({ toolName, callId, reason })
    Approval->>WebClient: SSE approval/asked
    WebClient-->>Approval: POST /api/sessions/:id/approval (allowed-once / rejected)
    Approval-->>ToolPipe: ApprovalOutcome (fail-closed)

    ReactAgent->>ToolPipe: execute(ask_user_question / exit_plan_mode)
    ToolPipe->>Questions: ask({ questions, intent })
    Questions->>WebClient: SSE user-questions/asked
    WebClient-->>Questions: POST /api/sessions/:id/questions/answer
    Questions-->>ToolPipe: AskUserQuestionAnswer
```

---

## 🧩 里程碑 11：动态技能系统与渐进式扩展加载 (Dynamic Skill System)

### 1. 核心架构设计（对标 `dsh-skill` + `dsh-skill-filesystem` + `dsh-tool-skill`）
- **目录与文件规范**：支持目录包（`<name>/SKILL.md`）与扁平文件（`<name>.md`），技能名强制 kebab-case（`^[a-z0-9]+(?:-[a-z0-9]+)*$`）；
- **本地扫描优先级**（高优先级覆盖同名低优先级）：
  1. 项目级：`<projectRoot>/.dsh/skills` > `<projectRoot>/.agents/skills`
  2. 用户级：`~/.dsh/skills` > `~/.agents/skills`
- **双调用策略（`SkillInvocationPolicy`）**：
  - `modelInvocable`（对应 frontmatter `disable-model-invocation`，默认 `true`）：决定是否暴露在模型可见目录并允许通过 `skill` 工具加载；
  - `userInvocable`（对应 frontmatter `user-invocable`，默认 `true`）：决定是否允许用户通过 `/<skill-name>` 斜杠命令直接调用。
- **渐进式披露（Progressive Disclosure）**：
  - 初始仅在会话上下文注入精简的 `<system-reminder>` 技能索引（仅含 `name` 与 `description`）；
  - 模型按需调用 `skill({ name })` 工具加载完整正文与相对资源路径（`<skill_content>` / `<skill_resources>`）。
- **轻量边界**：`mini-harness` 保持单层本地按需扫描，不引入官方的 `dsh-scope` 多层作用域隔离与 Chokidar 文件监听。

---

## 🤖 里程碑 12：多智能体协同与树状任务委派 (In-Process Subagent Tree)

### 1. 对标最新官方的架构重写（放弃 Worker 线程与单一阻塞模型）
新版 `deepseek-harness` 的子智能体系统以**同进程激活 + 非阻塞委派 + 控制工具拆分**为核心：

- **同进程激活（`subagent-spawn-in-process` / `subagent-fork-in-process`）**：
  - 子 Agent 与父 Agent 运行在同一 Node.js 进程内，直接共享 `ctx.sessions`、`ctx.llm`、`ctx.tools` 等底座服务；
  - 每个子激活拥有独立的 `sessionId`、独立的 `AbortSignal` 与 `SubagentActivation` 生命周期句柄，支持 `spawn`（空白历史）与 `fork`（继承父会话已完结前缀）；
  - 放弃跨 Worker 线程通信与 Git Worktree 强耦合，大幅降低序列化与取消传播复杂度。
- **树状谱系与命名路由**：
  - 根 Agent 命名为 `lead`，子 Agent 按名称形成斜杠路径（如 `researcher`、`reviewer/tests`），底层路由与鉴权仍以 `sessionId` 为唯一实体标识；
  - 支持父子级联清理（`drainDescendants`），父会话取消或销毁时自动中止所有活跃子分支。
- **委派与控制工具拆分**：
  - 委派工具（`subagent`）：派生子 Agent 并立即返回句柄/状态（支持并行派发多个子任务）；
  - 控制工具（`send_message` / `list_agents` / `interrupt`）：查询树内活跃成员、跨分支发送消息（运行中转为 `steer`，空闲则唤醒新 Turn）、定向打断子 Agent。
- **Team 解耦**：共享任务板（`agent-team`）作为可选上层能力独立于标准 Subagent 树之外，不耦合进 M12 核心。

---

## 🔭 远期演进建议（Milestone 13+）与现有模块定位

1. **`src/invariants/` 定位**：新版 `deepseek-harness` 已移除运行时 Deep Freeze 守卫（改由严格 TS 边界与增量投影保障）；`mini-harness` 保留 `src/invariants/` 作为教学期不变量护栏即可，后续不再围绕它扩展复杂度。
2. **增量状态投影（`SessionProjection`）**：参考 `packages/session/session-projection`，将 `deriveMessages()`、`deriveTodos()`、Plan 状态等从每次全量扫描演进为按事件序号增量折叠的响应式视图。
3. **Programmatic Tool Calling（PTC）**：参考 `packages/ptc-runtime` 与 `tool-executor-ptc`，让模型编写受限 TypeScript/Node 代码批量编排多步工具调用，显著降低多工具循环的往返延迟与 Token 消耗。
