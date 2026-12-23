import { types } from 'node:util'
import { isFrozenRows, redactKnownSecrets, timedSync } from '@latch-code/core/node-kit'
import { looksSecret, isSafeMcpUiUri, simulatorInputDetail, simulatorInputOptions, simulatorInputTool } from '@latch-code/protocol'
import type { Approval, DataScope, Message, TaskDetail, ToolDetail } from '@latch-code/protocol'
import type { ConversationText } from '@latch-code/sdk'
import { RecentTexts } from './recent-texts.ts'

const frozenMessageBytes = new WeakMap<Message, number>()
const units = (text?: string) => text?.length ?? 0
const utf8 = (text?: string) => (text ? Buffer.byteLength(text) : 0)

/** A lower bound only. Stop as soon as this message cannot fit, even when most output is in child tools. */
function messageSize(message: Message, limit: number, sizeOf: typeof units): number {
  const known = sizeOf === utf8 ? frozenMessageBytes.get(message) : undefined
  if (known !== undefined) return known
  const reusable = sizeOf === utf8 && isDeepFrozen(message)
  let size = sizeOf(message.text) + sizeOf(message.reasoning) + sizeOf(message.tool?.input) + sizeOf(message.tool?.output)
  const child = message.subagent
  if (child) {
    if (size > limit) return size
    size += sizeOf(child.prompt) + sizeOf(child.result) + sizeOf(child.error)
    for (const step of child.steps) {
      if (size > limit) return size
      size += messageSize(step, limit - size, sizeOf)
    }
    // A child may itself have short-circuited. Never cache a partial count.
    if (size > limit) return size
  }
  if (reusable) frozenMessageBytes.set(message, size)
  return size
}

export function messageTextUnits(message: Message, limit: number): number {
  return messageSize(message, limit, units)
}

/** Rows projected as they are read, for a reader that stops before the last. */
export const rowsFrom = (total: number, at: (index: number) => Message): Iterable<Message> => ({
  *[Symbol.iterator]() {
    for (let index = 0; index < total; index++) yield at(index)
  },
})

function taskTextSize(detail: TaskDetail, rows: Iterable<Message>, limit: number, sizeOf: typeof units): number {
  let size = sizeOf(detail.liveText) + sizeOf(detail.liveReasoning)
  for (const item of detail.queue ?? []) {
    size += sizeOf(item.text)
    if (size > limit) return size
  }
  for (const step of detail.plan ?? []) {
    size += sizeOf(step.content) + sizeOf(step.note)
    if (size > limit) return size
  }
  for (const message of rows) {
    if (size > limit) break
    size += messageSize(message, limit - size, sizeOf)
  }
  return size
}

// Raw UTF-8 takes one to three bytes per UTF-16 unit. Scan bytes only when that can prove an overflow.
// JSON escaping and structure can add bytes, so callers still check the exact encoded size. `rows` are read only as far
// as the answer needs.
export function taskTextExceeds(detail: TaskDetail, limit: number, rows: Iterable<Message> = detail.messages): boolean {
  const length = taskTextSize(detail, rows, limit, units)
  return length > limit || (length * 3 > limit && taskTextSize(detail, rows, limit, utf8) > limit)
}

const PATH_KEYS = new Set([
  'path',
  'filePath',
  'file_path',
  'filename',
  'fileName',
  'folder',
  'folderId',
  'root',
  'rootId',
  'cwd',
  'grantRoot',
  'directory',
  'oldPath',
  'newPath',
])
const STATUS_WORDS = new Set(['ok', 'success', 'error', 'failed', 'completed', 'done', 'saved', 'updated', 'cancelled'])
const VALUE_KEYS = new Set([
  'bytes',
  'count',
  'lines',
  'line',
  'startLine',
  'endLine',
  'offset',
  'length',
  'success',
  'isError',
  'overwrite',
  'append',
  'replaceAll',
  'replace_all',
])
const GROUP_KEYS = new Set(['edits', 'changes', 'files', 'result', 'details', 'metadata'])

