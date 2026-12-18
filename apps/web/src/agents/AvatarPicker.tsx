import { useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { Dices } from 'lucide-react'
import {
  AGENT_BRACKETS,
  AGENT_EYES,
  AGENT_HUES,
  AGENT_MATRIX_CATEGORIES,
  AGENT_MATRIX_ICONS,
  AGENT_MATRIX_SPECS,
  AGENT_MATRIX_TONES,
  type AgentAvatar as Avatar,
  type AgentFace,
  type AgentHue,
  type AgentMatrixCategory,
  type AgentMatrixIcon,
  type AgentMatrixTone,
  type CustomAgentSummary,
} from '@latch-code/protocol'
import { Button, Icon, InlineNotice, Popover } from '@latch-code/ui'
import { AgentAvatar } from './AgentAvatar.tsx'
import { WriteNotice } from './AgentForm.tsx'
import { avatarName, BRACKET_NAMES, EYES_NAMES, HUE_NAMES, type AvatarState } from './avatarFace.ts'
import { MATRIX_CATEGORY_NAMES, MATRIX_ICON_NAMES, MATRIX_TONE_NAMES } from './avatarMatrix.ts'
import { PictureRow, useAvatarUpload } from './AvatarPicture.tsx'
import { writeFor, type AgentWrites } from './useAgentWrites.ts'
import { defineCopy, useLocale } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    tabMatrix: '点阵',
    tabFace: '经典小脸',
    tabPicture: '图片',
    allCategories: '全部',
    brackets: '括号',
    eyes: '眼睛',
    colours: '颜色',
    tone: '着色',
    shuffle: '随机',
    avatar: '头像',
    unknown: '头像上传结果未知',
    retrySame: '重试同一请求',
    currentAvatar: (name: string) => `${name} 的头像`,
    draftAvatar: (name: string) => `${name || '它'}的头像`,
    previewHint: '点选图案与配色，即刻生效',
  },
  {
    tabMatrix: 'Dot Matrix',
    tabFace: 'Classic',
    tabPicture: 'Image',
    allCategories: 'All',
    brackets: 'Brackets',
    eyes: 'Eyes',
    colours: 'Color',
    tone: 'Style',
    shuffle: 'Shuffle',
    avatar: 'Avatar',
    unknown: 'Avatar upload result unknown',
    retrySame: 'Retry same request',
    currentAvatar: (name: string) => `Avatar for ${name}`,
    draftAvatar: (name: string) => (name ? `Avatar for ${name}` : 'Agent avatar'),
    previewHint: 'Pick an icon and color',
  },
)

type PickerTab = 'matrix' | 'face' | 'picture'
type FacePart = 'bracket' | 'eyes'

const FACE_ROWS: Array<{
  part: FacePart
  label: 'brackets' | 'eyes'
  values: readonly string[]
  name: (value: string) => string
}> = [
  { part: 'bracket', label: 'brackets', values: AGENT_BRACKETS, name: value => BRACKET_NAMES[value as Avatar['bracket']] },
  { part: 'eyes', label: 'eyes', values: AGENT_EYES, name: value => EYES_NAMES[value as Avatar['eyes']] },
]

function baseFaceOf(avatar: Avatar): AgentFace {
  return { bracket: avatar.bracket, eyes: avatar.eyes, hue: avatar.hue }
}

function activeMatrixIcon(avatar: Avatar): AgentMatrixIcon {
  return 'icon' in avatar && avatar.icon ? avatar.icon : 'cat'
}

function activeMatrixTone(avatar: Avatar): AgentMatrixTone {
  return 'tone' in avatar && avatar.tone ? avatar.tone : 'spark'
}

