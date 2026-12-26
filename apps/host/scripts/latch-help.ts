import { PLUGIN_USAGE } from './latch-plugin-admin.ts'
import { RELAY_USAGE } from './latch-relay.ts'

export type LatchProgram = 'latch' | 'pnpm latch'

const VALID_TOPICS = [
  'host',
  'device',
  'confirm',
  'presence',
  'harness',
  'provider',
  'project',
  'fs',
  'plugin',
  'relay',
  'customization',
  'audit',
  'traffic',
  'diagnostics',
] as const

type HelpTopic = (typeof VALID_TOPICS)[number]

const TOPIC_ALIASES: Readonly<Record<string, HelpTopic>> = {
  host: 'host',
  status: 'host',
  stop: 'host',
  version: 'host',
  device: 'device',
  confirm: 'confirm',
  presence: 'presence',
  harness: 'harness',
  provider: 'provider',
  project: 'project',
  fs: 'fs',
  plugin: 'plugin',
  relay: 'relay',
  customization: 'customization',
  audit: 'audit',
  traffic: 'traffic',
  diagnostics: 'diagnostics',
}

const GROUP_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  host: new Set(['serve', 'start', 'stop', 'restart', 'doctor', 'logs']),
  status: new Set(),
  stop: new Set(),
  version: new Set(),
  device: new Set(['list', 'revoke', 'invite', 'enroll']),
  confirm: new Set(),
  presence: new Set(['status', 'enable', 'repin', 'test']),
  harness: new Set(['list', 'enable', 'disable']),
  provider: new Set(['list', 'add', 'set-key', 'remove', 'confirm']),
  project: new Set(['list', 'path', 'add', 'add-folder', 'clone', 'remove', 'remove-folder']),
  fs: new Set(['browse']),
  plugin: new Set([
    'list',
    'catalog',
    'inspect',
    'retry',
    'add',
    'install',
    'update',
    'enable',
    'disable',
    'remove',
    'uninstall',
    'settings',
    'set',
    'trust',
    'tool-trust',
    'service',
  ]),
  relay: new Set(['list', 'add', 'test', 'verify', 'remove', 'setup', 'status', 'uninstall']),
  customization: new Set(['reset']),
  audit: new Set(['verify']),
  traffic: new Set(),
  diagnostics: new Set(),
}

function globalFlags(program: LatchProgram): string {
  return `[--data-dir <目录>${program === 'latch' ? '' : ' | --dev'}] [--expect-host <Host ID>] [-h|--help] [--version]`
}

function rootHelp(program: LatchProgram): string {
  return `用法：${program} <命令> ${globalFlags(program)}

Host 与运行态
  version | --version                      查看 Latch 版本 [任意]
  help [分组]                              查看总览或指定分组的完整参数与示例 [任意]
  status [--json]                          查看本机 Host 状态、PID 与数据目录 [任意]
  stop [--force]                           停止已核对身份的 Host；活跃会话需 --force [运行中]
  host serve|start|stop|restart|doctor|logs 管理本机 Host 常驻、自检与脱敏日志 [见 host --help]

设备与本机确认
  device list|revoke|invite|enroll         管理已登记设备、配对邀请与离线连接码 [见 device --help]
  confirm [--wait] [--deny]                在交互终端核对并批准或拒绝本机确认 [Linux 运行中]
  presence status|enable|repin|test        查看、启用或重绑本机确认组件签名 [见 presence --help]

Harness 与模型服务
  harness list|enable|disable              检测、启用或停用本机 Agent 预设 [运行中]
  provider list|add|set-key|remove|confirm 管理模型服务、保存密钥与离线确认出站地址 [见 provider --help]

项目与文件系统
  project list|path|add|add-folder|clone|remove|remove-folder
                                           登记与管理工作台项目及多文件夹 [见 project --help]
  fs browse [--path <目录>] [--limit <N>] [--show-hidden] [--json]
                                           列出本机目录条目 [运行中]

插件管理
  plugin list|catalog|inspect|add|update|retry|enable|disable|remove|settings|set|trust|service
                                           管理无桌面 Host 上的插件 [运行中，见 plugin --help]

自建中继
  relay list|add|test|verify|remove|setup|status|uninstall
                                           部署、登记并验收 Linux 或 Workers 盲中继 [见 relay --help]

外观、审计与诊断
  customization reset                      将外观恢复默认（保留历史） [任意]
  audit verify                             校验哈希链审计记录完整性 [任意]
  traffic [--json]                         查看 Host 本次启动以来的流量与帧分布 [运行中]
  diagnostics --out <文件>                 导出不含对话、文件内容与密钥的 0600 诊断包 [运行中]

分组详情：运行 ${program} <分组> --help（或 ${program} help <分组>）查看完整参数、JSON 输出、示例与错误恢复
可用分组：${VALID_TOPICS.join('、')}
`
}

