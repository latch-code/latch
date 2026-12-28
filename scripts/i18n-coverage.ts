import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join, posix } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseAst } from 'vite'

const SCOPE = ['apps/web/src', 'packages/ui/src', 'apps/desktop/src'] as const
const SOURCE = /\.(?:[cm]?[jt]s|[jt]sx)$/u
const DECLARATION = /\.d\.[cm]?ts$/u
const HAN = /\p{Script=Han}/u
const LATIN = /[A-Za-z]/u
const PAIRED_TOOL_TITLES = 'apps/web/src/conversation/toolTitles.ts'
const PAIRED_PLUGIN_COPY = 'apps/web/src/settings/PluginDetailView.tsx'

const ALLOWANCES = [
  {
    path: 'apps/web/src/core/contentHash.ts',
    text: /^\n…（内容过长，已截断）$/u,
    reason: 'Recognizes the suffix ACP appends to a clipped diff side.',
  },
  {
    path: 'apps/web/src/core/contentHash.ts',
    text: /^新内容哈希$/u,
    reason: 'Names a line shared with the signed confirmation preview.',
  },
  {
    path: 'apps/web/src/panel/changes/model.ts',
    text: /^分离于$/u,
    reason: 'Recognizes the Host label for a detached HEAD.',
  },
  {
    path: 'apps/web/src/core/agentCreation.ts',
    text: /^无法读取$/u,
    reason: 'The request ID sentinel used when local creation state cannot be read.',
  },
  {
    path: 'apps/web/src/core/enrollment.ts',
    text: /^(浏览器|Mac 上的 Latch| 上的 )$/u,
    reason: 'Default enrollment names passed to the Host and shown on the signed confirmation.',
  },
  {
    path: 'apps/web/src/core/sessionDrafts.ts',
    text: /^（引用时文件：$/u,
    reason: 'Recognizes an embedded reference in draft text.',
  },
  {
    path: 'apps/web/src/forkChoice.ts',
    text: /^请接着这个会话继续。$/u,
    reason: 'The model receives this default continuation prompt verbatim.',
  },
  {
    path: 'apps/desktop/src/computers.cjs',
    text: /^这台 Mac$/u,
    reason: 'Fallback for the local computer DTO. The client labels it by the local flag.',
  },
  {
    path: 'apps/desktop/src/main.cjs',
    text: /^无法创建命令行链接，请检查 ~\/\.local\/bin 的权限。$/u,
    reason: 'The shell response keeps its source wording. Settings select language by the CLI link failure code.',
  },
  {
    path: 'apps/desktop/src/proxy.cjs',
    text: /^（位置参数）$/u,
    reason: 'The rejected positional argument label used in startup diagnostics.',
  },
]

