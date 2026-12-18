import React, { useEffect, useState } from 'react'
import { useSession, type InboxMessageView } from '../context/SessionContext'

function extractMessageText(item: InboxMessageView): string {
  return item.content?.map((b) => b.text || '').join(' ').trim() || ''
}

interface QueueRowItem {
  target: 'next-turn' | 'next-step'
  item: InboxMessageView
}

/**
 * QueueDock: 对齐官方 @deepseek-ai/dsh-client-ui-conversation QueueDock
 * - 1 条排队消息时直接展示；多于 1 条时默认折叠为数量摘要，可展开
 * - 每行提供行内编辑（Edit）、删除（Remove）和运行中插话发送（Steer）操作
 */
export const QueueDock: React.FC = () => {
  const { inboxState, isRunning, updateQueue } = useSession()
  const [collapsed, setCollapsed] = useState(true)
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)

  const nextStepItems = inboxState['next-step'] ?? []
  const nextTurnItems = inboxState['next-turn'] ?? []
  const rows: QueueRowItem[] = [
    ...nextStepItems.map((item) => ({ target: 'next-step' as const, item })),
    ...nextTurnItems.map((item) => ({ target: 'next-turn' as const, item })),
  ]
  const totalQueued = rows.length

  useEffect(() => {
    if (totalQueued === 0 && !collapsed) {
      setCollapsed(true)
    }
    if (editing !== null && !rows.some((r) => r.item.id === editing.id)) {
      setEditing(null)
    }
  }, [collapsed, editing, rows, totalQueued])

  if (totalQueued === 0) {
    return null
  }

  const interactionActive = editing !== null || busyId !== null
  const expanded = !collapsed || interactionActive
  const listVisible = totalQueued === 1 || expanded

  const runAction = async (
    itemId: string,
    action: { kind: 'edit'; text: string } | { kind: 'remove' } | { kind: 'steer' },
  ): Promise<boolean> => {
    setBusyId(itemId)
    try {
      return await updateQueue(itemId, action)
    } finally {
      setBusyId((curr) => (curr === itemId ? null : curr))
    }
  }

  const saveEdit = async () => {
    if (!editing || !editing.text.trim()) return
    const ok = await runAction(editing.id, { kind: 'edit', text: editing.text.trim() })
    if (ok) {
      setEditing(null)
    }
  }

  return (
    <div className="mb-2 rounded-xl bg-slate-100/90 border border-slate-200/90 text-xs shadow-2xs overflow-hidden">
      {totalQueued > 1 && (
        <button
          type="button"
          disabled={interactionActive}
          onClick={() => setCollapsed((prev) => !prev)}
          className="w-full px-3 py-1.5 flex items-center justify-between text-[11px] font-medium text-slate-600 hover:bg-slate-200/50 transition cursor-pointer disabled:cursor-default"
        >
          <span className="flex items-center gap-2">
            <i className="fa-solid fa-layer-group text-slate-400 text-[11px]" />
            <span>{totalQueued} 条排队消息</span>
            {nextStepItems.length > 0 && (
              <span className="px-1.5 py-0.2 rounded bg-amber-100 text-amber-700 text-[10px] font-medium">
                {nextStepItems.length} 条即将插话
              </span>
            )}
          </span>
          <i
            className={`fa-solid ${expanded ? 'fa-chevron-down' : 'fa-chevron-up'} text-[10px] text-slate-400`}
          />
        </button>
      )}

      {listVisible && (
        <ul className={`flex flex-col divide-y divide-slate-200/70 ${totalQueued > 1 ? 'border-t border-slate-200/70 max-h-36 overflow-y-auto' : ''}`}>
          {rows.map(({ target, item }) => {
            const preview = extractMessageText(item) || (target === 'next-step' ? '(next-step)' : '(queued prompt)')
            const currentEdit = editing && editing.id === item.id ? editing : null
            const isBusy = busyId !== null

            return (
              <li key={item.id} className="px-3 py-2 flex items-center gap-2 text-[12px] text-slate-700">
                {totalQueued === 1 && (
                  <i className="fa-solid fa-grip-vertical text-slate-400 text-[10px] shrink-0" aria-hidden="true" />
                )}

                {target === 'next-step' && (
                  <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-700 font-medium text-[10px] shrink-0">
                    即将插话
                  </span>
                )}

                {currentEdit ? (
                  <input
                    type="text"
                    autoFocus
                    value={currentEdit.text}
                    disabled={isBusy}
                    onChange={(e) => setEditing({ id: item.id, text: e.target.value })}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        void saveEdit()
                      } else if (e.key === 'Escape') {
                        e.preventDefault()
                        setEditing(null)
                      }
                    }}
                    className="flex-1 min-w-0 bg-white border border-blue-300 rounded-md px-2 py-0.5 text-xs text-slate-800 focus:outline-none focus:ring-1 focus:ring-blue-400 select-text"
                    aria-label="编辑排队消息"
                  />
                ) : (
                  <span className="truncate flex-1 select-text" title={preview}>
                    {preview}
                  </span>
                )}

                <div className="flex items-center gap-1 shrink-0">
                  {currentEdit ? (
                    <>
                      <button
                        type="button"
                        disabled={isBusy || !currentEdit.text.trim()}
                        onClick={() => void saveEdit()}
                        title="保存排队消息"
                        className="w-6 h-6 rounded-md hover:bg-emerald-100 text-emerald-600 flex items-center justify-center transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                      >
                        <i className="fa-solid fa-check text-[11px]" />
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => setEditing(null)}
                        title="取消编辑"
                        className="w-6 h-6 rounded-md hover:bg-slate-200 text-slate-500 flex items-center justify-center transition cursor-pointer disabled:opacity-40"
                      >
                        <i className="fa-solid fa-xmark text-[11px]" />
                      </button>
                    </>
                  ) : (
                    <>
                      {target === 'next-turn' && (
                        <button
                          type="button"
                          disabled={isBusy || !isRunning}
                          onClick={() => void runAction(item.id, { kind: 'steer' })}
                          title={isRunning ? '插话发送（当前步完成后立即注入）' : '仅运行中可插话发送'}
                          className="w-6 h-6 rounded-md hover:bg-slate-200/80 text-slate-600 hover:text-blue-600 flex items-center justify-center transition cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed"
                        >
                          <i className="fa-solid fa-paper-plane text-[10px]" />
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => setEditing({ id: item.id, text: preview })}
                        title="编辑排队消息"
                        className="w-6 h-6 rounded-md hover:bg-slate-200/80 text-slate-600 hover:text-slate-900 flex items-center justify-center transition cursor-pointer disabled:opacity-40"
                      >
                        <i className="fa-solid fa-pen text-[10px]" />
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void runAction(item.id, { kind: 'remove' })}
                        title="删除排队消息"
                        className="w-6 h-6 rounded-md hover:bg-rose-100 text-slate-600 hover:text-rose-600 flex items-center justify-center transition cursor-pointer disabled:opacity-40"
                      >
                        <i className="fa-solid fa-trash-can text-[10px]" />
                      </button>
                    </>
                  )}
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
