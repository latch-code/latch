import { defineCopy } from '../core/i18n.ts'
import { computerLabel, PROVIDER_COPY } from '../core/securityCopy.ts'
import { settingsSectionsAt, type SettingsSection } from '../shell/routes.ts'

/**
 * The words 搜索设置 and the command palette both answer to. A section's own terms lead to its top; a group's terms lead
 * to that group (`data-settings-anchor`), which the page scrolls into view. Kept apart from the deferred section
 * bodies, so the shell's palette reads it without loading them.
 */

/** Groups a search can open, each on its section's page under `data-settings-anchor`. */
export type SettingsAnchor =
  | 'notifications'
  | 'mobile-push'
  | 'computer'
  | 'templates'
  | 'theme'
  | 'look'
  | 'customize'
  | 'visible-models'
  | 'confirmed-addresses'

const SECTION_GROUPS: Partial<Record<SettingsSection, readonly SettingsAnchor[]>> = {
  general: ['notifications', 'mobile-push', 'computer', 'templates'],
  appearance: ['theme', 'look', 'customize'],
  providers: ['visible-models', 'confirmed-addresses'],
}

/** The words of a section that are not a group's: its first group and the pages it opens. */
const SECTION_TERMS = defineCopy<Partial<Record<SettingsSection, string>>>(
  {
    general: '布局 侧栏 顶栏 按项目 按状态 发送消息 发送键 回车 听写 麦克风 运行中 排队 立即发送 新文档 自动打开 语言 界面语言 引导',
    providers: '服务 密钥 key 添加服务 添加模型服务 单价 预算',
    engines: '新会话默认 默认 上次所用 已安装 可以安装 怎么装 开源 专有 自定义启动方式 启动方式 环境变量 命令 agent',
    teams: '团队 编制 角色 思考 思考强度 速率 速度 并发 模板 分工 绑定',
    mcp: 'mcp 服务器 工具 连接器 npx 命令',
    extensions: '技能 命令 插件 mcp 安装 卸载 更新 harness 自带 latch 提供',
    workspaces: '文件夹 添加项目 新建项目 快照',
    plugins: '工具 技能 页面 数据面板',
    shortcuts: '键盘',
    data: '数据目录 保留 多久 大小 安全记录 审计 记录 导出 隐私',
    devices: '设备 手机 连接手机 二维码 配对 重命名 移除 撤销 浏览器 在浏览器中打开 关于连接 policy 开始新会话',
    relays: '转发服务 中继 直连 直接连接 自建 cloudflare workers linux 服务器 配置文件 中继文件 添加中继 省电 低功耗 流量掩护 休眠',
    computers: '添加电脑 其他电脑 粘贴链接 连接文件 SSH 主机 远程登录 共享 移除 切换 打开',
    about: '版本 许可与条款 更新',
  },
  {
    general: 'layout sidebar title bar project status send enter dictation microphone queue steer documents auto open language guide',
    providers: 'service key add model service price spend budget',
    engines:
      'default new sessions last used installed install how to install open source proprietary startup command environment variables Agent',
    teams: 'team presets roster roles thinking effort speed rate concurrency templates split bind',
    mcp: 'mcp server tools connector npx command',
    extensions: 'skills commands plugins mcp install uninstall update harness built-in latch',
    workspaces: 'folder add project create snapshot',
    plugins: 'tools skills pages data panels',
    shortcuts: 'keyboard',
    data: 'data directory retention size audit log activity records export privacy',
    devices: 'device phone connect qr code pair rename remove privacy browser open start session',
    relays: 'relay direct self-hosted cloudflare workers linux server relay file add low power adaptive strict cover sleep',
    computers: 'add computer other paste link connection file SSH host remote login sharing remove switch open',
    about: 'versions licenses terms update',
  },
)

