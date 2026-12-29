import { readdir, readFile } from 'node:fs/promises'
import { join, posix } from 'node:path'
import { parseAst } from 'vite'

/**
 * The words the product's interface never uses (`docs/DESIGN.md`). Scans what a person can read: string literals,
 * template text and JSX text, in the pages, the desktop app, the site and the relays' lock-screen alerts. Identifiers, comments, type positions, imports and log calls are not interface, and
 * documentation is for developers and keeps these words. Latin words match case-sensitively, so an identifier-like
 * string such as `host-desktop` is not a hit.
 */
const BANNED_ENGLISH_PHRASES = [
  'agent engine',
  'execution engine',
  'execution host',
  'execution computer',
  'permission ceiling',
  'data scope',
  'egress allowlist',
  'group chat',
] as const

/** Banned where they stand alone: with a Latin word before it, `Code` ends a tool's own name (「某某 Code 会话」). */
const BANNED_PATTERNS = [
  // 代码会话 is the one name of a session that works on code. The place is still named Code.
  { word: 'Code 会话', pattern: /(?<![A-Za-z] ?)Code ?会话/u },
] as const

export const BANNED_WORDS = [
  '引擎',
  '例行',
  '助手',
  '群聊',
  '回复者',
  '工作区',
  '启动目录',
  'Provider',
  'ACP',
  '执行端',
  'Host',
  '出站白名单',
  '权限上限',
  '数据范围',
  '运行 Latch 的电脑',
  // 聊天室 is the one name of a room with several Agents.
  '协作房间',
  '讨论室',
  '群文件',
  // 对话 is the one name of a session kept under an Agent; its main one is 主对话.
  '全部聊天',
  '主聊天',
  '未命名聊天',
  // 这台电脑 or 其他电脑; a handoff names 原来的电脑 and 接手的电脑.
  '工作电脑',
  '云电脑',
  '远端电脑',
  '远程电脑',
  '目标电脑',
  '执行电脑',
  // 需要你, or what for: 需要你审批, 需要你回答, 需要你确认.
  '等你处理',
  '待你处理',
  '等你点头',
  '等你决定',
  // 派活权限, 运行方式, 角色模板, 沟通风格 and 自动开始.
  '放手程度',
  '由谁运行',
  '场景模板',
  '常用角色',
  '人格设定',
  '叫醒',
] as const

/** A finding's `key` is the path of names around the text: `FIXED.enrollment-denied`, or `<file>` at no name. */
export interface GlossaryAllowance {
  file: string
  /** The key, or a key prefix ending in `.` or `-`. */
  key: string
  /** Only these words are allowed there; all of them when left out. */
  words?: readonly string[]
  /** When given, require this exact string content. */
  text?: string
  why: string
}

export interface GlossaryFinding {
  path: string
  line: number
  key: string
  word: string
  text: string
}

type Node = { type: string; start: number; [field: string]: unknown }

const isNode = (value: unknown): value is Node => typeof value === 'object' && value !== null && typeof (value as Node).type === 'string'
const TYPE_WRAPPERS = new Set(['TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression'])
const LOG_METHODS = new Set(['log', 'info', 'warn', 'error', 'debug'])

function isLogCall(node: Node): boolean {
  if (node.type !== 'CallExpression' || !isNode(node.callee) || node.callee.type !== 'MemberExpression') return false
  const { object, property } = node.callee
  return isNode(object) && object.name === 'console' && isNode(property) && LOG_METHODS.has(property.name as string)
}

/** The name a node gives what it holds: a declaration's, or a property's own (never read as text itself). */
function nameOf(node: Node): string | undefined {
  if ((node.type === 'VariableDeclarator' || node.type === 'FunctionDeclaration') && isNode(node.id))
    return node.id.name as string | undefined
  if (node.type === 'Property' && !node.computed && isNode(node.key)) {
    return node.key.type === 'Identifier' ? (node.key.name as string) : String(node.key.value)
  }
  return undefined
}

