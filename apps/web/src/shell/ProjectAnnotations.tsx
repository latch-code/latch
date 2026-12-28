import { memo, useEffect, useMemo, useCallback, useRef, useState } from 'react'
import { MessageSquarePlus, Pencil, Plus, Trash2 } from 'lucide-react'
import { Button, IconButton, InlineNotice } from '@latch-code/ui'
import { escapeSecurityText, type ChangedFile, type FileChangeDetail, type TaskSummary } from '@latch-code/protocol'
import { DiffLines } from '../components/DiffView.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import { errorMessage } from '../core/api.ts'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'
import type { DiffLine } from '../diff.ts'
import { contentHidden, fileId, fileNote, reviewOf } from '../panel/changes/model.ts'
import { useChanges } from '../panel/changes/useChanges.ts'
import { noteAt, noteKey, returnLimit, validReason, type PatchNote } from './patchNotes.ts'
import '../styles/lazy/project-annotations.css'

const COPY = defineCopy(
  {
    show: '查看改动并批注',
    hide: '收起改动',
    task: '执行会话',
    file: '本轮文件',
    loading: '正在读取本轮改动…',
    retry: '重新读取',
    missing: '这轮没有可批注的文件。',
    outdated: '本轮改动不可用，请回原会话核对。',
    partial: '文件记录不完整，或有其他会话同时修改了文件。请核对来源。',
    line: (n: number) => '第 ' + formatNumber(n) + ' 行',
    old: (n: number) => '修改前第 ' + formatNumber(n) + ' 行',
    add: (label: string) => '批注' + label,
    edit: '编辑批注',
    remove: '移除批注',
    save: '保留批注',
    cancel: '取消',
    hint: '说明这里需要怎样修改',
    invalid: '请移除疑似凭据或不可见控制字符。',
    scope: '点击行号旁的加号添加批注。关闭验收窗口后清空，退回前可核对和编辑意见。',
    count: (n: number) => formatNumber(n) + ' 条批注',
    pending: '还有批注需要你处理。请退回修改，或移除批注再验收。',
  },
  {
    show: 'Review changes and annotate',
    hide: 'Hide changes',
    task: 'Source session',
    file: 'Files in this turn',
    loading: 'Loading changes…',
    retry: 'Retry',
    missing: 'No files to annotate in this turn.',
    outdated: 'Changes are unavailable. Check the source session.',
    partial: 'File history is incomplete or other sessions edited these files. Check the source.',
    line: (n: number) => 'Line ' + formatNumber(n),
    old: (n: number) => 'Original line ' + formatNumber(n),
    add: (label: string) => 'Annotate ' + label,
    edit: 'Edit note',
    remove: 'Remove note',
    save: 'Keep note',
    cancel: 'Cancel',
    hint: 'Describe the change needed here',
    invalid: 'Remove possible credentials or hidden control characters.',
    scope: 'Use the plus next to a line number. Notes clear on close. Review and edit them before returning the work.',
    count: (n: number) => plural(n, { one: '{n} note', other: '{n} notes' }),
    pending: 'Notes are pending. Return the work or remove the notes before accepting.',
  },
)

const label = (note: PatchNote) => (note.side === 'old' ? COPY.old(note.number) : COPY.line(note.number))
type Notes = { notes: readonly PatchNote[]; change: (note: PatchNote) => void }
type Editor = { note: PatchNote; trigger: HTMLButtonElement }

function InlineEditor({ note, done, change }: { note: PatchNote; done: () => void; change: Notes['change'] }) {
  const [draft, set] = useState(note.text)
  const valid = validReason(draft)
  function save() {
    if (!valid) return
    change({ ...note, text: draft.trim() })
    done()
  }
  return (
    <div className="pj-annotation">
      <strong>{label(note)}</strong>
      <textarea
        aria-label={COPY.add(label(note))}
        placeholder={COPY.hint}
        autoFocus
        rows={2}
        maxLength={returnLimit}
        value={draft}
        onChange={e => set(e.currentTarget.value)}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return
          if (e.key === 'Escape') {
            e.preventDefault()
            e.stopPropagation()
            done()
          } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault()
            e.stopPropagation()
            save()
          }
        }}
      />
      {draft.trim() && !valid && <InlineNotice tone="warn">{COPY.invalid}</InlineNotice>}
      <div className="pj-proof-line">
        <Button size="sm" variant="ghost" onClick={done}>
          {COPY.cancel}
        </Button>
        <Button size="sm" variant="primary" onClick={save} disabled={!valid}>
          {COPY.save}
        </Button>
      </div>
    </div>
  )
}

