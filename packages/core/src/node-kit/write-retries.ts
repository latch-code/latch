/** A write that fails is tried again; who waits for it is told after the last of these attempts. */
export const WRITE_ATTEMPTS = 3

/** How long after the `failures`th failure in a row the next attempt comes. They go on, ever more rarely. */
export function writeRetryDelay(failures: number): number {
  return failures < WRITE_ATTEMPTS ? [250, 1_000][failures - 1]! : Math.min(15_000, 1_000 * 2 ** (failures - WRITE_ATTEMPTS))
}

/** What a person is told of an operation refused because its record could not be written. */
export function unsavedMessage(error: unknown): string {
  const full = error instanceof Error && 'code' in error && error.code === 'ENOSPC'
  return full ? '磁盘已满，没能保存。请腾出空间后重试。' : '没能保存，请检查数据目录所在的磁盘后重试。'
}
