import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const { STARTUP_REASONS, startupAction, startupDiagnostics, startupPage } = require('../src/startup-page.cjs') as {
  STARTUP_REASONS: readonly string[]
  startupAction(url: string): string | undefined
  startupDiagnostics(input: {
    code: string
    version: string
    packaged: boolean
    platform: string
    arch: string
    electron: string
    release?: string
  }): string
  startupPage(input: { code: string; detail?: string; packaged: boolean; platform: string; log: boolean; copied?: boolean }): string
}
const { createLocale } = require('../src/locale.cjs') as {
  createLocale(directory: string, system: () => readonly string[]): { load(): Promise<void> }
}

async function useLocale(language: string) {
  const directory = await mkdtemp(join(tmpdir(), 'latch-startup-locale-'))
  try {
    await createLocale(directory, () => [language]).load()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

const page = (input: Partial<Parameters<typeof startupPage>[0]> = {}) =>
  startupPage({ code: 'startup-failed', packaged: false, platform: 'darwin', log: true, ...input })
const links = (html: string) => [...html.matchAll(/<a [^>]*href="([^"]+)"[^>]*>([^<]+)<\/a>/gu)].map(match => [match[1], match[2]])

describe('startup error page', () => {
  afterEach(() => useLocale('zh-CN'))

  it('offers retry, the Host log when there is one, and diagnostics, as links main intercepts', () => {
    expect(links(page())).toEqual([
      ['latch://app/startup/retry', '重试'],
      ['latch://app/startup/log', '打开日志'],
      ['latch://app/startup/copy', '复制诊断'],
    ])
    expect(links(page({ log: false })).map(([, label]) => label)).toEqual(['重试', '复制诊断'])
    expect(links(page({ copied: true })).at(-1)).toEqual(['latch://app/startup/copy', '已复制'])
    expect(page()).not.toMatch(/<script|<form|<iframe/iu)
  })

  it('keeps the raw reason behind 详情, escaped, and leaves it out when there is none', () => {
    const html = page({ code: 'host-unverified', detail: '<img src=x onerror=alert(1)> /tmp/data/host.json' })
    expect(html).toContain('<details><summary>详情</summary><pre>&#60;img src=x onerror=alert(1)&#62; /tmp/data/host.json</pre></details>')
    expect(html).not.toContain('<img')
    expect(page({ code: 'host-not-running' })).not.toContain('<details>')
  })

  it('says what to do next for each reason, with a remedy for secure storage on each platform', () => {
    expect(page({ code: 'host-not-running' })).toContain('<p>请在终端中直接运行 pnpm desktop。</p>')
    expect(page({ code: 'host-unverified', packaged: true })).toContain('<p>请重新打开 Latch 应用。</p>')
    expect(page({ code: 'secure-storage', platform: 'darwin' })).toContain('「登录」钥匙串')
    expect(page({ code: 'secure-storage', platform: 'linux' })).toContain('GNOME 钥匙串或 KWallet')
    expect(page({ code: 'secure-storage', platform: 'win32' })).toContain('Windows 账户')
    expect(page({ code: 'device-storage' })).not.toContain('钥匙串')
    // A code that is not one of the steps is the general failure, never echoed.
    expect(page({ code: '<b>made-up</b>' })).toContain('<p>Latch 启动失败。</p>')
    expect(page({ code: '<b>made-up</b>' })).not.toContain('made-up')
  })

  it('has every reason and action in English as well', async () => {
    await useLocale('en')
    for (const code of STARTUP_REASONS) {
      const html = page({ code, detail: 'raw', platform: 'linux' })
      expect(html).toContain('<html lang="en">')
      expect(html).not.toMatch(/\p{Script=Han}/u)
    }
    expect(links(page()).map(([, label]) => label)).toEqual(['Retry', 'Open Log', 'Copy Diagnostics'])
    expect(page({ code: 'secure-storage', platform: 'darwin' })).toContain('Unlock the login keychain')
  })

  it('acts only on the three fixed addresses', () => {
    expect(startupAction('latch://app/startup/retry')).toBe('retry')
    expect(startupAction('latch://app/startup/log')).toBe('log')
    expect(startupAction('latch://app/startup/copy')).toBe('copy')
    for (const url of [
      'latch://app/startup/retry?again',
      'latch://app/startup/retry#x',
      'latch://app/startup/retry/',
      'latch://app/startup/',
      'latch://app/link/',
      `latch://h-${'a'.repeat(52)}/startup/retry`,
      'https://app/startup/retry',
      'latch://app/startup/constructor',
    ])
      expect(startupAction(url)).toBeUndefined()
  })
})

it('copies the reason code, version and system, never a path or the raw reason', () => {
  const text = startupDiagnostics({
    code: 'device-storage',
    version: '0.1.0',
    packaged: false,
    platform: 'darwin',
    arch: 'arm64',
    electron: '44.7.0',
    release: '25.0.0',
  })
  expect(text).toBe('Latch 0.1.0 (development)\nreason: device-storage\nplatform: darwin 25.0.0 arm64\nelectron: 44.7.0')
  expect(
    startupDiagnostics({ code: '/Users/me/auth/x', version: '1.2.3', packaged: true, platform: 'linux', arch: 'x64', electron: '44.7.0' }),
  ).toMatch(/^Latch 1\.2\.3\nreason: startup-failed\nplatform: linux \S+ x64\nelectron: 44\.7\.0$/u)
})
