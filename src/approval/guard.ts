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
 * 在 tools/execute waterfall 中植入高危工具审批守卫（fail-closed）
 */
export function registerApprovalToolGuard(ctx: Context, config: ApprovalConfig = {}): () => void {
  return ctx.on('tools/execute', async (exec, next) => {
    if (!exec.session) {
      return await next()
    }

    const assessment = assessToolRisk(exec.name, exec.arguments, config)
    if (!assessment.highRisk) {
      return await next()
    }

    const approval = ctx.get('approval')
    if (!approval) {
      return {
        content: `Tool "${exec.name}" requires approval, but approval service is unavailable (fail-closed).`,
        isError: true,
      }
    }

    const outcome = await approval.request({
      session: exec.session,
      toolName: exec.name,
      callId: exec.callId,
      reason: assessment.reason,
      argumentsSummary: assessment.argumentsSummary,
      signal: exec.signal,
    })

    if (outcome === 'allowed-once') {
      return await next()
    }

    const messageByOutcome: Record<Exclude<typeof outcome, 'allowed-once'>, string> = {
      rejected: `Tool "${exec.name}" was rejected by user or session approval policy. Do not retry the same destructive action without explicit user instruction.`,
      cancelled: `Approval request for tool "${exec.name}" was cancelled.`,
      unavailable: `Tool "${exec.name}" requires user approval, but no approval channel is currently available (fail-closed).`,
    }

    return {
      content: messageByOutcome[outcome],
      isError: true,
    }
  })
}