function topicHelp(program: LatchProgram, topic: HelpTopic): string {
  const scope = globalFlags(program)
  switch (topic) {
    case 'host':
      return `用法：${program} <status | stop | version | host <动作>> ${scope}

子命令与运行态前提
  version | --version                      打印当前版本号 [任意]
  status [--json]                          输出 Host 运行状态、hostId、pid 与 dataDir [任意]
  stop [--force]                           经 host.sock 核对身份后停止 Host；忙时需 --force [任意]
  host serve [--foreground|--daemon] [--port <端口>] [--workspace <目录>] [--headless] [--allow-data-upgrade] [--json]
                                           以服务端模式运行本机 Host（默认前台；Linux 默认无界面；已在运行时返回 already-running）[任意]
  host start [--daemon|--foreground] [--port <端口>] [--workspace <目录>] [--headless] [--allow-data-upgrade] [--json]
                                           启动本机 Host（默认后台等待就绪；--foreground 供 systemd 托管；已在运行时返回 already-running）[任意]
  host stop [--force] [--json]             停止运行中的 Host（已停止时返回 already-stopped）[任意]
  host restart [--force] [--port <端口>] [--workspace <目录>] [--headless] [--allow-data-upgrade] [--json]
                                           平滑重启或拉起本机 Host；有活跃或待审会话时需 --force [任意]
  host doctor [--json]                     检查运行环境、数据目录权限、systemd 常驻、Harness 与服务健康度 [任意]
  host logs [--lines <行数>] [--json]      读取脱敏后的近期 host.log（默认 80 行，最多 300 行）[任意]

示例
  ${program} status --json
  ${program} host serve --daemon --json
  ${program} host doctor --json
  ${program} host logs --lines 120 --json

常见错误与恢复
  - 提示需 --allow-data-upgrade：新构建的数据格式高于旧目录；调试请传临时 --data-dir，升级日常数据由用户本人附加 --allow-data-upgrade。
  - 停止时提示仍有活跃会话：先在工作台结束或取消任务，确需强制中断时由用户决定附加 --force。
`
    case 'device':
      return `用法：${program} device <动作> [参数] ${scope}

子命令与运行态前提
  device list [--json]                     列出已登记设备的状态、权限范围与最近活跃信息 [运行中]
  device revoke <设备 ID>                   立即撤销指定设备的访问凭据 [运行中]
  device invite [--loopback] [--ssh [--public-key <SPKI>]] [--scopes view,run,...] [--code-file <路径>]
                                           生成一次性配对邀请 [运行中]：
                                           默认需已配置 HTTPS 入口并生成手机扫码二维码；
                                           --loopback 生成本机浏览器一次性配对链接；
                                           --ssh 生成供桌面端经 SSH 配对的链接（须配合 --code-file）
  device enroll --offline [--code-file <路径>]
                                           在无法使用本机确认时签发一次性桌面离线连接码 [已停止]

安全边界与示例
  - 连接码与配对链接绝不在非交互管道或 Latch 内置终端直接打印；脚本调用须传不存在的新路径给 --code-file（写出 0600 文件，禁止读取进对话）。
  ${program} device list --json
  ${program} device invite --loopback
  ${program} device revoke dev_example
`
    case 'confirm':
      return `用法：${program} confirm [--wait] [--deny] ${scope}

说明与前提 [Linux Host 运行中，且必须在独立原生交互终端运行]
  核对当前等待批准的本机确认票据预览（新设备配对、扩权、自定义命令或插件扩权），由人输入确认或用 --deny 拒绝。
  --wait                                   当前无待确认票据时短暂等待票据到达
  --deny                                   直接拒绝当前等待的本机确认请求

示例
  ${program} confirm --wait
  ${program} confirm --deny

常见错误与恢复
  - 提示命令行确认未启用：先停止 Host（${program} host stop），经用户同意后运行 ${program} presence enable，再重新启动 Host。
`
    case 'presence':
      return `用法：${program} presence <status | enable | repin | test> ${scope}

子命令与运行态前提
  presence status                          查看当前本机确认后端与组件签名是否可用 [任意]
  presence enable                          在 Linux 上启用交互终端命令行确认（写入策略与审计）[已停止]
  presence repin [--yes]                   重新编译或升级确认组件后，重新记录其签名哈希 [已停止]
  presence test                            触发一次示例确认弹窗以供人工验收（禁止由自动化/Agent 调用）[任意]

示例
  ${program} presence status
  ${program} presence enable
  ${program} presence repin
`
    case 'harness':
      return `用法：${program} harness <list | enable | disable> [参数] ${scope}

子命令与运行态前提
  harness list [--recheck] [--json]        列出官方预设检测状态（--recheck 刷新 PATH 缓存）及已保存的 Harness [运行中]
  harness enable <预设 ID> [--stdin-json] [--json]
                                           启用 PATH 上已安装的官方预设（如 codex、claude、pi、opencode）[运行中]
  harness disable <Harness ID> [--stdin-json] [--json]
                                           停用已保存的 Harness 定义（保留历史会话为只读）[运行中]

示例
  ${program} harness list --recheck --json
  ${program} harness enable codex --json
  ${program} harness disable codex --json

常见错误与恢复
  - 提示预设未安装或版本过低：按列表返回的安装命令安装或升级对应 CLI，并先在终端完成该 CLI 自己的登录。
  - 存在活跃完全访问（L3）会话时被拒（409）：等待当前 L3 会话结算后重试，或在桌面端经系统确认操作。
`
    case 'provider':
      return `用法：${program} provider <list | add | set-key | remove | confirm> [参数] ${scope}

子命令与运行态前提
  provider list [--json]                   列出模型服务摘要（ID、协议、地址与就绪状态，永不含密钥）[运行中]
  provider add --stdin-json [--json]       从标准输入读取 JSON 配置新增模型服务 [运行中]
  provider set-key <服务 ID> [--expect-url <服务地址>] [--stdin-json] [--json]
                                           从标准输入读取并保存模型密钥（0600 文件，不回显；--stdin-json 与 --json 仅限运行中）[任意]
  provider remove <服务 ID> [--stdin-json] [--json]
                                           移除模型服务及其保存的密钥 [运行中]
  provider confirm <服务 ID> [--expect-url <服务地址>]
                                           离线核对并确认自定义服务出站地址（本机/私网同时写入出站许可）[已停止]

示例
  ${program} provider list --json
  ${program} provider confirm lab --expect-url https://api.example.com/v1

常见错误与恢复
  - 非交互环境无法确认地址：人工核对目标 URL 后显式传入完全一致的 --expect-url <服务地址>。
`
    case 'project':
      return `用法：${program} project <动作> [参数] [--workspace <默认工作区>] ${scope}

子命令与运行态前提
  project list [--json]                    列出全部已登记项目及其包含的文件夹 [任意]
  project path <项目 ID>                   输出可用项目的主文件夹绝对路径 [运行中]
  project add <路径…> [--name <名称>] [--yes] [--stdin-json] [--json]
                                           用给定文件夹新建项目（首个路径为主文件夹；--stdin-json 与 --json 仅限运行中）[任意]
  project add-folder <项目 ID> <路径…> [--yes] [--stdin-json] [--json]
                                           向已有项目追加辅助文件夹（--stdin-json 与 --json 仅限运行中）[任意]
  project clone [--url <地址> --parent <目录> | --stdin-json] [--json]
                                           在受限配置下克隆远端仓库并登记为项目 [运行中]
  project remove <项目 ID> [--yes] [--stdin-json] [--json]
                                           从工作台移除项目登记，不删除磁盘文件（--stdin-json 与 --json 仅限运行中）[任意]
  project remove-folder <项目 ID> <文件夹 ID> [--yes] [--stdin-json]
                                           从项目中移除单个辅助文件夹 [已停止]

注意与示例
  - Host 从未启动过的数据目录首次离线管理项目时，需额外指定 --workspace <默认文件夹>。
  ${program} project list --json
  ${program} project add /path/to/repo --name my-repo --yes --json
`
    case 'fs':
      return `用法：${program} fs browse [--path <目录>] [--limit <1-1000>] [--show-hidden] [--stdin-json] [--json] ${scope}

说明与前提 [Host 运行中]
  经本机 host.sock 浏览 Host 所在机器的目录列表，供目录选择与自动化脚本定位工作区路径；默认隐藏点文件。

示例
  ${program} fs browse --path ~/Workspaces --json
  ${program} fs browse --path /srv/projects --limit 200 --show-hidden --json
`
    case 'plugin':
      return `用法：${program} plugin <动作> [参数] ${scope}

仅限运行中的无桌面 Host。请在 Host 所在电脑上执行，可通过 SSH 登录。
${PLUGIN_USAGE}
示例
  ${program} plugin list --json
  ${program} plugin inspect lark --json
  ${program} plugin add lark
  ${program} plugin inspect --update lark --json
`
    case 'relay':
      return `用法：${program} relay <动作> [参数] ${scope}

子命令与运行态前提
${RELAY_USAGE}
${
  program === 'latch'
    ? `注意与示例
  - setup / verify / status / uninstall 需在 Latch 源码检出目录运行（安装版尚未内置中继部署包）。
  latch relay list --json
  latch relay add --name home`
    : `示例
  pnpm latch relay setup linux --server root@203.0.113.10
  pnpm latch relay verify
  pnpm latch relay list --json`
}
`
    case 'customization':
      return `用法：${program} customization reset ${scope}

说明与前提 [Host 运行中或已停止均可]
  将工作台自定义外观令牌重置为默认黑白主题，历史版本仍保留在数据目录中以便找回。
`
    case 'audit':
      return `用法：${program} audit verify ${scope}

说明与前提 [Host 运行中或已停止均可]
  逐条校验数据目录下 audit/audit.jsonl 的哈希链完整性与严格 schema，发现篡改、截断或断链时以退出码 1 报错。
`
    case 'traffic':
      return `用法：${program} traffic [--json] ${scope}

说明与前提 [Host 运行中]
  读取 Host 本次启动以来各通道（SSE、增量帧、历史分页等）发出的字节数、响应耗时与帧大小分布，用于排查带宽与流式性能。
`
    case 'diagnostics':
      return `用法：${program} diagnostics --out <新建文件路径> ${scope}

说明与前提 [Host 运行中]
  导出脱敏诊断包（版本、平台、Harness 与插件就绪状态、近期事件计数）；不含对话正文、项目文件内容、日志原文或任何密钥。
  输出文件以 0600 权限新建，目标路径已存在时拒绝覆盖。

示例
  ${program} diagnostics --out ./latch-diag.json
`
  }
}

export function renderLatchHelp(program: LatchProgram, rawTopic?: string, subcommand?: string): { ok: boolean; text: string } {
  if (!rawTopic) return { ok: true, text: rootHelp(program) }
  const topic = TOPIC_ALIASES[rawTopic]
  if (!topic) {
    return {
      ok: false,
      text: `未知命令分组「${rawTopic}」。可用分组：${VALID_TOPICS.join('、')}（运行 ${program} --help 查看总览）`,
    }
  }
  if (subcommand !== undefined) {
    const allowed = GROUP_SUBCOMMANDS[rawTopic]
    if (!allowed || !allowed.has(subcommand)) {
      return {
        ok: false,
        text:
          allowed && allowed.size > 0
            ? `未知子命令「${rawTopic} ${subcommand}」（运行 ${program} ${topic} --help 查看可用子命令）`
            : `「${rawTopic}」不接受子命令「${subcommand}」（运行 ${program} ${topic} --help 查看用法）`,
      }
    }
  }
  return { ok: true, text: topicHelp(program, topic) }
}