/** The readable text of one TypeScript or TSX file, each piece with the path of names around it. */
export function readableText(path: string, source: string): Array<{ key: string; line: number; text: string }> {
  const found: Array<{ key: string; line: number; text: string }> = []
  const add = (node: Node, names: readonly string[], text: string) => {
    found.push({ key: names.join('.') || '<file>', line: source.slice(0, node.start).split('\n').length, text })
  }
  const visit = (value: unknown, names: readonly string[]): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item, names)
      return
    }
    if (!isNode(value)) return
    if (TYPE_WRAPPERS.has(value.type)) {
      visit(value.expression, names)
      return
    }
    if (value.type.startsWith('TS') || value.type === 'ImportDeclaration' || value.type === 'ImportExpression' || isLogCall(value)) return
    if ((value.type === 'ExportNamedDeclaration' || value.type === 'ExportAllDeclaration') && value.source) return
    if (value.type === 'Literal' && typeof value.value === 'string') add(value, names, value.value)
    else if (value.type === 'JSXText' && (value.value as string).trim() !== '') add(value, names, (value.value as string).trim())
    else if (value.type === 'TemplateElement') add(value, names, (value.value as { raw: string }).raw)
    const name = nameOf(value)
    const inner = name === undefined ? names : [...names, name]
    for (const [field, child] of Object.entries(value)) {
      if (field === 'typeAnnotation' || field === 'returnType' || field === 'typeArguments' || field === 'typeParameters') continue
      if (value.type === 'Property' && field === 'key' && !value.computed) continue
      visit(child, inner)
    }
  }
  visit(parseAst(source, { lang: path.endsWith('x') ? 'tsx' : 'ts' }), [])
  return found
}

const allows = (allowance: GlossaryAllowance, path: string, key: string, word: string, text: string) =>
  allowance.file === path
  && (/[.-]$/u.test(allowance.key) ? key.startsWith(allowance.key) : key === allowance.key)
  && (allowance.words === undefined || allowance.words.includes(word))
  && (allowance.text === undefined || allowance.text === text)

export function scanGlossary(path: string, source: string, allowances: readonly GlossaryAllowance[] = []): GlossaryFinding[] {
  return readableText(path, source).flatMap(({ key, line, text }) =>
    [
      ...BANNED_WORDS.filter(word => text.includes(word)),
      ...BANNED_PATTERNS.filter(({ pattern }) => pattern.test(text)).map(({ word }) => word),
      ...BANNED_ENGLISH_PHRASES.filter(word => {
        return new RegExp('\\b' + word + '\\b', 'iu').test(text)
      }),
    ]
      .filter(word => !allowances.some(allowance => allows(allowance, path, key, word, text)))
      .map(word => ({
        path,
        line,
        key,
        word,
        text,
      })),
  )
}

/**
 * The directories the scan covers: every place whose text a person reads as Latch's own. `except` names the terms a
 * place may use because it explains or diagnoses the technology itself; the words for Agents, chats, rooms, computers
 * and what waits hold everywhere. The Host's messages also reach developers and are not scanned.
 */
export const GLOSSARY_SCOPE: readonly { directory: string; except?: readonly (typeof BANNED_WORDS)[number][]; why?: string }[] = [
  { directory: 'apps/web/src' },
  { directory: 'apps/desktop/src', except: ['Host'], why: 'Start, crash and SSH errors name the process that failed.' },
  { directory: 'apps/site/src', except: ['Host', 'ACP', '引擎'], why: 'The site introduces the architecture and its protocols.' },
  { directory: 'apps/relay/src' },
  { directory: 'apps/relay-edge/src' },
]

export const GLOSSARY_ALLOWANCES: readonly GlossaryAllowance[] = [
  {
    file: 'apps/web/src/agents/chat.ts',
    key: 'COPY.ask',
    words: ['助手'],
    text: '问助手',
    why: 'The generic ask action uses this exact label before the person chooses an Agent.',
  },
  {
    file: 'apps/desktop/src/ssh-control.cjs',
    key: 'classifySshExecFailure',
    words: ['等你处理'],
    text: '有完全访问会话正在运行或等你处理',
    why: 'Recognizes the message a Host prints; the person is shown other words.',
  },
]

async function sourcesUnder(root: string, directory: string): Promise<string[]> {
  let entries
  try {
    entries = await readdir(join(root, directory), { withFileTypes: true, recursive: true })
  } catch {
    // A listed directory may not exist yet.
    return []
  }
  return entries
    .filter(entry => entry.isFile() && /\.(?:tsx?|[cm]js)$/u.test(entry.name))
    .map(entry => posix.join(entry.parentPath.slice(root.length).replaceAll('\\', '/').replace(/^\//u, ''), entry.name))
}

/** Every banned word in the scope, as the test reports them. */
export async function scanRepository(root: string): Promise<GlossaryFinding[]> {
  const scanned = await Promise.all(
    GLOSSARY_SCOPE.map(async ({ directory, except = [] }) => {
      const paths = await sourcesUnder(root, directory)
      const findings = await Promise.all(
        paths.map(async path => scanGlossary(path, await readFile(join(root, path), 'utf8'), GLOSSARY_ALLOWANCES)),
      )
      return findings.flat().filter(({ word }) => !except.some(term => term === word))
    }),
  )
  return scanned.flat()
}
