import { describe, it, expect, beforeEach } from 'vitest'
import { Context } from 'cordis'
import SessionStore from '../src/session/index.js'
import SystemPrompt, { renderPrompt } from '../src/system-prompt/index.js'
import ToolRegistry from '../src/tools/index.js'
import LlmService from '../src/llm/index.js'
import { LlmAdapter, type GenerateOptions } from '../src/llm/types.js'
import type { StreamChunk } from '../src/types/stream.js'
import AgentRegistry from '../src/agent/index.js'
import AgentLoop from '../src/agent-loop/index.js'
import { applyInvariants } from '../src/invariants/index.js'
import WebServer from '../src/web/index.js'
import SubagentPlugin, {
  INTERRUPT_AGENT_TOOL,
  LIST_AGENTS_TOOL,
  SEND_MESSAGE_TOOL,
  SUBAGENT_FORK_TOOL,
  SUBAGENT_TOOL,
  WAIT_AGENT_TOOL,
} from '../src/subagent/index.js'

type ScriptedHandler = (options: GenerateOptions, callCount: number) => AsyncIterable<StreamChunk>

function textChunks(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

function toolChunks(callId: string, name: string, args: Record<string, unknown>): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: callId, name, argumentsDelta: JSON.stringify(args) },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name, arguments: args } },
    { type: 'usage', usage: { promptTokens: 10, completionTokens: 8, totalTokens: 18 } },
    { type: 'finish', reason: { kind: 'tool-use' } },
  ]
}

function assertValidToolCallSequence(messages: GenerateOptions['messages']): void {
  const pendingIds = new Set<string>()
  for (const msg of messages) {
    if (msg.role === 'assistant') {
      if (pendingIds.size > 0) {
        throw new Error(`Dangling tool_calls before assistant message: ${[...pendingIds].join(', ')}`)
      }
      for (const block of msg.content) {
        if (block.type === 'tool-call') {
          pendingIds.add(block.id)
        }
      }
      continue
    }

    const toolResults = msg.content.filter((b) => b.type === 'tool-result')
    if (toolResults.length > 0) {
      for (const tr of toolResults) {
        if (tr.type === 'tool-result') {
          pendingIds.delete(tr.toolCallId)
        }
      }
    } else if (pendingIds.size > 0) {
      throw new Error(
        `Protocol violation: non-tool user message appeared while waiting for tool_call_ids: ${[...pendingIds].join(', ')}`,
      )
    }
  }
}

class ScriptedLlmAdapter extends LlmAdapter {
  private readonly countBySystem = new Map<string, number>()

  constructor(private readonly handler: ScriptedHandler) {
    super()
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    assertValidToolCallSequence(options.messages)
    const sys = options.systemPrompt ?? ''
    const key = sys.slice(0, 120)
    const count = (this.countBySystem.get(key) ?? 0) + 1
    this.countBySystem.set(key, count)
    yield* this.handler(options, count)
  }
}

