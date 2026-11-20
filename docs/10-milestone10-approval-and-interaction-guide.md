# Milestone 10: 人机协同问答与敏感操作权限审批 (Approval & User Questions)

> **对标官方最新模块**: `@deepseek-ai/dsh-user-approval`、`@deepseek-ai/dsh-user-questions`、`@deepseek-ai/dsh-tool-ask-user`  
> **核心目标**: 将人机协同明确拆分为**权限审批接缝 (`ctx.approval`)** 与 **结构化问答接缝 (`ctx.userQuestions`)**，严格保障高危操作 fail-closed 安全边界，并反哺补齐 Milestone 9 `exit_plan_mode` 的 Web 端交互式计划审查闭环（`PlanReviewPanel`）。

---

## 1. 架构设计：为什么拆分为两个独立接缝？

在最新 `deepseek-harness` 中，人机协同不再耦合在单一模块中，而是按职责拆分为两个完全正交的 Capability Seams：

| 维度 | 权限审批接缝 (`src/approval/`) | 人机问答接缝 (`src/interaction/`) |
| :--- | :--- | :--- |
| **核心问题** | “这个具体高危动作是否被允许执行？” | “模型需要向用户澄清什么设计/偏好？” |
| **Cordis 服务** | `ctx.approval` (`ApprovalService`) | `ctx.userQuestions` (`UserQuestionService`) |
| **Waterfall 事件** | `approval/request` | `user-questions/request` |
| **事件溯源记录** | `approval/asked`、`approval/decided`、`approval/policy`（**仅审计，绝不进入模型上下文**） | `user-questions/asked`、`user-questions/answered`（结果通过 `tool/result` 返回给模型） |
| **默认失败策略** | **严格 Fail-Closed**：无回答器、回答器抛错、非法返回值一律收敛为 `'unavailable'`（拒绝执行） | 抛出带稳定错误码的 `UserQuestionError`（`NO_PROVIDER` / `ASK_CANCELLED` / `ASK_ABORTED`） |
| **典型调用方** | `tools/execute` 高危命令守卫（`rm -rf`、`git push --force`、`sudo` 等） | `ask_user_question` 工具、M9 `exit_plan_mode`（通过 `intent: { kind: 'plan-review' }` 复用） |

---

## 2. 核心时序与闭环

```mermaid
sequenceDiagram
    participant ReactAgent as ReactLoopAgent
    participant ToolPipe as ToolsPipeline
    participant Approval as ApprovalService
    participant Questions as UserQuestionsService
    participant WebServer as WebServerAPI
    participant WebUI as WebConsole

    ReactAgent->>ToolPipe: execute(bash "rm -rf ./dist")
    ToolPipe->>Approval: request({ toolName, callId, reason })
    Approval->>WebServer: approval/request waterfall
    Approval-->>WebUI: SSE approval/asked
    WebUI->>WebServer: POST /api/sessions/:id/approval (allowed-once / rejected)
    WebServer-->>Approval: ApprovalOutcome
    Approval-->>ToolPipe: 仅 allowed-once 放行执行

    ReactAgent->>ToolPipe: execute(exit_plan_mode / ask_user_question)
    ToolPipe->>Questions: ask({ questions, intent })
    Questions->>WebServer: user-questions/request waterfall
    Questions-->>WebUI: SSE user-questions/asked
    WebUI->>WebServer: POST /api/sessions/:id/questions/answer
    WebServer-->>Questions: AskUserQuestionAnswer
    Questions-->>ToolPipe: 返回结构化用户决策
```

---

## 3. 关键实现细节

### 3.1 `ctx.approval` 权限审批与高危守卫 (`src/approval/`)
- **封闭枚举**：`ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'`。
- **会话级策略**：`ApprovalPolicy = 'ask' | 'never'`，通过 `approval/policy` 事件持久化。当策略为 `'never'` 时，在进入 waterfall 前直接确定性返回 `'rejected'`，任何后续插件都无法绕过。
- **Turn 边界不变量**：`ctx.approval.request()` 强制要求处于活跃 Turn 内，确保审计对（`approval/asked` / `approval/decided`）始终被包在 Turn 边界内。
- **高危工具守卫 (`registerApprovalToolGuard`)**：挂载在 `tools/execute` waterfall，对高危 `bash` 命令和配置项 `guardedTools` 自动触发审批。

### 3.2 `ctx.userQuestions` 与 `ask_user_question` (`src/interaction/`)
- **Presentation Intent 协议**：通过 `intent?: { kind: 'plan-review', approve: string }` 将前端展示形态与底层问答协议解耦。
- **补齐 M9 计划审查闭环**：当 `PlanMode` 以 `{ autoApprove: false }` 启动（如 `src/demo/web.ts`）时，`exit_plan_mode` 自动调用 `ctx.userQuestions.ask({ intent: { kind: 'plan-review' } })`，前端 [`QuestionCard.tsx`](../web/src/components/QuestionCard.tsx) 识别后自动渲染琥珀色头部“计划待审”卡片，支持**确认执行**、**拒绝并附带修订建议**以及**去聊天里说**三种交互路径。

### 3.3 Web 控制台交互 (`web/src/components/`)
- [`ApprovalCard.tsx`](../web/src/components/ApprovalCard.tsx)：高危操作审批弹窗卡片（展示风险说明、命令预览、允许一次/拒绝按钮）。
- [`QuestionCard.tsx`](../web/src/components/QuestionCard.tsx)：统一承载 `ask_user_question` 单选/多选/自定义输入卡片与 `plan-review` Markdown 方案审查卡片。
- [`FloatingInputArea.tsx`](../web/src/components/FloatingInputArea.tsx)：左下角新增会话审批策略切换器（`审批: Ask` / `审批: Never`）与 Plan Mode 活跃态 `Plan ×` 胶囊。

---

## 4. 自动化测试验证

新增 [`tests/approval-and-interaction.spec.ts`](../tests/approval-and-interaction.spec.ts)（9 项用例），覆盖：
1. 空闲态调用 `ctx.approval.request()` 拒绝校验；
2. 无回答器/回答器异常时严格 fail-closed（`'unavailable'`），且审计事件不进入 `deriveMessages()`；
3. 会话级 `'never'` 策略在 waterfall 前直接拦截；
4. `AbortSignal` 取消挂起审批并落盘 `'cancelled'`；
5. `tools/execute` 高危 Bash 命令守卫放行/拦截闭环；
6. `ctx.userQuestions` 输入与 `plan-review` intent 校验；
7. `ask_user_question` 工具端到端执行与结果格式化；
8. `exit_plan_mode` 通过 `ctx.userQuestions` 完成拒绝反馈、取消去聊天与批准退出三路径；
9. `WebServer` HTTP REST 端点（`/approval`、`/approval/policy`、`/questions/answer`）端到端联调。
