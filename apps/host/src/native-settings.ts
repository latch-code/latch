import type { LocalNetworkAccess, NativeLinkInfo, NativeRelayTest } from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { canonicalJson, sha256Hex } from '@latch-code/core/node-kit'
import { EDGE_RELAY_AVAILABLE } from '@latch-code/link-wire'
import type { startNativeHost } from './native.ts'
import { classify, type HostRelayController } from './relay/controller.ts'
import { selectAutoDirect } from './native-network.ts'
import type { NativeNetworkSnapshot } from './native-network-backend.ts'
import {
  assertRelayUsable,
  relayAddressValid,
  relayAvailable,
  relayKeyHash,
  relayUsable,
  relayNodeFields,
  type RelayProfiles,
  type NativeDirect,
  type PendingRelay,
  type RelayProfileInput,
} from './relay/profiles.ts'
import type { AuditActor, AuditLog, StepupMethod } from './audit.ts'
import type { HostRelayDirectory } from './relay/directory.ts'
import { saveRelayFile } from './relay/save-relay-file.ts'

type NativeHost = Awaited<ReturnType<typeof startNativeHost>>
type RelayAddition = { base: string; input: RelayProfileInput; request: Omit<PendingRelay, 'profile'> }

/**
 * The phone-access lifecycle. The LAN listener binds a physical private address by itself and is open while the pairing
 * sheet has a QR out or a phone can use it; nothing turns it on but that. A listener fixed by the Host's start options
 * stays as it was started. The Host never returns relay registration keys or route seeds.
 */