/** Roving-tabindex radio row for classic bracket & eye shapes. */
function FacePartRow({
  row,
  avatar,
  disabled,
  onPick,
}: {
  row: (typeof FACE_ROWS)[number]
  avatar: Avatar
  disabled: boolean
  onPick: (next: Avatar) => void
}) {
  const group = useRef<HTMLDivElement>(null)
  const isFace = avatar.kind === 'face'
  const parts = baseFaceOf(avatar)
  const current = avatar[row.part]
  const [focused, setFocused] = useState<number | null>(null)
  const stop = focused ?? Math.max(0, row.values.indexOf(current))
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key]
    const edge = event.key === 'Home' ? 0 : event.key === 'End' ? row.values.length - 1 : undefined
    if (step === undefined && edge === undefined) return
    event.preventDefault()
    const next = edge ?? (stop + step! + row.values.length) % row.values.length
    setFocused(next)
    group.current?.querySelectorAll<HTMLButtonElement>('[role="radio"]')[next]?.focus()
  }
  return (
    <div className="avatar-picker-row">
      <span className="avatar-picker-label" id={`avatar-picker-${row.part}`}>
        {COPY[row.label]}
      </span>
      <div
        ref={group}
        role="radiogroup"
        aria-labelledby={`avatar-picker-${row.part}`}
        className="avatar-picker-options"
        data-part={row.part}
        onKeyDown={move}
        onBlur={event => {
          if (!event.currentTarget.contains(event.relatedTarget)) setFocused(null)
        }}>
        {row.values.map((value, index) => {
          const option = { kind: 'face', ...parts, [row.part]: value } as Avatar
          const checked = isFace && value === current
          return (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={checked}
              aria-label={row.name(value)}
              aria-disabled={disabled || undefined}
              title={row.name(value)}
              tabIndex={index === stop ? 0 : -1}
              className="avatar-picker-option"
              onFocus={() => setFocused(index)}
              onClick={() => {
                if (!disabled && !checked) onPick(option)
              }}>
              <AgentAvatar avatar={option} size={28} still />
            </button>
          )
        })}
      </div>
    </div>
  )
}

/** Shared 13-color calm palette swatch row (applies to both dot-matrix and classic bracket faces). */
function HueSwatchRow({
  hue,
  pictured,
  disabled,
  onPickHue,
}: {
  hue: AgentHue
  pictured: boolean
  disabled: boolean
  onPickHue: (next: AgentHue) => void
}) {
  const group = useRef<HTMLDivElement>(null)
  const [focused, setFocused] = useState<number | null>(null)
  const stop = focused ?? Math.max(0, AGENT_HUES.indexOf(hue))
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key]
    const edge = event.key === 'Home' ? 0 : event.key === 'End' ? AGENT_HUES.length - 1 : undefined
    if (step === undefined && edge === undefined) return
    event.preventDefault()
    const next = edge ?? (stop + step! + AGENT_HUES.length) % AGENT_HUES.length
    setFocused(next)
    group.current?.querySelectorAll<HTMLButtonElement>('[role="radio"]')[next]?.focus()
  }
  return (
    <div className="avatar-picker-row">
      <span className="avatar-picker-label" id="avatar-picker-hue">
        {COPY.colours}
      </span>
      <div
        ref={group}
        role="radiogroup"
        aria-labelledby="avatar-picker-hue"
        className="avatar-picker-swatches"
        data-part="hue"
        onKeyDown={move}
        onBlur={event => {
          if (!event.currentTarget.contains(event.relatedTarget)) setFocused(null)
        }}>
        {AGENT_HUES.map((value, index) => {
          const checked = !pictured && value === hue
          const label = HUE_NAMES[value]
          return (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={checked}
              aria-label={label}
              aria-disabled={disabled || undefined}
              title={label}
              tabIndex={index === stop ? 0 : -1}
              className="avatar-picker-swatch"
              data-hue={value}
              onFocus={() => setFocused(index)}
              onClick={() => {
                if (!disabled && !checked) onPickHue(value)
              }}>
              <span className="avatar-picker-swatch-dot" aria-hidden="true" />
            </button>
          )
        })}
      </div>
    </div>
  )
}

