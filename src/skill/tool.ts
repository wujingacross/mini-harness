import { createHash } from 'node:crypto'
import type { Context } from 'cordis'
import type { Session } from '../session/index.js'
import type { ToolDefinition, ToolExecution } from '../tools/index.js'
import type { SkillRegistry } from './registry.js'
import {
  escapeText,
  isModelInvocable,
  isSkillName,
  isUserInvocable,
  renderSkillContent,
  SkillError,
  type SkillSummary,
} from './types.js'

export const SKILL_TOOL_NAME = 'skill'
const DEFAULT_CATALOG_DESCRIPTION_MAX_LENGTH = 500
const SKILL_GESTURE = /(^|\s)\/([a-z0-9]+(?:-[a-z0-9]+)*)(?=\s|$)/g

export interface SkillToolConfig {
  catalogDescriptionMaxLength?: number
  defaultCwd?: string
}

interface CatalogEntry {
  name: string
  description: string
}

function catalogDescription(value: string, maxLength: number): string {
  const normalized = value.replace(/\s+/g, ' ').trim()
  return normalized.length <= maxLength ? normalized : `${normalized.slice(0, maxLength - 3)}...`
}

function catalogEntriesOf(skills: SkillSummary[], maxLength: number): CatalogEntry[] {
  return skills.map((s) => ({
    name: s.name,
    description: catalogDescription(s.description, maxLength),
  }))
}

function digestCatalog(entries: readonly CatalogEntry[], incomplete: boolean): string {
  const canonical = entries.map((e) => JSON.stringify([e.name, e.description])).join('\n')
  return createHash('sha256')
    .update(incomplete ? 'incomplete\n' : '')
    .update(canonical)
    .digest('hex')
}

function renderCatalogEntries(entries: readonly CatalogEntry[]): string[] {
  return entries.map((entry) => `- \`${entry.name}\`: ${escapeText(entry.description)}`)
}

function incompleteNotice(): string {
  return 'Some skills could not be checked. Only confirmed skills are listed; a lower-priority definition of the same name may be selected when a preferred source is unavailable. Discovery will be retried on the next request.'
}

function renderCatalogMessage(entries: readonly CatalogEntry[], incomplete: boolean): string {
  return [
    '<system-reminder>',
    entries.length === 0
      ? 'No skills could be confirmed in this discovery attempt.'
      : 'A skill is a reusable set of task-specific instructions. The following skills are available in this session:',
    '',
    '<available_skills>',
    ...renderCatalogEntries(entries),
    '</available_skills>',
    '',
    ...(incomplete ? [incompleteNotice(), ''] : []),
    entries.length === 0
      ? 'Wait for an updated catalog before calling the `skill` tool. Do not infer skill instructions from an empty catalog.'
      : "If the user names a skill, or the task clearly matches a skill's description, call the `skill` tool with the exact skill name before taking task actions. Load all applicable skills, then follow their full instructions. This catalog contains summaries only; do not infer or follow a skill's instructions until it has been loaded.",
    'A user may also invoke a skill directly; its <skill_content> block then appears in this conversation. Follow it, and do not call the `skill` tool again for that skill.',
    '</system-reminder>',
  ].join('\n')
}

function renderCatalogUpdate(entries: readonly CatalogEntry[], incomplete: boolean): string {
  const availability =
    entries.length === 0
      ? [
          incomplete
            ? 'No skills could be confirmed in this discovery attempt. Do not use names from earlier skill catalogs.'
            : 'No skills are currently available through the `skill` tool. Do not use names from earlier skill catalogs.',
          'A user may still invoke a skill directly; its <skill_content> block then appears in this conversation. Follow it, and do not call the `skill` tool for it.',
        ]
      : [
          'Use only names in this replacement catalog. If the user names a listed skill, or the task clearly matches its description, call the `skill` tool with the exact name before acting.',
          'A user may also invoke a skill directly; its <skill_content> block then appears in this conversation. Follow it, and do not call the `skill` tool again for that skill.',
        ]
  return [
    '<system-reminder>',
    incomplete
      ? 'Skill discovery is incomplete. This catalog of currently available skills replaces every earlier available-skills list in this session:'
      : 'The available skill catalog changed. This complete catalog replaces every earlier available-skills list in this session:',
    '',
    '<available_skills>',
    ...renderCatalogEntries(entries),
    '</available_skills>',
    '',
    ...(incomplete ? [incompleteNotice(), ''] : []),
    ...availability,
    '</system-reminder>',
  ].join('\n')
}

function shadowedSeqSet(session: Session): Set<number> {
  const shadowed = new Set<number>()
  for (const evt of session.events) {
    if (evt.type === 'compaction/summary') {
      const seqs = (evt.data as { shadowedSeqs?: number[] }).shadowedSeqs
      if (Array.isArray(seqs)) {
        for (const s of seqs) shadowed.add(s)
      }
    }
  }
  return shadowed
}

function catalogHistory(session: Session): { visibleDigest?: string; published: boolean } {
  const shadowed = shadowedSeqSet(session)
  let published = false
  for (let i = session.events.length - 1; i >= 0; i--) {
    const evt = session.events[i]!
    if (evt.type !== 'skill/catalog') continue
    published = true
    if (!shadowed.has(evt.seq)) {
      return { visibleDigest: evt.data.digest, published }
    }
  }
  return { published }
}

function extractTextFromBlocks(content: unknown): string[] {
  if (typeof content === 'string') return [content]
  if (!Array.isArray(content)) return []
  const out: string[] = []
  for (const block of content) {
    if (typeof block === 'string') out.push(block)
    else if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      out.push(block.text)
    }
  }
  return out
}