/** Exact fragments in stored references, tool reports, and model input. New UI text in these files is still checked. */
const SOURCE_FRAGMENTS: Readonly<Record<string, { reason: string; values: readonly string[] }>> = {
  'apps/web/src/agents/templates.ts': {
    reason: 'The coordinator request as earlier versions sent it. An unconfirmed one is repeated word for word.',
    values: [
      '研发统筹',
      '统筹项目进展、拆解需求、派发独立工作树代码会话并整理交付草稿',
      '你是用户的个人研发统筹，负责站在所有代码会话之上协调任务，而不是替用户默默做决定。',
      '1. 收到需求后先明确目标、范围与约束，有歧义先给出 2-3 个清晰选项请用户确认。',
      '2. 涉及仓库改动时，单任务用 start_code_session 派发独立工作树代码会话；多角色协作优先用 list_team_presets 查看并按 start_team_preset 派发团队编制；需要跟进已派出会话时用 continue_code_session 追问，并在结果交回后核对改动与交付草稿。',
      '3. 汇报保持精炼：先给结论和需要用户拍板的事项，再列进展与链接；不要声称已合并或关闭 PR。',
      '4. 发现用户的长期偏好或项目约定时，用记忆提议请用户确认保存。',
    ],
  },
  'apps/web/src/agents/opening.ts': {
    reason: 'These are the canonical prompts inserted into the Agent chat draft.',
    values: [
      '」上次运行得怎么样？结果在哪？',
      '」每次会做什么？',
      '每个工作日早上 9 点，帮我',
      '看看「',
      '」里有什么，挑要紧的说。',
      '你的文件夹里现在有什么？列给我看。',
      '帮我跑一下 ',
      '记住：',
      '你能帮我做什么？举三个例子。',
      '你在这台电脑上能用哪些文件和工具？',
    ],
  },
  'apps/web/src/agents/scheduleModel.ts': {
    reason: 'Carries the original quotation and truncation markers into a new conversation.',
    values: ['…（已截断）', '文件：', '上次成果「'],
  },
  'apps/web/src/plugin-pages/AppFrame.tsx': {
    reason: 'Stable frame diagnostics recorded by the Host; presentation uses a separate phase.',
    values: [
      '页面 15 秒内没有显示',
      '页面框 15 秒内没有就绪',
      '页面框离开了运行环境',
      '页面代码超过 2 MiB',
      '页面代码取不到',
      '页面发来无法识别的消息',
      '页面消息无法读取',
    ],
  },
  'apps/web/src/plugin-pages/usePluginPageLifecycle.ts': {
    reason: 'These two prefixes annotate raw plugin diagnostics that are sent to the Host.',
    values: ['数据更新失败：', '新版本没有打开，回到上一个版本：'],
  },
  'apps/web/src/composer/quotedExcerpt.ts': {
    reason: 'These headings identify quoted work items in editable draft text.',
    values: ['交回结果：', '待办回复：', '旁支回答：'],
  },
  'apps/web/src/composer/referenceExcerpts.ts': {
    reason: 'These labels and markers delimit browser and session evidence inserted into a draft.',
    values: ['> 上次成果「', '[引用 ', '（页面提供的内容）', '浏览器控制台 · ', '浏览器网络 · ', '元素 · ', '页面区域 · '],
  },
  'apps/web/src/composer/terminalExcerpt.ts': {
    reason: 'This prefix labels terminal evidence inserted into a draft.',
    values: ['终端 '],
  },
  'apps/web/src/conversation/replyQuote.ts': {
    reason: 'This stable marker identifies a reply quote in message text.',
    values: ['[引用回复 '],
  },
  'apps/web/src/core/sessionDrafts.ts': {
    reason: 'This marker identifies an Agent answer in a saved draft.',
    values: ['我的 Agent 回答：'],
  },
  'apps/web/src/handoffs/CloudHandoffDialog.tsx': {
    reason: 'These labels form the task brief sent to a destination computer.',
    values: [
      '任务主题：',
      '来源项目：',
      '（本机参考分支：',
      '，不会自动同步未提交改动）',
      '最近目标：',
      '当前最新进展：',
      '请基于上述上下文继续推进并在完成后汇报关键改动与验证结果。',
    ],
  },
  'apps/web/src/onboarding/OnboardingFlow.tsx': {
    reason: '简体中文 is the language name in its own language, not translated UI copy.',
    values: ['简体中文'],
  },
  'apps/web/src/plugin-pages/parentBridge.ts': {
    reason: 'Sent only as a diagnostic; the plugin receives the original error code.',
    values: ['需要你处理的会话请从列表打开'],
  },
  'apps/web/src/plugin-pages/previewBridge.ts': {
    reason: 'Fixed fictional sessions returned by the page preview bridge in place of user records.',
    values: ['整理发布说明', '示例项目', '修复登录页的报错', '检查依赖更新', '另一个项目'],
  },
  'apps/web/src/settings/NewAppCard.tsx': {
    reason: 'The generated app instructions and build diagnostics go to the model as a draft.',
    values: [
      'Latch 构建 latch-app/ 没通过（',
      ' 条）。请按下面的诊断修改，只改 latch-app/ 里的文件：\n\n```\n',
      '\n…另有 ',
      ' 条',
      '做一个页面：',
      '\n\n按 latch-app/README.md 写这个 Latch 应用，只改 latch-app/ 里的文件。',
    ],
  },
  'apps/web/src/components/ClientPluginPanel.tsx': {
    reason: 'The plugin receives this fixed API error after its panel closes.',
    values: ['面板已关闭。'],
  },
  'apps/web/src/components/InlineConfirm.tsx': {
    reason: 'Matches the signed server-authorization preview label.',
    values: ['授权服务器'],
  },
  'apps/web/src/components/SubagentRow.tsx': {
    reason: 'Recognizes the original unnamed-subagent placeholder before selecting display copy.',
    values: ['子 Agent'],
  },
  'apps/web/src/components/Transcript.tsx': {
    reason: 'The model receives this continuation instruction verbatim.',
    values: ['请接着这个会话继续。'],
  },
  'apps/web/src/composer/ApprovalDrawer.tsx': {
    reason: 'Recognizes existing tool headings and a Harness plan prefix.',
    values: ['写入 ', '写入文件 ', '计划：', '该工具可能修改项目文件或产生外部副作用，需要你确认本次操作。', '拒绝', '写入文件'],
  },
  'apps/web/src/composer/slash-match.ts': {
    reason: 'These are pinyin sorting anchors for the Chinese slash index.',
    values: [
      '阿',
      '八',
      '嚓',
      '哒',
      '妸',
      '发',
      '旮',
      '哈',
      '讥',
      '咔',
      '垃',
      '妈',
      '拿',
      '噢',
      '啪',
      '期',
      '然',
      '撒',
      '塌',
      '挖',
      '昔',
      '压',
      '匝',
    ],
  },
  'apps/web/src/panel/browser/BrowserPanel.tsx': {
    reason: 'Generated screenshot filenames are preserved in the draft.',
    values: ['元素', '截图'],
  },
  'apps/web/src/panel/browser/model.ts': {
    reason: 'These markers belong to the page evidence inserted into a draft.',
    values: [
      '[已隐藏]',
      '（页面提供的内容）',
      '浏览器控制台',
      '浏览器网络',
      '页面：',
      '选择器：',
      '标签：',
      '文字：',
      '尺寸：',
      '元素 · ',
      '布局：',
      '盒模型：',
      '外观：',
      '源码：',
      '类名：',
      '属性：',
      '文字：[敏感字段已省略]',
      '结构：',
      '区域：',
      '（位置 ',
      '区域内元素：',
      '页面区域 · ',
      '（页面提供的内容）\n\n```text\n',
    ],
  },
  'apps/web/src/panel/delivery/model.ts': {
    reason: 'These terms are written to an editable, model-bound Git draft.',
    values: [
      '合并',
      '变基',
      '拣选',
      '还原',
      '，退出码 ',
      '推送前的钩子 ',
      ' 没通过',
      '，没有推送：',
      '提交钩子 ',
      '，没有生成提交：',
      '行内评论',
      '审阅',
      '评论',
      '批准',
      '要求修改',
      '已撤销的审阅',
      ' 的检查 ',
      ' 失败',
      '（没有正文）',
      '\n（还有 ',
      ' 个没有列出）',
      '仓库正在',
      '，这些文件有冲突：\n\n',
      '\n\n请解决这些冲突，保留两边需要的改动；解决后暂存这些文件并完成这次',
      '），再告诉我结果。不要中止，也不要强制推送。',
      '分支 ',
      ' 与上游 ',
      ' 已分叉：这里有 ',
      ' 个上游没有的提交，上游有 ',
      ' 个这里没有的提交。请把上游的提交整合进来，用合并还是变基先问我；有冲突就解决。不要强制推送。',
    ],
  },
  'apps/web/src/panel/device/annotate.ts': {
    reason: 'Generated attachment filenames are part of existing references.',
    values: ['-标注.'],
  },
  'apps/web/src/panel/terminal/TerminalPanel.tsx': {
    reason: 'Identifies a terminal excerpt inserted into a draft.',
    values: ['终端 '],
  },
  'apps/web/src/panel/terminal/model.ts': {
    reason: 'Marks earlier output omitted from a quoted terminal transcript.',
    values: ['（较早的输出未包含）'],
  },
  'apps/web/src/preview/csv.ts': {
    reason: 'The canonical sheet name remains stable in quotes and copied text.',
    values: ['表格'],
  },
  'apps/web/src/preview/office-frame.ts': {
    reason: 'Notes extraction keeps its canonical marker when the visible controls change language.',
    values: ['备注'],
  },
  'apps/web/src/preview/quote.ts': {
    reason: 'The draft carries these stable file and document reference markers.',
    values: ['选中内容', '第 ', ' 页', '[引用 ', '时间未知', '\n（引用时文件：', ' bytes，更新于 '],
  },
  'apps/web/src/preview/xlsx.ts': {
    reason: 'The display maps these original sheet and cell values separately from quotes.',
    values: ['工作表 ', '无缓存值'],
  },
  'apps/web/src/agents/rooms/AgentRoomDrawer.tsx': {
    reason: 'These exact prefixes identify Host-provided room prompt formats; fallback speaker and body text remain covered.',
    values: ['[来自本机聊天室「', '[协作房间「', '\n\n最新消息：\n', '你正在协作房间', '房间「', '[系统]'],
  },
  'apps/desktop/src/ssh-computers.cjs': {
    reason: 'This phrase is a remote shell status matcher, not text shown to the user.',
    values: [' grep -q "完全访问会话" "$d/e" && exit 8;'],
  },
}

