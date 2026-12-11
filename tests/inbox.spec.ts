import { describe, it, expect, beforeEach } from 'vitest'
import { Context } from 'cordis'
import SessionStore, { deriveInbox } from '../src/session/index.js'
import SystemPrompt from '../src/system-prompt/index.js'
import ToolRegistry from '../src/tools/index.js'
import LlmService from '../src/llm/index.js'
import { LlmAdapter, type GenerateOptions } from '../src/llm/types.js'
import type { StreamChunk } from '../src/types/stream.js'
import AgentRegistry from '../src/agent/index.js'
import AgentLoop, { createInboxMessage } from '../src/agent-loop/index.js'
import { applyInvariants } from '../src/invariants/index.js'
import SubagentPlugin, { WAIT_AGENT_TOOL } from '../src/subagent/index.js'

function textChunks(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

function toolChunks(callId: string, name: string, args: Record<string, unknown>): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: callId, name, argumentsDelta: JSON.stringify(args) },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name, arguments: args } },
    { type: 'finish', reason: { kind: 'tool-use' } },
  ]
}

describe('Durable Dual-Queue Inbox (next-turn / next-step)', () => {
  let ctx: Context

  beforeEach(async () => {
    ctx = new Context()
    await ctx.plugin(SessionStore)
    applyInvariants(ctx)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(LlmService)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(AgentLoop)
  })

  it('persists splices, reconstructs queues from event log, validates duplicates & bounds, and supports replace/remove/clear', () => {
    const lifecycle: string[] = []
    ctx.on('agent/inbox/inserted', (_a, m) => lifecycle.push(`inserted:${m.id}`))
    ctx.on('agent/inbox/discarded', (_a, m) => lifecycle.push(`discarded:${m.id}`))

    const agent = ctx.agentLoop.createAgent('ses_inbox_ops')
    const m1 = createInboxMessage('turn-1', { kind: 'user' }, 'id_1')
    const m2 = createInboxMessage('turn-2', { kind: 'user' }, 'id_2')
    const s1 = createInboxMessage('step-1', { kind: 'steering', source: 'user' }, 'id_s1')
    const s1Replacement = createInboxMessage('step-1-edited', { kind: 'steering', source: 'user' }, 'id_s1_v2')

    agent.inbox.append('next-turn', m2)
    agent.inbox.prepend('next-turn', m1)
    agent.inbox.append('next-step', s1)

    expect(agent.inbox.nextTurn.map((m) => m.id)).toEqual(['id_1', 'id_2'])
    expect(agent.inbox.nextStep.map((m) => m.id)).toEqual(['id_s1'])
    expect(agent.inbox.hasPending).toBe(true)

    // Duplicate ID across queues must be rejected
    expect(() => agent.inbox.append('next-step', createInboxMessage('dup', { kind: 'user' }, 'id_1'))).toThrow(
      /already pending/,
    )

    // Replace works across both queues
    expect(agent.inbox.replace('id_s1', s1Replacement)).toBe(true)
    expect(agent.inbox.replace('nonexistent', m1)).toBe(false)
    expect(agent.inbox.nextStep.map((m) => m.id)).toEqual(['id_s1_v2'])

    // Remove by id
    expect(agent.inbox.remove('id_2')).toBe(true)
    expect(agent.inbox.nextTurn.map((m) => m.id)).toEqual(['id_1'])

    // Reconstruct state independently from durable events (cold resume fold)
    const folded = deriveInbox(agent.session.events)
    expect(folded['next-turn'].map((m) => m.id)).toEqual(['id_1'])
    expect(folded['next-step'].map((m) => m.id)).toEqual(['id_s1_v2'])

    // Clear removes next-step before next-turn and records outcome: 'canceled'
    agent.inbox.clear()
    expect(agent.inbox.hasPending).toBe(false)
    const cancelEvents = agent.session.events.filter(
      (e) => e.type === 'agent/inbox/spliced' && e.data.outcome === 'canceled',
    )
    expect(cancelEvents.length).toBeGreaterThanOrEqual(4) // replace + remove + clear(next-step) + clear(next-turn)
    expect(lifecycle).toContain('inserted:id_1')
    expect(lifecycle).toContain('discarded:id_s1')
    expect(lifecycle).toContain('discarded:id_s1_v2')

    // Invalid persisted coordinates rejected
    expect(() =>
      deriveInbox([
        {
          type: 'agent/inbox/spliced',
          seq: 0,
          time: Date.now(),
          data: { target: 'next-turn', start: 99, inserted: [] },
        },
      ]),
    ).toThrow(/Invalid persisted inbox splice/)
  })

  it('isolates next-turn queue items across turns while claiming next-step at step boundary and supporting inject()', async () => {
    const seenPerCall: Array<{ messages: GenerateOptions['messages'] }> = []
    class DualQueueAdapter extends LlmAdapter {
      async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        seenPerCall.push({ messages: options.messages })
        const last = JSON.stringify(options.messages[options.messages.length - 1] ?? '')
        if (last.includes('Turn 1 prompt') && !last.includes('Wait tool done')) {
          yield* toolChunks('t1_tool', 'wait_for_steer', {})
          return
        }
        yield* textChunks(`Ack: ${options.messages.length} msgs`)
      }
    }

    let releaseTool!: () => void
    const toolStarted = new Promise<void>((resolve) => {
      ctx.tools.register({
        name: 'wait_for_steer',
        description: 'Pause inside step 1 of turn 1',
        parameters: { type: 'object', properties: {} },
        async execute() {
          resolve()
          await new Promise<void>((r) => {
            releaseTool = r
          })
          return 'Wait tool done'
        },
      })
    })

    ctx.llm.registerAdapter(['dual-q'], new DualQueueAdapter())
    const agent = ctx.agentLoop.createAgent('ses_dual_turn_isolation', { model: 'dual-q' })

    // inject() adds to next-step without waking idle agent; followup() queues two separate turns
    agent.inject('Silent pre-injected step note')
    expect(agent.status).toBe('idle')
    expect(agent.inbox.nextStep).toHaveLength(1)

    agent.followup('Turn 1 prompt')
    agent.followup('Turn 2 queued prompt')
    await toolStarted

    // Turn 1 claimed silent next-step + Turn 1 prompt, leaving Turn 2 prompt queued in next-turn
    expect(agent.inbox.nextStep).toHaveLength(0)
    expect(agent.inbox.nextTurn).toHaveLength(1)
    expect((agent.inbox.nextTurn[0]!.content[0] as any).text).toBe('Turn 2 queued prompt')

    // Inject mid-turn steer while tool runs -> lands in next-step, NOT next-turn
    agent.steer('Turn 1 step-2 steer')
    expect(agent.inbox.nextStep).toHaveLength(1)
    expect(agent.inbox.nextTurn).toHaveLength(1)

    releaseTool()
    await agent.whenIdle()

    expect(agent.inbox.hasPending).toBe(false)
    // LLM calls: Turn 1 Step 1 (tool), Turn 1 Step 2 (tool-result + steer), Turn 2 Step 1 (Turn 2 prompt)
    expect(seenPerCall).toHaveLength(3)
    const call1Text = JSON.stringify(seenPerCall[0]!.messages)
    expect(call1Text).toContain('Silent pre-injected step note')
    expect(call1Text).toContain('Turn 1 prompt')
    expect(call1Text).not.toContain('Turn 2 queued prompt')

    const call2Text = JSON.stringify(seenPerCall[1]!.messages)
    expect(call2Text).toContain('Turn 1 step-2 steer')
    expect(call2Text).not.toContain('Turn 2 queued prompt')

    const call3Text = JSON.stringify(seenPerCall[2]!.messages)
    expect(call3Text).toContain('Turn 2 queued prompt')

    const turnStarts = agent.session.events.filter((e) => e.type === 'turn/start')
    expect(turnStarts).toHaveLength(2)
  })

  it('supports cancel({ keepInbox: true }) to preserve pending turns vs default cancel()', async () => {
    class SlowAdapter extends LlmAdapter {
      async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        for (let i = 0; i < 40; i++) {
          options.signal?.throwIfAborted()
          await new Promise((r) => setTimeout(r, 15))
        }
        yield* textChunks('Done')
      }
    }

    ctx.llm.registerAdapter(['slow'], new SlowAdapter())
    const agent = ctx.agentLoop.createAgent('ses_keep_inbox', { model: 'slow' })

    agent.followup('First running prompt')
    agent.followup('Preserved queued prompt')
    await new Promise((r) => setTimeout(r, 20))

    agent.cancel('user pause', { keepInbox: true })
    await agent.whenIdle()

    expect(agent.inbox.nextTurn).toHaveLength(1)
    expect((agent.inbox.nextTurn[0]!.content[0] as any).text).toBe('Preserved queued prompt')

    // Now default cancel clears preserved inbox
    agent.followup('New turn prompt')
    agent.cancel('hard stop')
    await agent.whenIdle()
    expect(agent.inbox.hasPending).toBe(false)
  })

  it('wait_agent wakes only on caller next-step insertions and ignores next-turn queue items', async () => {
    await ctx.plugin(SubagentPlugin, { maxDepth: 1 })
    const caller = ctx.agentLoop.createAgent('ses_wait_caller')
    const other = ctx.agentLoop.createAgent('ses_wait_other')

    // Queue onto caller's next-turn and other's next-step: must NOT wake wait_agent
    caller.inbox.append('next-turn', createInboxMessage('queued turn', { kind: 'user' }, 'q_turn'))
    other.inject('someone else steer')

    setTimeout(() => {
      caller.inject(createInboxMessage('actual next-step wake', { kind: 'steering', source: 'user' }, 'q_step_1'))
    }, 30)

    const res = await ctx.tools.execute({
      callId: 'call_wait_1',
      name: WAIT_AGENT_TOOL,
      arguments: { timeout_ms: 500 },
      session: caller.session,
      agent: caller,
    })
    expect(res.isError).toBe(false)
    expect(JSON.parse(res.content)).toEqual({ timedOut: false })

    // Calling wait_agent again within the SAME root callId ignores already-reported 'q_step_1' and times out
    const secondRes = await ctx.tools.execute({
      callId: 'call_wait_1',
      name: WAIT_AGENT_TOOL,
      arguments: { timeout_ms: 60 },
      session: caller.session,
      agent: caller,
    })
    expect(secondRes.isError).toBe(false)
    expect(JSON.parse(secondRes.content)).toEqual({ timedOut: true })
  })
})