/** File-edit payloads are opaque except for paths and bounded control/result metadata. Never used for execution. */
function filePayload(text: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object') return undefined
  } catch {
    return undefined
  }
  // Keep authorized value tokens verbatim. Re-encoding a parsed number would round it or change -0.
  let at = 0
  const white = () => {
    while (/\s/u.test(text[at] ?? '') && at < text.length) at++
  }
  const string = () => {
    const start = at++
    while (at < text.length) {
      const char = text[at++]
      if (char === '\\') at++
      else if (char === '"') return text.slice(start, at)
    }
    throw new Error('incomplete string')
  }
  const visit = (key: string, depth: number): string | undefined => {
    if (depth > 32) throw new Error('deep payload')
    white()
    if (text[at] === '"') {
      const raw = string(),
        value = JSON.parse(raw) as string
      return PATH_KEYS.has(key) || (key === 'status' && STATUS_WORDS.has(value)) ? raw : undefined
    }
    if (text[at] === '{' || text[at] === '[') {
      const object = text[at] === '{',
        close = object ? '}' : ']'
      const visible = key === '' || GROUP_KEYS.has(key)
      const open = text[at++]!
      const parts: string[] = []
      white()
      if (text[at] === close) {
        at++
        return visible ? open + close : undefined
      }
      for (;;) {
        let nextKey = key
        let name = ''
        if (object) {
          white()
          const raw = string()
          nextKey = JSON.parse(raw) as string
          name = raw + ':'
          white()
          at++
        }
        const value = visit(nextKey, depth + 1)
        if (value !== undefined) parts.push(name + value)
        white()
        const delimiter = text[at++]
        if (delimiter === close) return visible && parts.length ? open + parts.join(',') + close : undefined
      }
    }
    const start = at
    while (at < text.length && !/[\s,}\]]/u.test(text[at]!)) at++
    return VALUE_KEYS.has(key) ? text.slice(start, at) : undefined
  }
  try {
    return visit('', 0)
  } catch {
    return undefined
  }
}

const encodedSize = (text: string) => Buffer.byteLength(JSON.stringify(text))

/** Old file-edit history has no safe producer summary. Keep its outcome, never guess arbitrary text is not a file. */
function oldFileOutput(text: string, toolName: string | undefined): string {
  if (toolName === 'write_file' && /^已写入 [^\r\n]*（\d+ 字节）$/u.test(text)) return text
  const structured = filePayload(text)
  if (structured !== undefined) return structured
  if (text.startsWith('APPROVAL_REJECTED:')) return 'APPROVAL_REJECTED:'
  const facts: string[] = []
  const codes: string[] = []
  if (/(?:^|\n\n)TOOL_OUTCOME_UNKNOWN:/u.test(text)) {
    codes.push('TOOL_OUTCOME_UNKNOWN:')
    facts.push('TOOL_OUTCOME_UNKNOWN: 结果未知，请先核对它做了什么。Latch 不会自动重做。')
  }
  if (/(?:^|\n\n)TOOL_NOT_STARTED:/u.test(text)) {
    codes.push('TOOL_NOT_STARTED:')
    facts.push('TOOL_NOT_STARTED: 工具没有开始执行。')
  }
  if (/(?:^|\n\n)TOOL_CANCELLED:/u.test(text)) {
    codes.push('TOOL_CANCELLED:')
    facts.push('TOOL_CANCELLED: 工具已响应取消。已经发生的副作用不会自动撤销。')
  }
  if (text.startsWith('TOOL_ERROR:')) {
    codes.push('TOOL_ERROR:')
    facts.push('TOOL_ERROR: 工具报告失败，详细输出未向此设备显示。')
  }
  if (text.startsWith('用户拒绝了本次工具调用，未执行该操作。')) facts.push('用户拒绝了本次工具调用，未执行该操作。')
  const shown = facts.join('\n\n')
  return encodedSize(shown) <= encodedSize(text) ? shown : codes.join('\n')
}

function isFileEdit(tool: ToolDetail | undefined, name: string | undefined): boolean {
  return tool?.kind === 'edit' || !!tool?.diffs?.length || name === 'write_file'
}

function workToolOutput(tool: ToolDetail, name: string | undefined): string | undefined {
  const { output, outputWithoutFiles } = tool
  if (output === undefined || (outputWithoutFiles === undefined && !isFileEdit(tool, name))) return output
  if (outputWithoutFiles === '' || outputWithoutFiles === output) return outputWithoutFiles
  return outputWithoutFiles !== undefined
    && outputWithoutFiles.length <= output.length * 6
    && encodedSize(outputWithoutFiles) <= encodedSize(output)
    ? outputWithoutFiles
    : oldFileOutput(output, name)
}

export function safeViewUri(uri: string): boolean {
  if (!isSafeMcpUiUri(uri)) return false
  try {
    const decoded = decodeURIComponent(uri)
    return !looksSecret(uri) && !looksSecret(decoded) && redactKnownSecrets(uri) === uri && redactKnownSecrets(decoded) === decoded
  } catch {
    return false
  }
}

