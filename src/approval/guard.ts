import type { Context } from 'cordis'
import type { ApprovalConfig } from './types.js'

export const DEFAULT_HIGH_RISK_BASH_PATTERNS: readonly RegExp[] = [
  /\brm\s+(-[a-zA-Z]*[rf][a-zA-Z]*\s+|\s*--recursive|\s*--force)/,
  /\bgit\s+push\s+.*(--force|-f\b)/,
  /\bgit\s+reset\s+--hard\b/,
  /\bgit\s+clean\s+-[a-zA-Z]*f/,
  /\bchmod\s+(-R\s+)?777\b/,
  /\bsudo\s+/,
  /\b(mkfs|dd\s+if=|shutdown|reboot)\b/,
  /\b(kill\s+-9|killall|pkill)\b/,
  /\b(curl|wget)\b.*\|\s*(sh|bash|zsh)\b/,
]

export interface RiskAssessment {
  highRisk: boolean
  reason?: string
  argumentsSummary?: string
}

/**
 * 判断某次工具调用是否触发高危操作审批
 */
export function assessToolRisk(
  name: string,
  args: Record<string, unknown>,
  config: ApprovalConfig = {},
): RiskAssessment {
  const guardedSet = new Set(config.guardedTools ?? [])
  if (guardedSet.has(name)) {
    return {
      highRisk: true,
      reason: `工具 "${name}" 已被配置为受控操作，执行前需要人工审批确认。`,
      argumentsSummary: summarizeArgs(name, args),
    }
  }

  if (name === 'bash') {
    const cmd = String(args.command ?? args.CommandLine ?? '').trim()
    const patterns = [
      ...DEFAULT_HIGH_RISK_BASH_PATTERNS,
      ...(config.highRiskBashPatterns ?? []),
    ]
    for (const pattern of patterns) {
      if (pattern.test(cmd)) {
        return {
          highRisk: true,
          reason: `检测到潜在破坏性或高危 Shell 命令，需要人工审批后才可执行。`,
          argumentsSummary: cmd.slice(0, 240),
        }
      }
    }
  }

  return { highRisk: false }
}

function summarizeArgs(name: string, args: Record<string, unknown>): string {
  if (name === 'bash') {
    return String(args.command ?? args.CommandLine ?? '').slice(0, 240)
  }
  const path = args.path ?? args.TargetFile ?? args.AbsolutePath
  if (typeof path === 'string' && path.trim()) {
    return path
  }
  try {
    return JSON.stringify(args).slice(0, 240)
  } catch {
    return ''
  }
}

/**
 * 在 tools/pre-execute waterfall 中植入高危工具审批守卫（fail-closed）
 * 对标 @deepseek-ai/dsh-tools PreToolDecision { kind: 'ask' | 'allow' }
 */
export function registerApprovalToolGuard(ctx: Context, config: ApprovalConfig = {}): () => void {
  return ctx.on('tools/pre-execute', async (exec, next) => {
    const decision = await next()
    if (decision.kind !== 'allow' || !exec.session) {
      return decision
    }

    const assessment = assessToolRisk(exec.name, exec.arguments, config)
    if (!assessment.highRisk) {
      return decision
    }

    return {
      kind: 'ask',
      reason: assessment.reason || `Tool "${exec.name}" requires user approval.`,
      argumentsSummary: assessment.argumentsSummary,
    }
  })
}
