import { _electron, type ElectronApplication } from '@playwright/test'
import { mkdtemp, rm, mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { desktopShellEnvironment } from '@latch-code/host/desktop-host'
import { latchEnv } from '@latch-code/host/env'
import { writeHostState } from '@latch-code/host/host-state'
import { startTestHost } from './helpers/host.ts'
import { trustBootstrap } from './helpers/paired-computers.ts'

const shots = 'test-results/linux-host'

it.skipIf(process.platform !== 'darwin' || latchEnv(process.env, 'ELECTRON_E2E') !== '1')(
  'requires explicit Linux installation consent, and permits a retry without losing the target after a rejected transfer',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'latch-linux-'))
    const local = await startTestHost({ hostName: 'studio' })
    let application: ElectronApplication | undefined
    try {
      await writeHostState(local.dataDir, {
        version: 2,
        pid: process.pid,
        hostId: local.host.hostId,
        instanceId: local.host.instanceId,
        socketPath: local.host.socketPath,
        loopbackOrigin: local.host.loopbackOrigin,
        tlsOrigin: null,
        startedAt: new Date().toISOString(),
        dataDir: local.dataDir,
      })
      // A missing command and a refused digest on the test transport. Never use this Mac's ssh or a real account.
      const binary = join(root, 'fixture-ssh')
      const transferred = join(root, 'transferred')
      await writeFile(
        binary,
        `#!/bin/sh
for last in "$@"; do :; done
case "$last" in
  *'latch-linux '*) echo 'latch-linux arm64 24.22.1' ;;
  *'latch.tgz'*) wc -c > "$(dirname "$0")/transferred"; exit 32 ;;
  *) exit 3 ;;
esac
`,
        { mode: 0o700 },
      )
      const env = Object.fromEntries(
        Object.entries(desktopShellEnvironment(process.env)).filter((entry): entry is [string, string] => entry[1] !== undefined),
      )
      application = await _electron.launch({
        args: [
          await trustBootstrap(root, '', binary),
          '--latch-host-state=' + join(local.dataDir, 'host.json'),
          '--latch-user-data=' + join(root, 'desktop'),
          '--latch-onboarding=done',
          '--use-mock-keychain',
        ],
        env,
        cwd: process.cwd(),
        timeout: 30000,
      })
      const app = application
      const page = await app.firstWindow()
      page.setDefaultTimeout(12000)
      const size = async (width: number) => {
        await app.evaluate(({ BrowserWindow, app }, width) => {
          const window = BrowserWindow.getAllWindows()[0]!
          app.focus({ steal: true })
          window.focus()
          window.setMinimumSize(390, 560)
          window.setContentSize(width, 850)
        }, width)
        await expect.poll(() => page.evaluate(() => innerWidth)).toBe(width)
      }
      await size(1440)
      await page.getByRole('button', { name: '继续', exact: true }).click()
      await page.locator('.app-shell[data-connection="connected"]').waitFor()
      await mkdir(shots, { recursive: true })
      const settings = page.locator('.settings-page')
      const field = settings.getByRole('textbox', { name: 'SSH 地址' })
      const connect = settings.locator('[data-ssh-custom-connect]')
      const accept = settings.locator('[data-ssh-accept="install"]')
      const target = 'developer@linux-box:2222'
      for (const theme of ['light', 'dark'] as const) {
        await page.evaluate(value => {
          const key = 'latch.preferences'
          const saved = JSON.parse(localStorage.getItem(key) ?? '{}') as Record<string, unknown>
          localStorage.setItem(key, JSON.stringify({ ...saved, theme: value }))
        }, theme)
        await page.reload()
        await page.locator('.app-shell[data-connection="connected"]').waitFor()
        await page.locator('.sidebar').getByRole('button', { name: '添加电脑' }).click()
        await size(1440)
        await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(true)
        await field.fill(target)
        expect(await field.inputValue()).toBe(target)
        if (theme === 'light') {
          // CDP's page.keyboard can dispatch DOM events without the native activation main requires.
          await app.evaluate(({ BrowserWindow }) => {
            const view = BrowserWindow.getAllWindows().find(item => item.webContents.getURL().startsWith('latch://app/'))!.webContents
            view.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' })
            view.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' })
          })
        } else await connect.click()
        const refused = settings.locator('[data-add-failed]').first()
        await accept.or(refused).first().waitFor()
        expect((await refused.count()) ? await refused.getAttribute('data-add-failed') : null).toBeNull()
        await accept.waitFor()
        expect(await field.inputValue()).toBe(target)
        expect(await field.isEditable()).toBe(false)
        expect(await field.isEnabled()).toBe(true)
        expect(await settings.locator('[data-ssh-prompt="install"]').innerText()).toContain('@latch-code/cli')
        for (const width of [1440, 768, 390]) {
          await size(width)
          await accept.scrollIntoViewIfNeeded()
          await page.evaluate(() => document.fonts.ready)
          await page.screenshot({ path: join(shots, `consent--${theme}--${width}.png`), animations: 'disabled', scale: 'css' })
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
          expect(
            await accept.evaluate(node => {
              const rect = node.getBoundingClientRect()
              return rect.left >= 0 && rect.right <= innerWidth
            }),
          ).toBe(true)
        }
        await size(1440)
        await settings.getByRole('button', { name: '取消', exact: true }).click()
        await accept.waitFor({ state: 'detached' })
        await expect(readFile(transferred)).rejects.toMatchObject({ code: 'ENOENT' })
        expect(await field.inputValue()).toBe(target)
      }
      await connect.click()
      await accept.click()
      await settings.locator('[data-add-failed="ssh-integrity"]').waitFor()
      expect(Number(await readFile(transferred, 'utf8'))).toBeGreaterThan(0)
      expect(await field.inputValue()).toBe(target)
      expect(await settings.locator('[data-computer]').count()).toBe(1)
      await connect.click()
      await accept.waitFor()
      await settings.getByRole('button', { name: '取消', exact: true }).click()
    } finally {
      await application?.close().catch(() => {})
      await local.close()
      await rm(root, { force: true, recursive: true })
    }
  },
)
