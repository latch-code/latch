import { execFile } from 'node:child_process'
import { mkdir, rename, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

export async function buildDictationHelper(codeRoot: string): Promise<void> {
  if (process.platform !== 'darwin') return
  const directory = join(codeRoot, 'dist', 'native')
  const sources = join(codeRoot, 'native', 'macos')
  const temporary = join(directory, `.latch-dictation-${randomUUID()}`)
  const target = `${process.arch === 'arm64' ? 'arm64' : 'x86_64'}-apple-macosx13.0`
  const info = join(sources, 'LatchDictation-Info.plist')
  const entitlements = join(sources, 'LatchDictation.entitlements')
  await mkdir(directory, { recursive: true })
  try {
    const env = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', TMPDIR: tmpdir() }
    const { stdout: sdk } = await run('/usr/bin/xcrun', ['--sdk', 'macosx', '--show-sdk-version'], { timeout: 120_000, env })
    const modern = Number.parseInt(sdk, 10) >= 26 ? ['-D', 'LATCH_SPEECH_TRANSCRIBER'] : []
    const linkInfo = ['-sectcreate', '__TEXT', '__info_plist', info].flatMap(argument => ['-Xlinker', argument])
    await run(
      '/usr/bin/xcrun',
      [
        'swiftc',
        '-target',
        target,
        '-swift-version',
        '6',
        '-O',
        '-parse-as-library',
        ...modern,
        ...linkInfo,
        '-o',
        temporary,
        join(sources, 'LatchDictation.swift'),
        join(sources, 'MacSpeechTranscriber.swift'),
      ],
      {
        timeout: 120_000,
        maxBuffer: 1024 * 1024,
        env,
      },
    )
    await run(
      '/usr/bin/codesign',
      [
        '--force',
        '--sign',
        '-',
        '--options',
        'runtime',
        '--identifier',
        'codes.latch.dictation',
        '--entitlements',
        entitlements,
        temporary,
      ],
      {
        timeout: 30_000,
        maxBuffer: 1024 * 1024,
        env: {},
      },
    )
    await run('/usr/bin/codesign', ['--verify', '--strict', temporary], { timeout: 30_000, env: {} })
    await rename(temporary, join(directory, 'latch-dictation'))
  } finally {
    await rm(temporary, { force: true })
  }
}
