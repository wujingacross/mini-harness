import React, { useState } from 'react'
import { useSession } from '../context/SessionContext'

/**
 * ApprovalCard: 对齐官方权限审批接缝（dsh-user-approval）
 * 当高危工具调用被 tools/execute 守卫挂起时，弹出 fail-closed 决策卡片。
 */
export const ApprovalCard: React.FC = () => {
  const { pendingApproval, decideApproval } = useSession()
  const [busy, setBusy] = useState(false)

  if (!pendingApproval) return null

  const submit = async (outcome: 'allowed-once' | 'rejected') => {
    setBusy(true)
    try {
      await decideApproval(pendingApproval.requestId, outcome)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="shrink-0 px-4 pt-2 max-w-3xl w-full mx-auto select-none">
      <section
        aria-label="Sensitive operation approval"
        className="rounded-2xl border border-rose-300 bg-white shadow-lg overflow-hidden flex flex-col"
      >
        {/* Header strip */}
        <div className="flex items-center gap-2 px-4 py-2.5 bg-rose-50 text-rose-700 text-[13px] font-medium border-b border-rose-100">
          <span className="w-2 h-2 rounded-full bg-rose-500 animate-pulse" />
          <span>高危操作审批 · {pendingApproval.toolName}</span>
        </div>

        {/* Body */}
        <div className="px-4 py-3 space-y-2 text-[13px] text-slate-700 select-text">
          {pendingApproval.reason && (
            <p className="text-slate-800 leading-relaxed">{pendingApproval.reason}</p>
          )}
          {pendingApproval.argumentsSummary && (
            <pre className="p-2.5 rounded-lg bg-slate-900 text-amber-300 text-xs font-mono overflow-x-auto whitespace-pre-wrap">
              {pendingApproval.argumentsSummary}
            </pre>
          )}
        </div>

        {/* Footer actions */}
        <div className="flex items-center justify-end gap-2 px-4 py-2.5 bg-slate-50/70 border-t border-slate-100">
          <button
            type="button"
            disabled={busy}
            onClick={() => submit('rejected')}
            className="px-3.5 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-slate-700 text-xs font-medium transition cursor-pointer disabled:opacity-50"
          >
            拒绝 (Reject)
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => submit('allowed-once')}
            className="px-3.5 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-medium shadow-xs transition cursor-pointer disabled:opacity-50"
          >
            允许一次 (Allow once)
          </button>
        </div>
      </section>
    </div>
  )
}

export default ApprovalCard