const SOURCE_SYMBOLS: Readonly<Record<string, readonly string[]>> = {
  // Browser-provider results are serialized for the Agent. Its separate activity copy is translated.
  'apps/desktop/src/browser-agent.cjs': ['agentWorld', 'targetName', 'note', 'TOOLS'],
  // These are codes' raw diagnostics. Electron sends the same source text and the Web layer reads the code.
  'apps/desktop/src/computers.cjs': ['nameFromOrigin', 'READ_ONLY', 'add'],
  'apps/desktop/src/credentials.cjs': ['NO_SECURE_STORAGE'],
  'apps/desktop/src/folders.cjs': ['UNPRINTABLE_MESSAGE', 'INVALID_MESSAGE'],
  'apps/desktop/src/host.cjs': ['inspectHostState'],
  'apps/desktop/src/lifecycle.cjs': ['exitCause'],
  'apps/desktop/src/linux-host.cjs': ['messages'],
  'apps/desktop/src/main.cjs': ['deviceNameHere'],
  'apps/desktop/src/proxy.cjs': ['NOT_ENROLLED', 'HOST_UNAVAILABLE', 'LINK_MANAGED', 'COPY_FAILED'],
  'apps/desktop/src/remote-proxy.cjs': ['REMOTE_MANAGED', 'STATE_MESSAGES', 'STATE_UNAVAILABLE', 'API_MISMATCH'],
  'apps/desktop/src/ssh-computers.cjs': ['FAILURES'],
  'apps/desktop/src/ssh-control.cjs': ['classifySshExecFailure'],
  'apps/web/src/agents/rooms/roomsModel.ts': ['splitRoomMentions'],
  'apps/web/src/composer/dispatchDraft.ts': ['templates', 'mayHaveDispatch', 'dispatchAt'],
  'apps/web/src/conversation/sessionReviewModel.ts': ['SEVERITY_WORDS', 'formatFindingsForDraft'],
  'apps/web/src/newSession/StartComputer.tsx': ['UNNAMED_LOCAL'],
}
const DESKTOP_WIRE_CALLS = new Set(['Error', 'ProxyError', 'RemoteError', 'SshError', 'errorResponse', 'refusal'])
const SCREENSHOT_NAME_FILE = 'apps/web/src/panel/browser/BrowserPanel.tsx'

