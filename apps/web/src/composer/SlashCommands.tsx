import { useEffect, useId, useMemo, useState, type ReactNode, type RefObject } from 'react'
import type { HarnessInfo, PromptTemplate, SessionCommand } from '@latch-code/protocol'
import { escapeSecurityText } from '@latch-code/protocol'
import { CodeGlyph, FileGlyph, Icon, Kbd, Suggest, type SuggestGroup } from '@latch-code/ui'
import { BookOpen } from 'lucide-react'
import { BrandMark } from '../components/ui.tsx'
import { HarnessTile } from '../components/BrandTile.tsx'
import { storageScope } from '../core/apiHost.ts'
import { useApi } from '../core/hostScope.tsx'
import { harnessName } from '../core/harnessName.ts'
import { matchSlash, slashToken, withoutSlashWord } from './slash-match.ts'
import { slashOptions, type SlashAction, type SlashContext, type SlashFilter, type SlashOption } from './slash-options.ts'
import { SlashHistory } from '../core/slashHistory.ts'
import { hasLatchSlash, latchActionOf } from './latchActions.ts'
import { SuggestionFilters, suggestionFilterKey } from './SuggestionFilters.tsx'
import { currentLocale, defineCopy } from '../core/i18n.ts'
import { replyQuotes } from '../conversation/replyQuote.ts'

const COPY = defineCopy(
  {
    filters: '建议分类',
    all: '全部',
    commandFilter: '命令',
    actionFilter: '操作',
    templateFilter: '模板',
    noMatch: '这个分类下没有匹配项',
    thisHarness: '当前 Harness',
    run: '运行',
    choose: '选择',
    recent: '最近',
    templates: '提示模板',
    skills: '技能',
    previous: '（上次会话）',
    reading: (value1: string) => `正在读取 ${value1} 的命令列表…`,
    unreported: '当前连接尚未提供命令列表',
    groupedElsewhere: '没有可单独列出的 Harness 命令',
    unsupported: '当前接入方式不提供 Harness 命令',
    noSkills: (harness: string) => `${harness} 还没有可选的技能`,
    none: '没有可用的命令',
    afterFirst: '第一条消息之后列出命令',
    unavailable: '这个动作在当前页面不可用',
    sendAsTyped: (value1: string, value2: string) => `没有「/${value1}」· Enter 原样发给 ${value2}`,
    commands: '命令与提示模板',
    someSkills: '仅列出部分技能',
    complete: ' 补全',
  },
  {
    filters: 'Suggestion categories',
    all: 'All',
    commandFilter: 'Commands',
    actionFilter: 'Actions',
    templateFilter: 'Templates',
    noMatch: 'No matches in this category',
    thisHarness: 'This Harness',
    run: 'Run',
    choose: 'Choose',
    recent: 'Recent',
    templates: 'Prompt templates',
    skills: 'Skills',
    previous: ' (previous session)',
    reading: (value1: string) => `Reading commands from ${value1}…`,
    unreported: 'This connection has not supplied a command list',
    groupedElsewhere: 'No separate Harness commands to list',
    unsupported: 'This connection does not provide Harness commands',
    noSkills: (harness: string) => `${harness} has no skills to choose yet`,
    none: 'No commands available',
    afterFirst: 'Commands are listed after the first message',
    unavailable: 'This action is unavailable here',
    sendAsTyped: (value1: string, value2: string) => `No “/${value1}” · Enter sends it as typed to ${value2}`,
    commands: 'Commands and prompt templates',
    someSkills: 'Only some skills are listed',
    complete: ' Complete',
  },
)

export { slashMatches, slashOptions, type SlashAction, type SlashOption } from './slash-options.ts'

export type CommandListSource = 'before-session' | 'previous-session' | 'harness' | 'session' | 'unsupported'

export function harnessCommandSource(
  harness: HarnessInfo | undefined,
  session: Exclude<CommandListSource, 'unsupported'>,
  commands?: readonly SessionCommand[],
) {
  if (!harness) return undefined
  const unsupported =
    harness.capabilities.permission.enforcement === 'latch' || harness.extensionSupport?.reports.includes('commands') === false
  const source: CommandListSource = commands === undefined && unsupported ? 'unsupported' : session
  return { source, name: harnessName(harness), media: <HarnessTile harness={harness} size={16} />, latch: hasLatchSlash(harness) }
}

/**
 * What stands in the Harness's group without a command to list: a read under way, or why there is no list. Nothing for a
 * list that came back empty or comes with the first message: the group is left out. So is the built-in Harness's, whose
 * commands are Latch's own actions (`latch`).
 */
