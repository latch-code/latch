import { _electron, type ElectronApplication } from '@playwright/test'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it, vi } from 'vitest'
import { writeHostState } from '@latch-code/host/host-state'
import { desktopShellEnvironment } from '@latch-code/host/desktop-host'
import { latchEnv } from '@latch-code/host/env'
import { startTestHost } from './helpers/host.ts'

interface StartupFixture {
  registered: string[]
  atWindow?: string[]
}

/** Records every IPC channel main registers, and which were registered when the first window was created. */
async function startupBootstrap(directory: string): Promise<string> {
  const path = join(directory, 'startup-main.cjs')
  await writeFile(
    path,
    `
'use strict'
const { app, ipcMain } = require('electron')
const fixture = globalThis.startupFixture = { registered: [] }
for (const method of ['handle', 'handleOnce', 'on', 'once']) {
  const original = ipcMain[method].bind(ipcMain)
  ipcMain[method] = (channel, listener) => {
    fixture.registered.push(channel)
    return original(channel, listener)
  }
}
app.on('browser-window-created', () => {
  fixture.atWindow ??= [...fixture.registered]
})
require(${JSON.stringify(resolve('apps/desktop/src/main.cjs'))})
`,
    { mode: 0o600 },
  )
  return path
}

function launchShell(args: string[], directory: string) {
  const environment = Object.fromEntries(
    Object.entries(desktopShellEnvironment(process.env)).filter((entry): entry is [string, string] => entry[1] !== undefined),
  )
  return _electron.launch({
    args: [...args, '--latch-user-data=' + join(directory, 'electron'), '--latch-onboarding=done', '--use-mock-keychain'],
    cwd: process.cwd(),
    env: environment,
    timeout: 30_000,
  })
}

/** Closes the app with its own quit, which the error page test replaces with a recording one. */
async function closeShell(application: ElectronApplication) {
  await application
    .evaluate(({ app }) => {
      const quit = Reflect.get(globalThis, 'appQuit') as typeof app.quit | undefined
      if (quit) app.quit = quit
    })
    .catch(() => {})
  await application.close()
}

interface FatalFixture {
  copied: string[]
  revealed: string[]
  relaunched: number
  quits: number
}

