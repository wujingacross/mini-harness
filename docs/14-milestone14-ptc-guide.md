# Milestone 14: Programmatic Tool Calling (`ctx.ptcRuntime` + `run_code`) 实战指南

> **对标官方最新模块**: `@deepseek-ai/dsh-ptc-runtime`、`@deepseek-ai/dsh-ptc-runtime-node`、`@deepseek-ai/dsh-tool-registry-ptc`、`@deepseek-ai/dsh-tool-registry-native`  
> **核心目标**: 在受限 TypeScript 沙箱中让大模型用一段脚本批量编排多工具调用（循环、过滤、条件分支、`Promise.all` 并行读与有序写），仅通过 `inspect(...)` 把精炼结果返回主对话上下文；同时让每次嵌套调用依然 100% 穿过宿主的 Plan 策略、Approval 审批守卫与 `ctx.fs` 新鲜度检查，并落盘 `tool/ptc-dispatch-*` 审计事件以供前端可视化。

---

## 1. 为什么用 Root Tool Registry 切换代替工具循环外挂？

早期版本曾尝试外挂式 Python/Worker 执行器，但在 `dsh-v0.3.0` 主干中，官方统一收敛为 **Root Tool Registry 根切换 + 独立能力接缝 `ctx.ptcRuntime`**：

```
src/
├── ptc-runtime/             # 能力接缝定义与 Node VM 类型擦除沙箱实现
│   ├── types.ts             # PtcRunRequest, PtcRunSpec, PtcRunResult, PtcBindingNamespace, PtcInspectableValue
│   ├── runtime.ts           # PtcRuntime 抽象 Service 与 NodePtcRuntime (stripTypeScriptTypes + node:vm)
│   └── index.ts
├── tools/index.ts           # 新增 ToolRootRegistry / NativeToolRegistry / setRoot() / nativeTools() / executeNative()
└── tool-registry-ptc/       # PTC 根工具注册表与 SDK 自动生成
    ├── types.ts             # PtcDispatchStartEventData, PtcDispatchEventData, PtcRegistryConfig
    ├── ts-types.ts          # jsonSchemaToTs() & renderToolsSdk() 确定性生成 tools:sdk
    ├── registry.ts          # PtcToolRegistry: run_code + 并发/屏障调度池 + tools:ptc-only / tools:sdk 段落
    └── index.ts             # Cordis 插件入口
```

---

## 2. 核心设计机制详解

### 2.1 类型擦除沙箱运行时 (`src/ptc-runtime/`)
- **原生 TypeScript 零依赖执行**：利用 Node 24 原生 `node:module` `stripTypeScriptTypes` 对异步函数体源码进行类型擦除；
- **强隔离 `node:vm` 上下文**：创建独立沙箱全局域并关闭动态代码求值（`codeGeneration: { strings: false, wasm: false }`），禁止访问宿主 `process`、`fs` 或构造 `eval` / `Function`；
- **Null-prototype 防原型链污染**：所有命名空间对象均通过 `Object.create(null)` + `Object.defineProperty` 构造；
- **类型化异常与结构化预算**：
  - 每次宿主绑定调用失败时抛出命名空间声明的 `ToolCallError` 实例（挂载 `err.toolName`）；
  - 通过 `BoundedOutputCollector` 限制最大输出字节（超限截断并置位 `outputTruncated: true`）；
  - 超时与 `AbortSignal` 分别结算为 `PtcRunResult.error`（`'timeout' | 'abort' | 'exception' | 'invalid-output' | 'output-limit'`），便于模型自愈重调。

### 2.2 Root Registry 切换与确定性 SDK 生成 (`src/tool-registry-ptc/`)
- **单一面向模型入口**：调用 `ctx.tools.setRoot(ptcRegistry)` 后，`ctx.tools.get()` / `schemas()` 仅暴露 **`run_code({ code, description, timeoutMs? })`**；若模型仍尝试直接调用底层工具名（如 `view_file`），`ToolRegistry` 将返回 `Error: Tool "view_file" is not registered.` 拒绝越界。
- **确定性 TypeScript SDK (`tools:sdk`)**：`renderToolsSdk()` 对当前所有可用底层工具按名字典序排序，生成 `ToolArgsMap`、`ToolOutputMap`、`ToolCallError`、`declare const tools` 与 `declare function inspect(...)`，确保不变工具集生成逐字节一致的提示词以最大化命中 KV-Cache。

