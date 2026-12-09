import { CONNECTION_COPY } from '../core/hostState.ts'
import { defineCopy } from '../core/i18n.ts'
import { computerName } from '../core/securityCopy.ts'

type Connection = 'offline' | 'reconnecting' | 'connecting' | 'connected'

const COPY = defineCopy(
  {
    connecting: (computer: string) => `正在连接 ${computer}`,
  },
  {
    connecting: (computer: string) => `Connecting to ${computer}`,
  },
)

/**
 * Whether 我的 Agent may write now. The Host connection decides, as it does for the main composer: while the Host restarts
 * or the link drops the browser is still online, and a write would only wait for its timeout.
 */
export const reachesHost = (connection: Connection): boolean => connection === 'connected'

/** Why writes wait, in a few words, while the Host is not connected; undefined once it is. */
export function unreachableWords(connection: Connection, hostName?: string): string | undefined {
  if (connection === 'connected') return undefined
  if (connection === 'offline') return CONNECTION_COPY.offline
  const computer = computerName(hostName)
  return connection === 'connecting' ? COPY.connecting(computer) : CONNECTION_COPY.reconnecting(computer)
}
