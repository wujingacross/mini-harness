# Mini Harness (DeepSeek Harness / dsh Educational Reconstruction)

[English](README.md) | [简体中文](README_CN.md)

<p align="center">
  <a href="https://github.com/wujingacross/mini-harness"><img src="https://img.shields.io/badge/GitHub-mini--harness-blue?logo=github" alt="GitHub"></a>
  <a href="https://github.com/wujingacross/mini-harness/releases"><img src="https://img.shields.io/badge/Release-v1.9.0-green" alt="Release"></a>
  <a href="https://github.com/wujingacross/mini-harness/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow" alt="License"></a>
  <a href="https://api.deepseek.com"><img src="https://img.shields.io/badge/LLM-DeepSeek--V3%20%7C%20DeepSeek--R1-4D6BFE" alt="DeepSeek"></a>
  <a href="https://zed.dev"><img src="https://img.shields.io/badge/Protocol-ACP%20(Zed%20Editor)-orange" alt="ACP"></a>
  <a href="https://cordis.moe"><img src="https://img.shields.io/badge/Framework-Cordis%204%20Microkernel-purple" alt="Cordis"></a>
</p>

> 🚀 A clean-room, educational reconstruction of **DeepSeek Harness (`deepseek-harness` / `dsh` / DeepSeek Code)** coding agent framework.

**Mini Harness** is an architectural faithful, clean-room reconstruction of the core foundation behind **DeepSeek Code** (the official **`deepseek-harness`** monorepo). It demonstrates how to build a production-grade coding agent framework from the ground up using **Microkernel Architecture (Cordis 4)**, **Capability Seams**, **Event-Sourced Sessions**, **Dedicated Code Tools**, and **ACP (Agent Client Protocol)**.

---

## 🗺️ Mapping with Official `deepseek-harness (dsh)` Packages

Mini Harness maps the multi-package complexity of official `@deepseek-ai/dsh-*` into an accessible single-package architecture without losing core design rigor:

