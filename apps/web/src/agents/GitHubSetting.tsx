import { useCallback, useEffect, useState } from 'react'
import {
  GITHUB_CLI_INSTALL_URL,
  GITHUB_CLI_LOGIN_COMMAND,
  GITHUB_REPOS_MAX,
  normalizeGitHubRepos,
  type GitHubCliStatus,
} from '@latch-code/protocol'
import {
  Button,
  ButtonLink,
  CloseGlyph,
  Collapse,
  CopyButton,
  ExternalGlyph,
  Hint,
  Icon,
  IconButton,
  StatusWord,
  SwitchRow,
  TextField,
} from '@latch-code/ui'
import { useApi } from '../core/hostScope.tsx'
import { defineCopy } from '../core/i18n.ts'
import { currentAgentDataAuthority, registerAgentDataCache } from './useAgentData.ts'

const COPY = defineCopy(
  {
    title: 'GitHub',
    brief: '只读 issue 与 PR',
    detail:
      '经这台 Mac 上你自己的 gh 读取 issue 或 PR：标题、状态、评论，PR 另有评审与检查。下面列出的仓库在本轮还没读到外部内容时直接读取，你在消息里贴的链接也直接读取；其余每次先问你。它不能在 GitHub 上写任何东西。',
    missing: '未安装',
    missingDetail: 'Latch 使用你自己的 gh（GitHub CLI），不替你安装。装好后在终端登录。',
    loggedOut: '未登录',
    loggedOutDetail: '在这台 Mac 的终端里运行这条命令登录 gh。Latch 不读取它的 token。',
    readyDetail: 'gh 在这台 Mac 上登录的账号。读取只用这个账号能看到的内容。',
    install: 'cli.github.com',
    copyLogin: '复制登录命令',
    repos: '直接读取的仓库',
    wakeSetup: '添加的仓库可以直接读取。自动跟进需要再选事件并开启。',
    repoPrompt: 'owner/name',
    add: '添加',
    remove: (repo: string) => `移除 ${repo}`,
    invalid: '写成 owner/name，或 host/owner/name',
    full: `最多 ${GITHUB_REPOS_MAX} 个`,
  },
  {
    title: 'GitHub',
    brief: 'Reads issues and pull requests',
    detail:
      'Reads an issue or pull request through your own gh on this Mac: title, state and comments; for a pull request also reviews and checks. Repositories listed below are read without asking until outside content enters the turn, and so are links you paste in your message; anything else asks you each time. It cannot write anything to GitHub.',
    missing: 'Not installed',
    missingDetail: 'Latch uses your own gh (GitHub CLI) and does not install it. Once it is installed, log in from the terminal.',
    loggedOut: 'Not logged in',
    loggedOutDetail: 'Run this command in a terminal on this Mac to log gh in. Latch never reads its token.',
    readyDetail: 'The account gh is logged in to on this Mac. Reads see only what this account can see.',
    install: 'cli.github.com',
    copyLogin: 'Copy login command',
    repos: 'Read without asking',
    wakeSetup: 'Listed repositories allow direct reads. To follow events automatically, choose and enable an event separately.',
    repoPrompt: 'owner/name',
    add: 'Add',
    remove: (repo: string) => `Remove ${repo}`,
    invalid: 'Use owner/name, or host/owner/name',
    full: `Up to ${GITHUB_REPOS_MAX}`,
  },
)

let cachedGitHubStatus: { authority: string; value: GitHubCliStatus } | undefined
registerAgentDataCache(() => {
  cachedGitHubStatus = undefined
})

/** `gh` on this Mac as the Host last read it; hydrates from the current authority cache to avoid flicker and revalidates in background. */
function useGitHubStatus(on: boolean): GitHubCliStatus | undefined {
  const api = useApi()
  const authority = currentAgentDataAuthority()
  const [status, setStatus] = useState<GitHubCliStatus | undefined>(() =>
    authority && cachedGitHubStatus?.authority === api.scope + authority ? cachedGitHubStatus.value : undefined,
  )
  const load = useCallback(
    async (refresh: boolean, signal?: AbortSignal) => {
      try {
        const next = await api<GitHubCliStatus>(`github/status${refresh ? '?refresh=1' : ''}`, { signal })
        if (signal?.aborted) return
        const currentAuthority = currentAgentDataAuthority()
        if (currentAuthority) cachedGitHubStatus = { authority: api.scope + currentAuthority, value: next }
        setStatus(next)
      } catch {
        if (!signal?.aborted) setStatus(undefined)
      }
    },
    [api],
  )
  useEffect(() => {
    if (!on) return
    const controller = new AbortController()
    void load(true, controller.signal)
    // Coming back from the terminal where the person installed or logged in: read it again.
    const again = () => {
      if (document.visibilityState === 'visible') void load(true)
    }
    document.addEventListener('visibilitychange', again)
    return () => {
      controller.abort()
      document.removeEventListener('visibilitychange', again)
    }
  }, [on, load])
  return status
}

