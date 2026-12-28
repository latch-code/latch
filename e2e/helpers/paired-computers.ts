import { _electron, type ElectronApplication, type Page } from '@playwright/test'
import { writeFile } from 'node:fs/promises'
import { createServer, type AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'
import type { DeviceScope } from '@latch-code/protocol'
import { desktopShellEnvironment } from '@latch-code/host/desktop-host'
import { writeHostState } from '@latch-code/host/host-state'
import type { TestHost } from './host.ts'
import { openEntry, openSection } from './layout.ts'

export async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  const { port } = server.address() as AddressInfo
  await new Promise<void>(done => server.close(() => done()))
  return port
}

/** As in multi-host.e2e.ts: trusts the test certificate of B's HTTPS entry, a fixture clipboard and the registry handle. */
export async function trustBootstrap(directory: string, ca: string, sshPath?: string): Promise<string> {
  const path = join(directory, 'paired-computers-main.cjs')
  await writeFile(
    path,
    `
'use strict'
${
  sshPath
    ? `const ssh = require(${JSON.stringify(resolve('apps/desktop/src/ssh-computers.cjs'))})
ssh.settings.home = ${JSON.stringify(directory)}
ssh.settings.sshPath = ${JSON.stringify(sshPath)}`
    : ''
}
const remotes = require(${JSON.stringify(resolve('apps/desktop/src/remote-proxy.cjs'))})
const ca = ${JSON.stringify(ca)}
const lookup = (_hostname, options, callback) => {
  const done = typeof options === 'function' ? options : callback
  if (options && options.all) done(null, [{ address: '127.0.0.1', family: 4 }])
  else done(null, '127.0.0.1', 4)
}
remotes.tlsOptions = () => ({ ca: [ca], lookup })
const Module = require('node:module')
const originalLoad = Module._load, electron = require('electron')
const fixture = globalThis.multiHostFixture = { registry: undefined, clipboardText: '' }
const facade = Object.create(electron)
Object.defineProperties(facade, {
  clipboard: { value: { readText: () => fixture.clipboardText, clear: () => { fixture.clipboardText = '' } } },
})
const computers = require(${JSON.stringify(resolve('apps/desktop/src/computers.cjs'))})
const create = computers.createComputers
computers.createComputers = options => (fixture.registry = create(options))
Module._load = function(request, parent, isMain) {
  return request === 'electron' ? facade : Reflect.apply(originalLoad, this, [request, parent, isMain])
}
try { require(${JSON.stringify(resolve('apps/desktop/src/main.cjs'))}) }
finally { Module._load = originalLoad; computers.createComputers = create }
`,
    { mode: 0o600 },
  )
  return path
}

/** A stand-in for `ssh` that prints what `latch pair` prints on `other`: its own link, and the one through a tunnel. */
async function fixtureSsh(directory: string, other: TestHost, scopes: readonly DeviceScope[]): Promise<string> {
  const links = join(directory, 'ssh-links')
  const direct = await other.invite([...scopes])
  const tunnel = await other.invite([...scopes], 'loopback-tcp')
  const loopback = `http://h-${other.host.hostId}.localhost:${new URL(other.host.loopbackOrigin).port}/link/#pair=${tunnel.code}`
  await writeFile(links, `${direct.url}\n${loopback}\n`, { mode: 0o600 })
  const path = join(directory, 'fixture-ssh')
  await writeFile(path, `#!/bin/sh\n[ "$1" = -G ] && exit 1\ncat "${links}"\n`, { mode: 0o700 })
  return path
}

/**
 * The desktop app on this Mac's Host, 1440 wide, with `other` added the way a person does: its link on the clipboard,
 * 添加电脑 in 设置 › 电脑, which stays open. With `overSsh` its SSH address is typed there instead, and a stand-in answers:
 * this Mac's own ssh and its configuration are never used.
 */
export async function openPairedDesktop(input: {
  directory: string
  ca: string
  mac: TestHost
  other: TestHost
  scopes: readonly DeviceScope[]
  overSsh?: boolean
}): Promise<{ app: ElectronApplication; page: Page }> {
  const { directory, ca, mac, other, scopes, overSsh = false } = input
  const sshPath = overSsh ? await fixtureSsh(directory, other, scopes) : undefined
  await writeHostState(mac.dataDir, {
    version: 2,
    pid: process.pid,
    hostId: mac.host.hostId,
    instanceId: mac.host.instanceId,
    socketPath: mac.host.socketPath,
    loopbackOrigin: mac.host.loopbackOrigin,
    tlsOrigin: null,
    startedAt: new Date().toISOString(),
    dataDir: mac.dataDir,
  })
  const app = await _electron.launch({
    args: [
      await trustBootstrap(directory, ca, sshPath),
      '--latch-host-state=' + join(mac.dataDir, 'host.json'),
      '--latch-user-data=' + join(directory, 'electron'),
      '--latch-onboarding=done',
      '--use-mock-keychain',
    ],
    cwd: process.cwd(),
    env: Object.fromEntries(
      Object.entries(desktopShellEnvironment(process.env)).filter((entry): entry is [string, string] => entry[1] !== undefined),
    ),
    timeout: 30_000,
  })
  try {
    const page = await app.firstWindow()
    page.setDefaultTimeout(20_000)
    await app.evaluate(({ app, BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!
      window.setContentSize(1440, 900)
      app.focus({ steal: true })
      window.focus()
    })
    await page.getByRole('button', { name: '继续', exact: true }).click()
    await page.locator('.app-shell[data-connection="connected"]').waitFor()
    const settings = page.locator('.settings-overlay .settings-page')
    await openEntry(page, '设置')
    await openSection(settings, '电脑')
    await settings.getByRole('button', { name: '添加电脑', exact: true }).click()
    if (overSsh) {
      await settings.getByRole('textbox', { name: 'SSH 地址' }).fill('developer@build-bravo')
      await settings.locator('[data-ssh-custom-connect]').click()
    } else {
      const invitation = await other.invite([...scopes])
      await app.evaluate((_, value) => {
        ;(Reflect.get(globalThis, 'multiHostFixture') as { clipboardText: string }).clipboardText = value
      }, invitation.url)
      await settings.getByRole('button', { name: '粘贴链接', exact: true }).click()
    }
    await settings.locator(`[data-computer="${other.host.hostId}"]`).getByText('在线', { exact: true }).waitFor({ timeout: 30_000 })
    return { app, page }
  } catch (error) {
    await app.close().catch(() => {})
    throw error
  }
}
