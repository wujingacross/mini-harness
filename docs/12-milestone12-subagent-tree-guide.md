# Milestone 12: 多智能体协同与树状任务委派 (In-Process Subagent Tree)

> **对标官方最新模块**: `@deepseek-ai/dsh-subagent`、`@deepseek-ai/dsh-subagent-spawn-in-process`、`@deepseek-ai/dsh-subagent-fork-in-process`、`@deepseek-ai/dsh-tool-subagent`、`@deepseek-ai/dsh-tool-subagent-control`  
> **核心目标**: 放弃笨重的 Worker 线程隔离与单一阻塞式调用，直接与最新版 `deepseek-harness` 对齐，在同一 Node.js / Cordis 进程内通过**独立 `Session` + 独立 `AbortSignal` + 非阻塞异步激活 + 控制工具拆分 + 树状级联通信**实现工业级多智能体协同。

---

## 1. 架构设计与模块化职责

```
src/subagent/
├── types.ts    # ROOT_AGENT_NAME ('lead'), SubagentProvider, SubagentActivation, SubagentResult, SubagentError
├── runtime.ts  # SubagentRuntime (ctx.subagents): 同进程 Spawn/Fork、树状目录、路径路由、跨分支收发与级联中止
├── tools.ts    # 委派与控制工具集 (subagent, subagent_fork, list_agents, send_message, wait_agent, interrupt_agent)
└── index.ts    # Cordis 插件装配入口
```

### 为什么放弃 Node.js Worker 线程而选择“同进程激活”？
1. **服务共享零开销**：子 Agent 与父 Agent 运行在同一个 Cordis 微内核容器中，直接共用 `ctx.sessions`、`ctx.llm`、`ctx.tools`、`ctx.skills` 与 `ctx.approval`。
2. **语义严格的上下文隔离**：每个子激活拥有独立的 `sessionId` 与 `ReactLoopAgent` 实例：
   - **`spawn`（`SpawnInProcessProvider`）**：创建空白 `Session`，完全不继承父上下文；
   - **`fork`（`ForkInProcessProvider`）**：仅拷贝父会话最后一个已完成 `turn/end` 之前的平衡事件前缀作为 `seed`，严禁拷贝未闭合的当前轮工具调用，杜绝转录损坏。
3. **非阻塞异步委派**：调用 `subagent` / `subagent_fork` 立即返回句柄（`sessionId` 与路径名），父智能体可并行派发多个子任务、主动用 `wait_agent` 等待，或在子智能体完成后自动接收 `<subagent_settled>` 通知。

---

## 2. 树状协作谱系、工具拆分与交互时序

* **树状命名规范**：
  * 根节点固定为 **`lead`**（禁止子智能体占用该保留名）；
  * 子智能体名称须匹配 `/^[a-z][a-z0-9-]{0,31}$/`，默认自动分配 `agent-1`、`agent-2`...；
  * 深层后代按层级形成斜杠路径（如 `reviewer/tests`），底层路由与鉴权严格以所属 `rootSessionId` 与真实 `sessionId` 为准。
* **委派与控制工具拆分**：
  * **委派工具**：`subagent`（空白派生）、`subagent_fork`（前缀分叉派生）；
  * **控制工具**：
    * `list_agents`：从父会话持久化的 `subagent/catalog` 递归遍历完整协作成员树与运行状态；
    * `send_message`：跨分支点对点消息传递（运行中通过 `steer` 入持久化 `next-step` 队列，空闲态通过 `followup` 入 `next-turn` 队列并冷唤醒）；
    * `wait_agent`：订阅 `agent/inbox/inserted` 并读取 `caller.inbox.nextStep`（按已报 `message.id` 去重，不受 `next-turn` 队列干扰）；
    * `interrupt_agent`：祖先授权的 fire-and-return 中断（`cancel(..., { keepInbox: true })` 保留队列与日志以便后续 `send_message` 续聊）。

```mermaid
sequenceDiagram
    participant LeadAgent as LeadAgent
    participant Runtime as SubagentRuntime
    participant WorkerAgent as ChildAgent
    participant SessionStore as SessionStore

    LeadAgent->>Runtime: subagent({ name: "researcher", prompt })
    Runtime->>SessionStore: create child session + append subagent/catalog
    Runtime-->>LeadAgent: 立即返回 ("Started subagent researcher")
    Runtime->>WorkerAgent: 启动独立 ReactLoopAgent
    LeadAgent->>LeadAgent: wait_agent({ timeout_ms })
    WorkerAgent->>Runtime: send_message({ agent: "lead", message })
    Runtime->>SessionStore: 写入 agent/inbox/spliced (target: next-step) 并触发 inserted
    Runtime-->>LeadAgent: 立即唤醒 wait_agent，下一步边界 claim 后物化 agent/relay
    WorkerAgent-->>Runtime: 子任务结束 (whenIdle)
    Runtime->>SessionStore: 入队 settlement (steer/followup) 并在边界物化 subagent/settled
```

