import React, { createContext, useContext, useState, useEffect, useRef, useCallback, useMemo } from 'react'

export interface SessionHeader {
  id: string
  title?: string
  createdAt?: number
  eventsCount: number
  parentSession?: string
  subagent?: {
    provider: 'spawn' | 'fork'
    name: string
    label?: string
    rootSessionId: string
    depth: number
  }
  running?: boolean
}

export interface SessionEvent {
  type: string
  seq?: number
  time?: number
  data: any
}

export interface TelemetryStats {
  turns: number
  steps: number
  toolCalls: number
  inputTokens: number
  outputTokens: number
}

export const STORAGE_KEY_SELECTED_MODEL = 'mini_harness_selected_model'
export const STORAGE_KEY_CUSTOM_MODELS = 'mini_harness_custom_models'

export interface TodoItem {
  id?: string
  content: string
  status: 'pending' | 'in_progress' | 'completed'
}

export interface PlanState {
  active: boolean
  pending: boolean
}

export type ApprovalPolicy = 'ask' | 'never'
export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

export interface PendingApprovalState {
  requestId: string
  toolName: string
  callId?: string
  reason?: string
  argumentsSummary?: string
}

export interface UserQuestionOption {
  label: string
  description?: string
}

export interface UserQuestionItem {
  id: string
  question: string
  header?: string
  detail?: string
  options?: UserQuestionOption[]
  multiSelect?: boolean
  intent?:
    | { kind: 'plan-review'; approve: string; callId?: string }
    | { kind: 'approval'; approve: string; reject: string; always?: string }
}

export interface PendingQuestionState {
  requestId: string
  callId?: string
  questions: UserQuestionItem[]
}

export interface UserQuestionAnswerItem {
  id: string
  selected: string[]
  custom?: string
}

export interface InboxMessageView {
  id: string
  content: Array<{ type: string; text?: string }>
  source: { kind: string; senderName?: string; name?: string }
  createdAt?: number
}

export interface InboxViewState {
  'next-turn': InboxMessageView[]
  'next-step': InboxMessageView[]
}

export interface SkillSummaryItem {
  name: string
  description: string
  whenToUse?: string
  source: string
  invocation: {
    modelInvocable: boolean
    userInvocable: boolean
  }
}

export type QueueAction =
  | { kind: 'edit'; text: string }
  | { kind: 'remove' }
  | { kind: 'steer' }

interface SessionContextType {
  sessions: SessionHeader[]
  currentSessionId: string | null
  events: SessionEvent[]
  isRunning: boolean
  turnCount: number
  stepCount: number
  telemetry: TelemetryStats
  planState: PlanState
  todos: TodoItem[]
  inboxState: InboxViewState
  approvalPolicy: ApprovalPolicy
  pendingApproval: PendingApprovalState | null
  pendingQuestion: PendingQuestionState | null
  skills: SkillSummaryItem[]
  refreshSkills: () => Promise<void>
  activeTab: 'chat' | 'trajectory'
  setActiveTab: (tab: 'chat' | 'trajectory') => void
  switchSession: (sessionId: string) => Promise<void>
  createSession: () => Promise<void>
  deleteSession: (sessionId: string) => Promise<void>
  sendPrompt: (text: string, model?: string, mode?: 'queue' | 'steer') => Promise<void>
  cancel: () => Promise<void>
  steer: (message: string) => Promise<void>
  updateQueue: (itemId: string, action: QueueAction) => Promise<boolean>
  steerAllQueued: () => Promise<boolean>
  togglePlanMode: (active: boolean) => Promise<void>
  approvePlan: () => Promise<void>
  decideApproval: (requestId: string, outcome: 'allowed-once' | 'rejected' | 'cancelled') => Promise<void>
  setApprovalPolicy: (policy: ApprovalPolicy) => Promise<void>
  answerQuestion: (requestId: string, answers: UserQuestionAnswerItem[]) => Promise<void>
  cancelQuestion: (requestId: string) => Promise<void>
  exportSessionLog: () => void
  selectedModel: string
  setSelectedModel: (model: string) => void
}