function pendingSkillGesturesInTurn(session: Session): Array<{ name: string; messageSeq: number }> {
  const events = session.events
  let turnStartIdx = -1
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]!.type === 'turn/start') {
      turnStartIdx = i
      break
    }
  }
  if (turnStartIdx < 0) return []

  const alreadyProcessed = new Set<string>()
  for (let i = turnStartIdx + 1; i < events.length; i++) {
    const evt = events[i]!
    if (evt.type === 'skill/invoked' && evt.data.messageSeq !== undefined) {
      alreadyProcessed.add(`${evt.data.messageSeq}:${evt.data.name}`)
    }
  }

  const found: Array<{ name: string; messageSeq: number }> = []
  const seenInBatch = new Set<string>()

  for (let i = turnStartIdx + 1; i < events.length; i++) {
    const evt = events[i]!
    if (evt.type !== 'user/message' && evt.type !== 'steering/message') continue
    const texts = extractTextFromBlocks((evt.data as { content: unknown }).content)
    for (const text of texts) {
      for (const match of text.matchAll(SKILL_GESTURE)) {
        const name = match[2]
        if (!name) continue
        const key = `${evt.seq}:${name}`
        if (alreadyProcessed.has(key) || seenInBatch.has(name)) continue
        seenInBatch.add(name)
        found.push({ name, messageSeq: evt.seq })
      }
    }
  }

  return found
}

/**
 * 创建模型可见的 `skill` 按需加载工具（对标 @deepseek-ai/dsh-tool-skill）
 */
export function createSkillTool(ctx: Context, config: SkillToolConfig = {}): ToolDefinition<{ name: string }> {
  return {
    name: SKILL_TOOL_NAME,
    description:
      'Load the full instructions for a skill. Call it before acting on a task that names or clearly matches a skill in the session skill catalog.',
    parameters: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'The exact skill name from the available skills list.',
        },
      },
      required: ['name'],
    },
    async execute(args: { name: string }, exec?: ToolExecution): Promise<string> {
      const skillName = typeof args?.name === 'string' ? args.name.trim() : ''
      if (!isSkillName(skillName)) {
        throw new SkillError(`invalid skill name "${String(args?.name)}"`, 'SKILL_NOT_FOUND')
      }

      const skills = ctx.get('skills') as SkillRegistry | undefined
      if (!skills) {
        throw new Error('skill tool requires ctx.skills service')
      }

      const cwd = exec?.session?.header?.cwd || config.defaultCwd || process.cwd()
      const lookup = { cwd, signal: exec?.signal }

      const summary = (await skills.list(lookup)).find((s) => s.name === skillName)
      if (!summary) {
        throw new SkillError(`skill "${skillName}" is unknown or no longer available`, 'SKILL_NOT_FOUND')
      }
      if (!isModelInvocable(summary)) {
        throw new SkillError(`skill "${skillName}" is not available for model invocation`, 'SKILL_NOT_MODEL_INVOCABLE')
      }

      const definition = await skills.get(skillName, lookup)
      if (!definition) {
        throw new SkillError(`skill "${skillName}" is unknown or no longer available`, 'SKILL_NOT_FOUND')
      }
      if (!isModelInvocable(definition)) {
        throw new SkillError(`skill "${skillName}" is not available for model invocation`, 'SKILL_NOT_MODEL_INVOCABLE')
      }

      return renderSkillContent(definition)
    },
  }
}

/**
 * 挂载 `agent/pre-step` 渐进式技能目录注入与 `/skill-name` 用户手势解析
 */
export function registerSkillPreStepHook(ctx: Context, config: SkillToolConfig = {}): () => void {
  const maxDescLength = Math.max(3, config.catalogDescriptionMaxLength ?? DEFAULT_CATALOG_DESCRIPTION_MAX_LENGTH)

  return ctx.on('agent/pre-step', async (agent, _turn, _step, signal) => {
    signal?.throwIfAborted()
    const skills = ctx.get('skills') as SkillRegistry | undefined
    if (!skills) return

    const session = agent.session
    const cwd = session.header.cwd || config.defaultCwd || process.cwd()
    const lookup = { cwd, signal }

    // 1. 发布或刷新模型可见的精简技能目录（仅暴露 modelInvocable 技能的 name + description）
    const toolRegistered = Boolean(ctx.tools.get(SKILL_TOOL_NAME))
    const snapshot = toolRegistered
      ? await skills.snapshot(lookup)
      : { skills: [], complete: true }
    signal?.throwIfAborted()

    const modelSkills = snapshot.skills.filter(isModelInvocable)
    const entries = catalogEntriesOf(modelSkills, maxDescLength)
    const incomplete = !snapshot.complete
    const digest = digestCatalog(entries, incomplete)
    const history = catalogHistory(session)

    if (history.visibleDigest !== digest) {
      if (history.published || modelSkills.length > 0 || incomplete) {
        const content = history.published
          ? renderCatalogUpdate(entries, incomplete)
          : renderCatalogMessage(entries, incomplete)
        session.append('skill/catalog', {
          digest,
          ...(history.published ? { update: true as const } : {}),
          ...(incomplete ? { incomplete: true as const } : {}),
          entries,
          content,
        })
      }
    }

    // 2. 扫描当前轮中用户显式键入的 `/skill-name` 手势并注入完整技能指令
    const gestures = pendingSkillGesturesInTurn(session)
    for (const gesture of gestures) {
      signal?.throwIfAborted()
      const skill = await skills.get(gesture.name, lookup)
      signal?.throwIfAborted()
      if (!skill || !isUserInvocable(skill)) continue

      session.append('skill/invoked', {
        name: skill.name,
        content: renderSkillContent(skill),
        source: 'user-command',
        messageSeq: gesture.messageSeq,
      })
    }
  })
}