| Official `deepseek-harness` Package | Mini Harness Module | Core Architectural Responsibility |
| :--- | :--- | :--- |
| `@deepseek-ai/dsh-agent-loop` | [`src/agent-loop/`](src/agent-loop/) | ReAct Loop state machine (Turn ➔ Step ➔ Tool execution) |
| `@deepseek-ai/dsh-session` | [`src/session/`](src/session/) | Event-sourced session store, `deriveMessages` projection & repair |
| `@deepseek-ai/dsh-session-projection` | [`src/session-projection/`](src/session-projection/) | Incremental state projection Capability Seam, watermark cells, checkpoints & live SSE pushes |
| `@deepseek-ai/dsh-session-persistence` | [`src/session-persistence/`](src/session-persistence/) | Write-Behind buffer with JSONL / SQLite backends |
| `@deepseek-ai/dsh-compaction` | [`src/compaction/`](src/compaction/) | Context compaction seam, tool-pairing balance, transaction locks & `/compact` command |
| `@deepseek-ai/dsh-plan-mode` | [`src/plan/`](src/plan/) | Plan mode state machine, `plan:policy` prompt guidance, `/plan` commands & `exit_plan_mode` review |
| `@deepseek-ai/dsh-tool-todo` | [`src/todo/`](src/todo/) | Structured `todo_write` tool, whole-list replace, concurrency control & `deriveTodos` state projection |
| `@deepseek-ai/dsh-user-approval` | [`src/approval/`](src/approval/) | Fail-closed `ctx.approval` seam, `approval/request` waterfall, audit-only events & high-risk tool guard |
| `@deepseek-ai/dsh-user-questions` / `tool-ask-user` | [`src/interaction/`](src/interaction/) | `ctx.userQuestions` seam, `ask_user_question` tool & unified `plan-review` intent cards |
| `@deepseek-ai/dsh-skill` / `skill-filesystem` / `tool-skill` | [`src/skill/`](src/skill/) | Priority-based `SKILL.md` discovery, `skill` progressive loader, `modelInvocable` / `userInvocable` policy & `/skill-name` invocation |
| `@deepseek-ai/dsh-subagent` / `tool-subagent` / `control` | [`src/subagent/`](src/subagent/) | In-process `spawn` / `fork` activation tree, non-blocking delegation, `send_message`, `list_agents`, `wait_agent` & `interrupt_agent` |
| `@deepseek-ai/dsh-tools` | [`src/tools/`](src/tools/) | Tool registry, `isConcurrencySafe` batch scheduler & `pre/post/result` execution hooks |
| `@deepseek-ai/dsh-fs` / `fs-local` / `fs-observation-policy` | [`src/fs/`](src/fs/) | `ctx.fs` per-target serialized locking, CAS version guards & `FS_NOT_OBSERVED` / `FS_STALE_VERSION` protection |
| `@deepseek-ai/dsh-ptc-runtime` / `ptc-runtime-node` | [`src/ptc-runtime/`](src/ptc-runtime/) | Type-stripped `node:vm` TypeScript sandbox, `inspect(...)` bounded output & `ToolCallError` |
| `@deepseek-ai/dsh-tool-registry-ptc` / `native` | [`src/tool-registry-ptc/`](src/tool-registry-ptc/) | Root registry switching, `run_code` entry, deterministic `tools:sdk` codegen & nested scheduling |
| `@deepseek-ai/dsh-tool-fs` / `tool-str-replace-editor` | [`src/tools/file.ts`](src/tools/file.ts) | `view_file` line slicing, `replace_file_content` surgical editing, `write_to_file` |
| `@deepseek-ai/dsh-tool-fs-search` | [`src/tools/search.ts`](src/tools/search.ts) | `find_by_name` glob search, `grep_search` regex code search |
| `@deepseek-ai/dsh-acp` | [`src/acp/`](src/acp/) | JSON-RPC 2.0 stdio gateway connecting **Zed** & ACP editors |
| `@deepseek-ai/dsh-llm-deepseek` | [`src/llm/deepseek.ts`](src/llm/deepseek.ts) | DeepSeek API SSE streaming & R1 reasoning extraction |
| `@deepseek-ai/dsh-tool-bash` / `bash-local` | [`src/bash/`](src/bash/) & [`src/tools/bash.ts`](src/tools/bash.ts) | Process group isolation (`detached`), timeout escalation & 64KB truncation |
| `@deepseek-ai/dsh-invariants` | [`src/invariants/`](src/invariants/) | Runtime state machine invariant assertions & Deep Freeze immutability |

---

## 🌟 Key Architecture Principles

1. **Microkernel Architecture (Everything is a Plugin)**:
   - Built on top of the Cordis microkernel. Core services (`ctx.llm`, `ctx.sessions`, `ctx.sessionPersistence`, `ctx.acpBridge`, `ctx.tools`, `ctx.systemPrompt`, `ctx.bash`, `ctx.agents`, `ctx.agentLoop`) are isolated plugins.
   - Cross-cutting concerns wrap around execution seams via Cordis `waterfall` without modifying core loops.

2. **Dedicated Code Editing & Search Toolchain**:
   - `view_file`: Safe line-sliced file reading with line numbers;
   - `replace_file_content`: Precise surgical string replacement with uniqueness validation and unified diff preview;
   - `find_by_name` & `grep_search`: Fast codebase exploration excluding noise folders.

3. **Event-Sourced Session Log**:
   - The single source of truth is an append-only sequence of typed events.
   - LLM message history is dynamically derived via the pure projection function `deriveMessages()`.

4. **Industrial Persistence & Crash Recovery**:
   - Write-Behind Buffering and Turn-end Flush Checkpoints eliminate I/O lag in the hot path.
   - Crash Recovery (`interruptedTurnClosers`) automatically synthesizes boundary closers for dangling tool calls.

5. **Modern IDE Integration (Agent Client Protocol - ACP)**:
   - Implements JSON-RPC 2.0 stdio protocol for native integration with **Zed** and modern ACP editors.
   - Multi-session multiplexing with structured streaming for reasoning, text, and rich tool-call execution cards.