/** Shared body used by both saved-agent AvatarPicker and create-flow DraftAvatarPicker. */
function AvatarPickerBody({
  avatar,
  disabled,
  busy = false,
  onPick,
  pictureSlot,
  notice,
}: {
  avatar: Avatar
  disabled: boolean
  busy?: boolean
  onPick: (next: Avatar) => void
  pictureSlot?: React.ReactNode
  notice?: React.ReactNode
}) {
  const initialTab: PickerTab = avatar.kind === 'image' && pictureSlot ? 'picture' : avatar.kind === 'face' ? 'face' : 'matrix'
  const [tab, setTab] = useState<PickerTab>(initialTab)
  const [category, setCategory] = useState<AgentMatrixCategory | 'all'>('all')

  const currentIcon = activeMatrixIcon(avatar)
  const currentTone = activeMatrixTone(avatar)
  const baseFace = baseFaceOf(avatar)
  const visibleIcons = useMemo(
    () => (category === 'all' ? AGENT_MATRIX_ICONS : AGENT_MATRIX_ICONS.filter(id => AGENT_MATRIX_SPECS[id].category === category)),
    [category],
  )

  const pickMatrix = (icon: AgentMatrixIcon, tone: AgentMatrixTone = currentTone, hue: AgentHue = avatar.hue) => {
    onPick({ kind: 'matrix', ...baseFace, hue, icon, tone })
  }

  const pickHue = (hue: AgentHue) => {
    if (tab === 'matrix' || avatar.kind === 'matrix') {
      pickMatrix(currentIcon, currentTone, hue)
    } else {
      onPick({ kind: 'face', ...baseFace, hue })
    }
  }

  const shuffle = () => {
    if (disabled) return
    const nextIcon = AGENT_MATRIX_ICONS[Math.floor(Math.random() * AGENT_MATRIX_ICONS.length)]!
    const nextHue = AGENT_HUES[Math.floor(Math.random() * AGENT_HUES.length)]!
    setTab('matrix')
    onPick({ kind: 'matrix', ...baseFace, hue: nextHue, icon: nextIcon, tone: currentTone })
  }

  const tabs: Array<{ id: PickerTab; label: string }> = [
    { id: 'matrix', label: COPY.tabMatrix },
    { id: 'face', label: COPY.tabFace },
    ...(pictureSlot ? [{ id: 'picture' as const, label: COPY.tabPicture }] : []),
  ]

  return (
    <div className="avatar-picker" aria-busy={busy || undefined}>
      <div className="avatar-picker-hero">
        <AgentAvatar avatar={avatar} size={56} />
        <div className="avatar-picker-hero-meta">
          <div className="avatar-picker-hero-name">{avatarName(avatar)}</div>
          <div className="avatar-picker-hero-sizes" aria-hidden="true">
            <AgentAvatar avatar={avatar} size={28} still />
            <AgentAvatar avatar={avatar} size={20} still />
            <AgentAvatar avatar={avatar} size={16} still bare />
          </div>
        </div>
        <Button size="xs" variant="ghost" disabled={disabled} onClick={shuffle} className="avatar-picker-shuffle">
          <Icon icon={Dices} size={14} />
          <span>{COPY.shuffle}</span>
        </Button>
      </div>

      <div className="avatar-picker-tabs" role="tablist" aria-label={COPY.avatar}>
        {tabs.map(item => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            className="avatar-picker-tab"
            onClick={() => setTab(item.id)}>
            {item.label}
          </button>
        ))}
      </div>

      {tab === 'matrix' && (
        <>
          <div className="avatar-picker-cats" role="group" aria-label={COPY.tabMatrix}>
            <button type="button" className="avatar-picker-cat" aria-pressed={category === 'all'} onClick={() => setCategory('all')}>
              {COPY.allCategories}
            </button>
            {AGENT_MATRIX_CATEGORIES.map(cat => (
              <button
                key={cat}
                type="button"
                className="avatar-picker-cat"
                aria-pressed={category === cat}
                onClick={() => setCategory(cat)}>
                {MATRIX_CATEGORY_NAMES[cat]}
              </button>
            ))}
          </div>

          <div className="avatar-picker-matrix-grid" role="radiogroup" aria-label={COPY.tabMatrix}>
            {visibleIcons.map(iconId => {
              const option: Avatar = { kind: 'matrix', ...baseFace, icon: iconId, tone: currentTone }
              const checked = avatar.kind === 'matrix' && avatar.icon === iconId
              const label = MATRIX_ICON_NAMES[iconId]
              return (
                <button
                  key={iconId}
                  type="button"
                  role="radio"
                  aria-checked={checked}
                  aria-label={label}
                  aria-disabled={disabled || undefined}
                  title={label}
                  className="avatar-picker-option avatar-picker-matrix-opt"
                  onClick={() => {
                    if (!disabled && !checked) pickMatrix(iconId)
                  }}>
                  <AgentAvatar avatar={option} size={32} still />
                </button>
              )
            })}
          </div>

          <div className="avatar-picker-tone-row">
            <span className="avatar-picker-label">{COPY.tone}</span>
            <div className="avatar-picker-tone-pills" role="radiogroup" aria-label={COPY.tone}>
              {AGENT_MATRIX_TONES.map(tone => {
                const checked = avatar.kind === 'matrix' ? currentTone === tone : tone === 'spark'
                return (
                  <button
                    key={tone}
                    type="button"
                    role="radio"
                    aria-checked={checked}
                    aria-disabled={disabled || undefined}
                    className="avatar-picker-tone-pill"
                    onClick={() => {
                      if (!disabled) pickMatrix(currentIcon, tone)
                    }}>
                    {MATRIX_TONE_NAMES[tone]}
                  </button>
                )
              })}
            </div>
          </div>

          <HueSwatchRow hue={avatar.hue} pictured={avatar.kind === 'image'} disabled={disabled} onPickHue={pickHue} />
        </>
      )}

      {tab === 'face' && (
        <>
          {FACE_ROWS.map(row => (
            <FacePartRow key={row.part} row={row} avatar={avatar} disabled={disabled} onPick={onPick} />
          ))}
          <HueSwatchRow hue={avatar.hue} pictured={avatar.kind === 'image'} disabled={disabled} onPickHue={pickHue} />
        </>
      )}

      {tab === 'picture' && pictureSlot}
      {notice}
    </div>
  )
}

