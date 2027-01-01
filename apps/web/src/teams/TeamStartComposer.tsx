import { draftFigures } from '../composer/imageReferences.ts'
import { useAttachments } from '../hooks/useAttachments.ts'
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  canPropose,
  readsProjectFiles,
  type HostCatalog,
  type PromptTemplate,
  type SessionCommand,
  type SessionSkill,
  type TeamPreset,
} from '@latch-code/protocol'
import { Button, Collapse, ICON_STROKE, InlineNotice, SegmentedControl, SendGlyph, Spinner, Swap, Tooltip } from '@latch-code/ui'
import { listedAgents } from '../agents/model.ts'
import { AttachmentButton, AttachmentDrafts, dropAttachments, pasteAttachments } from '../composer/AttachmentDrafts.tsx'
import { ComposerControl } from '../composer/ComposerControl.tsx'
import { ComposerPermission } from '../composer/ComposerPermission.tsx'
import { readOnSelect, readsOnPermission, useReading } from '../composer/harnessCatalogue.tsx'
import { DraftHarnessControl } from '../composer/ModelControl.tsx'
import { DraftModelControl } from '../composer/ModelPanel.tsx'
import { draftPermission, draftRead } from '../composer/permission.ts'
import { PromptEditor, type PromptInput } from '../composer/PromptEditor.tsx'
import { promptLengthError } from '../composer/promptLength.ts'
import { SlashCommands, useSlashCommands } from '../composer/SlashCommands.tsx'
import {
  draftConfig,
  draftStart,
  findHarness,
  harnessFolderLimit,
  harnessName,
  readChoice,
  resolveChoice,
  startChoices,
  withLadderMode,
  type ComposerChoice,
} from '../composerChoice.ts'
import { CONNECTION_COPY } from '../core/hostState.ts'
import { useApi } from '../core/hostScope.tsx'
import { computerName } from '../core/securityCopy.ts'
import { primarySendKeys } from '../workbenchShortcuts.ts'
import { useDraft } from '../hooks/draftStore.ts'
import { useFileMentions } from '../hooks/useFileMentions.tsx'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { AutoTeamEdits } from './AutoTeamEdits.tsx'
import { TEAM_COPY } from './copy.ts'
import { autoPickHarnesses, memberChoice, memberStart, withPick } from './memberModel.ts'
import {
  acceptanceTooLong,
  autoTeamTooLong,
  canHostAutoTeam,
  nextHarness,
  supportsAutoTeam,
  supportsAutoTeamEdits,
  type TeamSplitWay,
} from './model.ts'
import {
  blueprintToPresetInput,
  configRecordOf,
  presetToTeamRows,
  resolveRolePick,
  resolveTeamTasks,
  rowsToPresetInput,
  useRememberedTeamPreset,
  type TeamStarterBlueprint,
} from './presets.ts'
import { draftKey, useRememberedLeadHarness, useTeamAcceptanceDraft, useTeamCreate, useTeamDraft, useTeamSplitWay } from './start.ts'
import { AcceptanceField, makeTeamRow, TeamMemberList } from './TeamMemberList.tsx'
import { RoleMentionChips, SaveTeamPresetDialog, TeamPresetBar } from './TeamPresetBar.tsx'