export function emptyCommandList(
  source: CommandListSource,
  commands: readonly SessionCommand[] | undefined,
  options?: { reading?: boolean; harnessName?: string; latch?: boolean },
): string | undefined {
  if (options?.latch) return undefined
  if (options?.reading && !commands?.length) return COPY.reading(options.harnessName ?? COPY.thisHarness)
  if (commands?.length) return COPY.groupedElsewhere
  if (source === 'unsupported') return COPY.unsupported
  return source === 'session' && !commands ? COPY.unreported : undefined
}

/**
 * Whether Enter must leave the command in the input for its argument. A hint the Harness marks optional (`筛选（可选）`,
 * `[filter]`, `filter (optional)`) does not hold Enter back: the command runs, and Tab still puts it in the input.
 */
export function needsInput(hint: string | undefined): boolean {
  if (!hint) return false
  const text = hint.trim()
  return !(/可选|optional/iu.test(text) || /^\[[^\]]*\]$/u.test(text))
}

const NONE = [] as const

export function useSlashCommands({
  draft,
  caret,
  commands,
  skills = NONE,
  skillsTruncated = false,
  templates = NONE,
  actions = NONE,
  enabled,
  onDraft,
  onCommand,
  harnessName = COPY.thisHarness,
  harnessMedia,
  running = false,
  reading = false,
  firstTurn = false,
  session = false,
  source = 'session',
  latch = false,
  historyScope,
  skillsOnly = false,
}: {
  draft: string
  caret: number | null
  commands?: readonly SessionCommand[]
  skillsTruncated?: boolean
  templates?: readonly PromptTemplate[]
  actions?: readonly SlashAction[]
  enabled: boolean
  /** A turn runs: a chosen command stays in the input, so the person sees it wait for the turn once sent. */
  running?: boolean
  onDraft(text: string, selection?: { start: number; end: number }): void
  onCommand?(text: string): void
  harnessName?: string
  harnessMedia?: ReactNode
  reading?: boolean
  source?: CommandListSource
  /** The built-in Harness: Latch's own action names are reserved. */
  latch?: boolean
  historyScope?: { deviceId: string; harnessId?: string }
  /** A text for another session to run (a team member's task): its Harness's skills and the templates, no commands. */
  skillsOnly?: boolean
} & SlashContext) {
  const api = useApi()
  const id = useId()
  const [dismissed, setDismissed] = useState<string | null>(null)
  const [selection, setSelection] = useState<{ word: string; optionId: string }>()
  const [chosenFilter, setChosenFilter] = useState<SlashFilter>('all')
  const token = caret === null ? undefined : slashToken(draft, caret)
  const word = token ? draft.slice(0, token.end) : ''
  useEffect(() => {
    setDismissed(previous => (previous === word ? previous : null))
  }, [word])
  // A list that opens again starts from its top: the row arrowed to or hovered last time is not carried over once the
  // slash word is gone (the input was cleared, sent, or became the home's after 新会话).
  const open = enabled && token !== undefined && dismissed !== word
  useEffect(() => {
    if (!open) {
      setSelection(undefined)
      setChosenFilter('all')
    }
  }, [open])
  const history = useMemo(
    () => (historyScope ? new SlashHistory(storageScope(api), historyScope.deviceId) : undefined),
    [api, historyScope?.deviceId],
  )
  const previousSession = source === 'previous-session'
  const inSession = source === 'session'
  const filters: { value: SlashFilter; label: string }[] = []
  if (open) {
    if (!skillsOnly && source !== 'unsupported') filters.push({ value: 'command', label: COPY.commandFilter })
    if (skills.length) filters.push({ value: 'skill', label: COPY.skills })
    if (templates.length) filters.push({ value: 'template', label: COPY.templateFilter })
    if (actions.length) filters.push({ value: 'action', label: COPY.actionFilter })
    if (filters.length > 1) filters.unshift({ value: 'all', label: COPY.all })
    else filters.length = 0
  }
  const filter = filters.some(option => option.value === chosenFilter) ? chosenFilter : 'all'
  const changeFilter = (value: SlashFilter) => {
    setChosenFilter(value)
    setSelection(undefined)
  }
  const showRecent = open && !token.query && filter === 'all'
  const recentIds = useMemo(
    () => (showRecent ? history?.ids(historyScope?.harnessId) : undefined),
    [showRecent, history, historyScope?.harnessId],
  )
  const options = useMemo(() => {
    if (!open) return []
    const available = slashOptions(word, commands ?? NONE, templates, actions, { firstTurn, session, skills }, filter)
    if (!recentIds?.length) return available
    const recent = recentIds
      .flatMap(id => {
        const option = available.find(item => item.id === id && !item.unavailable)
        return option ? [{ ...option, id: 'recent:' + option.id, recent: true as const }] : []
      })
      .slice(0, 5)
    return [...recent, ...available]
  }, [open, word, commands, templates, actions, firstTurn, session, skills, filter, recentIds, currentLocale()])
  const remember = (option: SlashOption) => {
    history?.record(option.id.replace(/^recent:/u, ''), historyScope?.harnessId)
  }
  const best = token?.query ? options.findIndex(option => !option.unavailable) : -1
  // After other words a slash is often a path: Enter takes a row only for a name that was begun (its initials count),
  // and sends otherwise.
  const first = best >= 0 && (token?.initial || options[best]!.score <= 3) ? best : -1
  const active = selection?.word === word ? options.findIndex(option => option.id === selection.optionId && !option.unavailable) : first
  const dismiss = () => setDismissed(word)
  /** Enter sends a command that needs no words at once, only where it is all the draft holds. */
  const runs = (option: SlashOption | undefined) =>
    option?.kind === 'command'
    && !needsInput(option.inputHint)
    && !running
    && inSession
    && token?.initial === true
    && !draft.slice(token.end).trim()
  const select = (option: SlashOption, intent: 'complete' | 'activate' = 'activate') => {
    if (option.unavailable || !token) return
    remember(option)
    // After other words: they are what a Latch action is given, and what follows a command read only as the first word.
    const rest = token.initial ? undefined : withoutSlashWord(draft, token)
    if (intent === 'activate' && option.kind === 'action' && option.run) {
      option.run(rest ? rest.text.trim() : draft.slice(token.end).trim(), rest !== undefined)
    } else if (rest && option.head) {
      // A quote that opened the draft is read at the start of a line: it keeps one of its own.
      const lead = replyQuotes(rest.text)[0]?.from === 0 ? option.text.trimEnd() + '\n' : option.text
      const caret = lead.length + rest.caret
      onDraft(lead + rest.text, { start: caret, end: caret })
    } else {
      const text = draft.slice(0, token.start) + option.text + draft.slice(token.end)
      const argument = option.kind === 'template' ? option.text.indexOf('$ARGUMENTS') : -1
      const start = token.start + (argument >= 0 ? argument : option.text.length)
      onDraft(text, { start, end: start + (argument >= 0 ? '$ARGUMENTS'.length : 0) })
    }
    dismiss()
  }
  const keydown = (event: KeyboardEvent) => {
    if (!open) return false
    if (suggestionFilterKey(event, filters, changeFilter)) return true
    if (event.isComposing || event.keyCode === 229 || event.metaKey || event.ctrlKey || event.altKey) return false
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      dismiss()
      return true
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const usable = options.map((option, index) => (option.unavailable ? -1 : index)).filter(index => index >= 0)
      if (!usable.length) return false
      const step = event.key === 'ArrowDown' ? 1 : -1
      const at = usable.indexOf(active)
      const next = at < 0 ? (step > 0 ? 0 : usable.length - 1) : (at + step + usable.length) % usable.length
      event.preventDefault()
      event.stopPropagation()
      setSelection({ word, optionId: options[usable[next]!]!.id })
      return true
    }
    const option = options[active]
    // An explicit filter can hide a valid command. Never silently run it from an empty result.
    if (!option && filter !== 'all' && event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      event.stopPropagation()
      return true
    }
    if ((event.key !== 'Enter' && event.key !== 'Tab') || event.shiftKey || !option) return false
    event.preventDefault()
    event.stopPropagation()
    if (event.key === 'Enter' && runs(option) && onCommand) {
      remember(option)
      dismiss()
      onCommand(option.text.trimEnd())
    } else select(option, event.key === 'Tab' ? 'complete' : 'activate')
    return true
  }
  return {
    id,
    draft,
    query: token?.query ?? '',
    filter,
    filters,
    changeFilter,
    showCommands: !skillsOnly && (filter === 'all' || filter === 'command'),
    open,
    options,
    active,
    select,
    keydown,
    dismiss,
    reopen: () => setDismissed(null),
    harnessName,
    harnessMedia,
    latch,
    previousSession,
    noCommands: skillsOnly ? COPY.noSkills(harnessName) : emptyCommandList(source, commands, { reading, harnessName, latch }),
    /** Said only when nothing at all is listed; beside other groups an empty command group is left out. */
    nothing: source === 'before-session' ? COPY.afterFirst : COPY.none,
    skillsTruncated: skillsTruncated && (filter === 'all' || filter === 'skill'),
    enterLabel: runs(options[active]) ? COPY.run : COPY.choose,
    setActive: (index: number) => {
      const option = options[index]
      if (option && !option.unavailable && (selection?.word !== word || selection.optionId !== option.id))
        setSelection({ word, optionId: option.id })
    },
  }
}

