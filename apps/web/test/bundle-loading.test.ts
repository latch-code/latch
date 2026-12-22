import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import { build } from 'vite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import configureWeb from '../vite.config.ts'

afterEach(() => vi.unstubAllEnvs())

interface Chunk {
  file: string
  entry: boolean
  imports: string[]
  dynamicImports: string[]
  bytes: number
  gzipBytes: number
  modules: Array<{ id: string; renderedLength: number }>
}

describe('production entry loading graph', () => {
  it('keeps optional settings, QR encoders, document engines, file previews, 看板 and 我的 Agent out of the initial static JavaScript graph', async () => {
    const chunks: Chunk[] = []
    vi.stubEnv('NODE_ENV', 'production')
    // Mirror production chunk selection without running the disk-writing frame and compression plugin.
    const production = await configureWeb({ command: 'build', mode: 'production' })
    await build({
      configFile: false,
      define: production.define,
      root: resolve('apps/web'),
      base: '/link/',
      publicDir: false,
      logLevel: 'silent',
      worker: { format: 'es' },
      build: {
        write: false,
        rolldownOptions: production.build?.rolldownOptions,
      },
      plugins: [
        {
          name: 'latch-test-loading-graph',
          generateBundle(_options, bundle) {
            for (const item of Object.values(bundle))
              if (item.type === 'chunk')
                chunks.push({
                  file: item.fileName,
                  entry: item.isEntry,
                  imports: item.imports,
                  dynamicImports: item.dynamicImports,
                  bytes: Buffer.byteLength(item.code),
                  gzipBytes: gzipSync(item.code).length,
                  modules: Object.entries(item.modules)
                    .map(([id, detail]) => ({
                      id: id.replace(`${resolve('.')}/`, ''),
                      renderedLength: detail.renderedLength,
                    }))
                    .sort((a, b) => b.renderedLength - a.renderedLength),
                })
          },
        },
      ],
    })
    const byFile = new Map(chunks.map(chunk => [chunk.file, chunk]))
    const closureOf = (roots: Chunk[]) => {
      const seen = new Set<string>()
      const visiting = new Set<string>()
      const visit = (file: string) => {
        if (seen.has(file)) return
        if (visiting.has(file)) throw new Error(`Static chunk cycle: ${[...visiting, file].join(' -> ')}`)
        const chunk = byFile.get(file)
        if (!chunk) return
        visiting.add(file)
        chunk.imports.forEach(visit)
        visiting.delete(file)
        seen.add(file)
      }
      roots.forEach(chunk => visit(chunk.file))
      return chunks.filter(chunk => seen.has(chunk.file))
    }
    // A cross-chunk cycle can read another entry's uninitialized exports even when the source graph worked.
    closureOf(chunks)
    const loaded = closureOf(chunks.filter(chunk => chunk.entry))
    const initial = new Set(loaded.map(chunk => chunk.file))
    const modules = loaded.flatMap(chunk => chunk.modules)
    const authRoot = chunks.find(chunk => chunk.modules.some(module => module.id.includes('shell/AuthenticatedShell.tsx')))
    expect(authRoot, 'AuthenticatedShell must be emitted as a lazy chunk').toBeDefined()
    const authLoaded = closureOf(authRoot ? [authRoot] : [])
    const authModules = authLoaded.flatMap(chunk => chunk.modules)
    const report = {
      scope:
        'Production JS static-import graph. Dynamic import edges are reported separately; this does not measure network latency, parse time or first paint.',
      moduleMetric: 'renderedLength is the bundler-reported pre-minification transformed length, not an attribution of compressed bytes.',
      initial: [...initial],
      initialBytes: loaded.reduce((sum, item) => sum + item.bytes, 0),
      initialGzipBytes: loaded.reduce((sum, item) => sum + item.gzipBytes, 0),
      initialModules: modules,
      authenticatedBytes: authLoaded.reduce((sum, item) => sum + item.bytes, 0),
      authenticatedGzipBytes: authLoaded.reduce((sum, item) => sum + item.gzipBytes, 0),
      chunks,
    }
    await mkdir(resolve('test-results/bundle-loading'), { recursive: true })
    await writeFile(resolve('test-results/bundle-loading/report.json'), `${JSON.stringify(report, null, 2)}\n`)
    const ids = modules.map(module => module.id)
    const authIds = authModules.map(module => module.id)
    // Unauthenticated cold boot loads EnrollmentPage and keeps the authenticated workbench out of the initial static graph.
    expect(ids.some(id => id.includes('components/EnrollmentPage.tsx'))).toBe(true)
    expect(ids.filter(id => id.includes('shell/AuthenticatedShell.tsx'))).toEqual([])
    expect(ids.filter(id => id.includes('shell/AppShell.tsx'))).toEqual([])
    expect(ids.filter(id => id.includes('src/MessageContent.tsx'))).toEqual([])
    expect(ids.filter(id => id.includes('preview/mediaCache.ts'))).toEqual([])
    const onboarding = closureOf(chunks.filter(chunk => chunk.modules.some(module => module.id.includes('onboarding/OnboardingFlow.tsx'))))
    expect(onboarding.length).toBeGreaterThan(0)
    expect(onboarding.flatMap(chunk => chunk.modules).filter(module => module.id.includes('settings/GeneralSettings.tsx'))).toEqual([])
    // The authenticated workbench loads MessageContent and keeps optional routes/panels out of its static graph.
    expect(authIds.some(id => id.includes('src/MessageContent.tsx'))).toBe(true)
    const optionalModules = [
      'settings/SettingsPage.tsx',
      'settings/GeneralSettings.tsx',
      'settings/McpSettings.tsx',
      'settings/ShortcutsSettings.tsx',
      'settings/PluginsSettings.tsx',
      'settings/devices/PhoneDevicesPage.tsx',
      'settings/AgentsSettings.tsx',
      'settings/ProvidersSettings.tsx',
      '/qrcode/',
      '/pdfjs-dist/',
      '/katex/',
      '/mermaid/',
      '/@xterm/',
      'preview/FilePreview.tsx',
      'preview/FileEditor.tsx',
      'preview/DocumentPreview.tsx',
      'preview/SheetGrid.tsx',
      '/@tanstack/react-virtual/',
      'agents/AgentsPage.tsx',
      'board/BoardSurface.tsx',
      'panel/changes/ChangesPanel.tsx',
      'panel/delivery/DeliveryPanel.tsx',
      'panel/browser/BrowserPanel.tsx',
      'panel/device/DevicePanel.tsx',
      'usage/UsageSurfaceBody.tsx',
      'components/fileTypeIcons.ts',
    ]
    for (const optional of optionalModules) {
      expect(
        ids.filter(id => id.includes(optional)),
        `${optional} must not load in the initial static graph`,
      ).toEqual([])
      expect(
        authIds.filter(id => id.includes(optional)),
        `${optional} must load only on demand after authentication`,
      ).toEqual([])
    }
  }, 15_000)
})