/** A saved view predating URI checks must never expose credentials, even to a full-scope device. */
function visibleTool(tool: ToolDetail): ToolDetail {
  if (!tool.mcpApp || safeViewUri(tool.mcpApp.resourceUri)) return tool
  const { mcpApp: _privateView, ...visible } = tool
  return visible
}

function shownTool(original: ToolDetail, name: string | undefined): ToolDetail {
  const tool = visibleTool(original)
  const editing = isFileEdit(tool, name)
  if (!editing && tool.outputWithoutFiles === undefined) return tool
  const { diffs, input, output, outputWithoutFiles: _source, ...rest } = tool
  const paths = [...new Set([...(rest.locations ?? []), ...(diffs?.map(diff => diff.path) ?? [])])]
  const shownInput = input === undefined || !editing ? input : filePayload(input)
  return {
    ...rest,
    ...(paths.length ? { locations: paths } : {}),
    ...(shownInput !== undefined ? { input: shownInput } : {}),
    ...(output !== undefined ? { output: workToolOutput(tool, name) } : {}),
  }
}

function projectedItems<T>(items: T[], project: (item: T, index: number) => T): T[] {
  let shown: T[] | undefined
  items.forEach((item, index) => {
    const projected = project(item, index)
    if (projected !== item) (shown ??= items.slice())[index] = projected
  })
  return shown ?? items
}

function projectedChild(message: Message, project: (message: Message) => Message) {
  if (!message.subagent) return undefined
  const steps = projectedItems(message.subagent.steps, row => project(row))
  return steps === message.subagent.steps ? message.subagent : { ...message.subagent, steps }
}

/** Older tool rows can still carry the original arguments. This is a response-only projection. */
function simulatorInputMessage(message: Message, child: (message: Message) => Message): Message | undefined {
  if (message.role !== 'tool') return undefined
  const input = simulatorInputTool(message.toolName, message.tool?.kind, message.tool?.input, message.tool?.title)
  if (!input) return undefined
  const tool = simulatorInputDetail(input, message.tool?.input, message.tool)
  const { attachments: _attachments, ...rest } = message
  const subagent = projectedChild(message, child)
  return {
    ...rest,
    toolName: `latch-browser.${input}`,
    text: `${tool.title} · ${tool.input}`,
    tool,
    ...(subagent ? { subagent } : {}),
  }
}

function simulatorInputApproval(approval: Approval): Approval | undefined {
  const args = approval.tool?.input ?? approval.arguments
  const input = simulatorInputTool(approval.toolName, approval.tool?.kind, args)
  if (!input) return undefined
  const tool = simulatorInputDetail(input, args, approval.tool)
  const { plan: _plan, ...rest } = approval
  return {
    ...rest,
    toolName: `latch-browser.${input}`,
    reason: tool.title,
    arguments: tool.input,
    tool,
    ...(approval.options ? { options: simulatorInputOptions(approval.options) } : {}),
  }
}

const DEEP_FROZEN_MESSAGES = new WeakSet<object>()
const FROZEN_JSON = new RecentTexts(64 * 1024 * 1024)
const ALL_MESSAGE_CACHE = new WeakMap<Message, Message>()
const SHOWN_MESSAGE_CACHE = new WeakMap<Message, Message>()

