import { z } from 'zod'
import { isFileMention, isFileReference, type FileMention } from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { ProtectedPaths, resolveRecorded, type FileRoot } from './files/resolve.ts'
import { isSecretDirectoryPath, searchFiles, type FileSearchOptions } from './files/search.ts'
export const fileMentionsSchema = z.array(z.custom<FileMention>(isFileReference)).max(32).optional()
export const projectSearchSchema = z.strictObject({
  q: z.string().max(512),
  harnessId: z.string().min(1).max(128),
  limit: z.number().int().min(1).max(100).default(100),
  directories: z.boolean().optional(),
})
export async function checkedFileMentions(
  refs: FileMention[] | undefined,
  roots: readonly FileRoot[],
  paths: readonly string[],
  home: string,
  /** Said instead when a file is simply not in these roots, where the caller knows why. */
  missing?: string,
  /** The caller has verified this exact home for the session that will receive the references. */
  managedHome?: { root: string; protectedAncestor: string },
  options?: { allowDirectories?: boolean },
): Promise<FileMention[]> {
  if (!refs?.length) return []
  const allowDirectories = options?.allowDirectories !== false
  if (refs.length > 32 || new Set(refs.map(ref => `${ref.root}\0${ref.path}`)).size !== refs.length)
    throw new AppError(400, 'file-reference-invalid', '每条消息最多引用 32 个不同文件或目录。')
  const guard = new ProtectedPaths(
      paths,
      managedHome && { root: managedHome.root, protectedPaths: paths.filter(path => path !== managedHome.protectedAncestor) },
    ),
    result: FileMention[] = []
  for (const ref of refs) {
    if (!(allowDirectories ? isFileReference(ref) : isFileMention(ref))) throw new AppError(400, 'file-reference-invalid', '文件引用无效。')
    const resolved = await resolveRecorded(ref.root, ref.path, { roots, protectedPaths: guard, home })
    if (resolved.status === 'missing' && missing) throw new AppError(403, 'file-reference-refused', missing)
    if (allowDirectories && ref.directory && resolved.status === 'folder') {
      if (!resolved.directory?.path || isSecretDirectoryPath(resolved.directory.path))
        throw new AppError(403, 'file-reference-refused', '引用目录已不存在、不在当前会话文件夹内，或可能包含密钥。请重新选择。')
      result.push({ root: resolved.directory.root, path: resolved.directory.path, directory: true })
      continue
    }
    if (ref.directory || resolved.status !== 'ok' || resolved.file.secret)
      throw new AppError(403, 'file-reference-refused', '引用文件已不存在、不在当前会话文件夹内，或可能包含密钥。请重新选择。')
    result.push({ root: resolved.file.rootId, path: resolved.file.relativePath })
  }
  return result
}
export async function searchProjectFiles(
  roots: readonly FileRoot[],
  paths: readonly string[],
  q: string,
  limit: number,
  cancelled: () => boolean,
  options?: FileSearchOptions,
) {
  const guard = new ProtectedPaths(paths),
    includeDirectories = options?.directories === true,
    result = await searchFiles(roots, guard, q, limit, cancelled, () => {}, options),
    files = []
  for (const item of result.files) {
    if (cancelled()) break
    const resolved = await resolveRecorded(item.root, item.path, { roots, protectedPaths: guard, home: '' })
    if (item.directory) {
      if (includeDirectories && resolved.status === 'folder' && resolved.directory?.path && !isSecretDirectoryPath(resolved.directory.path))
        files.push(item)
    } else if (resolved.status === 'ok' && !resolved.file.secret) files.push(item)
  }
  return { files, truncated: result.truncated }
}
