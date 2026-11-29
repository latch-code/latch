import {
  isSecretPathName,
  type AppCapabilities,
  type PluginPackageFileDiff,
  type PluginPackageFindingKind,
  type PluginPackageReview,
  type PluginPackageReviewSource,
} from '@latch-code/protocol'
import { canonicalJson, containsSecret, maskKnownSecrets, redactKnownSecrets } from '@latch-code/core/node-kit'
import { capabilitySet, withinApproved } from './app-capabilities.ts'
import { diffLines, splitText, toHunks } from './changes/diff.ts'
import type { PluginAssetRecord } from './plugin-assets.ts'
import { checkedPluginBundle } from './plugin-package-bundle.ts'
import { externalSourceIdentity } from './plugin-external-source.ts'

type Checked = ReturnType<typeof checkedPluginBundle>
type RecordSource = Pick<PluginAssetRecord, 'catalog' | 'npm' | 'external' | 'source' | 'appliedOrigin' | 'appliedRevision' | 'history'>

export function pluginReviewSource(record: RecordSource, revision: string, draft = false): PluginPackageReviewSource {
  const known =
    record.appliedRevision === revision ? record.appliedOrigin : record.history?.find(item => item.revision === revision)?.origin
  if (known && !draft) return known
  if (record.catalog && (draft || record.catalog.revision === revision))
    return {
      kind: 'catalog',
      version: record.catalog.version,
      ...(record.catalog.commit ? { commit: record.catalog.commit } : {}),
      ...(record.catalog.revision === revision ? {} : { modified: true }),
    }
  if (record.npm && (draft || record.npm.revision === revision)) {
    const { revision: stagedRevision, ...release } = record.npm
    return { kind: 'npm', ...release, ...(stagedRevision === revision ? {} : { modified: true }) }
  }
  if (record.external && (draft || record.external.revision === revision)) {
    const { revision: stagedRevision, ...release } = record.external
    return { kind: 'external', ...release, ...(stagedRevision === revision ? {} : { modified: true }) }
  }
  return { kind: record.source ? 'creator' : 'local' }
}

