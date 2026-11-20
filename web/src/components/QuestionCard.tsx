import React, { useState, useEffect } from 'react'
import { useSession, type UserQuestionAnswerItem, type UserQuestionItem } from '../context/SessionContext'
import { MarkdownView } from './MarkdownView'

/**
 * PlanReviewCard: 对齐官方 ui-user-questions/PlanReviewPanel.tsx
 * 当 exit_plan_mode 通过 ctx.userQuestions (intent: 'plan-review') 发起审查时渲染。
 */
const PlanReviewCard: React.FC<{
  requestId: string
  question: UserQuestionItem
  approveLabel: string
}> = ({ requestId, question, approveLabel }) => {
  const { answerQuestion, cancelQuestion } = useSession()
  const [busy, setBusy] = useState(false)
  const [showFeedback, setShowFeedback] = useState(false)
  const [feedback, setFeedback] = useState('')

  const declineOption = (question.options || []).find((o) => o.label !== approveLabel)

  const handleApprove = async () => {
    setBusy(true)
    try {
      await answerQuestion(requestId, [{ id: question.id, selected: [approveLabel] }])
    } finally {
      setBusy(false)
    }
  }

  const handleDecline = async () => {
    if (!showFeedback) {
      setShowFeedback(true)
      return
    }
    setBusy(true)
    try {
      const trimmed = feedback.trim()
      await answerQuestion(requestId, [
        {
          id: question.id,
          selected: declineOption ? [declineOption.label] : [],
          custom: trimmed || undefined,
        },
      ])
    } finally {
      setBusy(false)
    }
  }

  const handleDiscuss = async () => {
    setBusy(true)
    try {
      await cancelQuestion(requestId)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="shrink-0 px-4 pt-2 max-w-3xl w-full mx-auto select-none">
      <section
        aria-label={question.question}
        className="rounded-[20px] border border-amber-300 bg-white shadow-lg overflow-hidden flex flex-col max-h-[min(60vh,520px)]"
      >
        {/* Amber header strip */}
        <div className="flex items-center gap-2 px-4 py-2.5 bg-amber-50 text-amber-700 text-[13px] font-medium shrink-0 border-b border-amber-100">
          <span className="w-2 h-2 rounded-full bg-amber-500" />
          <span>计划待审</span>
        </div>

        {/* Scrollable Markdown Plan Body */}
        <div className="flex-1 min-h-0 overflow-y-auto px-4 py-3 text-[14px] leading-[22px] text-slate-800 select-text">
          <MarkdownView content={question.detail || question.question} />
        </div>

        {/* Optional Revision Feedback Box */}
        {showFeedback && (
          <div className="px-4 pt-2 pb-1 border-t border-slate-100 bg-slate-50/50">
            <input
              type="text"
              value={feedback}
              onChange={(e) => setFeedback(e.target.value)}
              placeholder="输入修订建议（留空则直接退回修改）..."
              className="w-full px-3 py-1.5 text-xs rounded-lg border border-slate-300 bg-white text-slate-800 focus:outline-none focus:border-amber-500 select-text"
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  void handleDecline()
                }
              }}
              autoFocus
            />
          </div>
        )}

        {/* Footer Actions */}
        <div className="flex items-center justify-between gap-3 px-4 py-2.5 shrink-0 border-t border-slate-100 bg-white">
          <div className="text-[11px] text-slate-400">
            审批通过后将自动退出 Plan Mode 并开始执行
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={handleDiscuss}
              className="px-3 py-1.5 rounded-lg text-slate-500 hover:text-slate-800 hover:bg-slate-100 text-xs font-medium flex items-center gap-1.5 transition cursor-pointer disabled:opacity-50"
            >
              <i className="fa-regular fa-pen-to-square text-[11px]" />
              <span>去聊天里说</span>
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={handleDecline}
              title={declineOption?.description}
              className="px-3.5 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-slate-700 text-xs font-medium transition cursor-pointer disabled:opacity-50"
            >
              {showFeedback ? '提交退回' : '拒绝'}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={handleApprove}
              className="px-3.5 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-medium shadow-xs transition cursor-pointer disabled:opacity-50"
            >
              确认执行
            </button>
          </div>
        </div>
      </section>
    </div>
  )
}

/**
 * QuestionCard: 统一承载 `ask_user_question` 自由问答卡片与 `plan-review` 计划待审卡片
 */
