import { chmod, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { HostConfig, availableId, folderIdFor, originOf, type ProviderRecord } from '../src/config.ts'

const directories: string[] = []
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})

async function dataDir() {
  const directory = await mkdtemp(join(tmpdir(), 'latch-config-'))
  directories.push(directory)
  return directory
}

const record = (id: string, extra: Partial<ProviderRecord> = {}): ProviderRecord => ({
  id,
  name: id,
  kind: 'openai-compatible',
  baseURL: 'https://example.test/v1',
  apiKey: `key-${id}`,
  keyOrigin: 'https://example.test:443',
  keyPath: '/v1',
  enabled: true,
  models: ['model-a', 'model-b'],
  defaultModel: 'model-a',
  ...extra,
})
const mode = async (file: string) => (await stat(file)).mode & 0o777
const posix = process.platform !== 'win32'

describe('HostConfig', () => {
  it('starts empty without writing files', async () => {
    const directory = await dataDir()
    const config = await HostConfig.open(directory)
    expect(config.providers()).toEqual([])
    expect(config.settings()).toEqual({ version: 1, defaults: {}, plugins: { disabled: [] }, workspaces: [], agents: [] })
    expect(await readdir(directory)).toEqual([])
  })

  it('migrates a legacy provider.json once and leaves it untouched', async () => {
    const directory = await dataDir()
    const legacy = `${JSON.stringify({ baseURL: 'https://api.deepseek.com/v1/', apiKey: 'legacy-secret', model: 'deepseek-chat' })}\n`
    await writeFile(join(directory, 'provider.json'), legacy, { mode: 0o644 })
    const config = await HostConfig.open(directory)
    expect(config.providers()).toEqual([
      {
        id: 'openai-compatible',
        name: 'DeepSeek',
        kind: 'openai-compatible',
        presetId: 'deepseek',
        baseURL: 'https://api.deepseek.com/v1/',
        apiKey: 'legacy-secret',
        keyOrigin: 'https://api.deepseek.com:443',
        keyPath: '/v1',
        enabled: true,
        models: ['deepseek-chat'],
        defaultModel: 'deepseek-chat',
      },
    ])
    expect(await readFile(join(directory, 'provider.json'), 'utf8')).toBe(legacy)
    if (posix) expect(await mode(join(directory, 'providers.json'))).toBe(0o600)

    // providers.json now wins; later edits to the legacy file are not re-imported.
    await writeFile(join(directory, 'provider.json'), JSON.stringify({ baseURL: 'https://other.test/v1', apiKey: '', model: 'other' }))
    expect((await HostConfig.open(directory)).provider('openai-compatible')?.defaultModel).toBe('deepseek-chat')
  })

  it('names an unknown legacy endpoint generically', async () => {
    const directory = await dataDir()
    await writeFile(join(directory, 'provider.json'), JSON.stringify({ baseURL: 'http://127.0.0.1:9/v1', apiKey: '', model: 'local' }))
    expect((await HostConfig.open(directory)).provider('openai-compatible')).toMatchObject({ name: 'OpenAI 兼容接口', apiKey: '' })
    expect((await HostConfig.open(directory)).provider('openai-compatible')).not.toHaveProperty('presetId')
    expect((await HostConfig.open(directory)).provider('openai-compatible')).not.toHaveProperty('keyOrigin')
  })

  it('binds keys saved before origin or path binding to their current base URL and persists that once', async () => {
    const directory = await dataDir()
    const file = join(directory, 'providers.json')
    const { keyOrigin: _unbound, keyPath: _noPath, ...keyed } = record('keyed', { baseURL: 'http://127.0.0.1:11434/v1/' })
    // Saved by the previous build: bound to an origin, not yet to a path.
    const { keyPath: _originOnly, ...originBound } = record('origin-bound', { baseURL: 'https://gateway.test/tenant-a/v1' })
    const { keyOrigin: _none, keyPath: _nothing, ...keyless } = record('keyless', { apiKey: '' })
    await writeFile(
      file,
      JSON.stringify({ version: 1, providers: [keyed, { ...originBound, keyOrigin: 'https://gateway.test:443' }, keyless] }),
      {
        mode: 0o600,
      },
    )
    const config = await HostConfig.open(directory)
    expect(config.provider('keyed')).toMatchObject({ keyOrigin: 'http://127.0.0.1:11434', keyPath: '/v1' })
    expect(config.provider('origin-bound')).toMatchObject({ keyOrigin: 'https://gateway.test:443', keyPath: '/tenant-a/v1' })
    expect(config.provider('keyless')).not.toHaveProperty('keyOrigin')
    expect(config.provider('keyless')).not.toHaveProperty('keyPath')
    const migrated = await readFile(file, 'utf8')
    expect(JSON.parse(migrated).providers.map((item: ProviderRecord) => [item.keyOrigin, item.keyPath])).toEqual([
      ['http://127.0.0.1:11434', '/v1'],
      ['https://gateway.test:443', '/tenant-a/v1'],
      [undefined, undefined],
    ])
    if (posix) expect(await mode(file)).toBe(0o600)

    const written = await stat(file)
    const reopened = await HostConfig.open(directory)
    expect(reopened.providers()).toEqual(config.providers())
    expect(await readFile(file, 'utf8')).toBe(migrated)
    expect((await stat(file)).ino).toBe(written.ino)
    expect(await readdir(directory)).toEqual(['providers.json'])
  })

  it('rejects a saved key without a canonical origin once migrated', async () => {
    const config = await HostConfig.open(await dataDir())
    for (const keyOrigin of [
      undefined,
      'https://example.test',
      'https://example.test:443/v1',
      'HTTPS://example.test:443',
      'ftp://example.test:21',
    ]) {
      await expect(
        config.updateProviders(draft => {
          draft.push(record('a', { keyOrigin }))
        }),
      ).rejects.toMatchObject({ status: 400, code: 'invalid-provider' })
    }
    await expect(
      config.updateProviders(draft => {
        draft.push(record('a', { keyOrigin: undefined }))
      }),
    ).rejects.toMatchObject({ message: expect.stringContaining('API Key 必须绑定保存时的服务地址') })
    for (const keyPath of [undefined, '/v1/', 'v1', '/v1\n'])
      await expect(
        config.updateProviders(draft => {
          draft.push(record('a', { keyPath }))
        }),
      ).rejects.toMatchObject({ status: 400, code: 'invalid-provider' })
    expect(config.providers()).toEqual([])
    // A key bound to another origin may be stored; it is simply never sent (see usableKey).
    await config.updateProviders(draft => {
      draft.push(record('a', { keyOrigin: 'https://other.test:443' }), record('b', { apiKey: '', keyOrigin: undefined }))
    })
    expect(config.providers().map(item => [item.id, item.keyOrigin])).toEqual([
      ['a', 'https://other.test:443'],
      ['b', undefined],
    ])
    expect(originOf('https://example.test/v1')).toBe('https://example.test:443')
  })

  it.each([
    ['providers.json', 'truncated JSON', '{"version":1,"providers":[{"apiKey":"sk-corrupt-secret",'],
    [
      'providers.json',
      'default model outside its list',
      JSON.stringify({ version: 1, providers: [{ ...record('a'), defaultModel: 'missing' }] }),
    ],
    ['settings.json', 'unsupported version', '{"version":2}'],
    ['provider.json', 'invalid URL', '{"baseURL":"not a url","apiKey":"sk-corrupt-secret","model":"m"}'],
  ])('reports a corrupt %s (%s) by name without leaking or overwriting it', async (file, _problem, content) => {
    const directory = await dataDir()
    await writeFile(join(directory, file), content)
    const failure = await HostConfig.open(directory).then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(failure).toMatchObject({ name: 'AppError', status: 500, code: 'config-corrupt', message: expect.stringContaining(file) })
    expect(String((failure as Error).message)).not.toContain('sk-corrupt-secret')
    expect(await readFile(join(directory, file), 'utf8')).toBe(content)
    expect((await readdir(directory)).sort()).toEqual([file])
  })

  it('writes 0600 files atomically and returns read-only views', async () => {
    const directory = await dataDir()
    const config = await HostConfig.open(directory)
    await config.updateProviders(draft => {
      draft.push(record('openai'))
    })
    await config.updateSettings(draft => {
      draft.defaults = { harnessId: 'standard', mode: 'agent', workspaceId: 'default', model: { providerId: 'openai', model: 'model-b' } }
      draft.workspaces.push({ id: 'site', name: '站点', path: directory, folders: [{ id: 'site', path: directory }] })
      draft.agents.push({
        id: 'codex',
        name: 'Codex',
        presetId: 'codex',
        command: 'codex-acp',
        args: [],
        env: { OPENAI_API_KEY: 'agent-secret' },
        enabled: true,
      })
      draft.plugins.disabled.push('safe-tools')
    })
    expect((await readdir(directory)).sort()).toEqual(['providers.json', 'settings.json'])
    if (posix) {
      expect(await mode(join(directory, 'providers.json'))).toBe(0o600)
      expect(await mode(join(directory, 'settings.json'))).toBe(0o600)
    }
    const reopened = await HostConfig.open(directory)
    expect(reopened.providers()).toEqual(config.providers())
    expect(reopened.settings()).toEqual(config.settings())
    expect(reopened.settings().agents[0]?.env).toEqual({ OPENAI_API_KEY: 'agent-secret' })

    // Readers share one read-only view per published state: a write to it fails instead of reaching other readers.
    const view = config.providers()
    expect(config.providers()).toBe(view)
    expect(() => view[0]!.models.push('mutated')).toThrow(TypeError)
    expect(() => {
      config.settings().workspaces.length = 0
    }).toThrow(TypeError)
    expect(config.provider('openai')?.models).toEqual(['model-a', 'model-b'])
    expect(config.settings().workspaces).toHaveLength(1)
    // A write publishes a new state, and readers get a new view of it.
    await config.updateProviders(draft => {
      draft[0]!.models.push('model-c')
    })
    expect(config.providers()).not.toBe(view)
    expect(config.provider('openai')?.models).toEqual(['model-a', 'model-b', 'model-c'])
    expect(view[0]!.models).toEqual(['model-a', 'model-b'])
  })

  it('keeps whether an agent definition has started, and leaves records from before that without it', async () => {
    const directory = await dataDir()
    const config = await HostConfig.open(directory)
    const agent = { name: 'Agent', command: 'agent-acp', args: [], env: {}, enabled: true }
    await config.updateSettings(draft => {
      draft.agents.push(
        { ...agent, id: 'legacy' },
        { ...agent, id: 'fresh', startedHash: null },
        { ...agent, id: 'ran', startedHash: 'a'.repeat(64) },
      )
    })
    const agents = (await HostConfig.open(directory)).settings().agents
    expect(agents.map(item => [item.id, item.startedHash])).toEqual([
      ['legacy', undefined],
      ['fresh', null],
      ['ran', 'a'.repeat(64)],
    ])
    expect('startedHash' in agents[0]!).toBe(false)
    await expect(
      config.updateSettings(draft => {
        draft.agents[0]!.startedHash = 'not a hash'
      }),
    ).rejects.toMatchObject({ code: 'invalid-settings' })
  })

  it.each([
    ['a default model outside the list', [record('a', { defaultModel: 'other' })], '默认模型必须在模型列表中'],
    ['duplicate IDs', [record('a'), record('a')], '服务标识不能重复'],
    ['an invalid ID', [record('A b')], '服务标识'],
    ['a URL with credentials', [record('a', { baseURL: 'https://user:pass@example.test/v1' })], '服务地址'],
    ['a key with a newline', [record('a', { apiKey: 'a\nb' })], 'API Key'],
    ['no models', [record('a', { models: [] })], '至少需要一个模型'],
  ])('rejects %s before writing', async (_label, providers, message) => {
    const directory = await dataDir()
    const config = await HostConfig.open(directory)
    await expect(
      config.updateProviders(draft => {
        draft.push(...providers)
      }),
    ).rejects.toMatchObject({ status: 400, code: 'invalid-provider', message: expect.stringContaining(message) })
    expect(config.providers()).toEqual([])
    expect(await readdir(directory)).toEqual([])
  })

  it.each([
    ['the reserved default workspace', { workspaces: [{ id: 'default', name: 'x', path: '/tmp' }] }],
    ['a relative workspace path', { workspaces: [{ id: 'site', name: 'x', path: 'relative/dir' }] }],
    ['the built-in harness ID', { agents: [{ id: 'standard', name: 'x', command: 'x', args: [], env: {}, enabled: true }] }],
    ['an invalid env name', { agents: [{ id: 'pi', name: 'pi', command: 'pi', args: [], env: { 'BAD-NAME': 'x' }, enabled: true }] }],
  ])('rejects settings with %s', async (_label, patch) => {
    const config = await HostConfig.open(await dataDir())
    await expect(
      config.updateSettings(draft => {
        Object.assign(draft, patch)
      }),
    ).rejects.toMatchObject({ status: 400, code: 'invalid-settings' })
    expect(config.settings().workspaces).toEqual([])
  })

  it('reserves a removed project ID in the same settings write even without an audit entry', async () => {
    const directory = await dataDir()
    const config = await HostConfig.open(directory)
    const project = { id: 'retired', name: 'Retired', path: directory, folders: [{ id: 'primary', path: directory }] }
    await config.updateSettings(draft => {
      draft.workspaces.push(project)
    })
    await expect(
      config.updateSettings(
        draft => {
          draft.workspaces = []
        },
        async () => {
          throw new Error('not published')
        },
      ),
    ).rejects.toThrow('not published')
    expect((await HostConfig.open(directory)).settings().workspaces[0]?.id).toBe(project.id)
    await config.updateSettings(draft => {
      draft.workspaces = []
    })
    const after = await HostConfig.open(directory)
    await expect(
      after.updateSettings(draft => {
        draft.workspaces.push(project)
      }),
    ).rejects.toMatchObject({ code: 'invalid-settings' })
    expect(after.settings().workspaces).toEqual([])
  })

  it('aborts on a beforePublish failure without publishing or leaving temporary files', async () => {
    const directory = await dataDir()
    const config = await HostConfig.open(directory)
    await config.updateProviders(draft => {
      draft.push(record('a'))
    })
    const before = await readFile(join(directory, 'providers.json'), 'utf8')
    await expect(
      config.updateProviders(
        draft => {
          draft[0]!.name = 'changed'
        },
        async next => {
          expect(next[0]?.name).toBe('changed')
          throw new Error('registry refused')
        },
      ),
    ).rejects.toThrow('registry refused')
    expect(config.provider('a')?.name).toBe('a')
    expect(await readFile(join(directory, 'providers.json'), 'utf8')).toBe(before)
    expect(await readdir(directory)).toEqual(['providers.json'])
  })

  it('lets beforePublish place the commit inside its own transaction', async () => {
    const directory = await dataDir()
    const config = await HostConfig.open(directory)
    const order: string[] = []
    await config.updateProviders(
      draft => {
        draft.push(record('a'))
      },
      async (_next, commit) => {
        order.push('staged')
        await commit()
        order.push(JSON.parse(await readFile(join(directory, 'providers.json'), 'utf8')).providers[0].id)
        expect(config.providers()).toEqual([])
      },
    )
    expect(order).toEqual(['staged', 'a'])
    expect(config.provider('a')).toBeDefined()

    // Once the file is renamed, memory follows the disk even if the caller fails afterwards.
    await expect(
      config.updateProviders(
        draft => {
          draft[0]!.name = 'persisted'
        },
        async (_next, commit) => {
          await commit()
          throw new Error('late failure')
        },
      ),
    ).rejects.toThrow('late failure')
    expect(config.provider('a')?.name).toBe('persisted')
    expect((await HostConfig.open(directory)).provider('a')?.name).toBe('persisted')
  })

  it('serializes concurrent updates in call order', async () => {
    const directory = await dataDir()
    const config = await HostConfig.open(directory)
    const seen: string[][] = []
    let release: () => void = () => {
      throw new Error('not initialized')
    }
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    const first = config.updateProviders(
      draft => {
        draft.push(record('a'))
      },
      async () => {
        await gate
      },
    )
    const second = config.updateProviders(
      draft => {
        draft.push(record('b'))
      },
      async next => {
        seen.push(next.map(item => item.id))
      },
    )
    const failed = config.updateProviders(() => {
      throw new Error('bad mutation')
    })
    const third = config.updateProviders(draft => {
      draft.push(record('c'))
    })
    await Promise.resolve()
    expect(seen).toEqual([])
    release()
    await Promise.all([first, second, third])
    await expect(failed).rejects.toThrow('bad mutation')
    expect(seen).toEqual([['a', 'b']])
    expect(config.providers().map(item => item.id)).toEqual(['a', 'b', 'c'])
    expect(JSON.parse(await readFile(join(directory, 'providers.json'), 'utf8')).providers.map((item: ProviderRecord) => item.id)).toEqual([
      'a',
      'b',
      'c',
    ])
  })

  it.runIf(posix)('tightens a hand-created secrets file to 0600', async () => {
    const directory = await dataDir()
    const file = join(directory, 'providers.json')
    await writeFile(file, JSON.stringify({ version: 1, providers: [record('a')] }))
    await chmod(file, 0o644)
    await HostConfig.open(directory)
    expect(await mode(file)).toBe(0o600)
  })

  it('derives free IDs from names', () => {
    expect(availableId('DeepSeek', [])).toBe('deepseek')
    expect(availableId('deepseek', ['deepseek', 'deepseek-2'])).toBe('deepseek-3')
    expect(availableId('智谱 GLM', [])).toBe('glm')
    expect(availableId('自定义', [])).toBe('item')
  })

  it('derives folder IDs from basenames, folded to ASCII and unique in the project', () => {
    expect(folderIdFor('Shop API', [])).toBe('shop-api')
    expect(folderIdFor('Café Ünïcode', [])).toBe('cafe-unicode')
    expect(folderIdFor('设计稿', [])).toBe('folder')
    expect(folderIdFor('--web--', [])).toBe('web')
    expect(folderIdFor('web', ['web', 'web-2'])).toBe('web-3')
    expect(folderIdFor('设计稿', ['folder'])).toBe('folder-2')
    const long = folderIdFor('a'.repeat(40), [])
    expect(long).toBe('a'.repeat(32))
    expect(folderIdFor('a'.repeat(40), [long])).toBe(`${'a'.repeat(30)}-2`)
  })
})

