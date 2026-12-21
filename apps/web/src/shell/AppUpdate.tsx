import type { ReactNode, Ref } from 'react'
import { Button, Hint, Icon, InfoGlyph, InlineNotice, Meter, Spinner, useLayerClose } from '@latch-code/ui'
import { UPDATE_COPY, downloadProgress, failureText, retryUpdate, type UpdateActions } from '../core/appUpdate.ts'
import { defineCopy, listText, useLocale } from '../core/i18n.ts'
import type { UpdateView } from '../core/shell.ts'
import { formatSize } from '../format.ts'

const COPY = defineCopy(
  {
    available: (version: string) => `Latch ${version} 可更新`,
    about: '关于',
  },
  {
    available: (version: string) => `Latch ${version} available`,
    about: 'About',
  },
)

/**
 * The desktop app's own update inside 检查更新: where it stands, the one action that moves it on, what the install will
 * change and the release's notes. Its actions leave the layer open, so the download and the next step show in place;
 * Settings › 关于 keeps the automatic download switch and the list of sessions an install waits for, behind 「关于」
 * (the Harness section below has its own 「设置」).
 */
export function AppUpdate({
  view,
  actions,
  openAbout,
  rootRef,
}: {
  view: UpdateView
  actions: Pick<UpdateActions, 'check' | 'download' | 'install' | 'cancelWaiting'>
  openAbout?: (() => void) | undefined
  rootRef?: Ref<HTMLDivElement> | undefined
}) {
  const close = useLayerClose()
  const locale = useLocale()
  const copy = UPDATE_COPY
  const release = view.release
  const version = release?.version ?? ''
  const notes = release?.notes[locale].trim() ?? ''
  const plugins = release?.incompatiblePlugins ?? []
  const pending = view.state === 'available' || view.state === 'downloading' || view.state === 'ready'
  let title: string
  let meta: string | undefined
  let failed = false
  let controls: ReactNode
  switch (view.state) {
    case 'downloading': {
      const { received, total } = downloadProgress(view)
      const words = copy.progress(formatSize(received), formatSize(total))
      title = copy.downloading(version)
      meta = words
      controls = <Meter value={received} max={total} label={title} valueText={words} />
      break
    }
    case 'ready':
      title = copy.ready(version)
      meta = view.installAtQuit ? copy.atQuitChosen : release?.plan === 'app' ? copy.appOnly : undefined
      controls = (
        <>
          {!view.installAtQuit && (
            <Button size="xs" variant="ghost" onClick={() => actions.install('at-quit')}>
              {copy.atQuit}
            </Button>
          )}
          <Button size="xs" variant={view.installAtQuit ? 'secondary' : 'primary'} onClick={() => actions.install('now')}>
            {copy.restartInstall}
          </Button>
        </>
      )
      break
    case 'waiting': {
      const counts = view.waiting ?? { count: 0, running: 0, waiting: 0, unknown: 0, queued: 0, terminals: 0, services: 0 }
      title = copy.waiting(counts.count)
      meta = copy.waitingDetail(counts) || undefined
      controls = (
        <Button size="xs" onClick={actions.cancelWaiting}>
          {copy.cancel}
        </Button>
      )
      break
    }
    case 'installing':
      title = copy.installing
      controls = <Spinner size={14} />
      break
    case 'failed': {
      const failure = view.failure ? failureText(view.failure) : { text: copy.failed.check }
      title = failure.text
      meta = failure.detail
      failed = true
      controls = (
        <Button size="xs" onClick={retryUpdate(view, actions)}>
          {copy.retry}
        </Button>
      )
      break
    }
    default:
      title = COPY.available(version)
      meta = release ? formatSize(release.size) : undefined
      controls = (
        <Button size="xs" variant="primary" onClick={actions.download}>
          {copy.download}
        </Button>
      )
  }
  return (
    <div ref={rootRef} className="update-check-app" data-update-state={view.state}>
      <div className="update-check-body" role="status">
        <span className="update-check-text">
          <span className="update-check-title" data-failed={failed ? 'true' : undefined}>
            {title}
          </span>
          {meta && <span className="update-check-meta">{meta}</span>}
        </span>
        <span className="update-check-app-actions">{controls}</span>
      </div>
      {release?.plan === 'host' && pending && (
        <div className="update-check-app-line">
          <Hint lead={<Icon icon={InfoGlyph} size={12} />} label={copy.hostChange}>
            {copy.hostChangeDetail}
          </Hint>
        </div>
      )}
      {plugins.length > 0 && (
        <div className="update-check-app-line">
          <InlineNotice tone="warn">{copy.incompatible(listText(plugins.map(item => item.name)))}</InlineNotice>
        </div>
      )}
      {(notes || openAbout) && (
        <div className="update-check-notes" role="region" aria-label={copy.changelog}>
          <div className="update-check-section-head">
            <span className="update-check-section-title">{notes ? copy.changelog : ''}</span>
            {openAbout && (
              <button
                type="button"
                className="update-check-link"
                onClick={() => {
                  close()
                  openAbout()
                }}>
                {COPY.about}
              </button>
            )}
          </div>
          {notes && (
            // Scrolls on its own, so the keyboard has to reach it.
            <p className="update-check-notes-text" tabIndex={0}>
              {notes}
            </p>
          )}
        </div>
      )}
    </div>
  )
}
