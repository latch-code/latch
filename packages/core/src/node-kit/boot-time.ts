import { execFile } from 'node:child_process'
import { readFile, readlink } from 'node:fs/promises'
import { uptime } from 'node:os'
import { promisify } from 'node:util'

const run = promisify(execFile)
/** Two reads of the boot time in one boot can differ when the clock is set; a reboot moves it by far more. */
const BOOT_TIME_TOLERANCE_SECONDS = 30
let bootTimeRead: Promise<number> | undefined

async function readBootTime(): Promise<number> {
  try {
    if (process.platform === 'darwin') {
      const { stdout } = await run('/usr/sbin/sysctl', ['-n', 'kern.boottime'], { env: {}, timeout: 2_000 })
      const seconds = /\bsec = (\d+)/u.exec(stdout)?.[1]
      if (seconds) return Number(seconds)
    } else if (process.platform === 'linux') {
      const seconds = /^btime (\d+)$/mu.exec(await readFile('/proc/stat', 'utf8'))?.[1]
      if (seconds) return Number(seconds)
    }
  } catch {
    /* fall back to the uptime */
  }
  return Math.round(Date.now() / 1000 - uptime())
}

/** Seconds since the epoch at which this machine booted: kern.boottime on macOS, btime on Linux, else from the uptime. */
export function bootTime(): Promise<number> {
  bootTimeRead ??= readBootTime()
  return bootTimeRead
}

/** Whether a boot time some process wrote into a lock file is this boot's: a pid named beside another boot's may be anyone's. */
export async function sameBoot(recorded: number): Promise<boolean> {
  return Math.abs(recorded - (await bootTime())) <= BOOT_TIME_TOLERANCE_SECONDS
}

const BOOT_ID = /^[0-9A-Za-z-]{8,64}$/u
let bootIdRead: Promise<string | undefined> | undefined
let pidNamespaceRead: Promise<string | null | undefined> | undefined

async function readBootId(): Promise<string | undefined> {
  try {
    let text: string | undefined
    if (process.platform === 'linux') text = await readFile('/proc/sys/kernel/random/boot_id', 'utf8')
    else if (process.platform === 'darwin')
      text = (await run('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], { env: {}, timeout: 2_000 })).stdout
    const id = text?.trim()
    if (id && BOOT_ID.test(id)) return id
  } catch {
    /* no identity: the caller keeps to what it can prove without one */
  }
  return undefined
}

/**
 * An identity of this boot that setting the clock does not change, where the platform has one: the kernel's boot_id on
 * Linux, kern.bootsessionuuid on macOS. Read once; undefined elsewhere and when it cannot be read. Unlike `bootTime`,
 * two values that differ always mean two boots (or two kernels).
 */
export function bootId(): Promise<string | undefined> {
  bootIdRead ??= readBootId()
  return bootIdRead
}

async function readPidNamespace(): Promise<string | null | undefined> {
  if (process.platform !== 'linux') return null
  try {
    const link = await readlink('/proc/self/ns/pid')
    return link && link.length <= 64 ? link : undefined
  } catch {
    return undefined
  }
}

/**
 * The pid namespace this process is in, within which a pid names one process: the link of /proc/self/ns/pid on Linux.
 * `null` where pids are the machine's (no namespaces), undefined when Linux does not say. Read once.
 */
export function pidNamespace(): Promise<string | null | undefined> {
  pidNamespaceRead ??= readPidNamespace()
  return pidNamespaceRead
}
