import { describe, it, expect } from 'vitest'
import { Context } from 'cordis'
import SessionStore from '../src/session/index.js'
import SystemPrompt from '../src/system-prompt/index.js'
import ToolRegistry from '../src/tools/index.js'
import LlmService from '../src/llm/index.js'
import { LlmAdapter, type GenerateOptions } from '../src/llm/types.js'
import { MockLlmAdapter } from '../src/llm/mock.js'
import type { StreamChunk } from '../src/types/stream.js'
import AgentRegistry from '../src/agent/index.js'
import AgentLoop from '../src/agent-loop/index.js'

describe('Milestone 5: Mid-turn Steering & Course Correction', () => {
  it('correctly appends steering/message and projects into derived messages', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(LlmService)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(AgentLoop)

    ctx.llm.registerAdapter(['mock', 'default'], new MockLlmAdapter())

    const agent = ctx.agentLoop.createAgent('steering-agent', { model: 'mock' })

    // Simulate steering intervention
    agent.session.append('turn/start', { turn: 1, trigger: { kind: 'message', source: 'user' } })
    agent.session.append('user/message', { content: [{ type: 'text', text: 'Original task' }] })
    agent.session.append('steering/message', {
      turn: 1,
      content: [{ type: 'text', text: 'Wait! Don not edit file A, edit file B instead' }],
      source: 'user',
    })

    const messages = agent.session.deriveMessages()
    expect(messages).toHaveLength(2)
    expect(messages[1]?.role).toBe('user')

    const steeringText = messages[1]?.content.map((b: any) => b.text).join('')
    expect(steeringText).toContain('<steering source="user">')
    expect(steeringText).toContain('edit file B instead')
    expect(steeringText).toContain('</steering>')
  })

  it('defers mid-tool steering/message until after tool/result while emitting agent/input-arrived immediately', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(LlmService)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(AgentLoop)

    const seenMessages: GenerateOptions['messages'][] = []
    let stepCall = 0
    class SteeringTestAdapter extends LlmAdapter {
      async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        seenMessages.push(options.messages)
        stepCall++
        if (stepCall === 1) {
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index: 0, id: 'c_slow', name: 'slow_step', argumentsDelta: '{}' }
          yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'c_slow', name: 'slow_step', arguments: {} } }
          yield { type: 'finish', reason: { kind: 'tool-use' } }
          return
        }
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'Adjusted per steering.' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Adjusted per steering.' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }

    ctx.llm.registerAdapter(['steer-test'], new SteeringTestAdapter())

    let releaseTool!: () => void
    const toolStarted = new Promise<void>((resolve) => {
      ctx.tools.register({
        name: 'slow_step',
        description: 'Waits for release',
        parameters: { type: 'object', properties: {} },
        async execute() {
          resolve()
          await new Promise<void>((r) => {
            releaseTool = r
          })
          return 'slow_step_done'
        },
      })
    })

    const agent = ctx.agentLoop.createAgent('mid-tool-steer', { model: 'steer-test' })
    let inputArrivedWhileRunning = false
    ctx.on('agent/input-arrived', (recipient) => {
      if (recipient === agent && agent.session.events.some((e) => e.type === 'tool/call') && !agent.session.events.some((e) => e.type === 'tool/result')) {
        inputArrivedWhileRunning = true
      }
    })

    agent.send('Start task')
    await toolStarted

    agent.steer('Change target to file B')
    expect(inputArrivedWhileRunning).toBe(true)
    // Must not be written into session before tool/result completes
    expect(agent.session.events.some((e) => e.type === 'steering/message')).toBe(false)

    releaseTool()
    await agent.whenIdle()

    const resultIdx = agent.session.events.findIndex((e) => e.type === 'tool/result')
    const steerIdx = agent.session.events.findIndex((e) => e.type === 'steering/message')
    expect(resultIdx).toBeGreaterThan(-1)
    expect(steerIdx).toBeGreaterThan(resultIdx)

    const secondStepMsgs = seenMessages[1]!
    expect(secondStepMsgs[1]?.role).toBe('assistant')
    expect(secondStepMsgs[2]?.content[0]?.type).toBe('tool-result')
    expect((secondStepMsgs[3]?.content[0] as any)?.text).toContain('<steering source="user">')
  })
})
