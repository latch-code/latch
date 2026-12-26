import type { IncomingMessage, ServerResponse } from 'node:http'
import type {
  Device,
  DeviceScope,
  HostFeatures,
  PrFollowOutcome,
  PrFollowRestriction,
  PresenceAction,
  PresencePreview,
  PresenceSubject,
} from '@latch-code/protocol'
import type { PluginRegistry } from '@latch-code/core'
import type { ProjectFolder } from '@latch-code/sdk'
import type { BucketName, Presented, RateLimiter } from '../access.ts'
import type { AuditActor, AuditLog, StepupMethod } from '../audit.ts'
import type { BoardDelivery } from '../board.ts'
import type { ConnectionContext, DeviceStore, EnrollmentService } from '../auth.ts'
import type { HostConfig } from '../config.ts'
import type { ManagedHomeAccess } from '../files/resolve.ts'
import type { RepositoryHolds } from '../git-delivery.ts'
import { KIB } from '../http-util.ts'
import type { HarnessHub } from '../hub.ts'
import type { ListenerContext } from '../listeners.ts'
import type { NativeOpening } from '../native.ts'
import type { PolicyStore } from '../policy.ts'
import type { PrFollowNews } from '../pr-follow.ts'
import type { PresenceService } from '../presence.ts'
import type { LifecycleListeners } from '../session-lifecycle.ts'

export const CONFIG_BODY_LIMIT = 128 * KIB
/** Attempts for a reduction whose base moved underneath it (a cascade or a helper pin landing first). */
export const BASE_RETRIES = 3

/** The authenticated party of one request. Anonymous only on host.sock, and only for a few routes. */
export interface Caller {
  connection: ConnectionContext
  device?: Device
  /** Set only on verified local `host.sock` CLI plugin/app administration requests (`/link/api/cli/...`). */
  cliAdmin?: true
  /** The SSH management bridge carries the actual paired device's identity alongside the account's local authority. */
  sshPlugin?: { recheck: () => void; methodGesture: boolean }
  /** Set only by the controlled native metadata/reduction routes. */
  nativeWindowExempt?: boolean
  nativeOpening?: NativeOpening
  renewAfter?: number
  presented?: Presented
  /** Hash of the credential this request was admitted with; event streams stay bound to it. */
  credentialHash?: string
}
export type DeviceCaller = Caller & { device: Device }

export type SerialDomain =
  | 'policy'
  | 'devices'
  | 'providers'
  | 'agents'
  | 'workspaces'
  | 'preferences'
  | 'web-search'
  | 'plugins'
  | 'mcp'
  | 'customization'

export type PreviewLine = PresencePreview['lines'][number]
export type AuditEvent = Parameters<AuditLog['append']>[0]

/**
 * The Host's services and request guards, the same ones server.ts uses; a route module keeps its own state and reaches
 * the rest of the Host only through this.
 */
