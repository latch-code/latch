import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { rememberComputerStays } from '../preferences.ts'
import { Activity, FileText, FolderPlus, Plus, RefreshCw, Server, SlidersHorizontal } from 'lucide-react'
import { needsOwnWindow } from '@latch-code/protocol'
import {
  Button,
  Checkbox,
  Collapse,
  CopyGlyph,
  FileGlyph,
  InlineNotice,
  StatusWord,
  LaptopGlyph,
  ModelGlyph,
  TerminalGlyph,
  Tooltip,
  writeClipboard,
} from '@latch-code/ui'
import { ConfirmDialog } from '../components/overlays.tsx'
import { describeAddFailure, describeFailure } from '../core/securityCopy.ts'
import { computerState } from '../core/computers.ts'
import {
  currentShell,
  shellComputers,
  shellRemoteControlFor,
  type ComputerResult,
  type ComputersView,
  type ComputerView,
  type DiscoveredSshHostView,
  type ShellComputers,
  type ShellSshReadinessView,
  type SshHostView,
  type SshPromptView,
  type SystemdInstallStatus,
} from '../core/shell.ts'
import type { SettingsSection } from '../shell/routes.ts'
import { RemoteDoctorDialog, RemoteLogsDialog } from './SettingsHostBar.tsx'
import { IconTile, NavRow, NoteLine, ObjectRow, SettingsGroup, SettingsRow, SkeletonRows } from './common.tsx'
import { useSectionRead } from './sectionMemory.ts'
import { MessageError } from '../core/api.ts'
import { LATCH_COMMAND } from '../core/commands.ts'
import { defineCopy, useLocale } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    removed: '那台电脑已移除这台设备。移除后可以重新添加。',
    credentialMissing: '这台 Mac 上找不到它的连接凭据，常见于系统恢复或迁移之后。那台电脑不一定移除了这台设备。在这里移除后重新添加即可。',
    identityChanged: '这个地址上的不是添加时的那台电脑，Latch 不再向它发送这台设备的凭据。',
    invalidCert: '那台电脑的 HTTPS 证书不受这台 Mac 信任，或与地址不符。',
    renewedCert:
      '那台电脑的 HTTPS 证书和添加时不同，例如续期后。Latch 不再发送这台设备的凭据；点「信任新证书」时，那台电脑要用它自己的身份密钥证明它在用这张证书，证明通过才信任。',
    updateFirst: '在那台电脑上更新 Latch 后再连接。',
    readFailed: '无法读取电脑列表。',
    listTitle: '已连接的电脑',
    add: '添加电脑',
    link: '其他电脑的链接',
    linkTip: '在那台电脑的 Latch 里打开 设置 › 设备，点「复制链接」，再回来粘贴。确认在那台电脑上完成。',
    paste: '粘贴链接',
    file: '连接文件',
    fileTip: (command: string) => `${command} 写出的文件。确认在那台电脑上完成。`,
    chooseFile: '选择文件…',
    updateWithApp: '随 App 一起更新',
    thisMac: '这台 Mac',
    switchTo: '切换',
    open: '新窗口',
    trust: '信任新证书',
    trustFailed: '没有信任',
    remove: '移除',
    connecting: '正在连接',
    confirmThere: '在那台电脑上确认',
    verificationCode: '· 校验码',
    added: '已添加',
    cancel: '取消',
    empty: '还没有添加其他电脑。',
    credentialsUnavailable: '无法打开其他电脑的设备凭据，电脑列表暂时只读。请检查后重新打开 Latch。',
    removeDetails: '这台 Mac 上保存的它的连接与页面数据会被删除。',
    removeBound: (names: string) =>
      `这些 Agent 绑定在它上面：${names}。移除后它们既不能在那台电脑上工作，也不会自动回到这台 Mac，需要先在各自的「资料 › 设置」里把绑定改回这台 Mac。`,
    removeDelegations: '交给那台电脑、还在执行的任务，这台 Mac 之后收不到结果。那边的任务本身不受影响。',
    state: (name: string, status: string) => `${name}：${status}`,
    removeTitle: (name: string) => `移除 ${name}？`,
    removeThere: (name: string) => `在 ${name} 的 设置 › 设备 里移除这台设备。`,
    listSeparator: '、',
    keyLeftThere: (name: string) =>
      `${name} 的 ~/.ssh/authorized_keys 里还留着这台 Mac 的免密公钥（以 latch-desktop 结尾的那一行）。不再用 SSH 连它时，请在那台电脑上删掉这一行。`,
    sshHosts: 'SSH 主机',
    sshNearbyBadge: (target: string) => `附近发现 · ${target}`,
    sshFillTarget: '填入地址',
    sshCustomTitle: 'SSH 地址',
    sshCustomPlaceholder: 'user@host 或别名（可选 :端口）',
    sshConnect: '连接',
    sshAdd: '添加',
    showAll: '显示全部',
    sshLabel: (target: string) => `SSH · ${target}`,
    sshPasswordNeeded: '需要输入 SSH 密码',
    sshPassphraseNeeded: '需要输入私钥口令',
    sshOtpNeeded: '需要输入动态验证码',
    sshAuthRetry: '认证未通过，请重新输入',
    sshHostKeyPending: '首次连接，请核对主机密钥',
    sshPasswordPlaceholder: '输入 SSH 登录密码',
    sshPassphrasePlaceholder: '输入 SSH 私钥口令',
    sshOtpPlaceholder: '输入动态验证码（2FA / OTP）',
    sshContinue: '继续',
    sshBootstrapKey: '同时配置免密公钥，用于后台隧道与断线自动重连（不保存密码）',
    sshHostKeyLead: '这台 Mac 尚未记录该主机密钥，核对无误后再继续：',
    sshTrustHost: '信任并继续',
    sshTools: '终端与端口',
    currentVersion: '与这台 Mac 的安装包一致，无需更新。',
    updatedVersion: '远端 Latch 已更新并重新连接。',
    updatedReloadHint: '已切换为无界面模式：若该电脑已打开旧窗口，请先保存草稿再重新加载页面以切换到本机高速界面。',
    systemdEnabled: '已启用开机自启。退出 SSH 后，Latch 仍可在后台运行。',
    systemdNoLinger: '已配置登录时自启动。若要在退出 SSH 后继续运行，请在远端执行 loginctl enable-linger "$USER"。',
    systemdSkippedExternal: '已连接。远端已有其他程序管理的 latch-host.service，保留了原配置。',
    systemdUnavailable: '已连接。当前 SSH 会话无法使用 systemd --user，重启后请手动启动 Latch。',
    systemdFailed: '已连接，但 systemd 常驻配置未成功。可重试，或在远端执行 systemctl --user status latch-host.service。',
    systemdConfiguring: '正在配置常驻…',
    systemdRetryNoLinger: '未能开启 linger，Latch 仍仅在登录时启动。请在远端执行 loginctl enable-linger "$USER"。',
    systemdRetrySkipped: '已跳过配置。其他程序正在管理 latch-host.service，原配置已保留。',
    systemdRetryUnavailable: '无法配置常驻。当前 SSH 会话无法使用 systemd --user，重启后请手动启动 Latch。',
    systemdRetryFailed: '常驻配置失败。请在远端执行 systemctl --user status latch-host.service 查看原因。',
    systemdUnknown: '未能确认常驻配置结果。请在远端检查服务状态和 linger 设置。',
    systemdNotPersistent: '未设常驻',
    loginOnly: '仅登录时启动',
    externalService: '外部服务',
    systemdConfirmTitle: (name: string) => `让「${name}」开机自动启动 Latch？`,
    systemdConfirm: '配置自启动',
    systemdDetails: '将用当前 SSH 账号启用用户级 systemd 服务，并尝试开启 linger。这样退出登录后服务仍可运行。此次配置不会重启 Latch。',
    systemdFile: '写入 ~/.config/systemd/user/latch-host.service，保留其他程序管理的服务文件。',
    systemdNotPersistentTip: '这台电脑当前可用。重启后可能需要手动启动 Latch。',
    systemdCheckRetry: '重新配置常驻',
    systemdManage: '后台常驻',
    systemdManageTip: '设置开机自启，并允许退出 SSH 后继续运行。',
    fromVersion: (value: string) => `已安装 ${value}。`,
    sameVersion: '版本号相同，安装包内容有变化。',
    sshStartAndConnect: '启动并连接',
    installTitle: '此电脑还没有安装 Latch',
    macosInstallTitle: '请在那台 Mac 准备 Latch',
    macosInstallRetryTitle: '仍未找到 latch',
    macosInstallLead: '已连上那台 Mac，但没有在标准目录找到 Latch：',
    macosInstallApp: '应用版：把 Latch.app 拖入那台 Mac 的「应用程序」文件夹。',
    macosInstallSource: '源码版：先完成构建，再在那台 Mac 的「设置 › 通用」下点「链接 latch」。',
    macosInstallRetryHint: '还没有检测到 latch，请确认已在那台 Mac 完成上述步骤后再试。',
    macosInstallAction: '已准备好，重试',
    localSshToggle: '经 SSH 被连',
    localSshChecking: '正在检查本机 SSH 状态…',
    remoteLoginLabel: '远程登录（SSH）',
    remoteLoginStateOn: '已开启',
    remoteLoginStateOff: '未开启',
    remoteLoginHint: '开启后，其他电脑才能经 SSH 连入这台 Mac。',
    openSharing: '打开共享设置',
    localCliLabel: '命令行 latch',
    localCliStateReady: '已就绪',
    localCliStateUnlinked: '未链接',
    localCliStateOccupied: '已被占用',
    localCliStateHostMismatch: '数据目录不一致',
    localCliStateRuntimeIncompatible: 'Node.js 不兼容',
    localCliStateUnavailable: '尚未构建',
    localCliHintUnlinked: '创建 ~/.local/bin/latch，供远端 SSH 会话调用。',
    localCliHintOccupied: '~/.local/bin/latch 已被其他命令占用，请检查后再连接。',
    localCliHintHostMismatch:
      '当前窗口使用自定义数据目录；远端 SSH 运行 latch 时会访问默认目录（~/.latch/host），无法连入当前工作台。请改用默认数据目录启动后再连接。',
    localCliHintRuntimeIncompatible: '命令行关联的 Node.js 版本低于要求，请使用兼容的 Node.js 重新构建后再试。',
    localCliHintUnavailable: '请先运行构建生成命令行入口。',
    linkCli: '链接 latch',
    linkingCli: '正在链接…',
    sshTargetHostname: '局域网主机名',
    sshTargetLanIp: '局域网 IP',
    sshTargetTailscale: 'Tailscale',
    copySshAddress: '复制地址',
    copiedSshAddress: '已复制',
    localSshReadFailed: '未能检查本机 SSH 状态，请关闭后重新展开重试。',
    localSshSharingFailed: '未能自动打开共享设置。请手动打开 macOS「系统设置 › 通用 › 共享」，开启「远程登录」。',
    localSshLinkFailed: '未能创建 ~/.local/bin/latch，请检查 ~/.local 与 ~/.local/bin 的目录属主和写入权限后重试。',
    localSshCopyFailed: '未能自动复制地址，请直接选中上方的 user@host 地址手动复制。',
    localSshGuide: '在其他电脑的 设置 › 电脑 › 添加电脑 里填入',
    updateTitle: '更新 Linux 上的 Latch',
    restartTitle: '需要重启远端 Latch',
    startTitle: '远端 Latch 未运行',
    installAction: '安装并连接',
    updateAction: '更新并重启',
    restartAction: '重启并连接',
    retry: '重新登录',
    update: '检查更新',
    reconnecting: '正在重新连接',
    temporary: '仅本次 SSH 登录有效，断开后需要重新登录。',
    keyUnverified: '免密登录未通过验证。当前连接仍可使用，断开后请重新登录。',
    artifact: (arch: string, version: string, size: string) => `Linux ${arch} · @latch-code/cli ${version} · ${size} MB`,
    installPath: '安装到 ~/.local/share/latch/ssh，命令放在 ~/.local/bin/latch。仅当前用户可用，保留项目和现有配置。',
    installRuntime: (version: string) => `还需要 Node.js ${version}。这台 Mac 会从 nodejs.org 下载并校验，放在 Latch 目录内。`,
    installSystemdOptIn:
      '开机启动 Latch，并尝试开启 linger，允许此账号的服务在退出 SSH 后继续运行。写入 ~/.config/systemd/user/latch-host.service，保留其他程序管理的服务文件。',
    updateDropsWeb:
      '更新后，Linux 只运行后台服务，页面由新版 Mac 桌面端提供。浏览器和旧版 Mac 将无法直接打开页面。上一版本保留在 previous 中，方便回退。',
    installation: '使用这台 Mac 的安装包，在远端启动后台服务并配对。',
    updateNote: '只更新由桌面端安装的 Latch，连接会短暂中断。请先结束任务、处理审批，关闭终端和端口转发。',
    restartNote: '重启会短暂断开其他设备。有任务、待审批或终端时会取消重启。',
    startNote: '以你的 SSH 账号在后台运行 Latch，沿用这台电脑上的数据和项目。',
    working: {
      runtime: '正在准备 Node.js',
      transfer: '正在传输安装包',
      starting: '正在启动远端 Latch',
      pairing: '正在核对身份',
      key: '正在验证免密登录',
    },
    actionFailed: '操作没有完成，请重试。',
    project: '添加项目',
    harnesses: '配置 Harness',
    providers: '模型服务',
    doctor: '诊断',
    logs: '日志',
    connected: '已连接',
    next: '下一步',
    verified: '通过 SSH 管理',
    manage: '管理',
    projectCount: (count: number) => `${count} 个项目`,
  },
  {
    removed: 'That computer removed this device. Remove the connection to add it again.',
    credentialMissing:
      'This Mac has no saved credential for it, as happens after a restore or a migration. That computer has not necessarily removed this device. Remove it here and add it again.',
    identityChanged: 'The computer at this address has a different identity. Latch has stopped sending this device’s credentials to it.',
    invalidCert: 'This Mac does not trust that computer’s HTTPS certificate, or the certificate does not match its address.',
    renewedCert:
      'That computer’s HTTPS certificate has changed, for example after renewal. Latch has stopped sending this device’s credentials. When you select Trust new certificate, the computer must use its identity key to prove it uses the new certificate before Latch will trust it.',
    updateFirst: 'Update Latch on that computer before reconnecting.',
    readFailed: 'Couldn’t load the computers list.',
    listTitle: 'Connected computers',
    add: 'Add computer',
    link: 'Link from another computer',
    linkTip: 'On that computer, open Settings › Devices in Latch and select Copy link, then come back and paste. Confirm on that computer.',
    paste: 'Paste link',
    file: 'Connection file',
    fileTip: (command: string) => `A file written by ${command}. Confirm on that computer.`,
    chooseFile: 'Choose file…',
    updateWithApp: 'Updates with the app',
    thisMac: 'This Mac',
    switchTo: 'Switch',
    open: 'New window',
    trust: 'Trust new certificate',
    trustFailed: 'Not trusted',
    remove: 'Remove',
    connecting: 'Connecting',
    confirmThere: 'Confirm on that computer',
    verificationCode: '· Verification code',
    added: 'Added',
    cancel: 'Cancel',
    empty: 'No other computers have been added.',
    credentialsUnavailable:
      'Latch couldn’t open the device credentials for other computers. The list is read-only for now. Check access to the credentials, then reopen Latch.',
    removeDetails: 'Its connection and page data will be removed from this Mac.',
    removeBound: (names: string) =>
      `These Agents work on it: ${names}. After removal they can neither work there nor return to this Mac by themselves: link them back to this Mac in each one’s profile settings first.`,
    removeDelegations: 'Tasks still running on that computer will no longer report back to this Mac. The work there is not affected.',
    state: (name: string, status: string) => `${name} · ${status}`,
    removeTitle: (name: string) => `Remove ${name}?`,
    removeThere: (name: string) => `On ${name}, remove this device in Settings › Devices.`,
    listSeparator: ', ',
    keyLeftThere: (name: string) =>
      `${name} still has this Mac’s passwordless public key in ~/.ssh/authorized_keys (the line ending in latch-desktop). Delete that line on that computer if you no longer connect to it over SSH.`,
    sshHosts: 'SSH hosts',
    sshNearbyBadge: (target: string) => `Nearby · ${target}`,
    sshFillTarget: 'Fill address',
    sshCustomTitle: 'SSH address',
    sshCustomPlaceholder: 'user@host or alias (optional :port)',
    sshConnect: 'Connect',
    sshAdd: 'Add',
    showAll: 'Show all',
    sshLabel: (target: string) => `SSH · ${target}`,
    sshPasswordNeeded: 'SSH password needed',
    sshPassphraseNeeded: 'Key passphrase needed',
    sshOtpNeeded: 'Verification code needed',
    sshAuthRetry: 'Authentication failed, try again',
    sshHostKeyPending: 'First connection — check host key',
    sshPasswordPlaceholder: 'Enter SSH password',
    sshPassphrasePlaceholder: 'Enter SSH key passphrase',
    sshOtpPlaceholder: 'Enter verification code (2FA / OTP)',
    sshContinue: 'Continue',
    sshBootstrapKey: 'Also install a passwordless SSH key for background tunnel reconnects (password isn’t saved)',
    sshHostKeyLead: 'This Mac hasn’t recorded that computer’s host key yet. Verify its fingerprint before continuing:',
    sshTrustHost: 'Trust & continue',
    sshTools: 'Terminal & ports',
    currentVersion: 'Already matches the package on this Mac.',
    updatedVersion: 'Latch was updated and reconnected.',
    updatedReloadHint:
      'Switched to headless mode: if an old window for this computer is open, save any draft and reload it to use the local UI.',
    systemdEnabled: 'User systemd service and linger enabled (auto-starts on reboot).',
    systemdNoLinger:
      'Latch will start at login. To keep it running after logout, run loginctl enable-linger "$USER" on the remote computer.',
    systemdSkippedExternal: 'Connected. Latch kept the existing latch-host.service managed by another tool.',
    systemdUnavailable: 'Connected. This SSH session cannot use systemd --user. Start Latch manually after rebooting.',
    systemdFailed: 'Connected, but systemd setup failed. Check systemctl --user status latch-host.service on the remote host.',
    systemdConfiguring: 'Configuring…',
    systemdRetryNoLinger:
      'Could not enable linger. Latch still starts only at login. Run loginctl enable-linger "$USER" on the remote computer.',
    systemdRetrySkipped: 'Setup skipped. Another tool manages latch-host.service, so its configuration was preserved.',
    systemdRetryUnavailable: 'This SSH session cannot use systemd --user to set up persistence. Start Latch manually after rebooting.',
    systemdRetryFailed: 'Persistence setup failed. Run systemctl --user status latch-host.service on the remote computer to check why.',
    systemdUnknown: 'Could not confirm the result. Check the service status and linger setting on the remote computer.',
    systemdNotPersistent: 'Not persistent',
    loginOnly: 'Starts at login',
    externalService: 'Externally managed',
    systemdConfirmTitle: (name: string) => `Start Latch on “${name}” at boot?`,
    systemdConfirm: 'Set up auto-start',
    systemdDetails:
      'Latch will enable a user systemd service and request linger for your SSH account so services can run after logout. Latch will keep running.',
    systemdFile: 'Writes ~/.config/systemd/user/latch-host.service. Existing services managed by other tools are preserved.',
    systemdNotPersistentTip: 'Connected. You may need to start Latch manually after a reboot.',
    systemdCheckRetry: 'Retry setup',
    systemdManage: 'Persistence',
    systemdManageTip: 'Start at boot and keep running after SSH logout.',
    fromVersion: (value: string) => `Installed version ${value}.`,
    sameVersion: 'Same version number, different package contents.',
    sshStartAndConnect: 'Start & connect',
    installTitle: 'Latch is missing on this computer',
    macosInstallTitle: 'Set up Latch on that Mac',
    macosInstallRetryTitle: 'Still can’t find latch',
    macosInstallLead: 'Connected to that Mac, but Latch was not found in the standard locations:',
    macosInstallApp: 'Installed app: move Latch.app into Applications on that Mac.',
    macosInstallSource: 'From source: build first, then select Link latch in Settings › General on that Mac.',
    macosInstallRetryHint: 'Still could not find latch there. Finish one of the steps above on that Mac, then try again.',
    macosInstallAction: 'Ready, retry',
    localSshToggle: 'SSH access',
    localSshChecking: 'Checking SSH status on this Mac…',
    remoteLoginLabel: 'Remote Login (SSH)',
    remoteLoginStateOn: 'On',
    remoteLoginStateOff: 'Off',
    remoteLoginHint: 'Turn it on in Sharing settings so another computer can connect over SSH.',
    openSharing: 'Open Sharing Settings',
    localCliLabel: 'Command line latch',
    localCliStateReady: 'Ready',
    localCliStateUnlinked: 'Not linked',
    localCliStateOccupied: 'In use',
    localCliStateHostMismatch: 'Different data directory',
    localCliStateRuntimeIncompatible: 'Incompatible Node.js',
    localCliStateUnavailable: 'Not built',
    localCliHintUnlinked: 'Creates ~/.local/bin/latch so incoming SSH sessions can find it.',
    localCliHintOccupied: '~/.local/bin/latch is used by another command. Check it before connecting.',
    localCliHintHostMismatch:
      'This window uses a custom data directory. Incoming SSH runs latch against the default directory (~/.latch/host), not this workbench. Restart with the default data directory to accept SSH connections.',
    localCliHintRuntimeIncompatible: 'The Node.js runtime used by latch is below the minimum version. Rebuild with a supported Node.js.',
    localCliHintUnavailable: 'Build Latch first to generate the command-line launcher.',
    linkCli: 'Link latch',
    linkingCli: 'Linking…',
    sshTargetHostname: 'Local hostname',
    sshTargetLanIp: 'Local IP',
    sshTargetTailscale: 'Tailscale',
    copySshAddress: 'Copy address',
    copiedSshAddress: 'Copied',
    localSshReadFailed: 'Couldn’t check SSH status on this Mac. Collapse and reopen to try again.',
    localSshSharingFailed:
      'Couldn’t open Sharing settings automatically. Open System Settings › General › Sharing and turn on Remote Login.',
    localSshLinkFailed:
      'Couldn’t create ~/.local/bin/latch. Check ownership and write permissions on ~/.local and ~/.local/bin, then try again.',
    localSshCopyFailed: 'Couldn’t copy automatically. Select and copy the user@host address above.',
    localSshGuide: 'Paste it on the other computer in Settings › Computers › Add computer',
    updateTitle: 'Update Latch on Linux',
    restartTitle: 'Restart Latch on the remote computer',
    startTitle: 'Latch is stopped on the remote computer',
    installAction: 'Install & connect',
    updateAction: 'Update & restart',
    restartAction: 'Restart & connect',
    retry: 'Sign in again',
    update: 'Check for updates',
    reconnecting: 'Reconnecting',
    temporary: 'This SSH login lasts until you disconnect. Sign in again to reconnect.',
    keyUnverified: 'Automatic SSH sign-in could not be verified. Keep working now and sign in again after you disconnect.',
    artifact: (arch: string, version: string, size: string) => `Linux ${arch} · @latch-code/cli ${version} · ${size} MB`,
    installPath: 'Installs in ~/.local/share/latch/ssh and adds ~/.local/bin/latch for your account. Keeps existing projects and settings.',
    installRuntime: (version: string) =>
      `Node.js ${version} is also required. This Mac will download it from nodejs.org, verify it and install it inside Latch.`,
    installSystemdOptIn:
      'Start Latch at boot and request linger so this account’s services can keep running after logout. Writes ~/.config/systemd/user/latch-host.service and preserves units managed by other tools.',
    updateDropsWeb:
      'After the update, Linux runs the background service and this Mac provides the interface. Browsers and older Macs will lose direct access. The previous release stays in previous for rollback.',
    installation: 'Use the package from this Mac, start the background service and pair.',
    updateNote:
      'This only updates installations managed by the desktop app. Expect a brief interruption. Finish work and approvals, then close terminals and port forwards.',
    restartNote: 'Other devices will disconnect briefly. Active work, approvals or terminals will prevent the restart.',
    startNote: 'Runs Latch in the background under your SSH account, using existing data and projects on this computer.',
    working: {
      runtime: 'Preparing Node.js',
      transfer: 'Transferring the package',
      starting: 'Starting Latch on the remote computer',
      pairing: 'Checking identity',
      key: 'Checking SSH sign-in',
    },
    actionFailed: 'The action did not finish. Try again.',
    project: 'Add project',
    harnesses: 'Set up Harness',
    providers: 'Model services',
    doctor: 'Diagnostics',
    logs: 'Logs',
    connected: 'Connected',
    next: 'Next',
    verified: 'Managed over SSH',
    manage: 'Manage',
    projectCount: (count: number) => `${count} projects`,
  },
)

