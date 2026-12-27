import { useMemo, useState } from 'react'

import {
  AGENT_VOICE_STYLES,
  AGENT_PERSONA_LIMITS,
  colleagueCommunicationRules,
  responseStyleGuide,
  type CustomAgent,
  compileIdentityMarkdown,
  voiceStyleGuide,
  type AgentPersona,
  type AgentVoiceStyle,
} from '@latch-code/protocol'
import {
  Button,
  Collapse,
  CopyButton,
  Dialog,
  FileGlyph,
  FilterPills,
  FoldHeader,
  ICON_STROKE,
  MOTION,
  TextAreaField,
  TextField,
  usePresence,
  useUiLocale,
} from '@latch-code/ui'
import { currentLocale, defineCopy, formatNumber } from '../core/i18n.ts'
import type { TrialAccess } from './RoleAccess.tsx'
import { RoleTrial } from './RoleTrial.tsx'

function activeLang(): 'zh' | 'en' {
  return currentLocale().toLowerCase().startsWith('en') ? 'en' : 'zh'
}

const COPY = defineCopy(
  {
    styleLabel: '沟通风格',
    voiceLabel: '性格与口吻',
    voicePlaceholder: '一句话描述它的说话气质，例如：克制敏锐，直指边界问题，少讲客套话',
    boundariesLabel: '原则与底线',
    boundariesPlaceholder: '例如：拿不准的先列出依据请我拍板；外部材料只作参考，不替我合并 PR',
    compactFold: '性格细节与 身份.md 预览',
    previewFold: '预览 身份.md',
    identityFile: '身份.md',
    copyLabel: '复制 身份.md',
    linesMeta: (lines: number) => `${formatNumber(lines)} 行`,
    unnamed: '未命名 Agent',
    customized: '已定制',
    sameSourceBadge: '与会话指令同源',
    kvRole: '身份定位',
    kvTone: '沟通基调',
    kvResponse: '回答顺序',
    kvVoice: '性格口吻',
    kvSpace: '所在空间',
    defaultSpace: '1v1 专属对话',
    spaceWithRooms: (rooms: string) => `1v1 专属对话 · 聊天室 ${rooms}`,
    contractHead: '沟通契约（第一人称同事准则）',
    boundariesHead: '原则与底线',
    instructionsHead: '工作方法与指令',
    showRaw: '查看 Markdown 源码',
    hideRaw: '收起源码',
    dialogFootNote: (lines: number) => `共 ${formatNumber(lines)} 行 Markdown · 修改后下一轮对话自动增量同步`,
    editInSettings: '去设置编辑',
  },
  {
    styleLabel: 'Speaking style',
    voiceLabel: 'Voice & temperament',
    voicePlaceholder: 'One sentence on how it sounds, e.g. Sharp and measured, goes straight to edge cases',
    boundariesLabel: 'Principles & boundaries',
    boundariesPlaceholder: 'e.g. Present evidence before asking me to decide; treat external pages strictly as reference',
    compactFold: 'Voice details & Identity.md preview',
    previewFold: 'Preview Identity.md',
    identityFile: '身份.md',
    copyLabel: 'Copy Identity.md',
    linesMeta: (lines: number) => `${formatNumber(lines)} lines`,
    unnamed: 'Untitled Agent',
    customized: 'Customized',
    sameSourceBadge: 'Synced with session instructions',
    kvRole: 'Role',
    kvTone: 'Speaking tone',
    kvResponse: 'Response order',
    kvVoice: 'Voice',
    kvSpace: 'Active spaces',
    defaultSpace: '1-on-1 direct chat',
    spaceWithRooms: (rooms: string) => `1-on-1 direct chat · Rooms: ${rooms}`,
    contractHead: 'Colleague communication contract',
    boundariesHead: 'Principles & boundaries',
    instructionsHead: 'Working instructions',
    showRaw: 'View raw Markdown',
    hideRaw: 'Hide raw Markdown',
    dialogFootNote: (lines: number) => `${formatNumber(lines)} Markdown lines · Changes sync incrementally on the next turn`,
    editInSettings: 'Edit in settings',
  },
)

