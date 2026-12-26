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

it.skipIf(process.platform !== 'darwin' || latchEnv(process.env, 'ELECTRON_E2E') !== '1')(
  'shows local macOS SSH readiness drawer and guides remote macOS latch setup across breakpoints and themes',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'latch-macos-ssh-'))
    const home = join(root, 'home')
    const cliTarget = join(root, 'dist-latch')
    const local = await startTestHost({ hostName: 'studio' })
    let application: ElectronApplication | undefined
    try {
      await mkdir(home, { recursive: true })
      await writeFile(cliTarget, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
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
      const binary = join(root, 'fixture-mac-ssh')
      await writeFile(
        binary,
        `#!/bin/sh
for last in "$@"; do :; done
case "$last" in
  *'uname -s'*) echo 'latch-darwin' ;;
  *) exit 3 ;;
esac
`,
        { mode: 0o700 },
      )
      const discoveryState = join(root, 'discovery-active')
      const baseBootstrap = await trustBootstrap(root, '', binary)
      const bootstrap = join(root, 'macos-ssh-bootstrap.cjs')
      await writeFile(
        bootstrap,
        `'use strict'
const electron = require('electron')
const { writeFileSync } = require('node:fs')
electron.shell.openExternal = async () => {
  throw new Error('blocked-in-test')
}
const links = require(${JSON.stringify(join(process.cwd(), 'apps/desktop/src/cli-link.cjs'))})
const readiness = require(${JSON.stringify(join(process.cwd(), 'apps/desktop/src/ssh-readiness.cjs'))})
const discovery = require(${JSON.stringify(join(process.cwd(), 'apps/desktop/src/ssh-discovery.cjs'))})
const createLink = links.createCliLink
const createReady = readiness.createSshReadiness
links.createCliLink = options => createLink({ ...options, available: true, home: ${JSON.stringify(home)}, target: ${JSON.stringify(cliTarget)}, path: '/usr/bin:/bin' })
readiness.createSshReadiness = options => createReady({
  ...options,
  packaged: false,
  home: ${JSON.stringify(home)},
  target: ${JSON.stringify(cliTarget)},
  localHostId: undefined,
  hostStatePath: undefined,
  getUsername: () => 'alice',
  getHostname: () => 'Studio-Mac',
  getInterfaces: () => ({
    en0: [{ address: '192.168.1.42', internal: false }],
    utun4: [{ address: '100.88.12.5', internal: false }],
  }),
  probePort: async () => false,
})
discovery.createSshDiscovery = () => ({
  subscribe(listener) {
    writeFileSync(${JSON.stringify(discoveryState)}, 'active')
    listener([{ name: '客厅 Mac mini', hostName: 'Living-Mini.local', port: 22, target: 'alice@Living-Mini.local' }])
    return () => {
      writeFileSync(${JSON.stringify(discoveryState)}, 'stopped')
    }
  },
  stopAll() {
    writeFileSync(${JSON.stringify(discoveryState)}, 'stopped')
  },
  isActive() {
    return false
  },
})
require(${JSON.stringify(baseBootstrap)})
`,
      )
      const env = Object.fromEntries(
        Object.entries(desktopShellEnvironment(process.env)).filter((entry): entry is [string, string] => entry[1] !== undefined),
      )
      application = await _electron.launch({
        args: [
          bootstrap,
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
          window.setContentSize(width, 900)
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
      const accept = settings.locator('[data-ssh-accept="macos-install"]')

      for (const theme of ['light', 'dark'] as const) {
        await page.evaluate(value => {
          const key = 'latch.preferences'
          const saved = JSON.parse(localStorage.getItem(key) ?? '{}') as Record<string, unknown>
          localStorage.setItem(key, JSON.stringify({ ...saved, theme: value }))
        }, theme)
        await page.reload()
        await page.locator('.app-shell[data-connection="connected"]').waitFor()
        // Verify Devices page guides to Computers over SSH when HTTPS link entry is off, and jumps directly on click.
        if (theme === 'light') {
          await page.locator('.sidebar').getByRole('button', { name: '添加电脑' }).click()
          await size(1440)
          await settings.getByRole('tab', { name: '设备', exact: true }).click()
          await settings.getByText('另一台电脑：未开链接入口，可在「设置 › 电脑」经 SSH 连接', { exact: true }).waitFor()
          await settings.locator('[data-open-computers-ssh]').click()
          await settings.getByRole('button', { name: '添加电脑', exact: true }).click()
        } else {
          await page.locator('.sidebar').getByRole('button', { name: '添加电脑' }).click()
          await size(1440)
        }
        await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(true)

        // Bonjour _ssh._tcp discovery runs while 添加电脑 is open and offers nearby SSH hosts.
        const discoveredRow = settings.locator('[data-ssh-discovered="Living-Mini.local"]')
        await discoveredRow.waitFor()
        await expect.poll(() => readFile(discoveryState, 'utf8').catch(() => '')).toBe('active')
        await discoveredRow.locator('[data-ssh-discovered-fill]').click()
        expect(await field.inputValue()).toBe('alice@Living-Mini.local')

        // Expand "这台 Mac › 经 SSH 被连" local readiness drawer.
        await settings.locator('[data-local-ssh-toggle]').click()
        const drawer = settings.locator('[data-local-ssh-drawer]')
        await drawer.waitFor()
        await drawer.getByText('alice@Studio-Mac.local', { exact: false }).waitFor()
        await drawer.locator('[data-open-sharing-settings]').waitFor()
        if (theme === 'light') {
          await drawer.locator('[data-open-sharing-settings]').click()
          await drawer.getByText('未能自动打开共享设置', { exact: false }).waitFor()
          await drawer.locator('[data-local-ssh-link-cli]').waitFor()
          await drawer.locator('[data-local-ssh-link-cli]').click()
        }
        await drawer.locator('[data-local-ssh-cli-status="ready"]').waitFor()

        // Trigger remote macOS missing-latch guidance inline over the same SSH attempt.
        await field.fill('alice@other-mac.local')
        await connect.click()
        await accept.waitFor()
        expect(await settings.locator('[data-ssh-prompt="macos-install"]').innerText()).toContain('Latch.app')
        if (theme === 'dark') {
          await accept.click()
          await settings.getByText('仍未找到 latch', { exact: true }).waitFor()
        }

        for (const width of [1440, 768, 390]) {
          await size(width)
          await accept.scrollIntoViewIfNeeded()
          await page.evaluate(() => document.fonts.ready)
          await page.screenshot({ path: join(shots, `macos-ssh--${theme}--${width}.png`), animations: 'disabled', scale: 'css' })
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
        }
        await size(1440)
        await settings.getByRole('button', { name: '取消', exact: true }).click()
        await accept.waitFor({ state: 'detached' })
        // Closing the 添加电脑 panel immediately stops Bonjour _ssh._tcp discovery.
        await settings.getByRole('button', { name: '添加电脑', exact: true }).click()
        await expect.poll(() => readFile(discoveryState, 'utf8').catch(() => '')).toBe('stopped')
      }
    } finally {
      await application?.close().catch(() => {})
      await local.close()
      await rm(root, { force: true, recursive: true })
    }
  },
)