/** The address of a computer as a person reads it: host and port. */
function host(origin: string): string {
  try {
    return new URL(origin).host
  } catch {
    return origin
  }
}

type Adding = NonNullable<ComputersView['adding']>
/** Where an add started: 粘贴链接, 选择文件…, the custom SSH address field or an SSH host's 添加. */
type Source = 'clipboard' | 'file' | 'ssh-custom' | `ssh:${string}` | `bonjour:${string}` | `manage:${string}`
/** How an add that started on a row ended, shown on that row until the next add there. */
type Outcome =
  | { kind: 'added'; systemdStatus?: SystemdInstallStatus }
  | { kind: 'current' | 'installed'; systemdStatus?: SystemdInstallStatus; uiReloadRequired?: true }
  | { kind: 'systemd'; at: string; status: SystemdInstallStatus }
  | { kind: 'systemd-error'; at: string; code?: string }
  | { kind: 'failed'; code: string }

function systemdFeedbackText(status: SystemdInstallStatus | undefined, attempted = false): string | undefined {
  switch (status) {
    case 'enabled':
      return COPY.systemdEnabled
    case 'enabled-no-linger':
      return attempted ? COPY.systemdRetryNoLinger : COPY.systemdNoLinger
    case 'skipped-external':
      return attempted ? COPY.systemdRetrySkipped : COPY.systemdSkippedExternal
    case 'unavailable':
      return attempted ? COPY.systemdRetryUnavailable : COPY.systemdUnavailable
    case 'failed':
      return attempted ? COPY.systemdRetryFailed : COPY.systemdFailed
    default:
      return undefined
  }
}