function isPlainObject(value: object): boolean {
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** Frozen plain data all the way down: nothing can change it, so what is derived from it may be kept by identity. */
export function isDeepFrozen(value: unknown, depth = 0): boolean {
  if (value === null || typeof value !== 'object') return typeof value !== 'function'
  // A session's rows as its driver keeps them are known by their array: no row is looked at.
  if (DEEP_FROZEN_MESSAGES.has(value) || isFrozenRows(value)) return true
  if (depth > 32 || types.isProxy(value) || !Object.isFrozen(value)) return false
  if (Array.isArray(value) ? Object.getPrototypeOf(value) !== Array.prototype : !isPlainObject(value)) return false
  // Freezing a getter does not freeze the value it will return the next time.
  for (const property of Object.values(Object.getOwnPropertyDescriptors(value)))
    if (!('value' in property) || !isDeepFrozen(property.value, depth + 1)) return false
  DEEP_FROZEN_MESSAGES.add(value)
  return true
}

/**
 * Shared JSON text of a deep-frozen value, computed once across history sizing, entity serialization and native
 * sizing while it is in use. Returns undefined for mutable values so callers serialize them fresh.
 */
export function frozenJson(value: object): string | undefined {
  const cached = FROZEN_JSON.get(value)
  if (cached !== undefined) return cached
  if (!isDeepFrozen(value)) return undefined
  const json = timedSync(
    'response.row',
    () => JSON.stringify(value) ?? 'null',
    text => text.length,
  )
  FROZEN_JSON.set(value, json)
  return json
}

/** For newly projected plain data whose shared members have already passed isDeepFrozen. */
export function deepFreezePlain<T>(value: T): T {
  if (value === null || typeof value !== 'object' || DEEP_FROZEN_MESSAGES.has(value)) return value
  if (!Array.isArray(value) && !isPlainObject(value)) return value
  const children = Array.isArray(value) ? value : Object.values(value)
  for (const child of children) deepFreezePlain(child)
  Object.freeze(value)
  DEEP_FROZEN_MESSAGES.add(value)
  return value
}

function shownMessage(message: Message, child: (message: Message) => Message = shownMessage): Message {
  // A cache hit already proves the whole row was immutable. Never reuse another scope's child projection.
  if (child === shownMessage) {
    const cached = SHOWN_MESSAGE_CACHE.get(message)
    if (cached) return cached
  }
  const useCache = child === shownMessage && isDeepFrozen(message)
  const simulator = simulatorInputMessage(message, child)
  if (simulator) {
    if (useCache) SHOWN_MESSAGE_CACHE.set(message, deepFreezePlain(simulator))
    return simulator
  }
  const tool = message.tool && shownTool(message.tool, message.toolName)
  const editing = isFileEdit(message.tool, message.toolName)
  let text = message.text
  if (message.role === 'tool' && (editing || tool !== message.tool)) {
    if (message.text === message.tool?.output) text = tool?.output ?? ''
    else if (message.text === message.tool?.input) text = tool?.input ?? ''
    else if (message.text !== message.tool?.title && (editing || message.tool?.outputWithoutFiles !== undefined))
      text = oldFileOutput(message.text, message.toolName)
  }
  const subagent = projectedChild(message, child)
  const next =
    text === message.text && tool === message.tool && subagent === message.subagent
      ? message
      : { ...message, text, ...(tool ? { tool } : {}), ...(subagent ? { subagent } : {}) }
  if (useCache) SHOWN_MESSAGE_CACHE.set(message, next === message ? message : deepFreezePlain(next))
  return next
}

/** Provenance remains Host-side even when the device may see every original file byte. */
function allTool(original: ToolDetail): ToolDetail {
  const tool = visibleTool(original)
  if (tool.outputWithoutFiles === undefined) return tool
  const { outputWithoutFiles: _source, ...visible } = tool
  return visible
}

function allMessage(message: Message, child: (message: Message) => Message = allMessage): Message {
  if (child === allMessage) {
    const cached = ALL_MESSAGE_CACHE.get(message)
    if (cached) return cached
  }
  const useCache = child === allMessage && isDeepFrozen(message)
  const simulator = simulatorInputMessage(message, child)
  if (simulator) {
    if (useCache) ALL_MESSAGE_CACHE.set(message, deepFreezePlain(simulator))
    return simulator
  }
  const tool = message.tool && allTool(message.tool),
    subagent = projectedChild(message, child)
  const next =
    tool === message.tool && subagent === message.subagent
      ? message
      : { ...message, ...(tool ? { tool } : {}), ...(subagent ? { subagent } : {}) }
  if (useCache) ALL_MESSAGE_CACHE.set(message, next === message ? message : deepFreezePlain(next))
  return next
}

export function allApproval(approval: Approval): Approval {
  const simulator = simulatorInputApproval(approval)
  if (simulator) return simulator
  const tool = approval.tool && allTool(approval.tool)
  return tool === approval.tool ? approval : { ...approval, tool }
}

const ALL_ARRAY_CACHE = new WeakMap<readonly Message[], Message[]>()
const WORK_ARRAY_CACHE = new WeakMap<readonly Message[], Message[]>()
const FILES_ARRAY_CACHE = new WeakMap<readonly Message[], { scope: string; messages: Message[] }>()

function projectedDetail(
  detail: TaskDetail,
  message: (value: Message) => Message,
  approval: (value: Approval) => Approval,
  arrayCache?: WeakMap<readonly Message[], Message[]>,
): TaskDetail {
  const frozenArray = arrayCache !== undefined && isDeepFrozen(detail.messages)
  let messages = frozenArray ? arrayCache.get(detail.messages) : undefined
  if (!messages) {
    messages = projectedItems(detail.messages, row => message(row))
    if (frozenArray) {
      if (messages !== detail.messages) deepFreezePlain(messages)
      arrayCache.set(detail.messages, messages)
    }
  }
  const approvals = projectedItems(detail.approvals, row => approval(row))
  return messages === detail.messages && approvals === detail.approvals ? detail : { ...detail, messages, approvals }
}

export function allTaskContent(detail: TaskDetail): TaskDetail {
  return projectedDetail(detail, allMessage, allApproval, ALL_ARRAY_CACHE)
}

/** Only for re-projecting an immutable replay record. Keep bounded file provenance off every wire object. */
export function replayProjectionSource(retained: TaskDetail, source: TaskDetail): TaskDetail {
  function restore<T extends Message | Approval>(row: T, original: T): T {
    const safe = original.tool?.outputWithoutFiles
    if (!row.tool || safe === undefined) return row
    const summary = workToolOutput({ ...row.tool, outputWithoutFiles: safe }, row.toolName) ?? ''
    return { ...row, tool: { ...row.tool, outputWithoutFiles: summary } }
  }
  // allTaskContent and the replay copy preserve order, including unnamed and nested tool steps.
  function messages(rows: Message[], originals: Message[]): Message[] {
    return projectedItems(rows, (row, index) => {
      const original = originals[index]!
      if (row === original) return row
      const next = restore(row, original)
      if (!next.subagent) return next
      const steps = messages(next.subagent.steps, original.subagent!.steps)
      return steps === next.subagent.steps ? next : { ...next, subagent: { ...next.subagent, steps } }
    })
  }
  return {
    ...retained,
    messages: messages(retained.messages, source.messages),
    approvals: projectedItems(retained.approvals, (row, index) => restore(row, source.approvals[index]!)),
  }
}

/** Called only at a response boundary, after classification and the final current-device authorization check. */
export function workApproval(approval: Approval): Approval {
  const simulator = simulatorInputApproval(approval)
  if (simulator) return simulator
  const editing = isFileEdit(approval.tool, approval.toolName)
  const { arguments: original, ...rest } = approval
  const args = original !== undefined && editing ? filePayload(original) : original
  const tool = approval.tool && shownTool(approval.tool, approval.toolName)
  if (args === original && tool === approval.tool) return approval
  return { ...rest, ...(args !== undefined ? { arguments: args } : {}), ...(tool ? { tool } : {}) }
}

/** The source remains the Host/driver's unmodified history; scope does not change an approval's real arguments. */
export function workTaskContent(detail: TaskDetail): TaskDetail {
  return projectedDetail(detail, shownMessage, workApproval, WORK_ARRAY_CACHE)
}

/** The keys whose string values name a file, read from a tool's or an approval's arguments. */
const FILE_KEYS = new Set([
  'path',
  'filePath',
  'file_path',
  'filename',
  'fileName',
  'oldPath',
  'newPath',
  'directory',
  'cwd',
  'notebook_path',
  'target_file',
  'absolute_path',
])

function namedPaths(text: string | undefined): { paths: string[]; incomplete: boolean } {
  if (!text) return { paths: [], incomplete: false }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { paths: [], incomplete: true }
  }
  const found: string[] = []
  let incomplete = false
  const visit = (value: unknown, key: string, depth: number) => {
    if (depth > 32 || found.length >= 256) {
      incomplete = true
      return
    }
    if (typeof value === 'string') {
      if (FILE_KEYS.has(key)) found.push(value)
    } else if (Array.isArray(value)) for (const item of value) visit(item, key, depth + 1)
    else if (value && typeof value === 'object') for (const [name, item] of Object.entries(value)) visit(item, name, depth + 1)
  }
  visit(parsed, '', 0)
  return { paths: found, incomplete }
}