function StatusLine({ status }: { status: GitHubCliStatus | undefined }) {
  if (!status) return <Hint label={COPY.brief}>{COPY.detail}</Hint>
  if (status.gh === 'missing') return <Hint label={<StatusWord tone="warn">{COPY.missing}</StatusWord>}>{COPY.missingDetail}</Hint>
  if (status.gh === 'logged-out') return <Hint label={<StatusWord tone="warn">{COPY.loggedOut}</StatusWord>}>{COPY.loggedOutDetail}</Hint>
  const accounts = status.hosts.map(entry => `${entry.login}@${entry.host}`).join(' · ')
  return <Hint label={<StatusWord>{accounts}</StatusWord>}>{COPY.readyDetail}</Hint>
}

export function GitHubSetting({
  on,
  wakeSetup,
  repos,
  disabled,
  onChange,
  onReposChange,
}: {
  on: boolean
  wakeSetup?: boolean
  repos: readonly string[]
  disabled: boolean
  onChange(on: boolean): void
  onReposChange(repos: string[]): void
}) {
  const status = useGitHubStatus(on)
  const [typed, setTyped] = useState('')
  const [problem, setProblem] = useState('')
  const add = () => {
    const next = normalizeGitHubRepos([...repos, typed])
    if (!next) {
      setProblem(COPY.invalid)
      return
    }
    setProblem('')
    setTyped('')
    if (next.length > repos.length) onReposChange(next)
  }
  const full = repos.length >= GITHUB_REPOS_MAX
  return (
    <div className="agent-github">
      <SwitchRow
        title={COPY.title}
        description={on ? <StatusLine status={status} /> : <Hint label={COPY.brief}>{COPY.detail}</Hint>}
        tooltip={COPY.detail}
        checked={on}
        disabled={disabled}
        onCheckedChange={onChange}
      />
      <Collapse open={on} lazy className="agent-github-collapse">
        <div className="agent-github-body">
          {status?.gh === 'missing' && (
            <ButtonLink variant="ghost" size="xs" href={GITHUB_CLI_INSTALL_URL} target="_blank" rel="noopener noreferrer">
              {COPY.install}
              <Icon icon={ExternalGlyph} size={12} />
            </ButtonLink>
          )}
          {status?.gh === 'logged-out' && (
            <span className="agent-github-command">
              <code>{GITHUB_CLI_LOGIN_COMMAND}</code>
              <CopyButton text={GITHUB_CLI_LOGIN_COMMAND} label={COPY.copyLogin} size="xs" />
            </span>
          )}
          <div className="agent-github-repos">
            {/* Inside the Agent's form: Enter adds the repository instead of saving the form. */}
            <div className="agent-github-add">
              <TextField
                label={COPY.repos}
                placeholder={COPY.repoPrompt}
                value={typed}
                disabled={disabled || full}
                spellCheck={false}
                autoCapitalize="off"
                autoComplete="off"
                maxLength={400}
                {...(problem ? { error: problem } : full ? { hint: COPY.full } : wakeSetup ? { hint: COPY.wakeSetup } : {})}
                onKeyDown={event => {
                  if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
                  event.preventDefault()
                  add()
                }}
                onChange={event => {
                  setTyped(event.target.value)
                  if (problem) setProblem('')
                }}
              />
              <Button type="button" size="md" disabled={disabled || full || !typed.trim()} onClick={add}>
                {COPY.add}
              </Button>
            </div>
            {repos.length > 0 && (
              <ul className="agent-github-list" aria-label={COPY.repos}>
                {repos.map(repo => (
                  <li key={repo} className="agent-github-repo">
                    <span>{repo}</span>
                    <IconButton
                      icon={CloseGlyph}
                      size="xs"
                      label={COPY.remove(repo)}
                      disabled={disabled}
                      onClick={() => onReposChange(repos.filter(item => item !== repo))}
                    />
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </Collapse>
    </div>
  )
}
