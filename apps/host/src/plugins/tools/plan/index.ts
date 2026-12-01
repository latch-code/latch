import type { HarnessPlugin, ToolDefinition } from '@latch-code/sdk'

const STATUSES: ReadonlySet<string> = new Set(['pending', 'in_progress', 'completed', 'skipped', 'failed'])
const PRIORITIES: ReadonlySet<string> = new Set(['high', 'medium', 'low'])
const MAX_STEPS = 50
const MAX_TITLE_CHARS = 500
const MAX_NOTE_CHARS = 300

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Built-in session checklist tool (`update_plan`). Only the Host-owned instance is R0; it writes no files and sends no
 * network traffic, only updating the session's live checklist in `StandardRuntime`.
 */
export function createPlanPlugin(): HarnessPlugin {
  const tool: ToolDefinition = {
    name: 'update_plan',
    title: '更新任务清单',
    kind: 'other',
    description:
      'Show or update your live step-by-step checklist for multi-step work. Always send the full ordered list of steps (`steps`); each call replaces the previous list. Mark active step(s) `in_progress`, finished steps `completed`, upcoming steps `pending`, and skipped or failed steps `skipped` or `failed`. Skip it for trivial 1-2 step questions.',
    requiresApproval: false,
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['steps'],
      properties: {
        steps: {
          type: 'array',
          maxItems: MAX_STEPS,
          description: 'Full ordered list of steps for the current task (replaces the previous list).',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['title', 'status'],
            properties: {
              title: { type: 'string', minLength: 1, maxLength: MAX_TITLE_CHARS },
              status: { type: 'string', enum: ['pending', 'in_progress', 'completed', 'skipped', 'failed'] },
              priority: { type: 'string', enum: ['high', 'medium', 'low'] },
              note: { type: 'string', maxLength: MAX_NOTE_CHARS },
            },
          },
        },
      },
    },
    async execute(args, context) {
      await Promise.resolve()
      context.signal.throwIfAborted()
      if (!isRecord(args) || Object.keys(args).some(key => key !== 'steps') || !Array.isArray(args.steps)) {
        throw new Error('update_plan requires a `steps` array.')
      }
      if (args.steps.length > MAX_STEPS) {
        throw new Error(`steps must contain at most ${MAX_STEPS} items.`)
      }
      for (const [index, step] of args.steps.entries()) {
        if (!isRecord(step)) throw new Error(`steps[${index}] must be an object.`)
        for (const key of Object.keys(step)) {
          if (key !== 'title' && key !== 'status' && key !== 'priority' && key !== 'note') {
            throw new Error(`steps[${index}] contains unknown field "${key}".`)
          }
        }
        if (typeof step.title !== 'string' || !step.title.trim() || step.title.length > MAX_TITLE_CHARS) {
          throw new Error(`steps[${index}].title must be a non-empty string up to ${MAX_TITLE_CHARS} characters.`)
        }
        if (typeof step.status !== 'string' || !STATUSES.has(step.status)) {
          throw new Error(`steps[${index}].status must be pending, in_progress, completed, skipped or failed.`)
        }
        if (step.priority !== undefined && (typeof step.priority !== 'string' || !PRIORITIES.has(step.priority))) {
          throw new Error(`steps[${index}].priority must be high, medium or low.`)
        }
        if (step.note !== undefined && (typeof step.note !== 'string' || step.note.length > MAX_NOTE_CHARS)) {
          throw new Error(`steps[${index}].note must be a string up to ${MAX_NOTE_CHARS} characters.`)
        }
      }
      return { text: 'OK' }
    },
  }
  return {
    id: 'agent-plan',
    name: '任务清单',
    version: '0.1.0',
    description: '内置 Agent 的步骤与进度清单，仅更新当前会话的计划状态。',
    activate(context) {
      context.registerTool(tool)
    },
  }
}