---

## 3. 持久化双队列 Inbox、压缩与不变式护栏集成

* **持久化双队列收件箱（[`src/agent-loop/inbox.ts`](../src/agent-loop/inbox.ts)）**：
  * 对标 `@deepseek-ai/dsh-agent-loop` `ReactLoopInbox`，所有用户输入（`followup` / `'next-turn'`）、中途干预（`steer` / `inject` / `'next-step'`）以及子智能体消息/结算通知统一通过 `agent/inbox/spliced` 事件持久化到 `Session`；
  * `Session.inbox`（`foldInboxEvent` / `deriveInbox`）同步折叠出 `'next-turn'` 与 `'next-step'` 队列并校验越界与重复 `message.id`；
  * 仅在 Step 边界 `claim(target, turn)` 领取后才物化为 `user/message` / `steering/message` / `agent/relay` / `subagent/settled`，确保 `tool/call` → `tool/result` 配对绝不被打断，且支持冷恢复与 `cancel(..., { keepInbox: true })`。
* **`SessionEventMap` 扩展**（[`src/types/session.ts`](../src/types/session.ts)）：
  * `agent/inbox/spliced`：记录 `next-turn` / `next-step` 的入队、领取与取消操作；
  * `subagent/catalog`：持久化记录直接子智能体创建清单（仅审计/目录遍历，不入模型上下文）；
  * `agent/relay`：记录智能体间消息，`deriveMessages()` 投影为 `<agent-message source="...">`；
  * `subagent/settled`：记录子任务终态汇报，`deriveMessages()` 投影为 `<subagent_settled>`；
* **与 M5 `Invariants` 与 M8 `Compaction` 无缝协同**：
  * [`src/invariants/index.ts`](../src/invariants/index.ts) 在 `session/created` 时同步已有 `seed` 历史序号与 `turn/end` 状态，确保 `fork` 会话在开启不可变守卫时零冲突追加；
  * [`src/compaction/engine.ts`](../src/compaction/engine.ts) 将 `agent/relay` 与 `subagent/settled` 纳入可压缩窗口；
* **与 Web 控制台集成**：
  * [`Sidebar.tsx`](../web/src/components/Sidebar.tsx) 按 `parentSession` 自动缩进渲染父子会话树与 `spawn` / `fork` 徽标、运行状态呼吸灯，点击任意子智能体即可实时查看其独立轨迹流；
  * [`TrajectoryStream.tsx`](../web/src/components/TrajectoryStream.tsx) 与 [`EventReplayView.tsx`](../web/src/components/EventReplayView.tsx) 完整可视化委派、协作消息与结算事件。

---

## 4. 自动化测试验证

[`tests/subagent-tree.spec.ts`](../tests/subagent-tree.spec.ts)（7 项端到端测试）与 [`tests/inbox.spec.ts`](../tests/inbox.spec.ts)（4 项持久化双队列 Inbox 测试）全面覆盖：
1. 非阻塞 `subagent` 派生、上下文完全隔离与 `<subagent_settled>` 自动通知唤醒；
2. `subagent_fork` 仅继承已完成 `turn/end` 前缀、排除当前进行中 Turn（含 `Invariants` 守卫验证）；
3. `list_agents`、`wait_agent` 实时唤醒、`send_message` 双向通信与空闲冷唤醒；
4. 保留名 `lead` 校验、嵌套深度上限 `maxDepth`（`DEPTH_LIMIT_EXCEEDED`）与 `interrupt_agent` 祖先鉴权；
5. `WebServer` `GET /api/sessions/:id/subagents` 与树状层级接口验证；
6. 并行子智能体结算与中途 `agent/relay` 到达时严格维持 `tool/call` -> `tool/result` 配对及历史交错恢复；
7. 持久化 `agent/inbox/spliced` 双队列（`next-turn` / `next-step`）分离、冷折叠恢复、`inject()`、`cancel({ keepInbox: true })` 与 `wait_agent` 精确去重。
