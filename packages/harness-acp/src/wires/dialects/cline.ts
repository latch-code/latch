/**
 * Cline CLI over ACP reads a session's mode only as it builds the session: at the first prompt, and as `act` when it opens
 * one again. A mode chosen later it reports, but goes on in the one before. Its own terminal builds the session again for
 * that; over ACP a choice of provider does, also of the one the session has, and the conversation stays. Read in the
 * source of 3.0.77; nothing here has been checked against a running program.
 */
import { z } from 'zod'
import { LatchError, RpcError } from '../../protocol.ts'
import type { AcpDialectFactory } from '../dialect.ts'

const SET_OPTION = 'session/set_config_option'
/** It ends the session's work first and reads the conversation. */
const REBUILD_MS = 15_000

const opened = z.object({ sessionId: z.string() })
const reported = z.object({ configOptions: z.array(z.unknown()) })
const option = z.object({ id: z.enum(['mode', 'provider']), currentValue: z.string().min(1).max(256) })
const setOption = z.object({ sessionId: z.string(), configId: z.string() })

interface Session {
  mode?: string
  provider?: string
  /** The mode it was built in; absent until a prompt builds it. */
  built?: string | undefined
}

export const clineDialect: AcpDialectFactory = io => {
  const sessions = new Map<string, Session>()
  const learn = (sessionId: string, answer: unknown): Session => {
    const session = sessions.get(sessionId) ?? {}
    for (const item of reported.safeParse(answer).data?.configOptions ?? []) {
      const { data } = option.safeParse(item)
      if (data) session[data.id] = data.currentValue
    }
    sessions.set(sessionId, session)
    return session
  }
  const set = (sessionId: string, configId: keyof Session, value: string) =>
    io.request(SET_OPTION, { sessionId, configId, value }, REBUILD_MS)

  /** `session` was built in another mode than the one it now reports. */
  const rebuild = async (sessionId: string, session: Session, built: string): Promise<unknown> => {
    try {
      if (session.provider === undefined) throw new LatchError('没有读到它的 provider')
      const answer = await set(sessionId, 'provider', session.provider)
      learn(sessionId, answer).built = undefined
      return answer
    } catch (error) {
      if (!(error instanceof RpcError)) throw error
      // What it reports is to be what it does.
      await set(sessionId, 'mode', built).then(
        answer => learn(sessionId, answer),
        () => {},
      )
      throw new LatchError(`Cline 没有按新的模式重建会话，会话仍在 ${built} 模式：${error.message}`)
    }
  }

  return {
    support: () => ({}),
    prompt(params) {
      const session = sessions.get(String(params.sessionId))
      if (session) session.built ??= session.mode
      return params
    },
    async taken(method, params, answer) {
      if (method === 'session/new') {
        const { data } = opened.safeParse(answer)
        if (data) learn(data.sessionId, answer)
      } else if (method === 'session/load') {
        const { data } = opened.safeParse(params)
        if (data) {
          const session = learn(data.sessionId, answer)
          session.built = session.mode
        }
      } else if (method === SET_OPTION) {
        const { data } = setOption.safeParse(params)
        if (!data) return answer
        const session = learn(data.sessionId, answer)
        if (data.configId === 'provider') session.built = undefined
        else if (session.built !== undefined && session.mode !== undefined && session.mode !== session.built)
          return rebuild(data.sessionId, session, session.built)
      }
      return answer
    },
  }
}