function highlighted(text: string, query: string): ReactNode {
  const safe = escapeSecurityText(text)
  if (!query) return safe
  const match = matchSlash(safe.replace(/^[/\$]/u, ''), query)
  if (!match?.positions.length) return safe
  const offset = /^[/\$]/u.test(safe) ? 1 : 0
  const positions = new Set(match.positions.map(position => position + offset))
  let index = 0
  return Array.from(safe).map(character => {
    const start = index
    index += character.length
    return positions.has(start) ? <strong key={start}>{character}</strong> : character
  })
}

function slashGroups(menu: ReturnType<typeof useSlashCommands>, empty: string): SuggestGroup[] {
  if (!menu.open) return []
  const labels = {
    recent: COPY.recent,
    action: 'Latch',
    template: COPY.templates,
    skill: COPY.skills + (menu.previousSession ? COPY.previous : ''),
    command: menu.harnessName + (menu.previousSession ? COPY.previous : ''),
  }
  const media = {
    recent: undefined,
    action: <BrandMark size={16} />,
    template: <Icon icon={FileGlyph} size={16} />,
    skill: <Icon icon={BookOpen} size={16} />,
    command: menu.harnessMedia ?? <Icon icon={CodeGlyph} size={16} />,
  }
  const groups = new Map<string, SuggestGroup>()
  if (menu.query) groups.set('search', { id: 'search', items: [] })
  else {
    for (const kind of ['recent', 'command', 'skill', 'template', 'action'] as const) {
      groups.set(kind, {
        id: kind,
        label: labels[kind],
        media: media[kind],
        items: [],
        ...(kind === 'command' && menu.showCommands && menu.noCommands ? { empty: menu.noCommands } : {}),
      })
    }
  }
  for (const [index, option] of menu.options.entries()) {
    const kind = menu.query ? 'search' : option.recent ? 'recent' : option.kind
    groups.get(kind)!.items.push({
      id: menu.id + '-' + index,
      // Beside the name, as a phone's rows have no room for the hint.
      label: option.alias ? (
        <>
          {highlighted(option.label, menu.query)}
          <span className="slash-alias">{'/' + escapeSecurityText(option.alias)}</span>
        </>
      ) : (
        highlighted(option.label, menu.query)
      ),
      description: escapeSecurityText(option.description),
      ...(option.inputHint ? { hint: escapeSecurityText(option.inputHint) } : {}),
      ...(menu.query
        ? { source: option.source ? `${labels[option.kind]} · ${option.source}` : labels[option.kind], media: media[option.kind] }
        : option.source
          ? { source: option.source }
          : {}),
      disabled: option.unavailable,
    })
  }
  if (menu.skillsTruncated)
    groups.set('skill-limit', {
      id: 'skill-limit',
      items: [],
      empty: (
        <span role="status">
          {menu.query && !menu.options.length ? empty + ' ' : ''}
          {COPY.someSkills}
        </span>
      ),
    })
  return [...groups.values()]
}