describe('saved projects', () => {
  async function written(workspaces: unknown[]): Promise<string> {
    const directory = await dataDir()
    await writeFile(join(directory, 'settings.json'), JSON.stringify({ version: 1, workspaces }), { mode: 0o600 })
    return directory
  }

  it('gives a project saved with one path that path as its only folder, and writes both forms back', async () => {
    const directory = await written([{ id: 'site', name: 'Site', path: '/srv/My Site' }])
    const config = await HostConfig.open(directory)
    expect(config.settings().workspaces).toEqual([
      { id: 'site', name: 'Site', path: '/srv/My Site', folders: [{ id: 'my-site', path: '/srv/My Site' }] },
    ])
    await config.updateSettings(draft => {
      draft.workspaces[0]!.folders.push({ id: 'docs', path: '/srv/docs' })
      draft.workspaces[0]!.glyph = 'globe'
    })
    const saved = JSON.parse(await readFile(join(directory, 'settings.json'), 'utf8')) as { workspaces: unknown[] }
    // An older Host reads `path`, the primary folder, and drops what it does not know.
    expect(saved.workspaces).toEqual([
      {
        id: 'site',
        name: 'Site',
        path: '/srv/My Site',
        folders: [
          { id: 'my-site', path: '/srv/My Site' },
          { id: 'docs', path: '/srv/docs' },
        ],
        glyph: 'globe',
      },
    ])
  })

  it('drops an unknown glyph and keeps a hand-edited primary mismatch for the Host to disable', async () => {
    const directory = await written([
      { id: 'site', name: 'Site', path: '/srv/site', folders: [{ id: 'site', path: '/srv/site' }], glyph: 'rainbow' },
      { id: 'odd', name: 'Odd', path: '/srv/odd', folders: [{ id: 'other', path: '/srv/other' }] },
    ])
    const config = await HostConfig.open(directory)
    expect(config.settings().workspaces[0]).toEqual({
      id: 'site',
      name: 'Site',
      path: '/srv/site',
      folders: [{ id: 'site', path: '/srv/site' }],
    })
    expect(config.settings().workspaces[1]).toMatchObject({ path: '/srv/odd', folders: [{ id: 'other', path: '/srv/other' }] })
  })

  it.each([
    [
      'duplicate folder IDs',
      [
        { id: 'a', path: '/srv/a' },
        { id: 'a', path: '/srv/b' },
      ],
      '文件夹标识不能重复',
    ],
    [
      'the same folder twice',
      [
        { id: 'a', path: '/srv/a' },
        { id: 'b', path: '/srv/a' },
      ],
      '同一项目中的文件夹不能重复',
    ],
    ['nine folders', Array.from({ length: 9 }, (_, index) => ({ id: `f${index}`, path: `/srv/${index}` })), '最多 8 个'],
    ['no folders', [], '至少要有一个'],
    ['a relative folder', [{ id: 'a', path: 'srv/a' }], '绝对路径'],
    ['an invalid folder ID', [{ id: 'A', path: '/srv/a' }], '文件夹标识无效'],
  ])('refuses a settings file with %s', async (_label, folders, message) => {
    const directory = await written([{ id: 'site', name: 'Site', path: '/srv/a', folders }])
    await expect(HostConfig.open(directory)).rejects.toMatchObject({ code: 'config-corrupt', message: expect.stringContaining(message) })
  })
})