/**
 * The Agent page's avatar button & popover picker: supports 32 precision dot-matrix icons, classic bracket faces,
 * 13 custom colors, spark/tint coloring modes, and picture upload. Choices commit immediately with revision checks.
 */
export function AvatarPicker({
  agent,
  state,
  writes,
  disabled,
  onReload,
}: {
  agent: CustomAgentSummary
  state: AvatarState
  writes: AgentWrites
  disabled: boolean
  onReload: () => void
}) {
  useLocale()
  const key = `avatar:${agent.id}`
  const write = writeFor(writes.state, key)
  const upload = useAvatarUpload(agent, onReload)
  const locked = disabled || writes.saving || writes.held || upload.held
  const [open, setOpen] = useState(false)
  const notice = (
    <WriteNotice
      state={write}
      onRetry={() => void writes.retry()}
      onReload={() => {
        writes.clear()
        onReload()
      }}
    />
  )
  const pick = (avatar: Avatar) => {
    upload.clear()
    void writes.run(key, `custom-agents/${encodeURIComponent(agent.id)}`, 'PATCH', { avatar, baseRevision: agent.revision })
  }
  const clearPicture = () => {
    upload.clear()
    void writes.run(key, `custom-agents/${encodeURIComponent(agent.id)}/avatar-image`, 'DELETE', { baseRevision: agent.revision })
  }
  return (
    <>
      <Popover
        label={COPY.avatar}
        size="md"
        side="auto"
        align="start"
        onOpenChange={setOpen}
        trigger={props => (
          <button {...props} type="button" className="agent-head-avatar" aria-label={COPY.currentAvatar(agent.name)}>
            <AgentAvatar avatar={agent.avatar} size={56} state={state} />
          </button>
        )}>
        <AvatarPickerBody
          avatar={agent.avatar}
          disabled={locked}
          busy={write !== null && 'phase' in write && write.phase === 'saving'}
          onPick={pick}
          pictureSlot={
            <PictureRow
              hasPicture={agent.avatar.kind === 'image'}
              upload={upload.state}
              disabled={disabled || writes.saving || writes.held}
              onChoose={file => {
                writes.clear()
                void upload.choose(file)
              }}
              onRetry={() => void upload.retry()}
              onClear={clearPicture}
              onReload={() => {
                upload.clear()
                onReload()
              }}
            />
          }
          notice={notice}
        />
      </Popover>
      {/* Closed, the header still says what became of the last choice, since it holds every other change back. */}
      {!open && write && 'kind' in write && <div className="avatar-picker-notice">{notice}</div>}
      {!open && upload.state.phase === 'unknown' && (
        <div className="avatar-picker-notice">
          <InlineNotice tone="warn" title={COPY.unknown} action={<Button onClick={() => void upload.retry()}>{COPY.retrySame}</Button>}>
            {upload.state.message}
          </InlineNotice>
        </div>
      )}
    </>
  )
}

/**
 * The avatar picker for an Agent still being created: supports all 32 dot-matrix icons, classic faces, and 13 colors.
 * Nothing is written until 创建; the live preview updates immediately.
 */
export function DraftAvatarPicker({ avatar, name, onPick }: { avatar: Avatar; name: string; onPick: (next: Avatar) => void }) {
  useLocale()
  return (
    <Popover
      label={COPY.avatar}
      size="md"
      side="auto"
      align="start"
      trigger={props => (
        <button {...props} type="button" className="agent-head-avatar helper-create-face" aria-label={COPY.draftAvatar(name)}>
          <AgentAvatar avatar={avatar} size={72} />
        </button>
      )}>
      <AvatarPickerBody avatar={avatar} disabled={false} onPick={onPick} />
    </Popover>
  )
}