6. **System Resilience & Hardening**:
   - Runtime Invariants Guard enforcing strict monotonic sequence ordering and event Deep Freezing.
   - Mid-turn Steering (`<steering>`) for dynamic real-time human intervention.
   - Cascading process group cancellation.

7. **Context Compaction & Token Management**:
   - 3-phase atomic transaction locks (`compaction/start`, `compaction/summary`, `compaction/end`) to guarantee deterministic concurrency control.
   - Tool pairing boundary balancing (`balanceToolPairingRange`) preventing orphaned tool calls or broken execution pairs.
   - Append-only event preservation with non-destructive `shadowedSeqs` masking during dynamic message projection (`deriveMessages()`).
   - Triple trigger modes: pre-step token pressure threshold, runtime context overflow emergency recovery, and manual `/compact` user command.

8. **Modern React 19 Web Console**:
   - High-density trajectory stream with Markdown rendering, collapsible tool inspection cards, and token cost telemetry.
   - Interactive model switching (DeepSeek-V3 / DeepSeek-R1 / Mock LLM) and manual compaction actions.

9. **Plan Mode & Structured Todo Tracking**:
   - `planMode`: Logged collaboration state machine ensuring the model explores and designs before executing destructive changes.
   - Dynamic prompt policy injection (`plan:policy`) and atomic step-boundary state transitions (`pendingIntents`).
   - `exit_plan_mode`: Human-in-the-loop review workflow presenting Markdown plans for approval or iterative feedback.
   - `todo_write`: Whole-list replacement tracking multi-step execution with single/parallel in-progress discipline.

---

## 📂 Project Structure

```
mini-harness/
├── src/
│   ├── types/               # Core vocabulary (ContentBlocks, StreamChunks, SessionEvents, SessionHeader)
│   ├── session/             # Event-sourced session store & message projection (+ repair & compaction masking)
│   ├── session-persistence/ # Session Persistence Seam (Write-Behind buffer + Checkpoints)
│   ├── compaction/          # Context Compaction Seam (Engine, Tool Pairing Balance, Summarizer)
│   ├── plan/                # 【New】Plan Mode Seam (Engine, Reviewed Exit Tool, Policy Prompt)
│   ├── todo/                # 【New】Todo Tracking Seam (Whole-list Replacement Tool & State Derivation)
│   ├── acp/                 # Agent Client Protocol (ACP) IDE Bridge
│   ├── invariants/          # Runtime invariants guard & Deep Freeze immutability
│   ├── system-prompt/       # Ordered section prompt assembly & tool schema providers
│   ├── tools/               # Tool registry & tools/execute waterfall pipeline
│   │   ├── bash.ts          # Model-facing bash tool definition
│   │   ├── file.ts          # view_file, replace_file_content, write_to_file
│   │   └── search.ts        # find_by_name, grep_search
│   ├── bash/                # Bash Capability Seam (Interface + Local process group impl)
│   ├── llm/                 # Model adapters (Mock LLM + Real DeepSeek SSE adapter)
│   ├── agent/               # Agent registry & global lifecycle events (+ steer / cancel)
│   ├── agent-loop/          # ReAct Loop state machine (+ resumeAgent & /plan command hooks)
│   ├── web/                 # Web server (REST API + SSE Trajectory & Session streaming)
│   ├── ui/                  # Interactive stdio CLI with ANSI streaming rendering
│   └── demo/
│       ├── echo.ts          # Milestone 1: Echo Agent Demo
│       ├── coding.ts        # Milestone 2, 3 & 6: Real Coding Agent with Persistence, File & Search Tools
│       ├── acp.ts           # Milestone 4 & 6: Production ACP Server for Zed / IDE with File & Search Tools
│       └── web.ts           # Milestone 7, 8 & 9: Full-stack Web Console Server
├── web/                     # React 19 + Vite Frontend SPA Console
│   ├── src/components/      # TrajectoryStream, TodoList, SessionSidebar, ModelSelector, Tool Cards
│   └── src/context/         # SessionContext & SSE Real-time Subscription (+ Plan & Todo State)
├── docs/                    # Architecture & implementation tutorials (Milestones 1-9)
│   ├── 01-milestone1-echo-agent.md
│   ├── 02-milestone2-coding-agent.md
│   ├── 03-milestone3-session-persistence.md
│   ├── 04-milestone4-acp-ide-integration.md
│   ├── 05-milestone5-resilience-and-hardening.md
│   ├── 06-milestone6-code-editing-and-search-tools.md
│   ├── 07-milestone7-web-ui-interaction.md
│   ├── 08-milestone8-compaction-guide.md
│   └── 09-milestone9-plan-mode-and-todo-guide.md
├── tests/                   # Automated test suites (14 test suites, 52 tests passing)
│   ├── echo.spec.ts
│   ├── bash.spec.ts
│   ├── file-tools.spec.ts
│   ├── search-tools.spec.ts
│   ├── deepseek-adapter.spec.ts
│   ├── session-persistence.spec.ts
│   ├── resume.spec.ts
│   ├── acp.spec.ts
│   ├── invariants.spec.ts
│   ├── steering.spec.ts
│   ├── cancellation.spec.ts
│   ├── web-server.spec.ts
│   ├── compaction.spec.ts
│   └── plan-and-todo.spec.ts # 【New】Plan mode, exit_plan_mode review & todo_write tests
├── package.json
└── tsconfig.json
```