const codeObservations = [
  ['file-access', /[\x27"](node:)?fs(?:\/promises)?[\x27"]|\b(?:Bun|Deno)\.(?:file|writeFile|readFile)/u],
  ['process-execution', /[\x27"](node:)?(?:child_process|worker_threads)[\x27"]|\b(?:Bun\.spawn|Deno\.Command|process\.execPath)/u],
  ['network-access', /[\x27"](?:node:)?(?:https?|net|tls|dgram)[\x27"]|\b(?:fetch\s*\(|WebSocket\s*\(|XMLHttpRequest\b|sendBeacon\s*\()/u],
  ['environment-access', /\b(?:process\.env|Bun\.env|Deno\.env)\b|[\x27"](?:node:)?process[\x27"]/u],
  ['browser-data-access', /\b(?:localStorage|sessionStorage|indexedDB|document\.cookie|navigator\.clipboard)\b/u],
  ['dynamic-code', /\b(?:eval|(?:new\s+)?Function|import)\s*\(|\bWebAssembly\b/u],
  ['tool-registration', /\bregisterTool\b/u],
] as const satisfies ReadonlyArray<readonly [PluginPackageFindingKind, RegExp]>

function newCapabilities(wanted: AppCapabilities, previous: AppCapabilities | undefined): AppCapabilities {
  const added: AppCapabilities = {}
  for (const name of ['tasks.read', 'tasks.continue', 'tasks.readOwn'] as const) if (wanted[name] && !previous?.[name]) added[name] = true
  const projects = wanted['tasks.start']?.projects,
    before = previous?.['tasks.start']?.projects
  if (projects !== undefined && before !== 'any') {
    if (projects === 'any') added['tasks.start'] = { projects }
    else {
      const addedProjects = projects.filter(id => !before?.includes(id))
      if (addedProjects.length) added['tasks.start'] = { projects: addedProjects }
    }
  }
  const storage = wanted.storage?.filter(scope => !previous?.storage?.includes(scope))
  if (storage?.length) added.storage = storage
  const methods = wanted['plugin.methods']?.filter(name => !previous?.['plugin.methods']?.includes(name))
  if (methods?.length) added['plugin.methods'] = methods
  const settings = wanted['plugin.settings']
  if (settings && previous?.['plugin.settings'] !== 'write' && previous?.['plugin.settings'] !== settings)
    added['plugin.settings'] = settings
  const links = wanted.links?.filter(link => !previous?.links?.includes(link))
  if (links?.length) added.links = links
  return added
}

export function reviewPluginPackage(
  { bundle, revision, executionHash }: Checked,
  source: PluginPackageReviewSource,
  installed?: RecordSource & Pick<PluginAssetRecord, 'appliedBundle' | 'approvedApps' | 'trusted'>,
  adoptsData?: true,
): PluginPackageReview {
  const { manifest, files } = bundle
  const hostModules = manifest.host ?? []
  const panels = (manifest.panels ?? []).map(({ id, title, entry, harnessIds, context }) => ({
    id,
    title,
    entry,
    ...(harnessIds ? { harnessIds } : {}),
    ...(context ? { context } : {}),
  }))
  const approved = installed?.approvedApps
  const running = installed?.appliedBundle ? capabilitySet(installed.appliedBundle.manifest) : undefined
  const pages = (manifest.apps ?? []).map(({ id, title, capabilities, dataVersion }) => {
    const previous = approved && Object.hasOwn(approved, id) ? approved[id] : undefined
    const added = newCapabilities(capabilities, previous)
    const sinceApplied = running ? newCapabilities(capabilities, Object.hasOwn(running, id) ? running[id] : undefined) : undefined
    return {
      id,
      title,
      capabilities,
      dataVersion,
      ...(previous ? { approved: previous } : {}),
      ...(Object.keys(added).length ? { addedCapabilities: added } : {}),
      ...(sinceApplied && Object.keys(sinceApplied).length ? { addedSinceApplied: sinceApplied } : {}),
    }
  })
  const findings: PluginPackageReview['findings'] = []
  const add = (kind: PluginPackageFindingKind, paths: string[]) => {
    if (paths.length) findings.push({ kind, files: [...new Set(paths.map(path => redactKnownSecrets(path)))].slice(0, 32) })
  }
  // A service's script runs with the Host user's permissions, as a Host module does.
  add('host-access', [...hostModules, ...(manifest.services ?? []).map(service => service.script)])
  add(
    'workbench-access',
    panels.map(panel => panel.entry),
  )
  add(
    'context-statistics',
    panels.filter(panel => panel.context).map(panel => panel.entry),
  )
  add(
    'agent-instructions',
    (manifest.skills ?? []).map(skill => skill.file),
  )
  const code = files.filter(file => /\.(?:[cm]?[jt]sx?)$/iu.test(file.path))
  for (const [kind, pattern] of codeObservations)
    add(
      kind,
      code.filter(file => pattern.test(file.content)).map(file => file.path),
    )
  add(
    'looks-like-secret',
    files.filter(file => containsSecret(file.content) || maskKnownSecrets(file.content) !== file.content).map(file => file.path),
  )
  const toolNames = new Set<string>()
  if (hostModules.length) {
    for (const file of code) {
      for (const match of file.content.matchAll(/\bregisterTool\s*\(\s*\{\s*name\s*:\s*(['"])([a-zA-Z0-9_-]{1,64})\1/gu)) {
        const name = match[2]!
        if (redactKnownSecrets(name) === name && toolNames.size < 32) toolNames.add(name)
      }
    }
  }
  const scopeFindings = [
    ['starts-sessions', 'tasks.start'],
    ['continues-sessions', 'tasks.continue'],
    ['reads-sessions', 'tasks.read'],
    ['reads-own-replies', 'tasks.readOwn'],
    ['writes-storage', 'storage'],
    ['calls-plugin-methods', 'plugin.methods'],
    ['opens-links', 'links'],
  ] as const
  for (const [kind, cap] of scopeFindings)
    add(
      kind,
      (manifest.apps ?? []).filter(app => app.capabilities[cap]).map(app => app.entry),
    )
  add(
    'reads-plugin-settings',
    (manifest.apps ?? []).filter(app => app.capabilities['plugin.settings'] === 'read').map(app => app.entry),
  )
  add(
    'changes-plugin-settings',
    (manifest.apps ?? []).filter(app => app.capabilities['plugin.settings'] === 'write').map(app => app.entry),
  )

  const old = installed?.appliedBundle && installed.appliedRevision !== revision ? checkedPluginBundle(installed.appliedBundle) : undefined
  const oldSource = old && installed ? pluginReviewSource(installed, old.revision) : undefined
  const set = capabilitySet(manifest)
  const removedPageCapabilities = (old?.bundle.manifest.apps ?? []).flatMap(page => {
    const remaining = Object.hasOwn(set, page.id) ? set[page.id] : undefined
    const capabilities = newCapabilities(page.capabilities, remaining)
    if (!Object.keys(capabilities).length) return []
    const projects = capabilities['tasks.start']?.projects
    if (Array.isArray(projects)) capabilities['tasks.start'] = { projects: projects.map(redactKnownSecrets) }
    if (capabilities['plugin.methods']) capabilities['plugin.methods'] = capabilities['plugin.methods'].map(redactKnownSecrets)
    if (capabilities.links) capabilities.links = capabilities.links.map(redactKnownSecrets)
    return [{ id: redactKnownSecrets(page.id), title: redactKnownSecrets(page.title), capabilities }]
  })
  const diff = old
    ? {
        revision: old.revision,
        version: old.bundle.manifest.version,
        ...(oldSource ? { source: oldSource } : {}),
        changedSource: oldSource !== undefined && sourceIdentity(oldSource) !== sourceIdentity(source),
        ...compareFiles(old.bundle, bundle),
        changedExecution: old.executionHash !== executionHash,
        expandedPageCapabilities: !withinApproved(set, running),
        ...(removedPageCapabilities.length ? { removedPageCapabilities } : {}),
      }
    : undefined
  return {
    revision,
    version: manifest.version,
    source,
    baseAppliedRevision: installed?.appliedRevision ?? null,
    ...(executionHash ? { executionHash } : {}),
    hostModules,
    toolNames: [...toolNames],
    panels,
    pages,
    skills: (manifest.skills ?? []).map(({ id, name, file }) => ({ id, name, file })),
    dataPanels: (manifest.dataPanels ?? []).map(({ id, title }) => ({ id, title })),
    findings,
    ...(diff ? { comparison: diff } : {}),
    ...(adoptsData ? { adoptsData } : {}),
    confirmationRequired:
      (executionHash !== undefined && !installed?.trusted.includes(executionHash)) || !!adoptsData || !withinApproved(set, approved),
  }
}

function sourceIdentity(source: PluginPackageReviewSource): string {
  if (source.kind === 'npm') return JSON.stringify([source.kind, source.registry, source.name, source.modified === true])
  if (source.kind === 'catalog') return JSON.stringify([source.kind, source.modified === true])
  if (source.kind === 'external') return JSON.stringify([externalSourceIdentity(source), source.modified === true])
  return source.kind
}

const FILE_BYTES = 64 * 1024
const FILE_LINES = 1000
const REVIEW_BYTES = 192 * 1024
const REVIEW_LINES = 3000
const REVIEW_RESPONSE_BYTES = 240 * 1024
const binaryText = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]|\p{Cs}/u
const binaryImagePath = /\.(?:png|webp)$/iu

function compareFiles(before: Checked['bundle'], after: Checked['bundle']) {
  let bytesLeft = REVIEW_BYTES,
    linesLeft = REVIEW_LINES,
    responseLeft = REVIEW_RESPONSE_BYTES
  function compareText(path: string, previous: string | undefined, next: string | undefined): PluginPackageFileDiff {
    if (isSecretPathName(path) || /\.key$/iu.test(path) || redactKnownSecrets(path) !== path) return { kind: 'withheld' }
    // Page image assets are stored as base64 strings in the package, so their contents alone look like text.
    if (binaryImagePath.test(path)) return { kind: 'binary' }
    const a = previous ?? '',
      b = next ?? ''
    const bytes = Buffer.byteLength(a) + Buffer.byteLength(b)
    if (bytes > FILE_BYTES) return { kind: 'file-limit' }
    if (bytes > bytesLeft) return { kind: 'review-limit' }
    bytesLeft -= bytes
    if (binaryText.test(a) || binaryText.test(b)) return { kind: 'binary' }
    // Check each complete side before splitting; a credential can cross a line boundary or occur in shared context.
    if (redactKnownSecrets(a) !== a || redactKnownSecrets(b) !== b) return { kind: 'withheld' }
    const old = splitText(a),
      current = splitText(b)
    const lines = old.lines.length + current.lines.length
    if (!lines) return { kind: 'empty' }
    if (lines > FILE_LINES) return { kind: 'file-limit' }
    if (lines > linesLeft) return { kind: 'review-limit' }
    linesLeft -= lines
    const hunks = toHunks(diffLines(old, current))
    // Keep carriage returns visible as escapes in the review, including when only the line endings changed.
    for (const { lines } of hunks)
      for (const line of lines) line.text = line.oldLine !== undefined ? old.lines[line.oldLine - 1]! : current.lines[line.newLine! - 1]!
    const diff: PluginPackageFileDiff = {
      kind: 'text',
      hunks,
      ...(previous !== undefined && next !== undefined && previous.endsWith('\n') !== next.endsWith('\n')
        ? { finalNewline: next.endsWith('\n') ? 'added' : 'removed' }
        : {}),
    }
    const response = Buffer.byteLength(JSON.stringify(diff))
    if (response > responseLeft) return { kind: 'review-limit' }
    responseLeft -= response
    return diff
  }

  const oldManifest = canonicalJson(before.manifest),
    currentManifest = canonicalJson(after.manifest)
  const manifestChanged = oldManifest !== currentManifest
  const pretty = (json: string) => JSON.stringify(JSON.parse(json), null, 2) + '\n'
  const manifestDiff = manifestChanged ? compareText('latch-plugin.json', pretty(oldManifest), pretty(currentManifest)) : undefined
  const old = new Map(before.files.map(file => [file.path, file.content]))
  const current = new Map(after.files.map(file => [file.path, file.content]))
  const changedFiles: NonNullable<PluginPackageReview['comparison']>['changedFiles'] = []
  for (const path of [...new Set([...old.keys(), ...current.keys()])].toSorted()) {
    const previous = old.get(path),
      next = current.get(path)
    if (previous === next) continue
    changedFiles.push({
      path: redactKnownSecrets(path),
      change: previous === undefined ? 'added' : next === undefined ? 'removed' : 'modified',
      diff: compareText(path, previous, next),
    })
  }
  return { manifestChanged, ...(manifestDiff ? { manifestDiff } : {}), changedFiles }
}
