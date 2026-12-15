// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createPortal } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { FileChange } from '@latch-code/protocol'
import { OutputNotes, ProducedFiles } from '../src/components/FileOutputs.tsx'
import { FileChip, FileSession } from '../src/components/FileChip.tsx'
import { bindKnownFilesAuthority, FileReferences } from '../src/components/FileReferences.tsx'
import * as mediaViews from '../src/components/MediaPreview.tsx'
import { FileOpenContext } from '../src/preview/fileContext.ts'
import * as mediaCache from '../src/preview/mediaCache.ts'
import { OutputsOpenContext } from '../src/conversation/changesLink.ts'
import { producedFiles, turnSummary } from '../src/conversation/turnChanges.ts'

describe('produced files', () => {
  it('opens only the last requested session media and drops it when access changes', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    const openFile = vi.fn()
    const track = { kind: 'audio', url: '/link/api/files/abcdefghijklmnopqrstuv' } as const
    let release!: () => void
    const resolve = vi
      .spyOn(mediaCache, 'resolveFileMediaCached')
      .mockResolvedValue(track)
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            release = () => resolve(track)
          }),
      )
    const stage = document.createElement('div')
    const viewer = vi.spyOn(mediaViews, 'MediaPreview').mockImplementation(({ name }) => createPortal(name, stage))
    const render = (id: string) =>
      root.render(
        createElement(FileSession.Provider, {
          value: { id },
          children: createElement(FileOpenContext.Provider, {
            value: openFile,
            children: createElement(FileReferences, {
              sessionId: id,
              active: false,
              children: [
                createElement(FileChip, { key: 'chip', rootId: 'a', path: 'first.wav', prompt: true }),
                createElement(ProducedFiles, {
                  key: 'files',
                  files: [
                    { root: 'b', path: 'second.wav', kind: 'audio', change: 'created' },
                    { root: 'b', path: 'notes.txt', kind: 'text', change: 'created' },
                  ],
                }),
              ],
            }),
          }),
        }),
      )
    try {
      act(() => render('one'))
      act(() => host.querySelector<HTMLButtonElement>('button[aria-expanded].changed-files-toggle')!.click())
      const [second, notes] = host.querySelectorAll<HTMLButtonElement>('button.file-output-open')
      expect(resolve).not.toHaveBeenCalled()
      act(() => host.querySelector<HTMLButtonElement>('button.file-chip')!.click())
      await act(async () => second!.click())
      expect(resolve.mock.calls.map(args => args.slice(0, 3))).toEqual([
        ['one', 'first.wav', 'a'],
        ['one', 'second.wav', 'b'],
      ])
      await act(async () => release())
      expect(stage.textContent).toBe('second.wav')
      expect(openFile).not.toHaveBeenCalled()
      act(() => bindKnownFilesAuthority('changed'))
      expect(stage.textContent).toBe('')
      act(() => notes!.click())
      expect(resolve).toHaveBeenCalledTimes(2)
      expect(openFile).toHaveBeenCalledWith({ sessionId: 'one', rootId: 'b', reference: 'notes.txt' })
      resolve.mockResolvedValueOnce({ ...track, url: 'https://example.org/track.wav' })
      await act(async () => second!.click())
      expect(stage.textContent).toBe('')
      expect(openFile).toHaveBeenLastCalledWith({ sessionId: 'one', rootId: 'b', reference: 'second.wav' })
      await act(async () => second!.click())
      expect(stage.textContent).toBe('second.wav')
      act(() => render('two'))
      expect(stage.textContent).toBe('')
    } finally {
      act(() => root.unmount())
      bindKnownFilesAuthority(null)
      host.remove()
      resolve.mockRestore()
      viewer.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it('only assigns a resolved thumbnail URL while its file list is expanded and the image has a load slot', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    let enter!: (target: Element) => void
    vi.stubGlobal(
      'IntersectionObserver',
      class extends IntersectionObserver {
        constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
          super(callback, options)
          enter = target => callback([{ target, isIntersecting: true } as IntersectionObserverEntry], this)
        }
      },
    )
    const resolved = { url: '/link/api/files/test', width: 50, height: 50 }
    const preview = vi.spyOn(mediaCache, 'peekFileMediaThumb').mockReturnValue(resolved)
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    try {
      act(() =>
        root.render(
          createElement(FileSession.Provider, {
            value: { id: 'session' },
            children: createElement(FileOpenContext.Provider, {
              value: vi.fn(),
              children: createElement(ProducedFiles, { files: [{ root: 'main', path: 'chart.png', change: 'created', kind: 'image' }] }),
            }),
          }),
        ),
      )
      const toggle = host.querySelector<HTMLButtonElement>('button[aria-expanded]')!
      const image = host.querySelector('img')!
      expect(image.hasAttribute('src')).toBe(false)
      act(() => toggle.click())
      expect(image.hasAttribute('src')).toBe(false)
      act(() => enter(image))
      expect(image.getAttribute('src')).toBe(resolved.url)
      act(() => toggle.click())
      expect(image.hasAttribute('src')).toBe(false)
      // Folded during the download: opening again must win a new slot.
      act(() => toggle.click())
      expect(image.hasAttribute('src')).toBe(false)
      act(() => enter(image))
      expect(image.getAttribute('src')).toBe(resolved.url)
    } finally {
      act(() => root.unmount())
      host.remove()
      preview.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it('draws nothing without documents, and says what the watch could not vouch for without implying Agent attribution', () => {
    expect(renderToStaticMarkup(createElement(ProducedFiles, { files: [] }))).toBe('')
    expect(renderToStaticMarkup(createElement(OutputNotes, {}))).toBe('')
    const html = renderToStaticMarkup(createElement(OutputNotes, { unavailable: true, truncated: true }))
    // A short label in view; what could not be vouched for is behind its ⓘ.
    expect(html).toContain('记录不完整')
    expect(html).toContain('aria-label="说明"')
    expect(html).toContain('请在项目目录中核对结果')
    const partial = (reason?: 'path-limit') => renderToStaticMarkup(createElement(OutputNotes, { truncated: true, reason }))
    expect(partial('path-limit')).toContain('本轮变化涉及的路径超过记录上限')
    expect(partial()).toContain('只记录了部分文件变化，可在项目目录中核对')
  })
  it('names each document by its file name, escapes it, and has no link', () => {
    const html = renderToStaticMarkup(
      createElement(ProducedFiles, {
        files: [
          { root: 'main', path: 'out/<report>.pptx', change: 'created', kind: 'pptx', size: 2048 },
          { root: 'main', path: 'out/data.xlsx', change: 'created', kind: 'xlsx' },
        ],
      }),
    )
    expect(html).toContain('生成了 2 个文件')
    expect(html).toContain('aria-label="显示文件" aria-expanded="false"')
    expect(html).toContain('data-state="closed"')
    expect(html).toContain('&lt;report&gt;.pptx')
    expect(html).toContain('2 KB')
    expect(html).not.toContain('<a ')
  })
  it('excludes gitignored created files from changed-file fallback while surfacing them in producedFiles and offering panel cleanup', () => {
    const outputs: FileChange[] = [
      { root: 'main', path: 'src/view.tsx', change: 'created', kind: 'code', size: 512 },
      { root: 'main', path: 'test-results/shot-1.png', change: 'created', kind: 'image', size: 4096, gitIgnored: true },
      { root: 'main', path: 'test-results/report.json', change: 'modified', fresh: true, kind: 'code', size: 256, gitIgnored: true },
    ]
    expect(producedFiles(outputs).map(item => item.path)).toEqual(['test-results/shot-1.png', 'test-results/report.json'])
    const summary = turnSummary({ key: 't1', replies: [] }, undefined, outputs)
    expect(summary.files.map(item => item.path)).toEqual(['src/view.tsx'])

    const openOutputs = vi.fn()
    const html = renderToStaticMarkup(
      createElement(
        OutputsOpenContext.Provider,
        { value: openOutputs },
        createElement(ProducedFiles, {
          files: producedFiles(outputs),
          turnId: 'run-1',
          messageId: 'msg-1',
        }),
      ),
    )
    expect(html).toContain('生成了 2 个文件')
    expect(html).toContain('临时产物')
    expect(html).toContain('查看与清理')
  })
})