// SSH can time out or lose the connection after the remote command has already run.
const UNCONFIRMED_SERVICE = new Set(['failed', 'add-failed', 'ssh-failed', 'ssh-timeout', 'ssh-unreachable'])

function serviceFeedback(status: SystemdInstallStatus | undefined, outcome: Outcome | undefined) {
  if (outcome?.kind === 'systemd-error') {
    const { code, at } = outcome
    if (!code || UNCONFIRMED_SERVICE.has(code)) return { at, tone: 'warn', text: COPY.systemdUnknown, unknown: true }
    return { at, tone: 'error', text: describeAddFailure(code).detail }
  }
  if (!status) return undefined
  const at = outcome?.kind === 'systemd' && outcome.status === status ? outcome.at : undefined
  const tone = status === 'enabled' ? 'ok' : at && status === 'failed' ? 'error' : 'warn'
  return { at, tone, text: systemdFeedbackText(status, !!at) }
}

function ServiceAction({
  retry,
  loading,
  disabled,
  onClick,
}: {
  retry: boolean
  loading: boolean
  disabled: boolean
  onClick: () => void
}) {
  const ref = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    const button = ref.current
    return () => {
      // A change of status moves this action between the warning and the toolbar.
      if (!button || document.activeElement !== button) return
      const drawer = button.closest('[data-computer-tools]')
      queueMicrotask(() => {
        if (drawer?.isConnected && document.activeElement === document.body)
          drawer.querySelector<HTMLButtonElement>('[data-ssh-systemd]')?.focus({ preventScroll: true })
      })
    }
  }, [])
  return (
    <Button
      ref={ref}
      size={retry ? 'xs' : 'sm'}
      variant={retry ? 'secondary' : 'ghost'}
      {...(!retry && { icon: Server, tooltip: COPY.systemdManageTip })}
      data-ssh-systemd=""
      loading={loading}
      loadingLabel={retry ? undefined : COPY.systemdConfiguring}
      disabled={disabled}
      onClick={onClick}>
      {retry ? COPY.systemdCheckRetry : COPY.systemdManage}
    </Button>
  )
}

/** Refusals the person caused and already sees: nothing to report on the row. */
const QUIET = new Set(['canceled', 'add-cancelled'])

/**
 * The state of an add on the row that started it: connecting, then 在那台电脑上确认 with the code to compare; or how it
 * ended: 已添加, or a red label whose hover says what is wrong and the one thing to do.
 */