export class NativeSettings {
  private changes = Promise.resolve()
  private opening = 0
  private lastPort = 0
  private adding = false
  constructor(
    private readonly options: {
      profiles: RelayProfiles
      native: NativeHost
      controller: HostRelayController
      audit: AuditLog
      directory?: HostRelayDirectory
      relayFilesHome?: string | undefined
      managedDirect?: { host: string; port: number }
      /** The Host runs from a source checkout with the relay setup commands. */
      sourceCheckout?: boolean
      /** When this Host last signed a book containing a relay's current configuration. */
      bookIssuedAt?(relayId: string): number | undefined
      /** A QR is out, or a phone it let in has not finished. */
      pairing(): boolean
      /** A paired phone exists, or a removed one has yet to read its tombstone. */
      reachable(): boolean
      changed?(): void
      /** macOS Local Network access as the network watcher sees it. */
      localNetwork?(): LocalNetworkAccess | undefined
      resolveDirect?(direct: NativeDirect, current: NativeDirect | null): Promise<NativeDirect | undefined>
    },
  ) {}
  info(deviceId?: string): NativeLinkInfo {
    const statuses = this.options.controller.status(),
      state = this.options.profiles.snapshot(),
      localNetwork = this.options.localNetwork?.()
    return {
      version: 1,
      enabled: this.options.native.enabled,
      directManaged: Boolean(this.options.managedDirect),
      listening: this.options.native.direct,
      directory: Boolean(state.directory),
      ...(state.paddingMode ? { paddingMode: state.paddingMode } : {}),
      ...(this.options.sourceCheckout ? { sourceCheckout: true } : {}),
      ...(EDGE_RELAY_AVAILABLE ? { edgeRelayAvailable: true } : {}),
      ...(localNetwork ? { localNetwork } : {}),
      official: {
        deployed: state.profiles.some(item => item.builtIn && relayAvailable(item)),
        enabled: !state.officialOff,
        ownFirst: Boolean(state.ownFirst),
        nodes: state.profiles
          .filter(item => item.builtIn && relayAvailable(item))
          .map(item => {
            const status = statuses.find(value => value.relayId === item.relayId)
            return {
              relayId: item.relayId,
              region: item.region ?? '',
              status: status?.status ?? (state.officialOff ? 'off' : 'connecting'),
            }
          }),
      },
      ...(state.pendingRelay && deviceId
        ? {
            pendingRelay: {
              requestId: state.pendingRelay.requestId,
              url: state.pendingRelay.profile.url,
              canRetry: state.pendingRelay.deviceId === deviceId && relayUsable(state.pendingRelay.profile),
            },
          }
        : {}),
      relays: state.profiles
        .filter(item => !item.builtIn)
        .map<NativeLinkInfo['relays'][number]>(item => {
          const status = statuses.find(value => value.relayId === item.relayId)
          const bookIssuedAt = this.options.bookIssuedAt?.(item.relayId)
          return {
            relayId: item.relayId,
            url: item.url,
            kind: item.kind ?? 'self',
            status: item.disabled
              ? 'disabled'
              : !relayAvailable(item)
                ? 'unsupported'
                : !relayAddressValid(item)
                  ? 'invalid'
                  : (status?.status ?? 'connecting'),
            ...(status?.retryAt === undefined || item.disabled ? {} : { retryAt: status.retryAt }),
            ...(status?.connectedAt === undefined ? {} : { connectedAt: status.connectedAt }),
            ...(status?.latencyMs === undefined || item.disabled ? {} : { latencyMs: status.latencyMs }),
            addresses: 1 + (item.extraUrls?.length ?? 0),
            keyHash: relayKeyHash(relayNodeFields(item)),
            ...(bookIssuedAt === undefined ? {} : { bookIssuedAt }),
          }
        }),
    }
  }
  /** Whether the listener should be open now. */
  wanted(): boolean {
    return this.opening > 0 || this.options.pairing() || this.options.reachable()
  }
  /** Whether the network watcher has anything to do for the lifecycle. */
  following(): boolean {
    return !this.options.managedDirect && (this.wanted() || this.options.native.direct !== null)
  }
  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.changes.then(operation)
    this.changes = result.then(
      () => {},
      () => {},
    )
    return result
  }
  private logical(): NativeDirect {
    return { host: 'auto', port: this.lastPort || this.options.profiles.snapshot().direct?.port || 0 }
  }
  private async bind(target: NativeDirect | undefined, current: () => boolean): Promise<void> {
    const before = this.options.native.direct
    // The remembered port may be taken by now; another port costs phones nothing, they find this Mac again.
    const prepared = await this.options.native.prepareBind(target).catch(error => {
      if (!target?.port || (error as { code?: unknown }).code !== 'native-listener-unavailable') throw error
      return this.options.native.prepareBind({ ...target, port: 0 })
    })
    if (!current()) {
      await prepared.cancel()
      return
    }
    prepared.commit()
    const bound = this.options.native.direct
    if (bound) this.lastPort = bound.port
    if (canonicalJson(before) !== canonicalJson(bound)) this.options.changed?.()
  }
  /** The network watcher's turn: follow the network and the lifecycle. */
  syncNetwork(snapshot: NativeNetworkSnapshot, current: () => boolean): Promise<void> {
    return this.serial(async () => {
      if (this.options.managedDirect || !current()) return
      await this.bind(this.wanted() ? selectAutoDirect(snapshot, this.logical(), this.options.native.direct) : undefined, current)
    })
  }
  /** Closes the listener once nobody wants it, whatever state the network component is in. */
  release(): Promise<void> {
    return this.serial(async () => {
      if (!this.options.managedDirect && !this.wanted() && this.options.native.direct) await this.bind(undefined, () => true)
    })
  }
  planRelay(requestId: string, deviceId: string, submitted?: RelayProfileInput, archiveName?: string): RelayAddition | undefined {
    const { profiles } = this.options
    const receipt = profiles.relayReceipt(requestId)
    const pending = profiles.snapshot().pendingRelay
    const requestHash =
      submitted === undefined ? undefined : sha256Hex(canonicalJson(archiveName ? { profile: submitted, archiveName } : submitted))
    if (receipt) {
      if (requestHash !== undefined && receipt.requestHash !== requestHash) throw this.relayConflict()
      if (receipt.cancelled) throw new AppError(409, 'native-relay-cancelled', '这次中继添加已放弃。')
      return undefined
    }
    if (pending) {
      if (pending.requestId !== requestId) throw new AppError(409, 'native-relay-pending', '请先继续或放弃未确认的中继。')
      if (pending.deviceId !== deviceId) throw new AppError(403, 'native-relay-owner', '请使用开始添加的设备继续。')
      if (requestHash !== undefined && pending.requestHash !== requestHash) throw this.relayConflict()
      assertRelayUsable(pending.profile)
      const { registrationKey } = pending.profile
      return {
        base: profiles.configHash(),
        input: { ...relayNodeFields(pending.profile), ...(registrationKey ? { registrationKey } : {}) },
        request: {
          requestId,
          deviceId,
          requestHash: pending.requestHash,
          ...(pending.archiveName ? { archiveName: pending.archiveName } : {}),
        },
      }
    }
    if (submitted === undefined || requestHash === undefined) throw new AppError(404, 'native-relay-request-missing', '没有找到这次添加。')
    profiles.assertNewRelay(submitted)
    return {
      base: profiles.configHash(),
      input: submitted,
      request: { requestId, deviceId, requestHash, ...(archiveName ? { archiveName } : {}) },
    }
  }
  private relayConflict(): AppError {
    return new AppError(409, 'request-conflict', '同一个请求标识不能用于不同的中继配置。')
  }
  async settleRelayWrite(): Promise<void> {
    const { profiles, directory } = this.options
    const hadDirectory = Boolean(profiles.snapshot().directory)
    if (!(await profiles.settleWrite())) return
    if (hadDirectory && !profiles.snapshot().directory) await directory?.configure()
    this.options.controller.reconcile()
    this.options.changed?.()
  }
  async addRelay(plan: RelayAddition, actor: AuditActor, stepup: StepupMethod, authorize: () => void): Promise<void> {
    if (this.adding) throw new AppError(409, 'native-relay-pending', '正在验证这次中继，请稍后继续。')
    const { profiles, controller, audit } = this.options
    this.adding = true
    try {
      authorize()
      await audit.append({
        action: 'native.relay.add.requested',
        actor,
        stepup,
        detail: { base: plan.base, profile: plan.request.requestHash },
      })
      const pending = await profiles.reserveRelay(plan.input, plan.request, plan.base, authorize)
      const current = () => {
        authorize()
        if (profiles.snapshot().pendingRelay?.requestId !== pending.requestId)
          throw new AppError(409, 'native-relay-cancelled', '这次中继添加已放弃。')
        if (profiles.configHash() !== plan.base) throw new AppError(409, 'native-config-changed', '手机连接配置已变化，请刷新后重试。')
      }
      const proof = await controller.verify(pending.profile, current).catch((error: unknown) => {
        if (error instanceof AppError) throw error
        // The step that failed, in plain words; the request stays pending and 重试 continues it.
        const kind = classify(error)
        if (kind === 'mismatch')
          throw new AppError(503, 'native-relay-key-mismatch', '中继给出的密钥与文件里的不一致。请确认文件来自这个中继，再重试或放弃。')
        if (kind === 'refused')
          throw new AppError(
            503,
            'native-relay-registration-refused',
            '中继拒绝了登记：注册令牌不对或中继已满。请重新导出文件，再重试或放弃。',
          )
        throw new AppError(503, 'native-relay-unconfirmed', '连不上这个中继。请核对地址与网络，再重试或放弃。')
      })
      controller.rememberVerifiedRegistration(pending.profile, proof)
      const stillPermitted = () => {
        current()
        if (!proof.permitted()) throw new AppError(403, 'native-relay-egress', '当前的出站规则不允许连接这个中继。')
      }
      const archive = pending.archiveName
        ? () => saveRelayFile(plan.input, pending.archiveName, this.options.relayFilesHome, stillPermitted)
        : undefined
      await profiles.installRelay(pending, plan.base, stillPermitted, archive)
      controller.reconcile()
      this.options.changed?.()
    } finally {
      this.adding = false
    }
  }
  async cancelRelay(requestId: string, actor: AuditActor, authorize: () => void, auditFailed?: () => void): Promise<{ audited: boolean }> {
    const { profiles, controller } = this.options
    const { cancelled, audited } = await profiles.cancelRelay(requestId, authorize, profile =>
      this.recordLowering({ action: 'native.relay.add.abandoned', actor, detail: { profile } }, auditFailed),
    )
    if (cancelled) controller.cancelVerification()
    return { audited }
  }
  removeRelay(relayId: string, actor: AuditActor, authorize: () => void, auditFailed?: () => void): Promise<{ audited: boolean }> {
    return this.lower(actor, { relayId }, authorize, auditFailed)
  }
  /** 停用 / 启用. Turning a relay off only lowers; turning it on is recorded first or not done at all. */
  setDisabled(relayId: string, disabled: boolean, actor: AuditActor, authorize: () => void, auditFailed?: () => void) {
    return this.serial(async () => {
      const entry = (detail: { before: string; after: string; relayCount: number }) => ({
        action: 'native.config.changed' as const,
        actor,
        detail: { ...detail, lowering: disabled, direct: false },
      })
      const result = await this.options.profiles.setDisabled(relayId, disabled, authorize, detail =>
        disabled
          ? this.recordLowering(entry(detail), auditFailed)
          : this.options.audit.append(entry(detail)).then(
              () => true,
              () => {
                throw new AppError(503, 'audit-unavailable', '审计记录写入失败，没有启用这个中继。')
              },
            ),
      )
      this.options.changed?.()
      this.options.controller.reconcile()
      return result
    })
  }
  /** Changes the try order of already-configured relays; recorded in audit first or not applied at all. */
  reorderRelays(order: readonly string[], actor: AuditActor, authorize: () => void) {
    return this.serial(async () => {
      const result = await this.options.profiles.reorderRelays(order, authorize, detail =>
        this.options.audit.append({ action: 'native.config.changed', actor, detail: { ...detail, lowering: false, direct: false } }).then(
          () => true,
          () => {
            throw new AppError(503, 'audit-unavailable', '审计记录写入失败，没有调整中继顺序。')
          },
        ),
      )
      this.options.changed?.()
      this.options.controller.reconcile()
      return result
    })
  }
  /** 测试: dial the node now; the four steps of the progress line. */
  async testRelay(relayId: string, actor: AuditActor, authorize: () => void): Promise<NativeRelayTest> {
    authorize()
    const profile = this.options.profiles.snapshot().profiles.find(item => item.relayId === relayId)
    if (!profile) throw new AppError(404, 'native-relay-missing', '中继配置已移除')
    assertRelayUsable(profile)
    const hash = sha256Hex(canonicalJson(profile))
    await this.options.audit.append({
      action: 'native.relay.test',
      actor,
      stepup: 'none',
      detail: { relayHash: sha256Hex(relayId), profile: hash },
    })
    const current = () => {
      authorize()
      const latest = this.options.profiles.snapshot().profiles.find(item => item.relayId === relayId)
      if (!latest || sha256Hex(canonicalJson(latest)) !== hash)
        throw new AppError(409, 'native-config-changed', '中继配置已变化，请刷新后重试。')
    }
    current()
    const result = await this.options.controller.test(profile, current)
    current()
    const bookIssuedAt = this.options.bookIssuedAt?.(relayId)
    return { ...result, ...(bookIssuedAt === undefined ? {} : { bookIssuedAt }) }
  }
  /** The official relay switch. Off only removes an observer; on restores the default. Both are audited. */
  setOfficial(
    change: { enabled?: boolean; ownFirst?: boolean },
    actor: AuditActor,
    authorize: () => void,
    auditFailed?: () => void,
  ): Promise<{ audited: boolean }> {
    return this.serial(async () => {
      const entry = (detail: { before: string; after: string; relayCount: number }) => ({
        action: 'native.config.changed' as const,
        actor,
        detail: { ...detail, lowering: change.enabled === false, direct: false },
      })
      // Turning the official relay on adds an observer: it is recorded first or not done at all. Lowering never waits.
      const result = await this.options.profiles.setOfficial(change, authorize, detail =>
        change.enabled === true
          ? this.options.audit.append(entry(detail)).then(
              () => true,
              () => {
                throw new AppError(503, 'audit-unavailable', '审计记录写入失败，没有打开官方中继。')
              },
            )
          : this.recordLowering(entry(detail), auditFailed),
      )
      this.options.changed?.()
      this.options.controller.reconcile()
      return result
    })
  }
  /** Switches relay cover-traffic pacing live across all connected relay sockets and persists the choice. */
  setPaddingMode(
    mode: 'adaptive' | 'strict',
    actor: AuditActor,
    authorize: () => void,
    auditFailed?: () => void,
  ): Promise<{ audited: boolean }> {
    return this.serial(async () => {
      const entry = (detail: { before: string; after: string; relayCount: number }) => ({
        action: 'native.config.changed' as const,
        actor,
        detail: { ...detail, lowering: mode === 'adaptive', direct: false },
      })
      const result = await this.options.profiles.setPaddingMode(mode, authorize, detail => this.recordLowering(entry(detail), auditFailed))
      this.options.native.setPaddingMode(mode)
      this.options.controller.reconcile()
      this.options.changed?.()
      return result
    })
  }
  removeDirectory(actor: AuditActor, authorize: () => void, auditFailed?: () => void): Promise<{ audited: boolean }> {
    return this.lower(actor, { directory: true }, authorize, auditFailed)
  }
  private lower(
    actor: AuditActor,
    target: { relayId: string } | { directory: true },
    authorize: () => void,
    auditFailed?: () => void,
  ): Promise<{ audited: boolean }> {
    return this.serial(async () => {
      const result = await this.options.profiles.removeObserver(target, authorize, detail =>
        this.recordLowering({ action: 'native.config.changed', actor, detail: { ...detail, lowering: true, direct: false } }, auditFailed),
      )
      if ('directory' in target) await this.options.directory?.configure()
      this.options.changed?.()
      this.options.controller.reconcile()
      return result
    })
  }
  private async recordLowering(entry: Parameters<AuditLog['append']>[0], auditFailed?: () => void): Promise<boolean> {
    try {
      await this.options.audit.append(entry)
      return true
    } catch {
      // Leave a trace before replacement can become visible, and never hold a reduction back on audit failure.
      auditFailed?.()
      return false
    }
  }
  /** Runs `issue` with the listener open, the sheet's first act: it fails with the reason when there is no network. */
  async whileOpen<T>(issue: () => Promise<T>): Promise<T> {
    if (this.options.managedDirect) return issue()
    this.opening++
    try {
      await this.serial(async () => {
        if (!this.options.resolveDirect) throw new AppError(409, 'native-no-lan', '这台 Mac 没有连接 Wi‑Fi 或有线网络。')
        const target = await this.options.resolveDirect(this.logical(), this.options.native.direct)
        if (!target) throw new AppError(409, 'native-no-lan', '这台 Mac 没有连接 Wi‑Fi 或有线网络。')
        await this.bind(target, () => true)
      })
      return await issue()
    } finally {
      this.opening--
    }
  }
}
