import { useEffect, useId, useState, type ReactNode } from 'react'

import { Button, Collapse, CopyGlyph, FileGlyph, InlineNotice, StatusWord, LaptopGlyph, TerminalGlyph, Tooltip } from '@latch-code/ui'
import { ConfirmDialog } from '../components/overlays.tsx'
import { describeAddFailure, describeFailure } from '../core/securityCopy.ts'
import { computerState } from '../core/computers.ts'
import { shellComputers, type ComputersView, type ComputerView, type ShellComputers, type SshHostView } from '../core/shell.ts'
import { IconTile, NavRow, NoteLine, ObjectRow, SettingsGroup, SettingsRow, SkeletonRows } from './common.tsx'
import { useSectionRead } from './sectionMemory.ts'
import { MessageError } from '../core/api.ts'
import { LATCH_COMMAND } from '../core/commands.ts'
import { defineCopy, useLocale } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    removed: '那台电脑已移除这台设备。移除后可以重新添加。',
    identityChanged: '这个地址上的不是添加时的那台电脑，Latch 不再向它发送这台设备的凭据。',
    invalidCert: '那台电脑的 HTTPS 证书不受这台 Mac 信任，或与地址不符。',
    renewedCert:
      '那台电脑的 HTTPS 证书和添加时不同，例如续期后。Latch 不再发送这台设备的凭据；点「信任新证书」时，那台电脑要用它自己的身份密钥证明它在用这张证书，证明通过才信任。',
    updateFirst: '在那台电脑上更新 Latch 后再连接。',
    readFailed: '无法读取电脑列表。',
    add: '添加电脑',
    link: '另一台电脑的链接',
    linkTip: '在那台电脑的 Latch 里打开 设置 › 设备，点「复制链接」，再回来粘贴。确认在那台电脑上完成。',
    paste: '粘贴链接',
    file: '连接文件',
    fileTip: (command: string) => `${command} 写出的文件。确认在那台电脑上完成。`,
    chooseFile: '选择文件…',
    updateWithApp: '随 App 一起更新',
    thisMac: '这台 Mac',
    open: '打开',
    trust: '信任新证书',
    trustFailed: '没有信任',
    remove: '移除',
    connecting: '正在连接',
    confirmThere: '在那台电脑上确认',
    verificationCode: '· 校验码',
    added: '已添加',
    cancel: '取消',
    empty: '还没有添加其他电脑。',
    credentialsUnavailable: '无法打开其他电脑的设备凭据，电脑列表暂时只读。请检查后重新打开 Latch。',
    removeDetails: '这台 Mac 上保存的它的连接与页面数据会被删除。',
    state: (name: string, status: string) => `${name}：${status}`,
    removeTitle: (name: string) => `移除 ${name}？`,
    removeThere: (name: string) => `在 ${name} 的 设置 › 设备 里移除这台设备。`,
    sshHosts: 'SSH 主机',
    sshAdd: '添加',
    showAll: '显示全部',
  },
  {
    removed: 'That computer removed this device. Remove the connection to add it again.',
    identityChanged: 'The computer at this address has a different identity. Latch has stopped sending this device’s credentials to it.',
    invalidCert: 'This Mac does not trust that computer’s HTTPS certificate, or the certificate does not match its address.',
    renewedCert:
      'That computer’s HTTPS certificate has changed, for example after renewal. Latch has stopped sending this device’s credentials. When you select Trust new certificate, the computer must use its identity key to prove it uses the new certificate before Latch will trust it.',
    updateFirst: 'Update Latch on that computer before reconnecting.',
    readFailed: 'Couldn’t load the computers list.',
    add: 'Add computer',
    link: 'Link from another computer',
    linkTip: 'On that computer, open Settings › Devices in Latch and select Copy link, then come back and paste. Confirm on that computer.',
    paste: 'Paste link',
    file: 'Connection file',
    fileTip: (command: string) => `A file written by ${command}. Confirm on that computer.`,
    chooseFile: 'Choose file…',
    updateWithApp: 'Updates with the app',
    thisMac: 'This Mac',
    open: 'Open',
    trust: 'Trust new certificate',
    trustFailed: 'Not trusted',
    remove: 'Remove',
    connecting: 'Connecting',
    confirmThere: 'Confirm on that computer',
    verificationCode: '· Verification code',
    added: 'Added',
    cancel: 'Cancel',
    empty: 'No other computers have been added.',
    credentialsUnavailable:
      'Latch couldn’t open the device credentials for other computers. The list is read-only for now. Check access to the credentials, then reopen Latch.',
    removeDetails: 'Its connection and page data will be removed from this Mac.',
    state: (name: string, status: string) => `${name} · ${status}`,
    removeTitle: (name: string) => `Remove ${name}?`,
    removeThere: (name: string) => `On ${name}, remove this device in Settings › Devices.`,
    sshHosts: 'SSH hosts',
    sshAdd: 'Add',
    showAll: 'Show all',
  },
)