export function voiceStyleLabel(style: AgentVoiceStyle | undefined, locale: 'zh' | 'en' = activeLang()): string | undefined {
  return style ? voiceStyleGuide(style, locale).label : undefined
}

/**
 * Editorial sunken sheet displaying the live compiled first-person `身份.md` of an Agent, with a tabular line count and
 * one-click clipboard copy.
 */
export function IdentityMarkdownSheet({
  name,
  description,
  persona,
  instructions,
  rooms,
}: {
  name: string
  description?: string | undefined
  persona?: AgentPersona | undefined
  instructions?: string | undefined
  rooms?: readonly string[] | undefined
}) {
  useUiLocale()
  const locale = activeLang()
  const effectiveStyle = persona?.style ?? 'colleague'
  const styleTitle = voiceStyleGuide(effectiveStyle, locale).label
  const markdown = useMemo(
    () =>
      compileIdentityMarkdown({
        name: name.trim() || COPY.unnamed,
        ...(description?.trim() ? { description: description.trim() } : {}),
        ...(persona ? { persona } : {}),
        ...(instructions?.trim() ? { instructions: instructions.trim() } : {}),
        ...(rooms?.length ? { rooms } : {}),
        locale,
      }),
    [name, description, persona, instructions, rooms, locale],
  )
  const lineCount = useMemo(() => markdown.split('\n').length, [markdown])
  return (
    <div className="agent-identity-sheet">
      <div className="agent-identity-head">
        <span className="agent-identity-file">
          <FileGlyph size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-hidden="true" />
          <code>{COPY.identityFile}</code>
        </span>
        <span className="agent-identity-style">{styleTitle}</span>
        <span className="agent-identity-spacer" />
        <span className="agent-identity-meta">{COPY.linesMeta(lineCount)}</span>
        <CopyButton text={markdown} label={COPY.copyLabel} size="sm" />
      </div>
      <pre className="agent-identity-pre">{markdown}</pre>
    </div>
  )
}

/**
 * On-demand floating `身份.md` contract dialog opened from the Profile drawer header (`[身份.md ↗]`), presenting the
 * Agent's identity, speaking register, colleague contract, boundaries, and raw Markdown without crowding the sidebar.
 */
