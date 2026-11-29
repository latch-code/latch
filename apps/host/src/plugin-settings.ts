// Person-entered settings a plugin declares (docs/PLUGIN-DEVELOPMENT.md#插件设置), kept in `<data>/plugin-settings/`:
// `values.json` (non-secret values, revisions and request receipts) and `secrets.json` (secret values), both 0600 and
// strict in a 0700 directory. Values belong to one installation: an asset's install identity, or `startup` for a
// `--plugin` package, so a plugin installed later under the same ID starts empty. Only the Host reads them.
import { chmod, lstat, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import type { PluginSettingField, PluginSettingValue, PluginSettingsView } from '@latch-code/protocol'
import { AppError, type PluginSettings } from '@latch-code/sdk'
import { canonicalJson, setKnownSecrets, sha256Hex, writeFileAtomic } from '@latch-code/core/node-kit'
import { settingKey, validSettingValue as valid } from './plugin-settings-schema.ts'

export const PLUGIN_SETTINGS_DIRECTORY = 'plugin-settings'
const VALUES_FILE = 'values.json'
const SECRETS_FILE = 'secrets.json'
const MAX_ENTRIES = 256
const MAX_RECEIPTS = 256
/** The owner of a `--plugin` package's values: it has no installation record. */
export const STARTUP_OWNER = 'startup'

const owner = z.union([z.string().regex(/^[A-Za-z0-9_-]{22}$/u), z.literal(STARTUP_OWNER)])
const pluginId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u)
const hash = z.string().regex(/^[a-f0-9]{64}$/u)
const valuesFile = z.strictObject({
  v: z.literal(1),
  plugins: z
    .array(
      z.strictObject({
        pluginId,
        owner,
        /** Counts saved changes; with the declarations it makes the revision a device sees. */
        counter: z.number().int().min(0),
        values: z
          .array(
            z.strictObject({
              key: settingKey,
              type: z.enum(['text', 'number', 'boolean', 'select', 'path']),
              value: z.union([z.string(), z.number(), z.boolean()]),
            }),
          )
          .max(32),
        /** Keys of the secrets set in secrets.json, with the type they were saved as. */
        secrets: z.array(settingKey).max(32),
      }),
    )
    .max(MAX_ENTRIES),
  receipts: z.array(z.strictObject({ key: hash, payloadHash: hash, pluginId })).max(MAX_RECEIPTS),
})
const secretsFile = z.strictObject({
  v: z.literal(1),
  plugins: z
    .array(z.strictObject({ pluginId, owner, values: z.array(z.strictObject({ key: settingKey, value: z.string() })).max(32) }))
    .max(MAX_ENTRIES),
})
type ValuesFile = z.infer<typeof valuesFile>
type SecretsFile = z.infer<typeof secretsFile>
type Entry = ValuesFile['plugins'][number]

/** One planned change: the entry's next values and secrets, and what the audit says about it. */
export interface PluginSettingsPlan {
  pluginId: string
  owner: string
  counter: number
  values: Entry['values']
  secrets: Array<{ key: string; value: string }>
  summary: { set: number; cleared: number; secret: boolean; path: boolean }
  /** Only clears: it goes ahead without its audit line. */
  narrowing: boolean
}

const invalid = (message: string) => new AppError(400, 'plugin-settings-invalid', message)
const changed = () => new AppError(409, 'plugin-settings-changed', '插件设置已在别处修改，请刷新后再保存。')

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as unknown
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    if (error instanceof SyntaxError) throw new AppError(500, 'config-corrupt', '插件设置文件无法读取。')
    throw error
  }
}

/** The two files and their one writer. A change is on disk, secrets first, before memory or any reader sees it. */
export class PluginSettingsStore {
  private queue: Promise<unknown> = Promise.resolve()
  /** A change whose candidate generation is activating: its values are what that activation reads. */
  private readonly staged = new Map<string, PluginSettingsPlan>()

  private constructor(
    private readonly directory: string,
    private values: ValuesFile,
    private secrets: SecretsFile,
  ) {
    this.exposeSecrets()
  }