/** The address of a computer as a person reads it: host and port. */
function host(origin: string): string {
  try {
    return new URL(origin).host
  } catch {
    return origin
  }
}

type Adding = NonNullable<ComputersView['adding']>
/** Where an add started: 粘贴链接, 选择文件… or an SSH host's 添加. */
type Source = 'clipboard' | 'file' | `ssh:${string}`
/** How an add that started on a row ended, shown on that row until the next add there. */
type Outcome = { kind: 'added' } | { kind: 'failed'; code: string }

/** Refusals the person caused and already sees: nothing to report on the row. */
const QUIET = new Set(['canceled', 'add-cancelled'])

/**
 * The state of an add on the row that started it: connecting, then 在那台电脑上确认 with the code to compare; or how it
 * ended: 已添加, or a red label whose hover says what is wrong and the one thing to do.
 */
function AddStatus({ adding, outcome }: { adding: Adding | null; outcome: Outcome | undefined }) {
  if (adding?.stage === 'waiting')
    return (
      <>
        <StatusWord tone="waiting">{COPY.confirmThere}</StatusWord>
        {adding.fingerprint && (
          <span className="computers-code">
            {' '}
            {COPY.verificationCode} {adding.fingerprint}
          </span>
        )}
      </>
    )
  if (adding)
    return (
      <>
        <StatusWord tone="running">{COPY.connecting}</StatusWord>
        {adding.origin && <span> · {host(adding.origin)}</span>}
      </>
    )
  if (outcome?.kind === 'added') return <StatusWord tone="done">{COPY.added}</StatusWord>
  if (outcome?.kind === 'failed') {
    const failure = describeAddFailure(outcome.code)
    return (
      <Tooltip content={failure.detail}>
        <StatusWord tone="failed" role="alert" tabIndex={0} data-add-failed={outcome.code}>
          {failure.label}
        </StatusWord>
      </Tooltip>
    )
  }
  return null
}

/** An SSH host's target under its alias: `user@host` when the config makes it differ from the alias. */
function sshTarget(item: SshHostView): string | undefined {
  if (!item.user && !item.hostName) return undefined
  return `${item.user ? `${item.user}@` : ''}${item.hostName ?? item.alias}`
}

/**
 * The SSH aliases main read from ~/.ssh/config, resolved with `ssh -G`: 添加 makes main sign in over ssh, get a one-time
 * link from that computer's own `latch` and add it as it adds a copied link. Hosts that look like code-hosting services
 * wait behind 显示全部. Absent when there are no aliases. Read when the panel first opens.
 */
