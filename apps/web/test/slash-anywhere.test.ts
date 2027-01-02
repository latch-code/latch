// @vitest-environment happy-dom
import { act, createElement, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PromptTemplate, SessionCommand, SessionSkill } from '@latch-code/protocol'
import { useSlashCommands, type SlashAction } from '../src/composer/SlashCommands.tsx'
import { replyQuotes } from '../src/conversation/replyQuote.ts'

beforeEach(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true))
afterEach(() => vi.unstubAllGlobals())

const claude: SessionCommand[] = [
  { name: 'compact' },
  { name: 'goal', inputHint: '目标' },
  { name: 'frontend-design', scope: 'user', inline: true },
  { name: 'tidy-templates', scope: 'user', inline: true },
]

/** The menu over a draft with the caret at its end, the keys it takes, and what reached the input and the sender. */
function menuOver(
  draft: string,
  props: {
    commands?: SessionCommand[]
    skills?: SessionSkill[]
    templates?: PromptTemplate[]
    actions?: SlashAction[]
    running?: boolean
  } = {},
) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const state = { draft, caret: draft.length, sent: [] as string[] }
  let menu!: ReturnType<typeof useSlashCommands>
  function Probe() {
    const [, redraw] = useState(0)
    menu = useSlashCommands({
      draft: state.draft,
      caret: state.caret,
      commands: props.commands ?? claude,
      ...(props.skills ? { skills: props.skills } : {}),
      ...(props.templates ? { templates: props.templates } : {}),
      ...(props.actions ? { actions: props.actions } : {}),
      running: props.running ?? false,
      enabled: true,
      session: true,
      onDraft: (text, selection) => {
        state.draft = text
        state.caret = selection?.start ?? text.length
        redraw(count => count + 1)
      },
      onCommand: text => state.sent.push(text),
    })
    return null
  }
  act(() => root.render(createElement(Probe)))
  return {
    state,
    labels: () => menu.options.map(option => option.label),
    active: () => menu.options[menu.active]?.label,
    enterLabel: () => menu.enterLabel,
    /** Whether the menu took the key; a key it leaves is the input's, so Enter sends the draft. */
    press(key: 'Enter' | 'Tab') {
      let taken = false
      act(() => {
        taken = menu.keydown(new KeyboardEvent('keydown', { key, cancelable: true }))
      })
      return taken
    },
    close: () => act(() => root.unmount()),
  }
}

