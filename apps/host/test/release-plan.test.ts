import { expect, it } from 'vitest'
import { agreedVersion, checkTag, checkUnreleased, draftCommands, withVersion } from '../scripts/release-plan.ts'

it('takes the product version only when every manifest states the same stable one', () => {
  expect(agreedVersion({ 'package.json': '1.2.3', 'apps/host/package.json': '1.2.3' })).toBe('1.2.3')
  expect(() => agreedVersion({ 'package.json': '1.2.3', 'apps/host/package.json': '1.2.2' })).toThrow('版本不一致')
  expect(() => agreedVersion({ 'package.json': '1.2.3-beta.1' })).toThrow('稳定')
  expect(() => checkTag('1.2.3', 'v1.2.4')).toThrow('v1.2.3')
  expect(() => checkTag('1.2.3', 'v1.2.3')).not.toThrow()
})

it('refuses a version that was released or sits below a released one', () => {
  expect(() => checkUnreleased('0.1.0', [])).not.toThrow()
  expect(() => checkUnreleased('0.10.0', ['v0.9.0', 'v0.2.0', 'nightly'])).not.toThrow()
  expect(() => checkUnreleased('0.9.0', ['v0.9.0'])).toThrow('已存在')
  expect(() => checkUnreleased('0.9.1', ['v0.9.0', 'v0.10.0'])).toThrow('低于已发布的 0.10.0')
})

it('rewrites only the version of a manifest', () => {
  const text = '{\n  "name": "latch",\n  "version": "0.1.0",\n  "engines": { "version": ">=24" }\n}\n'
  expect(withVersion(text, '0.2.0')).toBe('{\n  "name": "latch",\n  "version": "0.2.0",\n  "engines": { "version": ">=24" }\n}\n')
  expect(() => withVersion(text, '0.2')).toThrow('稳定')
})

it('drafts a release from the built commit and never from a rehearsal', () => {
  const record = { version: '0.2.0', commit: 'a'.repeat(40), arch: 'arm64' as const, rehearsal: false }
  expect(draftCommands(record, ['/out/Latch-arm64.dmg'], '/out/release.md')).toEqual([
    { command: 'git', args: ['tag', 'v0.2.0', 'a'.repeat(40)] },
    { command: 'git', args: ['push', 'origin', 'refs/tags/v0.2.0'] },
    {
      command: 'gh',
      args: [
        'release',
        'create',
        'v0.2.0',
        '--draft',
        '--verify-tag',
        '--notes-file',
        '/out/release.md',
        '--title',
        'Latch 0.2.0',
        '/out/Latch-arm64.dmg',
      ],
    },
  ])
  expect(() => draftCommands({ ...record, rehearsal: true }, [], '/out/release.md')).toThrow('演练')
})

it('continues a draft that stopped half way and refuses a version that is used up', () => {
  const record = { version: '0.2.0', commit: 'a'.repeat(40), arch: 'arm64' as const, rehearsal: false }
  expect(
    draftCommands(record, ['/out/f'], '/out/release.md', { localTag: record.commit, remoteTag: record.commit, release: 'draft' }),
  ).toEqual([{ command: 'gh', args: ['release', 'upload', 'v0.2.0', '--clobber', '/out/f'] }])
  expect(draftCommands(record, ['/out/f'], '/out/release.md', { localTag: record.commit }).map(item => item.args[0])).toEqual([
    'push',
    'release',
  ])
  expect(() => draftCommands(record, [], '/out/release.md', { remoteTag: 'b'.repeat(40) })).toThrow('已经用掉')
  expect(() => draftCommands(record, [], '/out/release.md', { remoteTag: record.commit, release: 'published' })).toThrow('不重发')
})
