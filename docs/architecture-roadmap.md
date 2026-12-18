# Mini Harness 核心架构演进路线图 (Architecture Roadmap)

> **当前基线**: `v1.9.0`（已完成 Milestone 1 ~ 14 全景路线与 Hardening M13.5 加固）  
> **对标参考**: `deepseek-harness` **`dsh-v0.3.0-rc.4`**（commit `9e7a095561`）  
> **演进方针**: 持续对齐最新版官方 `deepseek-harness` 的底层微内核本质（Cordis 插件容器、事件溯源日志、`Surface` / `SessionProjection` 增量投影、Capability Seams 与安全受限编程式调用），聚焦核心 Coding Agent 基础设施，主动剥离商业化与跨主机产品外围复杂度。

---

## 🗺️ 里程碑全景概览

| 里程碑 | 状态 | 架构职责 | 对标官方最新包 | 核心交付成果 |
| :--- | :--- | :--- | :--- | :--- |
| **Milestone 1 ~ 7** | ✅ 已完成 | 微内核、持久化、ACP、韧性、代码工具链、React 19 Web 控制台 | `dsh-agent-loop`, `dsh-session`, `dsh-acp`, `dsh-tool-fs` 等 | 完整单机 Coding Agent 与 Web/IDE 双端闭环 (`v1.2.0`) |
| **Milestone 8** | ✅ 已完成 | 上下文自动压缩与 Token 管理 | `@deepseek-ai/dsh-compaction` | 三段式事务锁、Tool 成对保护、无损投影遮蔽、`/compact` (`v1.3.0`) |
| **Milestone 9** | ✅ 已完成 | 任务规划模式与结构化待办管理 | `@deepseek-ai/dsh-plan-mode`<br>`@deepseek-ai/dsh-tool-todo` | `plan/mode` 状态机、`plan:policy` 硬拦截、`todo_write` 全量置换 (`v1.4.0`) |
| **Milestone 10** | ✅ 已完成 | 人机协同问答与敏感操作权限审批 | `@deepseek-ai/dsh-user-approval`<br>`@deepseek-ai/dsh-user-questions`<br>`@deepseek-ai/dsh-tool-ask-user` | 拆分 `ctx.approval` 与 `ctx.userQuestions` 双接缝、`ask_user_question` 工具、高危操作 fail-closed 拦截、补齐 M9 `PlanReviewPanel` 审查闭环 (`v1.5.0`) |
| **Milestone 11** | ✅ 已完成 | 动态技能系统与渐进式扩展加载 | `@deepseek-ai/dsh-skill`<br>`@deepseek-ai/dsh-skill-filesystem`<br>`@deepseek-ai/dsh-tool-skill` | `SKILL.md` 目录发现与优先级覆盖、`skill` 按需加载工具、`modelInvocable` / `userInvocable` 双调用策略 (`v1.6.0`) |
| **Milestone 12** | ✅ 已完成 | 多智能体协同与持久化双队列收件箱 | `@deepseek-ai/dsh-subagent`<br>`@deepseek-ai/dsh-subagent-spawn-in-process`<br>`@deepseek-ai/dsh-subagent-fork-in-process`<br>`@deepseek-ai/dsh-tool-subagent` / `control` | 同进程父子激活（共享 `SessionStore`）、持久化 `next-turn`/`next-step` `ReactLoopInbox`、委派与控制工具拆分 (`v1.7.0`) |
| **Milestone 13** | ✅ 已完成 | 增量状态投影 Capability Seam | `@deepseek-ai/dsh-session-projection`<br>`@deepseek-ai/dsh-session/surface` | `ctx.sessionProjections` 统一注册表与 Watermark Cell、`messages` / `inbox` / `plan` / `todos` / `approvalPolicy` / `subagentCatalog` 迁移、SSE `session/projection` 推送与 Web `QueueDock` (`v1.8.0`) |
| **Hardening (M13.5)** | ✅ 已完成 | 全里程碑核心底座对齐加固 | `@deepseek-ai/dsh-tools`<br>`@deepseek-ai/dsh-fs`<br>`@deepseek-ai/dsh-fs-observation-policy`<br>`@deepseek-ai/dsh-subagent`<br>`@deepseek-ai/dsh-session-store` | `isConcurrencySafe` 工具批处理与 `pre/post/result` 钩子、`ctx.fs` (`LocalFileSystem`) + `fsObservationPolicy` 过期防护、持久化投影 Checkpoint、`agent/turn-stopping` / `request-error` / `assistant/attempt`、`SubagentCapacity` 并发池与 SSE `?sinceSeq=` (`v1.8.x`) |
| **Milestone 14** | ✅ 已完成 | Programmatic Tool Calling (PTC) | `@deepseek-ai/dsh-ptc-runtime`<br>`@deepseek-ai/dsh-ptc-runtime-node`<br>`@deepseek-ai/dsh-tool-registry-ptc`<br>`@deepseek-ai/dsh-tool-registry-native` | `ctx.ptcRuntime` (`NodePtcRuntime` + `stripTypeScriptTypes` VM 沙箱)、`ToolRegistry.setRoot()` 根切换、`run_code`、`tools:ptc-only` + `tools:sdk`、`tool/ptc-dispatch-*` 审计与 Web 子调用卡片 (`v1.9.0`) |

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
- **轻量边界**：`mini-harness` 保持单层本地按需扫描，不引入官方的 `dsh-scope` 多层作用域隔离、远程 `exec-host` 技能挂载与 Chokidar 文件监听。