describe('a slash word after other words', () => {
  it('lists the Harness commands and leaves one it carries out anywhere where it was written', () => {
    const view = menuOver('用 /fro')
    expect(view.labels()).toEqual(['/frontend-design'])
    expect(view.enterLabel()).toBe('选择')
    expect(view.press('Enter')).toBe(true)
    expect(view.state).toEqual({ draft: '用 /frontend-design ', caret: 19, sent: [] })
    view.close()
  })

  it('puts a command read only as the first word at the start, the words after it, and sends nothing', () => {
    const view = menuOver('帮我总结 /comp')
    expect(view.active()).toBe('/compact')
    expect(view.enterLabel()).toBe('选择')
    expect(view.press('Enter')).toBe(true)
    // The caret stays where the person was writing.
    expect(view.state).toEqual({ draft: '/compact 帮我总结 ', caret: 14, sent: [] })
    view.close()
    const tabbed = menuOver('把登录页做完 /goa')
    expect(tabbed.press('Tab')).toBe(true)
    expect(tabbed.state).toEqual({ draft: '/goal 把登录页做完 ', caret: 13, sent: [] })
    tabbed.close()
  })

  it('leaves a quote that opened the draft on a line of its own', () => {
    const quote = '[引用回复 s1/m1@0]\n> 这一段'
    const view = menuOver(`${quote}\n\n按这个改 /goa`)
    expect(view.press('Enter')).toBe(true)
    expect(view.state.draft).toBe(`/goal\n${quote}\n\n按这个改 `)
    expect(replyQuotes(view.state.draft)).toMatchObject([{ from: 6, quote: { text: '这一段' } }])
    expect(view.state.caret).toBe(view.state.draft.length)
    view.close()
  })

  it('still sends a command that needs no words at once where it is all the draft holds', () => {
    const view = menuOver('/comp')
    expect(view.enterLabel()).toBe('运行')
    expect(view.press('Enter')).toBe(true)
    expect(view.state.sent).toEqual(['/compact'])
    view.close()
    // A turn runs: the command stays in the input to be sent by the person.
    const running = menuOver('/comp', { running: true })
    expect(running.enterLabel()).toBe('选择')
    expect(running.press('Enter')).toBe(true)
    expect(running.state).toEqual({ draft: '/compact ', caret: 9, sent: [] })
    running.close()
  })

  it('leaves Enter to the input for a path: only a name that was begun is taken', () => {
    // `tmp` is found in `tidy-templates` letter by letter, which lists it and chooses nothing.
    const view = menuOver('cd /tmp')
    expect(view.labels()).toEqual(['/tidy-templates'])
    expect(view.active()).toBeUndefined()
    expect(view.press('Enter')).toBe(false)
    expect(view.press('Tab')).toBe(false)
    expect(view.state).toEqual({ draft: 'cd /tmp', caret: 7, sent: [] })
    view.close()
    // As the first word the same letters still choose it.
    const first = menuOver('/tmp')
    expect(first.active()).toBe('/tidy-templates')
    first.close()
    // A name that only holds the letters is no choice either.
    const held = menuOver('cat /etc', { commands: [{ name: 'fetch' }] })
    expect(held.labels()).toEqual(['/fetch'])
    expect(held.press('Enter')).toBe(false)
    held.close()
  })

  it('takes a Chinese name by its initials after other words, as at the start', () => {
    const templates = [
      { id: '65aad3f9-54a6-43a4-a9df-ccd0bb1cb6cc', name: '代码审查', content: '审查这次改动。', scope: { kind: 'all' as const } },
    ]
    const view = menuOver('请 /dmsc', { commands: [], templates })
    expect(view.active()).toBe('/代码审查')
    expect(view.press('Enter')).toBe(true)
    expect(view.state.draft).toBe('请 审查这次改动。')
    view.close()
  })

  it('takes a skill by a slash to the start and a `$` skill where it stands', () => {
    const skills = [
      { name: 'notes', invocation: '/skill:notes' },
      { name: 'notes', invocation: '$notes' },
    ]
    const pi = menuOver('整理今天的 /skill:no', { commands: [], skills: [skills[0]!] })
    expect(pi.press('Enter')).toBe(true)
    expect(pi.state).toEqual({ draft: '/skill:notes 整理今天的 ', caret: 19, sent: [] })
    pi.close()
    const codex = menuOver('整理今天的 /no', { commands: [], skills: [skills[1]!] })
    expect(codex.press('Enter')).toBe(true)
    expect(codex.state).toEqual({ draft: '整理今天的 $notes ', caret: 13, sent: [] })
    codex.close()
  })

  it('runs a Latch action with the words written before it', () => {
    const ran: Array<[string, string | undefined, boolean | undefined]> = []
    const actions: SlashAction[] = ['model', 'btw'].map(name => ({
      name,
      description: name,
      run: (argument, afterWords) => ran.push([name, argument, afterWords]),
    }))
    const after = menuOver('这个函数做什么 /bt', { commands: [], actions })
    expect(after.press('Enter')).toBe(true)
    const first = menuOver('/model gpt', { commands: [], actions })
    first.state.caret = 6
    expect(first.labels()).toEqual([])
    first.close()
    const initial = menuOver('/mod', { commands: [], actions })
    expect(initial.press('Enter')).toBe(true)
    expect(ran).toEqual([
      ['btw', '这个函数做什么', true],
      ['model', '', false],
    ])
    // Tab only writes the action's name, where `latchActionOf` reads it: as the first word.
    const tabbed = menuOver('换个便宜的 /mod', { commands: [], actions })
    expect(tabbed.press('Tab')).toBe(true)
    expect(tabbed.state.draft).toBe('/model 换个便宜的 ')
    expect(ran).toHaveLength(2)
    after.close()
    initial.close()
    tabbed.close()
  })
})
