import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import { androidToolchainEnv, resolveAndroidJavaHome } from '@latch-code/testkit'

const run = promisify(execFile)
const ANDROID_ROOT = resolve('native/android')
const GRADLEW = join(ANDROID_ROOT, process.platform === 'win32' ? 'gradlew.bat' : 'gradlew')

it.skipIf(!resolveAndroidJavaHome())(
  'builds the real Kotlin Android product APK with bundled open-source notices and zero screens/test software-key classes',
  async context => {
    const env = androidToolchainEnv()
    const androidHome = env.ANDROID_HOME
    if (!androidHome || !existsSync(join(androidHome, 'platforms/android-36'))) {
      context.skip()
      return
    }

    await run(GRADLEW, [':app:assembleProductDebug'], {
      cwd: ANDROID_ROOT,
      env,
      timeout: 240_000,
      maxBuffer: 16 * 1024 * 1024,
    })

    const apkPath = join(ANDROID_ROOT, 'app/build/outputs/apk/product/debug/app-product-debug.apk')
    expect(existsSync(apkPath)).toBe(true)

    const extracted = await mkdtemp(join(tmpdir(), 'latch-android-apk-check-'))
    try {
      await run('/usr/bin/unzip', ['-q', apkPath, '-d', extracted], { timeout: 30_000 })

      // 1. Verify bundled open-source notices shown under 设置 › 关于 › 开源许可
      const licensesDir = join(extracted, 'assets/licenses')
      const licenses = await readdir(licensesDir)
      for (const expected of [
        'NOTICE-android.txt',
        'NOTICE-brands.txt',
        'SOURCES.txt',
        'LICENSE-Apache-2.0.txt',
        'LICENSE-lobe-icons.txt',
      ]) {
        expect(licenses).toContain(expected)
      }

      // 2. Inspect every DEX bytecode file inside the shipping `product` APK to confirm zero `screens` or `:testkit` markers
      const entries = await readdir(extracted)
      const dexFiles = entries.filter(name => /^classes\d*\.dex$/u.test(name))
      expect(dexFiles.length).toBeGreaterThanOrEqual(1)

      const dexBytes = Buffer.concat(await Promise.all(dexFiles.map(name => readFile(join(extracted, name)))))
      // Verify the production hardware-keystore class IS present
      expect(dexBytes.includes(Buffer.from('AndroidKeystoreIdentityManager'))).toBe(true)

      // Verify non-shipping scenes, live software keys, render probes, and testkit symbols are completely absent
      for (const forbidden of [
        'ScreensStage',
        'LiveSoftwareKeys',
        'RenderProbe',
        'StreamBenchProbeScreen',
        'TestSoftwareIdentityProvider',
        'Android native fixture rejected input',
        'codes/latch/testkit',
      ]) {
        expect(dexBytes.includes(Buffer.from(forbidden)), `Forbidden marker ${forbidden} leaked into product APK`).toBe(false)
      }
    } finally {
      await rm(extracted, { recursive: true, force: true })
    }
  },
  300_000,
)
