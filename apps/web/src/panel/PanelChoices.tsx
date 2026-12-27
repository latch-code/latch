import { useEffect, useRef, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import { Icon, IconButton, Kbd, Menu, PlusGlyph } from '@latch-code/ui'
import { History, UserRound } from 'lucide-react'
import { defineCopy } from '../core/i18n.ts'
import { VisibleText } from '../components/VisibleText.tsx'
import type { PanelChoice, PanelKey } from './panelTabs.ts'
import { preloadPanel } from './lazyPanels.tsx'

const COPY = defineCopy(
  { open: '打开面板', reopen: (name: string) => `重新打开：${name}` },
  { open: 'Open panel', reopen: name => `Reopen: ${name}` },
)
export interface ReopenFile {
  name: string
  run(): void
}
export interface ProfilePanelAction {
  label: string
  run(): void
}

/** The 「+」 at the end of the panel's tabs: everything that can be opened here, each with its letter. */
export function PanelAddMenu({
  choices,
  recent,
  profile,
  onChoose,
  trigger,
  shortcut,
}: {
  choices: readonly PanelChoice[]
  recent?: ReopenFile
  profile?: ProfilePanelAction
  onChoose(key: PanelKey): void
  /** The workbench's key presses it. */
  trigger?: RefObject<HTMLButtonElement | null>
  shortcut?: string | null
}) {
  const preloadChoices = () => {
    for (const choice of choices) preloadPanel(choice.key)
  }
  return (
    <Menu
      label={COPY.open}
      size="xs"
      sections={[
        ...(profile
          ? [{ id: 'profile', items: [{ id: 'agent-profile', label: profile.label, icon: UserRound, onSelect: profile.run }] }]
          : []),
        ...(choices.length > 0
          ? [
              {
                id: 'open',
                items: choices.map(choice => ({
                  id: choice.key,
                  label: choice.label,
                  icon: choice.icon,
                  ...(choice.letter ? { accelerator: choice.letter } : {}),
                  onSelect: () => onChoose(choice.key),
                })),
              },
            ]
          : []),
        ...(recent
          ? [{ id: 'recent', items: [{ id: 'reopen', label: COPY.reopen(recent.name), icon: History, onSelect: recent.run }] }]
          : []),
      ]}
      trigger={props => (
        <IconButton
          {...props}
          ref={element => {
            const previous = props.ref.current
            props.ref.current = element
            if (trigger) {
              if (element) trigger.current = element
              else if (trigger.current === previous) trigger.current = null
            }
          }}
          size="xs"
          icon={PlusGlyph}
          label={COPY.open}
          onPointerEnter={preloadChoices}
          onFocus={preloadChoices}
          {...(shortcut ? { shortcut } : {})}
        />
      )}
    />
  )
}

/** A panel with no tab open: the same choices as icons and names, and the same letters while it has focus. */
export function PanelEmpty({
  choices,
  recent,
  profile,
  onChoose,
  takesFocus,
  children,
}: {
  choices: readonly PanelChoice[]
  recent?: ReopenFile
  profile?: ProfilePanelAction
  onChoose(key: PanelKey): void
  /** Whether the person just asked for the panel; anything else mounting it must not pull focus out of the composer. */
  takesFocus?: () => boolean
  children?: ReactNode
}) {
  const list = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (takesFocus?.()) list.current?.focus({ preventScroll: true })
  }, [])
  const keydown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.metaKey || event.ctrlKey || event.altKey || event.nativeEvent.isComposing) return
    const choice = choices.find(item => item.letter === event.key.toUpperCase())
    if (!choice) return
    event.preventDefault()
    onChoose(choice.key)
  }
  return (
    <div className="panel-empty" ref={list} tabIndex={-1} onKeyDown={keydown}>
      {(choices.length > 0 || recent || profile) && (
        <div className="panel-empty-choices" role="group" aria-label={COPY.open}>
          {profile && (
            <button type="button" className="panel-empty-choice" onClick={profile.run}>
              <Icon icon={UserRound} size={16} />
              <span>
                <VisibleText text={profile.label} />
              </span>
            </button>
          )}
          {choices.map(choice => (
            <button
              key={choice.key}
              type="button"
              className="panel-empty-choice"
              {...(choice.letter ? { 'aria-keyshortcuts': choice.letter } : {})}
              onPointerEnter={() => preloadPanel(choice.key)}
              onFocus={() => preloadPanel(choice.key)}
              onClick={() => {
                onChoose(choice.key)
              }}>
              <Icon icon={choice.icon} size={16} />
              <span>
                <VisibleText text={choice.label} />
              </span>
              {choice.letter && <Kbd>{choice.letter}</Kbd>}
            </button>
          ))}
          {recent && (
            <button type="button" className="panel-empty-choice" onClick={recent.run}>
              <Icon icon={History} size={16} />
              <span>
                <VisibleText text={COPY.reopen(recent.name)} />
              </span>
            </button>
          )}
        </div>
      )}
      {children}
    </div>
  )
}
