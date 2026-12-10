import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import SessionStore from '../src/session/index.js'
import SystemPrompt from '../src/system-prompt/index.js'
import ToolRegistry from '../src/tools/index.js'
import LlmService from '../src/llm/index.js'
import { LlmAdapter, type GenerateOptions } from '../src/llm/types.js'
import type { StreamChunk } from '../src/types/stream.js'
import AgentRegistry from '../src/agent/index.js'
import AgentLoop from '../src/agent-loop/index.js'
import WebServer from '../src/web/index.js'
import SkillPlugin, { SKILL_TOOL_NAME, parseFrontmatter } from '../src/skill/index.js'

class FastMockLlmAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const reply = 'ok'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: reply }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
    yield { type: 'usage', usage: { promptTokens: 10, completionTokens: 2, totalTokens: 12 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

describe('Milestone 11: Dynamic Skill System & Progressive Disclosure', () => {
  let ctx: Context
  let mockLlm: FastMockLlmAdapter
  let tempRoot: string
  let projectDir: string
  let dshHome: string
  let agentsHome: string

  beforeEach(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), 'mini-harness-skills-'))
    projectDir = join(tempRoot, 'project')
    dshHome = join(tempRoot, 'dsh-home')
    agentsHome = join(tempRoot, 'agents-home')

    await mkdir(join(projectDir, '.git'), { recursive: true })
    await mkdir(dshHome, { recursive: true })
    await mkdir(agentsHome, { recursive: true })

    ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(LlmService)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(AgentLoop)

    mockLlm = new FastMockLlmAdapter()
    ctx.llm.registerAdapter(['mock-llm'], mockLlm)
    ctx.llm.setDefaultAdapter(mockLlm)
  })

  afterEach(async () => {
    await rm(tempRoot, { recursive: true, force: true })
  })

  it('parses frontmatter including block scalars and metadata', () => {
    const raw = `---
name: api-review
description: >
  Review API handlers for error handling and schema validation.
when-to-use: When modifying routes
disable-model-invocation: true
user-invocable: false
metadata:
  owner: platform
---

# API Review Steps
1. Check inputs.`

    const parsed = parseFrontmatter(raw)
    expect(parsed).toBeDefined()
    expect(parsed!.data.name).toBe('api-review')
    expect(parsed!.data.description).toBe('Review API handlers for error handling and schema validation.')
    expect(parsed!.data['disable-model-invocation']).toBe(true)
    expect(parsed!.data['user-invocable']).toBe(false)
    expect((parsed!.data.metadata as any).owner).toBe('platform')
    expect(parsed!.body).toContain('# API Review Steps')
  })

  it('discovers skills with priority override (.dsh/skills > .agents/skills > runtime > user)', async () => {
    await mkdir(join(projectDir, '.dsh/skills/deploy-check'), { recursive: true })
    await mkdir(join(projectDir, '.agents/skills/deploy-check'), { recursive: true })
    await mkdir(join(dshHome, 'skills/deploy-check'), { recursive: true })
    await mkdir(join(dshHome, 'skills/.system/internal'), { recursive: true })
    await mkdir(join(agentsHome, 'skills'), { recursive: true })

    await writeFile(
      join(projectDir, '.dsh/skills/deploy-check/SKILL.md'),
      `---\nname: deploy-check\ndescription: Project DSH deploy rule\n---\nUse project-dsh deploy checklist.`,
    )
    await writeFile(
      join(projectDir, '.agents/skills/deploy-check/SKILL.md'),
      `---\nname: deploy-check\ndescription: Project Agents deploy rule\n---\nUse project-agents.`,
    )
    await writeFile(
      join(dshHome, 'skills/deploy-check/SKILL.md'),
      `---\nname: deploy-check\ndescription: User DSH deploy rule\n---\nUse user-dsh.`,
    )
    await writeFile(
      join(dshHome, 'skills/.system/internal/SKILL.md'),
      `---\nname: internal-hidden\ndescription: Should be skipped\n---\nHidden.`,
    )
    await writeFile(
      join(agentsHome, 'skills/flat-helper.md'),
      `---\nname: flat-helper\ndescription: Flat markdown skill from user agents\n---\nRun flat helper.`,
    )

    await ctx.plugin(SkillPlugin, {
      dshHome,
      agentsHome,
      defaultCwd: projectDir,
    })

    // Runtime skill with same name has rank 250, so project-dsh (100) still wins
    ctx.skills.register({
      name: 'deploy-check',
      description: 'Runtime deploy rule',
      source: 'runtime',
      content: 'Runtime body',
    })

    const listed = await ctx.skills.list({ cwd: projectDir })
    const names = listed.map((s) => s.name)
    expect(names).toEqual(['deploy-check', 'flat-helper'])
    expect(names).not.toContain('internal-hidden')

    const winner = listed.find((s) => s.name === 'deploy-check')!
    expect(winner.source).toBe('project-dsh')
    expect(winner.description).toBe('Project DSH deploy rule')

    const def = await ctx.skills.get('deploy-check', { cwd: projectDir })
    expect(def?.content).toBe('Use project-dsh deploy checklist.')
    expect(def?.resourceBase).toEqual({
      kind: 'directory',
      path: join(projectDir, '.dsh/skills/deploy-check'),
    })
  })

  it('enforces modelInvocable and userInvocable invocation policies across skill tool and /skill-name', async () => {
    await mkdir(join(projectDir, '.agents/skills/user-only'), { recursive: true })
    await mkdir(join(projectDir, '.agents/skills/model-only'), { recursive: true })

    await writeFile(
      join(projectDir, '.agents/skills/user-only/SKILL.md'),
      `---\nname: user-only\ndescription: User slash command only\ndisable-model-invocation: true\n---\nExecute secret user checklist.`,
    )
    await writeFile(
      join(projectDir, '.agents/skills/model-only/SKILL.md'),
      `---\nname: model-only\ndescription: Model tool only\nuser-invocable: false\n---\nExecute model tool instructions.`,
    )

    await ctx.plugin(SkillPlugin, {
      dshHome,
      agentsHome,
      defaultCwd: projectDir,
    })

    const session = ctx.sessions.create('ses_skill_policy', undefined, { cwd: projectDir })

    // 1. Model tool denies user-only, allows model-only
    const deniedRes = await ctx.tools.execute({
      callId: 'c1',
      name: SKILL_TOOL_NAME,
      arguments: { name: 'user-only' },
      session,
    })
    expect(deniedRes.isError).toBe(true)
    expect(deniedRes.content).toContain('not available for model invocation')

    const allowedRes = await ctx.tools.execute({
      callId: 'c2',
      name: SKILL_TOOL_NAME,
      arguments: { name: 'model-only' },
      session,
    })
    expect(allowedRes.isError).toBe(false)
    expect(allowedRes.content).toContain('<skill_content name="model-only">')
    expect(allowedRes.content).toContain('Execute model tool instructions.')

    // 2. Agent loop pre-step catalog advertises model-only (not user-only) and injects /user-only (not /model-only)
    const agent = ctx.agentLoop.createAgent(session.id, { model: 'mock-llm' })
    agent.send('Please run /user-only and also ignore /model-only and /usr/bin/env')
    await agent.whenIdle()

    const catalogEvts = session.events.filter((e) => e.type === 'skill/catalog')
    expect(catalogEvts).toHaveLength(1)
    expect(catalogEvts[0]!.data.entries).toEqual([
      { name: 'model-only', description: 'Model tool only' },
    ])
    expect(catalogEvts[0]!.data.content).not.toContain('Execute model tool instructions.')

    const invokedEvts = session.events.filter((e) => e.type === 'skill/invoked')
    expect(invokedEvts).toHaveLength(1)
    expect(invokedEvts[0]!.data.name).toBe('user-only')
    expect(invokedEvts[0]!.data.content).toContain('Execute secret user checklist.')

    // Check deriveMessages projects catalog before user-invoked instructions
    const derived = session.deriveMessages()
    const texts = derived.flatMap((m) =>
      m.content.filter((b): b is { type: 'text'; text: string } => b.type === 'text').map((b) => b.text),
    )
    const catalogIdx = texts.findIndex((t) => t.includes('<available_skills>'))
    const invokedIdx = texts.findIndex((t) => t.includes('<skill_content name="user-only">'))
    expect(catalogIdx).toBeGreaterThan(-1)
    expect(invokedIdx).toBeGreaterThan(catalogIdx)
  })

  it('publishes catalog updates on change and re-establishes after compaction', async () => {
    await mkdir(join(projectDir, '.dsh/skills/alpha-skill'), { recursive: true })
    await writeFile(
      join(projectDir, '.dsh/skills/alpha-skill/SKILL.md'),
      `---\nname: alpha-skill\ndescription: First skill\n---\nAlpha body.`,
    )

    await ctx.plugin(SkillPlugin, {
      dshHome,
      agentsHome,
      defaultCwd: projectDir,
    })

    const session = ctx.sessions.create('ses_skill_update', undefined, { cwd: projectDir })
    const agent = ctx.agentLoop.createAgent(session.id, { model: 'mock-llm' })

    // Turn 1: publishes initial catalog
    agent.send('Hello')
    await agent.whenIdle()
    expect(session.events.filter((e) => e.type === 'skill/catalog')).toHaveLength(1)

    // Turn 2 (no changes): does NOT duplicate catalog
    agent.send('Hello again')
    await agent.whenIdle()
    expect(session.events.filter((e) => e.type === 'skill/catalog')).toHaveLength(1)

    // Add second skill & invalidate cache -> Turn 3 emits update catalog
    await mkdir(join(projectDir, '.dsh/skills/beta-skill'), { recursive: true })
    await writeFile(
      join(projectDir, '.dsh/skills/beta-skill/SKILL.md'),
      `---\nname: beta-skill\ndescription: Second skill\n---\nBeta body.`,
    )
    ctx.skills.invalidateCache()

    agent.send('Check new skill')
    await agent.whenIdle()

    const catalogsAfterUpdate = session.events.filter((e) => e.type === 'skill/catalog')
    expect(catalogsAfterUpdate).toHaveLength(2)
    expect(catalogsAfterUpdate[1]!.data.update).toBe(true)
    expect(catalogsAfterUpdate[1]!.data.entries.map((e) => e.name)).toEqual(['alpha-skill', 'beta-skill'])

    // Simulate compaction shadowing all previous catalog seqs -> Turn 4 re-establishes catalog
    const shadowedSeqs = catalogsAfterUpdate.map((e) => e.seq)
    session.append('compaction/summary', {
      compactionId: 'cmp_1',
      summary: [{ type: 'text', text: 'Compacted summary' }],
      shadowedRange: { start: shadowedSeqs[0]!, end: shadowedSeqs[shadowedSeqs.length - 1]! },
      shadowedSeqs,
      shadowedTokenCount: 100,
    })

    agent.send('Post compaction prompt')
    await agent.whenIdle()
    expect(session.events.filter((e) => e.type === 'skill/catalog')).toHaveLength(3)
  })

  it('exposes GET /api/skills from WebServer', async () => {
    await mkdir(join(projectDir, '.agents/skills/code-review'), { recursive: true })
    await writeFile(
      join(projectDir, '.agents/skills/code-review/SKILL.md'),
      `---\nname: code-review\ndescription: Perform systematic code review\n---\nReview steps.`,
    )

    await ctx.plugin(SkillPlugin, {
      dshHome,
      agentsHome,
      defaultCwd: projectDir,
    })
    await ctx.plugin(WebServer, {
      port: 0,
      host: '127.0.0.1',
      workspaceDir: projectDir,
    })

    const baseUrl = await ctx.webServer.start()
    try {
      const res = await fetch(`${baseUrl}/api/skills`)
      expect(res.ok).toBe(true)
      const data = await res.json()
      expect(data.complete).toBe(true)
      expect(data.skills).toHaveLength(1)
      expect(data.skills[0].name).toBe('code-review')
      expect(data.skills[0].invocation).toEqual({ modelInvocable: true, userInvocable: true })
    } finally {
      ctx.webServer.stop()
    }
  })
})