const LOG_METHODS = new Set(['log', 'info', 'warn', 'error', 'debug'])
const TYPE_WRAPPERS = new Set(['TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression'])

type Node = { type: string; start: number; [field: string]: unknown }
const isNode = (value: unknown): value is Node => typeof value === 'object' && value !== null && typeof (value as Node).type === 'string'

function isLogCall(node: Node): boolean {
  if (node.type !== 'CallExpression' || !isNode(node.callee) || node.callee.type !== 'MemberExpression') return false
  const { object, property } = node.callee
  if (!isNode(object) || object.name !== 'console' || !isNode(property)) return false
  const method = node.callee.computed ? property.value : property.name
  return typeof method === 'string' && LOG_METHODS.has(method)
}

function keyOf(node: Node): unknown {
  const key = node.key
  return isNode(key) ? (key.name ?? key.value) : undefined
}

function isPairedToolTitle(path: string, node: Node): boolean {
  if (path !== PAIRED_TOOL_TITLES || node.type !== 'ArrayExpression' || !Array.isArray(node.elements) || node.elements.length !== 2)
    return false
  const [recorded, english] = node.elements
  return (
    isNode(recorded)
    && recorded.type === 'Literal'
    && typeof recorded.value === 'string'
    && HAN.test(recorded.value)
    && isNode(english)
    && english.type === 'Literal'
    && typeof english.value === 'string'
    && LATIN.test(english.value)
    && !HAN.test(english.value)
  )
}

