import { Context } from 'cordis'
import { describe, expect, it } from 'vitest'
import AgentRegistry from '../src/agent/index.js'
import AgentLoop, { createInboxMessage } from '../src/agent-loop/index.js'
import ApprovalPlugin from '../src/approval/index.js'
import LlmService, { type GenerateOptions, type LlmAdapter } from '../src/llm/index.js'
import PlanMode from '../src/plan/index.js'
import NodePtcRuntime, {
  PtcInspectableValue,
  PtcRuntimeError,
} from '../src/ptc-runtime/index.js'
import SessionStore from '../src/session/index.js'
import SystemPrompt, { renderPrompt } from '../src/system-prompt/index.js'
import ToolRegistry from '../src/tools/index.js'
import PtcToolRegistryPlugin, { renderToolsSdk } from '../src/tool-registry-ptc/index.js'
import type { StreamChunk } from '../src/types/stream.js'

describe('Milestone 14: Programmatic Tool Calling (PTC / run_code)', () => {
  describe('NodePtcRuntime sandbox & contracts', () => {
    it('strips TypeScript types, enforces host isolation, captures inspect/console output, and surfaces ToolCallError', async () => {
      const ctx = new Context()
      await ctx.plugin(NodePtcRuntime, { cwd: process.cwd(), maxOutputBytes: 4096 })

      const spec = ctx.ptcRuntime.resolve({
        program: `
          interface Pair { a: number; b: number }
          const p: Pair = { a: 2, b: 5 };
          const sum = await tools.add(p);
          const hasProcess = typeof (globalThis as any).process;
          inspect({ sum, hasProcess });

          let caughtName = '';
          let caughtTool = '';
          try {
            await tools.explode({});
          } catch (err: any) {
            caughtName = err?.name ?? '';
            caughtTool = err?.toolName ?? '';
            inspect('caught:' + (err instanceof ToolCallError) + ':' + caughtTool);
          }

          const insp = await tools.pretty({});
          inspect(insp);

          return { sum, hasProcess, caughtName, caughtTool };
        `,
        bindings: [
          {
            global: 'tools',
            errorClass: { name: 'ToolCallError', memberNameProperty: 'toolName' },
            functions: {
              add: async (rawArgs) => {
                const { a, b } = rawArgs as { a: number; b: number }
                return a + b
              },
              explode: async () => {
                throw new Error('boom from tool')
              },
              pretty: async () =>
                new PtcInspectableValue({ ok: true, count: 3 }, '[PRETTY_REPORT ok=true count=3]') as any,
            },
          },
        ],
      })

      const res = await ctx.ptcRuntime.run(spec)
      expect(res.error).toBeUndefined()
      expect(res.value).toEqual({
        sum: 7,
        hasProcess: 'undefined',
        caughtName: 'ToolCallError',
        caughtTool: 'explode',
      })
      const outputText = res.output.map((b) => b.text).join('')
      expect(outputText).toContain('"sum": 7')
      expect(outputText).toContain('"hasProcess": "undefined"')
      expect(outputText).toContain('caught:true:explode')
      expect(outputText).toContain('[PRETTY_REPORT ok=true count=3]')
    })

    it('blocks codegen/eval, truncates oversized inspect output, and cleanly classifies timeout & abort', async () => {
      const ctx = new Context()
      await ctx.plugin(NodePtcRuntime, { cwd: process.cwd(), maxOutputBytes: 64 })

      // 1. Disallow new Function / eval code generation
      const evalSpec = ctx.ptcRuntime.resolve({
        program: `const f = new Function('return 1'); return f();`,
        bindings: [],
      })
      const evalRes = await ctx.ptcRuntime.run(evalSpec)
      expect(evalRes.error?.kind).toBe('exception')
      expect(evalRes.error?.message).toMatch(/code generation|EvalError/i)

      // 2. Output truncation
      const truncSpec = ctx.ptcRuntime.resolve({
        program: `inspect('A'.repeat(200)); return 'done';`,
        bindings: [],
      })
      const truncRes = await ctx.ptcRuntime.run(truncSpec)
      expect(truncRes.outputTruncated).toBe(true)
      expect(Buffer.byteLength(truncRes.output.map((b) => b.text).join(''), 'utf-8')).toBeLessThanOrEqual(64)

      // 3. Timeout on async hang
      const timeoutSpec = ctx.ptcRuntime.resolve({
        program: `await new Promise(() => {});`,
        bindings: [],
        timeoutMs: 40,
      })
      const timeoutRes = await ctx.ptcRuntime.run(timeoutSpec)
      expect(timeoutRes.error?.kind).toBe('timeout')

      // 4. AbortSignal handling
      const ac = new AbortController()
      const abortSpec = ctx.ptcRuntime.resolve({
        program: `await new Promise((r) => setTimeout(r, 500));`,
        bindings: [],
        signal: ac.signal,
      })
      setTimeout(() => ac.abort('stop-run'), 20)
      const abortRes = await ctx.ptcRuntime.run(abortSpec)
      expect(abortRes.error?.kind).toBe('abort')

      // 5. Validation errors reject with PtcRuntimeError
      expect(() =>
        ctx.ptcRuntime.resolve({
          program: '',
          cwd: 'relative/path',
          bindings: [],
        }),
      ).toThrow(PtcRuntimeError)
      expect(() =>
        ctx.ptcRuntime.resolve({
          program: '',
          bindings: [{ global: 'console', functions: {} }],
        }),
      ).toThrow(PtcRuntimeError)
    })
  })

  describe('PtcToolRegistry Root Switching, SDK Codegen & Nested Scheduling', () => {
    it('switches root registry cleanly, emits deterministic SDK prompt sections, and blocks direct binding calls', async () => {
      const ctx = new Context()
      await ctx.plugin(SessionStore)
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRegistry)
      await ctx.plugin(NodePtcRuntime, { cwd: process.cwd() })

      ctx.tools.register({
        name: 'alpha',
        description: 'Alpha tool',
        parameters: {
          type: 'object',
          properties: { x: { type: 'number', description: 'Number arg' } },
          required: ['x'],
        },
        execute: ({ x }) => `alpha:${x}`,
      })
      ctx.tools.register({
        name: 'zeta',
        description: 'Zeta tool',
        parameters: {
          type: 'object',
          properties: { mode: { type: 'string', enum: ['fast', 'deep'] } },
        },
        execute: ({ mode }) => `zeta:${mode}`,
      })

      // Before PTC: native tools exposed
      expect(ctx.tools.schemas().map((s) => s.name)).toEqual(['alpha', 'zeta'])

      const disposePtc = await ctx.plugin(PtcToolRegistryPlugin)

      // In PTC mode: ONLY run_code exposed to model
      expect(ctx.tools.schemas().map((s) => s.name)).toEqual(['run_code'])
      expect(ctx.tools.get('alpha')).toBeUndefined()
      const directAttempt = await ctx.tools.execute({
        callId: 'direct-1',
        name: 'alpha',
        arguments: { x: 1 },
      })
      expect(directAttempt.isError).toBe(true)
      expect(directAttempt.content).toContain('Tool "alpha" is not registered')

      // System prompt carries tools:ptc-only & deterministic tools:sdk
      const assembly = await ctx.systemPrompt.assemble()
      const rendered = renderPrompt(assembly)
      expect(rendered).toContain('`run_code` is the only tool you can call directly')
      expect(rendered).toContain('interface ToolArgsMap')
      expect(rendered).toContain('alpha: {')
      expect(rendered).toContain('mode?: "fast" | "deep"')

      // Deterministic ordering check
      const sdk1 = renderToolsSdk([
        { name: 'zeta', description: 'Z', parameters: { type: 'object', properties: {} } },
        { name: 'alpha', description: 'A', parameters: { type: 'object', properties: {} } },
      ])
      const sdk2 = renderToolsSdk([
        { name: 'alpha', description: 'A', parameters: { type: 'object', properties: {} } },
        { name: 'zeta', description: 'Z', parameters: { type: 'object', properties: {} } },
      ])
      expect(sdk1).toBe(sdk2)

      // Unload restores native tools cleanly
      await disposePtc.dispose()
      expect(ctx.tools.schemas().map((s) => s.name)).toEqual(['alpha', 'zeta'])
    })

    it('schedules concurrent safe sub-calls in parallel, serializes exclusive ones, enforces Plan/Approval guards & call budgets', async () => {
      const ctx = new Context()
      await ctx.plugin(SessionStore)
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRegistry)
      await ctx.plugin(ApprovalPlugin, { defaultPolicy: 'never', guardedTools: ['danger_op'], enableToolGuard: true })
      await ctx.plugin(PlanMode)
      await ctx.plugin(NodePtcRuntime, { cwd: process.cwd() })
      await ctx.plugin(PtcToolRegistryPlugin, { maxParallelSubCalls: 4, maxSubCallsPerMinute: 600 })

      let activeReads = 0
      let maxConcurrentReads = 0
      const timeline: string[] = []

      ctx.tools.register({
        name: 'safe_read',
        description: 'Concurrent safe read',
        parameters: { type: 'object', properties: { id: { type: 'string' } } },
        isConcurrencySafe: () => true,
        execute: async ({ id }) => {
          activeReads++
          maxConcurrentReads = Math.max(maxConcurrentReads, activeReads)
          timeline.push(`start:read:${id}`)
          await new Promise((r) => setTimeout(r, 25))
          timeline.push(`end:read:${id}`)
          activeReads--
          return `R:${id}`
        },
      })

      ctx.tools.register({
        name: 'write_to_file',
        description: 'Mutating file write',
        parameters: { type: 'object', properties: { path: { type: 'string' } } },
        execute: async ({ path }, exec) => {
          timeline.push(`exec:write:${path}`)
          exec?.deferContext?.(
            createInboxMessage([{ type: 'text', text: `wrote:${path}` }], { kind: 'system' }),
          )
          return `wrote:${path}`
        },
      })

      ctx.tools.register({
        name: 'danger_op',
        description: 'Guarded sensitive op',
        parameters: { type: 'object', properties: {} },
        execute: () => 'should-never-run',
      })

      const session = ctx.sessions.create()
      session.append('turn/start', { turn: 1, trigger: { kind: 'message', source: 'user' } })

      // 1. Concurrent Promise.all reads + exclusive write + fail-closed Approval guard + deferContext forwarding
      const runRes = await ctx.tools.execute({
        callId: 'ptc-call-1',
        name: 'run_code',
        session,
        arguments: {
          description: 'Parallel reads, guarded write & approval check',
          code: `
            const [r1, r2, r3] = await Promise.all([
              tools.safe_read({ id: '1' }),
              tools.safe_read({ id: '2' }),
              tools.safe_read({ id: '3' }),
            ]);
            const w = await tools.write_to_file({ path: 'a.txt' });
            let blockedTool = '';
            try {
              await tools.danger_op({});
            } catch (e: any) {
              blockedTool = e?.toolName ?? 'unknown';
            }
            inspect({ reads: [r1, r2, r3], w, blockedTool });
          `,
        },
      })

      expect(runRes.isError).toBe(false)
      expect(maxConcurrentReads).toBe(3)
      expect(runRes.content).toContain('"blockedTool": "danger_op"')
      expect(runRes.content).toContain('"w": "wrote:a.txt"')
      expect(runRes.additionalContexts).toHaveLength(1)
      expect(runRes.additionalContexts![0]!.content[0]).toEqual({ type: 'text', text: 'wrote:a.txt' })

      // Check deterministic subCallIds & audit events on session
      const dispatchStarts = session.events.filter((e) => e.type === 'tool/ptc-dispatch-start')
      const dispatchEnds = session.events.filter((e) => e.type === 'tool/ptc-dispatch')
      expect(dispatchStarts).toHaveLength(5)
      expect(dispatchEnds).toHaveLength(5)
      expect(dispatchEnds.map((e) => e.data.subCallId)).toEqual([
        'ptc-call-1:ptc:1',
        'ptc-call-1:ptc:2',
        'ptc-call-1:ptc:3',
        'ptc-call-1:ptc:4',
        'ptc-call-1:ptc:5',
      ])

      // 2. Plan mode active blocks nested write_to_file via tools/pre-execute!
      ctx.planMode.set(session, true, 'user_command')
      const planRes = await ctx.tools.execute({
        callId: 'ptc-call-2',
        name: 'run_code',
        session,
        arguments: {
          description: 'Try mutating tool under Plan Mode',
          code: `
            try {
              await tools.write_to_file({ path: 'blocked.txt' });
              inspect('UNEXPECTED_ALLOW');
            } catch (err: any) {
              inspect('PLAN_DENIED:' + err.toolName + ':' + err.message);
            }
          `,
        },
      })
      expect(planRes.isError).toBe(false)
      expect(planRes.content).toContain('PLAN_DENIED:write_to_file:')
      expect(planRes.content).not.toContain('UNEXPECTED_ALLOW')

      // 3. Budget cap (600 calls/min over 1000ms => maxSubCalls = 10)
      const capRes = await ctx.tools.execute({
        callId: 'ptc-call-3',
        name: 'run_code',
        session,
        arguments: {
          description: 'Exceed sub-call rate cap',
          timeoutMs: 1000,
          code: `
            for (let i = 0; i < 25; i++) {
              await tools.safe_read({ id: String(i) });
            }
          `,
        },
      })
      expect(capRes.isError).toBe(true)
      expect(capRes.content).toContain('PTC sub-call limit exceeded')
    })

    it('runs end-to-end ReactLoopAgent with run_code and excludes ptc-dispatch audit events from deriveMessages()', async () => {
      const ctx = new Context()
      await ctx.plugin(SessionStore)
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRegistry)
      await ctx.plugin(LlmService)
      await ctx.plugin(AgentRegistry)
      await ctx.plugin(AgentLoop)
      await ctx.plugin(NodePtcRuntime, { cwd: process.cwd() })
      await ctx.plugin(PtcToolRegistryPlugin)

      ctx.tools.register({
        name: 'lookup_item',
        description: 'Lookup item value by id',
        parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        isConcurrencySafe: () => true,
        execute: ({ id }) => `item-${id}-ok`,
      })

      let stepCount = 0
      const ptcModelAdapter: LlmAdapter = {
        async *stream(req: GenerateOptions): AsyncIterable<StreamChunk> {
          stepCount++
          if (stepCount === 1) {
            // Confirm model only sees run_code in tool declarations and tools:sdk in systemPrompt
            expect(req.tools?.map((t) => t.name)).toEqual(['run_code'])
            expect(req.systemPrompt).toContain('lookup_item')
            yield {
              type: 'tool-call-delta',
              index: 0,
              id: 'call_ptc_e2e',
              name: 'run_code',
              argumentsDelta: JSON.stringify({
                description: 'Batch lookup items 1 and 2',
                code: `
                  const [a, b] = await Promise.all([
                    tools.lookup_item({ id: 'A' }),
                    tools.lookup_item({ id: 'B' }),
                  ]);
                  inspect(a + '|' + b);
                `,
              }),
            }
            yield { type: 'usage', usage: { promptTokens: 20, completionTokens: 15, totalTokens: 35 } }
            yield { type: 'finish', reason: { kind: 'tool-use' } }
            return
          }

          // Step 2: model sees only outer tool/result with curated inspect string, never raw ptc-dispatch audit events
          const toolResultMsg = req.messages.find(
            (m) => m.role === 'user' && m.content.some((b) => b.type === 'tool-result'),
          )
          expect(JSON.stringify(toolResultMsg)).toContain('item-A-ok|item-B-ok')
          yield { type: 'text-delta', index: 0, text: 'Checked both items: item-A-ok|item-B-ok' }
          yield { type: 'usage', usage: { promptTokens: 30, completionTokens: 10, totalTokens: 40 } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }
      ctx.llm.registerAdapter(['ptc-mock', 'default'], ptcModelAdapter)

      const agent = ctx.agentLoop.createAgent('ptc-e2e', { model: 'ptc-mock' })
      agent.send('Please check items A and B')
      await agent.whenIdle()

      expect(stepCount).toBe(2)
      const ptcAudits = agent.session.events.filter((e) => e.type === 'tool/ptc-dispatch')
      expect(ptcAudits).toHaveLength(2)

      // deriveMessages() must NOT include tool/ptc-dispatch-* as separate tool-result blocks
      const derived = agent.session.deriveMessages()
      const toolResultBlocks = derived.flatMap((m) => m.content.filter((b) => b.type === 'tool-result'))
      expect(toolResultBlocks).toHaveLength(1)
    })
  })
})
