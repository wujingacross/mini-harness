import { describe, it, expect, beforeEach } from 'vitest'
import { Context } from 'cordis'
import SessionStore from '../src/session/index.js'
import SystemPrompt from '../src/system-prompt/index.js'
import ToolRegistry from '../src/tools/index.js'
import LlmService from '../src/llm/index.js'
import { MockLlmAdapter } from '../src/llm/mock.js'
import AgentRegistry from '../src/agent/index.js'
import AgentLoop from '../src/agent-loop/index.js'
import ApprovalPlugin, { assessToolRisk } from '../src/approval/index.js'
import InteractionPlugin, { ASK_USER_QUESTION, UserQuestionError } from '../src/interaction/index.js'
import PlanMode, { EXIT_PLAN_MODE } from '../src/plan/index.js'
import WebServer from '../src/web/index.js'

describe('Milestone 10: Approval Seam, User Questions Seam & Plan Review Unification', () => {
  let ctx: Context
  let mockLlm: MockLlmAdapter

  beforeEach(async () => {
    ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(LlmService)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(AgentLoop)

    mockLlm = new MockLlmAdapter()
    ctx.llm.registerAdapter(['mock-llm'], mockLlm)
    ctx.llm.setDefaultAdapter(mockLlm)

    await ctx.plugin(ApprovalPlugin, { defaultPolicy: 'ask', enableToolGuard: true })
    await ctx.plugin(InteractionPlugin)
  })

  describe('Approval Seam (ctx.approval)', () => {
    it('throws if requested outside an open turn', async () => {
      const session = ctx.sessions.create('ses_apr_idle')
      await expect(
        ctx.approval.request({ session, toolName: 'bash', reason: 'test' }),
      ).rejects.toThrow('requires an open turn')
    })

    it('fails closed (unavailable) when no answerer is registered or answerer throws', async () => {
      const session = ctx.sessions.create('ses_apr_failclosed')
      session.append('turn/start', { turn: 1, trigger: { kind: 'message', source: 'user' } })

      // 1. No answerer -> unavailable
      const outcome1 = await ctx.approval.request({ session, toolName: 'bash', reason: 'rm -rf' })
      expect(outcome1).toBe('unavailable')

      // 2. Throwing answerer -> unavailable
      const dispose = ctx.on('approval/request', async () => {
        throw new Error('UI crash')
      })
      const outcome2 = await ctx.approval.request({ session, toolName: 'bash', reason: 'rm -rf' })
      expect(outcome2).toBe('unavailable')
      dispose()

      // Audit events logged, but never leaked into deriveMessages()
      const askedCount = session.events.filter((e) => e.type === 'approval/asked').length
      const decidedCount = session.events.filter((e) => e.type === 'approval/decided').length
      expect(askedCount).toBe(2)
      expect(decidedCount).toBe(2)
      expect(session.deriveMessages()).toHaveLength(0)
    })

    it('enforces session policy "never" deterministically before any answerer runs', async () => {
      const session = ctx.sessions.create('ses_apr_never')
      session.append('turn/start', { turn: 1, trigger: { kind: 'message', source: 'user' } })

      let answererCalled = false
      ctx.on('approval/request', async () => {
        answererCalled = true
        return 'allowed-once'
      })

      ctx.approval.setPolicy(session, 'never')
      expect(ctx.approval.effectivePolicy(session)).toBe('never')

      const outcome = await ctx.approval.request({ session, toolName: 'bash', reason: 'dangerous' })
      expect(outcome).toBe('rejected')
      expect(answererCalled).toBe(false)
    })

    it('cancels pending approval when AbortSignal fires', async () => {
      const session = ctx.sessions.create('ses_apr_abort')
      session.append('turn/start', { turn: 1, trigger: { kind: 'message', source: 'user' } })

      ctx.on('approval/request', async () => {
        return await new Promise(() => {}) // never resolves
      })

      const ac = new AbortController()
      const promise = ctx.approval.request({
        session,
        toolName: 'bash',
        signal: ac.signal,
      })
      ac.abort('user cancelled')
      expect(await promise).toBe('cancelled')
    })

    it('guards high-risk bash commands via tools/execute waterfall', async () => {
      expect(assessToolRisk('bash', { command: 'rm -rf /tmp/test' }).highRisk).toBe(true)
      expect(assessToolRisk('bash', { command: 'git push --force origin main' }).highRisk).toBe(true)
      expect(assessToolRisk('bash', { command: 'ls -la' }).highRisk).toBe(false)

      const session = ctx.sessions.create('ses_apr_guard')
      session.append('turn/start', { turn: 1, trigger: { kind: 'message', source: 'user' } })

      let executedCommands: string[] = []
      ctx.tools.register({
        name: 'bash',
        description: 'mock bash',
        parameters: { type: 'object', properties: { command: { type: 'string' } } },
        execute: (args: { command: string }) => {
          executedCommands.push(args.command)
          return `ran: ${args.command}`
        },
      })

      // 1. Safe command runs without asking
      const safeRes = await ctx.tools.execute({
        callId: 'c1',
        name: 'bash',
        arguments: { command: 'echo hello' },
        session,
      })
      expect(safeRes.isError).toBe(false)
      expect(executedCommands).toEqual(['echo hello'])

      // 2. High-risk command rejected when answerer denies
      let decision: 'allowed-once' | 'rejected' = 'rejected'
      ctx.on('approval/request', async () => decision)

      const deniedRes = await ctx.tools.execute({
        callId: 'c2',
        name: 'bash',
        arguments: { command: 'rm -rf ./dist' },
        session,
      })
      expect(deniedRes.isError).toBe(true)
      expect(deniedRes.content).toContain('rejected')
      expect(executedCommands).toEqual(['echo hello'])

      // 3. High-risk command allowed once when user approves
      decision = 'allowed-once'
      const allowedRes = await ctx.tools.execute({
        callId: 'c3',
        name: 'bash',
        arguments: { command: 'rm -rf ./dist' },
        session,
      })
      expect(allowedRes.isError).toBe(false)
      expect(allowedRes.content).toBe('ran: rm -rf ./dist')
      expect(executedCommands).toEqual(['echo hello', 'rm -rf ./dist'])
    })
  })

  describe('User Questions Seam (ctx.userQuestions & ask_user_question)', () => {
    it('validates empty questions and bad plan-review intent', async () => {
      const session = ctx.sessions.create('ses_q_val')
      await expect(
        ctx.userQuestions.ask({ session, questions: [] }),
      ).rejects.toThrow('non-empty array')

      await expect(
        ctx.userQuestions.ask({
          session,
          questions: [
            {
              id: 'p1',
              question: 'Approve?',
              options: [{ label: 'Yes' }],
              intent: { kind: 'plan-review', approve: 'Approve' },
            },
          ],
        }),
      ).rejects.toThrow('plan-review intent requires non-empty markdown detail')
    })

    it('executes ask_user_question tool and formats structured user answers', async () => {
      const session = ctx.sessions.create('ses_q_tool')
      ctx.on('user-questions/request', async (req) => {
        expect(req.questions).toHaveLength(1)
        return {
          answers: [{ id: req.questions[0].id, selected: ['PostgreSQL'], custom: 'with Prisma' }],
        }
      })

      const res = await ctx.tools.execute({
        callId: 'call_q1',
        name: ASK_USER_QUESTION,
        arguments: {
          questions: [
            {
              id: 'db',
              header: 'Database',
              question: 'Which database should we use?',
              options: [{ label: 'PostgreSQL' }, { label: 'SQLite' }],
            },
          ],
        },
        session,
      })

      expect(res.isError).toBe(false)
      expect(res.content).toContain('PostgreSQL')
      expect(res.content).toContain('Custom: with Prisma')
      expect(session.events.some((e) => e.type === 'user-questions/asked')).toBe(true)
      expect(session.events.some((e) => e.type === 'user-questions/answered')).toBe(true)
    })
  })

  describe('Plan Mode Review Unified with User Questions (plan-review intent)', () => {
    it('routes exit_plan_mode through ctx.userQuestions when autoApprove is false', async () => {
      await ctx.plugin(PlanMode, { autoApprove: false })
      const session = ctx.sessions.create('ses_plan_uq')
      ctx.planMode.set(session, true, 'user_command')

      let receivedIntent: string | undefined
      let mode: 'approve' | 'reject' | 'cancel' = 'reject'

      ctx.on('user-questions/request', async (req) => {
        receivedIntent = req.questions[0].intent?.kind
        if (mode === 'cancel') {
          throw new UserQuestionError('dismissed', 'ASK_CANCELLED')
        }
        if (mode === 'reject') {
          return {
            answers: [{ id: req.questions[0].id, selected: ['Keep planning'], custom: 'Add migration steps' }],
          }
        }
        return {
          answers: [{ id: req.questions[0].id, selected: ['Approve'] }],
        }
      })

      // 1. Rejected with feedback
      const r1 = await ctx.tools.execute({
        callId: 'call_p1',
        name: EXIT_PLAN_MODE,
        arguments: { plan: '# Migration Plan\n\nStep 1' },
        session,
      })
      expect(receivedIntent).toBe('plan-review')
      expect(r1.isError).toBe(true)
      expect(r1.content).toContain('Add migration steps')
      expect(ctx.planMode.isActive(session)).toBe(true)

      // 2. Dismissed to chat instead
      mode = 'cancel'
      const r2 = await ctx.tools.execute({
        callId: 'call_p2',
        name: EXIT_PLAN_MODE,
        arguments: { plan: '# Migration Plan\n\nStep 1' },
        session,
      })
      expect(r2.isError).toBe(false)
      expect(r2.content).toContain('dismissed the plan review')
      expect(ctx.planMode.isActive(session)).toBe(true)

      // 3. Approved -> exits plan mode
      mode = 'approve'
      const r3 = await ctx.tools.execute({
        callId: 'call_p3',
        name: EXIT_PLAN_MODE,
        arguments: { plan: '# Final Plan\n\n1. Migrate\n2. Verify' },
        session,
      })
      expect(r3.isError).toBe(false)
      expect(r3.content).toContain('Plan approved')
      expect(ctx.planMode.isActive(session)).toBe(false)
    })
  })

  describe('WebServer REST endpoints for Approval & User Questions', () => {
    it('resolves suspended approval and question requests via HTTP API', async () => {
      await ctx.plugin(WebServer, { port: 0, host: '127.0.0.1' })
      const baseUrl = await ctx.webServer.start()

      try {
        const session = ctx.sessions.create('ses_web_m10')
        session.append('turn/start', { turn: 1, trigger: { kind: 'message', source: 'user' } })

        // 1. Trigger pending approval
        const approvalPromise = ctx.approval.request({
          session,
          toolName: 'bash',
          callId: 'c_web_1',
          reason: 'rm -rf',
        })

        // Inspect GET /api/sessions/:id
        const detailRes = await fetch(`${baseUrl}/api/sessions/${session.id}`)
        const detail = await detailRes.json()
        expect(detail.pendingApproval).not.toBeNull()
        expect(detail.pendingApproval.toolName).toBe('bash')

        // Decide via POST /api/sessions/:id/approval
        const decRes = await fetch(`${baseUrl}/api/sessions/${session.id}/approval`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            requestId: detail.pendingApproval.requestId,
            outcome: 'allowed-once',
          }),
        })
        expect(decRes.ok).toBe(true)
        expect(await approvalPromise).toBe('allowed-once')

        // 2. Trigger pending question
        const qPromise = ctx.userQuestions.ask({
          session,
          callId: 'c_web_2',
          questions: [{ id: 'q1', question: 'Proceed?', options: [{ label: 'Yes' }, { label: 'No' }] }],
        })

        const detail2 = await (await fetch(`${baseUrl}/api/sessions/${session.id}`)).json()
        expect(detail2.pendingQuestion).not.toBeNull()

        const ansRes = await fetch(`${baseUrl}/api/sessions/${session.id}/questions/answer`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            requestId: detail2.pendingQuestion.requestId,
            answers: [{ id: 'q1', selected: ['Yes'] }],
          }),
        })
        expect(ansRes.ok).toBe(true)
        const answer = await qPromise
        expect(answer.answers[0].selected).toEqual(['Yes'])

        // 3. Update policy via REST
        const polRes = await fetch(`${baseUrl}/api/sessions/${session.id}/approval/policy`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ policy: 'never' }),
        })
        expect(polRes.ok).toBe(true)
        expect(ctx.approval.effectivePolicy(session)).toBe('never')
      } finally {
        ctx.webServer.stop()
      }
    })
  })
})