type PickLine = { editor: Editor | undefined; edit: (value?: Editor) => void }
type Source = Notes & PickLine & { task: TaskSummary }
const AnnotatedDiff = memo(function AnnotatedDiff({ detail, task, notes, change, editor, edit }: Source & { detail: FileChangeDetail }) {
  const file = detail.file
  const containerRef = useRef<HTMLDivElement>(null)
  const { view, newText, oldText } = useMemo(() => reviewOf(detail.hunks ?? []), [detail])
  const current = useMemo(
    () =>
      new Map(notes.filter(n => n.sessionId === task.id && n.root === file.root && n.path === file.path).map(n => [n.side + n.number, n])),
    [notes, task.id, file],
  )
  const firstAnnotatableKey = useMemo(() => {
    for (const hunk of view.hunks) {
      for (const line of hunk.lines) {
        const candidate =
          (line.kind === 'remove' ? current.get('old' + line.oldLine) : current.get('new' + line.newLine)) ?? noteAt(task.id, file, line)
        if (candidate) return candidate.side + ':' + candidate.number
      }
    }
    return undefined
  }, [view.hunks, current, task.id, file])
  const match = (line: DiffLine) => current.get(line.kind === 'remove' ? 'old' + line.oldLine : 'new' + line.newLine)
  const selected = (line: DiffLine) =>
    editor
    && editor.note.root === file.root
    && editor.note.path === file.path
    && editor.note.sessionId === task.id
    && (editor.note.side === 'old' ? line.kind === 'remove' && line.oldLine === editor.note.number : line.newLine === editor.note.number)
  const focusLineButton = (note: PatchNote) => {
    requestAnimationFrame(() => {
      const key = note.side + ':' + note.number
      const btn = containerRef.current?.querySelector<HTMLButtonElement>(`.pj-add-note[data-line-key="${CSS.escape(key)}"]`)
      btn?.focus({ preventScroll: true })
    })
  }
  const done = () => {
    edit()
    requestAnimationFrame(() => {
      if (editor?.trigger.isConnected) editor.trigger.focus({ preventScroll: true })
      else if (editor) focusLineButton(editor.note)
    })
  }
  if (!detail.hunks?.length || contentHidden(file)) return <small>{fileNote(file)?.text ?? COPY.missing}</small>
  return (
    <div
      ref={containerRef}
      className="pj-annotated-diff"
      onKeyDown={e => {
        if (editor || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return
        const target = e.target
        if (!(target instanceof HTMLButtonElement) || !target.classList.contains('pj-add-note')) return
        const buttons = Array.from(containerRef.current?.querySelectorAll<HTMLButtonElement>('.pj-add-note:not(:disabled)') ?? [])
        const idx = buttons.indexOf(target)
        if (idx < 0) return
        e.preventDefault()
        const next = buttons[e.key === 'ArrowDown' ? Math.min(buttons.length - 1, idx + 1) : Math.max(0, idx - 1)]
        next?.focus()
      }}>
      <DiffLines
        view={view}
        diff={{
          path: file.path,
          oldText,
          newText,
          ...(file.status === 'A' ? { previous: 'none' as const } : {}),
          ...(file.status === 'D' ? { deleted: true } : {}),
        }}
        lineMark={line => (selected(line) ? 'selected' : match(line) ? 'noted' : undefined)}
        gutter={line => {
          const note = match(line) ?? noteAt(task.id, file, line)
          if (!note) return null
          const title = COPY.add(label(note))
          const lineKey = note.side + ':' + note.number
          const tabStop = Boolean(match(line) || selected(line) || lineKey === firstAnnotatableKey)
          return (
            <button
              type="button"
              className="pj-add-note"
              data-line-key={lineKey}
              tabIndex={tabStop ? 0 : -1}
              aria-label={title}
              disabled={!!editor}
              onClick={e => edit({ note, trigger: e.currentTarget })}>
              <Plus size={14} aria-hidden="true" />
            </button>
          )
        }}
        annotation={line => {
          if (editor && selected(line)) return <InlineEditor note={editor.note} done={done} change={change} />
          const note = match(line)
          if (!note) return null
          return (
            <div className="pj-annotation">
              <div className="pj-proof-line">
                <strong>{label(note)}</strong>
                <IconButton
                  size="xs"
                  icon={Pencil}
                  label={COPY.edit}
                  disabled={!!editor}
                  onClick={e => edit({ note, trigger: e.currentTarget })}
                />
                <IconButton
                  size="xs"
                  icon={Trash2}
                  label={COPY.remove}
                  disabled={!!editor}
                  onClick={() => {
                    change({ ...note, text: '' })
                    focusLineButton(note)
                  }}
                />
              </div>
              <p>
                <VisibleText text={note.text} />
              </p>
            </div>
          )
        }}
      />
    </div>
  )
})

function FileDiff({ file, read, ...props }: Source & { file: ChangedFile; read: ReturnType<typeof useChanges>['readFile'] }) {
  const [detail, set] = useState<FileChangeDetail>()
  const [error, fail] = useState('')
  const [attempt, retry] = useState(0)
  const runId = props.task.runId
  useEffect(() => {
    const controller = new AbortController()
    void read(file, controller.signal).then(
      result => {
        if (controller.signal.aborted) return
        if (result.scope !== 'turn' || result.turnId !== runId || result.file.root !== file.root || result.file.path !== file.path)
          fail(COPY.outdated)
        else set(result)
      },
      cause => {
        if (!controller.signal.aborted) fail(errorMessage(cause))
      },
    )
    return () => controller.abort()
  }, [read, file, runId, attempt])
  if (error)
    return (
      <InlineNotice tone="warn">
        {error}{' '}
        <Button
          size="xs"
          onClick={() => {
            fail('')
            retry(n => n + 1)
          }}>
          {COPY.retry}
        </Button>
      </InlineNotice>
    )
  return detail ? <AnnotatedDiff {...props} detail={detail} /> : <small role="status">{COPY.loading}</small>
}

function TurnDiff(props: Source) {
  const { task, editor } = props
  const { list, failure, readFile, reload } = useChanges(task, { kind: 'turn', turnId: task.runId! })
  const [picked, select] = useState('')
  if (failure)
    return (
      <InlineNotice tone="warn">
        {failure.kind === 'failed' ? failure.text : COPY.outdated}{' '}
        <Button size="xs" onClick={() => void reload()}>
          {COPY.retry}
        </Button>
      </InlineNotice>
    )
  if (!list) return <small role="status">{COPY.loading}</small>
  if (list.scope !== 'turn' || list.turnId !== task.runId || list.undone || list.unavailable || list.running)
    return <small>{COPY.outdated}</small>
  const file = list.files.find(f => fileId(f) === picked) ?? list.files.find(f => !contentHidden(f)) ?? list.files[0]
  if (!file) return <small>{COPY.missing}</small>
  return (
    <>
      {list.partial || list.otherSessions?.length || list.notCovered?.length ? <small>{COPY.partial}</small> : null}
      <select aria-label={COPY.file} disabled={!!editor} value={fileId(file)} onChange={e => select(e.currentTarget.value)}>
        {list.files.map(f => (
          <option key={fileId(f)} value={fileId(f)}>
            {escapeSecurityText(f.root + ' / ' + f.path)}
            {f.add !== undefined && f.del !== undefined ? '  +' + f.add + ' −' + f.del : ''}
          </option>
        ))}
      </select>
      {contentHidden(file) ? <small>{fileNote(file)?.text}</small> : <FileDiff {...props} key={fileId(file)} file={file} read={readFile} />}
    </>
  )
}

export function ProjectAnnotations({ tasks, notes, change, writing }: Notes & { tasks: TaskSummary[]; writing: (value: boolean) => void }) {
  const [open, toggle] = useState(false)
  const [chosen, choose] = useState('')
  const [editor, set] = useState<Editor>()
  const task = tasks.find(t => t.id === chosen) ?? tasks[0]
  const edit = useCallback(
    (value?: Editor) => {
      set(value)
      writing(!!value)
    },
    [writing],
  )
  useEffect(() => () => writing(false), [writing])
  const toggleRef = useRef<HTMLButtonElement>(null)
  if (!task?.runId) return null
  return (
    <div className="pj-annotations" data-lock="">
      <div className="pj-proof-line">
        <Button
          ref={toggleRef}
          size="sm"
          variant="outline"
          icon={MessageSquarePlus}
          aria-expanded={open}
          disabled={!!editor}
          onClick={() => toggle(!open)}>
          {open ? COPY.hide : COPY.show}
        </Button>
        {notes.length > 0 && <small>{COPY.count(notes.length)}</small>}
      </div>
      {notes.length > 0 && <small>{COPY.pending}</small>}
      {open && (
        <>
          <small>{COPY.scope}</small>
          {tasks.length > 1 && (
            <select aria-label={COPY.task} disabled={!!editor} value={task.id} onChange={e => choose(e.currentTarget.value)}>
              {tasks.map((t, i) => (
                <option key={t.id} value={t.id}>
                  {'#' + (i + 1) + ' · ' + escapeSecurityText(t.title)}
                </option>
              ))}
            </select>
          )}
          <TurnDiff key={task.id} task={task} notes={notes} change={change} editor={editor} edit={edit} />
          {!!notes.length && (
            <div className="pj-note-list">
              {notes.map(note => (
                <div key={noteKey(note)} className="pj-proof-line">
                  <strong>
                    <VisibleText text={note.path} /> · {label(note)}
                  </strong>
                  <IconButton
                    size="xs"
                    icon={Trash2}
                    label={COPY.remove}
                    disabled={!!editor}
                    onClick={() => {
                      change({ ...note, text: '' })
                      requestAnimationFrame(() => toggleRef.current?.focus({ preventScroll: true }))
                    }}
                  />
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  )
}