function AddStatus({ adding, outcome }: { adding: Adding | null; outcome: Outcome | undefined }) {
  if (adding?.stage === 'waiting')
    return (
      <>
        <StatusWord tone="waiting">{COPY.confirmThere}</StatusWord>
        {adding.fingerprint && (
          <span className="computers-code">
            {' '}
            {COPY.verificationCode} {adding.fingerprint}
          </span>
        )}
      </>
    )
  if (adding?.prompt) {
    if (adding.prompt.kind === 'host-key') {
      return <StatusWord tone="waiting">{COPY.sshHostKeyPending}</StatusWord>
    }
    if (adding.prompt.kind === 'macos-install') {
      return (
        <StatusWord tone={adding.prompt.retry ? 'failed' : 'waiting'} role={adding.prompt.retry ? 'alert' : undefined}>
          {adding.prompt.retry ? COPY.macosInstallRetryTitle : COPY.macosInstallTitle}
        </StatusWord>
      )
    }
    if (
      adding.prompt.kind === 'install'
      || adding.prompt.kind === 'update'
      || adding.prompt.kind === 'start-host'
      || adding.prompt.kind === 'restart-host'
    ) {
      const text =
        adding.prompt.kind === 'install'
          ? COPY.installTitle
          : adding.prompt.kind === 'update'
            ? COPY.updateTitle
            : adding.prompt.kind === 'restart-host'
              ? COPY.restartTitle
              : COPY.startTitle
      return <StatusWord tone="waiting">{text}</StatusWord>
    }
    if ('retry' in adding.prompt && adding.prompt.retry) {
      return (
        <StatusWord tone="failed" role="alert">
          {COPY.sshAuthRetry}
        </StatusWord>
      )
    }
    const text =
      adding.prompt.kind === 'passphrase'
        ? COPY.sshPassphraseNeeded
        : adding.prompt.kind === 'otp'
          ? COPY.sshOtpNeeded
          : COPY.sshPasswordNeeded
    return <StatusWord tone="waiting">{text}</StatusWord>
  }
  if (adding)
    return (
      <>
        <StatusWord tone="running">
          {adding.step ? COPY.working[adding.step] : adding.managing ? COPY.reconnecting : COPY.connecting}
          {adding.step === 'transfer' && adding.percent !== undefined ? ` · ${adding.percent}%` : ''}
        </StatusWord>
        {adding.origin ? (
          <span> · {host(adding.origin)}</span>
        ) : adding.sshTarget ? (
          <span> · {COPY.sshLabel(adding.sshTarget)}</span>
        ) : null}
      </>
    )
  if (outcome?.kind === 'added') {
    const sys = systemdFeedbackText(outcome.systemdStatus)
    return (
      <>
        <StatusWord tone="done">{COPY.added}</StatusWord>
        {sys && <span> · {sys}</span>}
      </>
    )
  }
  if (outcome?.kind === 'failed') {
    const failure = describeAddFailure(outcome.code)
    return (
      <Tooltip content={failure.detail}>
        <StatusWord tone="failed" role="alert" tabIndex={0} data-add-failed={outcome.code}>
          {failure.label}
        </StatusWord>
      </Tooltip>
    )
  }
  return null
}

function SshPromptPanel({ prompt, api }: { prompt: SshPromptView; api: ShellComputers }) {
  const [secret, setSecret] = useState('')
  const [installKey, setInstallKey] = useState(false)
  const [configureSystemd, setConfigureSystemd] = useState(false)
  const [submitting, setSubmitting] = useState(false)

  const [failed, setFailed] = useState(false)
  const answer = (input: { accept?: boolean; secret?: string; installKey?: boolean; configureSystemd?: boolean }) => {
    if (submitting || !api.answerSshPrompt) return
    setFailed(false)
    setSubmitting(true)
    void api.answerSshPrompt(prompt.id, input).then(
      result => {
        if (!result.ok) {
          setFailed(true)
          setSubmitting(false)
        }
      },
      () => {
        setFailed(true)
        setSubmitting(false)
      },
    )
  }
  const feedback = failed ? <InlineNotice tone="error">{COPY.actionFailed}</InlineNotice> : null
  if (
    prompt.kind === 'install'
    || prompt.kind === 'macos-install'
    || prompt.kind === 'update'
    || prompt.kind === 'start-host'
    || prompt.kind === 'restart-host'
    || prompt.kind === 'host-key'
  ) {
    const label =
      prompt.kind === 'install'
        ? COPY.installAction
        : prompt.kind === 'macos-install'
          ? COPY.macosInstallAction
          : prompt.kind === 'update'
            ? COPY.updateAction
            : prompt.kind === 'restart-host'
              ? COPY.restartAction
              : prompt.kind === 'host-key'
                ? COPY.sshTrustHost
                : COPY.sshStartAndConnect
    return (
      <div className="computers-ssh-prompt" data-ssh-prompt={prompt.kind}>
        <div className="computers-ssh-host-key" role="status">
          {prompt.kind === 'host-key' ? (
            <>
              <span>{COPY.sshHostKeyLead}</span>
              <code dir="ltr">{prompt.keyFingerprint}</code>
            </>
          ) : prompt.kind === 'macos-install' ? (
            <>
              <span>{COPY.macosInstallLead}</span>
              <span>{COPY.macosInstallApp}</span>
              <span>{COPY.macosInstallSource}</span>
              {prompt.retry && <InlineNotice tone="warn">{COPY.macosInstallRetryHint}</InlineNotice>}
            </>
          ) : 'arch' in prompt ? (
            <>
              <strong>{COPY.artifact(prompt.arch, prompt.version, (prompt.bytes / 1000000).toFixed(1))}</strong>
              {prompt.previousVersion && (
                <span>{prompt.previousVersion === prompt.version ? COPY.sameVersion : COPY.fromVersion(prompt.previousVersion)}</span>
              )}
              <span>{prompt.kind === 'install' ? COPY.installation : COPY.updateNote}</span>
              <span>{COPY.installPath}</span>
              {prompt.runtime && <span>{COPY.installRuntime(prompt.runtime)}</span>}
              {prompt.dropsBundledWeb && <InlineNotice tone="warn">{COPY.updateDropsWeb}</InlineNotice>}
              {prompt.systemdAvailable && (
                <Checkbox
                  checked={configureSystemd}
                  disabled={submitting}
                  onChange={event => setConfigureSystemd(event.target.checked)}
                  label={COPY.installSystemdOptIn}
                />
              )}
            </>
          ) : (
            <span>{prompt.kind === 'restart-host' ? COPY.restartNote : COPY.startNote}</span>
          )}
        </div>
        <div className="computers-ssh-prompt-actions">
          <Button
            size="sm"
            variant="primary"
            data-ssh-trust-host={prompt.kind === 'host-key' ? '' : undefined}
            data-ssh-accept={prompt.kind}
            disabled={submitting}
            onClick={() =>
              answer({
                accept: true,
                ...((prompt.kind === 'install' || prompt.kind === 'update') && prompt.systemdAvailable ? { configureSystemd } : {}),
              })
            }>
            {label}
          </Button>
        </div>
        {feedback}
      </div>
    )
  }
  const placeholder =
    prompt.kind === 'passphrase'
      ? COPY.sshPassphrasePlaceholder
      : prompt.kind === 'otp'
        ? COPY.sshOtpPlaceholder
        : COPY.sshPasswordPlaceholder
  const submit = () => {
    if (submitting || secret.length === 0 || !api.answerSshPrompt) return
    const value = secret
    setSecret('')
    answer({
      secret: value,
      ...('canBootstrapKey' in prompt && prompt.canBootstrapKey ? { installKey } : {}),
    })
  }

  return (
    <div className="computers-ssh-prompt" data-ssh-prompt={prompt.kind}>
      <div className="computers-ssh-prompt-row">
        <input
          type="password"
          inputMode={prompt.kind === 'otp' ? 'numeric' : undefined}
          className="ui-input computers-ssh-secret"
          aria-label={placeholder}
          placeholder={placeholder}
          value={secret}
          autoFocus
          autoComplete="off"
          spellCheck={false}
          disabled={submitting}
          onChange={event => setSecret(event.currentTarget.value)}
          onKeyDown={event => {
            if (event.key === 'Enter') {
              event.preventDefault()
              submit()
            }
          }}
        />
        <Button size="sm" variant="primary" data-ssh-auth-submit="" disabled={submitting || secret.length === 0} onClick={submit}>
          {COPY.sshContinue}
        </Button>
      </div>
      {feedback}
      {'canBootstrapKey' in prompt && prompt.canBootstrapKey && (
        <Checkbox
          className="computers-ssh-bootstrap"
          label={COPY.sshBootstrapKey}
          checked={installKey}
          disabled={submitting}
          onChange={event => setInstallKey(event.currentTarget.checked)}
        />
      )}
    </div>
  )
}

/** An SSH host's target under its alias: `user@host` when the config makes it differ from the alias. */
function sshTarget(item: SshHostView): string | undefined {
  if (!item.user && !item.hostName) return undefined
  return `${item.user ? `${item.user}@` : ''}${item.hostName ?? item.alias}`
}

/**
 * Direct `user@host[:port]` connection row and the SSH aliases main read from `~/.ssh/config` (resolved and cached with
 * `ssh -G`). Adding signs in over ssh, mints a key-bound link on that computer and connects over HTTPS when configured
 * and reachable, otherwise over a managed SSH tunnel. Hosts that look like code-hosting services wait behind 显示全部.
 */
function extractSshHostPart(target: string | undefined): string {
  if (!target) return ''
  const withoutUser = target.includes('@') ? target.slice(target.indexOf('@') + 1) : target
  const bracketClose = withoutUser.lastIndexOf(']')
  const colon = withoutUser.lastIndexOf(':')
  const hostOnly = colon > 0 && (bracketClose < 0 || colon > bracketClose) ? withoutUser.slice(0, colon) : withoutUser
  return hostOnly.replace(/\.+$/u, '').toLowerCase()
}