describe.skipIf(process.platform !== 'darwin' || latchEnv(process.env, 'ELECTRON_E2E') !== '1')('desktop startup', () => {
  it('opens the window with every IPC handler registered and finishes the rest of startup behind it', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'latch-electron-startup-'))
    const testHost = await startTestHost()
    let application: ElectronApplication | undefined
    try {
      const host = testHost.host
      await writeHostState(testHost.dataDir, {
        version: 2,
        pid: process.pid,
        hostId: host.hostId,
        instanceId: host.instanceId,
        socketPath: host.socketPath,
        loopbackOrigin: host.loopbackOrigin,
        tlsOrigin: host.tlsOrigin ?? null,
        startedAt: new Date().toISOString(),
        dataDir: testHost.dataDir,
      })
      const bootstrap = await startupBootstrap(directory)
      const launch = () => launchShell([bootstrap, '--latch-host-state=' + join(testHost.dataDir, 'host.json')], directory)

      // First start enrolls; the second holds a credential and renews it at start, behind the open window.
      for (const enrolled of [false, true]) {
        application = await launch()
        const app = application
        const page = await app.firstWindow()
        page.setDefaultTimeout(20_000)
        if (!enrolled) await page.getByRole('button', { name: '继续', exact: true }).click()
        await page.locator('.app-shell[data-connection="connected"]').waitFor()
        // The deferred steps are done once the list of computers has been read with this Mac's Host checked.
        await vi.waitFor(
          async () =>
            expect(
              await page.evaluate(async () => {
                const shell = Reflect.get(globalThis, 'latchShell') as {
                  computers: { list(): Promise<{ computers: Array<{ local: boolean; state: string }> } | undefined> }
                }
                return (await shell.computers.list())?.computers.find(computer => computer.local)?.state
              }),
            ).toBe('online'),
          { timeout: 15_000, interval: 100 },
        )
        const fixture = (await app.evaluate(() => Reflect.get(globalThis, 'startupFixture'))) as StartupFixture
        expect(fixture.atWindow).toContain('latch:computers:list')
        expect(fixture.atWindow).toContain('latch:notifications:get')
        expect(fixture.atWindow).toContain('latch:lifecycle')
        expect(fixture.registered.filter(channel => !fixture.atWindow!.includes(channel))).toEqual([])
        // The page's own process starts with the tile memory of the largest display, whichever screen the window is on.
        const tiles = await app.evaluate(({ app: shell, webContents }) => ({
          megabytes: shell.commandLine.getSwitchValue('force-gpu-mem-available-mb'),
          pid: webContents
            .getAllWebContents()
            .find(contents => contents.getURL().startsWith('latch://app/'))!
            .getOSProcessId(),
        }))
        expect(Number(tiles.megabytes)).toBeGreaterThanOrEqual(512)
        const { stdout } = await promisify(execFile)('ps', ['-ww', '-o', 'args=', '-p', String(tiles.pid)])
        expect(stdout).toContain(`--force-gpu-mem-available-mb=${tiles.megabytes}`)
        await app.close()
        application = undefined
      }
    } finally {
      try {
        await application?.close()
      } finally {
        try {
          await testHost.close()
        } finally {
          await rm(directory, { recursive: true, force: true })
        }
      }
    }
  })

  it('shows why it could not start, with the raw reason behind 详情, and acts only on a real click', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'latch-electron-fatal-'))
    const testHost = await startTestHost()
    let application: ElectronApplication | undefined
    try {
      // A Host record whose socket is not there: the shell finds host.json but cannot verify the Host.
      const stateDir = join(directory, 'state')
      await mkdir(stateDir, { mode: 0o700 })
      await writeFile(join(stateDir, 'host.log'), 'earlier\n', { mode: 0o600 })
      const host = testHost.host
      await writeHostState(stateDir, {
        version: 2,
        pid: process.pid,
        hostId: host.hostId,
        instanceId: host.instanceId,
        socketPath: join(directory, 'missing.sock'),
        loopbackOrigin: host.loopbackOrigin,
        tlsOrigin: null,
        startedAt: new Date().toISOString(),
        dataDir: stateDir,
      })
      application = await launchShell(
        [resolve('apps/desktop/src/main.cjs'), '--latch-host-state=' + join(stateDir, 'host.json')],
        directory,
      )
      const app = application
      const page = await app.firstWindow()
      page.setDefaultTimeout(20_000)
      await page.getByRole('link', { name: '重试', exact: true }).waitFor()
      await app.evaluate(({ app: electronApp, clipboard, shell }) => {
        const fixture = { copied: [] as string[], revealed: [] as string[], relaunched: 0, quits: 0 }
        Reflect.set(globalThis, 'fatalFixture', fixture)
        clipboard.writeText = async (text: string) => {
          fixture.copied.push(text)
        }
        shell.showItemInFolder = (path: string) => {
          fixture.revealed.push(path)
        }
        electronApp.relaunch = () => {
          fixture.relaunched++
        }
        const quit = electronApp.quit
        Reflect.set(globalThis, 'appQuit', quit)
        electronApp.quit = () => {
          fixture.quits++
        }
      })
      const fixture = async () => (await app.evaluate(() => Reflect.get(globalThis, 'fatalFixture'))) as FatalFixture

      expect(await page.locator('p').allTextContents()).toEqual(['无法验证 Latch 服务。', '请在终端中直接运行 pnpm desktop。'])
      expect(await page.getByRole('link').allTextContents()).toEqual(['重试', '打开日志', '复制诊断'])
      const reason = page.locator('details pre')
      expect(await reason.isVisible()).toBe(false)
      await page.getByText('详情', { exact: true }).click()
      expect((await reason.textContent())?.length).toBeGreaterThan(0)
      // Closed again: the page the actions reload shows it closed, so the links stay where they are measured.
      await page.getByText('详情', { exact: true }).click()
      await reason.waitFor({ state: 'hidden' })

      // Main refuses each action's navigation, which Playwright's locators then keep waiting on: the clicks are plain
      // mouse clicks at the links' places, and the page is read through main.
      const places = Object.fromEntries(
        await Promise.all(
          ['重试', '打开日志', '复制诊断'].map(async name => {
            const box = (await page.getByRole('link', { name, exact: true }).boundingBox())!
            return [name, { x: box.x + box.width / 2, y: box.y + box.height / 2 }] as const
          }),
        ),
      )
      const press = (name: string) => page.mouse.click(places[name]!.x, places[name]!.y)
      const text = () =>
        app.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows()[0]!.webContents.executeJavaScript('document.body.innerText'),
        ) as Promise<string>

      await press('复制诊断')
      await vi.waitFor(async () => expect(await text()).toContain('已复制'))
      const [copied] = (await fixture()).copied
      expect(copied).toMatch(/^Latch \S+ \(development\)\nreason: host-unverified\nplatform: darwin \S+ \S+\nelectron: \S+$/u)
      expect(copied).not.toContain('/')
      await press('打开日志')
      await vi.waitFor(async () => expect((await fixture()).revealed).toEqual([join(stateDir, 'host.log')]))
      await press('重试')
      await vi.waitFor(async () => expect(await fixture()).toMatchObject({ relaunched: 1, quits: 1 }))
      // A navigation the page makes by itself does nothing: there was no click.
      await new Promise(done => setTimeout(done, 1_100))
      await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0]!.webContents.executeJavaScript("location.href = 'latch://app/startup/retry'"),
      )
      await new Promise(done => setTimeout(done, 300))
      expect(await fixture()).toEqual({ copied: [copied], revealed: [join(stateDir, 'host.log')], relaunched: 1, quits: 1 })
      await closeShell(app)
      application = undefined

      // With no Host record there is no log to show.
      application = await launchShell([resolve('apps/desktop/src/main.cjs')], directory)
      const bare = await application.firstWindow()
      await bare.getByRole('link', { name: '重试', exact: true }).waitFor()
      expect(await bare.getByRole('link').allTextContents()).toEqual(['重试', '复制诊断'])
      expect(await bare.locator('details').count()).toBe(0)
    } finally {
      try {
        await (application && closeShell(application))
      } finally {
        try {
          await testHost.close()
        } finally {
          await rm(directory, { recursive: true, force: true })
        }
      }
    }
  })
})
