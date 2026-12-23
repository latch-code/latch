import { useId, useState } from 'react'
import { Icon } from '@latch-code/ui'
import { AlertCircle, CheckCircle2, ChevronDown, ChevronRight, CircleHelp } from 'lucide-react'
import { defineCopy } from '../core/i18n.ts'
import { hereComputer } from '../core/securityCopy.ts'
import type { LidCheck, LidCheckItem } from './lidCheck.ts'

const COPY = defineCopy(
  {
    ready: () => `合上${hereComputer()}后，手机仍能收到审批并回答。`,
    notReady: () => `合上${hereComputer()}后，任务一遇到审批或提问就会停住，直到你回到电脑前。`,
    unknown: '那台电脑的 Latch 较旧，无法确认合盖后手机能否收到审批。',
    show: (count: number) => `查看 ${count} 项`,
    hide: '收起',
    label: { stays: '后台常驻', relay: '中继', phone: '手机', alerts: '提醒' },
    ok: {
      stays: '已开启，断开 SSH 后 Latch 继续运行。',
      relay: '在线，手机在其他网络也能连上。',
      phone: '已有能审批的手机和这台电脑配对。',
      alerts: '已开启，有审批时手机会收到提醒。',
    },
    missing: {
      stays: () => `未开启，${hereComputer()}断开后 Latch 可能停止。在「设置 › 电脑」里为它开启后台常驻。`,
      relay: '未配置，手机只有和它在同一网络时才连得上。在那台电脑的「设置 › 连接转发」添加。',
      relayDown: '已配置但没连上。在那台电脑的「设置 › 连接转发」里测试。',
      phone: '没有能审批的手机和这台电脑配对。手机要和每台电脑各配对一次，在那台电脑的「设置 › 设备」里添加。',
      alerts: '未开启，不打开手机上的 Latch 就不知道有审批。在手机 Latch 的「设置 › 通知」里打开，或在那台电脑添加 Bark、ntfy。',
    },
    unknownItem: '那台电脑没有报告这一项。',
  },
  {
    ready: () => `After you close ${hereComputer()}, your phone still gets approvals and can answer them.`,
    notReady: () => `After you close ${hereComputer()}, the task stops at the first approval or question until you are back at a computer.`,
    unknown: 'Latch on that computer is older, so it cannot say whether your phone gets approvals after you close the lid.',
    show: (count: number) => `Show ${count} checks`,
    hide: 'Hide',
    label: { stays: 'Runs in background', relay: 'Relay', phone: 'Phone', alerts: 'Alerts' },
    ok: {
      stays: 'On. Latch keeps running after SSH disconnects.',
      relay: 'Connected. Your phone can reach it from other networks.',
      phone: 'A phone that can approve is paired with this computer.',
      alerts: 'On. Your phone is alerted when an approval waits.',
    },
    missing: {
      stays: () => `Off. Latch may stop once ${hereComputer()} disconnects. Turn it on for this computer in Settings › Computers.`,
      relay: 'Not set up. Your phone reaches it only on the same network. Add one in Settings › Relays on that computer.',
      relayDown: 'Set up but not connected. Test it in Settings › Relays on that computer.',
      phone:
        'No phone that can approve is paired with this computer. A phone pairs with each computer separately: add it in Settings › Devices on that computer.',
      alerts:
        'Off. You only see an approval when you open Latch on the phone. Turn alerts on in Latch on the phone (Settings › Notifications), or add Bark or ntfy on that computer.',
    },
    unknownItem: 'That computer did not report this.',
  },
)

function detail(item: LidCheckItem): string {
  if (item.state === 'ok') return COPY.ok[item.id]
  if (item.state === 'unknown') return COPY.unknownItem
  if (item.id === 'relay') return item.configured ? COPY.missing.relayDown : COPY.missing.relay
  if (item.id === 'stays') return COPY.missing.stays()
  return COPY.missing[item.id]
}

/**
 * 合盖检查: one sentence that answers "can I leave now", with the items behind it. A destination that is not ready opens
 * the list on what is missing, so the repair is in view; a ready one keeps it folded.
 */
export function LidCheckPanel({ check }: { check: LidCheck }) {
  const [open, setOpen] = useState(check.verdict !== 'ready')
  const listId = useId()
  const sentence = check.verdict === 'ready' ? COPY.ready() : check.verdict === 'not-ready' ? COPY.notReady() : COPY.unknown
  return (
    <div className="cloud-handoff-lid" data-lid-check={check.verdict}>
      <div className="cloud-handoff-lid-head">
        <Icon icon={check.verdict === 'ready' ? CheckCircle2 : check.verdict === 'not-ready' ? AlertCircle : CircleHelp} size={14} />
        <span className="cloud-handoff-lid-verdict">{sentence}</span>
        <button
          type="button"
          className="cloud-handoff-lid-toggle"
          aria-expanded={open}
          aria-controls={listId}
          onClick={() => setOpen(value => !value)}>
          <Icon icon={open ? ChevronDown : ChevronRight} size={12} />
          {open ? COPY.hide : COPY.show(check.items.length)}
        </button>
      </div>
      {open && (
        <ul id={listId} className="cloud-handoff-lid-list">
          {check.items.map(item => (
            <li key={item.id} data-lid-item={item.id} data-state={item.state}>
              <Icon icon={item.state === 'ok' ? CheckCircle2 : item.state === 'missing' ? AlertCircle : CircleHelp} size={12} />
              <span className="cloud-handoff-lid-label">{COPY.label[item.id]}</span>
              <span className="cloud-handoff-lid-detail">{detail(item)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
