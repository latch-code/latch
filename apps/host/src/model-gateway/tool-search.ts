// Codex's client tool search for services that do not know the tool type. Codex keeps deferred tools (MCP servers, its
// multi-agent tools) out of a request and offers one `tool_search` it runs itself; the service is offered an ordinary
// function instead, and the tools a search found join the request again. Everything is re-derived from the request's
// own history each time: the gateway keeps nothing between requests.
import { invalidReply, invalidRequest, object } from './ir.ts'
import { checkedArguments, exactJson } from './json.ts'

/** The function a client tool search becomes. `latch_` names are reserved: no harness tool goes out under this one. */
export const SEARCH_TOOL = 'latch_tool_search'

/** How a found tool is named in the search's result text: as the service will see it. */
export type FoundLabel = (tool: { name: string; namespace?: string; kind: 'function' | 'custom' }) => string

const MAX_PENDING = 16 * 1024 * 1024

const isClient = (value: unknown, type: string): boolean => {
  const item = object(value)
  return item?.type === type && item.execution === 'client'
}

/** Whether a Responses request uses client tool search: the tool itself, or a search in its history. */
export function usesClientSearch(fields: Record<string, unknown>): boolean {
  return (
    (Array.isArray(fields.tools) && fields.tools.some(tool => isClient(tool, 'tool_search')))
    || (Array.isArray(fields.input)
      && fields.input.some(item => isClient(item, 'tool_search_call') || isClient(item, 'tool_search_output')))
  )
}

const text = (value: unknown, what: string): string => {
  if (typeof value !== 'string' || !value || value.length > 1024) throw invalidRequest(`${what}格式无效`)
  return value
}

/** A found tool as the service is offered it: what only Codex reads (`defer_loading`) is left out. */
function offered(raw: unknown): Record<string, unknown> {
  const tool = object(raw)
  if (!tool || (tool.type !== 'function' && tool.type !== 'custom')) throw invalidRequest('工具搜索结果中的工具格式无效')
  text(tool.name, '工具名称')
  const { defer_loading: _deferred, ...kept } = tool
  return kept
}

/** The declared and found tools, merged by namespace and name so a tool found twice is offered once. */
class Offered {
  readonly tools: unknown[]
  private readonly plain = new Set<string>()
  private readonly spaces = new Map<string, { names: Set<string>; tools: unknown[] }>()

  constructor(declared: unknown[]) {
    this.tools = declared.map(raw => {
      const tool = object(raw)
      if (tool?.type === 'namespace' && typeof tool.name === 'string' && Array.isArray(tool.tools)) {
        const copy = { ...tool, tools: [...tool.tools] }
        this.spaces.set(tool.name, { names: new Set(tool.tools.map(inner => String(object(inner)?.name))), tools: copy.tools })
        return copy
      }
      if ((tool?.type === 'function' || tool?.type === 'custom') && typeof tool.name === 'string') this.plain.add(tool.name)
      return raw
    })
  }

  /** Adds what a search found; returns each found tool's identity, whether it was new or not. */
  add(found: unknown[]): Array<{ name: string; namespace?: string; kind: 'function' | 'custom' }> {
    const loaded: Array<{ name: string; namespace?: string; kind: 'function' | 'custom' }> = []
    for (const raw of found) {
      const entry = object(raw)
      if (entry?.type === 'namespace') {
        const namespace = text(entry.name, '工具命名空间')
        if (!Array.isArray(entry.tools)) throw invalidRequest('工具搜索结果中的命名空间格式无效')
        let space = this.spaces.get(namespace)
        if (!space) {
          const { defer_loading: _deferred, tools: _tools, ...fields } = entry
          const copy = { ...fields, tools: [] as unknown[] }
          space = { names: new Set(), tools: copy.tools }
          this.spaces.set(namespace, space)
          this.tools.push(copy)
        }
        for (const inner of entry.tools) {
          const tool = offered(inner)
          const name = tool.name as string
          loaded.push({ name, namespace, kind: tool.type as 'function' | 'custom' })
          if (space.names.has(name)) continue
          space.names.add(name)
          space.tools.push(tool)
        }
        continue
      }
      const tool = offered(raw)
      const name = tool.name as string
      if (name === SEARCH_TOOL) throw invalidRequest('工具名称无法无歧义地转换')
      loaded.push({ name, kind: tool.type as 'function' | 'custom' })
      if (this.plain.has(name)) continue
      this.plain.add(name)
      this.tools.push(tool)
    }
    return loaded
  }
}

const defaultLabel: FoundLabel = tool => (tool.namespace ? `${tool.namespace}.${tool.name}` : tool.name)

/**
 * A Responses request with client tool search put as plain function calling, still in Responses JSON: the search tool
 * becomes `SEARCH_TOOL`, a search in the history becomes that function's call and result, and every tool a search found
 * is offered again. `body` is read with exact numbers (`exactJson`) and not changed.
 */
