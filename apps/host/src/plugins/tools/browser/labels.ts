import { browserBatch } from './batch.ts'
import type { BrowserTool } from './index.ts'

/** At most this many tabs, and references per tab, are remembered for labels. */
const TABS = 64
const REFS = 2_000
const NAME = 40

interface Seen {
  /** `localhost:5173`, from the last address a result named. */
  host?: string
  /** Element references to the name the page gave them, from the last read or find. */
  refs: Map<string, string>
}

const clip = (text: string) => (text.length > NAME ? `${text.slice(0, NAME - 1)}…` : text)

function hostOf(url: string): string | undefined {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.host : undefined
  } catch {
    return undefined
  }
}

function rememberHost(seen: Seen, url: string): void {
  const host = hostOf(url)
  if (!host) return
  if (seen.host && seen.host !== host) seen.refs.clear()
  seen.host = host
}

/** `button "保存设置" [e1]` → e1 is 「"保存设置"」; an element with no name goes by its role. */
function refLine(line: string): [string, string] | undefined {
  // Use only the reference suffix, never an identifier embedded in a page's quoted name.
  const suffix = /\s\[(e\d{1,6})\](?: hint=("(?:[^"\\]|\\.)*"))?$/u.exec(line)
  if (!suffix) return undefined
  const ref = suffix[1]
  if (!ref) return undefined
  const body = line.slice(0, suffix.index).replace(/^\s*-\s*/u, '')
  const name = /^[a-z]+ "((?:[^"\\]|\\.){1,200})"/u.exec(body)?.[1]
  const role = /^[a-z]+/u.exec(body)?.[0]
  const words = name ? `"${clip(name)}"` : role
  const hint = suffix[2]?.slice(1, -1)
  return words ? [ref, hint ? `${words}（"${clip(hint)}"）` : words] : undefined
}

/**
 * What the Host's own results said of each tab: where it is and what its element references name. Only for labels on an
 * approval card, never for deciding anything; the page's words are shown as the page's (quoted, cut short).
 */
export class BrowserLabels {
  private readonly tabs = new Map<string, Seen>()

  private tab(tabId: string): Seen {
    let seen = this.tabs.get(tabId)
    if (!seen) {
      seen = { refs: new Map() }
      this.tabs.set(tabId, seen)
      if (this.tabs.size > TABS) this.tabs.delete(this.tabs.keys().next().value!)
    }
    return seen
  }