export const QuestionCard: React.FC = () => {
  const { pendingQuestion, answerQuestion, cancelQuestion } = useSession()
  const [selectedMap, setSelectedMap] = useState<Record<string, string[]>>({})
  const [customMap, setCustomMap] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    setSelectedMap({})
    setCustomMap({})
    setBusy(false)
  }, [pendingQuestion?.requestId])

  if (!pendingQuestion || pendingQuestion.questions.length === 0) return null

  // 识别 plan-review Presentation Intent
  const firstQ = pendingQuestion.questions[0]
  if (pendingQuestion.questions.length === 1 && firstQ.intent?.kind === 'plan-review') {
    return (
      <PlanReviewCard
        requestId={pendingQuestion.requestId}
        question={firstQ}
        approveLabel={firstQ.intent.approve}
      />
    )
  }

  const toggleOption = (q: UserQuestionItem, label: string) => {
    setSelectedMap((prev) => {
      const current = prev[q.id] || []
      if (q.multiSelect) {
        const next = current.includes(label)
          ? current.filter((l) => l !== label)
          : [...current, label]
        return { ...prev, [q.id]: next }
      }
      return { ...prev, [q.id]: [label] }
    })
  }

  const handleSubmit = async () => {
    setBusy(true)
    try {
      const answers: UserQuestionAnswerItem[] = pendingQuestion.questions.map((q) => {
        const custom = (customMap[q.id] || '').trim()
        const selected = selectedMap[q.id] || []
        if (!q.multiSelect && custom) {
          return { id: q.id, selected: [], custom }
        }
        return { id: q.id, selected, custom: custom || undefined }
      })
      await answerQuestion(pendingQuestion.requestId, answers)
    } finally {
      setBusy(false)
    }
  }

  const handleCancel = async () => {
    setBusy(true)
    try {
      await cancelQuestion(pendingQuestion.requestId)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="shrink-0 px-4 pt-2 max-w-3xl w-full mx-auto select-none">
      <section
        aria-label="User question"
        className="rounded-2xl border border-blue-200 bg-white shadow-lg overflow-hidden flex flex-col max-h-[min(55vh,480px)]"
      >
        {/* Header strip */}
        <div className="flex items-center gap-2 px-4 py-2.5 bg-blue-50 text-blue-700 text-[13px] font-medium shrink-0 border-b border-blue-100">
          <i className="fa-regular fa-circle-question text-xs" />
          <span>智能体需要你的确认 ({pendingQuestion.questions.length} 项)</span>
        </div>

        {/* Questions list */}
        <div className="flex-1 min-h-0 overflow-y-auto px-4 py-3 space-y-4 select-text">
          {pendingQuestion.questions.map((q) => {
            const selected = selectedMap[q.id] || []
            return (
              <div key={q.id} className="space-y-2">
                {q.header && (
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                    {q.header}
                  </div>
                )}
                <div className="text-[13px] font-semibold text-slate-800">{q.question}</div>
                {q.detail && (
                  <div className="text-xs text-slate-600 bg-slate-50 p-2.5 rounded-lg border border-slate-100">
                    <MarkdownView content={q.detail} />
                  </div>
                )}

                {q.options && q.options.length > 0 && (
                  <div className="flex flex-wrap gap-2 pt-1">
                    {q.options.map((opt) => {
                      const active = selected.includes(opt.label)
                      return (
                        <button
                          key={opt.label}
                          type="button"
                          onClick={() => toggleOption(q, opt.label)}
                          title={opt.description}
                          className={`px-3 py-1.5 rounded-lg border text-xs transition cursor-pointer text-left ${
                            active
                              ? 'border-blue-500 bg-blue-50 text-blue-700 font-medium shadow-2xs'
                              : 'border-slate-200 bg-white hover:bg-slate-50 text-slate-700'
                          }`}
                        >
                          <div>{opt.label}</div>
                          {opt.description && (
                            <div className="text-[10px] text-slate-400 mt-0.5 font-normal">
                              {opt.description}
                            </div>
                          )}
                        </button>
                      )
                    })}
                  </div>
                )}

                <input
                  type="text"
                  value={customMap[q.id] || ''}
                  onChange={(e) => setCustomMap((prev) => ({ ...prev, [q.id]: e.target.value }))}
                  placeholder="或输入自定义回答..."
                  className="w-full px-3 py-1.5 text-xs rounded-lg border border-slate-200 bg-slate-50/50 focus:bg-white focus:border-blue-400 focus:outline-none text-slate-800"
                />
              </div>
            )
          })}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 px-4 py-2.5 shrink-0 border-t border-slate-100 bg-slate-50/50">
          <button
            type="button"
            disabled={busy}
            onClick={handleCancel}
            className="px-3 py-1.5 rounded-lg text-slate-500 hover:text-slate-800 hover:bg-slate-100 text-xs font-medium transition cursor-pointer disabled:opacity-50"
          >
            放弃
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={handleSubmit}
            className="px-4 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-medium shadow-xs transition cursor-pointer disabled:opacity-50"
          >
            提交回答
          </button>
        </div>
      </section>
    </div>
  )
}

export default QuestionCard