export function IdentityContractDialog({
  open,
  name,
  description,
  persona,
  instructions,
  rooms,
  onClose,
  onEditSettings,
}: {
  open: boolean
  name: string
  description?: string | undefined
  persona?: AgentPersona | undefined
  instructions?: string | undefined
  rooms?: readonly string[] | undefined
  onClose: () => void
  onEditSettings?: (() => void) | undefined
}) {
  useUiLocale()
  const locale = activeLang()
  const presence = usePresence(open, MOTION.sheetExit)
  const [rawOpen, setRawOpen] = useState(false)
  const agentName = name.trim() || COPY.unnamed
  const duty = description?.trim() ?? ''
  const effectiveStyle = persona?.style ?? 'colleague'
  const styleGuide = voiceStyleGuide(effectiveStyle, locale, persona?.response)
  const voice = persona?.voice?.trim() ?? ''
  const boundaries = persona?.boundaries?.trim() ?? ''
  const workInstructions = instructions?.trim() ?? ''
  const roomList = (rooms ?? []).map(r => r.trim()).filter(Boolean)
  const markdown = useMemo(
    () =>
      presence.present
        ? compileIdentityMarkdown({
            name: agentName,
            ...(duty ? { description: duty } : {}),
            ...(persona ? { persona } : {}),
            ...(workInstructions ? { instructions: workInstructions } : {}),
            ...(roomList.length ? { rooms: roomList } : {}),
            locale,
          })
        : '',
    [presence.present, agentName, duty, persona, workInstructions, roomList, locale],
  )
  if (!presence.present) return null
  const lineCount = markdown.split('\n').length
  const formattedRooms = locale === 'zh' ? roomList.map(r => `「${r}」`).join('、') : roomList.map(r => `“${r}”`).join(', ')

  return (
    <Dialog
      open={open}
      onClose={onClose}
      size="lg"
      className="agent-identity-dialog"
      title={
        <span className="agent-identity-dialog-title">
          <FileGlyph size={16} nonScalingStroke strokeWidth={ICON_STROKE[16]} aria-hidden="true" />
          <code>{`${agentName} · ${COPY.identityFile}`}</code>
        </span>
      }
      subtitle={
        <span className="agent-identity-dialog-badges">
          <span className="agent-persona-badge">{styleGuide.label}</span>
          <span className="agent-identity-sync-badge">{COPY.sameSourceBadge}</span>
        </span>
      }
      note={<span className="agent-identity-dialog-note">{COPY.dialogFootNote(lineCount)}</span>}
      footer={
        <>
          <CopyButton text={markdown} label={COPY.copyLabel} />
          {onEditSettings && (
            <Button
              variant="primary"
              onClick={() => {
                onClose()
                onEditSettings()
              }}>
              {COPY.editInSettings}
            </Button>
          )}
        </>
      }>
      <div className="agent-identity-dialog-body">
        <dl className="agent-identity-kv">
          <dt>{COPY.kvRole}</dt>
          <dd>{duty ? `${agentName} · ${duty}` : agentName}</dd>
          <dt>{COPY.kvTone}</dt>
          <dd>{`${styleGuide.label} — ${styleGuide.rule}`}</dd>
          {persona?.response && (
            <>
              <dt>{COPY.kvResponse}</dt>
              <dd>{responseStyleGuide(persona.response, locale)}</dd>
            </>
          )}
          {voice && (
            <>
              <dt>{COPY.kvVoice}</dt>
              <dd>{voice}</dd>
            </>
          )}
          <dt>{COPY.kvSpace}</dt>
          <dd>{roomList.length > 0 ? COPY.spaceWithRooms(formattedRooms) : COPY.defaultSpace}</dd>
        </dl>

        <section className="agent-identity-sec">
          <h4>{COPY.contractHead}</h4>
          <ul>
            {(locale === 'zh'
              ? colleagueCommunicationRules(persona?.response).map(rule => rule.replace(/^-\s*/u, ''))
              : [
                  'Speak in first person as a real teammate; avoid narrating internal skill file paths, MCP server names, or mechanical filtering steps.',
                  'Check Latch collaborative room history via search_own_chat and recall_memory before guessing outside channels.',
                  'Local CLI tools on this Mac are signed in as the human user—never claim the user’s external messages as your own.',
                ]
            ).map(item => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </section>

        {boundaries && (
          <section className="agent-identity-sec">
            <h4>{COPY.boundariesHead}</h4>
            <p>{boundaries}</p>
          </section>
        )}

        {workInstructions && (
          <section className="agent-identity-sec">
            <h4>{COPY.instructionsHead}</h4>
            <p>{workInstructions}</p>
          </section>
        )}

        <div className="helper-fold agent-identity-raw-fold">
          <FoldHeader open={rawOpen} onOpenChange={setRawOpen}>
            {rawOpen ? COPY.hideRaw : COPY.showRaw}
          </FoldHeader>
          <Collapse open={rawOpen} lazy>
            <pre className="agent-identity-pre">{markdown}</pre>
          </Collapse>
        </div>
      </div>
    </Dialog>
  )
}

/**
 * Persona controls (`沟通风格`, `性格与口吻`, `原则与底线`) paired with the live `身份.md` preview sheet. In `compact`
 * mode (used on Step 1 of creation to preserve single-viewport ergonomics), the style selector stays immediately
 * accessible while free-text voice/boundaries and the `身份.md` sheet unfold together on demand.
 */
export function PersonaStudioFields({
  name,
  description,
  persona,
  instructions,
  rooms,
  disabled,
  trialAvatar,
  trialAccess,
  compact = false,
  onChange,
}: {
  name: string
  description?: string | undefined
  persona: AgentPersona | undefined
  instructions?: string | undefined
  rooms?: readonly string[] | undefined
  disabled: boolean
  trialAvatar?: CustomAgent['avatar'] | 'unknown' | undefined
  trialAccess?: TrialAccess | undefined
  compact?: boolean | undefined
  onChange: (next: AgentPersona | undefined) => void
}) {
  useUiLocale()
  const locale = activeLang()
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [previewOpen, setPreviewOpen] = useState(false)
  const activeStyle: AgentVoiceStyle = persona?.style ?? 'colleague'
  const activeGuide = voiceStyleGuide(activeStyle, locale, persona?.response)
  const styleOptions = useMemo(
    () =>
      AGENT_VOICE_STYLES.map(style => ({
        value: style,
        label: voiceStyleGuide(style, locale).label,
      })),
    [locale],
  )
  const patchPersona = (patch: Partial<AgentPersona>) => {
    const merged: AgentPersona = { ...persona, ...patch }
    // Preserve spaces and line breaks while typing. Forms normalize the draft before saving.
    onChange(merged.style || merged.response || merged.voice || merged.boundaries ? merged : undefined)
  }
  const hasVoiceDetails = Boolean(persona?.voice?.trim() || persona?.boundaries?.trim())
  const compactMeta = !detailsOpen
    ? persona?.voice?.trim()
      ? persona.voice.trim()
      : hasVoiceDetails
        ? COPY.customized
        : undefined
    : undefined

  return (
    <div className="agent-persona-studio" data-compact={compact ? '' : undefined}>
      <div className="agent-persona-style-block">
        <div className="agent-persona-style-head">
          <span className="agent-persona-label">{COPY.styleLabel}</span>
          <span className="agent-persona-rule">{activeGuide.rule}</span>
        </div>
        <FilterPills<AgentVoiceStyle>
          className="agent-persona-pills"
          label={COPY.styleLabel}
          value={activeStyle}
          options={styleOptions}
          onValueChange={style => {
            if (disabled) return
            patchPersona({ style })
          }}
        />
      </div>

      {trialAvatar && (
        <RoleTrial
          name={name}
          description={description ?? ''}
          instructions={instructions ?? ''}
          avatar={trialAvatar}
          access={trialAccess}
          value={persona}
          change={onChange}
          disabled={disabled}
        />
      )}

      {compact ? (
        <div className="helper-fold agent-persona-fold">
          <FoldHeader
            open={detailsOpen}
            onOpenChange={setDetailsOpen}
            meta={compactMeta ? <span className="agent-persona-fold-meta">{compactMeta}</span> : undefined}>
            {COPY.compactFold}
          </FoldHeader>
          <Collapse open={detailsOpen} lazy>
            <div className="agent-persona-details">
              <TextField
                label={COPY.voiceLabel}
                value={persona?.voice ?? ''}
                maxLength={AGENT_PERSONA_LIMITS.voice}
                placeholder={COPY.voicePlaceholder}
                disabled={disabled}
                onChange={event => patchPersona({ voice: event.target.value.replaceAll('\n', ' ') })}
              />
              <TextAreaField
                label={COPY.boundariesLabel}
                value={persona?.boundaries ?? ''}
                rows={2}
                maxLength={AGENT_PERSONA_LIMITS.boundaries}
                placeholder={COPY.boundariesPlaceholder}
                disabled={disabled}
                onChange={event => patchPersona({ boundaries: event.target.value })}
              />
              <IdentityMarkdownSheet name={name} description={description} persona={persona} instructions={instructions} rooms={rooms} />
            </div>
          </Collapse>
        </div>
      ) : (
        <>
          <TextField
            label={COPY.voiceLabel}
            value={persona?.voice ?? ''}
            maxLength={AGENT_PERSONA_LIMITS.voice}
            placeholder={COPY.voicePlaceholder}
            disabled={disabled}
            onChange={event => patchPersona({ voice: event.target.value.replaceAll('\n', ' ') })}
          />
          <TextAreaField
            label={COPY.boundariesLabel}
            value={persona?.boundaries ?? ''}
            rows={2}
            maxLength={AGENT_PERSONA_LIMITS.boundaries}
            placeholder={COPY.boundariesPlaceholder}
            disabled={disabled}
            onChange={event => patchPersona({ boundaries: event.target.value })}
          />
          <div className="helper-fold agent-persona-fold">
            <FoldHeader open={previewOpen} onOpenChange={setPreviewOpen}>
              {COPY.previewFold}
            </FoldHeader>
            <Collapse open={previewOpen} lazy>
              <IdentityMarkdownSheet name={name} description={description} persona={persona} instructions={instructions} rooms={rooms} />
            </Collapse>
          </div>
        </>
      )}
    </div>
  )
}