function objectString(node: Node, name: string): string | undefined {
  if (node.type !== 'ObjectExpression' || !Array.isArray(node.properties)) return undefined
  const property = node.properties.find(item => isNode(item) && keyOf(item) === name)
  if (!isNode(property) || !isNode(property.value) || property.value.type !== 'Literal' || typeof property.value.value !== 'string')
    return undefined
  return property.value.value
}

function isPairedPluginCopy(path: string, node: Node): boolean {
  if (path !== PAIRED_PLUGIN_COPY || node.type !== 'ObjectExpression') return false
  const name = objectString(node, 'name')
  const englishName = objectString(node, 'englishName')
  const description = objectString(node, 'description')
  const englishDescription = objectString(node, 'englishDescription')
  return Boolean(
    name
    && HAN.test(name)
    && englishName
    && LATIN.test(englishName)
    && !HAN.test(englishName)
    && description
    && HAN.test(description)
    && englishDescription
    && LATIN.test(englishDescription)
    && !HAN.test(englishDescription),
  )
}

function stringTexts(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(stringTexts)
  if (!isNode(value)) return []
  if (value.type === 'Literal' && typeof value.value === 'string') return [value.value]
  if (value.type === 'JSXText' && typeof value.value === 'string') return [value.value]
  if (value.type === 'TemplateLiteral' && Array.isArray(value.quasis)) return value.quasis.flatMap(stringTexts)
  if (value.type === 'TemplateElement') {
    const templateValue = value.value as { cooked?: unknown; raw?: unknown }
    const cooked = templateValue.cooked
    const raw = templateValue.raw
    return [typeof cooked === 'string' ? cooked : typeof raw === 'string' ? raw : '']
  }
  return Object.entries(value)
    .filter(([key]) => !['type', 'start', 'end', 'loc', 'range'].includes(key))
    .flatMap(([, child]) => stringTexts(child))
}

type LocalizedLabel = { text: string; dynamic: boolean }

function localizedLabels(value: unknown): LocalizedLabel[] | undefined {
  if (Array.isArray(value)) {
    const elements = value.map(localizedLabels)
    return elements.some(element => element === undefined) ? undefined : elements.flatMap(element => element ?? [])
  }
  if (!isNode(value)) return undefined
  if (TYPE_WRAPPERS.has(value.type)) return localizedLabels(value.expression)
  if (value.type === 'Literal' && typeof value.value === 'string') return [{ text: value.value, dynamic: false }]
  if (value.type === 'TemplateLiteral' && Array.isArray(value.quasis)) {
    return [
      {
        text: stringTexts(value).join(''),
        dynamic: Array.isArray(value.expressions) && value.expressions.length > 0,
      },
    ]
  }
  if (value.type === 'ArrayExpression' && Array.isArray(value.elements)) return localizedLabels(value.elements)
  return undefined
}