---

## 🤖 里程碑 12：多智能体协同与持久化双队列收件箱 (Subagent Tree & Dual-Queue Inbox)

### 1. 核心架构（对标 `dsh-subagent` + `subagent-spawn/fork-in-process` + `dsh-agent-loop/inbox`）
- **同进程激活（Spawn / Fork）**：
  - 子 Agent 与父 Agent 运行在同一 Cordis 容器内，直接共享 `ctx.sessions`、`ctx.llm`、`ctx.tools` 等服务；
  - 每个子激活拥有独立 `sessionId`、`AbortSignal` 与 `SubagentActivation` 句柄，支持空白上下文（`subagent`）与已完成 Turn 前缀分叉（`subagent_fork`）。
- **持久化双队列收件箱（`ReactLoopInbox`）**：
  - 对标 `@deepseek-ai/dsh-agent-loop/inbox`，所有 `followup`（`next-turn`）、`steer`/`inject`（`next-step`）以及子 Agent 协作消息/结算通知统一经 `'agent/inbox/spliced'` 持久化落盘；
  - Step 边界原子 `claim()`，确保 `tool/call` → `tool/result` 配对绝不被并发消息撕裂，并支持 `cancel(..., { keepInbox: true })` 与冷恢复重构。
- **委派与控制工具拆分**：
  - 委派工具：`subagent`、`subagent_fork`（立即返回非阻塞句柄）；
  - 控制工具：`list_agents`、`send_message`（空闲 `followup` / 运行中 `steer`）、`wait_agent`（仅监听调用者 `next-step` 新插入 ID）、`interrupt_agent`（祖先授权保留队列中断）。

---

## 📊 里程碑 13：会话增量状态投影 (Session Projection Capability Seam)

### 1. 三方职责解耦与领域迁移（对标 `dsh-session-projection`）
- **框架统一驱动 (`ctx.sessionProjections`)**：单一订阅 `session/created` 与 `session/event`，为各注册单元维护按 `seq` 递增的 Watermark Cell，依靠 `Object.is` 引用稳定性屏蔽无关变更并触发 `onChanged` / `onEventChanged`。
- **全领域纯单元迁移**：将 `messages`（宿主机内部使用，替代每步全量扫描 `deriveMessages`）、`inbox`、`plan`、`todos`、`approvalPolicy`、`subagentCatalog` 6 大领域全部迁移为 `ProjectionDefinition` 纯同步折叠单元（保留无注册表时的向后兼容回退）。
- **Web 增量同步与 QueueDock**：`WebServer` 通过 SSE 推送 `{ type: 'session/projection', seq, data: { asOfSeq, changes } }` 增量帧，前端 `FloatingInputArea` 接入持久化双队列 `QueueDock` 实时展示排队的 `next-turn` / `next-step` 任务。

