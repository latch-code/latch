import { lstat, writeFile } from 'node:fs/promises'

/**
 * Writes a new file and rewrites it until its change time passes its birth time. Linux stamps inodes with a coarse
 * clock, so a file created and written within one tick has birth equal to ctime, which the tracker cannot tell apart
 * from a filesystem that substitutes ctime for a missing birth time and therefore never verifies as created.
 */
export async function writeNewFile(path: string, content: string): Promise<void> {
  await writeFile(path, content)
  for (let attempt = 0; attempt < 100; attempt++) {
    const info = await lstat(path, { bigint: true })
    if (info.ctimeNs > info.birthtimeNs) return
    await new Promise(resolve => setTimeout(resolve, 5))
    await writeFile(path, content)
  }
  throw new Error(`ctime never passed birth time for ${path}`)
}
