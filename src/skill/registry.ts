import { Context, Service } from 'cordis'
import {
  isSkillName,
  SkillError,
  type SkillCandidate,
  type SkillCatalogSnapshot,
  type SkillDefinition,
  type SkillLookupOptions,
  type SkillProvider,
  type SkillProviderControl,
  type SkillProviderObservation,
  type SkillRegistration,
  type SkillRegistryConfig,
  type SkillSummary,
} from './types.js'

const DEFAULT_COLLECT_CACHE_ENTRIES = 128
const MAX_COLLECT_ATTEMPTS = 2
const RUNTIME_PROVIDER = 'runtime'
const RUNTIME_RANK = 250

declare module 'cordis' {
  interface Context {
    skills: SkillRegistry
  }

  interface Events {
    'skills/change'(): void
  }
}

interface RegisteredProvider {
  provider: SkillProvider
  order: number
}

interface IndexedCandidate {
  candidate: SkillCandidate
  provider: SkillProvider
  providerOrder: number
  localOrder: number
}

interface CollectResult {
  entries: Map<string, IndexedCandidate>
  cacheable: boolean
}

const RUNTIME_SKILL_PROVIDER: SkillProvider = {
  name: RUNTIME_PROVIDER,
  list() {
    return Promise.resolve([])
  },
  get(candidate) {
    return Promise.resolve(candidate.locator as SkillDefinition)
  },
}

function runtimeCandidate(skill: SkillDefinition): SkillCandidate {
  return {
    name: skill.name,
    description: skill.description,
    ...(skill.whenToUse !== undefined ? { whenToUse: skill.whenToUse } : {}),
    invocation: skill.invocation,
    source: skill.source,
    provider: skill.provider,
    ...(skill.resourceBase !== undefined ? { resourceBase: skill.resourceBase } : {}),
    rank: RUNTIME_RANK,
    locator: skill,
    ...(skill.path !== undefined ? { path: skill.path } : {}),
    ...(skill.metadata !== undefined ? { metadata: skill.metadata } : {}),
  }
}

function toSummary(skill: SkillDefinition | SkillCandidate): SkillSummary {
  const { name, description, whenToUse, invocation, source, provider, resourceBase } = skill
  return {
    name,
    ...(skill.path === undefined ? {} : { path: skill.path }),
    description,
    ...(whenToUse !== undefined ? { whenToUse } : {}),
    invocation,
    source,
    provider,
    ...(resourceBase !== undefined ? { resourceBase } : {}),
  }
}

function validateInvocation(invocation: unknown, subject: string): void {
  if (invocation === undefined) return
  if (typeof invocation !== 'object' || invocation === null || Array.isArray(invocation)) {
    throw new SkillError(`${subject} with a non-object invocation policy`, 'SKILL_INVALID_DEFINITION')
  }
  const policy = invocation as Record<string, unknown>
  if (typeof policy.modelInvocable !== 'boolean') {
    throw new SkillError(`${subject} with a non-boolean invocation.modelInvocable`, 'SKILL_INVALID_DEFINITION')
  }
  if (typeof policy.userInvocable !== 'boolean') {
    throw new SkillError(`${subject} with a non-boolean invocation.userInvocable`, 'SKILL_INVALID_DEFINITION')
  }
}

function validateCandidate(candidate: SkillCandidate, providerName: string): void {
  if (typeof candidate.name !== 'string' || !isSkillName(candidate.name)) {
    throw new SkillError(
      `skill provider "${providerName}" returned invalid skill name "${String(candidate.name)}"`,
      'SKILL_INVALID_DEFINITION',
    )
  }
  if (typeof candidate.description !== 'string' || candidate.description.length === 0) {
    throw new SkillError(
      `skill provider "${providerName}" returned skill "${candidate.name}" without a valid description`,
      'SKILL_INVALID_DEFINITION',
    )
  }
  validateInvocation(candidate.invocation, `skill provider "${providerName}" returned skill "${candidate.name}"`)
  if (typeof candidate.rank !== 'number' || !Number.isFinite(candidate.rank)) {
    throw new SkillError(
      `skill provider "${providerName}" returned skill "${candidate.name}" with an invalid rank`,
      'SKILL_INVALID_DEFINITION',
    )
  }
  if (candidate.provider !== providerName) {
    throw new SkillError(
      `skill provider "${providerName}" returned skill "${candidate.name}" for provider "${candidate.provider}"`,
      'SKILL_INVALID_DEFINITION',
    )
  }
}

