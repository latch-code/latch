/** The refusals the runtime throws, and how an agent's own error or exit reads. */
import { AppError } from '@latch-code/sdk'
import { LatchError, RPC, type RpcError } from '../protocol.ts'
import type { ExitInfo } from '../wires/process.ts'
import { isObject } from './helpers.ts'

export function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
/** Where agents put what went wrong when the message is only the JSON-RPC class. */
const REASON_FIELDS = ['message', 'details', 'detail', 'reason', 'error'] as const

function reasonIn(data: unknown): string | undefined {
  const said = isObject(data) ? REASON_FIELDS.map(field => (data as Record<string, unknown>)[field]) : [data]
  return said.find((text): text is string => typeof text === 'string' && text.trim() !== '')?.trim()
}

/**
 * An agent's error as it said it, without the JSON-RPC class every internal error starts with: 「Internal error: …」.
 * One that says only the class has its reason in `data`.
 */
export function agentErrorText(error: RpcError): string {
  if (error.code !== RPC.internal) return error.message
  const said = /^Internal error(?:[:.]\s*|$)([\s\S]*)$/u.exec(error.message)
  if (!said) return error.message
  return said[1]!.trim() || reasonIn(error.data) || error.message
}

/** An error as the person reads it, `words` being its text: with whose it is before it, unless Latch says it. */
export function errorLine(name: string, error: RpcError, words: string): string {
  return error instanceof LatchError ? words : `${name} 返回错误：${words}`
}

/**
 * The agent's service refused the session's own record, as it does for one written under another login: Codex's
 * encrypted reasoning (`invalid_encrypted_content`), Claude's thinking signatures. Read from the raw error, before
 * redaction or clipping.
 */
const NATIVE_HISTORY_REJECTED = /invalid_encrypted_content|invalid [`'"]?signature[`'"]? in [`'"]?thinking[`'"]? block/iu

export function nativeHistoryRejected(error: RpcError): boolean {
  const data = isObject(error.data) ? (error.data as Record<string, unknown>) : undefined
  return [error.message, data?.message, data?.details].some(
    text => typeof text === 'string' && NATIVE_HISTORY_REJECTED.test(text.slice(0, 20_000)),
  )
}

export function codeOf(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined
}

export function steerUnknown(): AppError {
  return new AppError(409, 'steer-unknown', '这条追加是否送达无法确认，没有重发；本轮结束后看回复再决定是否重发')
}

export function cancelledBeforeSend(): AppError {
  return new AppError(409, 'cancelled-before-send', '已在发送给 Harness 之前取消')
}

export function definitionChanged(): AppError {
  return new AppError(409, 'agent-definition-changed', 'Agent 定义已变化，该会话不能继续。请新建会话。')
}

export function accountUnavailable(): AppError {
  return new AppError(409, 'harness-account-unavailable', '这个会话所用的账号已移除或停用，请在模型菜单里换一个账号后再发送。')
}

export function permissionDrift(): AppError {
  return new AppError(409, 'permission-drift', '该会话检测到权限模式漂移，已停止接收输入。请新建会话。')
}

export function outsideProject(): AppError {
  return new AppError(409, 'history-outside-project', '这个会话不在所选项目的主文件夹里。')
}

export function workspaceChanged(): AppError {
  return new AppError(409, 'workspace-changed', '这个会话使用的文件夹已不在项目中或找不到了，不能继续。请新建会话。')
}

export function scopeUnavailable(): AppError {
  return new AppError(400, 'workspace-unavailable', '所选项目的文件夹与这台电脑记录的不一致')
}

export function describeExit(info: ExitInfo): string {
  if (info.error) return info.error
  if (info.signal) return `信号 ${info.signal}`
  return `退出码 ${info.code ?? '未知'}`
}

/** The process went away or stopped answering while the session was being reattached, before a turn existed. */
const START_ERRORS = new Set(['agent-exited', 'agent-timeout'])
/** The agent answered with an error then (a thread in use elsewhere, a malformed answer). */
const REFUSED_ERRORS = new Set(['agent-error', 'agent-protocol'])

/**
 * A prompt refused while its session was being reattached: nothing was recorded, so the answer says so with a code of
 * `NOT_ACCEPTED_5XX` (`agent-start-failed`, `agent-refused`) instead of a 5xx a client must treat as result unknown.
 */
export function notAccepted(error: unknown): unknown {
  if (!(error instanceof AppError)) return error
  if (START_ERRORS.has(error.code)) return new AppError(503, 'agent-start-failed', error.message)
  return REFUSED_ERRORS.has(error.code) ? new AppError(502, 'agent-refused', error.message) : error
}