  static async open(dataDir: string): Promise<PluginSettingsStore> {
    const directory = join(dataDir, PLUGIN_SETTINGS_DIRECTORY)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const stat = await lstat(directory)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new AppError(500, 'plugin-settings-insecure', '插件设置的目录不安全。')
    await chmod(directory, 0o700)
    const parse = <T>(schema: z.ZodType<T>, raw: unknown, empty: T): T => {
      if (raw === undefined) return empty
      const parsed = schema.safeParse(raw)
      if (!parsed.success) throw new AppError(500, 'config-corrupt', '插件设置文件格式无效。')
      return parsed.data
    }
    const values = parse(valuesFile, await readJson(join(directory, VALUES_FILE)), { v: 1, plugins: [], receipts: [] })
    const secrets = parse(secretsFile, await readJson(join(directory, SECRETS_FILE)), { v: 1, plugins: [] })
    for (const name of [VALUES_FILE, SECRETS_FILE]) await chmod(join(directory, name), 0o600).catch(() => {})
    return new PluginSettingsStore(directory, values, secrets)
  }

  /** Every saved and staged secret value is masked in what the Host sends out (`redactKnownSecrets`), 8 characters up. */
  private exposeSecrets(): void {
    setKnownSecrets('plugin-settings', [
      ...this.secrets.plugins.flatMap(entry => entry.values.map(item => item.value)),
      ...[...this.staged.values()].flatMap(plan => plan.secrets.map(item => item.value)),
    ])
  }

  private entry(pluginId: string, owner: string): Entry | undefined {
    return this.values.plugins.find(item => item.pluginId === pluginId && item.owner === owner)
  }

  private secretValues(pluginId: string, owner: string): Map<string, string> {
    const entry = this.secrets.plugins.find(item => item.pluginId === pluginId && item.owner === owner)
    return new Map((entry?.values ?? []).map(item => [item.key, item.value]))
  }

  /** What a device holds to say which state it saw: the change count and the declarations, never a value. */
  revision(pluginId: string, owner: string, fields: readonly PluginSettingField[]): string {
    return sha256Hex(canonicalJson(['plugin-settings-v1', pluginId, owner, this.entry(pluginId, owner)?.counter ?? 0, fields]))
  }

  /** Saved values that still fit the declaration: a key no longer declared, or declared as something else, is not one. */
  private current(pluginId: string, owner: string, fields: readonly PluginSettingField[], withStaged = false) {
    const staged = withStaged ? this.staged.get(pluginId) : undefined
    const source =
      staged?.owner === owner
        ? { values: staged.values, secrets: new Map(staged.secrets.map(item => [item.key, item.value])) }
        : { values: this.entry(pluginId, owner)?.values ?? [], secrets: this.secretValues(pluginId, owner) }
    const values = new Map<string, PluginSettingValue>()
    const secrets = new Map<string, string>()
    for (const field of fields) {
      if (field.type === 'secret') {
        const value = source.secrets.get(field.key)
        if (value !== undefined && valid(field, value)) secrets.set(field.key, value)
        continue
      }
      const saved = source.values.find(item => item.key === field.key)
      if (saved && saved.type === field.type && valid(field, saved.value)) values.set(field.key, saved.value)
    }
    return { values, secrets }
  }

  /** `context.settings` for one activation: saved values over declared defaults; secrets only through `secret`. */
  settingsFor(pluginId: string, owner: string, fields: readonly PluginSettingField[]): PluginSettings {
    const { values, secrets } = this.current(pluginId, owner, fields, true)
    const declared = new Map(fields.map(field => [field.key, field]))
    return Object.freeze({
      get(key: string) {
        const field = declared.get(key)
        if (!field || field.type === 'secret') return undefined
        return values.get(key) ?? field.default
      },
      secret(key: string) {
        return declared.get(key)?.type === 'secret' ? secrets.get(key) : undefined
      },
    })
  }