---

## 🔧 Hardening Sprint (M13.5)：全里程碑细节对齐加固清单（✅ 已完成）

严格对照 `deepseek-harness` `dsh-v0.3.0-rc.4` 的核心契约完成以下底座加固：

1. **工具并发调度与三段执行管线（`src/tools/` + `src/agent-loop/` + `src/plan/` + `src/approval/`，直接服务 M14）**
   - 为 `ToolDefinition` 引入对标 `@deepseek-ai/dsh-tools` 的 `isConcurrencySafe?(args): boolean`（缺省或抛错一律视为 `exclusive` 屏障）与 `ToolExecution.deferContext()` / `concludeTurn()`；
   - 新增 `tools/pre-execute`（`PreToolDecision`）、`tools/post-execute`（`PostToolDecision`）与 `tools/result` 管线事件，并将 M9 Plan 写拦截与 M10 `registerApprovalToolGuard` 迁移至 `tools/pre-execute`（保持 M10 fail-closed `'allowed-once'` / `'rejected'` / `'cancelled'` / `'unavailable'` 与 `'ask' | 'never'` 会话策略，不额外自创规则）；
   - 将 `ReactLoopAgent` 工具调用升级为 `ToolRegistry.executeBatch()`（支持 `maxParallelToolCalls` 并发池、`exclusive` 屏障、按序提交事件及 `additionalContexts` 延后注入 `next-step`）。
2. **文件系统 Seam 与观察新鲜度策略（`src/fs/` + `src/tools/file.ts`）**
   - 抽象 `ctx.fs` (`FileSystem` / `LocalFileSystem`，per-`targetKey` 串行队列锁 + `(mtimeMs, size)` CAS 版本校验)；
   - 新增纯事件插件 `fsObservationPolicy`（WeakMap 按 Session 追踪 `fs/observed` 状态，在 `fs/edit-intent` / `fs/write-intent` 触发 `FS_NOT_OBSERVED` 与 `FS_STALE_VERSION` 防护；未挂载 `ctx.fs` 时保留 `node:fs` 无条件写行为，与 `dsh-fs-observation-policy` 对齐）；
   - 确认 `src/skill/filesystem.ts` 已具备 `.git` 向上根目录探测逻辑（`findProjectRoot`）。
3. **Web `QueueDock`、断线增量追帧、Persistence Checkpoint 与 `SubagentCapacity`（`src/session-persistence/` + `src/subagent/` + `src/web/`）**
   - `WebServer` 补齐 `GET /api/sessions/:id/events?sinceSeq=` 增量追帧（`SessionContext.tsx` 接入 `sinceSeq` 与 `seq` 去重），保留并打通 `POST /api/sessions/:id/queue` (`edit` / `remove` / `steer`) 与 `/queue/steer-all`；
   - `JsonlSessionPersistence`（`.proj.json`）与 `SqliteSessionPersistence`（`projection_checkpoints` 表）接入 `saveCheckpoint()` / `loadCheckpoint()`，`AgentLoop.resumeAgent()` 优先调用 `restoreFloor()` + `hydrate()` 恢复尾部日志；
   - `SubagentRuntime` 新增 `maxActiveSubagents`、`rootPools`、`capacityOf()` 与 `CAPACITY_EXCEEDED` 并发池容量限制。
4. **Loop 生命周期精细化与失败现场留证（`src/agent-loop/` + `src/types/session.ts` + `web/`）**
   - 新增 `agent/turn-stopping`（串行介入钩子）、`agent/request-error`（`{ kind: 'retry' }` waterfall 恢复）、`assistant/attempt` 与部分流中止时的 `assistant/message` (`interrupted: true`) 持久化留证，`EventReplayView` 增加尝试记录展示。

---

## ⚙️ 里程碑 14：Programmatic Tool Calling (`ctx.ptcRuntime` + `run_code`)（✅ 已完成）

> **架构修正说明**：官方在 `dsh-v0.3.0` 周期已**正式下线 `@deepseek-ai/dsh-tool-executor-ptc` 与整套 `packages/workflow/*`**，统一演进为 **Root Tool Registry 切换机制**（`dsh-tool-registry-native` vs `dsh-tool-registry-ptc`）+ 独立的 **`@deepseek-ai/dsh-ptc-runtime`**。