  /** Learns from a call that succeeded: its arguments and the text main answered with. */
  learn(tool: BrowserTool, args: Record<string, unknown>, text: string): void {
    const tabId = typeof args.tabId === 'string' ? args.tabId : undefined
    if (tool === 'browser_open') {
      const opened = /^已在 (brw_[A-Za-z0-9_-]{22})\s*打开\s*(https?:\/\/[^：\s]+)/u.exec(text)
      if (opened) {
        const seen = this.tab(opened[1]!)
        seen.host = hostOf(opened[2]!) ?? seen.host
        seen.refs.clear()
      }
      return
    }
    if (tool === 'browser_tabs') {
      for (const line of text.split('\n')) {
        const listed = /^- (brw_[A-Za-z0-9_-]{22})\s+(?:"(?:[^"\\]|\\.)*"\s+)?(https?:\/\/\S+)/u.exec(line)
        if (listed) rememberHost(this.tab(listed[1]!), listed[2]!)
      }
      return
    }
    if (!tabId) return
    if (tool === 'browser_close') {
      this.tabs.delete(tabId)
      return
    }
    const seen = this.tab(tabId)
    if (tool === 'browser_navigate') {
      seen.refs.clear()
      const final = /^现在在 (https?:\/\/[^\s：]+)/u.exec(text)?.[1]
      if (final) rememberHost(seen, final)
      else if (typeof args.url === 'string') rememberHost(seen, args.url)
    }
    if (tool === 'browser_read') seen.refs.clear()
    const remember = (line: string) => {
      const found = refLine(line)
      if (!found) return
      seen.refs.delete(found[0])
      seen.refs.set(found[0], found[1])
      if (seen.refs.size > REFS) seen.refs.delete(seen.refs.keys().next().value!)
    }
    // Only the isolated world's structured delta may name new controls after a write. Ignore truncated
    // batch output, free text, console entries and URLs that merely resemble references.
    const tree = tool === 'browser_read' || (tool === 'browser_screenshot' && args.annotate === true)
    const observed = ['browser_click', 'browser_select', 'browser_type', 'browser_navigate', 'browser_batch'].includes(tool)
    if (!tree && !observed && tool !== 'browser_find') return
    for (const line of text.split('\n')) {
      if (tree && line.startsWith('页面：')) {
        const page = /^页面："(?:[^"\\]|\\.)*"\s(https?:\/\/\S+)$/u.exec(line)?.[1]
        if (page) rememberHost(seen, page)
      } else if ((tree || tool === 'browser_find') && /^\s*- /u.test(line)) {
        remember(line)
      } else if (observed && line.startsWith('[effects] ')) {
        try {
          const effects = JSON.parse(line.slice('[effects] '.length)) as { origin?: unknown; delta?: unknown }
          if (typeof effects?.origin === 'string') rememberHost(seen, effects.origin)
          if (Array.isArray(effects?.delta)) {
            for (const item of effects.delta.slice(0, 12)) {
              if (typeof item === 'string' && /^[ \t]*- [^\n\r]+$/u.test(item)) remember(item)
            }
          }
        } catch {
          // A batch may end at the per-step output limit.
        }
      }
    }
  }

  /** The approval card's short label for a call that acts, or undefined when there is nothing better than its title. */
  summary(tool: BrowserTool, args: Record<string, unknown>): string | undefined {
    const seen = typeof args.tabId === 'string' ? this.tabs.get(args.tabId) : undefined
    const where = seen?.host ? `在 ${seen.host} ` : ''
    const element = typeof args.ref === 'string' ? (seen?.refs.get(args.ref) ?? args.ref) : undefined
    switch (tool) {
      case 'browser_batch': {
        const parsed = browserBatch.safeParse(args)
        if (!parsed.success) return undefined
        const items: string[] = []
        for (const step of parsed.data.steps) {
          const item = this.summary(`browser_${step.action}`, { ...step, tabId: parsed.data.tabId })
          if (!item) return undefined
          items.push(item)
        }
        return items.join(' → ')
      }
      case 'browser_scroll': {
        if (element) return `${where}滚动到 ${element}`
        const direction = { left: '左', right: '右', up: '上', down: '下' }[String(args.direction)]
        return direction ? `${where}向${direction}滚动页面` : undefined
      }
      case 'browser_click':
        return element ? `${where}${args.hover === true ? '悬停在' : args.double === true ? '双击' : '点击'} ${element}` : undefined
      case 'browser_type': {
        const length = typeof args.text === 'string' ? [...args.text].length : 0
        return element ? `${where}往 ${element} 输入 ${length} 个字${args.submit === true ? '并按回车' : ''}` : undefined
      }
      case 'browser_select':
        return element ? `${where}在 ${element} 选择 "${clip(String(args.value ?? ''))}"` : undefined
      case 'browser_key':
        return typeof args.key === 'string' ? `${where}按 ${clip(args.key)}` : undefined
      case 'browser_navigate': {
        const to = typeof args.url === 'string' ? hostOf(args.url.includes('://') ? args.url : `http://${args.url}`) : undefined
        if (to) return `${where}打开 ${clip(args.url as string)}`
        const step = { back: '后退', forward: '前进', reload: '重新载入' }[String(args.action)]
        return step ? `${where}${step}` : undefined
      }
      case 'browser_open':
        return typeof args.url === 'string' ? `打开 ${clip(args.url)}` : '打开空白标签'
      case 'browser_close':
        return seen?.host ? `关闭 ${seen.host} 的标签` : undefined
      default:
        return undefined
    }
  }
}
