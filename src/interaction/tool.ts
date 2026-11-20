import type { Context } from 'cordis'
import type { ToolDefinition, ToolExecution } from '../tools/index.js'
import { UserQuestionError, type AskUserQuestionItem } from './types.js'

export const ASK_USER_QUESTION = 'ask_user_question'

export interface AskUserQuestionToolArgs {
  questions: Array<{
    id?: string
    header?: string
    question: string
    detail?: string
    options?: Array<{ label: string; description?: string }>
    multiSelect?: boolean
  }>
}

/**
 * 模型可见的结构化提问工具 `ask_user_question`（对标官方 @deepseek-ai/dsh-tool-ask-user）
 */
export function createAskUserQuestionTool(ctx: Context): ToolDefinition<AskUserQuestionToolArgs> {
  return {
    name: ASK_USER_QUESTION,
    description:
      'Ask the user one or more structured clarifying questions when requirements are ambiguous or a design decision needs human input. ' +
      'Provide concise options (single-select by default, or multiSelect: true when multiple choices apply). ' +
      'The user may select from the options or supply a custom text answer.',
    parameters: {
      type: 'object',
      properties: {
        questions: {
          type: 'array',
          description: 'One or more structured questions to present to the user.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Optional stable question id (auto-assigned if omitted).' },
              header: { type: 'string', description: 'Optional short section heading.' },
              question: { type: 'string', description: 'The question to display to the user.' },
              detail: { type: 'string', description: 'Optional supporting context or markdown detail.' },
              multiSelect: { type: 'boolean', description: 'Allow selecting multiple options (default false).' },
              options: {
                type: 'array',
                description: 'Selectable choices for the user.',
                items: {
                  type: 'object',
                  properties: {
                    label: { type: 'string', description: 'Short option label.' },
                    description: { type: 'string', description: 'Optional explanation of this choice.' },
                  },
                  required: ['label'],
                },
              },
            },
            required: ['question'],
          },
        },
      },
      required: ['questions'],
    },
    async execute(args: AskUserQuestionToolArgs, exec?: ToolExecution): Promise<string> {
      const session = exec?.session
      if (!session) {
        throw new Error(`${ASK_USER_QUESTION} requires an active session`)
      }
      const service = ctx.get('userQuestions')
      if (!service) {
        throw new Error(`${ASK_USER_QUESTION} requires ctx.userQuestions service`)
      }

      const rawQuestions = Array.isArray(args.questions) ? args.questions : []
      const normalized: AskUserQuestionItem[] = rawQuestions.map((q, idx) => ({
        id: q.id?.trim() || `q_${idx + 1}`,
        header: q.header,
        question: q.question,
        detail: q.detail,
        options: q.options,
        multiSelect: q.multiSelect,
      }))

      try {
        const result = await service.ask({
          session,
          callId: exec?.callId,
          questions: normalized,
          signal: exec?.signal,
        })

        const lines: string[] = ['User answered your question(s):']
        for (const q of normalized) {
          const item = result.answers.find((a) => a.id === q.id)
          if (!item || (item.selected.length === 0 && !item.custom)) {
            lines.push(`- [${q.id}] ${q.question}: (skipped)`)
            continue
          }
          const parts: string[] = []
          if (item.selected.length > 0) {
            parts.push(item.selected.join(', '))
          }
          if (item.custom) {
            parts.push(`Custom: ${item.custom}`)
          }
          lines.push(`- [${q.id}] ${q.question}: ${parts.join(' | ')}`)
        }
        return lines.join('\n')
      } catch (err: unknown) {
        if (err instanceof UserQuestionError && err.code === 'ASK_CANCELLED') {
          throw new Error('The user dismissed the question card without answering. Wait for their next message.')
        }
        throw err
      }
    },
  }
}
