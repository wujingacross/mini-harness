import { access, readdir, readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { Context } from 'cordis'
import {
  BUNDLED_SKILL_RANK,
  isSkillName,
  SkillError,
  type SkillCandidate,
  type SkillDefinition,
  type SkillInvocationPolicy,
  type SkillLookupOptions,
  type SkillProvider,
  type SkillProviderObservation,
  type SkillSource,
} from './types.js'

const PROJECT_DSH_RANK = 100
const PROJECT_AGENTS_RANK = 200
const CUSTOM_RANK = 300
const USER_DSH_RANK = 400
const USER_AGENTS_RANK = 500

export interface FilesystemSkillConfig {
  providerName?: string
  includeDefaultRoots?: boolean
  dshHome?: string
  agentsHome?: string
  customSkillDirs?: string[]
  bundledSkillDir?: string
}

interface SkillRoot {
  path: string
  source: SkillSource
  rank: number
  skipSystem?: boolean
}

interface LocalLocator {
  path: string
  directory: string
}

interface ParsedSkill {
  name: string
  description: string
  whenToUse?: string
  invocation: SkillInvocationPolicy
  metadata?: Record<string, unknown>
  path: string
  content: string
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p)
    return true
  } catch {
    return false
  }
}

async function findProjectRoot(cwd: string): Promise<string> {
  let current = resolve(cwd)
  while (true) {
    if (await pathExists(join(current, '.git'))) {
      return current
    }
    const parent = dirname(current)
    if (parent === current) return resolve(cwd)
    current = parent
  }
}

function unquoteScalar(raw: string): string {
  const trimmed = raw.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    const inner = trimmed.slice(1, -1)
    if (trimmed.startsWith('"')) {
      return inner.replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\')
    }
    return inner.replace(/''/g, "'")
  }
  return trimmed
}

function parseScalar(raw: string): unknown {
  const trimmed = raw.trim()
  if (trimmed === 'true') return true
  if (trimmed === 'false') return false
  if (trimmed === 'null' || trimmed === '~') return null
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed)
  return unquoteScalar(trimmed)
}

/**
 * 轻量零依赖 YAML Frontmatter 解析器：
 * 解析顶部 `---` 块中的键值、引号字符串、多行折叠块（`|`/`>`）以及一级 `metadata:` 子对象。
 */
export function parseFrontmatter(raw: string): { data: Record<string, unknown>; body: string } | undefined {
  const normalized = raw.replace(/\r\n/g, '\n')
  if (!normalized.startsWith('---\n')) return undefined
  const closeIdx = normalized.indexOf('\n---', 4)
  if (closeIdx < 0) return undefined

  const afterClose = closeIdx + 4
  if (afterClose < normalized.length && normalized[afterClose] !== '\n') {
    return undefined
  }

  const yamlBlock = normalized.slice(4, closeIdx)
  const body = afterClose < normalized.length ? normalized.slice(afterClose + 1) : ''

  const data: Record<string, unknown> = {}
  const lines = yamlBlock.split('\n')

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (!line.trim() || line.trim().startsWith('#')) continue

    const kvMatch = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
    if (!kvMatch) continue

    const key = kvMatch[1]!
    const rest = kvMatch[2] ?? ''

    // 多行块标量 (`|` 或 `>`)
    if (rest === '|' || rest === '>' || rest === '|-' || rest === '>-') {
      const folded = rest.startsWith('>')
      const blockLines: string[] = []
      let baseIndent: number | undefined
      while (i + 1 < lines.length) {
        const nextLine = lines[i + 1]!
        if (!nextLine.trim()) {
          blockLines.push('')
          i++
          continue
        }
        const indentMatch = /^( +)/.exec(nextLine)
        if (!indentMatch) break
        if (baseIndent === undefined) baseIndent = indentMatch[1]!.length
        if (indentMatch[1]!.length < baseIndent) break
        blockLines.push(nextLine.slice(baseIndent))
        i++
      }
      data[key] = (folded ? blockLines.join(' ') : blockLines.join('\n')).trim()
      continue
    }

    // 嵌套一级 map（例如 metadata:）
    if (rest === '') {
      const nested: Record<string, unknown> = {}
      let foundNested = false
      while (i + 1 < lines.length) {
        const nextLine = lines[i + 1]!
        if (!nextLine.trim()) {
          i++
          continue
        }
        const nestedMatch = /^ {2,}([A-Za-z0-9_-]+):\s*(.*)$/.exec(nextLine)
        if (!nestedMatch) break
        foundNested = true
        nested[nestedMatch[1]!] = parseScalar(nestedMatch[2] ?? '')
        i++
      }
      data[key] = foundNested ? nested : ''
      continue
    }

    data[key] = parseScalar(rest)
  }

  return { data, body }
}