function SshHosts({
  api,
  adding,
  outcomes,
  start,
}: {
  api: ShellComputers
  adding: Adding | null
  outcomes: Partial<Record<Source, Outcome>>
  start: (source: Source, run: () => Promise<{ ok: boolean; error?: string }>) => void
}) {
  const [hosts, setHosts] = useState<SshHostView[]>([])
  const [showAll, setShowAll] = useState(false)
  const hiddenId = useId()
  useEffect(() => {
    if (!api.sshHosts) return undefined
    let active = true
    void api
      .sshHosts()
      .then(next => {
        if (active) setHosts(next)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [api])
  if (!api.addOverSsh || hosts.length === 0) return null
  const addOverSsh = api.addOverSsh
  const row = (item: SshHostView) => {
    const source: Source = `ssh:${item.alias}`
    const running = adding?.alias === item.alias ? adding : null
    const status = <AddStatus adding={running} outcome={outcomes[source]} />
    const target = sshTarget(item)
    return (
      <ObjectRow
        key={item.alias}
        data={{ 'data-ssh-host': item.alias }}
        leading={<IconTile icon={TerminalGlyph} />}
        title={item.alias}
        description={running || outcomes[source] ? status : target}
        dim={item.hidden}
        label={item.alias}
        trailing={
          running ? (
            <Button size="sm" variant="ghost" onClick={() => void api.cancelAdd?.()}>
              {COPY.cancel}
            </Button>
          ) : (
            <Button size="sm" variant="secondary" disabled={adding !== null} onClick={() => start(source, () => addOverSsh(item.alias))}>
              {COPY.sshAdd}
            </Button>
          )
        }
      />
    )
  }
  const shown = hosts.filter(item => !item.hidden)
  const hidden = hosts.filter(item => item.hidden)
  // A hidden host that is being added stays in sight.
  const open = showAll || hidden.some(item => item.alias === adding?.alias)
  return (
    <SettingsGroup title={COPY.sshHosts}>
      {shown.map(row)}
      {hidden.length > 0 && (
        <>
          <NavRow
            className="computers-show-all"
            title={COPY.showAll}
            value={hidden.length}
            disclosure={{ expanded: open, controls: hiddenId }}
            onClick={() => setShowAll(value => !value)}
          />
          <Collapse open={open} id={hiddenId} lazy>
            {hidden.map(row)}
          </Collapse>
        </>
      )}
    </SettingsGroup>
  )
}

/** What a state asks of the person, behind ⓘ. */
const STATE_DETAIL: Partial<Record<ComputerView['state'], 'removed' | 'identityChanged' | 'invalidCert' | 'renewedCert' | 'updateFirst'>> =
  {
    revoked: 'removed',
    'wrong-host': 'identityChanged',
    'cert-error': 'invalidCert',
    'cert-changed': 'renewedCert',
    outdated: 'updateFirst',
  }

/**
 * 设置 › 电脑 in the desktop app: this Mac and the other computers it reaches, their states, and adding and removing
 * them. 添加电脑 opens the ways to add in place: 粘贴链接 (main reads the clipboard on that click; the page never sees the
 * link), 选择文件… (a connection file, read by main) and the SSH hosts. Each way shows its progress, the code to compare
 * and how it ended on its own row. Another computer's page lists and opens them only.
 */
export function ComputersSettings() {
  useLocale()
  const api = shellComputers()
  const [view, setView] = useSectionRead('computers')
  const [listFailed, setListFailed] = useState(false)
  const [removedComputer, setNotice] = useState('')
  const [panel, setPanel] = useState(false)
  /** The row a link or file add started on: main's progress names an SSH alias, but not these two. */
  const [started, setStarted] = useState<'clipboard' | 'file' | null>(null)
  const [outcomes, setOutcomes] = useState<Partial<Record<Source, Outcome>>>({})
  const [trustFailures, setTrustFailures] = useState<Record<string, string>>({})
  const panelId = useId()
  const notice = removedComputer ? COPY.removeThere(removedComputer) : ''
  const [removing, setRemoving] = useState<ComputerView | null>(null)
  useEffect(() => {
    if (!api) return undefined
    let active = true
    void api
      .list()
      .then(next => {
        if (active && next) setView(next)
        else if (active) setListFailed(true)
      })
      .catch(() => {
        if (active) setListFailed(true)
      })
    const stop = api.subscribe(next => {
      if (active) setView(next)
    })
    return () => {
      active = false
      stop()
    }
  }, [api, setView])
  if (!api) return null
  if (!view && listFailed) return <InlineNotice tone="error">{COPY.readFailed}</InlineNotice>
  const start = (source: Source, run: () => Promise<{ ok: boolean; error?: string }>) => {
    setNotice('')
    setOutcomes(({ [source]: _, ...rest }) => rest)
    if (source === 'clipboard' || source === 'file') setStarted(source)
    const settle = (outcome: Outcome | undefined) => {
      if (source === 'clipboard' || source === 'file') setStarted(null)
      if (outcome) setOutcomes(current => ({ ...current, [source]: outcome }))
    }
    void run().then(
      result =>
        settle(
          result.ok
            ? { kind: 'added' }
            : QUIET.has(result.error ?? '')
              ? undefined
              : { kind: 'failed', code: result.error || (source.startsWith('ssh:') ? 'ssh-failed' : 'add-failed') },
        ),
      () => settle({ kind: 'failed', code: source.startsWith('ssh:') ? 'ssh-failed' : 'add-failed' }),
    )
  }
  const adding = view?.adding ?? null
  // An add of a link or file in progress: on the row it started on, or 粘贴链接's after a reload.
  const linkAdding = adding && !adding.alias ? adding : null
  const linkRow = linkAdding ? (started ?? 'clipboard') : started
  const panelOpen = panel || adding !== null
  const remote = view?.computers.filter(computer => !computer.local) ?? []
  const statusOf = (source: 'clipboard' | 'file'): ReactNode =>
    (linkRow === source && linkAdding) || outcomes[source] ? (
      <AddStatus adding={linkRow === source ? linkAdding : null} outcome={outcomes[source]} />
    ) : undefined
  const addRow = (source: 'clipboard' | 'file', icon: typeof FileGlyph, title: string, tip: string, action: string) => {
    const running = linkRow === source ? linkAdding : null
    return (
      <SettingsRow
        key={source}
        className="computers-add-way"
        leading={<IconTile icon={icon} />}
        title={title}
        tip={tip}
        description={statusOf(source)}
        trailing={
          running ? (
            <Button size="sm" variant="ghost" onClick={() => void api.cancelAdd?.()}>
              {COPY.cancel}
            </Button>
          ) : (
            <Button
              size="sm"
              variant={source === 'clipboard' ? 'primary' : 'secondary'}
              disabled={adding !== null || started !== null}
              onClick={() => start(source, () => api.add!(source))}>
              {action}
            </Button>
          )
        }
      />
    )
  }
  return (
    <>
      <SettingsGroup
        meta={
          api.add ? (
            <Button
              size="sm"
              variant="primary"
              aria-expanded={panelOpen}
              aria-controls={panelId}
              onClick={() => setPanel(value => !value || adding !== null)}>
              {COPY.add}
            </Button>
          ) : undefined
        }>
        {!view && <SkeletonRows count={1} lead={32} />}
        {view?.computers.map(computer => {
          const state = computerState(computer)
          const parts = computer.local
            ? [COPY.updateWithApp]
            : [computer.origin ? host(computer.origin) : undefined, computer.version].filter((part): part is string => Boolean(part))
          const trustFailure = trustFailures[computer.hostId]
          return (
            <ObjectRow
              key={computer.hostId}
              data={{ 'data-computer': computer.hostId }}
              leading={<IconTile icon={LaptopGlyph} />}
              title={computer.local ? COPY.thisMac : computer.name}
              description={
                trustFailure ? (
                  <Tooltip content={describeFailure(0, trustFailure)}>
                    <StatusWord tone="failed" role="alert" tabIndex={0}>
                      {COPY.trustFailed}
                    </StatusWord>
                  </Tooltip>
                ) : (
                  <>
                    <StatusWord tone={state.tone}>{state.text}</StatusWord>
                    {parts.length > 0 && <span> · {parts.join(' · ')}</span>}
                  </>
                )
              }
              dim={!computer.local && computer.state !== 'online' && computer.state !== 'connecting'}
              label={computer.local ? COPY.thisMac : computer.name}
              trailing={
                <span className="computers-actions">
                  {(!computer.local || location.hostname !== 'app') && (
                    <Button size="sm" variant="ghost" onClick={() => void api.open(computer.hostId)}>
                      {COPY.open}
                    </Button>
                  )}
                  {computer.state === 'cert-changed' && api.trustCertificate && (
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => {
                        setTrustFailures(({ [computer.hostId]: _, ...rest }) => rest)
                        void api.trustCertificate!(computer.hostId).then(result => {
                          if (!result.ok)
                            setTrustFailures(current => ({ ...current, [computer.hostId]: result.error || 'certificate-refused' }))
                        })
                      }}>
                      {COPY.trust}
                    </Button>
                  )}
                  {!computer.local && api.remove && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        setNotice('')
                        setRemoving(computer)
                      }}>
                      {COPY.remove}
                    </Button>
                  )}
                </span>
              }
            />
          )
        })}
      </SettingsGroup>
      {api.add && (
        <Collapse open={panelOpen} id={panelId} lazy className="computers-add-panel" data-computers-add="">
          <SettingsGroup>
            {addRow('clipboard', CopyGlyph, COPY.link, COPY.linkTip, COPY.paste)}
            {addRow('file', FileGlyph, COPY.file, COPY.fileTip(`${LATCH_COMMAND} device invite --code-file`), COPY.chooseFile)}
          </SettingsGroup>
          <SshHosts api={api} adding={adding} outcomes={outcomes} start={start} />
        </Collapse>
      )}
      {remote.flatMap(computer => {
        const detail = STATE_DETAIL[computer.state]
        return detail
          ? [
              <NoteLine
                key={computer.hostId}
                brief={{ label: COPY.state(computer.name, computerState(computer).text), detail: COPY[detail] }}
              />,
            ]
          : []
      })}
      {view && remote.length === 0 && !adding && api.add && <p className="settings-caption">{COPY.empty}</p>}
      {view?.problem === 'credentials' && <InlineNotice tone="error">{COPY.credentialsUnavailable}</InlineNotice>}
      {notice && <InlineNotice>{notice}</InlineNotice>}
      {removing && api.remove && (
        <ConfirmDialog
          title={COPY.removeTitle(removing.name)}
          danger
          confirmLabel={COPY.remove}
          message={COPY.removeDetails}
          onClose={() => {
            setRemoving(null)
          }}
          onConfirm={async () => {
            const result = await api.remove!(removing.hostId)
            if (!result.ok) throw new MessageError(() => describeFailure(0, result.error))
            if (!result.revokedThere) setNotice(removing.name)
          }}
        />
      )}
    </>
  )
}