---

## 🚀 Quick Start

### 1. Install Dependencies
```bash
pnpm install
```

### 2. Run Tests
```bash
pnpm test
```

### 3. Run Demos

#### Option A: Stdio Coding Agent (CLI)
```bash
export DEEPSEEK_API_KEY=sk-your-key-here
pnpm run demo:coding
```

#### Option B: ACP Server for Zed / IDE
Add to Zed's `settings.json`:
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

#### Option C: Web GUI Console (Browser)
```bash
pnpm run demo:web
# Open http://localhost:3000
```

---

## 🗺️ Roadmap & Milestones

- [x] **Milestone 1**: Foundation & Echo Agent (Microkernel, Event Sourcing, ReAct Loop, Stdio CLI)
- [x] **Milestone 2**: Coding Agent Core (DeepSeek API SSE Adapter + Local Bash Process Group Executor)
- [x] **Milestone 3**: Industrial Persistence (JSONL / SQLite append logs, Crash Recovery, `ctx.agentLoop.resumeAgent()`)
- [x] **Milestone 4**: Editor Integration (ACP - Agent Client Protocol JSON-RPC for Zed/IDE)
- [x] **Milestone 5**: Hardening (Invariants contract verification, Cancellation, Mid-turn Steering)
- [x] **Milestone 6 (v1.1.0)**: Dedicated Code Editing & Discovery Tools (`view_file`, `replace_file_content`, `find_by_name`, `grep_search`)
- [x] **Milestone 7 (v1.2.0)**: Modern React 19 Web Console (Trajectory Stream, Collapsible Tool Inspection, Real-time Telemetry, Dynamic Model Switch, Full-height Sidebar)
- [x] **Milestone 8 (v1.3.0)**: Context Compaction & Token Management (Token pressure check, atomic 3-phase compaction lock, tool pairing balance, `/compact` manual trigger & Web visual summary)
- [x] **Milestone 9 (v1.4.0)**: Plan Mode & Structured Todo Tracking (`/plan` command, `plan:policy` prompt injection, `exit_plan_mode` review, `todo_write` task checklist & Web console progress bar)
- [x] **Milestone 10 (v1.5.0)**: Human-in-the-Loop Interaction & Sensitive Tool Approval (`ctx.approval` fail-closed guard, `ctx.userQuestions` + `ask_user_question`, unified Web `PlanReviewPanel` & approval policy switcher)
- [x] **Milestone 11 (v1.6.0)**: Dynamic Skill System & Progressive Loading (`.dsh/skills` / `.agents/skills` priority discovery, `skill` tool, `modelInvocable` / `userInvocable` policy, `/skill-name` gesture & Web skills menu)
- [x] **Milestone 12 (v1.7.0)**: Subagent & Multi-Agent Task Delegation (In-process `spawn` / `fork` activation tree, non-blocking `subagent` / `subagent_fork`, `send_message` / `list_agents` / `wait_agent` / `interrupt_agent` & Web session tree)
- [x] **Milestone 13 (v1.8.0)**: Incremental Session Projection Capability Seam (`ctx.sessionProjections`, incremental `messages` / `inbox` / `plan` / `todos` / `approvalPolicy` / `subagentCatalog`, checkpoints, SSE `session/projection` pushes & Web `QueueDock`)
- [x] **Hardening Sprint (M13.5)**: Core Infrastructure Alignment & Hardening (`isConcurrencySafe` parallel tool batching, `ctx.fs` + `fsObservationPolicy`, `agent/turn-stopping` / `request-error` / `assistant/attempt`, `SubagentCapacity`, persistence projection checkpoints & SSE `?sinceSeq=` replay)
- [x] **Milestone 14 (v1.9.0)**: Programmatic Tool Calling (`ctx.ptcRuntime` + `run_code`) (Node VM type-stripped TypeScript sandbox, Root Tool Registry switching, deterministic `tools:sdk` codegen, nested concurrency/guards & Web sub-dispatch cards)