/**
 * Whether a tool carries file bytes from somewhere `inside` does not cover: file content (an edit, or output Latch knows
 * holds a file) where any path it names lies outside, where it names none, or where its arguments could not be fully
 * inspected.
 */
function bytesOutside(tool: ToolDetail | undefined, name: string | undefined, inside: (path: string) => boolean, args?: string) {
  const editing = isFileEdit(tool, name)
  if (!editing && tool?.outputWithoutFiles === undefined) return false
  const own = toolPaths(tool)
  const argPaths = namedPaths(args)
  if (own.incomplete || argPaths.incomplete) return true
  const paths = [...own.paths, ...argPaths.paths]
  return paths.length === 0 || paths.some(path => !inside(path))
}

/** The paths a frozen tool names, read once. Whether each lies inside is asked again every time: links can change. */
const TOOL_PATHS = new WeakMap<ToolDetail, { paths: readonly string[]; incomplete: boolean }>()
function toolPaths(tool: ToolDetail | undefined): { paths: readonly string[]; incomplete: boolean } {
  const known = tool && TOOL_PATHS.get(tool)
  if (known) return known
  const input = namedPaths(tool?.input)
  const found = {
    paths: [...(tool?.locations ?? []), ...(tool?.diffs?.map(diff => diff.path) ?? []), ...input.paths],
    incomplete: input.incomplete,
  }
  if (tool && isDeepFrozen(tool)) TOOL_PATHS.set(tool, found)
  return found
}

