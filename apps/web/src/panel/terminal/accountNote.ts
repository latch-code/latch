import { defineCopy } from '../../core/i18n.ts'

const COPY = defineCopy(
  {
    account: '以你的账户运行的登录 shell，和「终端」App 相同，不是沙箱：Latch 的审批、路径检查与出站策略都不适用于其中的命令。',
  },
  {
    account:
      'The login shell runs as your account, just as in the Terminal app. It has no sandbox. Latch approvals, path checks and outbound rules don’t apply to its commands.',
  },
)

export const terminalAccountNote = () => COPY.account
