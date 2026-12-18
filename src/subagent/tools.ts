import type { Context } from 'cordis'
import type { Agent } from '../agent/index.js'
import type { ToolDefinition, ToolExecution } from '../tools/index.js'
import type { SubagentRuntime } from './runtime.js'
import { ROOT_AGENT_NAME } from './types.js'

export const SUBAGENT_TOOL = 'subagent'
export const SUBAGENT_FORK_TOOL = 'subagent_fork'
export const LIST_AGENTS_TOOL = 'list_agents'
export const SEND_MESSAGE_TOOL = 'send_message'
export const WAIT_AGENT_TOOL = 'wait_agent'
export const INTERRUPT_AGENT_TOOL = 'interrupt_agent'

function getRuntime(ctx: Context): SubagentRuntime {
  const runtime = ctx.get('subagents') as SubagentRuntime | undefined
  if (!runtime) {
    throw new Error('subagent tools require ctx.subagents service')
  }
  return runtime
}

function resolveCallingAgent(ctx: Context, exec?: ToolExecution) {
  if (exec?.agent) return exec.agent
  if (exec?.session) {
    const found = ctx.agents.list().find((a) => a.session === exec.session)
    if (found) return found
  }
  throw new Error(`${exec?.name || 'subagent tool'} requires a calling agent`)
}

export function createDelegationTool(
  ctx: Context,
  options: { provider: 'spawn' | 'fork'; toolName: string },
): ToolDefinition<{
  description: string
  name?: string
  prompt: string
  model?: string
}> {
  const isFork = options.provider === 'fork'
  return {
    name: options.toolName,
    description: isFork
      ? 'Delegate a task to a forked subagent seeded with this conversation\'s completed turns so far (does not see the current in-flight turn). Starts asynchronously and returns immediately; use send_message or wait_agent to coordinate.'
      : 'Delegate a self-contained task to an independent subagent running in its own fresh context. Starts asynchronously and returns immediately; the runtime delivers a completion notice when it finishes, and you can communicate via send_message / list_agents / interrupt_agent.',
    parameters: {
      type: 'object',
      properties: {
        description: {
          type: 'string',
          description: 'A short (3-5 word) description of the delegated task.',
        },
        name: {
          type: 'string',
          description:
            'Optional unique kebab-case name (lowercase letters, digits, hyphens, starting with a letter; "lead" is reserved). Defaults to agent-1, agent-2, ...',
        },
        prompt: {
          type: 'string',
          description: isFork
            ? 'The task for the forked subagent (already sees completed parent turns).'
            : 'Complete self-contained instructions for the fresh subagent.',
        },
        model: {
          type: 'string',
          description: 'Optional model override for this subagent.',
        },
      },
      required: ['description', 'prompt'],
    },
    async execute(args, exec) {
      const runtime = getRuntime(ctx)
      const parent = resolveCallingAgent(ctx, exec)

      const activation = await runtime.startActivation({
        provider: options.provider,
        label: args.description,
        name: args.name,
        prompt: [{ type: 'text', text: args.prompt }],
        parent,
        agentOptions: args.model ? { model: args.model } : undefined,
        delivery: 'parent',
        signal: exec?.signal,
      })

      return `Started ${isFork ? 'forked ' : ''}subagent "${activation.name}" (sessionId: ${activation.childId}).`
    },
  }
}

export function createListAgentsTool(ctx: Context): ToolDefinition<Record<string, never>> {
  return {
    name: LIST_AGENTS_TOOL,
    isConcurrencySafe: () => true,
    description:
      'List all agents in your collaboration tree (the root "lead" agent and all descendants, showing slash paths, running/inactive status, and descriptions).',
    parameters: {
      type: 'object',
      properties: {},
    },
    async execute(_args, exec) {
      const runtime = getRuntime(ctx)
      const caller = resolveCallingAgent(ctx, exec)
      const root = runtime.rootOf(caller)
      const entries = runtime.listDescendants(root.session.id)

      const lines = [
        `${ROOT_AGENT_NAME} [${root.status === 'running' ? 'running' : 'inactive'}] — root agent`,
        ...entries.map(
          (e) => `${e.path} [${e.status}]${e.label ? ` — ${e.label}` : ''}`,
        ),
      ]
      return lines.join('\n')
    },
  }
}

export function createSendMessageTool(ctx: Context): ToolDefinition<{ agent: string; message: string }> {
  return {
    name: SEND_MESSAGE_TOOL,
    description:
      'Send a message to another agent in your subagent tree (e.g., "lead", a child name, or slash path like "reviewer/tests"). Running agents receive it as a live steer; idle agents wake up in a new turn.',
    parameters: {
      type: 'object',
      properties: {
        agent: {
          type: 'string',
          description: 'Target agent name or path in the collaboration tree (e.g., "lead" or "worker-1").',
        },
        message: {
          type: 'string',
          description: 'The message content to deliver.',
        },
      },
      required: ['agent', 'message'],
    },
    async execute(args, exec) {
      const runtime = getRuntime(ctx)
      const sender = resolveCallingAgent(ctx, exec)
      const targetSessionId = runtime.resolveName(sender, args.agent)
      const messageId = runtime.sendMessage(sender, targetSessionId, [
        { type: 'text', text: args.message },
      ])
      return `Message delivered to agent "${args.agent}" (messageId: ${messageId}).`
    },
  }
}