---

## 📚 Detailed Documentation

* 📖 [Milestone 1 Architecture & Implementation Guide](docs/01-milestone1-echo-agent.md)
* 📖 [Milestone 2 Coding Agent & Bash Capability Guide](docs/02-milestone2-coding-agent.md)
* 📖 [Milestone 3 Industrial Persistence & Crash Recovery Guide](docs/03-milestone3-session-persistence.md)
* 📖 [Milestone 4 Modern IDE Integration & ACP Gateway Guide](docs/04-milestone4-acp-ide-integration.md)
* 📖 [Milestone 5 System Resilience & Hardening Guide](docs/05-milestone5-resilience-and-hardening.md)
* 📖 [Milestone 6 Code Editing & Search Toolchain Guide](docs/06-milestone6-code-editing-and-search-tools.md)
* 📖 [Milestone 7 React 19 Web Console & Trajectory Stream Guide](docs/07-milestone7-web-ui-interaction.md)
* 📖 [Milestone 8 Context Compaction & Token Management Guide](docs/08-milestone8-compaction-guide.md)
* 📖 [Milestone 9 Plan Mode & Structured Todo Tracking Guide](docs/09-milestone9-plan-mode-and-todo-guide.md)
* 📖 [Milestone 10 Human-in-the-Loop Approval & User Questions Guide](docs/10-milestone10-approval-and-interaction-guide.md)
* 📖 [Milestone 11 Dynamic Skill System & Progressive Loading Guide](docs/11-milestone11-skill-system-guide.md)
* 📖 [Milestone 12 In-Process Subagent Tree & Control Guide](docs/12-milestone12-subagent-tree-guide.md)
* 📖 [Milestone 13 Incremental Session Projection Seam Guide](docs/13-milestone13-session-projection-guide.md)
* 🔧 [Hardening Sprint (M13.5) Core Infrastructure Alignment & Hardening Guide](docs/13.5-hardening-sprint-guide.md)
* ⚙️ [Milestone 14 Programmatic Tool Calling (PTC / run_code) Guide](docs/14-milestone14-ptc-guide.md)
* 🧭 [Architecture Evolution Roadmap (Architecture Roadmap)](docs/architecture-roadmap.md)

---

## ⚖️ Disclaimer

**Mini Harness** is an independent, educational open-source project created for technical research and architectural learning purposes. It is not an official product of DeepSeek AI, and is not affiliated with, endorsed by, or associated with DeepSeek AI.