### 2.3 嵌套子调用调度、安全守卫与只审计日志
- **嵌套并发与序屏障**：`PtcToolRegistry` 内部复用 `ToolRegistry.executionMode(call, true)` 识别 `isConcurrencySafe`：`Promise.all([tools.view_file(...), tools.grep_search(...)])` 真正受控并行（`maxParallelSubCalls`，默认 `10`），而写文件/`bash` 等 `exclusive` 工具自动形成序屏障；
- **速率总预算防死循环**：按 `floor((timeoutMs / 60000) * maxSubCallsPerMinute)`（默认 `1024/min`）限制单次 `run_code` 允许尝试的最大子调用次数；
- **守卫全穿透**：每一次嵌套子调用分配确定性 ID（`${parentCallId}:ptc:${n}`），经由 `ctx.tools.executeNative()` 完整触发 M9 Plan 写拦截、M10 `ctx.approval` 审批守卫、`ctx.fs` 版本检查与 `tools/post-execute`；
- **Log-only 审计事件**：每次嵌套子调用依次追加 `'tool/ptc-dispatch-start'` 与 `'tool/ptc-dispatch'` 事件，供 [`TrajectoryStream.tsx`](../web/src/components/TrajectoryStream.tsx) 与 [`EventReplayView.tsx`](../web/src/components/EventReplayView.tsx) 渲染子调用轨迹卡片，而 `deriveMessages()` 与 `messagesProjection` 忽略这两类事件，**不污染模型主上下文**。

```mermaid
sequenceDiagram
    participant ReactAgent as ReactLoopAgent
    participant PtcReg as PtcToolRegistry
    participant PtcRun as NodePtcRuntime
    participant Pipe as ToolRegistryNativePipe
    participant Guard as PlanAndApprovalGuards

    ReactAgent->>PtcReg: tool/call run_code({ code, description })
    PtcReg->>PtcRun: run(spec, bindings={ tools }, ToolCallError)
    alt inside async TS program
        PtcRun->>PtcReg: await tools.view_file / bash
        PtcReg->>Pipe: executeNative(subCallId = call:ptc:N)
        Pipe->>Guard: waterfall tools/pre-execute & post-execute
        Guard-->>Pipe: allow / deny / ask outcome
        Pipe-->>PtcReg: settled content + isError
        PtcReg-->>PtcRun: return output string or throw ToolCallError
    end
    PtcRun-->>PtcReg: { output(inspect), outputTruncated, error? }
    PtcReg-->>ReactAgent: tool/result (仅精炼 inspect 输出进上下文)
```

---

## 3. 在 Web 控制台体验 PTC 模式

默认 `pnpm run demo:web` 保持原生工具模式以保持交互兼容性；可通过环境变量或命令行开关随时一键启用 PTC 模式：

```bash
ENABLE_PTC=1 pnpm run demo:web
# 或
tsx src/demo/web.ts --ptc
```

启用后，模型仅看到 `run_code` 工具及系统提示词自动生成的 `tools:sdk` 声明；Web 端轨迹流会自动将 `run_code` 展开为 TypeScript 源码预览、嵌套子调用列表（含 `#N` 序号、参数与状态）以及最终 `inspect(...)` 汇总输出。

---

## 4. 自动化测试验证

[`tests/ptc.spec.ts`](../tests/ptc.spec.ts) 验证了：
1. `NodePtcRuntime` 独立运行时契约：TypeScript 类型擦除执行、`inspect`/`console.log`、宿主绑定参数与 `ToolCallError` 类型化异常、`node:vm` 全局对象与 `eval`/`process` 隔离、超时 (`timeout`) / `AbortSignal` (`abort`) / 输出字节截断 (`outputTruncated`) 及非法 `timeoutMs` / 保留全局变量校验 (`PtcRuntimeError`)；
2. `ToolRegistry.setRoot()` 与 `PtcToolRegistry`：切换后仅 `run_code` 对模型可见（直接调原生工具失败）、卸载后无缝恢复原生工具集、`tools:ptc-only` 与确定性排序 `tools:sdk` 提示词生成；
3. `PtcToolRegistry` 嵌套调度与安全穿透：`Promise.all` 下 `isConcurrencySafe` 工具真实重叠并行而 `exclusive` 工具严格串行、M9 Plan 策略与 M10 `ctx.approval` 拦截在 `run_code` 内部生效并抛出 `ToolCallError`、`maxSubCallsPerMinute` 超限截断与 `deferContext` 透传；
4. 端到端 `ReactLoopAgent` 驱动 `run_code` 多步循环：验证 `'tool/ptc-dispatch-start'` / `'tool/ptc-dispatch'` 写入会话日志且**不进入** `deriveMessages()` 模型上下文。
