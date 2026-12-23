import { afterEach, describe, expect, it, vi } from 'vitest'
import { hostApi, pageApi } from '../src/core/api.ts'
import { emptyNotificationLedger, mergeRemoteNotifications, type NotificationCenterSummary } from '../src/core/notificationCenter.ts'
import { shellFrameUrl, shellRemoteControlFor, type LatchShell } from '../src/core/shell.ts'
import { trustedMediaUrl } from '../src/preview/fileImages.ts'
import { isHostScopedSection } from '../src/settings/sections.ts'

const LOCAL_ID = 'a'.repeat(52)
const REMOTE_ID = 'b'.repeat(52)
const OTHER_ID = 'c'.repeat(52)

describe('one page, several Hosts', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('addresses the page’s own Host and another computer, each fixed when its API is made', () => {
    expect(pageApi.url('snapshot')).toBe('/link/api/snapshot')
    expect(pageApi.url('/tasks/t1')).toBe('/link/api/tasks/t1')
    expect(hostApi(REMOTE_ID).url('snapshot')).toBe(`/link/hosts/${REMOTE_ID}/api/snapshot`)
    expect(hostApi(OTHER_ID).url('workspaces')).toBe(`/link/hosts/${OTHER_ID}/api/workspaces`)
    // Making or using one leaves the others where they were.
    expect(pageApi.url('settings')).toBe('/link/api/settings')
    expect(hostApi(REMOTE_ID).url('snapshot')).toBe(`/link/hosts/${REMOTE_ID}/api/snapshot`)
    expect(hostApi(REMOTE_ID)).toBe(hostApi(REMOTE_ID))
    expect([pageApi.own, hostApi(REMOTE_ID).own]).toEqual([true, false])
    expect(new Set([pageApi.scope, hostApi(REMOTE_ID).scope, hostApi(OTHER_ID).scope]).size).toBe(3)
  })

  it('keeps a request on the computer it names, whatever that computer calls its things', () => {
    vi.stubGlobal('location', { origin: 'https://latch.test' })
    const home = `/link/hosts/${REMOTE_ID}/api/`
    const api = hostApi(REMOTE_ID)
    // A browser reads each of these IDs as steps up, out of that computer's address and into this Mac's `/link/api/`.
    for (const id of [
      '../../../../api/x',
      '..\\..\\..\\..\\api\\x',
      '%2e%2e/%2E./.%2e/../api/x',
      '..\t/../../../api/x',
      '../../../../api/x?',
      '../../../../api/x#',
    ]) {
      expect(new URL(`${home}tasks/${id}/archive`, 'https://latch.test').pathname.startsWith('/link/api/x'), id).toBe(true)
      expect(api.url(`tasks/${id}/archive`), id).toBe(`${home}invalid-path`)
    }
    for (const path of ['tasks/..%2F..%2Fx', 'files/a..b?name=../../../../api/x', 'tasks/t1/../t2']) expect(api.url(path)).toBe(home + path)
  })

  it('sends another computer’s request to that computer', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } }))
    const api = hostApi(REMOTE_ID)
    expect(api.url('events')).toBe(`/link/hosts/${REMOTE_ID}/api/events`)
    const result = await api<{ ok: boolean }>('snapshot')
    expect(result).toEqual({ ok: true })
    expect(fetchMock).toHaveBeenCalledWith(
      `/link/hosts/${REMOTE_ID}/api/snapshot`,
      expect.objectContaining({ method: 'GET', credentials: 'same-origin' }),
    )
  })

  it('accepts trusted same-origin media URLs for both local and /link/hosts/<hostId>/api/ prefixes', () => {
    const here = 'latch://app/link/'
    const handle = 'A'.repeat(22)
    expect(trustedMediaUrl(`/link/api/files/${handle}`, here)).toBe(true)
    expect(trustedMediaUrl(`/link/hosts/${REMOTE_ID}/api/files/${handle}?variant=thumb&max=960`, here)).toBe(true)
    expect(trustedMediaUrl(`/link/hosts/${REMOTE_ID}/api/attachments/${handle}/content`, here)).toBe(true)
    expect(trustedMediaUrl(`/link/hosts/short/api/files/${handle}`, here)).toBe(false)
    expect(trustedMediaUrl(`https://evil.example/link/hosts/${REMOTE_ID}/api/files/${handle}`, here)).toBe(false)
  })

  it('isolates remote preview and plugin frames under latch-frame://h-<hostId>/', () => {
    expect(shellFrameUrl('preview', 'html.html', pageApi)).toBe('latch-frame://preview/html.html')
    expect(shellFrameUrl('preview', 'html.html', { hostId: LOCAL_ID, own: true })).toBe('latch-frame://preview/html.html')
    expect(shellFrameUrl('preview', 'html.html', hostApi(REMOTE_ID))).toBe(`latch-frame://h-${REMOTE_ID}/preview/html.html`)
    expect(shellFrameUrl('app', 'runtime.html', hostApi(REMOTE_ID))).toBe(`latch-frame://h-${REMOTE_ID}/app/runtime.html`)
  })

  it('binds shellRemoteControlFor to explicit hostId over Mac shell IPC', async () => {
    const doctorMock = vi.fn().mockResolvedValue({ ok: true, data: { hostStatus: 'running', issues: [] } })
    const logsMock = vi.fn().mockResolvedValue({ ok: true, data: { lines: ['line1'], truncated: false } })
    vi.stubGlobal('window', {
      latchShell: {
        kind: 'electron',
        platform: 'darwin',
        remoteControlForHost: {
          browse: vi.fn(),
          addProject: vi.fn(),
          addProjectFolders: vi.fn(),
          removeProject: vi.fn(),
          cloneProject: vi.fn(),
          listHarnesses: vi.fn(),
          enableHarness: vi.fn(),
          disableHarness: vi.fn(),
          listProviders: vi.fn(),
          addProvider: vi.fn(),
          setProviderKey: vi.fn(),
          removeProvider: vi.fn(),
          restartHost: vi.fn(),
          doctor: doctorMock,
          logs: logsMock,
          showTools: vi.fn(),
        },
      } satisfies Partial<LatchShell>,
    })
    const bound = shellRemoteControlFor(REMOTE_ID)
    expect(bound).not.toBeNull()
    await bound!.doctor!()
    await bound!.logs!(80)
    expect(doctorMock).toHaveBeenCalledWith(REMOTE_ID)
    expect(logsMock).toHaveBeenCalledWith(REMOTE_ID, 80)
  })

  it('classifies Host-scoped vs App-global Settings sections accurately', () => {
    expect(isHostScopedSection('workspaces')).toBe(true)
    expect(isHostScopedSection('providers')).toBe(true)
    expect(isHostScopedSection('engines')).toBe(true)
    expect(isHostScopedSection('mcp')).toBe(true)
    expect(isHostScopedSection('plugins')).toBe(true)
    expect(isHostScopedSection('general')).toBe(false)
    expect(isHostScopedSection('appearance')).toBe(false)
    expect(isHostScopedSection('shortcuts')).toBe(false)
    expect(isHostScopedSection('computers')).toBe(false)
    expect(isHostScopedSection('about')).toBe(false)
  })

  it('merges online remote computer waiting decisions into Notification Center with host metadata', () => {
    const localSummary: NotificationCenterSummary = {
      entries: [],
      decisionCount: 0,
      problemCount: 0,
      readyUnreadCount: 0,
      badgeCount: 0,
      unreadCount: 0,
    }
    const merged = mergeRemoteNotifications(localSummary, {
      localHostId: LOCAL_ID,
      ledger: emptyNotificationLedger(),
      computers: [
        { hostId: LOCAL_ID, name: 'This Mac', local: true, state: 'online' },
        {
          hostId: REMOTE_ID,
          name: 'Build Linux',
          local: false,
          state: 'online',
          waiting: [{ hostId: REMOTE_ID, taskId: 'task-r1', title: 'Deploy build', kind: 'approval', since: '2026-12-22T12:00:00.000Z' }],
        },
        {
          hostId: OTHER_ID,
          name: 'Offline Box',
          local: false,
          state: 'offline',
          waiting: [{ hostId: OTHER_ID, taskId: 'task-off', title: 'Stale', kind: 'approval', since: '2026-12-22T11:00:00.000Z' }],
        },
      ],
    })
    expect(merged.decisionCount).toBe(1)
    expect(merged.badgeCount).toBe(1)
    expect(merged.entries).toHaveLength(1)
    expect(merged.entries[0]).toMatchObject({
      hostId: REMOTE_ID,
      computerName: 'Build Linux',
      sessionId: 'task-r1',
      sessionTitle: 'Deploy build',
      category: 'decision',
      kind: 'approval',
    })
  })
})
