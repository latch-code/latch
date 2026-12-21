import { mkdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { connect } from 'node:http2'
import { AppError } from '@latch-code/sdk'
import { writeFileAtomic } from '@latch-code/core/node-kit'
import {
  apnsConfigPath,
  appleSender,
  checkApnsKey,
  readApnsDirectPrivateKey,
  readApnsFile,
  type ApnsDirectInput,
  type ApnsDirectUpdateInput,
  type ApnsFileSummary,
  type AppleSend,
  type PushEnvironment,
} from './apple-push.ts'
import type { FetchLike } from './egress.ts'
import type { RelayPushBridges } from './relay-push.ts'

export interface PushTransportState {
  state: 'ready' | 'not-configured' | 'unusable'
  via?: 'direct' | 'relay-bridge'
  /** The bridge was found on one of the person's relays, not named in identity/apns.json. */
  automatic?: true
}

/**
 * Which way lock-screen pushes leave this Host, decided per send: identity/apns.json (a direct Apple key, or a relay
 * bridge it names) first; without that file, the bridge of one of the person's own relays; otherwise none. The file is
 * read at start and again whenever 设置 writes or removes it, so a change applies without restarting the Host.
 */
export class PushTransport {
  private explicit?: AppleSend
  private explicitState: 'none' | 'ready' | 'unusable' = 'none'
  private summary?: ApnsFileSummary
  private tail: Promise<unknown> = Promise.resolve()
  readonly send: AppleSend
  constructor(
    private readonly dataDir: string,
    private readonly options: {
      bridges?: RelayPushBridges
      connectApple?: typeof connect
      fetchBridge?: FetchLike
      log?(message: string): void
      changed?(): void
    } = {},
  ) {
    const send = ((message, signal) => {
      const current = this.current()
      return current ? current(message, signal) : Promise.resolve('retry' as const)
    }) as AppleSend
    Object.defineProperty(send, 'mode', { get: () => this.current()?.mode })
    Object.defineProperty(send, 'environment', { get: () => this.current()?.environment })
    send.close = () => this.close()
    this.send = send
  }
  private current(): AppleSend | undefined {
    if (this.explicitState !== 'none') return this.explicit
    return this.options.bridges?.ready() ? this.options.bridges.send : undefined
  }
  /** Reads identity/apns.json again. A file that cannot be used stops pushes and says `unusable`; it is never skipped. */
  load(): Promise<void> {
    const run = this.tail.then(async () => {
      let next: AppleSend | undefined
      let state: 'none' | 'ready' | 'unusable' = 'none'
      let summary: ApnsFileSummary | undefined
      try {
        next = await appleSender(this.dataDir, this.options.connectApple, this.options.fetchBridge)
        summary = next ? await readApnsFile(this.dataDir).catch(() => undefined) : undefined
        state = next ? 'ready' : 'none'
      } catch {
        this.options.log?.('Apple 推送配置文件无法使用，后台通知已停用。')
        state = 'unusable'
        summary = undefined
      }
      const previous = this.explicit
      this.explicit = next
      this.explicitState = state
      this.summary = summary
      if (previous && previous !== next) previous.close?.()
      this.options.changed?.()
    })
    this.tail = run.catch(() => {})
    return run
  }
  state(): PushTransportState {
    if (this.explicitState === 'unusable') return { state: 'unusable' }
    if (this.explicitState === 'ready') return { state: 'ready', via: this.explicit?.mode ?? 'direct' }
    if (this.options.bridges?.ready()) return { state: 'ready', via: 'relay-bridge', automatic: true }
    return { state: 'not-configured' }
  }
  ready(): boolean {
    return this.current() !== undefined
  }
  /** The environment a phone that never said its own is tried in first. */
  defaultEnvironment(): PushEnvironment | undefined {
    return this.current()?.environment
  }
  /** identity/apns.json without its private key, for this Mac's settings only. */
  file(): ApnsFileSummary | undefined {
    return this.summary
  }
  /** Resolves and validates a direct APNs update, reusing the saved 0600 private key when omitted. */
  async prepareDirect(input: ApnsDirectUpdateInput): Promise<ApnsDirectInput> {
    let privateKey = input.privateKey
    if (privateKey === undefined) {
      try {
        privateKey = await readApnsDirectPrivateKey(this.dataDir)
      } catch {
        privateKey = undefined
      }
      if (!privateKey) throw new AppError(400, 'push-key-invalid', '请选择 Apple 提供的 .p8 推送密钥文件。')
    }
    checkApnsKey(privateKey)
    return {
      environment: input.environment,
      teamId: input.teamId,
      keyId: input.keyId,
      privateKey,
      ...(input.topic ? { topic: input.topic } : {}),
    }
  }
  /** Writes a direct Apple key as identity/apns.json (0600) and applies it. */
  async saveDirect(input: ApnsDirectInput): Promise<void> {
    checkApnsKey(input.privateKey)
    await mkdir(join(this.dataDir, 'identity'), { recursive: true, mode: 0o700 })
    await writeFileAtomic(apnsConfigPath(this.dataDir), `${JSON.stringify(input)}\n`)
    await this.load()
  }
  /** Removes identity/apns.json and applies that: pushes fall back to a relay bridge, if any. */
  async removeFile(): Promise<void> {
    await unlink(apnsConfigPath(this.dataDir)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    await this.load()
  }
  close(): void {
    this.explicit?.close?.()
    this.options.bridges?.close()
  }
}