export function searchAsFunction(body: Record<string, unknown>, label: FoundLabel = defaultLabel): Record<string, unknown> {
  const declared = Array.isArray(body.tools) ? body.tools : []
  for (const raw of declared) {
    const tool = object(raw)
    if ((tool?.type === 'function' || tool?.type === 'custom') && tool.name === SEARCH_TOOL)
      throw invalidRequest('工具名称无法无歧义地转换')
  }
  const tools = new Offered(
    declared.map(raw => {
      if (!isClient(raw, 'tool_search')) return raw
      const tool = object(raw)!
      return {
        type: 'function',
        name: SEARCH_TOOL,
        ...(typeof tool.description === 'string' ? { description: tool.description } : {}),
        parameters: object(tool.parameters) ?? { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
        strict: false,
      }
    }),
  )
  const input = Array.isArray(body.input)
    ? body.input.map(raw => {
        const item = object(raw)
        if (!item) return raw
        if ((item.type === 'function_call' || item.type === 'custom_tool_call') && item.name === SEARCH_TOOL && item.namespace == null)
          throw invalidRequest('工具名称无法无歧义地转换')
        if (isClient(item, 'tool_search_call')) {
          const fields = object(item.arguments)
          if (!fields) throw invalidRequest('工具搜索的参数格式无效')
          return { type: 'function_call', call_id: text(item.call_id, '工具调用 ID'), name: SEARCH_TOOL, arguments: JSON.stringify(fields) }
        }
        if (isClient(item, 'tool_search_output')) {
          if (!Array.isArray(item.tools)) throw invalidRequest('工具搜索结果格式无效')
          const loaded = tools.add(item.tools)
          return {
            type: 'function_call_output',
            call_id: text(item.call_id, '工具调用 ID'),
            output: loaded.length
              ? `Loaded ${loaded.length} tools, callable from now on: ${loaded.map(label).join(', ')}`
              : 'No matching tools were found.',
          }
        }
        return raw
      })
    : body.input
  return { ...body, ...(input !== undefined ? { input } : {}), ...(tools.tools.length ? { tools: tools.tools } : {}) }
}

/**
 * A service's call of `SEARCH_TOOL` as the `tool_search_call` Codex runs, or undefined for any other item. `final`: the
 * item is complete, so its arguments must be a JSON object; an item still under way carries none yet.
 */
export function searchCall(value: unknown, final: boolean): Record<string, unknown> | undefined {
  const item = object(value)
  if (item?.type !== 'function_call' || item.name !== SEARCH_TOOL || item.namespace != null) return undefined
  let fields: unknown = {}
  if (final) {
    if (typeof item.arguments !== 'string') throw invalidReply('工具搜索的参数不是完整 JSON')
    checkedArguments(item.arguments, value => value)
    fields = exactJson(item.arguments)
  }
  return {
    type: 'tool_search_call',
    ...(item.id !== undefined ? { id: item.id } : {}),
    call_id: item.call_id,
    status: final ? (item.status ?? 'completed') : (item.status ?? 'in_progress'),
    execution: 'client',
    arguments: fields,
  }
}

/** A response's output with every call of `SEARCH_TOOL` as a `tool_search_call`; undefined when there is none. */
function searchOutput(response: Record<string, unknown>, final: boolean): unknown[] | undefined {
  if (!Array.isArray(response.output)) return undefined
  let changed = false
  const output = response.output.map(item => {
    const call = searchCall(item, final)
    if (call) changed = true
    return call ?? item
  })
  return changed ? output : undefined
}

/**
 * A Responses service's reply, as it passes, with its calls of `SEARCH_TOOL` as `tool_search_call` items and their
 * argument events left out; every other event goes on byte for byte. Throws, as an invalid reply, when a finished call
 * carries no JSON object.
 */
export class SearchReply {
  private readonly decoder = new TextDecoder()
  private pending = ''
  private readonly calls = new Set<string>()

  constructor(private readonly stream: boolean) {}

  feed(chunk: Uint8Array): string {
    this.pending += this.decoder.decode(chunk, { stream: true })
    if (this.pending.length > MAX_PENDING) throw invalidReply('模型回复超出转换大小限制')
    if (!this.stream) return ''
    let output = ''
    for (;;) {
      const end = /\r?\n\r?\n/u.exec(this.pending)
      if (!end) return output
      const frame = this.pending.slice(0, end.index + end[0].length)
      this.pending = this.pending.slice(frame.length)
      output += this.frame(frame)
    }
  }

  end(): string {
    const rest = this.pending + this.decoder.decode()
    this.pending = ''
    if (this.stream) return rest ? this.frame(rest) : ''
    let body: unknown
    try {
      body = exactJson(rest)
    } catch {
      return rest
    }
    const response = object(body)
    const output = response ? searchOutput(response, response.status === 'completed') : undefined
    return output ? JSON.stringify({ ...response, output }) : rest
  }

  private frame(frame: string): string {
    const lines = frame.split(/\r?\n/u)
    const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(line.startsWith('data: ') ? 6 : 5))
    if (!data.length) return frame
    let event: Record<string, unknown> | undefined
    try {
      event = object(exactJson(data.join('\n')))
    } catch {
      return frame
    }
    if (!event || typeof event.type !== 'string') return frame
    const named = lines.find(line => line.startsWith('event:'))
    const write = (fields: Record<string, unknown>) => `${named ? `${named}\n` : ''}data: ${JSON.stringify(fields)}\n\n`
    const type = event.type
    if (type === 'response.output_item.added' || type === 'response.output_item.done') {
      const call = searchCall(event.item, type === 'response.output_item.done')
      if (!call) return frame
      if (typeof call.id === 'string') this.calls.add(call.id)
      return write({ ...event, item: call })
    }
    if (type === 'response.function_call_arguments.delta' || type === 'response.function_call_arguments.done')
      return typeof event.item_id === 'string' && this.calls.has(event.item_id) ? '' : frame
    const response = object(event.response)
    const output = response ? searchOutput(response, type === 'response.completed') : undefined
    return output ? write({ ...event, response: { ...response, output } }) : frame
  }
}
