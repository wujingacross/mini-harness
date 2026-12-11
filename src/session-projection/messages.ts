import type { ContentBlock, Message } from '../types/blocks.js'
import type { SessionEvent, SessionEventMap } from '../types/session.js'
import type { ProjectionDefinition } from './types.js'

export interface MessageNode {
  readonly seq: number
  readonly message: Message
}

export interface MessagesProjectionState {
  readonly nodes: readonly MessageNode[]
  readonly pendingToolCallIds: readonly string[]
  readonly deferred: readonly MessageNode[]
}

function renderTagged(tag: string, content: ContentBlock[], source?: string): ContentBlock[] {
  const open = `<${tag} source="${source ?? 'unknown'}">`
  const close = `</${tag}>`
  return [
    { type: 'text', text: open },
    ...content,
    { type: 'text', text: close },
  ]
}

function pushUserNode(
  state: MessagesProjectionState,
  node: MessageNode,
): MessagesProjectionState {
  if (state.pendingToolCallIds.length > 0) {
    return {
      nodes: state.nodes,
      pendingToolCallIds: state.pendingToolCallIds,
      deferred: [...state.deferred, node],
    }
  }
  return {
    nodes: [...state.nodes, node],
    pendingToolCallIds: state.pendingToolCallIds,
    deferred: state.deferred,
  }
}

function applyCompactionSummary(
  state: MessagesProjectionState,
  event: SessionEvent<'compaction/summary'>,
): MessagesProjectionState {
  const data = event.data as SessionEventMap['compaction/summary']
  const shadowed = new Set<number>(Array.isArray(data.shadowedSeqs) ? data.shadowedSeqs : [])
  const startSeq = data.shadowedRange?.start ?? 0
  const summaryBlocks = data.summary

  const summaryNode: MessageNode | null =
    summaryBlocks && summaryBlocks.length > 0
      ? {
          seq: startSeq,
          message: {
            role: 'user',
            content: renderTagged('context', structuredClone(summaryBlocks), 'compaction'),
          },
        }
      : null

  const nextNodes: MessageNode[] = []
  let inserted = false
  for (const node of state.nodes) {
    if (!inserted && summaryNode && node.seq >= startSeq) {
      nextNodes.push(summaryNode)
      inserted = true
    }
    if (!shadowed.has(node.seq)) {
      nextNodes.push(node)
    }
  }
  if (!inserted && summaryNode) {
    nextNodes.push(summaryNode)
  }

  const nextDeferred = state.deferred.filter((n) => !shadowed.has(n.seq))
  return {
    nodes: nextNodes,
    pendingToolCallIds: state.pendingToolCallIds,
    deferred: nextDeferred,
  }
}

/**
 * 模型上下文消息增量折叠单元（`key: 'messages'`，宿主机内部使用，不走 wire）。
 * 在单事件递增基础上精确保持：
 * 1. 多工具批处理内延后穿插 user/steering/relay/settled 消息，防止破坏 tool_call 配对；
 * 2. compaction/summary 的区间遮蔽与摘要注入；
 * 3. 无关事件（chunk、boundary、approval/asked、inbox splice 等）保持同一对象引用。
 */
export const messagesProjectionDefinition: ProjectionDefinition<'messages', MessagesProjectionState> = {
  key: 'messages',
  stateVersion: 1,
  init: () => ({
    nodes: [],
    pendingToolCallIds: [],
    deferred: [],
  }),
  apply(state, event) {
    switch (event.type) {
      case 'compaction/summary':
        return applyCompactionSummary(state, event as SessionEvent<'compaction/summary'>)

      case 'user/message':
        return pushUserNode(state, {
          seq: event.seq,
          message: { role: 'user', content: structuredClone(event.data.content) },
        })

      case 'assistant/message': {
        if (event.data.content.length === 0) return state
        const cloned = structuredClone(event.data.content) as ContentBlock[]
        const assistantNode: MessageNode = {
          seq: event.seq,
          message: { role: 'assistant', content: cloned },
        }
        // 若上一批仍有悬挂工具调用且新助手响应到达，先清空并冲洗延后消息
        const baseNodes =
          state.pendingToolCallIds.length > 0 && state.deferred.length > 0
            ? [...state.nodes, ...state.deferred, assistantNode]
            : [...state.nodes, assistantNode]

        const nextPending: string[] = []
        for (const block of cloned) {
          if (block.type === 'tool-call') {
            nextPending.push(block.id)
          }
        }
        return {
          nodes: baseNodes,
          pendingToolCallIds: nextPending,
          deferred: [],
        }
      }

      case 'tool/result': {
        const { callId, content, isError } = event.data
        const resultNode: MessageNode = {
          seq: event.seq,
          message: {
            role: 'user',
            content: [{ type: 'tool-result', toolCallId: callId, content, isError }],
          },
        }
        const remaining = state.pendingToolCallIds.filter((id) => id !== callId)
        if (remaining.length === 0 && state.deferred.length > 0) {
          return {
            nodes: [...state.nodes, resultNode, ...state.deferred],
            pendingToolCallIds: remaining,
            deferred: [],
          }
        }
        return {
          nodes: [...state.nodes, resultNode],
          pendingToolCallIds: remaining,
          deferred: state.deferred,
        }
      }

      case 'context/message': {
        const { content, source } = event.data
        return pushUserNode(state, {
          seq: event.seq,
          message: { role: 'user', content: renderTagged('context', structuredClone(content), source) },
        })
      }

      case 'steering/message': {
        const { content, source } = event.data
        return pushUserNode(state, {
          seq: event.seq,
          message: { role: 'user', content: renderTagged('steering', structuredClone(content), source) },
        })
      }

      case 'skill/catalog': {
        if (!event.data.content) return state
        return pushUserNode(state, {
          seq: event.seq,
          message: { role: 'user', content: [{ type: 'text', text: event.data.content }] },
        })
      }

      case 'skill/invoked': {
        if (!event.data.content) return state
        return pushUserNode(state, {
          seq: event.seq,
          message: { role: 'user', content: [{ type: 'text', text: event.data.content }] },
        })
      }

      case 'agent/relay': {
        const { senderName, content } = event.data
        return pushUserNode(state, {
          seq: event.seq,
          message: {
            role: 'user',
            content: renderTagged('agent-message', structuredClone(content), senderName),
          },
        })
      }

      case 'subagent/settled': {
        const { name, stopReason, summary } = event.data
        return pushUserNode(state, {
          seq: event.seq,
          message: {
            role: 'user',
            content: [
              {
                type: 'text',
                text: `<subagent_settled name="${name}" status="${stopReason}">\n${summary}\n</subagent_settled>`,
              },
            ],
          },
        })
      }

      default:
        return state
    }
  },
}

/**
 * 取出增量投影对应的模型消息列表，并对尾部孤立未配对的 deferred 消息兜底冲洗
 */
export function selectProjectedMessages(state: MessagesProjectionState): Message[] {
  const list = state.nodes.map((n) => n.message)
  if (state.deferred.length > 0 && state.pendingToolCallIds.length === 0) {
    for (const d of state.deferred) list.push(d.message)
  }
  return list
}