function parseBool(data: Record<string, unknown>, key: string): boolean | undefined {
  if (!Object.prototype.hasOwnProperty.call(data, key)) return undefined
  const val = data[key]
  if (typeof val === 'boolean') return val
  if (val === 1 || val === '1') return true
  if (val === 0 || val === '0') return false
  if (typeof val === 'string') {
    const low = val.toLowerCase()
    if (low === 'true' || low === 'yes' || low === 'on') return true
    if (low === 'false' || low === 'no' || low === 'off') return false
  }
  throw new TypeError(`frontmatter field "${key}" must be a boolean`)
}

function parseInvocationPolicy(data: Record<string, unknown>): SkillInvocationPolicy {
  const legacyPairs: Array<[string, string]> = [
    ['disableModelInvocation', 'disable-model-invocation'],
    ['modelInvocable', 'disable-model-invocation'],
    ['userInvocable', 'user-invocable'],
  ]
  for (const [legacy, canonical] of legacyPairs) {
    if (Object.prototype.hasOwnProperty.call(data, legacy)) {
      throw new Error(`frontmatter field "${legacy}" is unsupported; use "${canonical}"`)
    }
  }
  const disableModel = parseBool(data, 'disable-model-invocation')
  const userInvocable = parseBool(data, 'user-invocable')
  return {
    modelInvocable: disableModel !== true,
    userInvocable: userInvocable !== false,
  }
}

async function parseSkillFile(
  filePath: string,
  ctx: Context,
  signal?: AbortSignal,
): Promise<ParsedSkill | undefined> {
  signal?.throwIfAborted()
  let resolvedPath: string
  let rawText: string
  try {
    resolvedPath = await realpath(filePath)
    rawText = await readFile(resolvedPath, { encoding: 'utf8', signal })
  } catch (err: any) {
    if (signal?.aborted) throw err
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return undefined
    throw new SkillError(`failed to read skill file ${filePath}: ${String(err)}`, 'SKILL_READ_FAILED', { cause: err })
  }

  const parsed = parseFrontmatter(rawText)
  if (!parsed) {
    ctx.logger?.warn?.(`skill file ${filePath} ignored: missing or invalid YAML frontmatter`)
    return undefined
  }

  const name = typeof parsed.data.name === 'string' && parsed.data.name.length > 0 ? parsed.data.name : undefined
  const description =
    typeof parsed.data.description === 'string' && parsed.data.description.length > 0
      ? parsed.data.description
      : undefined
  if (!name || !description) {
    ctx.logger?.warn?.(`skill file ${filePath} ignored: frontmatter requires name and description`)
    return undefined
  }
  if (!isSkillName(name)) {
    ctx.logger?.warn?.(`skill file ${filePath} ignored: invalid skill name "${name}"`)
    return undefined
  }

  let invocation: SkillInvocationPolicy
  try {
    invocation = parseInvocationPolicy(parsed.data)
  } catch (err) {
    ctx.logger?.warn?.(`skill file ${filePath} ignored: ${String(err)}`)
    return undefined
  }

  const whenToUseRaw = parsed.data['when-to-use'] ?? parsed.data.whenToUse
  const whenToUse = typeof whenToUseRaw === 'string' && whenToUseRaw.length > 0 ? whenToUseRaw : undefined
  const metadata =
    typeof parsed.data.metadata === 'object' && parsed.data.metadata !== null && !Array.isArray(parsed.data.metadata)
      ? (parsed.data.metadata as Record<string, unknown>)
      : undefined

  return {
    name,
    description,
    whenToUse,
    invocation,
    metadata,
    path: resolvedPath,
    content: parsed.body.trim(),
  }
}

/**
 * 本地文件系统 SkillProvider（对标 @deepseek-ai/dsh-skill-filesystem）
 * 扫描优先级（由高到低）：
 * 1. <projectRoot>/.dsh/skills (100)
 * 2. <projectRoot>/.agents/skills (200)
 * 3. customSkillDirs (300)
 * 4. <dshHome>/skills (400)
 * 5. <agentsHome>/skills (500)
 * 6. bundledSkillDir (600)
 */
export class FileSystemSkillProvider implements SkillProvider {
  readonly name: string
  private readonly includeDefaultRoots: boolean
  private readonly dshHome: string
  private readonly agentsHome: string
  private readonly customSkillDirs: string[]
  private readonly bundledSkillDir?: string

