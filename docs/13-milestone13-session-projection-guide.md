# Milestone 13: 会话增量状态投影 (Session Projection Capability Seam)

> **对标官方最新模块**: `@deepseek-ai/dsh-session-projection`、`@deepseek-ai/dsh-session/surface`  
> **核心目标**: 将分散在各领域插件中的历史事件全量回扫重构为统一的**响应式增量投影注册表 (`ctx.sessionProjections`)**；每个领域只提供纯同步折叠单元 `ProjectionDefinition`，框架层负责单次事件驱动、Watermark 缓存、引用稳定性检测以及向 Web 端 SSE 精准推送 `session/projection` 增量帧。

---

## 1. Capability Seam 三方职责解耦

```
src/session-projection/
├── types.ts     # SessionProjectionMap（声明合并可扩展）、ProjectionDefinition、ProjectionHandle、Snapshot
├── registry.ts  # SessionProjectionRegistry (ctx.sessionProjections): Watermark Cell 推进、变更流与 Checkpoint
├── messages.ts  # messagesProjectionDefinition: O(1) 增量构建模型上下文消息与 Compaction 遮蔽
└── index.ts     # 统一导出与 Cordis Service 挂载
```

1. **框架层（`SessionProjectionRegistry`）**：仅订阅一次 `session/created` 和 `session/event`，维护 `(registration, session)` 的 `UnitCell { state, observedSeq, views: [prev, curr] }`，保证跨多插件同步一致性快照（`snapshot(session)`）。
2. **领域提供方**：无需订阅任何事件总线，只定义纯函数：
   - `init(header)`：初始空状态；
   - `apply(state, event)`：若不关心该事件，**必须原样返回 `state` 引用**（借助 `Object.is` 实现零下游重算与零无效推送）；
   - `wire.view(state)`：将内部宿主状态映射为客户端可见视图，并由 `wire.summary` 控制是否进入列表摘要（`summaryKeys()`）。
3. **消费端 / 载体层**：服务端路由与 SSE 流直接读取 `snapshot()` 并转发 `onEventChanged()` 产出的 `{ type: 'session/projection', seq, data: { asOfSeq, changes } }` 增量帧，前端 `SessionContext` 直接消费现成状态值并渲染 `QueueDock`（展示持久化 `next-turn` / `next-step` 队列）。

```mermaid
sequenceDiagram
    participant Store as SessionStore
    participant Registry as ProjectionRegistry
    participant Domain as DomainPlugins
    participant WebAPI as WebServerSSE
    participant Client as WebConsole

    Domain->>Registry: register(plan / todos / inbox / approvalPolicy / subagentCatalog / messages)
    Store->>Registry: emit session/event (seq=N)
    Registry->>Registry: advance UnitCell & compare Object.is(prevView, currView)
    Registry-->>WebAPI: onEventChanged(session, changes, seq=N)
    WebAPI-->>Client: SSE session/projection { asOfSeq, changes }
    Client->>Client: 更新 Plan / Todo / Policy / QueueDock 视图
```

---

## 2. 已迁移的 6 大增量投影单元

| Projection Key | 所属模块 | 可见性 (`wire`) | 核心职责 |
| :--- | :--- | :--- | :--- |
| **`inbox`** | [`src/agent-loop/inbox.ts`](../src/agent-loop/inbox.ts) | Client (`summary: true`) | 增量折叠 `agent/inbox/spliced` 维护 `next-turn` 与 `next-step` 双队列 |
| **`messages`** | [`src/session-projection/messages.ts`](../src/session-projection/messages.ts) | Host-only（无 `wire`） | 替代每次 Step 全量重算 `deriveMessages()`，精确保持多工具延迟与压缩遮蔽 |
| **`plan`** | [`src/plan/engine.ts`](../src/plan/engine.ts) | Client (`summary: true`) | 跟踪 `plan/mode` 状态，`O(1)` 读取当前激活状态 |
| **`todos`** | [`src/todo/tool.ts`](../src/todo/tool.ts) | Client (`summary: true`) | 跟踪 `todo/write` 最新全量待办列表 |
| **`approvalPolicy`** | [`src/approval/service.ts`](../src/approval/service.ts) | Client (`summary: true`) | 跟踪 `approval/policy` 覆盖值并叠加插件默认策略 |
| **`subagentCatalog`** | [`src/subagent/runtime.ts`](../src/subagent/runtime.ts) | Client (`summary: true`) | 维护父会话派生的 `subagent/catalog` 条目以加速树遍历 |

---

## 3. 检查点（Checkpoint / Restore）与持久化兼容

- `checkpoint(session)`：导出 `{ [key]: { ver, seq, val } }` 纯 JSON 检查点快照；
- `restoreFloor(checkpoint)` 与 `restore(checkpoint, events, baseSeq, header)`：支持按版本校验与仅回放检查点之后的后缀事件切片；
- `viewCheckpoint(checkpoint, keys?)`：支持零日志回扫的冷列表读取；
- 所有领域插件均保留向后兼容回退：当单独在极简测试中未挂载 `SessionProjectionRegistry` 时，仍无缝退化到原有直读逻辑。

---

## 4. 自动化测试验证

[`tests/session-projection.spec.ts`](../tests/session-projection.spec.ts) 验证了：
1. 增量按 `seq` 推进、无关事件引用稳定性（`Object.is`）以及仅内部字段变化时抑制多余 `onChanged` / `onEventChanged` 通知；
2. 句柄注销后的 Retained Reader 继续推进、`checkpoint` 导出、`restoreFloor` 计算与 `stateVersion` 不兼容拒绝；
3. `messagesProjectionDefinition` 在多工具批处理延迟（`steering`、`agent/relay`、`subagent/settled`）与 `compaction/summary` 遮蔽下与 `Session.deriveMessages()` 结果 100% 一致；
4. `plan`、`todos`、`approvalPolicy`、`inbox` 全链路接入 `WebServer`，实时推送 SSE `session/projection` 帧并响应 `GET /api/sessions/:id/projections`。