describe('Milestone 12: In-Process Subagent Tree & Control', () => {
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

  it('spawns non-blocking child agent asynchronously and delivers settled notice to parent', async () => {
    const seenPrompts: Array<{ who: string; system: string; messages: unknown[] }> = []

    const adapter = new ScriptedLlmAdapter(async function* (options) {
      options.signal?.throwIfAborted()
      const sys = options.systemPrompt ?? ''
      const isChild = sys.includes('Your name is "researcher"')
      seenPrompts.push({
        who: isChild ? 'child' : 'lead',
        system: sys,
        messages: options.messages,
      })

      const lastText = JSON.stringify(options.messages[options.messages.length - 1] ?? '')
      if (!isChild && !lastText.includes('subagent_settled') && !lastText.includes('tool-result')) {
        for (const c of toolChunks('c_spawn', SUBAGENT_TOOL, {
          name: 'researcher',
          description: 'Research module boundaries',
          prompt: 'Inspect architecture cleanly',
        })) {
          yield c
        }
        return
      }

      if (!isChild && lastText.includes('Started subagent')) {
        for (const c of textChunks('Delegated to researcher.')) yield c
        return
      }

      if (isChild) {
        await new Promise((r) => setTimeout(r, 30))
        for (const c of textChunks('Research complete: found 3 core seams.')) yield c
        return
      }

      for (const c of textChunks('Root acknowledged child result.')) yield c
    })

    ctx.llm.registerAdapter(['scripted'], adapter)
    ctx.llm.setDefaultAdapter(adapter)
    await ctx.plugin(SubagentPlugin, { maxDepth: 2 })

    const rootSession = ctx.sessions.create('ses_lead_spawn')
    const lead = ctx.agentLoop.createAgent(rootSession.id, { model: 'scripted' })

    lead.send('Analyze project seams')
    await lead.whenIdle()

    // Wait for async child to settle and wake parent
    const children = ctx.subagents.listDescendants(rootSession.id)
    expect(children).toHaveLength(1)
    expect(children[0]!.name).toBe('researcher')
    expect(children[0]!.provider).toBe('spawn')

    const childAgent = ctx.agents.get(children[0]!.id)!
    await childAgent.whenIdle()
    await lead.whenIdle()

    // Parent received durable subagent/settled event & responded to it
    const settled = rootSession.events.find((e) => e.type === 'subagent/settled')
    expect(settled).toBeDefined()
    expect((settled!.data as any).summary).toContain('Research complete: found 3 core seams.')

    // Spawned child has fresh session (no parent 'Analyze project seams' turn)
    const childView = seenPrompts.find((p) => p.who === 'child')!
    expect(JSON.stringify(childView.messages)).not.toContain('Analyze project seams')
    expect(childView.system).toContain('Your name is "researcher"')
  })

  it('forks parent completed-turn prefix via subagent_fork while excluding current in-flight turn', async () => {
    const adapter = new ScriptedLlmAdapter(async function* (options) {
      const isFork = (options.systemPrompt ?? '').includes('Your name is "checker"')
      const serialized = JSON.stringify(options.messages)

      if (isFork) {
        expect(serialized).toContain('PROJECT-TOKEN-777')
        expect(serialized).not.toContain('Check secret token now')
        for (const c of textChunks('Confirmed inherited token PROJECT-TOKEN-777.')) yield c
        return
      }

      if (serialized.includes('Remember token PROJECT-TOKEN-777') && !serialized.includes('Check secret token now')) {
        for (const c of textChunks('Stored PROJECT-TOKEN-777 in memory.')) yield c
        return
      }

      if (serialized.includes('Check secret token now') && !serialized.includes('Started forked subagent') && !serialized.includes('subagent_settled')) {
        for (const c of toolChunks('c_fork', SUBAGENT_FORK_TOOL, {
          name: 'checker',
          description: 'Verify inherited token',
          prompt: 'Report the remembered token.',
        })) {
          yield c
        }
        return
      }

      for (const c of textChunks('Lead done.')) yield c
    })

    ctx.llm.registerAdapter(['scripted'], adapter)
    ctx.llm.setDefaultAdapter(adapter)
    await ctx.plugin(SubagentPlugin, { maxDepth: 2 })

    const rootSession = ctx.sessions.create('ses_lead_fork')
    const lead = ctx.agentLoop.createAgent(rootSession.id, { model: 'scripted' })

    // Turn 1 completes before fork
    lead.send('Remember token PROJECT-TOKEN-777')
    await lead.whenIdle()

    // Turn 2 invokes subagent_fork
    lead.send('Check secret token now')
    await lead.whenIdle()

    const desc = ctx.subagents.listDescendants(rootSession.id)
    expect(desc).toHaveLength(1)
    expect(desc[0]!.provider).toBe('fork')

    const forkAgent = ctx.agents.get(desc[0]!.id)!
    await forkAgent.whenIdle()
    await lead.whenIdle()

    const settled = rootSession.events.find((e) => e.type === 'subagent/settled')
    expect((settled!.data as any).summary).toContain('Confirmed inherited token PROJECT-TOKEN-777.')
  })

  it('supports list_agents, wait_agent, and bidirectional send_message (steer & cold/idle wake)', async () => {
    let workerTurn = 0
    const adapter = new ScriptedLlmAdapter(async function* (options) {
      const isWorker = (options.systemPrompt ?? '').includes('Your name is "worker-a"')
      const lastMsg = JSON.stringify(options.messages[options.messages.length - 1] ?? '')

      if (isWorker) {
        workerTurn += 1
        if (workerTurn === 1) {
          for (const c of toolChunks('w_msg_1', SEND_MESSAGE_TOOL, {
            agent: 'lead',
            message: 'Ping from worker-a!',
          })) {
            yield c
          }
          return
        }
        if (lastMsg.includes('Message delivered')) {
          for (const c of textChunks('Worker-a sent initial ping.')) yield c
          return
        }
        for (const c of textChunks('Worker-a handled follow-up message.')) yield c
        return
      }

      // Lead flow
      const allMsgs = JSON.stringify(options.messages)
      if (!lastMsg.includes('tool-result') && !lastMsg.includes('agent-message') && !lastMsg.includes('subagent_settled')) {
        for (const c of toolChunks('l_spawn', SUBAGENT_TOOL, {
          name: 'worker-a',
          description: 'Ping back and wait',
          prompt: 'Send a message to lead.',
        })) {
          yield c
        }
        return
      }
      if (lastMsg.includes('Started subagent')) {
        for (const c of toolChunks('l_wait', WAIT_AGENT_TOOL, { timeout_ms: 2000 })) {
          yield c
        }
        return
      }
      if (allMsgs.includes('timedOut') && allMsgs.includes('false') && !allMsgs.includes('worker-a [')) {
        for (const c of toolChunks('l_list', LIST_AGENTS_TOOL, {})) {
          yield c
        }
        return
      }
      if (lastMsg.includes('worker-a [')) {
        for (const c of textChunks('Lead received ping and listed worker-a.')) yield c
        return
      }
      for (const c of textChunks('Lead final ack.')) yield c
    })

    ctx.llm.registerAdapter(['scripted'], adapter)
    ctx.llm.setDefaultAdapter(adapter)
    await ctx.plugin(SubagentPlugin, { maxDepth: 2 })

    const rootSession = ctx.sessions.create('ses_lead_comm')
    const lead = ctx.agentLoop.createAgent(rootSession.id, { model: 'scripted' })

    lead.send('Coordinate with worker-a')
    await lead.whenIdle()

    const desc = ctx.subagents.listDescendants(rootSession.id)
    expect(desc).toHaveLength(1)
    const workerAgent = ctx.agents.get(desc[0]!.id)!
    await workerAgent.whenIdle()
    await lead.whenIdle()

    const listToolResult = rootSession.events.find(
      (e) => e.type === 'tool/result' && e.data.callId === 'l_list',
    )
    expect(listToolResult).toBeDefined()
    expect((listToolResult!.data as any).content).toContain('lead [running]')
    expect((listToolResult!.data as any).content).toContain('worker-a [')

    const relayEvt = rootSession.events.find((e) => e.type === 'agent/relay')
    expect(relayEvt).toBeDefined()
    expect((relayEvt!.data as any).senderName).toBe('worker-a')

    // Now test waking idle worker-a with send_message from lead
    const sendRes = await ctx.tools.execute({
      callId: 'l_wake',
      name: SEND_MESSAGE_TOOL,
      arguments: { agent: 'worker-a', message: 'Follow-up task for idle worker' },
      session: rootSession,
      agent: lead,
    })
    expect(sendRes.isError).toBe(false)
    await workerAgent.whenIdle()
    await lead.whenIdle()

    expect(
      workerAgent.session.events.some(
        (e) => e.type === 'assistant/message' && JSON.stringify(e.data.content).includes('Worker-a handled follow-up message'),
      ),
    ).toBe(true)
  })

  it('enforces name validation, depth cap, and ancestor-authorized interrupt_agent', async () => {
    const adapter = new ScriptedLlmAdapter(async function* (options) {
      if ((options.systemPrompt ?? '').includes('Your name is "slow-child"')) {
        // Stay running briefly unless cancelled
        for (let i = 0; i < 40; i++) {
          options.signal?.throwIfAborted()
          await new Promise((r) => setTimeout(r, 25))
        }
        for (const c of textChunks('Slow child finished naturally.')) yield c
        return
      }
      for (const c of textChunks('Ok')) yield c
    })

    ctx.llm.registerAdapter(['scripted'], adapter)
    ctx.llm.setDefaultAdapter(adapter)
    await ctx.plugin(SubagentPlugin, { maxDepth: 1 })

    const rootSession = ctx.sessions.create('ses_lead_rules')
    const lead = ctx.agentLoop.createAgent(rootSession.id, { model: 'scripted' })

    // 1. Reserved name 'lead' rejected
    const badName = await ctx.tools.execute({
      callId: 'bad1',
      name: SUBAGENT_TOOL,
      arguments: { name: 'lead', description: 'Invalid', prompt: 'hi' },
      session: rootSession,
      agent: lead,
    })
    expect(badName.isError).toBe(true)
    expect(badName.content).toContain('Invalid subagent name')

    // 2. Start valid depth-1 child 'slow-child'
    const okStart = await ctx.tools.execute({
      callId: 'ok1',
      name: SUBAGENT_TOOL,
      arguments: { name: 'slow-child', description: 'Long work', prompt: 'run slowly' },
      session: rootSession,
      agent: lead,
    })
    expect(okStart.isError).toBe(false)

    const childId = ctx.subagents.resolveName(lead, 'slow-child')
    const childAgent = ctx.agents.get(childId)!

    // 3. Depth-1 child trying to spawn depth-2 fails DEPTH_LIMIT_EXCEEDED (maxDepth = 1)
    const depthDenied = await ctx.tools.execute({
      callId: 'depth2',
      name: SUBAGENT_TOOL,
      arguments: { name: 'grandchild', description: 'Too deep', prompt: 'hi' },
      session: childAgent.session,
      agent: childAgent,
    })
    expect(depthDenied.isError).toBe(true)
    expect(depthDenied.content).toContain('depth limit exceeded')

    // 4. Ancestor interrupt_agent stops slow-child
    const intRes = await ctx.tools.execute({
      callId: 'int1',
      name: INTERRUPT_AGENT_TOOL,
      arguments: { agent: 'slow-child' },
      session: rootSession,
      agent: lead,
    })
    expect(intRes.isError).toBe(false)
    await childAgent.whenIdle()

    const childTurnEnd = [...childAgent.session.events].reverse().find((e) => e.type === 'turn/end')
    expect((childTurnEnd!.data as any).reason.kind).toBe('aborted')
  })

  it('exposes subagent tree via GET /api/sessions/:id/subagents and parentSession in GET /api/sessions', async () => {
    const adapter = new ScriptedLlmAdapter(async function* () {
      for (const c of textChunks('Done.')) yield c
    })
    ctx.llm.registerAdapter(['scripted'], adapter)
    ctx.llm.setDefaultAdapter(adapter)
    await ctx.plugin(SubagentPlugin, { maxDepth: 2 })
    await ctx.plugin(WebServer, { port: 0, host: '127.0.0.1' })

    const baseUrl = await ctx.webServer.start()
    try {
      const rootSession = ctx.sessions.create('ses_web_root')
      const lead = ctx.agentLoop.createAgent(rootSession.id, { model: 'scripted' })

      const activation = await ctx.subagents.startActivation({
        provider: 'spawn',
        name: 'ui-helper',
        label: 'Check Web API',
        prompt: [{ type: 'text', text: 'Run quick check' }],
        parent: lead,
      })

      await activation.result

      const treeRes = await fetch(`${baseUrl}/api/sessions/${rootSession.id}/subagents`)
      expect(treeRes.ok).toBe(true)
      const treeData = await treeRes.json()
      expect(treeData.descendants).toHaveLength(1)
      expect(treeData.descendants[0].path).toBe('ui-helper')
      expect(treeData.descendants[0].provider).toBe('spawn')

      const listData = await (await fetch(`${baseUrl}/api/sessions`)).json()
      const childRow = listData.sessions.find((s: any) => s.id === activation.childId)
      expect(childRow).toBeDefined()
      expect(childRow.parentSession).toBe(rootSession.id)
      expect(childRow.subagent.name).toBe('ui-helper')
    } finally {
      ctx.webServer.stop()
    }
  })

  it('orders tool/result before subagent/settled when wait_agent wakes on parallel child settlement', async () => {
    const adapter = new ScriptedLlmAdapter(async function* (options) {
      const sys = options.systemPrompt ?? ''
      if (sys.includes('Your name is "reader-a"')) {
        await new Promise((r) => setTimeout(r, 20))
        for (const c of textChunks('Reader A summary.')) yield c
        return
      }
      if (sys.includes('Your name is "reader-b"')) {
        await new Promise((r) => setTimeout(r, 60))
        for (const c of textChunks('Reader B summary.')) yield c
        return
      }

      const allText = JSON.stringify(options.messages)
      if (!allText.includes('Started subagent')) {
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield {
          type: 'tool-call-delta',
          index: 0,
          id: 'c_a',
          name: SUBAGENT_TOOL,
          argumentsDelta: JSON.stringify({ name: 'reader-a', description: 'Read A', prompt: 'Read A' }),
        }
        yield {
          type: 'block-end',
          index: 0,
          block: {
            type: 'tool-call',
            id: 'c_a',
            name: SUBAGENT_TOOL,
            arguments: { name: 'reader-a', description: 'Read A', prompt: 'Read A' },
          },
        }
        yield { type: 'block-start', index: 1, blockType: 'tool-call' }
        yield {
          type: 'tool-call-delta',
          index: 1,
          id: 'c_b',
          name: SUBAGENT_TOOL,
          argumentsDelta: JSON.stringify({ name: 'reader-b', description: 'Read B', prompt: 'Read B' }),
        }
        yield {
          type: 'block-end',
          index: 1,
          block: {
            type: 'tool-call',
            id: 'c_b',
            name: SUBAGENT_TOOL,
            arguments: { name: 'reader-b', description: 'Read B', prompt: 'Read B' },
          },
        }
        yield { type: 'usage', usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 } }
        yield { type: 'finish', reason: { kind: 'tool-use' } }
        return
      }

      if (!allText.includes('wait_agent_call')) {
        for (const c of toolChunks('wait_agent_call', WAIT_AGENT_TOOL, { timeout_ms: 2000 })) {
          yield c
        }
        return
      }

      if (!allText.includes('Reader B summary.')) {
        for (const c of toolChunks('wait_agent_call_2', WAIT_AGENT_TOOL, { timeout_ms: 2000 })) {
          yield c
        }
        return
      }

      for (const c of textChunks('Merged both Reader A and Reader B summaries.')) yield c
    })

    ctx.llm.registerAdapter(['scripted'], adapter)
    ctx.llm.setDefaultAdapter(adapter)
    await ctx.plugin(SubagentPlugin, { maxDepth: 2 })

    const rootSession = ctx.sessions.create('ses_parallel_wait')
    const lead = ctx.agentLoop.createAgent(rootSession.id, { model: 'scripted' })

    lead.send('Spawn two readers in parallel and wait for them')
    await lead.whenIdle()
    const desc = ctx.subagents.listDescendants(rootSession.id)
    for (const d of desc) {
      await ctx.agents.get(d.id)?.whenIdle()
    }
    await lead.whenIdle()

    const waitResultIdx = rootSession.events.findIndex(
      (e) => e.type === 'tool/result' && e.data.callId === 'wait_agent_call',
    )
    const firstSettledIdx = rootSession.events.findIndex((e) => e.type === 'subagent/settled')
    expect(waitResultIdx).toBeGreaterThan(-1)
    expect(firstSettledIdx).toBeGreaterThan(waitResultIdx)

    // Also verify deriveMessages() repairs historically interleaved logs
    const legacy = ctx.sessions.create('ses_legacy_interleaved')
    legacy.append('turn/start', { turn: 1, trigger: { kind: 'message', source: 'user' } })
    legacy.append('user/message', { content: [{ type: 'text', text: 'Run' }] })
    legacy.append('step/start', { turn: 1, step: 1 })
    legacy.append('assistant/message', {
      turn: 1,
      step: 1,
      content: [{ type: 'tool-call', id: 'call_wait_legacy', name: WAIT_AGENT_TOOL, arguments: {} }],
    })
    legacy.append('tool/call', { turn: 1, step: 1, callId: 'call_wait_legacy', name: WAIT_AGENT_TOOL, arguments: {} })
    legacy.append('subagent/settled', {
      childId: 'sub_1',
      name: 'tools-reader',
      stopReason: 'completed',
      summary: 'Done',
    })
    legacy.append('tool/result', {
      turn: 1,
      step: 1,
      callId: 'call_wait_legacy',
      content: '{"timedOut":false}',
    })
    legacy.append('step/end', { turn: 1, step: 1 })
    legacy.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const derived = legacy.deriveMessages()
    expect(() => assertValidToolCallSequence(derived)).not.toThrow()
    expect(derived[1]?.role).toBe('assistant')
    expect(derived[2]?.content[0]?.type).toBe('tool-result')
    expect((derived[3]?.content[0] as any)?.text).toContain('<subagent_settled name="tools-reader"')
  })

  it('defers mid-tool agent/relay until after tool/result and repairs multi-tool interleaved logs', async () => {
    // Part A: deliverRelay arriving during wait_agent must flush after tool/result
    const adapter = new ScriptedLlmAdapter(async function* (options) {
      const sys = options.systemPrompt ?? ''
      if (sys.includes('Your name is "relay-child"')) {
        await new Promise((r) => setTimeout(r, 25))
        if (!JSON.stringify(options.messages).includes('Message delivered')) {
          for (const c of toolChunks('rc_send', SEND_MESSAGE_TOOL, {
            agent: 'lead',
            message: 'Mid-wait relay signal',
          })) {
            yield c
          }
          return
        }
        for (const c of textChunks('Relay child done.')) yield c
        return
      }

      const allText = JSON.stringify(options.messages)
      if (!allText.includes('Started subagent')) {
        for (const c of toolChunks('p_spawn', SUBAGENT_TOOL, {
          name: 'relay-child',
          description: 'Send relay',
          prompt: 'Send a relay message to lead',
        })) {
          yield c
        }
        return
      }
      if (!allText.includes('p_wait')) {
        for (const c of toolChunks('p_wait', WAIT_AGENT_TOOL, { timeout_ms: 2000 })) {
          yield c
        }
        return
      }
      for (const c of textChunks('Lead received mid-wait relay cleanly.')) yield c
    })

    ctx.llm.registerAdapter(['scripted'], adapter)
    ctx.llm.setDefaultAdapter(adapter)
    await ctx.plugin(SubagentPlugin, { maxDepth: 2 })

    const rootSession = ctx.sessions.create('ses_relay_wait')
    const lead = ctx.agentLoop.createAgent(rootSession.id, { model: 'scripted' })

    lead.send('Coordinate with relay-child')
    await lead.whenIdle()
    const desc = ctx.subagents.listDescendants(rootSession.id)
    for (const d of desc) {
      await ctx.agents.get(d.id)?.whenIdle()
    }
    await lead.whenIdle()

    const waitResIdx = rootSession.events.findIndex(
      (e) => e.type === 'tool/result' && e.data.callId === 'p_wait',
    )
    const relayIdx = rootSession.events.findIndex((e) => e.type === 'agent/relay')
    expect(waitResIdx).toBeGreaterThan(-1)
    expect(relayIdx).toBeGreaterThan(waitResIdx)

    // Part B: deriveMessages() holds deferred user events across a multi-tool batch until all calls resolve
    const multi = ctx.sessions.create('ses_multi_tool_interleaved')
    multi.append('turn/start', { turn: 1, trigger: { kind: 'message', source: 'user' } })
    multi.append('user/message', { content: [{ type: 'text', text: 'Run two tools' }] })
    multi.append('step/start', { turn: 1, step: 1 })
    multi.append('assistant/message', {
      turn: 1,
      step: 1,
      content: [
        { type: 'tool-call', id: 'call_1', name: 'tool_a', arguments: {} },
        { type: 'tool-call', id: 'call_2', name: 'tool_b', arguments: {} },
      ],
    })
    multi.append('tool/call', { turn: 1, step: 1, callId: 'call_1', name: 'tool_a', arguments: {} })
    multi.append('tool/result', { turn: 1, step: 1, callId: 'call_1', content: 'res_1' })
    multi.append('steering/message', { turn: 1, content: [{ type: 'text', text: 'steer-note' }], source: 'user' })
    multi.append('agent/relay', {
      senderSessionId: 'sub_a',
      senderName: 'child-a',
      content: [{ type: 'text', text: 'relay-note' }],
    })
    multi.append('subagent/settled', {
      childId: 'sub_a',
      name: 'child-a',
      stopReason: 'completed',
      summary: 'settled-note',
    })
    multi.append('tool/call', { turn: 1, step: 1, callId: 'call_2', name: 'tool_b', arguments: {} })
    multi.append('tool/result', { turn: 1, step: 1, callId: 'call_2', content: 'res_2' })
    multi.append('step/end', { turn: 1, step: 1 })
    multi.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const derived = multi.deriveMessages()
    expect(() => assertValidToolCallSequence(derived)).not.toThrow()
    const textOf = (msg: (typeof derived)[number] | undefined) =>
      (msg?.content ?? []).map((b: any) => b.text ?? '').join('')
    expect(derived.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'user', 'user', 'user', 'user'])
    expect(derived[2]?.content[0]).toMatchObject({ type: 'tool-result', toolCallId: 'call_1' })
    expect(derived[3]?.content[0]).toMatchObject({ type: 'tool-result', toolCallId: 'call_2' })
    expect(textOf(derived[4])).toContain('steer-note')
    expect(textOf(derived[5])).toContain('relay-note')
    expect(textOf(derived[6])).toContain('settled-note')
  })
})