  constructor(
    private readonly ctx: Context,
    config: FilesystemSkillConfig = {},
  ) {
    this.name = config.providerName ?? 'filesystem'
    this.includeDefaultRoots = config.includeDefaultRoots ?? true
    this.dshHome = resolve(config.dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh'))
    this.agentsHome = resolve(config.agentsHome ?? process.env.DSH_AGENTS_HOME ?? join(homedir(), '.agents'))
    this.customSkillDirs = (config.customSkillDirs ?? []).map((d) => resolve(d))
    const bundled = config.bundledSkillDir ?? (this.includeDefaultRoots ? process.env.DSH_BUNDLED_SKILL_DIR : undefined)
    this.bundledSkillDir = bundled ? resolve(bundled) : undefined
  }

  async list(options: SkillLookupOptions): Promise<SkillCandidate[] | SkillProviderObservation> {
    const roots = await this.roots(options.cwd)
    const candidates: SkillCandidate[] = []
    let complete = true

    for (const root of roots) {
      options.signal?.throwIfAborted()
      try {
        const discovered = await this.discoverRoot(root, options.signal)
        candidates.push(...discovered)
      } catch (err) {
        if (options.signal?.aborted) throw err
        complete = false
        this.ctx.logger?.warn?.(`skill root "${root.path}" skipped: ${String(err)}`)
      }
    }

    return complete ? candidates : { candidates, complete }
  }

  async get(candidate: SkillCandidate, options: SkillLookupOptions): Promise<SkillDefinition | undefined> {
    const locator = candidate.locator as LocalLocator
    const parsed = await parseSkillFile(locator.path, this.ctx, options.signal)
    if (!parsed) return undefined

    return {
      name: parsed.name,
      description: parsed.description,
      ...(parsed.whenToUse !== undefined ? { whenToUse: parsed.whenToUse } : {}),
      invocation: parsed.invocation,
      source: candidate.source,
      provider: this.name,
      resourceBase: { kind: 'directory', path: locator.directory },
      path: parsed.path,
      ...(parsed.metadata !== undefined ? { metadata: parsed.metadata } : {}),
      content: parsed.content,
    }
  }

  private async roots(cwd: string | undefined): Promise<SkillRoot[]> {
    const roots: SkillRoot[] = []
    if (this.includeDefaultRoots && cwd !== undefined) {
      const projectRoot = await findProjectRoot(cwd)
      roots.push(
        { path: join(projectRoot, '.dsh/skills'), source: 'project-dsh', rank: PROJECT_DSH_RANK },
        { path: join(projectRoot, '.agents/skills'), source: 'project-agents', rank: PROJECT_AGENTS_RANK },
      )
    }
    roots.push(...this.customSkillDirs.map((p) => ({ path: p, source: 'custom' as const, rank: CUSTOM_RANK })))
    if (this.includeDefaultRoots) {
      roots.push(
        { path: join(this.dshHome, 'skills'), source: 'user-dsh', rank: USER_DSH_RANK, skipSystem: true },
        { path: join(this.agentsHome, 'skills'), source: 'user-agents', rank: USER_AGENTS_RANK },
      )
    }
    if (this.bundledSkillDir) {
      roots.push({ path: this.bundledSkillDir, source: 'bundled', rank: BUNDLED_SKILL_RANK })
    }
    return roots
  }

  private async discoverRoot(root: SkillRoot, signal?: AbortSignal): Promise<SkillCandidate[]> {
    let entries
    try {
      entries = await readdir(root.path, { withFileTypes: true, encoding: 'utf8' })
    } catch (err: any) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return []
      throw err
    }

    const candidates: SkillCandidate[] = []
    entries.sort((a, b) => a.name.localeCompare(b.name))

    for (const entry of entries) {
      signal?.throwIfAborted()
      if (root.skipSystem && entry.name === '.system') continue

      const fullPath = join(root.path, entry.name)
      let isDir = entry.isDirectory()
      let isFile = entry.isFile()

      if (entry.isSymbolicLink()) {
        try {
          const info = await stat(fullPath)
          isDir = info.isDirectory()
          isFile = info.isFile()
        } catch {
          continue
        }
      }

      const locator: LocalLocator | undefined = isDir
        ? { path: join(fullPath, 'SKILL.md'), directory: fullPath }
        : isFile && entry.name.endsWith('.md')
          ? { path: fullPath, directory: root.path }
          : undefined

      if (!locator) continue

      const parsed = await parseSkillFile(locator.path, this.ctx, signal)
      if (!parsed) continue

      candidates.push({
        name: parsed.name,
        description: parsed.description,
        ...(parsed.whenToUse !== undefined ? { whenToUse: parsed.whenToUse } : {}),
        invocation: parsed.invocation,
        provider: this.name,
        source: root.source,
        rank: root.rank,
        locator,
        resourceBase: { kind: 'directory', path: locator.directory },
        path: parsed.path,
        ...(parsed.metadata !== undefined ? { metadata: parsed.metadata } : {}),
      })
    }

    return candidates
  }
}

export function registerFilesystemSkillProvider(ctx: Context, config: FilesystemSkillConfig = {}): () => void {
  const skills = ctx.get('skills')
  if (!skills) {
    throw new Error('registerFilesystemSkillProvider requires ctx.skills service')
  }
  return skills.registerProvider(() => new FileSystemSkillProvider(ctx, config))
}