export interface RouteContext {
  /** Which Host write holds a repository now (delivery and worktree removal take turns); every Git write enters it, refused once the install window is committed. */
  repositoryHolds: RepositoryHolds
  hostId: string
  hostId8: string
  dataDir: string
  /** The repository root, where `dist/native/` holds the native components. */
  codeRoot: string
  now: () => number
  /** What runs and messages are stamped with, so a record of a run can be matched to its messages by time. */
  clock: () => number
  log: (text: string) => void
  audit: AuditLog
  policy: PolicyStore
  devices: DeviceStore
  enrollments: EnrollmentService
  presence: PresenceService
  config: HostConfig
  plugins: PluginRegistry
  hub: HarnessHub
  /** The Host's cached local Git facts for the board's 可交付 (`board.ts`); the git routes connect its reader. */
  board: BoardDelivery
  /** Paths nothing outside the Host's own stores reads or writes. */
  guardedPaths: readonly string[]
  managedHome?: ManagedHomeAccess
  /**
   * The folders a session may use, as file handles get them: undefined with no such session, `removed` once one of them
   * has left its project or is gone.
   */
  sessionRoots: (sessionId: string) => Promise<ProjectFolder[] | 'removed' | undefined>
  /** The registered project and Git location whose verified PR snapshot a device may use. */
  worktreeSource: (workspaceId: string) => Promise<{ path: string; identity: string }>
  prFollowBasis: (id: string, device: string) => Promise<{ basis: string } | { reason: PrFollowRestriction }>
  continuePr: (
    id: string,
    device: string,
    basis: string,
    requestId: string,
    prompt: string,
    current: () => boolean,
    matchesHead: () => Promise<boolean>,
  ) => Promise<PrFollowOutcome>
  /**
   * A followed PR has a new notice: the session's news is handed on where it is owed (an Agent's dispatched Code session
   * tells that Agent). Never throws to the follow.
   */
  prNews: (sessionId: string, news: PrFollowNews) => Promise<void>
  reviewProof: (deviceId: string, workspaceId: string, identity: string, number: number, repository: string, commit: string) => string
  /** What a device must pass to send new input to a session: its scope, the session's access, its folders. */
  assertSessionInput: (caller: DeviceCaller, sessionId: string) => Promise<void>
  /** Runs starting and settling, sessions archived or deleted, and the Host stopping (`session-lifecycle.ts`). */
  lifecycle: LifecycleListeners
  limits: Record<BucketName, RateLimiter>
  /** True once the Host has begun to stop. */
  closing: () => boolean
  /** Tells clients to read the snapshot again, or one session's state. */
  refresh: (sessionId?: string) => void
  actorOf: (caller: Caller) => AuditActor
  requireDevice: (caller: Caller) => asserts caller is DeviceCaller
  requireScope: (caller: Caller, scope: DeviceScope) => asserts caller is DeviceCaller
  /** Only host.sock counts as this computer (`isLocalListener`); loopback and every other listener are remote. */
  requireLocal: (caller: Caller) => void
  /** Re-checks a caller after an await: a queued or slow request may outlive a revocation or a scope change. */
  recheck: (caller: Caller, scope?: DeviceScope) => void
  /**
   * Local presence confirmation for one exact request. Without `x-latch-confirmation` it starts a confirmation and answers
   * 403 stepup-required with the ticket; with it, it consumes the approved confirmation for exactly these parameters.
   */
  confirm: (
    req: IncomingMessage,
    caller: Caller,
    action: PresenceAction,
    params: Record<string, unknown>,
    subject: PresenceSubject,
    lines: PreviewLine[],
    warnings?: string[],
    target?: string,
    launchKey?: string,
  ) => Promise<StepupMethod>
  /** Serializes configuration changes within this module's domain; each re-checks the caller first. */
  serial: <T>(caller: Caller, scope: DeviceScope | undefined, operation: () => Promise<T>) => Promise<T>
  /** Serializes configuration changes in an explicit domain queue, independent of unrelated domains. */
  serialIn: <T>(domain: SerialDomain, caller: Caller, scope: DeviceScope | undefined, operation: () => Promise<T>) => Promise<T>
  /**
   * Appends before the action takes effect. Privilege-granting actions fail with the audit; reducing ones (`tolerant`)
   * still proceed and the response says the record is missing. `true`: tolerant with no response to tell, as for a
   * record of what the Host did by itself; the failure is logged.
   */
  audited: (event: AuditEvent, tolerant?: ServerResponse | true) => Promise<number | undefined>
}

/** One request under `/link/api/`. */
export interface RouteRequest {
  req: IncomingMessage
  res: ServerResponse
  listener: ListenerContext
  connection: ConnectionContext
  /** The native connection the request came over, if it came over one. */
  opening: NativeOpening | undefined
  path: string
  method: string
}

export interface CallerRequest extends RouteRequest {
  caller: Caller
}

/**
 * A group of routes. `handleApi` asks the modules in the order `routes/index.ts` lists them, at four points of every
 * request. Each answers true once it has handled the request (or closed its connection), false to pass it on, and
 * throws to refuse it.
 */
export interface RouteModule {
  /** First, for every request: checks of the connection it came over. */
  screen?(request: RouteRequest): Promise<boolean>
  /** Routes that need no credential, asked after the Host's health and host-state routes. */
  unauthenticated?(request: RouteRequest): Promise<boolean>
  /** Right after authentication, before the Host refuses anonymous callers outside the few routes they may use. */
  authenticated?(request: CallerRequest): Promise<boolean>
  /** Routes for a caller that passed every check, asked before the Host's own routes. */
  route?(request: CallerRequest): Promise<boolean>
  /** The `catalog.features` flags of this module's routes, as this caller can use them. */
  features?(caller: Caller): HostFeatures
}

export class RouteRegistry {
  constructor(private readonly modules: readonly RouteModule[]) {}

  async screen(request: RouteRequest): Promise<boolean> {
    for (const entry of this.modules) if (await entry.screen?.(request)) return true
    return false
  }

  async unauthenticated(request: RouteRequest): Promise<boolean> {
    for (const entry of this.modules) if (await entry.unauthenticated?.(request)) return true
    return false
  }

  async authenticated(request: CallerRequest): Promise<boolean> {
    for (const entry of this.modules) if (await entry.authenticated?.(request)) return true
    return false
  }

  async route(request: CallerRequest): Promise<boolean> {
    for (const entry of this.modules) if (await entry.route?.(request)) return true
    return false
  }

  features(caller: Caller): HostFeatures {
    return Object.assign({}, ...this.modules.map(entry => entry.features?.(caller) ?? {}))
  }
}