export function createWaitAgentTool(ctx: Context): ToolDefinition<{ timeout_ms?: number }> {
  const reported = new WeakMap<Agent, { callId: string; ids: Set<string> }>()

  return {
    name: WAIT_AGENT_TOOL,
    description:
      'Wait for input in your next-step inbox (agent messages, subagent completion notices, or user steering). Returns immediately if unseen next-step input is pending (`{ "timedOut": false }`); ignores next-turn queue items.',
    parameters: {
      type: 'object',
      properties: {
        timeout_ms: {
          type: 'number',
          description: 'Wait timeout in milliseconds (default 15000, range 50..3600000).',
        },
      },
    },
    async execute(args, exec) {
      const caller = resolveCallingAgent(ctx, exec)
      const timeoutMs = args?.timeout_ms ?? 15_000
      if (!Number.isFinite(timeoutMs) || timeoutMs < 50 || timeoutMs > 3_600_000) {
        throw new Error('timeout_ms must be between 50 and 3600000')
      }

      const callId = exec?.callId ?? 'wait_agent'
      const previous = reported.get(caller)
      const seen = previous?.callId === callId ? previous.ids : undefined

      const result = await new Promise<{ timedOut: boolean }>((resolve, reject) => {
        let settled = false
        const cleanup = () => {
          clearTimeout(timer)
          offInserted()
          offDisposed()
          exec?.signal?.removeEventListener('abort', onAbort)
        }
        const finish = (timedOut: boolean) => {
          if (settled) return
          settled = true
          cleanup()
          resolve({ timedOut })
        }
        const checkPendingNextStep = () => {
          const pending = caller.inbox.nextStep
          if (pending.some((m) => seen?.has(m.id) !== true)) {
            reported.set(caller, { callId, ids: new Set(pending.map((m) => m.id)) })
            finish(false)
          }
        }
        const onAbort = () => {
          if (settled) return
          settled = true
          cleanup()
          reject(new Error('wait_agent aborted'))
        }
        const offInserted = ctx.on('agent/inbox/inserted', (recipient) => {
          if (recipient === caller || recipient.session === caller.session) {
            checkPendingNextStep()
          }
        })
        const offDisposed = ctx.on('agent/disposed', (disposed) => {
          if (disposed === caller) {
            onAbort()
          }
        })

        const timer = setTimeout(() => finish(true), timeoutMs)
        // 先订阅再检查既有 next-step，防止唤醒事件在订阅间隙丢失
        if (exec?.signal?.aborted) {
          onAbort()
        } else {
          exec?.signal?.addEventListener('abort', onAbort, { once: true })
          checkPendingNextStep()
        }
      })

      return JSON.stringify(result)
    },
  }
}

export function createInterruptAgentTool(ctx: Context): ToolDefinition<{ agent: string }> {
  return {
    name: INTERRUPT_AGENT_TOOL,
    description:
      'Request an active descendant subagent to stop its current execution immediately (fire-and-return). Can still be resumed later via send_message.',
    parameters: {
      type: 'object',
      properties: {
        agent: {
          type: 'string',
          description: 'Name or path of a descendant subagent created under you.',
        },
      },
      required: ['agent'],
    },
    async execute(args, exec) {
      const runtime = getRuntime(ctx)
      const caller = resolveCallingAgent(ctx, exec)
      const targetSessionId = runtime.resolveName(caller, args.agent)
      runtime.interrupt(targetSessionId, { kind: 'ancestor', agent: caller })
      return JSON.stringify({ accepted: true, agent: args.agent })
    },
  }
}

export function registerSubagentToolsAndPrompt(ctx: Context): () => void {
  const disposers: Array<() => void> = [
    ctx.tools.register(createDelegationTool(ctx, { provider: 'spawn', toolName: SUBAGENT_TOOL })),
    ctx.tools.register(createDelegationTool(ctx, { provider: 'fork', toolName: SUBAGENT_FORK_TOOL })),
    ctx.tools.register(createListAgentsTool(ctx)),
    ctx.tools.register(createSendMessageTool(ctx)),
    ctx.tools.register(createWaitAgentTool(ctx)),
    ctx.tools.register(createInterruptAgentTool(ctx)),
    ctx.systemPrompt.section({
      name: 'subagent:identity',
      order: 60,
      text: (session) => {
        if (!session) return ''
        const runtime = ctx.get('subagents') as SubagentRuntime | undefined
        if (!runtime) return ''
        const agent = ctx.agents.list().find((a) => a.session === session)
        if (!agent) return ''

        const names = runtime.namesOf(agent)
        const lines: string[] = []
        if (names.parent === undefined) {
          lines.push(`You are the root agent. Your name is "${names.self}".`)
          lines.push(
            'You can delegate independent subtasks to asynchronous subagents via `subagent` (fresh context) or `subagent_fork` (inherits your completed turns), inspect active agents via `list_agents`, message them via `send_message`, wait for updates via `wait_agent`, or stop them via `interrupt_agent`.',
          )
        } else {
          lines.push(`You are a subagent delegated by "${names.parent}". Your name is "${names.self}".`)
          lines.push(`The root agent of your collaboration tree is "${ROOT_AGENT_NAME}".`)
          lines.push(
            `Use \`send_message({ agent: "${names.parent}", message: "..." })\` to report important findings back to your delegator, or message any peer discovered with \`list_agents\`.`,
          )
        }
        return lines.join('\n')
      },
    }),
  ]

  return () => {
    for (const d of disposers) d()
  }
}
