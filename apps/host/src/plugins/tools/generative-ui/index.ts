import {
  GENERATIVE_UI_GUIDE,
  GENERATIVE_UI_LIMITS,
  RENDER_UI_TOOL_NAME,
  summarizeLatchUi,
  validateLatchUiDocument,
} from '@latch-code/protocol'
import type { HarnessPlugin, ToolDefinition } from '@latch-code/sdk'

/**
 * Built-in inline Generative UI display tool (`render_ui`). Only the Host-owned instance is R0; it writes no files
 * and sends no network traffic, returning a validated declarative component tree or sandboxed widget payload for
 * inline rendering in Latch conversations.
 */
export function createGenerativeUiPlugin(): HarnessPlugin {
  const tool: ToolDefinition = {
    name: RENDER_UI_TOOL_NAME,
    title: '呈现交互视图',
    kind: 'other',
    description:
      'Render inline Latch Generative UI in the conversation: either a declarative component document (`kind: "declarative"`, with optional stable `id`, `state`, `controls`, `metrics`, `facts`, `table` (supports `selectBind`), `chart` (supports reactive `valueExpr`/`valuesExpr`/`cellsExpr`), `progress`, `list`, `diff`, `tabs`, `collapse`, `callout`, `code`, `text`, `actions`, `form`) or a self-contained HTML widget (`kind: "widget"`, with optional stable `id`, `title`, `summary`, `html`, `height?`). Skip for short prose answers. Never include secrets, credentials, external network URLs, or fake approval/login UI.',
    requiresApproval: false,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        version: { type: 'integer', enum: [1] },
        kind: { type: 'string', enum: ['declarative', 'widget'] },
        id: { type: 'string', maxLength: GENERATIVE_UI_LIMITS.maxIdChars },
        title: { type: 'string', maxLength: GENERATIVE_UI_LIMITS.maxTitleChars },
        subtitle: { type: 'string', maxLength: GENERATIVE_UI_LIMITS.maxSubtitleChars },
        summary: { type: 'string', maxLength: GENERATIVE_UI_LIMITS.maxSummaryChars },
        state: { type: 'object', additionalProperties: true },
        blocks: { type: 'array', minItems: 1, maxItems: GENERATIVE_UI_LIMITS.maxBlocks, items: { type: 'object' } },
        html: { type: 'string', maxLength: GENERATIVE_UI_LIMITS.maxWidgetBytes },
        height: { type: 'integer', minimum: GENERATIVE_UI_LIMITS.minWidgetHeight, maximum: GENERATIVE_UI_LIMITS.maxWidgetHeight },
      },
    },
    async execute(args, context) {
      await Promise.resolve()
      context.signal.throwIfAborted()
      const checked = validateLatchUiDocument(args)
      if (!checked.ok) throw new Error(`Invalid Generative UI document: ${checked.error}`)
      const summary = summarizeLatchUi(checked.document)
      const note =
        checked.document.kind === 'widget'
          ? `Rendered interactive widget "${checked.document.title}".`
          : `Rendered interactive UI${checked.document.title ? ` "${checked.document.title}"` : ''}.`
      const text = summary ? `${note}\n${summary}` : note
      return {
        text,
        textWithoutFiles: note,
        ui: checked.document,
      }
    },
  }
  return {
    id: 'generative-ui',
    name: '交互视图',
    version: '0.1.0',
    description: '在对话内联呈现声明式图表、表格、响应式控件、表单与隔离交互画布。',
    activate(context) {
      context.registerTool(tool)
      context.registerSkill({
        id: 'latch-generative-ui',
        name: 'Latch Generative UI',
        description: 'Inline declarative metrics, charts, sortable tables, reactive controls, forms, and sandboxed widgets.',
        content: GENERATIVE_UI_GUIDE,
      })
    },
  }
}