export function SlashCommands({
  menu,
  anchorRef,
}: {
  menu: ReturnType<typeof useSlashCommands>
  anchorRef: RefObject<HTMLElement | null>
}) {
  const empty =
    menu.query && menu.filter !== 'all'
      ? COPY.noMatch
      : menu.query
        ? menu.latch && latchActionOf('/' + menu.query)
          ? COPY.unavailable
          : COPY.sendAsTyped(escapeSecurityText(menu.query), menu.harnessName)
        : (menu.noCommands ?? menu.nothing)
  // Moving the highlight must not rescore the catalogue or rebuild every highlighted label.
  const groups = useMemo(
    () => slashGroups(menu, empty),
    [
      menu.open,
      menu.id,
      menu.options,
      menu.query,
      menu.harnessName,
      menu.harnessMedia,
      menu.previousSession,
      menu.noCommands,
      menu.showCommands,
      menu.skillsTruncated,
      empty,
      currentLocale(),
    ],
  )
  return (
    <Suggest
      frosted
      id={menu.id}
      label={COPY.commands}
      header={<SuggestionFilters label={COPY.filters} options={menu.filters} value={menu.filter} onChange={menu.changeFilter} />}
      listKey={menu.filter + ':' + menu.query}
      open={menu.open}
      anchorRef={anchorRef}
      activeId={menu.active >= 0 ? menu.id + '-' + menu.active : undefined}
      onActiveChange={id => menu.setActive(Number(id.slice(menu.id.length + 1)))}
      onChoose={id => {
        const option = menu.options[Number(id.slice(menu.id.length + 1))]
        if (option) menu.select(option)
      }}
      onDismiss={menu.dismiss}
      groups={groups}
      empty={empty}
      footer={
        <>
          <span>
            <Kbd>↑↓</Kbd>
          </span>
          <span>
            <Kbd>Tab</Kbd>
            {COPY.complete}
          </span>
          <span>
            <Kbd>⏎</Kbd> {menu.enterLabel}
          </span>
          <Kbd>Esc</Kbd>
        </>
      }
    />
  )
}