  /** What a device gets: the fields, the non-secret values saved, and for each secret only whether it is set. */
  describe(pluginId: string, owner: string, fields: readonly PluginSettingField[]): PluginSettingsView {
    const { values, secrets } = this.current(pluginId, owner, fields)
    return {
      pluginId,
      revision: this.revision(pluginId, owner, fields),
      fields: structuredClone([...fields]),
      values: Object.fromEntries(values),
      secrets: Object.fromEntries(
        fields.filter(field => field.type === 'secret').map(field => [field.key, { set: secrets.has(field.key) }]),
      ),
    }
  }

  /** The plugin a request with this ID changed before, or a conflict when the ID came with another body. */
  receipt(deviceId: string, requestId: string, payload: unknown): { pluginId: string } | undefined {
    const key = sha256Hex(canonicalJson(['plugin-settings', deviceId, requestId]))
    const found = this.values.receipts.find(item => item.key === key)
    if (!found) return undefined
    if (found.payloadHash !== sha256Hex(canonicalJson(payload)))
      throw new AppError(409, 'request-conflict', '同一个请求标识不能用于不同的修改')
    return { pluginId: found.pluginId }
  }

  /**
   * Checks a partial change against the declarations: unknown keys, values of another type and clearing a required field
   * are refused. Returns undefined when nothing would change.
   */
  plan(
    pluginId: string,
    owner: string,
    fields: readonly PluginSettingField[],
    change: Readonly<Record<string, PluginSettingValue | null>>,
  ): PluginSettingsPlan | undefined {
    const declared = new Map(fields.map(field => [field.key, field]))
    const { values, secrets } = this.current(pluginId, owner, fields)
    const summary = { set: 0, cleared: 0, secret: false, path: false }
    for (const [key, value] of Object.entries(change)) {
      const field = declared.get(key)
      if (!field) throw invalid('这个插件没有这项设置。')
      if (value === null) {
        if (field.required) throw invalid(`「${field.title}」是必填项，不能清除。`)
        const had = field.type === 'secret' ? secrets.delete(key) : values.delete(key)
        if (!had) continue
        summary.cleared++
      } else {
        if (!valid(field, value)) throw invalid(`「${field.title}」的值无效。`)
        if (field.type === 'secret') {
          if (secrets.get(key) === value) continue
          secrets.set(key, String(value))
        } else {
          if (values.get(key) === value) continue
          values.set(key, value)
        }
        summary.set++
      }
      if (field.type === 'secret') summary.secret = true
      if (field.type === 'path') summary.path = true
    }
    if (!summary.set && !summary.cleared) return undefined
    return {
      pluginId,
      owner,
      counter: (this.entry(pluginId, owner)?.counter ?? 0) + 1,
      values: [...values].map(([key, value]) => ({ key, type: declared.get(key)!.type as Entry['values'][number]['type'], value })),
      secrets: [...secrets].map(([key, value]) => ({ key, value })),
      summary,
      narrowing: summary.set === 0,
    }
  }

  /** The candidate generation activating now reads this change; its secret values are masked from now on. */
  stage(plan: PluginSettingsPlan): void {
    this.staged.set(plan.pluginId, plan)
    this.exposeSecrets()
  }

  unstage(pluginId: string): void {
    if (this.staged.delete(pluginId)) this.exposeSecrets()
  }

