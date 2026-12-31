'use strict'
// Local peer of native/macos/LatchTerminal.swift. Only a verified SSH master can be a
// destination. The renderer supplies terminal bytes and dimensions, never a program or argv.
const { spawn } = require('node:child_process')
const { open, lstat } = require('node:fs/promises')
const { constants } = require('node:fs')
const { resolve } = require('node:path')
const { PATH_PROBE, settings, parseSshTarget, sshEnvironment } = require('./ssh-computers.cjs')

const binary = resolve(__dirname, '../../../dist/native/latch-pty')
const FRAME_LIMIT = 65536
const dimension = value => Number.isInteger(value) && value >= 1 && value <= 1000
const MAX_PENDING = 512 * 1024
/** Coalesce burst terminal stdout into <= 10 ms / 32 KiB IPC batches while flushing first bytes immediately. */
const COALESCE_MS = 10
const COALESCE_BYTES = 32 * 1024

function frame(type, bytes) {
  if (bytes.length > FRAME_LIMIT) throw new RangeError('Oversized terminal frame')
  const data = Buffer.alloc(5 + bytes.length)
  data[0] = type
  data.writeUInt32BE(bytes.length, 1)
  data.set(bytes, 5)
  return data
}

function masterArgs(target, controlPath) {
  const parsed = parseSshTarget(target)
  if (!parsed || !controlPath) throw new Error('Missing SSH connection')
  return [
    '-S',
    controlPath,
    '-o',
    'ControlMaster=no',
    '-o',
    'ProxyCommand=/usr/bin/false',
    '-o',
    'ForwardAgent=no',
    '-o',
    'ForwardX11=no',
    '-o',
    'ClearAllForwardings=yes',
    '-o',
    'PermitLocalCommand=no',
    '-o',
    'RemoteCommand=none',
    '-o',
    'BatchMode=yes',
    '-o',
    'EscapeChar=none',
    ...(parsed.port !== undefined ? ['-p', String(parsed.port)] : []),
    '--',
    parsed.destination,
  ]
}

function shellCommand(hostId, projectId) {
  if (!/^[a-z2-7]{52}$/u.test(hostId) || (projectId !== undefined && !/^[A-Za-z0-9_-]{1,64}$/u.test(projectId)))
    throw new Error('Invalid SSH project')
  const body = [
    PATH_PROBE,
    'runtime="$HOME/.local/share/latch/ssh/current/runtime/bin"',
    'if ! command -v node >/dev/null 2>&1 && [ -x "$runtime/node" ]; then PATH="$runtime:$PATH"; export NPM_CONFIG_PREFIX="$HOME/.local"; fi',
    'export PATH="$HOME/.local/bin:$PATH"',
    ...(projectId !== undefined
      ? [`p=$(latch project path ${projectId} --expect-host=${hostId} </dev/null) || exit 13`, 'cd -- "$p" || exit 13']
      : []),
    'printf "\\033[0m"',
    'exec "${SHELL:-/bin/sh}" -i',
  ].join('; ')
  return `sh -c '${body}'`
}

/**
 * Coalesces burst terminal stdout into bounded IPC batches while strictly capping every emitted frame at
 * `maxFrameBytes` (65,536 bytes, matching preload's hard limit) so continuous output never drops a single byte.
 */
function createOutputCoalescer({ onFlush, coalesceBytes = COALESCE_BYTES, maxFrameBytes = FRAME_LIMIT, coalesceMs = COALESCE_MS }) {
  /** @type {Buffer[]} */
  let chunks = []
  let bytes = 0
  let sent = 0
  let firstFlushed = false
  let timer
  const flush = () => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    if (bytes === 0) return
    const merged = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, bytes)
    chunks = []
    bytes = 0
    sent += merged.length
    firstFlushed = true
    onFlush(new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength), sent)
  }
  const push = payload => {
    let offset = 0
    while (offset < payload.length) {
      const piece =
        offset === 0 && payload.length <= maxFrameBytes
          ? Buffer.from(payload)
          : Buffer.from(payload.subarray(offset, offset + maxFrameBytes))
      offset += piece.length
      if (bytes > 0 && bytes + piece.length > maxFrameBytes) flush()
      chunks.push(piece)
      bytes += piece.length
      if (!firstFlushed || bytes >= coalesceBytes) {
        flush()
      } else if (timer === undefined) {
        timer = setTimeout(flush, coalesceMs)
        timer.unref?.()
      }
    }
  }
  const clear = () => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    chunks = []
    bytes = 0
  }
  return {
    push,
    flush,
    clear,
    sent: () => sent,
    bufferedBytes: () => bytes,
  }
}