### 1. 对标最新官方的架构设计
1. **代码执行运行时接缝（`src/ptc-runtime/`，对标 `@deepseek-ai/dsh-ptc-runtime` + `ptc-runtime-node`）**
   - 提供 `ctx.ptcRuntime` 服务：`resolve()` + `run(PtcRunSpec)` + `release(owner)`；
   - 基于 Node 原生 `stripTypeScriptTypes` 与 `node:vm`（关闭 `strings`/`wasm` 动态求值）安全执行受限 TypeScript 异步函数体，将 `inspect(...values)` / `console.*` 采集到 `output: PtcOutput[]`（支持 `BoundedOutputCollector` 字节限额截断与 `PtcInspectableValue`）；
   - 将宿主工具以 `PtcBindingNamespace`（`global: 'tools'`，Null-prototype 属性保护防原型污染 + 类型化 `ToolCallError`）暴露为异步函数，并严格约束 `timeoutMs` 与 `AbortSignal` 硬中止。
2. **PTC 工具注册表根切换（`src/tool-registry-ptc/` + `src/tools/`，对标 `@deepseek-ai/dsh-tool-registry-ptc`）**
   - `ToolRegistry` 支持 `setRoot()`、`NativeToolRegistry` 与 `executeNative()`：切换为 `PtcToolRegistry` 后模型仅可见 **`run_code({ code, description, timeoutMs? })`**，直接调用原生工具名按未注册拒绝；
   - **确定性 TypeScript SDK 自动生成**：`renderToolsSdk()` 按工具名字典序确定性生成 `tools:ptc-only` 与 `tools:sdk` 系统提示词段落；
   - **配额、并发池与安全复用**：
     - 按 `isConcurrencySafe` + `maxParallelSubCalls` 调度并发与序屏障，按 `floor(timeoutMs / 60000 * maxSubCallsPerMinute)` 计算调用上限；
     - 分配 `${parentCallId}:ptc:${n}` ID，经由 `executeNative()` 穿透 M9 Plan 策略、M10 `ctx.approval`、M13.5 `ctx.fs` 守卫并记录 log-only 审计事件 `tool/ptc-dispatch-start` / `tool/ptc-dispatch`。

```mermaid
sequenceDiagram
    participant ReactAgent as ReactLoopAgent
    participant PtcReg as PtcToolRegistry
    participant PtcRun as NodePtcRuntime
    participant ToolPipe as NestedToolPipeline

    ReactAgent->>PtcReg: run_code({ code, description })
    PtcReg->>PtcRun: run(program, bindings={ tools }, budget)
    alt 沙箱内多工具编排 (并发受控)
        PtcRun->>ToolPipe: await tools.view_file / grep_search (id: call:ptc:N)
        ToolPipe-->>PtcRun: 输出正文或 ToolCallError
    end
    PtcRun-->>PtcReg: { output(inspect), outputTruncated, error? }
    PtcReg-->>ReactAgent: tool/result (单次汇总进上下文)
```

---

## 🧭 刻意不复刻的官方外围边界

为保持 `mini-harness` 作为教学与原型微内核的清晰度和可控性，以下 `deepseek-harness` `dsh-v0.3.0-rc.4` 中的商业产品或重型系统外围能力**继续不纳入复刻范围**：
- **商业外围**：`account/` 账号体系、`connector/`（Notion / Linear）、`boot/plugin-market/` 插件市场与在线更新、`product-telemetry` / `otel`。
- **多端重型外设**：`exec-host/` & `ssh/` 跨机守护进程、Electron 桌面外壳、`cua` / `browser-use` / `office-kit` / `liveshare` / `forge` / `im/` 渠道机器人。
- **重作用域隔离与已废弃模块**：`dsh-scope` 多层注册表隔离、已从官方主干移除的 `runtime-diagnostics/invariants`（本仓库保留现有轻量 `src/invariants/` 仅作教学期不变式示例）以及已下线的 `packages/workflow/*`。
