import { lstat, readFile, readdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { AppError } from '@latch-code/sdk'
import { externalLimit, PAGE_DIR, PAGE_ENTRIES, PAGE_FILE, safeSourcePath, type ExternalPluginFiles } from './plugin-external-files.ts'
import { readPluginRoot } from './plugin-external-reader.ts'

const linked = () => new AppError(400, 'plugin-project-link', '插件工程里声明的文件不能是符号链接或硬链接。')

/**
 * An author's package directory as a file tree for the Host's own reader. It applies none of the rules: the paths,
 * file kinds and sizes, the secret scan, the manifest schema and the bundle check are `readPluginRoot`'s, the same as
 * 「添加插件」 on a local folder. Where the directory is on disk is not checked: that rule is about what a Host may read.
 */
function projectFiles(root: string): ExternalPluginFiles {
  return {
    async read(path, limit) {
      let current = root
      const parts = path.split('/')
      for (const [index, part] of parts.entries()) {
        current = join(current, part)
        const info = await lstat(current).catch((cause: unknown) => {
          if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return undefined
          throw cause
        })
        if (!info) return undefined
        if (info.isSymbolicLink()) throw linked()
        if (index < parts.length - 1 ? !info.isDirectory() : !info.isFile() || info.nlink !== 1) throw linked()
        if (index === parts.length - 1 && info.size > limit) throw externalLimit()
      }
      const bytes = await readFile(current)
      if (bytes.length > limit) throw externalLimit()
      return bytes
    },
    /** A page project's sources, chosen as a local folder's are: the page file kinds under `src/`, links refused. */
    async pageFiles() {
      const paths: string[] = []
      let visited = 0
      const walk = async (prefix: string) => {
        const directory = join(root, ...prefix.split('/'))
        const info = await lstat(directory).catch(() => undefined)
        if (!info) return
        if (!info.isDirectory()) throw linked()
        for (const entry of await readdir(directory, { withFileTypes: true })) {
          if (++visited > PAGE_ENTRIES) throw externalLimit()
          const file = `${prefix}/${entry.name}`
          if (!safeSourcePath(file)) continue
          if (entry.isSymbolicLink()) throw linked()
          if (entry.isDirectory()) await walk(file)
          else if (entry.isFile() && PAGE_FILE.test(entry.name)) paths.push(file)
        }
      }
      await walk(PAGE_DIR)
      return paths
    },
  }
}

/** The bundle that adding this folder in Latch, then 导出, gives: `{ manifest, files }`, its revision and execution hash. */
export async function readPluginProject(directory: string): ReturnType<typeof readPluginRoot> {
  const root = await realpath(directory)
  if (!(await lstat(root)).isDirectory()) throw new AppError(400, 'plugin-project-folder', '插件工程必须是一个文件夹。')
  return readPluginRoot(projectFiles(root))
}