/** The Mac's pty only runs ssh. Neither a local shell nor a fallback login ever receives terminal input. */
async function openSshPty({ target, path, hostId, projectId, cols, rows, onData, onExit }) {
  if (!dimension(cols) || !dimension(rows)) throw new Error('Invalid SSH terminal size')
  const helper = await lstat(binary)
  if (!helper.isFile() || helper.mode & 0o6022 || !(helper.mode & 0o111)) throw new Error('No terminal helper')
  const file = settings.sshPath
  const argv = [file, '-tt', ...masterArgs(target, path), shellCommand(hostId, projectId)]
  const env = { ...sshEnvironment(process.env), TERM: 'xterm-256color', LANG: 'en_US.UTF-8' }
  const initial = frame(1, Buffer.from(JSON.stringify({ file, argv, env, cwd: '/', pinnedCwd: true, cols, rows })))
  const cwd = await open('/', constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  let child
  try {
    child = spawn(binary, [], { env: {}, stdio: ['pipe', 'pipe', 'ignore', 'pipe', cwd.fd] })
  } finally {
    await cwd.close()
  }
  const control = child.stdio[3]
  if (!child.stdin || !child.stdout || !control || !('write' in control)) {
    child.kill('SIGKILL')
    throw new Error('Unavailable terminal pipes')
  }
  const stdin = child.stdin
  const stdout = child.stdout
  let pending = Buffer.alloc(0)
  let started = false
  let closing = false
  let finished = false
  let deadline
  let acknowledged = 0
  const coalescer = createOutputCoalescer({
    onFlush(view, sequence) {
      if (closing || finished) return
      onData(view, sequence)
      if (!closing && sequence - acknowledged > MAX_PENDING) stdout.pause()
    },
  })
  const close = () => {
    if (closing || finished) return
    closing = true
    coalescer.clear()
    stdout.resume()
    stdin.end()
    control.end()
    deadline = setTimeout(() => {
      if (!finished) child.kill('SIGKILL')
    }, 5000)
    deadline.unref?.()
  }
  const finish = code => {
    if (finished) return
    coalescer.flush()
    finished = true
    clearTimeout(deadline)
    coalescer.clear()
    onExit(code)
  }
  child.once('error', () => finish(-1))
  child.once('close', () => finish(-1))
  stdin.on('error', close)
  control.on('error', close)
  stdout.on('error', close)
  stdout.on('data', chunk => {
    if (finished) return
    pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk])
    while (pending.length >= 5) {
      const type = pending[0]
      const length = pending.readUInt32BE(1)
      if (length > FRAME_LIMIT) return close()
      if (pending.length < length + 5) return
      const payload = pending.subarray(5, 5 + length)
      pending = pending.subarray(5 + length)
      if (type === 1 && !started) started = true
      else if (type === 2 && started) {
        if (!closing) {
          coalescer.push(payload)
          if (!closing && coalescer.sent() + coalescer.bufferedBytes() - acknowledged > MAX_PENDING) stdout.pause()
        }
      } else if (type === 4) {
        try {
          const result = JSON.parse(payload.toString('utf8'))
          finish(Number.isSafeInteger(result.code) ? result.code : -1)
        } catch {
          finish(-1)
        }
        return
      } else if (type !== 3 || !started) return close()
    }
  })
  stdin.write(initial)
  return {
    close,
    acknowledge(sequence) {
      if (sequence > acknowledged && sequence <= coalescer.sent() && Number.isSafeInteger(sequence)) {
        acknowledged = sequence
        if (coalescer.sent() + coalescer.bufferedBytes() - acknowledged < MAX_PENDING / 2) stdout.resume()
      }
    },
    input(data) {
      if (closing || finished || !(data instanceof Uint8Array) || data.byteLength > FRAME_LIMIT || stdin.writableLength > MAX_PENDING)
        return false
      stdin.write(frame(2, data))
      return true
    },
    resize(cols, rows) {
      if (closing || finished || !dimension(cols) || !dimension(rows) || control.writableLength > MAX_PENDING) return
      const size = Buffer.alloc(4)
      size.writeUInt16BE(cols, 0)
      size.writeUInt16BE(rows, 2)
      control.write(frame(3, size))
    },
  }
}
module.exports = { openSshPty, masterArgs, createOutputCoalescer, FRAME_LIMIT }