function SshHosts({
  api,
  active,
  pairedSshTargets,
  adding,
  outcomes,
  start,
  focus,
}: {
  focus: boolean
  active: boolean
  pairedSshTargets: readonly string[]
  api: ShellComputers
  adding: Adding | null
  outcomes: Partial<Record<Source, Outcome>>
  start: (source: Source, run: () => Promise<ComputerResult>) => void
}) {
  const [hosts, setHosts] = useState<SshHostView[]>([])
  const [discovered, setDiscovered] = useState<DiscoveredSshHostView[]>([])
  const [customTarget, setCustomTarget] = useState('')
  const [typedTarget, setTypedTarget] = useState(false)
  const [discoveredRunningTarget, setDiscoveredRunningTarget] = useState<string>()
  const [showAll, setShowAll] = useState(false)
  const customInputRef = useRef<HTMLInputElement | null>(null)
  const hiddenId = useId()
  useEffect(() => {
    if (!api.sshHosts) return undefined
    let active = true
    void api
      .sshHosts()
      .then(next => {
        if (active) setHosts(next)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [api])
  useEffect(() => {
    if (!active || !api.subscribeDiscoveredSsh) {
      setDiscovered([])
      return undefined
    }
    return api.subscribeDiscoveredSsh(next => {
      setDiscovered(next)
    })
  }, [active, api])
  if (!api.addOverSsh) return null
  const addOverSsh = api.addOverSsh
  const activeTarget = adding?.managing ? undefined : (adding?.sshTarget ?? adding?.alias)
  const knownHostNames = new Set<string>([
    ...pairedSshTargets.map(extractSshHostPart).filter(Boolean),
    ...hosts.flatMap(item => [item.alias.toLowerCase(), extractSshHostPart(item.hostName)]).filter(Boolean),
  ])
  const visibleDiscovered = discovered.filter(item => !knownHostNames.has(item.hostName.toLowerCase()))
  const matchesAlias = !typedTarget && activeTarget !== undefined && hosts.some(item => item.alias === activeTarget)
  const matchesDiscovered =
    !typedTarget
    && !matchesAlias
    && activeTarget !== undefined
    && discoveredRunningTarget === activeTarget
    && visibleDiscovered.some(item => item.target === activeTarget)
  const customRunning = adding && activeTarget !== undefined && !matchesAlias && !matchesDiscovered ? adding : null
  const trimmedCustom = customTarget.trim()
  const submitCustom = () => {
    if (!trimmedCustom || adding !== null) return
    setTypedTarget(true)
    setDiscoveredRunningTarget(undefined)
    start('ssh-custom', () => addOverSsh(trimmedCustom))
  }
  const discoveredRow = (item: DiscoveredSshHostView) => {
    const source: Source = `bonjour:${item.hostName.toLowerCase()}`
    const running = matchesDiscovered && activeTarget === item.target ? adding : null
    const outcome = outcomes[source]
    const status = <AddStatus adding={running} outcome={outcome} />
    return (
      <Fragment key={`bonjour:${item.hostName}`}>
        <ObjectRow
          data={{ 'data-ssh-discovered': item.hostName }}
          leading={<IconTile icon={LaptopGlyph} />}
          title={item.name}
          description={running || outcome ? status : COPY.sshNearbyBadge(item.target)}
          label={item.name}
          trailing={
            running ? (
              <Button size="sm" variant="ghost" onClick={() => void api.cancelAdd?.()}>
                {COPY.cancel}
              </Button>
            ) : (
              <span className="computers-actions">
                <Button
                  size="sm"
                  variant="ghost"
                  data-ssh-discovered-fill=""
                  disabled={adding !== null}
                  onClick={() => {
                    setCustomTarget(item.target)
                    customInputRef.current?.focus()
                  }}>
                  {COPY.sshFillTarget}
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  data-ssh-discovered-connect=""
                  disabled={adding !== null}
                  onClick={() => {
                    setTypedTarget(false)
                    setDiscoveredRunningTarget(item.target)
                    start(source, () => addOverSsh(item.target))
                  }}>
                  {COPY.sshAdd}
                </Button>
              </span>
            )
          }
        />
        {running?.prompt && api.answerSshPrompt && <SshPromptPanel key={running.prompt.id} prompt={running.prompt} api={api} />}
      </Fragment>
    )
  }
  const row = (item: SshHostView) => {
    const source: Source = `ssh:${item.alias}`
    const running = matchesAlias && activeTarget === item.alias ? adding : null
    const outcome = outcomes[source]
    const status = <AddStatus adding={running} outcome={outcome} />
    const target = sshTarget(item)
    return (
      <Fragment key={item.alias}>
        <ObjectRow
          data={{ 'data-ssh-host': item.alias }}
          leading={<IconTile icon={TerminalGlyph} />}
          title={item.alias}
          description={running || outcome ? status : target}
          dim={item.hidden}
          label={item.alias}
          trailing={
            running ? (
              <Button size="sm" variant="ghost" onClick={() => void api.cancelAdd?.()}>
                {COPY.cancel}
              </Button>
            ) : (
              <span className="computers-actions">
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={adding !== null}
                  onClick={() => {
                    setTypedTarget(false)
                    setDiscoveredRunningTarget(undefined)
                    start(source, () => addOverSsh(item.alias))
                  }}>
                  {COPY.sshAdd}
                </Button>
              </span>
            )
          }
        />
        {running?.prompt && api.answerSshPrompt && <SshPromptPanel key={running.prompt.id} prompt={running.prompt} api={api} />}
      </Fragment>
    )
  }
  const shown = hosts.filter(item => !item.hidden)
  const hidden = hosts.filter(item => item.hidden)
  // A hidden host that is being added stays in sight.
  const open = showAll || (matchesAlias && hidden.some(item => item.alias === activeTarget))
  return (
    <SettingsGroup title={COPY.sshHosts}>
      <SettingsRow
        className="computers-ssh-custom"
        leading={<IconTile icon={TerminalGlyph} />}
        title={COPY.sshCustomTitle}
        description={
          customRunning || outcomes['ssh-custom'] ? <AddStatus adding={customRunning} outcome={outcomes['ssh-custom']} /> : undefined
        }
        trailing={
          <div className="computers-ssh-input-row">
            <input
              ref={customInputRef}
              type="text"
              className="ui-input computers-ssh-field"
              aria-label={COPY.sshCustomTitle}
              autoFocus={focus}
              value={customRunning?.sshTarget ?? customTarget}
              placeholder={COPY.sshCustomPlaceholder}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              readOnly={!!customRunning}
              disabled={adding !== null && !customRunning}
              title={customRunning?.sshTarget}
              onChange={event => setCustomTarget(event.currentTarget.value)}
              onKeyDown={event => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                  event.preventDefault()
                  submitCustom()
                }
              }}
            />
            {customRunning ? (
              <Button size="sm" variant="ghost" onClick={() => void api.cancelAdd?.()}>
                {COPY.cancel}
              </Button>
            ) : (
              <>
                <Button
                  size="sm"
                  variant="secondary"
                  data-ssh-custom-connect=""
                  disabled={adding !== null || trimmedCustom.length === 0}
                  onClick={submitCustom}>
                  {COPY.sshConnect}
                </Button>
              </>
            )}
          </div>
        }
      />
      {customRunning?.prompt && api.answerSshPrompt && (
        <SshPromptPanel key={customRunning.prompt.id} prompt={customRunning.prompt} api={api} />
      )}
      {visibleDiscovered.map(discoveredRow)}
      {shown.map(row)}
      {hidden.length > 0 && (
        <>
          <NavRow
            className="computers-show-all"
            title={COPY.showAll}
            value={hidden.length}
            disclosure={{ expanded: open, controls: hiddenId }}
            onClick={() => setShowAll(value => !value)}
          />
          <Collapse open={open} id={hiddenId} lazy>
            {hidden.map(row)}
          </Collapse>
        </>
      )}
    </SettingsGroup>
  )
}

/** What a state asks of the person, behind ⓘ. */
const STATE_DETAIL: Partial<Record<ComputerView['state'], 'removed' | 'identityChanged' | 'invalidCert' | 'renewedCert' | 'updateFirst'>> =
  {
    revoked: 'removed',
    'wrong-host': 'identityChanged',
    'cert-error': 'invalidCert',
    'cert-changed': 'renewedCert',
    outdated: 'updateFirst',
  }

/**
 * 设置 › 电脑 in the desktop app: this Mac and the other computers it reaches, their states, and adding and removing
 * them. 添加电脑 opens the ways to add in place: 粘贴链接 (main reads the clipboard on that click; the page never sees the
 * link), 选择文件… (a connection file, read by main) and the SSH hosts. Each way shows its progress, the code to compare
 * and how it ended on its own row. Another computer's page lists and opens them only.
 */
/** What removing a computer takes away, beyond the saved connection: said before the button, not found out after. */
function removeWarnings(computer: ComputerView, bound: readonly string[]): string[] {
  const shown = bound.slice(0, 5).join(COPY.listSeparator) + (bound.length > 5 ? '…' : '')
  return [
    bound.length > 0 ? COPY.removeBound(shown) : '',
    // Work this Mac follows there is only known while that computer runs something.
    (computer.running ?? 0) > 0 || (computer.waiting?.length ?? 0) > 0 ? COPY.removeDelegations : '',
  ].filter(Boolean)
}

function sameSshReadiness(a: ShellSshReadinessView | undefined, b: ShellSshReadinessView): boolean {
  return Boolean(
    a
    && a.remoteLogin === b.remoteLogin
    && a.cli === b.cli
    && a.targets.length === b.targets.length
    && a.targets.every((target, index) => target === b.targets[index]),
  )
}

function classifySshTargetLabel(target: string): string {
  if (/\.local$/iu.test(target)) return COPY.sshTargetHostname
  if (/^[^@]+@100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./u.test(target)) return COPY.sshTargetTailscale
  return COPY.sshTargetLanIp
}

type LocalSshActionError = 'localSshReadFailed' | 'localSshSharingFailed' | 'localSshLinkFailed' | 'localSshCopyFailed'

function LocalSshDrawer({
  id,
  cached,
  onUpdate,
}: {
  id: string
  cached: ShellSshReadinessView | undefined
  onUpdate: (next: ShellSshReadinessView) => void
}) {
  const shell = currentShell()
  const readiness = shell?.sshReadiness
  const cli = shell?.cli
  const [linking, setLinking] = useState(false)
  const [copiedTarget, setCopiedTarget] = useState('')
  const [actionError, setActionError] = useState<LocalSshActionError>()
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(
    () => () => {
      if (copyTimer.current !== undefined) clearTimeout(copyTimer.current)
    },
    [],
  )

  useEffect(() => {
    if (!readiness) return undefined
    let active = true
    const refresh = () => {
      void readiness
        .get()
        .then(next => {
          if (!active) return
          if (next) {
            setActionError(current => (current === 'localSshReadFailed' ? undefined : current))
            onUpdate(next)
          } else {
            setActionError('localSshReadFailed')
          }
        })
        .catch(() => {
          if (active) setActionError('localSshReadFailed')
        })
    }
    refresh()
    window.addEventListener('focus', refresh)
    return () => {
      active = false
      window.removeEventListener('focus', refresh)
    }
  }, [readiness, onUpdate])

  if (!readiness) return null
  if (!cached) {
    return (
      <div id={id} className="computers-ssh-drawer" data-local-ssh-drawer="">
        {actionError ? (
          <InlineNotice tone="error">{COPY[actionError]}</InlineNotice>
        ) : (
          <div className="computers-ssh-strip" role="status">
            <StatusWord tone="running">{COPY.localSshChecking}</StatusWord>
          </div>
        )}
      </div>
    )
  }
  const state = cached
  const cliReady = state.cli === 'bundled' || state.cli === 'linked'
  const cliFailed = state.cli === 'occupied' || state.cli === 'host-mismatch' || state.cli === 'runtime-incompatible'
  const cliStateText = cliReady
    ? COPY.localCliStateReady
    : state.cli === 'unlinked'
      ? COPY.localCliStateUnlinked
      : state.cli === 'occupied'
        ? COPY.localCliStateOccupied
        : state.cli === 'host-mismatch'
          ? COPY.localCliStateHostMismatch
          : state.cli === 'runtime-incompatible'
            ? COPY.localCliStateRuntimeIncompatible
            : COPY.localCliStateUnavailable
  const cliHint = cliReady
    ? undefined
    : state.cli === 'unlinked'
      ? COPY.localCliHintUnlinked
      : state.cli === 'occupied'
        ? COPY.localCliHintOccupied
        : state.cli === 'host-mismatch'
          ? COPY.localCliHintHostMismatch
          : state.cli === 'runtime-incompatible'
            ? COPY.localCliHintRuntimeIncompatible
            : COPY.localCliHintUnavailable

  return (
    <div id={id} className="computers-ssh-drawer" data-local-ssh-drawer="">
      <div className="computers-ssh-strip" role="status">
        <div className="computers-ssh-item">
          <div className="computers-ssh-item-head">
            <span className="computers-ssh-item-title">{COPY.remoteLoginLabel}</span>
            <StatusWord tone={state.remoteLogin === 'on' ? 'done' : 'warn'}>
              {state.remoteLogin === 'on' ? COPY.remoteLoginStateOn : COPY.remoteLoginStateOff}
            </StatusWord>
          </div>
          {state.remoteLogin === 'off' && <span className="computers-ssh-item-note">{COPY.remoteLoginHint}</span>}
        </div>
        {state.remoteLogin === 'off' && (
          <Button
            size="xs"
            variant="secondary"
            data-open-sharing-settings=""
            onClick={() => {
              setActionError(undefined)
              void readiness
                .openSharingSettings()
                .then(opened => {
                  if (!opened) setActionError('localSshSharingFailed')
                })
                .catch(() => setActionError('localSshSharingFailed'))
            }}>
            {COPY.openSharing}
          </Button>
        )}
      </div>
      <div className="computers-ssh-strip" role="status" data-local-ssh-cli-status={cliReady ? 'ready' : state.cli}>
        <div className="computers-ssh-item">
          <div className="computers-ssh-item-head">
            <span className="computers-ssh-item-title">{COPY.localCliLabel}</span>
            <StatusWord tone={cliReady ? 'done' : cliFailed ? 'failed' : 'warn'}>{cliStateText}</StatusWord>
          </div>
          {cliHint && <span className="computers-ssh-item-note">{cliHint}</span>}
        </div>
        {state.cli === 'unlinked' && cli && (
          <Button
            size="xs"
            variant="secondary"
            data-local-ssh-link-cli=""
            disabled={linking}
            onClick={() => {
              setLinking(true)
              setActionError(undefined)
              void cli
                .install()
                .then(async installed => {
                  const next = await readiness.get().catch(() => undefined)
                  if (next) onUpdate(next)
                  if (
                    !installed
                    || installed.error
                    || (installed.status !== 'linked' && next?.cli !== 'linked' && next?.cli !== 'occupied')
                  ) {
                    setActionError('localSshLinkFailed')
                  }
                })
                .catch(() => setActionError('localSshLinkFailed'))
                .finally(() => setLinking(false))
            }}>
            {linking ? COPY.linkingCli : COPY.linkCli}
          </Button>
        )}
      </div>
      {state.targets.map(target => (
        <div key={target} className="computers-ssh-strip">
          <div className="computers-ssh-target-line">
            <span className="computers-ssh-target-kind">{classifySshTargetLabel(target)}</span>
            <code className="computers-ssh-address" dir="ltr">
              {target}
            </code>
          </div>
          <Button
            size="xs"
            variant="secondary"
            icon={CopyGlyph}
            data-copy-ssh-target={target}
            tooltip={COPY.localSshGuide}
            onClick={() => {
              setActionError(undefined)
              void writeClipboard(target)
                .then(() => {
                  setCopiedTarget(target)
                  if (copyTimer.current !== undefined) clearTimeout(copyTimer.current)
                  copyTimer.current = setTimeout(() => {
                    copyTimer.current = undefined
                    setCopiedTarget(current => (current === target ? '' : current))
                  }, 1800)
                })
                .catch(() => setActionError('localSshCopyFailed'))
            }}>
            {copiedTarget === target ? COPY.copiedSshAddress : COPY.copySshAddress}
          </Button>
        </div>
      ))}
      {actionError && <InlineNotice tone="error">{COPY[actionError]}</InlineNotice>}
    </div>
  )
}

export function ComputersSettings({
  onSwitched,
  initialAdd = false,
  initialComputer,
  onOpenRemoteSection,
  onOpenRemoteAddProject,
  onSwitchHost,
  boundAgents,
}: {
  /** The names of this Mac's Agents whose work computer is `hostId`: removing that computer strands them. */
  boundAgents?: (hostId: string) => string[]
  onSwitched?: (() => void) | undefined
  initialAdd?: boolean | undefined
  initialComputer?: string | undefined
  /** Opens a Host-scoped Settings section in place for `hostId` without closing Settings. */
  onOpenRemoteSection?: (hostId: string, section: SettingsSection) => void
  /** Opens the remote folder picker dialog in place over the current Settings modal. */
  onOpenRemoteAddProject?: (hostId: string) => void
  /** Switches the active computer inside Mac's unified single-shell workbench. */
  onSwitchHost?: (hostId: string) => void
}) {
  useLocale()
  const api = shellComputers()
  const [view, setView] = useSectionRead('computers')
  const [listFailed, setListFailed] = useState(false)
  const [removedComputer, setNotice] = useState('')
  const [localSshOpen, setLocalSshOpen] = useState(false)
  const [localSshCached, setLocalSshCached] = useState<ShellSshReadinessView>()
  const updateLocalSshCached = useRef((next: ShellSshReadinessView) => {
    setLocalSshCached(prev => (sameSshReadiness(prev, next) ? prev : next))
  }).current
  const localSshId = useId()
  // One per computer removed in this visit: the second removal must not take the first one's warning away.
  const [keyLeftOn, setKeyLeftOn] = useState<string[]>([])
  const [expanded, setExpanded] = useState(initialComputer)
  const [panel, setPanel] = useState(initialAdd)
  /** The row a link or file add started on: main's progress names an SSH alias, but not these two. */
  const [started, setStarted] = useState<'clipboard' | 'file' | null>(null)
  const [outcomes, setOutcomes] = useState<Partial<Record<Source, Outcome>>>({})
  const [systemdByHost, setSystemdByHost] = useState<Record<string, SystemdInstallStatus>>({})
  const [serviceTarget, setServiceTarget] = useState<string>()
  const [configuringHost, setConfiguringHost] = useState<string>()
  const [trustFailures, setTrustFailures] = useState<Record<string, string>>({})
  const [diagDialog, setDiagDialog] = useState<{ kind: 'doctor' | 'logs'; hostId: string; name: string } | null>(null)
  const panelId = useId()
  const notice = removedComputer ? COPY.removeThere(removedComputer) : ''
  // Setting up the background service happens on this page: keep its outcome for the lid check after a relaunch.
  useEffect(() => {
    if (view) rememberComputerStays(view)
  }, [view])
  const [removing, setRemoving] = useState<ComputerView | null>(null)
  const targetReady = !!initialComputer && view?.computers.some(item => item.hostId === initialComputer)
  useEffect(() => {
    if (!targetReady) return
    const row = Array.from(document.querySelectorAll<HTMLElement>('.settings-page [data-computer]')).find(
      node => node.dataset.computer === initialComputer,
    )
    const action = row?.querySelector<HTMLElement>('[data-ssh-reconnect],[data-ssh-tools]') ?? row?.querySelector<HTMLElement>('button')
    action?.focus({ preventScroll: true })
    row?.scrollIntoView({ block: 'center' })
  }, [initialComputer, targetReady])
  useEffect(() => {
    if (!api) return undefined
    let active = true
    void api
      .list()
      .then(next => {
        if (active && next) setView(next)
        else if (active) setListFailed(true)
      })
      .catch(() => {
        if (active) setListFailed(true)
      })
    const stop = api.subscribe(next => {
      if (active) setView(next)
    })
    return () => {
      active = false
      stop()
    }
  }, [api, setView])
  if (!api) return null
  if (!view && listFailed) return <InlineNotice tone="error">{COPY.readFailed}</InlineNotice>
  const clearOutcome = (source: Source) => {
    setOutcomes(current => {
      const next = { ...current }
      delete next[source]
      return next
    })
  }
  const start = (source: Source, run: () => Promise<ComputerResult>) => {
    setNotice('')
    clearOutcome(source)
    if (source === 'clipboard' || source === 'file') setStarted(source)
    const settle = (outcome: Outcome | undefined) => {
      if (source === 'clipboard' || source === 'file') setStarted(null)
      if (outcome) setOutcomes(current => ({ ...current, [source]: outcome }))
    }
    void run().then(
      result => {
        if (result.ok && result.hostId && result.systemdStatus) {
          const hostId = result.hostId
          const nextSystemd = result.systemdStatus
          setSystemdByHost(current => ({ ...current, [hostId]: nextSystemd }))
        }
        const isSshSource = source.startsWith('ssh') || source.startsWith('bonjour:')
        if (result.ok && result.hostId && isSshSource) {
          setExpanded(result.hostId)
          const hostId = result.hostId
          void api
            .list()
            .then(latest => {
              if (latest?.computers.some(item => item.hostId === hostId && item.sshTarget)) setPanel(false)
            })
            .catch(() => {})
        }
        settle(
          result.ok
            ? {
                kind: result.update ?? 'added',
                ...(result.systemdStatus ? { systemdStatus: result.systemdStatus } : {}),
                ...(result.uiReloadRequired ? { uiReloadRequired: true } : {}),
              }
            : QUIET.has(result.error ?? '')
              ? undefined
              : { kind: 'failed', code: result.error || (isSshSource ? 'ssh-failed' : 'add-failed') },
        )
      },
      () =>
        settle({
          kind: 'failed',
          code: source.startsWith('ssh') || source.startsWith('bonjour:') ? 'ssh-failed' : 'add-failed',
        }),
    )
  }
  // The confirmation must close immediately so SSH prompts and cancellation remain reachable in the drawer.
  const configureService = async (hostId: string) => {
    const source = `manage:${hostId}` as const
    setNotice('')
    clearOutcome(source)
    setConfiguringHost(hostId)
    let result: ComputerResult | undefined
    try {
      result = await api.manageSsh!(hostId, 'systemd')
    } catch {
      // A rejected bridge call has no trusted error code or receipt.
    } finally {
      setConfiguringHost(undefined)
    }
    if (result && !result.ok && QUIET.has(result.error)) return
    const at = new Date().toTimeString().slice(0, 8)
    const status = result?.ok && result.hostId === hostId ? result.systemdStatus : undefined
    if (status) setSystemdByHost(current => ({ ...current, [hostId]: status }))
    const outcome: Outcome = status
      ? { kind: 'systemd', status, at }
      : { kind: 'systemd-error', at, ...(result && !result.ok && { code: result.error }) }
    setOutcomes(current => ({ ...current, [source]: outcome }))
  }
  // Cover the gaps before main publishes progress and between its last notification and the reply.
  const adding: Adding | null = view?.adding ?? (configuringHost ? { stage: 'ssh', managing: configuringHost } : null)
  // An add of a link or file in progress: on the row it started on, or 粘贴链接's after a reload.
  const linkAdding = adding && !adding.managing && !adding.alias && !adding.sshTarget ? adding : null
  const linkRow = linkAdding ? (started ?? 'clipboard') : started
  const panelOpen = panel || (adding !== null && !adding.managing)
  const remote = view?.computers.filter(computer => !computer.local) ?? []
  const serviceComputer = serviceTarget ? remote.find(item => item.hostId === serviceTarget) : undefined
  const statusOf = (source: 'clipboard' | 'file'): ReactNode =>
    (linkRow === source && linkAdding) || outcomes[source] ? (
      <AddStatus adding={linkRow === source ? linkAdding : null} outcome={outcomes[source]} />
    ) : undefined
  const addRow = (source: 'clipboard' | 'file', icon: typeof FileGlyph, title: string, tip: string, action: string) => {
    const running = linkRow === source ? linkAdding : null
    return (
      <SettingsRow
        key={source}
        className="computers-add-way"
        leading={<IconTile icon={icon} />}
        title={title}
        tip={tip}
        description={statusOf(source)}
        trailing={
          running ? (
            <Button size="sm" variant="ghost" onClick={() => void api.cancelAdd?.()}>
              {COPY.cancel}
            </Button>
          ) : (
            <Button
              size="sm"
              variant={source === 'clipboard' ? 'primary' : 'secondary'}
              disabled={adding !== null || started !== null}
              onClick={() => start(source, () => api.add!(source))}>
              {action}
            </Button>
          )
        }
      />
    )
  }
  return (
    <>
      <SettingsGroup
        title={COPY.listTitle}
        meta={
          api.add ? (
            <Button
              size="sm"
              variant={panelOpen ? 'secondary' : 'primary'}
              icon={Plus}
              aria-expanded={panelOpen}
              aria-controls={panelId}
              onClick={() => setPanel(value => !value || adding !== null)}>
              {COPY.add}
            </Button>
          ) : undefined
        }>
        {!view && <SkeletonRows count={1} lead={32} />}
        {view?.computers.map(computer => {
          const state = computerState(computer)
          const parts = computer.local
            ? [COPY.updateWithApp]
            : [
                computer.origin ? `HTTPS · ${host(computer.origin)}` : undefined,
                computer.sshTarget ? COPY.sshLabel(computer.sshTarget) : undefined,
                computer.version ? `v${computer.version}` : undefined,
              ].filter((part): part is string => Boolean(part))
          const trustFailure = trustFailures[computer.hostId]
          const manage = `manage:${computer.hostId}` as const
          const outcome = outcomes[manage]
          const configuring = configuringHost === computer.hostId
          const busy = adding?.managing === computer.hostId ? adding : null
          const toolsOpen = expanded === computer.hostId || !!busy
          const canManage = computer.sshTarget && api.manageSsh
          const effectiveSystemd = systemdByHost[computer.hostId] ?? computer.systemdStatus
          const feedback = toolsOpen ? serviceFeedback(effectiveSystemd, outcome) : undefined
          const systemdWarning = effectiveSystemd && effectiveSystemd !== 'enabled'
          const canCheckSystemd = Boolean(!computer.directoryVersion || computer.sshAllowed)
          const showServiceAction = configuring || (computer.state === 'online' && canCheckSystemd)
          const serviceAction = toolsOpen && showServiceAction && (
            <ServiceAction
              retry={!!systemdWarning}
              loading={configuring}
              disabled={!!adding}
              onClick={() => setServiceTarget(computer.hostId)}
            />
          )
          const showProgress = !configuring || !!busy?.prompt || !!busy?.step
          const cancel = busy && (
            <Button size="sm" variant="ghost" disabled={!view?.adding} onClick={() => void api.cancelAdd?.()}>
              {COPY.cancel}
            </Button>
          )
          const reconnect = () => {
            if (!api.manageSsh || adding) return
            setExpanded(computer.hostId)
            start(manage, () => api.manageSsh!(computer.hostId, 'reconnect'))
          }
          const openTool = (open: () => Promise<ComputerResult>) =>
            start(manage, async () => {
              const result = await open()
              // Settings is a modal. Release it only after the destination accepted the switch.
              if (result.ok) onSwitched?.()
              return result
            })
          return (
            <Fragment key={computer.hostId}>
              <ObjectRow
                data={{ 'data-computer': computer.hostId }}
                leading={<IconTile icon={LaptopGlyph} />}
                title={computer.local ? COPY.thisMac : computer.name}
                description={
                  trustFailure ? (
                    <Tooltip content={describeFailure(0, trustFailure)}>
                      <StatusWord tone="failed" role="alert" tabIndex={0}>
                        {COPY.trustFailed}
                      </StatusWord>
                    </Tooltip>
                  ) : (
                    <span className="computers-row-meta">
                      <StatusWord tone={state.tone}>{state.text}</StatusWord>
                      {parts.length > 0 && <span>· {parts.join(' · ')}</span>}
                      {systemdWarning && computer.state === 'online' && (
                        <>
                          <Tooltip
                            content={effectiveSystemd === 'failed' ? COPY.systemdNotPersistentTip : systemdFeedbackText(effectiveSystemd)}>
                            <StatusWord tone="waiting" tabIndex={0}>
                              {effectiveSystemd === 'enabled-no-linger'
                                ? COPY.loginOnly
                                : effectiveSystemd === 'skipped-external'
                                  ? COPY.externalService
                                  : COPY.systemdNotPersistent}
                            </StatusWord>
                          </Tooltip>
                        </>
                      )}
                    </span>
                  )
                }
                dim={!computer.local && computer.state !== 'online' && computer.state !== 'connecting'}
                label={computer.local ? COPY.thisMac : computer.name}
                trailing={
                  <span className="computers-actions">
                    {computer.local && location.hostname === 'app' && currentShell()?.sshReadiness && (
                      <Button
                        size="sm"
                        variant="secondary"
                        aria-expanded={localSshOpen}
                        aria-controls={localSshId}
                        data-local-ssh-toggle=""
                        onClick={() => setLocalSshOpen(value => !value)}>
                        {COPY.localSshToggle}
                      </Button>
                    )}
                    {canManage && computer.state === 'offline' && (
                      <Button size="sm" variant="secondary" data-ssh-reconnect="" disabled={!!adding} onClick={reconnect}>
                        {COPY.retry}
                      </Button>
                    )}
                    {/* Its own window is the way to a computer whose Latch differs, and the only one from another computer's window. */}
                    {location.hostname === 'app'
                      && !computer.local
                      && onSwitchHost
                      && !needsOwnWindow(computer)
                      && (computer.state !== 'offline' || !canManage) && (
                        <Button
                          size="sm"
                          variant="secondary"
                          data-computer-switch=""
                          onClick={() => {
                            onSwitchHost(computer.hostId)
                            onSwitched?.()
                          }}>
                          {COPY.switchTo}
                        </Button>
                      )}
                    {canManage && (
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-expanded={toolsOpen}
                        data-ssh-tools=""
                        disabled={configuring}
                        onClick={() => setExpanded(toolsOpen ? undefined : computer.hostId)}>
                        {COPY.manage}
                      </Button>
                    )}
                    {(!computer.local || location.hostname !== 'app') && (
                      <Button size="sm" variant="ghost" data-computer-open-window="" onClick={() => void api.open(computer.hostId)}>
                        {COPY.open}
                      </Button>
                    )}
                    {computer.state === 'cert-changed' && api.trustCertificate && (
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => {
                          setTrustFailures(({ [computer.hostId]: _, ...rest }) => rest)
                          void api.trustCertificate!(computer.hostId).then(result => {
                            if (!result.ok)
                              setTrustFailures(current => ({ ...current, [computer.hostId]: result.error || 'certificate-refused' }))
                          })
                        }}>
                        {COPY.trust}
                      </Button>
                    )}
                    {!computer.local && api.remove && (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="computers-remove-btn"
                        onClick={() => {
                          setNotice('')
                          setRemoving(computer)
                        }}>
                        {COPY.remove}
                      </Button>
                    )}
                  </span>
                }
              />
              {computer.local && location.hostname === 'app' && localSshOpen && (
                <LocalSshDrawer id={localSshId} cached={localSshCached} onUpdate={updateLocalSshCached} />
              )}
              {canManage && toolsOpen && (
                <div className="computers-ssh-drawer" data-computer-tools={computer.hostId}>
                  {computer.sshAuth && (
                    <div className="computers-ssh-strip" data-tone="warn">
                      <span className="computers-ssh-strip-text">
                        {computer.sshAuth === 'temporary' ? COPY.temporary : COPY.keyUnverified}
                      </span>
                      <Button size="xs" variant="secondary" disabled={!!adding} onClick={reconnect}>
                        {COPY.retry}
                      </Button>
                    </div>
                  )}
                  {feedback && (
                    <div
                      className="computers-ssh-strip"
                      data-systemd-status={effectiveSystemd}
                      data-lock={feedback.unknown ? '' : undefined}
                      role={feedback.tone === 'error' ? 'alert' : 'status'}
                      data-tone={configuring ? undefined : feedback.tone}>
                      <span className="computers-ssh-strip-text">
                        {feedback.at && `${feedback.at} · `}
                        {configuring && systemdWarning ? COPY.systemdConfiguring : feedback.text}
                      </span>
                      {serviceAction && (
                        <span className="computers-actions">
                          {serviceAction}
                          {!showProgress && cancel}
                        </span>
                      )}
                    </div>
                  )}
                  {busy && showProgress && (
                    <>
                      <div className="computers-actions" role="status">
                        <AddStatus adding={busy} outcome={undefined} />
                        {cancel}
                      </div>
                      {busy.prompt && <SshPromptPanel key={busy.prompt.id} prompt={busy.prompt} api={api} />}
                    </>
                  )}
                  {(!busy || (configuring && !feedback)) && (
                    <>
                      {outcome?.kind === 'failed' && <InlineNotice tone="error">{describeAddFailure(outcome.code).detail}</InlineNotice>}
                      <div className="computers-tools-bar">
                        {computer.state === 'online' && computer.sshAllowed && (
                          <div className="computers-tools-group">
                            <Button
                              size="sm"
                              variant="secondary"
                              icon={FolderPlus}
                              data-ssh-project=""
                              disabled={configuring}
                              onClick={() => onOpenRemoteAddProject?.(computer.hostId)}>
                              {COPY.project}
                            </Button>
                            <Button
                              size="sm"
                              variant="secondary"
                              icon={SlidersHorizontal}
                              data-ssh-harnesses=""
                              disabled={configuring}
                              onClick={() => onOpenRemoteSection?.(computer.hostId, 'engines')}>
                              {COPY.harnesses}
                            </Button>
                            {onOpenRemoteSection && (
                              <Button
                                size="sm"
                                variant="secondary"
                                icon={ModelGlyph}
                                data-ssh-providers=""
                                disabled={configuring}
                                onClick={() => onOpenRemoteSection(computer.hostId, 'providers')}>
                                {COPY.providers}
                              </Button>
                            )}
                            {api.sshTools && (
                              <Button
                                size="sm"
                                variant="secondary"
                                icon={TerminalGlyph}
                                disabled={configuring}
                                onClick={() => openTool(() => api.sshTools!.show(computer.hostId))}>
                                {COPY.sshTools}
                              </Button>
                            )}
                          </div>
                        )}
                        <div className="computers-tools-maintenance">
                          {shellRemoteControlFor(computer.hostId)?.doctor && (
                            <Button
                              size="sm"
                              variant="ghost"
                              icon={Activity}
                              data-ssh-doctor=""
                              disabled={!!adding}
                              onClick={() => setDiagDialog({ kind: 'doctor', hostId: computer.hostId, name: computer.name })}>
                              {COPY.doctor}
                            </Button>
                          )}
                          {shellRemoteControlFor(computer.hostId)?.logs && (
                            <Button
                              size="sm"
                              variant="ghost"
                              icon={FileText}
                              data-ssh-logs=""
                              disabled={!!adding}
                              onClick={() => setDiagDialog({ kind: 'logs', hostId: computer.hostId, name: computer.name })}>
                              {COPY.logs}
                            </Button>
                          )}
                          {!feedback && serviceAction}
                          {!feedback && !showProgress && cancel}
                          {computer.state === 'online' && canCheckSystemd && (
                            <Button
                              size="sm"
                              variant="ghost"
                              icon={RefreshCw}
                              disabled={!!adding}
                              onClick={() => start(manage, () => api.manageSsh!(computer.hostId, 'update'))}>
                              {COPY.update}
                            </Button>
                          )}
                        </div>
                      </div>
                      {outcome?.kind === 'current' && (
                        <p className="computers-tools-outcome" role="status">
                          {COPY.currentVersion}
                        </p>
                      )}
                      {outcome?.kind === 'installed' && (
                        <p className="computers-tools-outcome" role="status">
                          {COPY.updatedVersion}
                          {outcome.uiReloadRequired ? ` ${COPY.updatedReloadHint}` : ''}
                        </p>
                      )}
                    </>
                  )}
                </div>
              )}
            </Fragment>
          )
        })}
      </SettingsGroup>
      {api.add && (
        <Collapse open={panelOpen} id={panelId} lazy className="computers-add-panel" data-computers-add="">
          <SshHosts
            api={api}
            active={panelOpen}
            pairedSshTargets={remote.flatMap(item => (item.sshTarget ? [item.sshTarget] : []))}
            adding={adding}
            outcomes={outcomes}
            start={start}
            focus={initialAdd}
          />
          <SettingsGroup>
            {addRow('clipboard', CopyGlyph, COPY.link, COPY.linkTip, COPY.paste)}
            {addRow('file', FileGlyph, COPY.file, COPY.fileTip(`${LATCH_COMMAND} device invite --code-file`), COPY.chooseFile)}
          </SettingsGroup>
        </Collapse>
      )}
      {remote.flatMap(computer => {
        const detail = STATE_DETAIL[computer.state]
        return detail
          ? [
              <NoteLine
                key={computer.hostId}
                brief={{
                  label: COPY.state(computer.name, computerState(computer).text),
                  detail: detail === 'removed' && computer.reason === 'credential-missing' ? COPY.credentialMissing : COPY[detail],
                }}
              />,
            ]
          : []
      })}
      {view && remote.length === 0 && !adding && api.add && <p className="settings-caption">{COPY.empty}</p>}
      {view?.problem === 'credentials' && <InlineNotice tone="error">{COPY.credentialsUnavailable}</InlineNotice>}
      {notice && <InlineNotice>{notice}</InlineNotice>}
      {keyLeftOn.map(name => (
        <InlineNotice key={name} tone="warn" onClose={() => setKeyLeftOn(names => names.filter(item => item !== name))}>
          <span data-key-left-there>{COPY.keyLeftThere(name)}</span>
        </InlineNotice>
      ))}
      {serviceComputer && api.manageSsh && (
        <ConfirmDialog
          title={COPY.systemdConfirmTitle(serviceComputer.name)}
          confirmLabel={COPY.systemdConfirm}
          message={COPY.systemdDetails}
          extra={<p className="computers-service-file">{COPY.systemdFile}</p>}
          onClose={() => setServiceTarget(undefined)}
          onConfirm={async () => {
            if (adding || serviceComputer.state !== 'online' || (serviceComputer.directoryVersion && !serviceComputer.sshAllowed)) {
              throw new MessageError(() => describeAddFailure(adding ? 'busy' : 'ssh-host-unavailable').detail)
            }
            void configureService(serviceComputer.hostId)
          }}
        />
      )}
      {removing && api.remove && (
        <ConfirmDialog
          title={COPY.removeTitle(removing.name)}
          danger
          confirmLabel={COPY.remove}
          message={COPY.removeDetails}
          extra={removeWarnings(removing, boundAgents?.(removing.hostId) ?? []).map(text => (
            <InlineNotice key={text} tone="warn">
              {text}
            </InlineNotice>
          ))}
          onClose={() => {
            setRemoving(null)
          }}
          onConfirm={async () => {
            const result = await api.remove!(removing.hostId)
            if (!result.ok) throw new MessageError(() => describeFailure(0, result.error))
            setSystemdByHost(current => {
              const next = { ...current }
              delete next[removing.hostId]
              return next
            })
            clearOutcome(`manage:${removing.hostId}`)
            if (!result.revokedThere) setNotice(removing.name)
            if (result.keyLeftThere) setKeyLeftOn(names => [...names.filter(item => item !== removing.name), removing.name])
          }}
        />
      )}
      {diagDialog
        && (() => {
          const remote = shellRemoteControlFor(diagDialog.hostId)
          if (!remote) return null
          return diagDialog.kind === 'doctor' ? (
            <RemoteDoctorDialog computerName={diagDialog.name} remote={remote} onClose={() => setDiagDialog(null)} />
          ) : (
            <RemoteLogsDialog computerName={diagDialog.name} remote={remote} onClose={() => setDiagDialog(null)} />
          )
        })()}
    </>
  )
}
