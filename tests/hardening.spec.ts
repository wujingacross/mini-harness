import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import { afterEach, describe, expect, it } from 'vitest'
import AgentRegistry from '../src/agent/index.js'
import AgentLoop, { createInboxMessage } from '../src/agent-loop/index.js'
import {
  FsError,
  fsObservationPolicy,
  LocalFileSystem,
} from '../src/fs/index.js'
import LlmService, { type GenerateOptions, type LlmAdapter } from '../src/llm/index.js'
import { MockLlmAdapter } from '../src/llm/mock.js'
import SessionStore from '../src/session/index.js'
import { JsonlSessionPersistence, SqliteSessionPersistence } from '../src/session-persistence/index.js'
import SessionProjectionRegistry from '../src/session-projection/index.js'
import subagentPlugin from '../src/subagent/index.js'
import SystemPrompt from '../src/system-prompt/index.js'
import ToolRegistry, { createFileTools } from '../src/tools/index.js'
import type { StreamChunk } from '../src/types/stream.js'
import WebServer from '../src/web/index.js'

const tempDirs: string[] = []

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

describe('Hardening Sprint (M13.5)', () => {
  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!
      await rm(dir, { recursive: true, force: true })
    }
  })

  describe('ToolRegistry executeBatch, hooks & turn-control contracts', () => {
    it('executes consecutive concurrency-safe tools in parallel and serializes exclusive tools as barriers in order', async () => {
      const ctx = new Context()
      await ctx.plugin(SessionStore)
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRegistry)

      const started: string[] = []
      const finished: string[] = []
      let maxConcurrentSafe = 0
      let currentSafe = 0

      ctx.tools.register({
        name: 'safe_read',
        description: 'Concurrency-safe tool',
        parameters: { type: 'object', properties: { id: { type: 'string' }, ms: { type: 'number' } } },
        isConcurrencySafe: () => true,
        execute: async (args) => {
          started.push(`safe:${args.id}`)
          currentSafe++
          maxConcurrentSafe = Math.max(maxConcurrentSafe, currentSafe)
          await new Promise((r) => setTimeout(r, args.ms ?? 30))
          currentSafe--
          finished.push(`safe:${args.id}`)
          return `read:${args.id}`
        },
      })

      ctx.tools.register({
        name: 'mut_write',
        description: 'Exclusive tool barrier',
        parameters: { type: 'object', properties: { id: { type: 'string' } } },
        // omitted isConcurrencySafe => exclusive
        execute: async (args) => {
          expect(currentSafe).toBe(0)
          started.push(`mut:${args.id}`)
          await new Promise((r) => setTimeout(r, 10))
          finished.push(`mut:${args.id}`)
          return `wrote:${args.id}`
        },
      })

      const session = ctx.sessions.create()
      const batch = await ctx.tools.executeBatch({
        session,
        log: { turn: 1, step: 1 },
        calls: [
          { id: 'c1', name: 'safe_read', arguments: { id: 'a', ms: 40 } },
          { id: 'c2', name: 'safe_read', arguments: { id: 'b', ms: 10 } },
          { id: 'c3', name: 'mut_write', arguments: { id: 'x' } },
          { id: 'c4', name: 'safe_read', arguments: { id: 'c', ms: 10 } },
        ],
      })

      expect(maxConcurrentSafe).toBe(2)
      // c1 & c2 both finish before c3 starts, and c3 finishes before c4 starts
      expect(started.indexOf('mut:x')).toBeGreaterThan(finished.indexOf('safe:a'))
      expect(started.indexOf('mut:x')).toBeGreaterThan(finished.indexOf('safe:b'))
      expect(started.indexOf('safe:c')).toBeGreaterThan(finished.indexOf('mut:x'))

      // Results and session tool/result events preserve original call order
      expect(batch.results.map((r) => [r.callId, r.result.content])).toEqual([
        ['c1', 'read:a'],
        ['c2', 'read:b'],
        ['c3', 'wrote:x'],
        ['c4', 'read:c'],
      ])
      const emittedResults = session.events
        .filter((e) => e.type === 'tool/result')
        .map((e) => e.data.callId)
      expect(emittedResults).toEqual(['c1', 'c2', 'c3', 'c4'])
    })

    it('supports tools/pre-execute deny, tools/post-execute replace, deferContext, concludeTurn, and abort skipping', async () => {
      const ctx = new Context()
      await ctx.plugin(SessionStore)
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRegistry)

      ctx.tools.register({
        name: 'echo_tool',
        description: 'Echo with deferContext & concludeTurn',
        parameters: { type: 'object', properties: { tag: { type: 'string' }, conclude: { type: 'boolean' } } },
        execute: (_args, exec) => {
          if (_args.tag === 'defer') {
            exec?.deferContext?.(
              createInboxMessage([{ type: 'text', text: 'deferred follow-up' }], { kind: 'system' }),
            )
          }
          if (_args.conclude) {
            exec?.concludeTurn?.()
          }
          return `raw:${_args.tag}`
        },
      })

      ctx.on('tools/pre-execute', async (exec, next) => {
        if (exec.arguments.tag === 'blocked') {
          return { kind: 'deny', reason: 'policy forbidden' }
        }
        return next()
      })

      ctx.on('tools/post-execute', async (exec, outcome, next) => {
        if (exec.arguments.tag === 'redact') {
          return { kind: 'replace', content: `[REDACTED:${outcome.content}]`, isError: false }
        }
        return next()
      })

      const session = ctx.sessions.create()
      const batch = await ctx.tools.executeBatch({
        session,
        log: { turn: 1, step: 1 },
        calls: [
          { id: '1', name: 'echo_tool', arguments: { tag: 'blocked' } },
          { id: '2', name: 'echo_tool', arguments: { tag: 'redact' } },
          { id: '3', name: 'echo_tool', arguments: { tag: 'defer', conclude: true } },
        ],
      })

      expect(batch.results[0]!.result).toMatchObject({ isError: true, content: 'Error: policy forbidden' })
      expect(batch.results[1]!.result).toMatchObject({ isError: false, content: '[REDACTED:raw:redact]' })
      expect(batch.results[2]!.result.content).toBe('raw:defer')
      expect(batch.concluded).toBe(true)
      expect(batch.additionalContexts).toHaveLength(1)
      expect(batch.additionalContexts[0]!.content[0]).toEqual({ type: 'text', text: 'deferred follow-up' })

      // Abort skipping before second call
      const ac = new AbortController()
      ctx.tools.register({
        name: 'abort_self',
        description: 'Aborts controller',
        parameters: { type: 'object', properties: {} },
        execute: () => {
          ac.abort('stop-now')
          return 'first-done'
        },
      })
      const abortBatch = await ctx.tools.executeBatch({
        session,
        signal: ac.signal,
        calls: [
          { id: 'a1', name: 'abort_self', arguments: {} },
          { id: 'a2', name: 'echo_tool', arguments: { tag: 'after-abort' } },
        ],
      })
      expect(abortBatch.results[0]!.result.content).toBe('first-done')
      expect(abortBatch.results[1]!.result).toMatchObject({
        isError: true,
        content: 'Error: tool call aborted before dispatch',
      })
    })
  })

  describe('ctx.fs LocalFileSystem + fsObservationPolicy', () => {
    it('blocks un-observed edit (FS_NOT_OBSERVED) and detects external modifications (FS_STALE_VERSION)', async () => {
      const workspace = await createTempDir('mh-fs-')
      const ctx = new Context()
      await ctx.plugin(SessionStore)
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRegistry)
      await ctx.plugin(LocalFileSystem, { cwd: workspace })
      await ctx.plugin(fsObservationPolicy)
      for (const tool of createFileTools(ctx, { workspaceDir: workspace })) {
        ctx.tools.register(tool)
      }

      const targetPath = join(workspace, 'note.txt')
      await writeFile(targetPath, 'hello v1\n', 'utf-8')

      const session = ctx.sessions.create()

      // 1. Editing before reading -> FS_NOT_OBSERVED via ctx.tools.execute
      const unObservedOut = await ctx.tools.execute({
        callId: 'e1',
        name: 'replace_file_content',
        arguments: { path: 'note.txt', targetContent: 'hello v1', replacementContent: 'hello v2' },
        session,
      })
      expect(unObservedOut.isError).toBe(true)
      expect(unObservedOut.content).toContain('requires reading "note.txt" with view_file first')

      // 2. View file records version
      const viewOut = await ctx.tools.execute({
        callId: 'v1',
        name: 'view_file',
        arguments: { path: 'note.txt' },
        session,
      })
      expect(viewOut.isError).toBe(false)
      expect(viewOut.content).toContain('hello v1')

      // 3. Edit succeeds cleanly while version matches
      const editOk = await ctx.tools.execute({
        callId: 'e2',
        name: 'replace_file_content',
        arguments: { path: 'note.txt', targetContent: 'hello v1', replacementContent: 'hello v2' },
        session,
      })
      expect(editOk.isError).toBe(false)
      expect(editOk.content).toContain('Successfully replaced')

      // 4. External mutation invalidates session's observed version -> FS_STALE_VERSION on both edit and write
      await writeFile(targetPath, 'external tamper\n', 'utf-8')
      const staleEdit = await ctx.tools.execute({
        callId: 'e3',
        name: 'replace_file_content',
        arguments: { path: 'note.txt', targetContent: 'hello v2', replacementContent: 'hello v3' },
        session,
      })
      expect(staleEdit.isError).toBe(true)
      expect(staleEdit.content).toContain('stale version')

      const staleWrite = await ctx.tools.execute({
        callId: 'w1',
        name: 'write_to_file',
        arguments: { path: 'note.txt', content: 'overwrite!' },
        session,
      })
      expect(staleWrite.isError).toBe(true)
      expect(staleWrite.content).toContain('stale version')

      // Direct ctx.fs.editText with explicit old version throws FsError('FS_STALE_VERSION')
      const resolvedTarget = await ctx.fs.resolve(targetPath)
      await expect(
        ctx.fs.editText(resolvedTarget, { oldString: 'external', newString: 'x' }, { version: 'bogus-ver' }),
      ).rejects.toMatchObject({ name: 'FsError', code: 'FS_STALE_VERSION' } satisfies Partial<FsError>)
    })
  })

  describe('ReactLoopAgent lifecycle hooks & interrupted telemetry', () => {
    it('supports agent/request-error retry waterfall, agent/turn-stopping steering, and assistant/attempt/interrupted recording', async () => {
      const ctx = new Context()
      await ctx.plugin(SessionStore)
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRegistry)
      await ctx.plugin(LlmService)
      await ctx.plugin(AgentRegistry)
      await ctx.plugin(AgentLoop)

      let llmCalls = 0
      const flakyAdapter: LlmAdapter = {
        async *stream(req: GenerateOptions): AsyncIterable<StreamChunk> {
          llmCalls++
          if (llmCalls === 1) {
            throw new Error('transient 503 error')
          }
          if (llmCalls === 2) {
            yield { type: 'text-delta', index: 0, text: 'first pass' }
            yield { type: 'usage', usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 } }
            yield { type: 'finish', reason: { kind: 'stop' } }
            return
          }
          if (llmCalls === 3) {
            yield { type: 'text-delta', index: 0, text: 'after turn-stopping check' }
            yield { type: 'usage', usage: { promptTokens: 12, completionTokens: 6, totalTokens: 18 } }
            yield { type: 'finish', reason: { kind: 'stop' } }
            return
          }
          // 4th call (used by abort test): emit partial text then hang until aborted
          yield { type: 'text-delta', index: 0, text: 'partial-before-abort' }
          await new Promise<void>((_, reject) => {
            if (req.signal?.aborted) {
              reject(new Error('aborted'))
              return
            }
            req.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          })
        },
      }
      ctx.llm.registerAdapter(['flaky'], flakyAdapter)

      ctx.on('agent/request-error', async (_agent, info, next) => {
        if (String((info.error as Error)?.message).includes('503')) {
          return { kind: 'retry' }
        }
        return next()
      })

      let stoppingChecks = 0
      ctx.on('agent/turn-stopping', (agent) => {
        stoppingChecks++
        if (stoppingChecks === 1) {
          agent.inject('please double check once more')
        }
      })

      const agent = ctx.agentLoop.createAgent('agent-hooks', { model: 'flaky' })
      agent.send('run task')
      await agent.whenIdle()

      // Call 1 failed -> recorded assistant/attempt (retry) -> Call 2 completed -> turn-stopping injected -> Call 3 completed
      expect(llmCalls).toBe(3)
      const attempts = agent.session.events.filter((e) => e.type === 'assistant/attempt')
      expect(attempts).toHaveLength(1)
      expect(attempts[0]!.data.error).toContain('transient 503 error')

      const assistantMsgs = agent.session.events.filter(
        (e): e is Extract<(typeof agent.session.events)[number], { type: 'assistant/message' }> =>
          e.type === 'assistant/message',
      )
      expect(assistantMsgs.map((e) => (e.data.content[0] as any)?.text)).toEqual([
        'first pass',
        'after turn-stopping check',
      ])

      // Now trigger abort mid-stream to verify interrupted partial assistant/message persistence
      agent.send('trigger abort')
      await new Promise((r) => setTimeout(r, 30))
      const turnDone = agent.whenIdle()
      agent.cancel('user interrupted')
      await turnDone

      const interruptedMsg = assistantMsgs.find((e) => e.data.interrupted === true) ??
        agent.session.events.find(
          (e): e is Extract<(typeof agent.session.events)[number], { type: 'assistant/message' }> =>
            e.type === 'assistant/message' && e.data.interrupted === true,
        )
      expect(interruptedMsg).toBeDefined()
      expect((interruptedMsg!.data.content[0] as any)?.text).toBe('partial-before-abort')
    })
  })

  describe('Subagent capacity pool enforcement', () => {
    it('reports capacityOf and throws CAPACITY_EXCEEDED once maxActiveSubagents slots are filled', async () => {
      const ctx = new Context()
      await ctx.plugin(SessionStore)
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRegistry)
      await ctx.plugin(LlmService)
      await ctx.plugin(AgentRegistry)
      await ctx.plugin(AgentLoop)
      await ctx.plugin(subagentPlugin, { maxActiveSubagents: 1 })

      // Slow adapter so first subagent stays running while second tries to acquire slot
      const slowAdapter: LlmAdapter = {
        async *stream(req: GenerateOptions): AsyncIterable<StreamChunk> {
          await new Promise((r) => setTimeout(r, 120))
          if (req.signal?.aborted) return
          yield { type: 'text-delta', index: 0, text: 'child finished' }
          yield { type: 'usage', usage: { promptTokens: 5, completionTokens: 2, totalTokens: 7 } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }
      ctx.llm.registerAdapter(['slow', 'default'], slowAdapter)

      const lead = ctx.agentLoop.createAgent('lead-cap', { model: 'slow' })
      expect(ctx.subagents.capacityOf(lead)).toEqual({ running: 0, limit: 1 })

      const first = await ctx.subagents.startActivation({
        provider: 'spawn',
        label: 'worker-1',
        name: 'worker-1',
        prompt: [{ type: 'text', text: 'work' }],
        parent: lead,
      })

      expect(ctx.subagents.capacityOf(lead)).toEqual({ running: 1, limit: 1 })

      await expect(
        ctx.subagents.startActivation({
          provider: 'spawn',
          label: 'worker-2',
          name: 'worker-2',
          prompt: [{ type: 'text', text: 'work' }],
          parent: lead,
        }),
      ).rejects.toMatchObject({ name: 'SubagentError', code: 'CAPACITY_EXCEEDED' })

      await first.result
      await new Promise((r) => setTimeout(r, 20))
      expect(ctx.subagents.capacityOf(lead)).toEqual({ running: 0, limit: 1 })
    })
  })

  describe('Projection Checkpoints in JSONL & SQLite persistence + resumeAgent hydration', () => {
    it('saves and loads projection checkpoints in JSONL & SQLite and hydrates tail-only on resumeAgent', async () => {
      const storeDir = await createTempDir('mh-chk-')

      // 1. JSONL persistence checkpoint + resumeAgent hydration
      const ctx1 = new Context()
      await ctx1.plugin(SessionStore)
      await ctx1.plugin(SessionProjectionRegistry)
      await ctx1.plugin(JsonlSessionPersistence, { storageDir: storeDir })
      await ctx1.plugin(SystemPrompt)
      await ctx1.plugin(ToolRegistry)
      await ctx1.plugin(LlmService)
      ctx1.llm.registerAdapter(['mock', 'default'], new MockLlmAdapter())
      await ctx1.plugin(AgentRegistry)
      await ctx1.plugin(AgentLoop)

      const agent1 = ctx1.agentLoop.createAgent('chk-1', { model: 'mock' })
      agent1.send('checkpoint hello')
      await agent1.whenIdle()
      const sessionId = agent1.session.id

      const savedChk = await ctx1.sessionPersistence.loadCheckpoint?.(sessionId)
      expect(savedChk).toBeDefined()
      expect(savedChk!.messages).toBeDefined()
      expect(savedChk!.messages!.seq).toBe(agent1.session.seq - 1)

      // Restart into fresh Context & verify resumeAgent restores checkpoint & tail cleanly
      const ctx2 = new Context()
      await ctx2.plugin(SessionStore)
      await ctx2.plugin(SessionProjectionRegistry)
      await ctx2.plugin(JsonlSessionPersistence, { storageDir: storeDir })
      await ctx2.plugin(SystemPrompt)
      await ctx2.plugin(ToolRegistry)
      await ctx2.plugin(LlmService)
      ctx2.llm.registerAdapter(['mock', 'default'], new MockLlmAdapter())
      await ctx2.plugin(AgentRegistry)
      await ctx2.plugin(AgentLoop)

      const resumed = await ctx2.agentLoop.resumeAgent(sessionId)
      const hydratedChk = ctx2.sessionProjections.checkpoint(resumed.session)
      expect(hydratedChk.messages).toBeDefined()
      expect(hydratedChk.messages!.seq).toBe(agent1.session.seq - 1)
      const messagesVal = hydratedChk.messages!.val as { nodes: Array<{ message: { role: string } }> }
      expect(messagesVal.nodes.some((n) => n.message.role === 'user')).toBe(true)

      // 2. SQLite persistence saveCheckpoint / loadCheckpoint roundtrip
      const dbPath = join(storeDir, 'sessions.sqlite')
      const ctxSql = new Context()
      await ctxSql.plugin(SessionStore)
      await ctxSql.plugin(SessionProjectionRegistry)
      await ctxSql.plugin(SqliteSessionPersistence, { dbPath })
      await ctxSql.plugin(SystemPrompt)
      await ctxSql.plugin(ToolRegistry)
      await ctxSql.plugin(LlmService)
      await ctxSql.plugin(AgentRegistry)
      await ctxSql.plugin(AgentLoop)

      const sesSql = ctxSql.sessions.create()
      sesSql.append('user/message', { content: [{ type: 'text', text: 'sqlite test' }], source: 'user' })
      await ctxSql.parallel('session/flush', sesSql)

      const sqlChk = await ctxSql.sessionPersistence.loadCheckpoint?.(sesSql.id)
      expect(sqlChk).toBeDefined()
      expect(sqlChk!.inbox?.seq).toBe(0)
    })
  })

  describe('WebServer SSE ?sinceSeq= incremental replay & queue controls', () => {
    it('replays missed events when connecting SSE with ?sinceSeq= and supports queue edit/remove', async () => {
      const ctx = new Context()
      await ctx.plugin(SessionStore)
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRegistry)
      await ctx.plugin(LlmService)
      ctx.llm.registerAdapter(['mock', 'default'], new MockLlmAdapter())
      await ctx.plugin(AgentRegistry)
      await ctx.plugin(AgentLoop)
      await ctx.plugin(WebServer, { port: 0, host: '127.0.0.1', model: 'mock' })

      const serverUrl = await ctx.webServer.start()
      try {
        const ses = ctx.sessions.create()
        ses.append('user/message', { content: [{ type: 'text', text: 'e0' }], source: 'user' }) // seq 0
        ses.append('context/message', { content: [{ type: 'text', text: 'e1' }], source: 'system' }) // seq 1
        ses.append('context/message', { content: [{ type: 'text', text: 'e2' }], source: 'system' }) // seq 2

        const ac = new AbortController()
        const sseRes = await fetch(`${serverUrl}/api/sessions/${ses.id}/events?sinceSeq=0`, {
          signal: ac.signal,
        })
        expect(sseRes.status).toBe(200)
        const reader = sseRes.body!.getReader()
        const decoder = new TextDecoder()
        let collected = ''
        while (!collected.includes('session/projection')) {
          const { value, done } = await reader.read()
          if (done) break
          collected += decoder.decode(value, { stream: true })
        }
        ac.abort()

        // Should replay seq 1 and seq 2 (not seq 0), plus session/projection frame
        expect(collected).toContain('"text":"e1"')
        expect(collected).toContain('"text":"e2"')
        expect(collected).not.toContain('"text":"e0"')
        expect(collected).toContain('"type":"session/projection"')

        // Verify queue edit & remove on pending inbox item
        const agent = ctx.agentLoop.createAgent(ses.id, { model: 'mock' })
        // Suspend idle wakeup isn't needed if we append directly or queue while running:
        const item = createInboxMessage([{ type: 'text', text: 'queued-1' }], { kind: 'user' })
        agent.inbox.append('next-turn', item)

        const editRes = await fetch(`${serverUrl}/api/sessions/${ses.id}/queue`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ itemId: item.id, action: { kind: 'edit', text: 'edited-1' } }),
        })
        expect(editRes.status).toBe(200)
        expect(agent.inbox.nextTurn[0]!.content[0]).toEqual({ type: 'text', text: 'edited-1' })

        const rmRes = await fetch(`${serverUrl}/api/sessions/${ses.id}/queue`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ itemId: item.id, action: { kind: 'remove' } }),
        })
        expect(rmRes.status).toBe(200)
        expect(agent.inbox.nextTurn).toHaveLength(0)
      } finally {
        ctx.webServer.stop()
      }
    })
  })
})