const GROUP_COPY = defineCopy(
  {
    notifications: { label: '通知', terms: '通知 提醒 测试通知 会话标题 完成 失败 异常 提示音 声音' },
    mobilePush: { label: '手机推送', terms: '手机推送 低功耗 推送 通道 锁屏 bark ntfy webhook apns apple 密钥 p8 中继 完成 提醒 通知' },
    templates: { label: '提示模板', terms: '模板 提示' },
    computer: { terms: '名称 编辑器 登录时打开 唤醒 命令行' },
    theme: {
      label: '主题',
      terms: '主题 深色 浅色 配色 工作台配色 黑白 墨灰 石墨 雾蓝 暖灰 设备主色 强调色 深蓝 青绿 鸢尾紫 密度 紧凑',
    },
    look: { label: '材质、背景与动效', terms: '浮层材质 磨砂 实色 通透 背景 背景效果 背景样式 粒子 01 动效 减弱' },
    customize: { label: '自定义', terms: '自定义 主色 圆角 字号 恢复默认 所有设备' },
    visibleModels: { label: '显示的模型', terms: '显示 隐藏 模型列表' },
    confirmedAddresses: { terms: '地址 出站' },
  },
  {
    notifications: { label: 'Notifications', terms: 'notification notify alert test session titles finish fail error sound' },
    mobilePush: {
      label: 'Phone push',
      terms: 'phone push low power channel lock screen bark ntfy webhook apns apple key p8 relay completion alert',
    },
    templates: { label: 'Prompt templates', terms: 'template prompt' },
    computer: { terms: 'name editor login awake command line cli' },
    theme: {
      label: 'Theme',
      terms:
        'theme dark light palette monochrome graphite mist blue warm grey device accent follow workbench deep blue teal iris density compact',
    },
    look: {
      label: 'Material, background and motion',
      terms: 'floating panel material solid frosted clear glass background effects style particles 01 motion reduce',
    },
    customize: { label: 'Customize', terms: 'customize accent corners fonts text size defaults all devices' },
    visibleModels: { label: 'Shown models', terms: 'show hide model list' },
    confirmedAddresses: { terms: 'addresses outbound' },
  },
)

/** The group's name as its heading shows it on this device. */
function settingsGroupLabel(anchor: SettingsAnchor): string {
  switch (anchor) {
    case 'notifications':
      return GROUP_COPY.notifications.label
    case 'mobile-push':
      return GROUP_COPY.mobilePush.label
    case 'computer':
      return computerLabel(true)
    case 'templates':
      return GROUP_COPY.templates.label
    case 'theme':
      return GROUP_COPY.theme.label
    case 'look':
      return GROUP_COPY.look.label
    case 'customize':
      return GROUP_COPY.customize.label
    case 'visible-models':
      return GROUP_COPY.visibleModels.label
    case 'confirmed-addresses':
      return PROVIDER_COPY.confirmedAddressesTitle
  }
}

function groupTerms(anchor: SettingsAnchor): string {
  const key =
    anchor === 'visible-models'
      ? 'visibleModels'
      : anchor === 'confirmed-addresses'
        ? 'confirmedAddresses'
        : anchor === 'mobile-push'
          ? 'mobilePush'
          : anchor
  return `${settingsGroupLabel(anchor)} ${GROUP_COPY[key].terms}`
}

/** Every word a section answers to, its groups' included: the command palette's keywords for it. */
export function settingsKeywords(section: SettingsSection): string {
  return [SECTION_TERMS[section] ?? '', ...(SECTION_GROUPS[section] ?? []).map(groupTerms)].filter(Boolean).join(' ')
}

/** The sections the command palette lists: the page's order, on this width, and only those this device can open. */
export function paletteSettingsSections(allowed: readonly SettingsSection[], phone: boolean): SettingsSection[] {
  return settingsSectionsAt(phone).filter(section => allowed.includes(section))
}

export interface SettingsHit<T> {
  section: T
  /** The group the words belong to; absent, the section opens at its top. */
  group?: { anchor: SettingsAnchor; label: string }
}

/**
 * What a search finds: one entry per section, case aside. A section named by the words opens at its top; otherwise the
 * first group whose name or terms hold them, then the section's other terms. Sections whose name starts with the words
 * come first.
 */
export function searchSettings<T extends { id: SettingsSection; label: string }>(list: readonly T[], query: string): Array<SettingsHit<T>> {
  const needle = query.trim().toLocaleLowerCase()
  if (!needle) return list.map(section => ({ section }))
  const holds = (text: string) => text.toLocaleLowerCase().includes(needle)
  const hits = list.flatMap((section): Array<SettingsHit<T>> => {
    if (holds(section.label)) return [{ section }]
    const anchor = SECTION_GROUPS[section.id]?.find(item => holds(groupTerms(item)))
    if (anchor) return [{ section, group: { anchor, label: settingsGroupLabel(anchor) } }]
    return holds(SECTION_TERMS[section.id] ?? '') ? [{ section }] : []
  })
  const leads = (hit: SettingsHit<T>) => Number(hit.section.label.toLocaleLowerCase().startsWith(needle))
  return hits.sort((a, b) => leads(b) - leads(a))
}

/** The event a page part inside a closed fold listens for, so a search that lands there opens it. */
export const SETTINGS_REVEAL_EVENT = 'latch-settings-reveal'
