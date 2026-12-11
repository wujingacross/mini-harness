import { Context, Service } from 'cordis'
import type { Session } from '../session/index.js'
import type {
  ProjectionDefinition,
  ProjectionHandle,
  SessionProjectionRegistry,
} from '../session-projection/index.js'
import {
  APPROVAL_OUTCOMES,
  type ApprovalConfig,
  type ApprovalOutcome,
  type ApprovalPolicy,
  type ApprovalRequest,
  type ApprovalRequestEvent,
} from './types.js'

declare module '../session-projection/types.js' {
  interface SessionProjectionMap {
    approvalPolicy: ApprovalPolicy
  }
}

export interface ApprovalPolicyState {
  readonly override?: ApprovalPolicy
}

export function createApprovalPolicyProjection(
  defaultPolicy: ApprovalPolicy,
): ProjectionDefinition<'approvalPolicy', ApprovalPolicyState> {
  return {
    key: 'approvalPolicy',
    stateVersion: 1,
    init: () => ({}),
    apply(state, event) {
      if (event.type !== 'approval/policy') return state
      const policy = (event.data as { policy: ApprovalPolicy }).policy
      if (state.override === policy) return state
      return { override: policy }
    },
    wire: {
      view: (state) => state.override ?? defaultPolicy,
      summary: true,
    },
  }
}

declare module 'cordis' {
  interface Context {
    approval: ApprovalService
  }

  interface Events {
    'approval/request'(
      this: ApprovalService,
      req: ApprovalRequestEvent,
      next: () => Promise<ApprovalOutcome>,
    ): Promise<ApprovalOutcome>
  }
}

function isValidOutcome(value: unknown): value is ApprovalOutcome {
  return typeof value === 'string' && (APPROVAL_OUTCOMES as readonly string[]).includes(value)
}

/**
 * ApprovalService (ctx.approval) — 对标官方 @deepseek-ai/dsh-user-approval
 *
 * 职责：
 * 1. 管理会话级审批策略（'ask' | 'never'），通过 'approval/policy' 事件溯源持久化；
 * 2. 通过 'approval/request' waterfall 向已注册的 UI/渠道回答器派发权限请求；
 * 3. 严格写入配对审计事件 'approval/asked' -> 'approval/decided'（仅审计，不进入模型上下文）；
 * 4. 严格 fail-closed：无回答器、异常、非法返回值均收敛为 'unavailable'；AbortSignal 中止收敛为 'cancelled'。
 */
export class ApprovalService extends Service {
  static inject = ['sessions']

  private readonly defaultPolicy: ApprovalPolicy
  private policyHandle?: ProjectionHandle<ApprovalPolicyState>
  private seqCounter = 0

  constructor(ctx: Context, config: ApprovalConfig = {}) {
    super(ctx, 'approval')
    this.defaultPolicy = config.defaultPolicy ?? 'ask'

    const bind = (registry: SessionProjectionRegistry) => {
      if (!this.policyHandle) {
        this.policyHandle = registry.register(createApprovalPolicyProjection(this.defaultPolicy))
      }
    }
    const existing = this.ctx.get('sessionProjections') as SessionProjectionRegistry | undefined
    if (existing) bind(existing)
    this.ctx.inject(['sessionProjections'], (subCtx) => bind(subCtx.sessionProjections))
  }

  /**
   * 读取会话显式覆盖的策略（不含默认值）
   */
  overrideOf(session: Session): ApprovalPolicy | undefined {
    if (this.policyHandle) {
      return this.policyHandle.stateOf(session).override
    }
    const events = session.events
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i].type === 'approval/policy') {
        return (events[i].data as { policy: ApprovalPolicy }).policy
      }
    }
    return undefined
  }

  /**
   * 读取当前生效的会话审批策略
   */
  effectivePolicy(session: Session): ApprovalPolicy {
    return this.overrideOf(session) ?? this.defaultPolicy
  }

  /**
   * 写入会话级审批策略变更（事件溯源持久化）
   */
  setPolicy(session: Session, policy: ApprovalPolicy): void {
    if (this.effectivePolicy(session) === policy && this.overrideOf(session) === policy) {
      return
    }
    session.append('approval/policy', { policy })
  }

  /**
   * 检查会话是否存在未闭合的 Turn
   */
  private isTurnOpen(session: Session): boolean {
    const events = session.events
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i].type === 'turn/end') return false
      if (events[i].type === 'turn/start') return true
    }
    return false
  }

  /**
   * 发起一次只读同进程权限审批请求
   */
  async request(req: ApprovalRequest): Promise<ApprovalOutcome> {
    if (!this.isTurnOpen(req.session)) {
      throw new Error('ApprovalService.request() requires an open turn so audit events stay within turn boundaries')
    }

    const requestId = `apr_${Date.now()}_${++this.seqCounter}`
    req.session.append('approval/asked', {
      requestId,
      toolName: req.toolName,
      callId: req.callId,
      reason: req.reason,
      argumentsSummary: req.argumentsSummary,
    })

    let outcome: ApprovalOutcome = 'unavailable'

    try {
      if (req.signal?.aborted) {
        outcome = 'cancelled'
      } else if (this.effectivePolicy(req.session) === 'never') {
        // 'never' 策略在进入 waterfall 之前直接拒绝，任何后续注册的 answerer 都无法绕过
        outcome = 'rejected'
      } else {
        const event: ApprovalRequestEvent = {
          ...req,
          requestId,
        }
        outcome = await this.dispatchWithAbort(event, req.signal)
      }
    } catch {
      // 回答器抛错必须 fail-closed
      outcome = 'unavailable'
    }

    if (!isValidOutcome(outcome)) {
      outcome = 'unavailable'
    }

    req.session.append('approval/decided', {
      requestId,
      toolName: req.toolName,
      callId: req.callId,
      outcome,
    })

    return outcome
  }

  private async dispatchWithAbort(
    event: ApprovalRequestEvent,
    signal?: AbortSignal,
  ): Promise<ApprovalOutcome> {
    const defaultHandler = async (): Promise<ApprovalOutcome> => 'unavailable'
    const waterfallPromise = this.ctx
      .waterfall(this, 'approval/request', event, defaultHandler)
      .then((res) => (isValidOutcome(res) ? res : 'unavailable'))
      .catch(() => 'unavailable' as ApprovalOutcome)

    if (!signal) {
      return await waterfallPromise
    }

    if (signal.aborted) {
      return 'cancelled'
    }

    return await new Promise<ApprovalOutcome>((resolve) => {
      let settled = false
      const finish = (res: ApprovalOutcome) => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        resolve(res)
      }
      const onAbort = () => finish('cancelled')
      signal.addEventListener('abort', onAbort, { once: true })
      waterfallPromise.then(finish)
    })
  }
}

export default ApprovalService
