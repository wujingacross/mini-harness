import type { ToolSchema } from '../system-prompt/index.js'

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/

function renderKey(name: string): string {
  return IDENTIFIER.test(name) ? name : JSON.stringify(name)
}

function pad(indent: number): string {
  return '  '.repeat(indent)
}

function docLine(description: unknown, indent: number): string[] {
  if (typeof description !== 'string' || description.trim().length === 0) return []
  const collapsed = description.replace(/\s+/g, ' ').trim().replaceAll('*/', String.raw`*\/`)
  return [`${pad(indent)}/** ${collapsed} */`]
}

/**
 * 将工具 JSON Schema 确定性投影为可读的 TypeScript 类型字面量，供模型在 `run_code` 中编写类型安全代码
 */
export function jsonSchemaToTs(schema: unknown, indent = 0): string {
  if (!schema || typeof schema !== 'object') return 'unknown'
  const node = schema as Record<string, any>

  if (Object.hasOwn(node, 'const')) {
    return JSON.stringify(node.const)
  }
  if (Array.isArray(node.enum) && node.enum.length > 0) {
    return node.enum.map((v: unknown) => JSON.stringify(v)).join(' | ')
  }
  if (Array.isArray(node.oneOf) && node.oneOf.length > 0) {
    return node.oneOf.map((child: unknown) => jsonSchemaToTs(child, indent)).join(' | ')
  }

  const t = node.type
  if (t === 'string' || t === 'boolean' || t === 'null') return t
  if (t === 'number' || t === 'integer') return 'number'

  if (t === 'array') {
    const itemType = node.items ? jsonSchemaToTs(node.items, indent) : 'JsonValue'
    return itemType.includes('|') || itemType.includes('&') ? `(${itemType})[]` : `${itemType}[]`
  }

  if (t === 'object' || node.properties) {
    const props = node.properties as Record<string, unknown> | undefined
    const required = new Set<string>(Array.isArray(node.required) ? node.required : [])
    const entries = props ? Object.entries(props) : []
    if (entries.length === 0) {
      return node.additionalProperties === false ? 'Record<string, never>' : 'Record<string, JsonValue>'
    }
    const lines: string[] = ['{']
    for (const [key, propSchema] of entries) {
      const desc =
        propSchema && typeof propSchema === 'object'
          ? (propSchema as Record<string, unknown>).description
          : undefined
      lines.push(...docLine(desc, indent + 1))
      const propTs = jsonSchemaToTs(propSchema, indent + 1)
      lines.push(`${pad(indent + 1)}${renderKey(key)}${required.has(key) ? '' : '?'}: ${propTs};`)
    }
    lines.push(`${pad(indent)}}`)
    return lines.join('\n')
  }

  return 'JsonValue'
}

/**
 * 为当前可用工具集确定性生成 `tools:sdk` TypeScript 声明文本（对标 dsh-tool-registry-ptc `renderToolsSdk`）：
 * 按字典序排序保证相同工具集下提示词文本逐字节稳定，最大化命中模型 KV-Cache。
 */
export function renderToolsSdk(schemas: readonly ToolSchema[]): string {
  const sorted = [...schemas].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  const argsMembers: string[] = []
  const outputMembers: string[] = []

  for (const schema of sorted) {
    argsMembers.push(...docLine(schema.description, 1))
    argsMembers.push(`${pad(1)}${renderKey(schema.name)}: ${jsonSchemaToTs(schema.parameters, 1)};`)
    outputMembers.push(`${pad(1)}${renderKey(schema.name)}: string;`)
  }

  const argsMap = `interface ToolArgsMap {${argsMembers.length > 0 ? `\n${argsMembers.join('\n')}\n` : ''}}`
  const outputMap = `interface ToolOutputMap {${outputMembers.length > 0 ? `\n${outputMembers.join('\n')}\n` : ''}}`

  const declarations = [
    'declare function inspect(...values: unknown[]): void;',
    argsMap,
    outputMap,
    'type ToolName = keyof ToolOutputMap;',
    [
      'declare class ToolCallError extends Error {',
      '  readonly name: "ToolCallError";',
      '  readonly toolName: ToolName;',
      '}',
    ].join('\n'),
    [
      'declare const tools: {',
      '  [K in ToolName]: (args: ToolArgsMap[K]) => Promise<ToolOutputMap[K]>;',
      '};',
    ].join('\n'),
  ].join('\n\n')

  const jsonValue =
    'type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };'

  return `## Writing code for run_code

\`run_code\` takes two required arguments: \`code\`, the body of an async TypeScript function (erasable syntax only — no \`enum\` or namespaces; top-level \`await\` and \`return\` work; types are stripped before execution), and \`description\`, a short 5-10 word summary of what the program does.

Inside the program:
- Call tools as \`await tools.name(args)\` — quoted access for exotic names: \`await tools["my-tool"](args)\`. Every call returns the tool's output string; tool arguments must be lossless JSON.
- A FAILED tool call rejects with \`ToolCallError\`, whose \`toolName\` identifies the failed tool and whose \`message\` is human-readable — use \`try/catch\` to inspect or recover.
- Independent read-only calls MAY overlap via \`Promise.all(...)\` (concurrency-safe calls run in parallel; mutating/exclusive calls run serialized in submission order).
- Show selected results explicitly with \`inspect(...values)\` or \`console.log(...)\`; intermediate un-inspected values stay out of the conversation context.

Program-only SDK bindings:

\`\`\`ts
${jsonValue}

${declarations}
\`\`\``
}