const SessionContext = createContext<SessionContextType | null>(null)

export const SessionProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [sessions, setSessions] = useState<SessionHeader[]>([])
  const [currentSessionId, setCurrentSessionId] = useState<string | null>(null)
  const [events, setEvents] = useState<SessionEvent[]>([])
  const [isRunning, setIsRunning] = useState(false)
  const [turnCount, setTurnCount] = useState(0)
  const [stepCount, setStepCount] = useState(0)
  const [projectedPlanState, setProjectedPlanState] = useState<PlanState | null>(null)
  const [projectedTodos, setProjectedTodos] = useState<TodoItem[] | null>(null)
  const [projectedApprovalPolicy, setProjectedApprovalPolicy] = useState<ApprovalPolicy | null>(null)
  const [inboxState, setInboxState] = useState<InboxViewState>({ 'next-turn': [], 'next-step': [] })
  const [skills, setSkills] = useState<SkillSummaryItem[]>([])
  const [activeTab, setActiveTab] = useState<'chat' | 'trajectory'>('chat')
  const [selectedModel, setSelectedModelState] = useState<string>(() => {
    if (typeof window !== 'undefined') {
      const saved = localStorage.getItem(STORAGE_KEY_SELECTED_MODEL)
      if (saved && saved.trim()) return saved.trim()
    }
    return 'deepseek-chat'
  })

  const setSelectedModel = useCallback((model: string) => {
    setSelectedModelState(model)
    if (typeof window !== 'undefined') {
      localStorage.setItem(STORAGE_KEY_SELECTED_MODEL, model)
    }
  }, [])

  const eventSourceRef = useRef<EventSource | null>(null)
  const lastSeqRef = useRef<number>(-1)

  const loadSessions = useCallback(async () => {
    try {
      const res = await fetch('/api/sessions')
      if (res.ok) {
        const data = await res.json()
        setSessions(data.sessions || [])
        return data.sessions || []
      }
    } catch (err) {
      console.error('Failed to load sessions:', err)
    }
    return []
  }, [])

  const refreshSkills = useCallback(async () => {
    try {
      const res = await fetch('/api/skills')
      if (res.ok) {
        const data = await res.json()
        setSkills(Array.isArray(data?.skills) ? data.skills : [])
      }
    } catch {
      // ignore fetch errors
    }
  }, [])

  const connectSSE = useCallback((sessionId: string, sinceSeq?: number) => {
    if (eventSourceRef.current) {
      eventSourceRef.current.close()
      eventSourceRef.current = null
    }

    const query = typeof sinceSeq === 'number' && Number.isInteger(sinceSeq)
      ? `?sinceSeq=${sinceSeq}`
      : ''
    const es = new EventSource(`/api/sessions/${sessionId}/events${query}`)
    eventSourceRef.current = es

    es.onmessage = (msg) => {
      try {
        const event = JSON.parse(msg.data)
        if (typeof event.seq === 'number' && event.seq > lastSeqRef.current) {
          lastSeqRef.current = event.seq
        }

        // 处理服务端推送的 SessionProjection 增量变更帧（避免前端重复扫日志）
        if (event.type === 'session/projection' && Array.isArray(event.data?.changes)) {
          let shouldRefreshList = false
          for (const item of event.data.changes as Array<{ key: string; val: any }>) {
            if (item.key === 'plan') {
              setProjectedPlanState(item.val)
              shouldRefreshList = true
            } else if (item.key === 'todos') {
              setProjectedTodos(Array.isArray(item.val) ? item.val : [])
              shouldRefreshList = true
            } else if (item.key === 'approvalPolicy') {
              setProjectedApprovalPolicy(item.val === 'never' ? 'never' : 'ask')
            } else if (item.key === 'inbox' && item.val) {
              setInboxState({
                'next-turn': Array.isArray(item.val['next-turn']) ? item.val['next-turn'] : [],
                'next-step': Array.isArray(item.val['next-step']) ? item.val['next-step'] : [],
              })
            } else if (item.key === 'subagentCatalog') {
              shouldRefreshList = true
            }
          }
          if (shouldRefreshList) {
            void loadSessions()
          }
          return
        }

        if (event.type === 'user/message') {
          // Avoid duplicate user message if already optimistically added
          setEvents((prev) => {
            const newText = typeof event.data?.content === 'string'
              ? event.data.content
              : event.data?.content?.[0]?.text

            const hasSame = prev.some((e) => {
              if (e.type !== 'user/message') {
                return false
              }
              const prevText = typeof e.data?.content === 'string'
                ? e.data.content
                : e.data?.content?.[0]?.text
              if (prevText === newText) {
                return true
              }
              if (typeof prevText === 'string' && typeof newText === 'string') {
                return prevText.replace(/^\/plan\s+/, '').trim() === newText.trim()
              }
              return false
            })
            return hasSame ? prev : [...prev, event]
          })
          return
        }

        setEvents((prev) => {
          if (typeof event.seq === 'number' && prev.some((e) => e.seq === event.seq)) {
            return prev
          }
          return [...prev, event]
        })

        if (event.type === 'turn/start') {
          setIsRunning(true)
          setTurnCount((prev) => prev + 1)
        } else if (event.type === 'step/start') {
          setStepCount((prev) => prev + 1)
        } else if (event.type === 'turn/end') {
          setIsRunning(false)
          loadSessions()
        } else if (event.type === 'subagent/catalog' || event.type === 'subagent/settled') {
          loadSessions()
        }
      } catch {
        // ignore comment lines
      }
    }

    es.onerror = () => {
      // EventSource automatically attempts to reconnect
    }
  }, [loadSessions])

  const switchSession = useCallback(async (sessionId: string) => {
    setCurrentSessionId(sessionId)
    setTurnCount(0)
    setStepCount(0)
    setProjectedPlanState(null)
    setProjectedTodos(null)
    setProjectedApprovalPolicy(null)
    setInboxState({ 'next-turn': [], 'next-step': [] })
    lastSeqRef.current = -1

    let nextSinceSeq = -1
    try {
      const res = await fetch(`/api/sessions/${sessionId}`)
      if (res.ok) {
        const data = await res.json()
        const loadedEvents = Array.isArray(data.events) ? data.events : []
        setEvents(loadedEvents)
        for (const evt of loadedEvents) {
          if (typeof evt?.seq === 'number' && evt.seq > nextSinceSeq) {
            nextSinceSeq = evt.seq
          }
        }
        lastSeqRef.current = nextSinceSeq
        if (data.plan) setProjectedPlanState(data.plan)
        if (Array.isArray(data.todos)) setProjectedTodos(data.todos)
        if (data.approvalPolicy) {
          setProjectedApprovalPolicy(data.approvalPolicy === 'never' ? 'never' : 'ask')
        }
        const snapInbox = data.projections?.values?.inbox ?? data.inbox
        if (snapInbox) {
          setInboxState({
            'next-turn': Array.isArray(snapInbox['next-turn']) ? snapInbox['next-turn'] : [],
            'next-step': Array.isArray(snapInbox['next-step']) ? snapInbox['next-step'] : [],
          })
        }
      }
    } catch (err) {
      console.error('Failed to fetch session events:', err)
    }

    connectSSE(sessionId, nextSinceSeq)
  }, [connectSSE])

  const createSession = useCallback(async () => {
    try {
      const res = await fetch('/api/sessions', { method: 'POST' })
      if (res.ok) {
        const data = await res.json()
        const newHeader: SessionHeader = {
          id: data.sessionId,
          title: '新会话',
          createdAt: Date.now(),
          eventsCount: 0,
        }
        // Place new session immediately at the top of the sessions list!
        setSessions((prev) => [newHeader, ...prev.filter((s) => s.id !== data.sessionId)])
        await switchSession(data.sessionId)
        loadSessions()
      }
    } catch (err) {
      console.error('Failed to create session:', err)
    }
  }, [loadSessions, switchSession])

  const telemetry = useMemo<TelemetryStats>(() => {
    let turns = 0
    let steps = 0
    let toolCalls = 0
    let inputTokens = 0
    let outputTokens = 0

    for (const evt of events) {
      if (evt.type === 'turn/start') turns++
      else if (evt.type === 'step/start') steps++
      else if (evt.type === 'tool/call') toolCalls++
      else if (evt.type === 'assistant/message' && evt.data?.usage) {
        inputTokens += evt.data.usage.promptTokens || 0
        outputTokens += evt.data.usage.completionTokens || 0
      }
    }

    return {
      turns: Math.max(turns, turnCount),
      steps: Math.max(steps, stepCount),
      toolCalls,
      inputTokens,
      outputTokens,
    }
  }, [events, turnCount, stepCount])

  const deleteSession = useCallback(
    async (sessionId: string) => {
      try {
        const res = await fetch(`/api/sessions/${sessionId}`, { method: 'DELETE' })
        if (!res.ok) {
          console.error(`Failed to delete session ${sessionId}: ${res.status} ${res.statusText}`)
          return
        }
        setSessions((prev) => prev.filter((s) => s.id !== sessionId))
        if (currentSessionId === sessionId) {
          const remaining = sessions.filter((s) => s.id !== sessionId)
          if (remaining.length > 0) {
            await switchSession(remaining[0].id)
          } else {
            await createSession()
          }
        }
      } catch (err) {
        console.error('Failed to delete session:', err)
      }
    },
    [currentSessionId, sessions, switchSession, createSession],
  )

  const sendPrompt = useCallback(
    async (text: string, model?: string, mode: 'queue' | 'steer' = 'queue') => {
      let targetSessionId = currentSessionId
      if (!targetSessionId) {
        const res = await fetch('/api/sessions', { method: 'POST' })
        const data = await res.json()
        targetSessionId = data.sessionId
        setCurrentSessionId(targetSessionId)
        await loadSessions()
      }

      if (!targetSessionId) {
        return
      }

      const trimmedText = text.trim()
      const isPureControlCommand = trimmedText === '/plan' || trimmedText === '/plan off' || trimmedText === '/compact'

      // 1. Optimistically append user message when idle (while running, messages wait in QueueDock until claimed)
      if (!isPureControlCommand && !isRunning) {
        const displayPrompt = trimmedText.startsWith('/plan ')
          ? trimmedText.slice(6).trim()
          : text

        const userEvent: SessionEvent = {
          type: 'user/message',
          data: { content: [{ type: 'text', text: displayPrompt }], source: 'user' },
        }
        setEvents((prev) => [...prev, userEvent])
      }

      // 2. Optimistically update session title in sidebar and header if it was '新会话'
      if (!isPureControlCommand) {
        const displayPrompt = trimmedText.startsWith('/plan ')
          ? trimmedText.slice(6).trim()
          : text
        setSessions((prev) =>
          prev.map((s) => {
            if (s.id === targetSessionId && (!s.title || s.title === '新会话')) {
              return { ...s, title: displayPrompt.slice(0, 32) }
            }
            return s
          }),
        )
      }

      // 3. Ensure SSE connection is active without closing/restarting
      if (!eventSourceRef.current) {
        connectSSE(targetSessionId)
      }

      if (!isPureControlCommand) {
        setIsRunning(true)
      }

      const effectiveModel = model || selectedModel
      try {
        const res = await fetch(`/api/sessions/${targetSessionId}/prompt`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ prompt: text, model: effectiveModel, mode }),
        })
        if (res.ok) {
          const data = await res.json()
          if (data && typeof data.running === 'boolean' && !data.running) {
            setIsRunning(false)
          }
        }
      } catch (err) {
        console.error('Failed to send prompt:', err)
        setIsRunning(false)
      }
    },
    [currentSessionId, connectSSE, loadSessions, selectedModel, isRunning],
  )

  const cancel = useCallback(async () => {
    if (!currentSessionId) return
    try {
      await fetch(`/api/sessions/${currentSessionId}/cancel`, { method: 'POST' })
    } catch (err) {
      console.error('Failed to cancel:', err)
    }
  }, [currentSessionId])

  const steer = useCallback(async (message: string) => {
    if (!currentSessionId) return
    try {
      await fetch(`/api/sessions/${currentSessionId}/steer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message }),
      })
    } catch (err) {
      console.error('Failed to steer:', err)
    }
  }, [currentSessionId])

  const updateQueue = useCallback(
    async (itemId: string, action: QueueAction): Promise<boolean> => {
      if (!currentSessionId) return false
      try {
        const res = await fetch(`/api/sessions/${currentSessionId}/queue`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ itemId, action }),
        })
        return res.ok
      } catch (err) {
        console.error('Failed to update queue:', err)
        return false
      }
    },
    [currentSessionId],
  )

  const steerAllQueued = useCallback(async (): Promise<boolean> => {
    if (!currentSessionId) return false
    try {
      const res = await fetch(`/api/sessions/${currentSessionId}/queue/steer-all`, {
        method: 'POST',
      })
      return res.ok
    } catch (err) {
      console.error('Failed to steer queued messages:', err)
      return false
    }
  }, [currentSessionId])

  const planState = useMemo<PlanState>(() => {
    if (projectedPlanState) return projectedPlanState
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i].type === 'plan/mode') {
        return { active: Boolean(events[i].data?.active), pending: false }
      }
    }
    return { active: false, pending: false }
  }, [events, projectedPlanState])

  const todos = useMemo<TodoItem[]>(() => {
    if (projectedTodos) return projectedTodos
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i].type === 'todo/write') {
        return events[i].data?.todos || []
      }
    }
    return []
  }, [events, projectedTodos])

  const approvalPolicy = useMemo<ApprovalPolicy>(() => {
    if (projectedApprovalPolicy) return projectedApprovalPolicy
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i].type === 'approval/policy') {
        return events[i].data?.policy === 'never' ? 'never' : 'ask'
      }
    }
    return 'ask'
  }, [events, projectedApprovalPolicy])

  const pendingApproval = useMemo<PendingApprovalState | null>(() => {
    const decided = new Set<string>()
    for (let i = events.length - 1; i >= 0; i--) {
      const evt = events[i]
      if (evt.type === 'approval/decided' && evt.data?.requestId) {
        decided.add(evt.data.requestId)
      } else if (evt.type === 'approval/asked' && evt.data?.requestId) {
        if (!decided.has(evt.data.requestId)) {
          return {
            requestId: evt.data.requestId,
            toolName: evt.data.toolName,
            callId: evt.data.callId,
            reason: evt.data.reason,
            argumentsSummary: evt.data.argumentsSummary,
          }
        }
      }
    }
    return null
  }, [events])

  const pendingQuestion = useMemo<PendingQuestionState | null>(() => {
    const answered = new Set<string>()
    for (let i = events.length - 1; i >= 0; i--) {
      const evt = events[i]
      if (evt.type === 'user-questions/answered' && evt.data?.requestId) {
        answered.add(evt.data.requestId)
      } else if (evt.type === 'user-questions/asked' && evt.data?.requestId) {
        if (!answered.has(evt.data.requestId)) {
          return {
            requestId: evt.data.requestId,
            callId: evt.data.callId,
            questions: evt.data.questions || [],
          }
        }
      }
    }
    return null
  }, [events])

  const decideApproval = useCallback(
    async (requestId: string, outcome: 'allowed-once' | 'rejected' | 'cancelled') => {
      if (!currentSessionId) return
      try {
        await fetch(`/api/sessions/${currentSessionId}/approval`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ requestId, outcome }),
        })
      } catch (err) {
        console.error('Failed to submit approval decision:', err)
      }
    },
    [currentSessionId],
  )

  const setApprovalPolicy = useCallback(
    async (policy: ApprovalPolicy) => {
      if (!currentSessionId) return
      try {
        await fetch(`/api/sessions/${currentSessionId}/approval/policy`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ policy }),
        })
      } catch (err) {
        console.error('Failed to update approval policy:', err)
      }
    },
    [currentSessionId],
  )

  const answerQuestion = useCallback(
    async (requestId: string, answers: UserQuestionAnswerItem[]) => {
      if (!currentSessionId) return
      try {
        await fetch(`/api/sessions/${currentSessionId}/questions/answer`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ requestId, answers }),
        })
      } catch (err) {
        console.error('Failed to submit question answer:', err)
      }
    },
    [currentSessionId],
  )

  const cancelQuestion = useCallback(
    async (requestId: string) => {
      if (!currentSessionId) return
      try {
        await fetch(`/api/sessions/${currentSessionId}/questions/answer`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ requestId, cancelled: true }),
        })
      } catch (err) {
        console.error('Failed to cancel question:', err)
      }
    },
    [currentSessionId],
  )

  const togglePlanMode = useCallback(
    async (active: boolean) => {
      if (!currentSessionId) return
      try {
        await fetch(`/api/sessions/${currentSessionId}/plan`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ active }),
        })
      } catch (err) {
        console.error('Failed to toggle plan mode:', err)
      }
    },
    [currentSessionId],
  )

  const approvePlan = useCallback(async () => {
    if (!currentSessionId) return
    try {
      await fetch(`/api/sessions/${currentSessionId}/plan/approve`, {
        method: 'POST',
      })
    } catch (err) {
      console.error('Failed to approve plan:', err)
    }
  }, [currentSessionId])

  const exportSessionLog = useCallback(() => {
    if (!currentSessionId) return
    const blob = new Blob([JSON.stringify(events, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `session-${currentSessionId}.json`
    a.click()
    URL.revokeObjectURL(url)
  }, [currentSessionId, events])

  useEffect(() => {
    let isMounted = true
    refreshSkills()
    loadSessions().then((list) => {
      if (isMounted) {
        if (list.length > 0) {
          switchSession(list[0].id)
        } else {
          createSession()
        }
      }
    })
    return () => {
      isMounted = false
      if (eventSourceRef.current) {
        eventSourceRef.current.close()
      }
    }
  }, [loadSessions, switchSession, createSession])

  return (
    <SessionContext.Provider
      value={{
        sessions,
        currentSessionId,
        events,
        isRunning,
        turnCount,
        stepCount,
        telemetry,
        planState,
        todos,
        inboxState,
        approvalPolicy,
        pendingApproval,
        pendingQuestion,
        skills,
        refreshSkills,
        activeTab,
        setActiveTab,
        switchSession,
        createSession,
        deleteSession,
        sendPrompt,
        cancel,
        steer,
        updateQueue,
        steerAllQueued,
        togglePlanMode,
        approvePlan,
        decideApproval,
        setApprovalPolicy,
        answerQuestion,
        cancelQuestion,
        exportSessionLog,
        selectedModel,
        setSelectedModel,
      }}
    >
      {children}
    </SessionContext.Provider>
  )
}

export const useSession = () => {
  const ctx = useContext(SessionContext)
  if (!ctx) throw new Error('useSession must be used within SessionProvider')
  return ctx
}