function validateRuntimeSkill(skill: SkillRegistration): void {
  if (!isSkillName(skill.name)) {
    throw new SkillError(`invalid skill name "${skill.name}"`, 'SKILL_INVALID_DEFINITION')
  }
  if (typeof skill.description !== 'string' || skill.description.length === 0) {
    throw new SkillError(`skill "${skill.name}" requires a description`, 'SKILL_INVALID_DEFINITION')
  }
  validateInvocation(skill.invocation, `runtime skill "${skill.name}"`)
}

function validateDefinition(skill: SkillDefinition): void {
  if (typeof skill.name !== 'string' || !isSkillName(skill.name)) {
    throw new SkillError(`loaded skill has invalid name "${String(skill.name)}"`, 'SKILL_INVALID_DEFINITION')
  }
  if (typeof skill.description !== 'string' || skill.description.length === 0) {
    throw new SkillError(`loaded skill "${skill.name}" requires a description`, 'SKILL_INVALID_DEFINITION')
  }
  validateInvocation(skill.invocation, `loaded skill "${skill.name}"`)
  if (typeof skill.content !== 'string') {
    throw new SkillError(`loaded skill "${skill.name}" content must be a string`, 'SKILL_INVALID_DEFINITION')
  }
}

function normalizeProviderObservation(output: unknown, providerName: string): SkillProviderObservation {
  if (Array.isArray(output)) {
    return { candidates: output as readonly SkillCandidate[], complete: true }
  }
  if (output === null || typeof output !== 'object') {
    throw new SkillError(
      `skill provider "${providerName}" list() must return an array or { candidates, complete } observation`,
      'SKILL_INVALID_DEFINITION',
    )
  }
  const obs = output as Partial<SkillProviderObservation>
  if (!Array.isArray(obs.candidates) || typeof obs.complete !== 'boolean') {
    throw new SkillError(
      `skill provider "${providerName}" list() must return an array or { candidates, complete } observation`,
      'SKILL_INVALID_DEFINITION',
    )
  }
  return obs as SkillProviderObservation
}

/**
 * SkillRegistry (ctx.skills) — 对标官方 @deepseek-ai/dsh-skill
 * 职责：聚合多个 SkillProvider 与运行时技能注册，按 rank 优先级合并去重并按需加载正文。
 */
export class SkillRegistry extends Service {
  private readonly collectCacheMaxEntries: number
  private readonly providers = new Map<string, RegisteredProvider>()
  private readonly runtimeSkills = new Map<string, SkillDefinition>()
  private readonly collectCache = new Map<string, Map<string, IndexedCandidate>>()
  private revision = 0
  private nextProviderOrder = 0

  constructor(ctx: Context, config: SkillRegistryConfig = {}) {
    super(ctx, 'skills')
    this.collectCacheMaxEntries = config.collectCacheMaxEntries ?? DEFAULT_COLLECT_CACHE_ENTRIES
  }

  registerProvider(create: (control: SkillProviderControl) => SkillProvider): () => void {
    const lifecycle = new AbortController()
    let provider!: SkillProvider

    const control: SkillProviderControl = {
      signal: lifecycle.signal,
      invalidate: () => {
        if (this.providers.get(provider.name)?.provider === provider) {
          this.invalidateCache()
        }
      },
    }

    try {
      provider = create(control)
      const name = provider.name
      if (!name || name === RUNTIME_PROVIDER) {
        throw new Error(`invalid or reserved skill provider name "${String(name)}"`)
      }
      if (this.providers.has(name)) {
        throw new Error(`a skill provider named "${name}" is already registered`)
      }

      const order = this.nextProviderOrder++
      this.providers.set(name, { provider, order })
      this.invalidateCache()

      return () => {
        if (this.providers.get(name)?.provider === provider) {
          this.providers.delete(name)
          this.invalidateCache()
        }
        lifecycle.abort(new Error(`skill provider "${name}" disposed`))
      }
    } catch (err) {
      lifecycle.abort(err)
      throw err
    }
  }

