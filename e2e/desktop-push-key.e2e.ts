import { _electron, type ElectronApplication } from '@playwright/test'
import { generateKeyPairSync } from 'node:crypto'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { latchEnv } from '@latch-code/host/env'
import { writeHostState } from '@latch-code/host/host-state'
import { desktopShellEnvironment } from '@latch-code/host/desktop-host'
import { startTestHost } from './helpers/host.ts'
import { openSection, openSettings } from './helpers/layout.ts'
import { stillMotion } from './helpers/visual.ts'

describe.skipIf(process.env.LATCH_ELECTRON_E2E !== '1' || process.platform !== 'darwin')('desktop Apple push key', () => {
  it('saves a .p8 from this Mac’s settings, shows the path it gives and removes it again', async () => {
    const root = await mkdtemp(join(tmpdir(), 'latch-desktop-push-key-'))
    const output = resolve(process.env.LATCH_PUSH_KEY_SHOTS ?? 'test-results/desktop-push-key')
    const host = await startTestHost({
      hostName: '这台 Mac',
      uiDir: resolve(latchEnv(process.env, 'E2E_UI_DIR') ?? 'dist/web'),
    })
    let application: ElectronApplication | undefined
    try {
      await mkdir(output, { recursive: true })
      const bootstrap = join(root, 'bootstrap.cjs')
      await writeFile(bootstrap, `require(${JSON.stringify(resolve('apps/desktop/src/main.cjs'))});\n`)
      await writeHostState(host.dataDir, {
        version: 2,
        pid: process.pid,
        hostId: host.host.hostId,
        instanceId: host.host.instanceId,
        socketPath: host.host.socketPath,
        loopbackOrigin: host.host.loopbackOrigin,
        tlsOrigin: null,
        startedAt: host.host.startedAt,
        dataDir: host.dataDir,
      })
      application = await _electron.launch({
        args: [
          bootstrap,
          `--latch-host-state=${join(host.dataDir, 'host.json')}`,
          `--latch-user-data=${join(root, 'electron')}`,
          '--latch-onboarding=done',
          '--use-mock-keychain',
          '-AppleLanguages',
          '(zh-CN)',
        ],
        cwd: root,
        env: Object.fromEntries(
          Object.entries(desktopShellEnvironment(process.env)).filter((entry): entry is [string, string] => entry[1] !== undefined),
        ),
        timeout: 30_000,
      })
      const page = await application.firstWindow()
      page.setDefaultTimeout(20_000)
      await stillMotion(page.context())
      await page.getByRole('button', { name: '继续', exact: true }).click()
      await page.locator('.app-shell[data-connection="connected"]').waitFor()
      const row = page.getByTestId('push-apns-row')
      const form = page.getByTestId('apple-key-form')
      const capture = async (name: string, dialog: boolean) => {
        for (const width of [390, 768, 1440])
          for (const theme of ['light', 'dark'] as const) {
            await application!.evaluate(({ BrowserWindow }, width) => {
              const window = BrowserWindow.getAllWindows()[0]!
              window.setMinimumSize(320, 400)
              window.setSize(width, 900)
            }, width)
            await page.waitForFunction(width => innerWidth === width, width)
            await page.emulateMedia({ colorScheme: theme })
            if (!dialog) await row.scrollIntoViewIfNeeded()
            await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
            expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
            await page.screenshot({ path: join(output, `${name}-${width}-${theme}.png`), animations: 'disabled' })
          }
      }
      await openSection(await openSettings(page), '通用')
      await row.getByText('未配置', { exact: true }).waitFor()
      await capture('1-not-configured', false)

      await row.getByRole('button', { name: 'Apple 密钥' }).click()
      await form.waitFor()
      const save = page.getByRole('button', { name: '保存', exact: true })
      await expect.poll(() => save.isDisabled()).toBe(true)
      await capture('2-dialog-empty', true)
      await form.getByLabel('Team ID').fill('abcde12345')
      await form.getByLabel('Key ID').fill('key1234567')
      const file = page.getByTestId('apple-key-file')
      await file.setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('not a key') })
      await form.getByText('不是 .p8 密钥文件', { exact: true }).waitFor()
      await expect.poll(() => save.isDisabled()).toBe(true)
      await capture('3-dialog-wrong-file', true)
      const pem = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' })
      await file.setInputFiles({ name: 'AuthKey_KEY1234567.p8', mimeType: 'application/octet-stream', buffer: Buffer.from(pem) })
      await form.getByText('已选 AuthKey_KEY1234567.p8', { exact: true }).waitFor()
      await capture('4-dialog-filled', true)
      await save.click()
      await form.waitFor({ state: 'hidden' })

      // Ready at once, without a restart; the key file is private to the person.
      await row.getByText('已就绪', { exact: true }).waitFor()
      await expect.poll(() => row.innerText()).toContain('本机密钥 · 正式 · 手机未开启')
      expect((await stat(join(host.dataDir, 'identity/apns.json'))).mode & 0o777).toBe(0o600)
      await capture('5-ready', false)

      await row.getByRole('button', { name: 'Apple 密钥' }).click()
      await form.waitFor()
      // The IDs come back for editing; the key itself never does.
      await expect.poll(() => form.getByLabel('Team ID').inputValue()).toBe('ABCDE12345')
      await form.getByText('已保存 · 重新选择才会替换', { exact: true }).waitFor()
      await expect.poll(() => save.isDisabled()).toBe(false)
      await capture('6-dialog-saved', true)
      await page.getByRole('button', { name: '移除密钥', exact: true }).click()
      await page.getByRole('dialog', { name: '移除 Apple 推送密钥？' }).getByRole('button', { name: '移除密钥', exact: true }).click()
      await form.waitFor({ state: 'hidden' })
      await row.getByText('未配置', { exact: true }).waitFor()
    } finally {
      await application?.close().catch(() => {})
      await host.close()
      await rm(root, { recursive: true, force: true })
    }
  }, 180_000)
})