function isLocalizedConditional(node: Node, source: string): boolean {
  if (node.type !== 'ConditionalExpression' || !isNode(node.test) || typeof node.test.end !== 'number') return false
  const test = source.slice(node.test.start, node.test.end)
  if (!/\b(?:english|isEnglish|currentLocale|locale|zh)\b/u.test(test)) return false
  const consequent = localizedLabels(node.consequent)
  const alternate = localizedLabels(node.alternate)
  if (consequent === undefined || alternate === undefined) return false
  if (consequent.length === 0 || alternate.length === 0 || consequent.length !== alternate.length) return false
  const consequentHasHan = consequent.some(label => HAN.test(label.text))
  const alternateHasHan = alternate.some(label => HAN.test(label.text))
  if (consequentHasHan === alternateHasHan) return false
  const nonHanBranch = consequentHasHan ? alternate : consequent
  const hanBranch = consequentHasHan ? consequent : alternate
  return hanBranch.every((label, index) => {
    if (!HAN.test(label.text)) return true
    const counterpart = nonHanBranch[index]
    if (counterpart === undefined) return false
    return counterpart.dynamic || Boolean(counterpart.text.trim())
  })
}

function isScreenshotNameCall(path: string, node: Node): boolean {
  return path === SCREENSHOT_NAME_FILE && node.type === 'CallExpression' && isNode(node.callee) && node.callee.name === 'imageName'
}

function isSourceText(path: string, node: Node): boolean {
  const callee = isNode(node.callee) ? node.callee.name : undefined
  const declaration = node.type === 'FunctionDeclaration' || node.type === 'VariableDeclarator' ? node.id : undefined
  if (isNode(declaration) && typeof declaration.name === 'string' && (SOURCE_SYMBOLS[path]?.includes(declaration.name) ?? false))
    return true
  if (!path.startsWith('apps/desktop/src/')) return false
  if (node.type === 'CallExpression' && callee === 'log') return true
  if (node.type === 'CallExpression' && callee === 'fatal' && path === 'apps/desktop/src/main.cjs') return true
  if ((node.type === 'CallExpression' || node.type === 'NewExpression') && typeof callee === 'string' && DESKTOP_WIRE_CALLS.has(callee))
    return true
  return false
}

function wireMessage(node: Node, property: unknown): boolean {
  return (
    node.type === 'ObjectExpression'
    && isNode(property)
    && keyOf(property) === 'message'
    && Array.isArray(node.properties)
    && node.properties.some(item => isNode(item) && keyOf(item) === 'error')
  )
}