  register(skill: SkillRegistration): () => void {
    validateRuntimeSkill(skill)
    if (this.runtimeSkills.has(skill.name)) {
      this.ctx.logger?.warn?.(`runtime skill "${skill.name}" ignored because it is already registered`)
      return () => {}
    }

    const definition: SkillDefinition = {
      ...skill,
      invocation: skill.invocation ?? { modelInvocable: true, userInvocable: true },
      provider: skill.provider ?? RUNTIME_PROVIDER,
    }

    this.runtimeSkills.set(definition.name, definition)
    this.invalidateCache()

    return () => {
      if (this.runtimeSkills.get(definition.name) === definition) {
        this.runtimeSkills.delete(definition.name)
        this.invalidateCache()
      }
    }
  }

  invalidateCache(): void {
    this.revision += 1
    this.collectCache.clear()
    this.ctx.emit('skills/change')
  }

  async list(options: SkillLookupOptions = {}): Promise<SkillSummary[]> {
    return (await this.snapshot(options)).skills
  }

  async snapshot(options: SkillLookupOptions = {}): Promise<SkillCatalogSnapshot> {
    const collected = await this.collect(options)
    return {
      skills: [...collected.entries.values()]
        .map((entry) => toSummary(entry.candidate))
        .sort((a, b) => a.name.localeCompare(b.name)),
      complete: collected.cacheable,
    }
  }

  async get(name: string, options: SkillLookupOptions = {}): Promise<SkillDefinition | undefined> {
    if (!isSkillName(name)) return undefined
    const collected = await this.collect(options)
    options.signal?.throwIfAborted()

    const match = collected.entries.get(name)
    if (!match) return undefined

    const definition = await match.provider.get(match.candidate, options)
    options.signal?.throwIfAborted()
    if (!definition) return undefined

    validateDefinition(definition)
    if (definition.name !== match.candidate.name) {
      this.invalidateCache()
      return undefined
    }
    return definition
  }

  private async collect(options: SkillLookupOptions): Promise<CollectResult> {
    options.signal?.throwIfAborted()
    let attempt = 1

    while (true) {
      const revision = this.revision
      const key = JSON.stringify({ cwd: options.cwd ?? null, revision })
      const cached = this.collectCache.get(key)
      if (cached) {
        return { entries: cached, cacheable: true }
      }

      const result = await this.collectFresh(options)
      options.signal?.throwIfAborted()

      if (revision !== this.revision) {
        if (attempt < MAX_COLLECT_ATTEMPTS) {
          attempt += 1
          continue
        }
        return { entries: result.entries, cacheable: false }
      }

      if (result.cacheable) {
        this.collectCache.set(key, result.entries)
        if (this.collectCache.size > this.collectCacheMaxEntries) {
          const oldest = this.collectCache.keys().next()
          if (!oldest.done) {
            this.collectCache.delete(oldest.value)
          }
        }
      }

      return result
    }
  }

  private async collectFresh(options: SkillLookupOptions): Promise<CollectResult> {
    const raw: IndexedCandidate[] = []
    let cacheable = true
    let runtimeOrder = 0

    for (const skill of [...this.runtimeSkills.values()].sort((a, b) => a.name.localeCompare(b.name))) {
      raw.push({
        candidate: runtimeCandidate(skill),
        provider: RUNTIME_SKILL_PROVIDER,
        providerOrder: -1,
        localOrder: runtimeOrder++,
      })
    }

    for (const { provider, order } of this.providers.values()) {
      let output: unknown
      try {
        output = await provider.list(options)
      } catch (err) {
        if (options.signal?.aborted) throw err
        cacheable = false
        this.ctx.logger?.warn?.(`skill provider "${provider.name}" skipped: ${String(err)}`)
        continue
      }

      const observation = normalizeProviderObservation(output, provider.name)
      if (!observation.complete) cacheable = false

      let localOrder = 0
      for (const candidate of observation.candidates) {
        validateCandidate(candidate, provider.name)
        raw.push({
          candidate,
          provider,
          providerOrder: order,
          localOrder: localOrder++,
        })
      }
    }

    // 排序规则：rank 越小优先级越高 -> providerOrder 越小越优先 -> localOrder
    raw.sort((a, b) => {
      if (a.candidate.rank !== b.candidate.rank) return a.candidate.rank - b.candidate.rank
      if (a.providerOrder !== b.providerOrder) return a.providerOrder - b.providerOrder
      return a.localOrder - b.localOrder
    })

    const merged = new Map<string, IndexedCandidate>()
    for (const entry of raw) {
      if (!merged.has(entry.candidate.name)) {
        merged.set(entry.candidate.name, entry)
      }
    }

    return { entries: merged, cacheable }
  }
}

export default SkillRegistry
