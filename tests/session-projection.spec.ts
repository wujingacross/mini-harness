import { describe, it, expect, beforeEach } from 'vitest'
import { Context } from 'cordis'
import SessionStore from '../src/session/index.js'
import SessionProjectionRegistry, {
  messagesProjectionDefinition,
  selectProjectedMessages,
  type ProjectionDefinition,
} from '../src/session-projection/index.js'
import SystemPrompt from '../src/system-prompt/index.js'
import ToolRegistry from '../src/tools/index.js'
import LlmService from '../src/llm/index.js'
import { MockLlmAdapter } from '../src/llm/mock.js'
import AgentRegistry from '../src/agent/index.js'
import AgentLoop from '../src/agent-loop/index.js'
import PlanMode, { planProjectionDefinition } from '../src/plan/index.js'
import ToolTodo from '../src/todo/index.js'
import ApprovalPlugin from '../src/approval/index.js'
import WebServer from '../src/web/index.js'
import SubagentPlugin from '../src/subagent/index.js'

declare module '../src/session-projection/types.js' {
  interface SessionProjectionMap {
    counterView: number
  }
}

describe('Milestone 13: Session Projection Capability Seam', () => {
  let ctx: Context

  beforeEach(async () => {
    ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
  })

  it('folds committed events incrementally by seq and honors reference stability + onEventChanged', () => {
    let applyCount = 0
    const counterDef: ProjectionDefinition<'counterView', { count: number; hidden: number }> = {
      key: 'counterView',
      stateVersion: 1,
      init: () => ({ count: 0, hidden: 0 }),
      apply(state, event) {
        applyCount++
        if (event.type === 'user/message') {
          return { count: state.count + 1, hidden: state.hidden }
        }
        if (event.type === 'turn/start') {
          // Mutates internal state while leaving client wire view (`state.count`) unchanged!
          return { count: state.count, hidden: state.hidden + 1 }
        }
        // Unrelated event -> must return exact same reference
        return state
      },
      wire: {
        view: (state) => state.count,
        summary: true,
      },
    }

    const handle = ctx.sessionProjections.register(counterDef)
    const perKeyChanges: Array<{ key: string; val: unknown; seq: number }> = []
    const eventBatchChanges: Array<{ seq: number; keys: string[] }> = []

    ctx.sessionProjections.onChanged((_ses, key, val, seq) => {
      perKeyChanges.push({ key, val, seq })
    })
    ctx.sessionProjections.onEventChanged((_ses, changes, seq) => {
      eventBatchChanges.push({ seq, keys: changes.map((c) => c.key) })
    })

    const session = ctx.sessions.create('ses_proj_inc')

    // 1. User message changes wire view (0 -> 1)
    session.append('user/message', { content: [{ type: 'text', text: 'hello' }] })
    expect(handle.stateOf(session)).toEqual({ count: 1, hidden: 0 })
    expect(applyCount).toBe(1)
    expect(perKeyChanges).toEqual([{ key: 'counterView', val: 1, seq: 0 }])
    expect(eventBatchChanges).toEqual([{ seq: 0, keys: ['counterView'] }])

    // 2. turn/start changes hidden field only -> wire view stays 1 -> Object.is suppresses notification!
    session.append('turn/start', { turn: 1, trigger: { kind: 'message', source: 'user' } })
    expect(handle.stateOf(session)).toEqual({ count: 1, hidden: 1 })
    expect(applyCount).toBe(2) // strictly advanced only seq 1, did not re-fold seq 0
    expect(perKeyChanges).toHaveLength(1)
    expect(eventBatchChanges).toHaveLength(1)

    // 3. step/start is ignored -> same reference returned
    const beforeState = handle.stateOf(session)
    session.append('step/start', { turn: 1, step: 1 })
    expect(handle.stateOf(session)).toBe(beforeState)
    expect(applyCount).toBe(3)

    // 4. Snapshot exposes consistent asOfSeq
    const snap = ctx.sessionProjections.snapshot(session)
    expect(snap.asOfSeq).toBe(2)
    expect(snap.values.counterView).toBe(1)
  })

  it('supports retained handles after dispose and checkpoint/restore suffix replay', async () => {
    const unit: ProjectionDefinition<'hostCount', { n: number }> = {
      key: 'hostCount',
      stateVersion: 2,
      init: () => ({ n: 0 }),
      apply(state, evt) {
        if (evt.type === 'user/message') return { n: state.n + 1 }
        return state
      },
    }

    const handle = ctx.sessionProjections.register(unit)
    const readerFactory = (s: ReturnType<typeof ctx.sessions.create>) => handle.readerFor(s)

    const session = ctx.sessions.create('ses_proj_ckpt')
    session.append('user/message', { content: [{ type: 'text', text: 'm1' }] })
    session.append('user/message', { content: [{ type: 'text', text: 'm2' }] })

    const read = readerFactory(session)
    expect(read()).toEqual({ n: 2 })

    const ckpt = ctx.sessionProjections.checkpoint(session)
    expect(ckpt.hostCount).toEqual({ ver: 2, seq: 1, val: { n: 2 } })
    expect(ctx.sessionProjections.restoreFloor(ckpt)).toBe(1)

    // Dispose registration: global snapshot drops it, while retained reader keeps advancing!
    await handle.dispose()
    session.append('user/message', { content: [{ type: 'text', text: 'm3' }] })
    expect(read()).toEqual({ n: 3 })

    // Re-register & restore from checkpoint + suffix tail event [seq 2]
    ctx.sessionProjections.register(unit)
    const restored = ctx.sessionProjections.restore(ckpt, [session.events[2]!], 2, session.header)
    expect(restored.checkpoint.hostCount).toEqual({ ver: 2, seq: 2, val: { n: 3 } })

    // Version mismatch rejects old checkpoint when baseSeq > 0
    expect(() =>
      ctx.sessionProjections.restore(
        { hostCount: { ver: 1, seq: 1, val: { n: 2 } } },
        [session.events[2]!],
        2,
        session.header,
      ),
    ).toThrow(/cannot restore from seq 2/)
  })

  it('matches Session.deriveMessages() identically via incremental messagesProjectionDefinition including deferral & compaction', () => {
    const handle = ctx.sessionProjections.register(messagesProjectionDefinition)
    const session = ctx.sessions.create('ses_msg_parity')

    session.append('turn/start', { turn: 1, trigger: { kind: 'message', source: 'user' } })
    session.append('user/message', { content: [{ type: 'text', text: 'first prompt' }] })
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      content: [
        { type: 'tool-call', id: 'c1', name: 'echo', arguments: {} },
        { type: 'tool-call', id: 'c2', name: 'echo', arguments: {} },
      ],
    })
    session.append('tool/call', { turn: 1, step: 1, callId: 'c1', name: 'echo', arguments: {} })
    session.append('tool/result', { turn: 1, step: 1, callId: 'c1', content: 'res-1' })
    // Interleaved steering & relay before c2 resolves -> must be deferred until c2 completes
    session.append('steering/message', { turn: 1, content: [{ type: 'text', text: 'steer!' }], source: 'user' })
    session.append('agent/relay', {
      senderSessionId: 'sub_1',
      senderName: 'worker-1',
      content: [{ type: 'text', text: 'ping' }],
    })
    session.append('tool/call', { turn: 1, step: 1, callId: 'c2', name: 'echo', arguments: {} })
    session.append('tool/result', { turn: 1, step: 1, callId: 'c2', content: 'res-2' })
    session.append('subagent/settled', {
      childId: 'sub_1',
      name: 'worker-1',
      stopReason: 'completed',
      summary: 'child done',
    })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    expect(selectProjectedMessages(handle.stateOf(session))).toEqual(session.deriveMessages())

    // Now test compaction shadowing over seq 1..9
    session.append('compaction/summary', {
      compactionId: 'cmp_1',
      summary: [{ type: 'text', text: 'Summary of turn 1' }],
      shadowedRange: { start: 1, end: 8 },
      shadowedSeqs: [1, 2, 3, 4, 5, 6, 7, 8],
      shadowedTokenCount: 120,
    })

    expect(selectProjectedMessages(handle.stateOf(session))).toEqual(session.deriveMessages())
  })

  it('integrates domain plugins (plan, todos, approvalPolicy, inbox, subagentCatalog) and pushes SSE session/projection frames', async () => {
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(LlmService)
    ctx.llm.registerAdapter(['mock'], new MockLlmAdapter())
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(AgentLoop)
    await ctx.plugin(ApprovalPlugin, { defaultPolicy: 'ask', enableToolGuard: false })
    await ctx.plugin(PlanMode, { autoApprove: true })
    await ctx.plugin(ToolTodo)
    await ctx.plugin(SubagentPlugin, { maxDepth: 2 })
    await ctx.plugin(WebServer, { port: 0, host: '127.0.0.1' })

    const baseUrl = await ctx.webServer.start()
    try {
      const ses = ctx.sessions.create('ses_proj_sse')
      const agent = ctx.agentLoop.createAgent(ses.id, { model: 'mock' })

      const sseFrames: any[] = []
      const abort = new AbortController()
      const sseRes = await fetch(`${baseUrl}/api/sessions/${ses.id}/events`, { signal: abort.signal })
      const reader = sseRes.body!.getReader()
      const decoder = new TextDecoder()

      const pump = (async () => {
        let buf = ''
        try {
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            buf += decoder.decode(value, { stream: true })
            const lines = buf.split('\n')
            buf = lines.pop() ?? ''
            for (const line of lines) {
              if (line.startsWith('data:')) {
                sseFrames.push(JSON.parse(line.slice(5).trim()))
              }
            }
          }
        } catch {
          // aborted on close
        }
      })()

      // Mutate plan, todos, approvalPolicy, inbox
      ctx.planMode.set(ses, true, 'user_command')
      await ctx.tools.execute({
        callId: 't_todo',
        name: 'todo_write',
        arguments: { todos: [{ content: 'Wire incremental projection', status: 'in_progress' }] },
        session: ses,
        agent,
      })
      ctx.approval.setPolicy(ses, 'never')
      agent.inject('queued step context')

      await new Promise((r) => setTimeout(r, 80))
      abort.abort()
      await pump

      const projFrames = sseFrames.filter((f) => f.type === 'session/projection')
      const keysPushed = new Set(projFrames.flatMap((f) => f.data.changes.map((c: any) => c.key)))
      expect(keysPushed.has('plan')).toBe(true)
      expect(keysPushed.has('todos')).toBe(true)
      expect(keysPushed.has('approvalPolicy')).toBe(true)
      expect(keysPushed.has('inbox')).toBe(true)

      const projRes = await fetch(`${baseUrl}/api/sessions/${ses.id}/projections`)
      expect(projRes.ok).toBe(true)
      const projJson = await projRes.json()
      expect(projJson.values.plan).toEqual({ active: true, pending: false })
      expect(projJson.values.todos).toHaveLength(1)
      expect(projJson.values.approvalPolicy).toBe('never')
      expect(projJson.values.inbox['next-step']).toHaveLength(1)
    } finally {
      ctx.webServer.stop()
    }
  })

  it('handles legacy seeded sessions with duplicate or non-monotonic seq across repeated snapshots and appends', () => {
    const handle = ctx.sessionProjections.register(planProjectionDefinition)
    const legacyEvents: any[] = [
      { type: 'plan/mode', seq: 0, time: 1, data: { active: true, reason: 'user_command' } },
      { type: 'context/message', seq: 1, time: 2, data: { content: [{ type: 'text', text: 'Plan mode on.' }], source: 'system' } },
      { type: 'context/message', seq: 1, time: 2, data: { content: [{ type: 'text', text: 'Plan mode on.' }], source: 'system' } },
      { type: 'plan/mode', seq: 0, time: 3, data: { active: false, reason: 'plan_off' } },
    ]
    const session = ctx.sessions.create('ses_legacy_seq', legacyEvents)

    // Repeated snapshots must not throw "cannot advance across missing seq"
    const snap1 = ctx.sessionProjections.snapshot(session)
    const snap2 = ctx.sessionProjections.snapshot(session)
    expect(snap1.values.plan).toEqual({ active: false, pending: false })
    expect(snap2.values.plan).toEqual({ active: false, pending: false })
    expect(handle.stateOf(session)).toEqual({ active: false, pending: false })

    // Subsequent append still advances cleanly
    session.append('plan/mode', { active: true, reason: 'user_command' })
    const snap3 = ctx.sessionProjections.snapshot(session)
    expect(snap3.values.plan).toEqual({ active: true, pending: false })
  })
})
