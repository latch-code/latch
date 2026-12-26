import { describe, expect, it } from 'vitest'
import type { ToolDefinition } from '@latch-code/sdk'
import { createPlanPlugin } from '../src/plugins/tools/plan/index.ts'
import { DEMO_TOOLS, R0_TOOLS, classifyStandardCall, type CallFolder, type StandardCallInput } from '../src/risk.ts'

const PRIMARY: CallFolder = { id: 'app', root: '/Users/me/projects/app', codeRoot: false }

function call(
  pluginId: string | undefined,
  toolName: string,
  args: unknown = {},
  options: Partial<StandardCallInput> = {},
): StandardCallInput {
  return { pluginId, toolName, args, demo: false, folders: [PRIMARY], ...options }
}

/** A session with one folder at `root`. */
function single(root: string | undefined, codeRoot = false): Partial<StandardCallInput> {
  return { folders: [{ id: 'default', ...(root !== undefined ? { root } : {}), codeRoot }] }
}

describe('classifyStandardCall', () => {
  it('keeps the read-only built-in tools at R0', () => {
    expect(R0_TOOLS).toEqual([
      'workspace-files:list_folders',
      'workspace-files:list_files',
      'workspace-files:read_file',
      'user-questions:ask_user',
      'agent-plan:update_plan',
      'generative-ui:render_ui',
    ])
    expect(classifyStandardCall(call('workspace-files', 'list_folders'))).toEqual({ risk: 'R0' })
    expect(classifyStandardCall(call('workspace-files', 'list_files', { path: '.' }))).toEqual({ risk: 'R0' })
    expect(classifyStandardCall(call('workspace-files', 'read_file', { path: '.git/config' }))).toEqual({ risk: 'R0' })
    expect(classifyStandardCall(call('user-questions', 'ask_user'))).toEqual({ risk: 'R0' })
    expect(classifyStandardCall(call('agent-plan', 'update_plan', { steps: [] }))).toEqual({ risk: 'R0' })
    expect(classifyStandardCall(call('generative-ui', 'render_ui', { blocks: [] }))).toEqual({ risk: 'R0' })
    expect(classifyStandardCall(call('third-party', 'ask_user'))).toEqual({ risk: 'R2', reason: 'unlisted-tool' })
    expect(classifyStandardCall(call('third-party', 'update_plan'))).toEqual({ risk: 'R2', reason: 'unlisted-tool' })
    expect(classifyStandardCall(call('third-party', 'render_ui'))).toEqual({ risk: 'R2', reason: 'unlisted-tool' })
  })

  it('pre-authorizes only Host web reads bound to a directly requested turn', () => {
    const web = call(undefined, 'web_fetch', {}, { hostWebSearch: true })
    expect(classifyStandardCall(web)).toEqual({ risk: 'R2', reason: 'web-fetch' })
    expect(classifyStandardCall({ ...web, directWebRead: true })).toEqual({ risk: 'R0' })
    expect(classifyStandardCall({ ...web, directWebRead: true, pluginId: 'third-party' })).toEqual({ risk: 'R2', reason: 'unlisted-tool' })
  })

  it('keeps the Host’s delivery draft at R0 only when the Host offered it', () => {
    const draft = call(undefined, 'draft_delivery', { session: 'session-1' })
    expect(classifyStandardCall(draft)).toEqual({ risk: 'R2', reason: 'unlisted-tool' })
    expect(classifyStandardCall({ ...draft, hostDraftDelivery: true })).toEqual({ risk: 'R0' })
    expect(classifyStandardCall({ ...draft, hostDraftDelivery: true, pluginId: 'third-party' })).toEqual({
      risk: 'R2',
      reason: 'unlisted-tool',
    })
  })

  it('limits low risk personal skill reporting to the Host-owned tool', () => {
    const useSkill = call(undefined, 'use_personal_skill')
    expect(classifyStandardCall(useSkill)).toEqual({ risk: 'R2', reason: 'unlisted-tool' })
    expect(classifyStandardCall({ ...useSkill, hostOwnChat: true })).toEqual({ risk: 'R0' })
    expect(classifyStandardCall({ ...useSkill, hostOwnChat: true, pluginId: 'third-party' })).toEqual({
      risk: 'R2',
      reason: 'unlisted-tool',
    })
  })

  it('treats the project lookup and room enter_worktree as R0 only when supplied by the Host', () => {
    const lookup = call(undefined, 'list_project_sessions')
    expect(classifyStandardCall(lookup)).toEqual({ risk: 'R2', reason: 'unlisted-tool' })
    expect(classifyStandardCall({ ...lookup, hostOwnChat: true })).toEqual({ risk: 'R0' })
    expect(classifyStandardCall({ ...lookup, hostOwnChat: true, pluginId: 'third-party' })).toEqual({ risk: 'R2', reason: 'unlisted-tool' })

    const enterWt = call(undefined, 'enter_worktree')
    expect(classifyStandardCall(enterWt)).toEqual({ risk: 'R2', reason: 'unlisted-tool' })
    expect(classifyStandardCall({ ...enterWt, hostOwnChat: true })).toEqual({ risk: 'R0' })
    expect(classifyStandardCall({ ...enterWt, hostOwnChat: true, pluginId: 'third-party' })).toEqual({
      risk: 'R2',
      reason: 'unlisted-tool',
    })
  })

  it('validates update_plan steps strictly in the built-in plan plugin', async () => {
    let registered: ToolDefinition | undefined
    await createPlanPlugin().activate({
      registerTool(tool: ToolDefinition) {
        registered = tool
      },
      registerProvider() {},
      registerHarness() {},
      registerSkill() {},
      registerPanel() {},
      registerTransport() {},
    } as never)
    expect(registered?.name).toBe('update_plan')
    const ctx = {
      sessionId: 's1',
      callId: 'c1',
      workspaceRoot: '/Users/me/projects/app',
      workspaceFolders: [],
      signal: new AbortController().signal,
      waitForUser: () => () => {},
    }
    await expect(
      registered!.execute(
        {
          steps: [
            { title: 'Inspect protocol', status: 'completed', priority: 'high' },
            { title: 'Render inline card', status: 'in_progress', note: 'Checking mobile viewport' },
            { title: 'Skip legacy path', status: 'skipped' },
          ],
        },
        ctx,
      ),
    ).resolves.toEqual({ text: 'OK' })
    const steps = Array.from({ length: 250 }, (_, index) => ({ title: String(index), status: 'pending' }))
    await expect(registered!.execute({ steps }, ctx)).resolves.toEqual({ text: 'OK' })
    await expect(registered!.execute({ steps: [...steps, { title: '', status: 'pending' }] }, ctx)).rejects.toThrow(/steps\[250\]\.title/u)
    await expect(registered!.execute({ steps: [{ title: 'Step', status: 'unknown' }] }, ctx)).rejects.toThrow(/status/u)
    await expect(registered!.execute({ steps: [{ title: 'Step', status: 'pending', extra: true }] }, ctx)).rejects.toThrow(/unknown field/u)
  })

  it.each([
    [{ path: 'src/app.ts' }, { risk: 'R1' }],
    [{ path: 'notes/today.md' }, { risk: 'R1' }],
    [{ path: '.git/config' }, { risk: 'R2', reason: 'protected-path' }],
    [{ path: 'sub/package.json' }, { risk: 'R2', reason: 'protected-path' }],
    [{ path: '.github/workflows/ci.yml' }, { risk: 'R2', reason: 'protected-path' }],
    [{ path: '.env.local' }, { risk: 'R2', reason: 'protected-path' }],
    [{ path: '../outside.txt' }, { risk: 'R2', reason: 'outside-workspace' }],
    [{ path: 'a/../../outside.txt' }, { risk: 'R2', reason: 'outside-workspace' }],
    // Not a relative path the classifier can place: an absolute path (even one inside the folder), empty, not text.
    [{ path: '/etc/hosts' }, { risk: 'R2', reason: 'unresolved-path' }],
    [{ path: 'C:\\x.txt' }, { risk: 'R2', reason: 'unresolved-path' }],
    [{ path: '' }, { risk: 'R2', reason: 'unresolved-path' }],
    [{ path: 'a\u0000b' }, { risk: 'R2', reason: 'unresolved-path' }],
    [{ path: 42 }, { risk: 'R2', reason: 'unresolved-path' }],
    [{}, { risk: 'R2', reason: 'unresolved-path' }],
    [null, { risk: 'R2', reason: 'unresolved-path' }],
  ])('write_file %j → %j', (args, expected) => {
    expect(classifyStandardCall(call('workspace-files', 'write_file', args))).toEqual(expected)
  })

  it('makes every write R2 when the workspace overlaps the code root or cannot be resolved', () => {
    expect(classifyStandardCall(call('workspace-files', 'write_file', { path: 'src/app.ts' }, single('/repo', true)))).toEqual({
      risk: 'R2',
      reason: 'code-root',
    })
    expect(classifyStandardCall(call('workspace-files', 'write_file', { path: 'src/app.ts' }, single(undefined, true)))).toEqual({
      risk: 'R2',
      reason: 'code-root',
    })
    // A folder without a root was not resolved, whatever its flag says.
    expect(classifyStandardCall(call('workspace-files', 'write_file', { path: 'src/app.ts' }, single(undefined)))).toEqual({
      risk: 'R2',
      reason: 'code-root',
    })
    expect(classifyStandardCall(call('workspace-files', 'read_file', { path: 'src/app.ts' }, single(undefined, true)))).toEqual({
      risk: 'R0',
    })
  })

  it.each([
    ['/repo/.git', 'hooks/pre-commit'],
    ['/repo/.github', 'workflows/ci.yml'],
    ['/repo/.github/workflows', 'ci.yml'],
    ['/repo/.husky', 'pre-commit'],
    ['/repo/.vscode', 'tasks.json'],
    ['/repo/node_modules/pkg', 'index.js'],
    ['/Users/me/.cargo', 'config.toml'],
  ])('makes writes R2 when the workspace root %s is itself protected (%s)', (root, path) => {
    expect(classifyStandardCall(call('workspace-files', 'write_file', { path }, single(root)))).toEqual({
      risk: 'R2',
      reason: 'protected-path',
    })
  })

  it('keeps ordinary writes R1 under an ordinary root, and reads R0 under any root', () => {
    const workspace = single('/Users/me/projects/app')
    expect(classifyStandardCall(call('workspace-files', 'write_file', { path: 'src/app.ts' }, workspace))).toEqual({ risk: 'R1' })
    expect(classifyStandardCall(call('workspace-files', 'write_file', { path: '.pnpmfile.cjs' }, workspace))).toEqual({
      risk: 'R2',
      reason: 'protected-path',
    })
    expect(classifyStandardCall(call('workspace-files', 'read_file', { path: 'HEAD' }, single('/repo/.git')))).toEqual({ risk: 'R0' })
    // A root that is not absolute cannot be judged, so it counts as protected.
    expect(classifyStandardCall(call('workspace-files', 'write_file', { path: 'a.txt' }, single('repo')))).toEqual({
      risk: 'R2',
      reason: 'protected-path',
    })
  })

  it('exempts only the verified managed home ancestor when classifying writes', () => {
    const managedHomeAncestor = '/Users/me/.latch'
    const root = `${managedHomeAncestor}/agent-homes/general`
    const write = (path: string, folder: CallFolder) =>
      classifyStandardCall(call('workspace-files', 'write_file', { path }, { folders: [folder] }))
    const folder = { id: 'main', root, codeRoot: false }
    expect(write('report.txt', folder)).toEqual({ risk: 'R2', reason: 'protected-path' })
    expect(write('report.txt', { ...folder, managedHomeAncestor })).toEqual({ risk: 'R1' })
    expect(write('report.txt', { ...folder, managedHomeAncestor, root: `${root}/.latch` })).toEqual({
      risk: 'R2',
      reason: 'protected-path',
    })
    expect(write('.env.local', { ...folder, managedHomeAncestor })).toEqual({ risk: 'R2', reason: 'protected-path' })
  })

  describe('in a session of several folders', () => {
    const folders: CallFolder[] = [
      PRIMARY,
      { id: 'web', root: '/Users/me/projects/web', codeRoot: false },
      { id: 'hooks', root: '/Users/me/projects/app-git/.git', codeRoot: false },
      { id: 'latch', root: '/Users/me/latch/apps', codeRoot: true },
      { id: 'gone', codeRoot: true },
    ]
    const classify = (toolName: string, args: unknown) => classifyStandardCall(call('workspace-files', toolName, args, { folders }))

    it('reads any folder at R0 and lists the folders at R0', () => {
      expect(classify('list_folders', {})).toEqual({ risk: 'R0' })
      for (const folder of folders) {
        expect(classify('read_file', { path: '.env', folder: folder.id })).toEqual({ risk: 'R0' })
        expect(classify('list_files', { path: '.', folder: folder.id })).toEqual({ risk: 'R0' })
      }
      expect(classify('read_file', { path: 'README.md' })).toEqual({ risk: 'R0' })
    })

    it('asks R1 for an ordinary write in any folder, the primary one without a folder argument', () => {
      expect(classify('write_file', { path: 'src/app.ts' })).toEqual({ risk: 'R1' })
      expect(classify('write_file', { path: 'src/app.ts', folder: 'app' })).toEqual({ risk: 'R1' })
      expect(classify('write_file', { path: 'src/index.html', folder: 'web' })).toEqual({ risk: 'R1' })
    })

    it.each([
      [{ path: 'a.txt', folder: 'unknown' }, 'outside-workspace'],
      [{ path: 'a.txt', folder: 'APP' }, 'outside-workspace'],
      [{ path: 'a.txt', folder: 7 }, 'outside-workspace'],
      [{ path: 'a.txt', folder: null }, 'outside-workspace'],
      [{ path: '../app/a.txt', folder: 'web' }, 'outside-workspace'],
      [{ path: '/Users/me/projects/web/a.txt', folder: 'web' }, 'unresolved-path'],
      [{ path: '', folder: 'web' }, 'unresolved-path'],
      [{ path: 'package.json', folder: 'web' }, 'protected-path'],
      [{ path: '.github/workflows/ci.yml', folder: 'web' }, 'protected-path'],
      [{ path: 'config', folder: 'hooks' }, 'protected-path'],
      [{ path: 'notes.md', folder: 'latch' }, 'code-root'],
      [{ path: 'notes.md', folder: 'gone' }, 'code-root'],
    ])('makes write_file %j R2 (%s)', (args, reason) => {
      expect(classify('write_file', args)).toEqual({ risk: 'R2', reason })
    })

    it('makes a read or listing of a folder outside the session R2', () => {
      expect(classify('read_file', { path: 'a.txt', folder: 'unknown' })).toEqual({ risk: 'R2', reason: 'outside-workspace' })
      expect(classify('list_files', { path: '.', folder: 3 })).toEqual({ risk: 'R2', reason: 'outside-workspace' })
    })

    it('protects paths by the targeted folder only', () => {
      // `.git` above the hooks folder makes everything in it protected, but not the other folders.
      expect(classify('write_file', { path: 'notes.md', folder: 'hooks' })).toEqual({ risk: 'R2', reason: 'protected-path' })
      expect(classify('write_file', { path: 'notes.md', folder: 'web' })).toEqual({ risk: 'R1' })
    })

    it('fails closed for a session without folders', () => {
      for (const toolName of ['list_files', 'read_file', 'write_file'])
        expect(classifyStandardCall(call('workspace-files', toolName, { path: 'a.txt' }, { folders: [] }))).toEqual({
          risk: 'R2',
          reason: 'outside-workspace',
        })
    })
  })

  it('honours demo tools only in demo mode', () => {
    expect(DEMO_TOOLS).toEqual({ R0: ['safe-tools:long_task'], R1: ['safe-tools:write_report'] })
    expect(classifyStandardCall(call('safe-tools', 'long_task', {}, { demo: true }))).toEqual({ risk: 'R0' })
    expect(classifyStandardCall(call('safe-tools', 'write_report', {}, { demo: true }))).toEqual({ risk: 'R1' })
    expect(classifyStandardCall(call('safe-tools', 'long_task'))).toEqual({ risk: 'R2', reason: 'unlisted-tool' })
    expect(classifyStandardCall(call('safe-tools', 'write_report'))).toEqual({ risk: 'R2', reason: 'unlisted-tool' })
  })

  it('makes unlisted and third-party tools R2 regardless of what they declare', () => {
    expect(classifyStandardCall(call('my-plugin', 'read_file'))).toEqual({ risk: 'R2', reason: 'unlisted-tool' })
    expect(classifyStandardCall(call('my-plugin', 'list_files', {}, { demo: true }))).toEqual({ risk: 'R2', reason: 'unlisted-tool' })
    expect(classifyStandardCall(call(undefined, 'list_files'))).toEqual({ risk: 'R2', reason: 'unlisted-tool' })
    expect(classifyStandardCall(call(undefined, 'write_file', { path: 'a.txt' }))).toEqual({ risk: 'R2', reason: 'unlisted-tool' })
    expect(classifyStandardCall(call('workspace-files', 'delete_file', { path: 'a.txt' }))).toEqual({ risk: 'R2', reason: 'unlisted-tool' })
  })

  it('applies confirmed pluginToolTrust only to non-built-in plugin tools and keeps external marking', () => {
    expect(classifyStandardCall(call('my-plugin', 'notify', {}, { pluginToolTrust: 'session' }))).toEqual({
      risk: 'R1',
      external: true,
    })
    expect(classifyStandardCall(call('my-plugin', 'notify', {}, { pluginToolTrust: 'auto' }))).toEqual({
      risk: 'R0',
      external: true,
    })
    // Built-in plugins, Host tools and remote MCP tools always ignore pluginToolTrust.
    expect(classifyStandardCall(call(undefined, 'mcp__srv__run', {}, { pluginToolTrust: 'auto' }))).toEqual({
      risk: 'R2',
      reason: 'mcp-tool',
    })
    expect(classifyStandardCall(call(undefined, 'web_fetch', {}, { hostWebSearch: true, pluginToolTrust: 'auto' }))).toEqual({
      risk: 'R2',
      reason: 'web-fetch',
    })
    expect(classifyStandardCall(call('workspace-files', 'write_file', { path: '.env' }, { pluginToolTrust: 'auto' }))).toEqual({
      risk: 'R2',
      reason: 'protected-path',
    })
    expect(classifyStandardCall(call('workspace-files', 'delete_file', {}, { pluginToolTrust: 'auto' }))).toEqual({
      risk: 'R2',
      reason: 'unlisted-tool',
    })
    expect(classifyStandardCall(call('safe-tools', 'write_report', {}, { pluginToolTrust: 'auto' }))).toEqual({
      risk: 'R2',
      reason: 'unlisted-tool',
    })
    expect(classifyStandardCall(call('browser', 'browser_type', {}, { pluginToolTrust: 'auto' }))).toEqual({
      risk: 'R2',
      reason: 'sensitive-field',
    })
  })
})
