import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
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