const FILES_MESSAGE_CACHE = new WeakMap<Message, { scope: string; projected: Message }>()

/**
 * For a device of data scope `files`: a tool's file bytes only when every path it names is inside the session's folders
 * (`inside` resolves symlinks); otherwise what `work` gets, the row without content.
 *
 * When `cacheScope` is provided (resolved roots fingerprint + validation epoch), deep-frozen messages reuse their
 * projected result in O(1) without re-running `inside` or recursing into subagent steps.
 */
export function filesTaskContent(detail: TaskDetail, inside: (path: string) => boolean, cacheScope?: string): TaskDetail {
  const message = (value: Message): Message => {
    if (cacheScope !== undefined) {
      const hit = FILES_MESSAGE_CACHE.get(value)
      if (hit && hit.scope === cacheScope) return hit.projected
    }
    const frozen = cacheScope !== undefined && isDeepFrozen(value)
    const outside = bytesOutside(value.tool, value.toolName, inside)
    // Without subagent steps the row depends on this decision alone, so the shared rows (the same object each time a
    // frozen message is shown) serve. Steps are decided one by one.
    const next = !value.subagent
      ? outside
        ? shownMessage(value)
        : allMessage(value)
      : outside
        ? shownMessage(value, message)
        : allMessage(value, message)
    if (frozen) {
      const stored = next === value ? value : deepFreezePlain(next)
      FILES_MESSAGE_CACHE.set(value, { scope: cacheScope, projected: stored })
      return stored
    }
    return next
  }
  if (cacheScope !== undefined && isDeepFrozen(detail.messages)) {
    const cachedArray = FILES_ARRAY_CACHE.get(detail.messages)
    if (cachedArray && cachedArray.scope === cacheScope) {
      const approvals = projectedItems(detail.approvals, approval => filesApproval(approval, inside))
      return cachedArray.messages === detail.messages && approvals === detail.approvals
        ? detail
        : { ...detail, messages: cachedArray.messages, approvals }
    }
    const messages = projectedItems(detail.messages, row => message(row))
    if (messages !== detail.messages) deepFreezePlain(messages)
    FILES_ARRAY_CACHE.set(detail.messages, { scope: cacheScope, messages })
    const approvals = projectedItems(detail.approvals, approval => filesApproval(approval, inside))
    return messages === detail.messages && approvals === detail.approvals ? detail : { ...detail, messages, approvals }
  }
  return projectedDetail(detail, message, approval => filesApproval(approval, inside))
}

export function filesApproval(approval: Approval, inside: (path: string) => boolean): Approval {
  return bytesOutside(approval.tool, approval.toolName, inside, approval.arguments) ? workApproval(approval) : allApproval(approval)
}

/** Only the output field is shared. Apply the same protections as the device view without formatting tool inputs or diffs. */
export function referenceOutputRows(
  messages: readonly ConversationText[],
  scope: DataScope,
  inside: (path: string) => boolean,
): ConversationText[] {
  const rows: ConversationText[] = []
  for (const message of messages) {
    if (message.role !== 'tool') {
      rows.push(message)
      continue
    }
    const tool = message.tool
    if (!tool?.output || tool.kind === 'think') continue
    const input = simulatorInputTool(message.toolName, tool.kind, tool.input, tool.title)
    const text = input
      ? simulatorInputDetail(input, tool.input, tool).output
      : scope === 'work' || (scope === 'files' && bytesOutside(tool, message.toolName, inside))
        ? workToolOutput(tool, message.toolName)
        : tool.output
    if (text) rows.push({ id: message.id, index: message.index, role: 'tool', state: message.state, text })
  }
  return rows
}
