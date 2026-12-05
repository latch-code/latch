'use strict'
const { constants } = require('node:fs')
const { lstat, mkdir, open, rename, rm } = require('node:fs/promises')
const { randomUUID } = require('node:crypto')
const { join } = require('node:path')

/**
 * Whether this Mac's app has shown its first-run flow: one 0600 file in userData, `{"version":1,"done":true}` and
 * nothing else. A missing, unreadable or malformed file reads as not done; the page decides from the Host's sessions
 * whether to show the flow or to write the record without showing it.
 */
const FILE = 'onboarding.json'
const DONE = Object.freeze({ done: true })
const NOT_DONE = Object.freeze({ done: false })

function record(value) {
  return (
    value !== null
    && typeof value === 'object'
    && !Array.isArray(value)
    && Object.keys(value).length === 2
    && value.version === 1
    && value.done === true
  )
}

async function readOnboarding(directory) {
  let fd
  try {
    const path = join(directory, FILE),
      before = await lstat(path)
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > 256) return NOT_DONE
    fd = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const info = await fd.stat()
    if (!info.isFile() || info.dev !== before.dev || info.ino !== before.ino || info.size !== before.size) return NOT_DONE
    const bytes = Buffer.alloc(257)
    let offset = 0
    while (offset < bytes.length) {
      const part = await fd.read(bytes, offset, bytes.length - offset, offset)
      if (!part.bytesRead) break
      offset += part.bytesRead
    }
    if (offset > 256) return NOT_DONE
    return record(JSON.parse(bytes.subarray(0, offset).toString('utf8'))) ? DONE : NOT_DONE
  } catch {
    return NOT_DONE
  } finally {
    await fd?.close()
  }
}

async function writeOnboarding(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const temporary = join(directory, '.onboarding-' + randomUUID()),
    path = join(directory, FILE)
  let fd
  try {
    fd = await open(temporary, 'wx', 0o600)
    await fd.writeFile(JSON.stringify({ version: 1, done: true }) + '\n')
    await fd.sync()
    await fd.close()
    fd = undefined
    await rename(temporary, path)
    if (process.platform !== 'win32') {
      const parent = await open(directory, 'r')
      try {
        await parent.sync()
      } finally {
        await parent.close()
      }
    }
  } finally {
    await fd?.close()
    await rm(temporary, { force: true })
  }
}

/**
 * `latch:onboarding:get` and `latch:onboarding:finish`, only from this Mac's top-level page; neither takes input.
 * `preset` is `--latch-onboarding=done`: a run that reads as done without a file (tests launch with a fresh userData).
 * Finishing needs no gesture: an existing user's page records it without showing anything.
 */
function handleOnboardingRequests({ ipcMain, trusted, directory, preset = false }) {
  let writes = Promise.resolve()
  ipcMain.handle('latch:onboarding:get', async event => {
    if (!trusted(event)) return undefined
    return preset ? DONE : readOnboarding(directory)
  })
  ipcMain.handle('latch:onboarding:finish', async event => {
    if (!trusted(event)) return undefined
    const pending = writes.catch(() => {}).then(() => writeOnboarding(directory))
    writes = pending.catch(() => {})
    try {
      await pending
      return DONE
    } catch {
      return NOT_DONE
    }
  })
}

module.exports = { readOnboarding, writeOnboarding, handleOnboardingRequests }