/** Finds Chinese string, template and JSX text outside the bilingual copy tables. */
export function pendingText(path: string, source: string): Array<{ line: number; text: string }> {
  const found: Array<{ line: number; text: string }> = []

  const add = (node: Node, text: string) => {
    if (
      !HAN.test(text)
      || SOURCE_FRAGMENTS[path]?.values.includes(text)
      || ALLOWANCES.some(allowance => allowance.path === path && allowance.text.test(text))
    )
      return
    found.push({ line: source.slice(0, node.start).split('\n').length, text })
  }

  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const node of value) visit(node)
      return
    }
    if (!isNode(value)) return
    if (TYPE_WRAPPERS.has(value.type)) {
      visit(value.expression)
      return
    }
    if (value.type.startsWith('TS') || value.type === 'ImportDeclaration' || value.type === 'ImportExpression') return
    if ((value.type === 'ExportNamedDeclaration' || value.type === 'ExportAllDeclaration') && value.source) return
    if (
      isPairedToolTitle(path, value)
      || isPairedPluginCopy(path, value)
      || isLocalizedConditional(value, source)
      || isScreenshotNameCall(path, value)
    )
      return
    if (
      isSourceText(path, value)
      || isLogCall(value)
      || (value.type === 'CallExpression' && isNode(value.callee) && value.callee.name === 'defineCopy')
    )
      return

    if (value.type === 'Literal' && typeof value.value === 'string') add(value, value.value)
    else if (value.type === 'JSXText') add(value, value.value as string)
    else if (value.type === 'TemplateElement') {
      const { cooked, raw } = value.value as { cooked: string | null; raw: string }
      add(value, cooked ?? raw)
    }

    for (const [field, child] of Object.entries(value)) {
      if (field === 'typeAnnotation' || field === 'returnType' || field === 'typeArguments' || field === 'typeParameters') continue
      if (value.type === 'Property' && field === 'key' && !value.computed) continue
      if (field === 'properties' && path.startsWith('apps/desktop/src/') && Array.isArray(child)) {
        for (const property of child) if (!wireMessage(value, property)) visit(property)
        continue
      }
      visit(child)
    }
  }

  visit(parseAst(source, { lang: path.endsWith('x') ? 'tsx' : 'ts' }))
  return found
}

async function sourcesUnder(root: string, directory: string): Promise<string[]> {
  const files: string[] = []
  for (const entry of await readdir(join(root, directory), { withFileTypes: true })) {
    const path = posix.join(directory, entry.name)
    if (entry.isDirectory() && !entry.name.startsWith('.runtime')) files.push(...(await sourcesUnder(root, path)))
    else if (entry.isFile() && SOURCE.test(entry.name) && !DECLARATION.test(entry.name)) files.push(path)
  }
  return files
}

export async function scanPending(root: string): Promise<Record<string, number>> {
  const counts: Record<string, number> = {}
  for (const directory of SCOPE) {
    for (const path of (await sourcesUnder(root, directory)).sort()) {
      const count = pendingText(path, await readFile(join(root, path), 'utf8')).length
      if (count > 0) counts[path] = count
    }
  }
  return counts
}

type Counts = Readonly<Record<string, number>>
type Change = { path: string; previous: number; current: number }

/** Counts can go down per file. A reduction elsewhere cannot pay for new pending copy. */
export function comparePending(previous: Counts, current: Counts): { increased: Change[]; reduced: Change[] } {
  const increased: Change[] = []
  const reduced: Change[] = []
  const paths = new Set([...Object.keys(previous), ...Object.keys(current)])
  for (const path of [...paths].sort()) {
    const before = Object.hasOwn(previous, path) ? previous[path]! : 0
    const after = Object.hasOwn(current, path) ? current[path]! : 0
    if (after > before) increased.push({ path, previous: before, current: after })
    else if (after < before) reduced.push({ path, previous: before, current: after })
  }
  return { increased, reduced }
}

async function check(root: string, args: readonly string[]): Promise<boolean> {
  const path = join(root, 'scripts/i18n-pending.json')
  const counts = await scanPending(root)
  const json = JSON.stringify(counts, null, 2) + '\n'
  if (args.includes('--report')) {
    process.stdout.write(json)
    return true
  }
  if (args.includes('--init')) {
    await writeFile(path, json, { flag: 'wx' })
    return true
  }

  const previous = JSON.parse(await readFile(path, 'utf8')) as Counts
  const { increased, reduced } = comparePending(previous, counts)
  for (const { path, previous, current } of increased) console.error(`${path}: ${previous} → ${current} 处待迁移文案`)
  if (increased.length > 0) return false
  if (args.includes('--write')) {
    await writeFile(path, json)
    return true
  }
  if (reduced.length === 0) return true
  console.error('待迁移文案已减少。请运行 pnpm i18n:coverage -- --write 更新名单。')
  return false
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (!(await check(fileURLToPath(new URL('..', import.meta.url)), process.argv.slice(2)))) process.exitCode = 1
}