export function TeamStartComposer({
  shell,
  catalog,
  below,
  over,
  commands,
  skills,
  skillsTruncated,
  templates,
}: {
  shell: ShellState
  catalog: HostCatalog
  below?: ReactNode
  over?: ReactNode
  commands?: readonly SessionCommand[] | undefined
  skills?: readonly SessionSkill[] | undefined
  skillsTruncated?: boolean | undefined
  templates?: readonly PromptTemplate[] | undefined
}) {
  const api = useApi()
  const {
    access,
    owner,
    choice,
    submission,
    setSubmissionDraft,
    attachmentDraft: startAttachments,
    mentionChoice,
    openSettings,
    manageProviders,
    refresh,
    choose,
    preferences,
    coarse,
    newChoicesLocked,
  } = shell
  const draftText = useDraft(submission.draftStore)
  const deviceId = shell.snapshot.device.id
  const key = draftKey(deviceId, 'home:team')
  const [rememberedLeadId, rememberLeadId] = useRememberedLeadHarness(deviceId)
  const [leadPatch, setLeadPatch] = useState<Partial<ComposerChoice>>({})

  const ready = useMemo(() => autoPickHarnesses(catalog), [catalog])
  const leadHarness = rememberedLeadId ? findHarness(catalog, rememberedLeadId) : undefined
  const validLeadId = leadHarness ? leadHarness.id : undefined

  const rememberedChoice = useMemo(() => readChoice(api, deviceId), [api, deviceId])
  const resolvedLeadChoice = useMemo<ComposerChoice>(() => {
    if (!validLeadId) {
      return {
        mode: 'agent',
        ...(choice.workspaceId ? { workspaceId: choice.workspaceId } : {}),
        ...(choice.projectSkipped ? { projectSkipped: true } : {}),
      }
    }
    const base = resolveChoice(
      catalog,
      draftStart(
        catalog,
        {
          ...rememberedChoice,
          ...(choice.workspaceId ? { workspaceId: choice.workspaceId } : {}),
        },
        { harnessId: validLeadId },
        access,
      ),
    )
    return resolveChoice(catalog, {
      ...base,
      ...leadPatch,
      harnessId: validLeadId,
      mode: 'agent',
      ...(choice.workspaceId ? { workspaceId: choice.workspaceId } : {}),
    })
  }, [validLeadId, catalog, rememberedChoice, choice.workspaceId, choice.projectSkipped, access, leadPatch])

  const updateLeadChoice = (patch: Partial<ComposerChoice>) => {
    if (patch.harnessId) {
      rememberLeadId(patch.harnessId)
      setLeadPatch({})
      return
    }
    setLeadPatch(prev => ({ ...prev, ...patch }))
  }

  const [acceptance, setAcceptance] = useTeamAcceptanceDraft(key)
  const [pickedWay, setWay, discardAuto] = useTeamSplitWay(key, 'agent')
  const splitSupported = !leadHarness || canPropose(leadHarness)
  const autoOffered = supportsAutoTeam(catalog, leadHarness)
  const splitWay: TeamSplitWay = splitSupported && (pickedWay !== 'auto' || autoOffered) ? pickedWay : 'manual'
  const autoTeam = splitWay === 'auto'
  const editsOffered = supportsAutoTeamEdits(catalog, access.scopes, leadHarness)
  const [edits, setEdits] = useState(false)

  const [rows, setRows] = useTeamDraft(key, () => {
    const first = makeTeamRow(nextHarness([], ready, validLeadId))
    return [first, makeTeamRow(nextHarness([first], ready, validLeadId))]
  })
  const { status, create, forget } = useTeamCreate(key, refresh)
  const [maxRunning, setMaxRunning] = useState<number>()
  const [notesShared, setNotesShared] = useState<boolean>()
  const [activeBlueprintId, setActiveBlueprintId] = useState<string>()
  const [savingPreset, setSavingPreset] = useState(false)
  const [selectedPresetId, choosePresetId] = useRememberedTeamPreset(deviceId, shell.snapshot.teamPresets)
  const activePreset = useMemo(
    () => (selectedPresetId ? shell.snapshot.teamPresets?.find(item => item.id === selectedPresetId) : undefined),
    [selectedPresetId, shell.snapshot.teamPresets],
  )
  const presetMode = Boolean(activePreset || activeBlueprintId)
  const personalAgents = useMemo(() => listedAgents(shell.snapshot), [shell.snapshot])

  const place = { projectId: choice.workspaceId, access }

  const applyPresetObject = (
    source: Pick<TeamPreset, 'splitWay' | 'lead' | 'roles' | 'maxRunning' | 'acceptance' | 'notesShared'>,
    nextPresetId: string | undefined,
    blueprintId?: string,
  ) => {
    choosePresetId(nextPresetId)
    setActiveBlueprintId(blueprintId)
    if (source.lead?.harnessId && findHarness(catalog, source.lead.harnessId)?.status === 'ready') {
      rememberLeadId(source.lead.harnessId)
      const resolvedLead = resolveRolePick(catalog, rememberedChoice, source.lead, place, access.scopes)
      setLeadPatch({
        ...(resolvedLead.pick?.model ? { model: resolvedLead.pick.model } : {}),
        ...(resolvedLead.pick?.config
          ? { config: resolvedLead.pick.config }
          : source.lead.config
            ? { config: configRecordOf(source.lead.config) }
            : {}),
      })
    }
    setWay(source.splitWay)
    setAcceptance(source.acceptance ?? '')
    setMaxRunning(source.maxRunning)
    setNotesShared(source.notesShared)
    setRows(presetToTeamRows(source, catalog, rememberedChoice, place, access.scopes))
  }

  const selectSavedPreset = (preset: TeamPreset | undefined) => {
    if (!preset) {
      choosePresetId(undefined)
      setActiveBlueprintId(undefined)
      setNotesShared(undefined)
      setMaxRunning(undefined)
      setRows(undefined)
      return
    }
    applyPresetObject(preset, preset.id, undefined)
  }

  const selectBlueprint = (bp: TeamStarterBlueprint) => {
    const built = blueprintToPresetInput(bp, catalog, validLeadId)
    applyPresetObject(
      {
        splitWay: built.splitWay,
        ...(built.lead ? { lead: built.lead } : {}),
        roles: built.roles.map((r, idx) => ({ ...r, id: r.id ?? `rol_bp_${idx}` })),
        ...(built.maxRunning ? { maxRunning: built.maxRunning } : {}),
        ...(built.acceptance ? { acceptance: built.acceptance } : {}),
        ...(built.notesShared ? { notesShared: true } : {}),
      },
      undefined,
      bp.id,
    )
  }

  const promptText = draftText.trim()
  const memberTasks = useMemo(
    () =>
      resolveTeamTasks(
        rows,
        promptText,
        row => {
          const base = row.harnessId ? memberChoice(catalog, rememberedChoice, row.harnessId, place) : undefined
          return memberStart(catalog, base && withPick(catalog, base, row.pick))
        },
        [],
        presetMode,
      ),
    [rows, promptText, catalog, rememberedChoice, choice.workspaceId, access, presetMode],
  )

  const draftReading = useReading(leadHarness)
  const leadPermission = useMemo(
    () =>
      leadHarness
        ? draftPermission(
            leadHarness,
            'agent',
            withLadderMode(leadHarness, draftConfig(leadHarness, resolvedLeadChoice.config)?.config, resolvedLeadChoice.config),
            draftRead(leadHarness, access, draftReading),
            access.scopes,
          )
        : undefined,
    [leadHarness, resolvedLeadChoice.config, access, draftReading],
  )

  const offline = shell.connection === 'offline'
  const sending = status.state === 'sending'
  const unknown = status.state === 'unknown'
  // A team shares the home tray, but its lead can take different input from the ordinary draft's model.
  const leadChoices = validLeadId ? startChoices(catalog, resolvedLeadChoice) : {}
  const leadAttachments = useAttachments({
    trayKey: startAttachments.trayKey,
    enabled: !!validLeadId && catalog.features?.attachments === true && access.scopes.has('run'),
    locked: sending || unknown || newChoicesLocked,
    connectionReported: offline || shell.connection === 'reconnecting',
    revision: JSON.stringify([leadHarness?.status, leadHarness?.attachmentsReported ?? null]),
    selection: {
      harnessId: validLeadId ?? '',
      workspaceId: choice.workspaceId ?? catalog.defaults.workspaceId,
      ...(leadChoices.model ? { model: leadChoices.model } : {}),
    },
  })
  const attachmentDraft = validLeadId ? leadAttachments : startAttachments
  const locked = sending || unknown || newChoicesLocked || attachmentDraft.preparing
  const figures = draftFigures(draftText, attachmentDraft)
  useLayoutEffect(() => {
    if (!locked) attachmentDraft.releaseFigures(figures.reserved)
  }, [locked, attachmentDraft, figures])
  const lengthError = autoTeam && autoTeamTooLong(promptText) ? TEAM_COPY.tooLong : promptLengthError(draftText)
  const acceptOver = acceptanceTooLong(acceptance)
  const autoProjectReady = canHostAutoTeam(catalog, choice.workspaceId ?? catalog.defaults.workspaceId)
  const autoBlock = !autoProjectReady
    ? TEAM_COPY.autoTeamProject
    : attachmentDraft?.items.length || mentionChoice.refs.length
      ? TEAM_COPY.autoTeamTextOnly
      : !promptText
        ? TEAM_COPY.writeLeadFirst
        : promptText.startsWith('/')
          ? TEAM_COPY.slashInInput
          : undefined

  const destination = shell.homeComposerState.block
  const selectedCount = submission.worktree?.from === 'selected-head' ? submission.worktree.folderIds.length : undefined
  const leadLimit = harnessFolderLimit(
    catalog.workspaces.find(project => project.id === choice.workspaceId),
    leadHarness,
    selectedCount,
  )
  const blockReason =
    figures.issue?.message
    ?? leadLimit
    ?? (offline
      ? CONNECTION_COPY.offline
      : destination?.kind === 'project-required'
        ? destination.message
        : !validLeadId
          ? TEAM_COPY.pickLeadFirst
          : acceptOver
            ? TEAM_COPY.acceptanceTooLong
            : lengthError
              ? lengthError
              : autoTeam
                ? autoBlock
                : splitWay === 'manual'
                  ? !memberTasks
                    ? TEAM_COPY.writeFirst
                    : undefined
                  : !promptText && !attachmentDraft?.items.length
                    ? TEAM_COPY.writeLeadFirst
                    : undefined)
  const sendable = !locked && blockReason === undefined

  const submit = async () => {
    if (!sendable && !unknown) return
    if (!validLeadId && !unknown) return
    const attachmentIds = attachmentDraft?.items.length ? await attachmentDraft.wait() : []
    if (attachmentDraft?.items.length && !attachmentIds) return
    const leadPrompt = promptText || (splitWay === 'manual' && memberTasks ? memberTasks.map(t => t.title).join('；') : '')
    const answer = await create({
      lead: {
        prompt: leadPrompt,
        harnessId: validLeadId ?? '',
        ...(choice.workspaceId ? { workspaceId: choice.workspaceId } : {}),
        mode: 'agent',
        ...leadChoices,
        ...(submission.worktree ? { worktree: submission.worktree.from === 'head' ? true : submission.worktree } : {}),
        ...(mentionChoice.refs.length ? { fileRefs: mentionChoice.refs } : {}),
        ...(attachmentIds?.length ? { attachmentIds } : {}),
      },
      ...(acceptance.trim() ? { acceptance: acceptance.trim() } : {}),
      ...(!autoTeam && promptText ? { goal: promptText } : {}),
      ...(!autoTeam && activePreset ? { presetId: activePreset.id } : {}),
      ...(autoTeam ? { autoTeam: true, ...(editsOffered && edits ? { autoTeamEdits: true } : {}) } : {}),
      ...(splitWay === 'manual' && memberTasks
        ? {
            tasks: memberTasks,
            ...(maxRunning ? { maxRunning } : {}),
            ...(notesShared ? { notesShared: true } : {}),
          }
        : {}),
    })
    if (!answer) return
    attachmentDraft?.clear()
    if (!activePreset) {
      setAcceptance(undefined)
      if (splitWay === 'manual') setRows(undefined)
    } else if (splitWay === 'manual') {
      setRows(rows.map(row => ({ ...row, text: '', skipped: undefined })))
    }
    if (autoTeam) discardAuto()
    setEdits(false)
    shell.chooseTeamMode(false)
    choose(answer.leadSessionId, undefined, { consumeDraft: { inputId: null, text: draftText } })
  }

  const formRef = useRef<HTMLFormElement>(null)
  const mainInputRef = useRef<PromptInput>(null)
  const [completion, setCompletion] = useState<{ draft: string; at: number | null }>()
  const completionCaret = completion?.draft === draftText ? completion.at : null
  const editMainDraft = (value: string, selection?: { start: number; end: number }) => {
    const input = mainInputRef.current
    if (input && !input.disabled) input.edit(value, selection)
    else setSubmissionDraft(value)
  }
  const mentions = useFileMentions(draftText, completionCaret, editMainDraft, mainInputRef, mentionChoice, formRef)
  const slash = useSlashCommands({
    draft: draftText,
    caret: completionCaret,
    commands,
    skills,
    skillsTruncated,
    templates,
    enabled: !locked,
    historyScope: { deviceId, ...(validLeadId ? { harnessId: validLeadId } : {}) },
    onDraft: (value, selection) => {
      editMainDraft(value, selection)
      mainInputRef.current?.focus({ preventScroll: true })
    },
  })

  const computer = access.local ? undefined : computerName(shell.snapshot.hostName)
  const manageEngines = owner ? () => openSettings('engines') : undefined
  const shortcut = primarySendKeys(preferences.sendKey, coarse)
  const completionScope = useMemo(
    () => ({
      workspaceId: choice.workspaceId ?? catalog.defaults.workspaceId,
      dataScope: shell.snapshot.device.dataScope,
      commands,
      skills,
      skillsTruncated,
      templates,
      deviceId,
    }),
    [
      choice.workspaceId,
      catalog.defaults.workspaceId,
      shell.snapshot.device.dataScope,
      commands,
      skills,
      skillsTruncated,
      templates,
      deviceId,
    ],
  )

  return (
    <div className="composer-stack composer-new team-start-stack">
      {over}
      <form
        ref={formRef}
        className="composer team-start-box"
        data-auto-team={autoTeam ? '' : undefined}
        onSubmit={event => {
          event.preventDefault()
          void submit()
        }}
        onDragOver={event => {
          if (attachmentDraft && [...(event.dataTransfer?.types ?? [])].includes('Files')) event.preventDefault()
        }}
        onDrop={event => {
          if (attachmentDraft) dropAttachments(event, attachmentDraft)
        }}>
        <div className="team-start-head">
          {catalog.features?.teamPresets && (
            <TeamPresetBar
              presets={shell.snapshot.teamPresets}
              selectedId={activePreset?.id}
              activeBlueprintId={activeBlueprintId}
              locked={locked}
              canSave={rows.length > 0 && access.scopes.has('run')}
              onSelectPreset={selectSavedPreset}
              onSelectBlueprint={selectBlueprint}
              onSaveCurrent={() => setSavingPreset(true)}
              onManage={() => shell.openSettings('teams')}
            />
          )}
          <div className="team-start-lead-row">
            <span className="team-start-lead-label">{TEAM_COPY.lead}</span>
            <ComposerControl name="harness">
              <DraftHarnessControl
                catalog={catalog}
                selectedCount={selectedCount}
                choice={resolvedLeadChoice}
                onChoice={updateLeadChoice}
                access={access}
                disabled={locked}
                onManage={manageEngines}
                onAdded={agent => {
                  rememberLeadId(agent.id)
                  setLeadPatch({})
                  void refresh()
                }}
                onRead={refresh}
                computer={computer}
              />
            </ComposerControl>
            <ComposerControl name="model">
              <DraftModelControl
                chooseAccount
                selectedCount={selectedCount}
                withLevel
                catalog={catalog}
                choice={resolvedLeadChoice}
                onChoice={updateLeadChoice}
                access={access}
                disabled={locked || !validLeadId}
                onManageModels={manageProviders}
                onProvidersChanged={() => {
                  void refresh()
                }}
                onRead={refresh}
                computer={computer}
              />
            </ComposerControl>
            <ComposerControl name="permission">
              <ComposerPermission
                draft
                permission={
                  leadPermission && validLeadId
                    ? {
                        view: leadPermission,
                        onChoose: value => {
                          if (leadPermission.option)
                            updateLeadChoice({ config: { ...resolvedLeadChoice.config, [leadPermission.option.id]: value } })
                        },
                        ...(!locked
                          ? {
                              onOpen: () => {
                                if (readsOnPermission(api, leadHarness, access)) readOnSelect(api, leadHarness, refresh)
                              },
                            }
                          : {}),
                      }
                    : undefined
                }
              />
            </ComposerControl>
          </div>
          <AcceptanceField
            value={acceptance}
            onChange={setAcceptance}
            disabled={locked}
            completion={completionScope}
            onSubmitKey={() => void submit()}
          />
        </div>

        <div className="team-start-main">
          {!locked && mentions.menu}
          {!locked && <SlashCommands menu={slash} anchorRef={formRef} />}
          {attachmentDraft && (
            <AttachmentDrafts
              controller={attachmentDraft}
              figures={figures}
              draft={draftText}
              fileRefs={mentionChoice.refs}
              onRepairFigures={next => {
                editMainDraft(next)
                mainInputRef.current?.focus({ preventScroll: true })
              }}
              locked={locked}
              onRestore={text => mainInputRef.current?.insertText(text) ?? false}
            />
          )}
          <div className="composer-input team-start-input">
            <PromptEditor
              inputRef={mainInputRef}
              value={draftText}
              onChange={(value, caret) => {
                setCompletion({ draft: value, at: caret })
                if (status.state === 'refused') forget()
                setSubmissionDraft(value)
              }}
              onCaret={(at, value) => setCompletion({ draft: value, at })}
              catalogue={{ commands, skills, figureIssues: figures.issue?.warnings }}
              refs={mentionChoice.refs}
              attributes={{
                label: TEAM_COPY.leadTaskLabel,
                autocomplete: slash.open || mentions.open ? 'list' : undefined,
                controls: slash.open ? slash.id : mentions.open ? mentions.listId : undefined,
                activeDescendant:
                  slash.open && slash.options[slash.active] ? `${slash.id}-${slash.active}` : !slash.open ? mentions.activeId : undefined,
              }}
              placeholder={TEAM_COPY.leadTaskPlaceholder}
              disabled={locked}
              onKeyDown={event => {
                if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return false
                if (slash.keydown(event)) return true
                if (mentions.keydown(event)) return true
                if (event.key !== 'Enter' || event.altKey || event.shiftKey || (event.metaKey && event.ctrlKey)) return false
                const explicit = event.metaKey || event.ctrlKey
                if (!explicit && (coarse || preferences.sendKey !== 'enter' || splitWay === 'manual')) return false
                event.preventDefault()
                if (sendable && !event.repeat) void submit()
                return true
              }}
              onPaste={event => {
                if (!attachmentDraft || !event.clipboardData) return false
                pasteAttachments(event, attachmentDraft)
                return event.defaultPrevented
              }}
            />
          </div>
          {autoTeam && (
            <div className="team-start-consent">
              <p className="team-consent">{TEAM_COPY.autoTeamConsent}</p>
              {editsOffered && <AutoTeamEdits checked={edits} locked={locked} onChange={setEdits} />}
              {autoBlock && autoBlock !== TEAM_COPY.writeLeadFirst && <InlineNotice tone="neutral">{autoBlock}</InlineNotice>}
            </div>
          )}
          {splitWay === 'manual' && (
            <RoleMentionChips
              rows={rows}
              catalog={catalog}
              disabled={locked}
              onMention={handle => {
                const token = `${draftText && !/\s$/u.test(draftText) ? ' ' : ''}@${handle} `
                const next = `${draftText}${token}`
                editMainDraft(next, { start: next.length, end: next.length })
                mainInputRef.current?.focus({ preventScroll: true })
              }}
            />
          )}
          <div className="composer-toolbar team-start-toolbar">
            <div className="composer-toolbar-start">
              {attachmentDraft && <AttachmentButton controller={attachmentDraft} disabled={locked} />}
            </div>
            <div className="composer-toolbar-end team-start-actions">
              <Tooltip content={!splitSupported && leadHarness ? TEAM_COPY.cannotPropose(harnessName(leadHarness)) : undefined}>
                <span>
                  <SegmentedControl<TeamSplitWay>
                    size="xs"
                    label={TEAM_COPY.splitHow}
                    value={splitWay}
                    disabled={locked}
                    options={[
                      {
                        value: 'agent',
                        label: TEAM_COPY.letLeadSplit,
                        disabled: !splitSupported,
                      },
                      { value: 'manual', label: TEAM_COPY.manualSplit },
                      ...(catalog.features?.autoTeam
                        ? [{ value: 'auto' as const, label: TEAM_COPY.autoSplit, disabled: !autoOffered }]
                        : []),
                    ]}
                    onValueChange={next => {
                      if (next !== 'manual' && !splitSupported) return
                      if (next !== 'auto') setEdits(false)
                      setWay(next)
                    }}
                  />
                </span>
              </Tooltip>
              {splitWay !== 'agent' ? (
                <Tooltip content={blockReason} describe={blockReason !== undefined}>
                  <span>
                    <Button size="sm" variant="primary" type="submit" disabled={!sendable} loading={sending}>
                      {autoTeam ? TEAM_COPY.sendAutoTeam : TEAM_COPY.start}
                    </Button>
                  </span>
                </Tooltip>
              ) : (
                <Tooltip
                  content={blockReason ?? TEAM_COPY.sendSplit}
                  shortcut={blockReason === undefined ? shortcut : undefined}
                  describe={blockReason !== undefined}>
                  <button
                    type="submit"
                    className="send-button"
                    aria-label={TEAM_COPY.sendSplit}
                    aria-disabled={!sendable || undefined}
                    aria-busy={sending || undefined}
                    onClick={event => {
                      if (!sendable) event.preventDefault()
                    }}>
                    <Swap value={sending ? 'sending' : 'idle'}>
                      {sending ? (
                        <Spinner size={14} />
                      ) : (
                        <SendGlyph size={14} nonScalingStroke strokeWidth={ICON_STROKE[14]} aria-hidden="true" />
                      )}
                    </Swap>
                  </button>
                </Tooltip>
              )}
            </div>
          </div>
        </div>

        <Collapse open={splitWay === 'manual'}>
          <div className="team-start-members">
            <TeamMemberList
              rows={rows}
              goal={promptText}
              onRows={next => setRows(next)}
              catalog={catalog}
              deviceId={deviceId}
              projectId={choice.workspaceId}
              leadHarnessId={validLeadId}
              access={access}
              locked={locked}
              refresh={refresh}
              onManageModels={manageProviders}
              computer={computer}
              completion={completionScope}
              onSubmitKey={() => void submit()}
              maxRunning={{ value: maxRunning, onChange: setMaxRunning }}
              presetMode={presetMode}
              personalAgents={personalAgents}
            />
          </div>
        </Collapse>

        {status.state === 'refused' && (
          <div className="team-start-notice">
            <InlineNotice tone="error" onClose={forget}>
              {status.reason}
            </InlineNotice>
          </div>
        )}
        {status.state === 'unknown' && (
          <div className="team-start-notice">
            <InlineNotice
              tone="warn"
              action={
                <>
                  <Button size="xs" variant="ghost" onClick={forget}>
                    {TEAM_COPY.giveUp}
                  </Button>
                  <Button size="xs" variant="outline" onClick={() => void submit()}>
                    {TEAM_COPY.retry}
                  </Button>
                </>
              }>
              {status.reason || TEAM_COPY.unanswered}
            </InlineNotice>
          </div>
        )}
      </form>
      {savingPreset && (
        <SaveTeamPresetDialog
          open={savingPreset}
          onClose={() => setSavingPreset(false)}
          buildInput={(name, description) =>
            rowsToPresetInput(rows, catalog, rememberedChoice, place, {
              name,
              description,
              splitWay: splitWay === 'manual' ? 'manual' : 'agent',
              leadHarnessId: validLeadId,
              acceptance,
              maxRunning,
              notesShared,
            })
          }
          refresh={refresh}
          onSaved={saved => {
            choosePresetId(saved.id)
            setActiveBlueprintId(undefined)
          }}
        />
      )}
      {below}
    </div>
  )
}