  /** Writes a planned change, unless another one was saved since it was planned. */
  commit(plan: PluginSettingsPlan, receipt?: { deviceId: string; requestId: string; payload: unknown }): Promise<void> {
    return this.write((values, secrets) => {
      if ((this.entry(plan.pluginId, plan.owner)?.counter ?? 0) !== plan.counter - 1) throw changed()
      const others = values.plugins.filter(item => !(item.pluginId === plan.pluginId && item.owner === plan.owner))
      values.plugins = [
        ...others,
        {
          pluginId: plan.pluginId,
          owner: plan.owner,
          counter: plan.counter,
          values: plan.values,
          secrets: plan.secrets.map(item => item.key),
        },
      ]
      secrets.plugins = secrets.plugins.filter(item => !(item.pluginId === plan.pluginId && item.owner === plan.owner))
      if (plan.secrets.length) secrets.plugins.push({ pluginId: plan.pluginId, owner: plan.owner, values: plan.secrets })
      if (values.plugins.length > MAX_ENTRIES) throw new AppError(409, 'plugin-settings-limit', `最多保存 ${MAX_ENTRIES} 个插件的设置。`)
      if (receipt) {
        values.receipts.push({
          key: sha256Hex(canonicalJson(['plugin-settings', receipt.deviceId, receipt.requestId])),
          payloadHash: sha256Hex(canonicalJson(receipt.payload)),
          pluginId: plan.pluginId,
        })
        if (values.receipts.length > MAX_RECEIPTS) values.receipts.splice(0, values.receipts.length - MAX_RECEIPTS)
      }
    })
  }

  /**
   * After the declarations changed (an update, a rollback, a reload): keeps the values whose key is still declared with
   * the same type and a value it accepts; drops the rest, secrets included.
   */
  reconcile(pluginId: string, owner: string, fields: readonly PluginSettingField[]): Promise<void> {
    return this.write((values, secrets) => {
      const entry = values.plugins.find(item => item.pluginId === pluginId && item.owner === owner)
      if (!entry) return false
      const { values: kept, secrets: keptSecrets } = this.current(pluginId, owner, fields)
      const next = entry.values.filter(item => kept.has(item.key))
      const nextSecrets = entry.secrets.filter(key => keptSecrets.has(key))
      if (next.length === entry.values.length && nextSecrets.length === entry.secrets.length) return false
      entry.values = next
      entry.secrets = nextSecrets
      entry.counter += 1
      const secretEntry = secrets.plugins.find(item => item.pluginId === pluginId && item.owner === owner)
      if (secretEntry) secretEntry.values = secretEntry.values.filter(item => keptSecrets.has(item.key))
      secrets.plugins = secrets.plugins.filter(item => item.values.length > 0)
      return true
    })
  }

  /** Deletes the values and secrets of the entries `drop` names: an uninstalled asset's, or ones whose asset is gone. */
  remove(drop: (pluginId: string, owner: string) => boolean): Promise<void> {
    return this.write((values, secrets) => {
      const before = values.plugins.length + secrets.plugins.length
      values.plugins = values.plugins.filter(item => !drop(item.pluginId, item.owner))
      secrets.plugins = secrets.plugins.filter(item => !drop(item.pluginId, item.owner))
      return values.plugins.length + secrets.plugins.length !== before
    })
  }

  /** The owners that have values on record, for the startup clean-up. */
  owners(): Array<{ pluginId: string; owner: string }> {
    return [...this.values.plugins, ...this.secrets.plugins].map(({ pluginId, owner }) => ({ pluginId, owner }))
  }

  /** One serialized edit of copies of both files; `false` from `edit` means nothing changed. */
  private write(edit: (values: ValuesFile, secrets: SecretsFile) => boolean | void): Promise<void> {
    const run = this.queue.then(async () => {
      const values = structuredClone(this.values)
      const secrets = structuredClone(this.secrets)
      if (edit(values, secrets) === false) return
      const parsedValues = valuesFile.parse(values)
      const parsedSecrets = secretsFile.parse(secrets)
      const secretsChanged = canonicalJson(parsedSecrets) !== canonicalJson(this.secrets)
      if (secretsChanged) await writeFileAtomic(join(this.directory, SECRETS_FILE), `${JSON.stringify(parsedSecrets)}\n`)
      try {
        await writeFileAtomic(join(this.directory, VALUES_FILE), `${JSON.stringify(parsedValues, null, 2)}\n`)
      } catch (error) {
        if (secretsChanged) await writeFileAtomic(join(this.directory, SECRETS_FILE), `${JSON.stringify(this.secrets)}\n`).catch(() => {})
        throw error
      }
      this.values = parsedValues
      this.secrets = parsedSecrets
      this.exposeSecrets()
    })
    this.queue = run.catch(() => {})
    return run
  }
}
