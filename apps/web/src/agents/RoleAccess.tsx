import { Icon } from '@latch-code/ui'
import { ShieldCheck } from 'lucide-react'
import type { DispatchPreferences } from '@latch-code/protocol'
import { defineCopy } from '../core/i18n.ts'
import { LEVEL_COPY } from './dispatchLevels.ts'
import { VisibleText } from '../components/VisibleText.tsx'

const COPY = defineCopy(
  {
    title: '表单中的协作设置',
    project: '默认项目',
    dispatch: '派出代码会话',
    consult: '联系 Agent',
    incoming: '外部消息查会话',
    none: '未指定',
    off: '关闭',
    local: '本机成员',
    limited: '指定成员',
    read: '可只读查询',
    note: '试用不会发消息。修改回答偏好不会改变工具权限或派发设置。',
  },
  {
    title: 'Collaboration settings on the form',
    project: 'Default project',
    dispatch: 'Delegate code',
    consult: 'Contact Agents',
    incoming: 'Outside session queries',
    none: 'Not set',
    off: 'Off',
    local: 'Local members',
    limited: 'Selected members',
    read: 'Read-only',
    note: 'The preview sends no messages. Response preferences leave tools and delegation settings unchanged.',
  },
)

export interface TrialAccess {
  project: string | undefined
  dispatch: DispatchPreferences['mode'] | undefined
  consult: 'local' | 'limited' | 'off'
  external: boolean
}

export function RoleAccess({ access }: { access: TrialAccess }) {
  return (
    <section className="persona-access">
      <strong>
        <Icon icon={ShieldCheck} size={16} />
        {COPY.title}
      </strong>
      <dl>
        <div>
          <dt>{COPY.project}</dt>
          <dd>
            <VisibleText text={access.project || COPY.none} />
          </dd>
        </div>
        <div>
          <dt>{COPY.dispatch}</dt>
          <dd>{access.dispatch ? LEVEL_COPY.levels[access.dispatch].title : COPY.off}</dd>
        </div>
        <div>
          <dt>{COPY.consult}</dt>
          <dd>{COPY[access.consult]}</dd>
        </div>
        <div>
          <dt>{COPY.incoming}</dt>
          <dd>{access.external ? COPY.read : COPY.off}</dd>
        </div>
      </dl>
      {access.dispatch && <p>{LEVEL_COPY.levels[access.dispatch].description}</p>}
      <p>{COPY.note}</p>
    </section>
  )
}
