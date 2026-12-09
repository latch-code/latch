---
description: 已配对 iPhone 的锁屏通知、实时活动、Apple 凭据配置与重新验证待办。
sources:
  - apps/host/src/apple-push.ts
  - apps/host/src/native-push.ts
  - apps/host/src/notifications.ts
  - native/ios/App/Conversation/Drawers.swift
  - native/ios/App/Inbox/PhoneQuestionReminders.swift
  - native/ios/App/Root/PhonePush.swift
  - native/ios/App/Root/QuestionLiveActivity.swift
  - native/ios/Shared/LatchQuestionAttributes.swift
  - native/ios/QuestionWidget/LatchQuestionWidget.swift
---
# iPhone 锁屏提醒与灵动岛

已配对的 iPhone 可以订阅这台 Host 的待审批、待回答提醒，以及会话完成或异常结束的提醒。手机与 Host 不需要同时打开 Latch 的会话页。Host 直接连 Apple Push Notification service（APNs），需要互联网和与 App 签名团队匹配的 APNs 凭据。默认关闭，不需要另建通知中转服务。

## 配置

1. 在 Apple Developer 账号下为 App ID `codes.latch.ios` 启用 Push Notifications，用相同团队的描述文件给 App 签名安装。模拟器构建、未签名 App、其他团队的 APNs 密钥不能验证真实投递。
2. 在 Host 数据目录的 `identity` 子目录创建私有文件 `apns.json`。文件归当前系统用户，权限为 0600。用本地编辑器填写 Apple 提供的 Team ID、Key ID 和整段 P-256 私钥。JSON 中的换行用 `\n` 表示。开发签名用 `sandbox`，分发签名用 `production`。该文件只在 Host 启动时读取。由运营者在方便时重启自己的 Host。
3. 在手机的「设置 → 通知」打开「这台电脑的锁屏提醒」。这一行总在：Host 报告没有配置推送（`HostView.native.attentionPushState` 为 `not-configured`）或配置不能用（`unusable`，原因在那台电脑的 `host.log`）时，开关停用，下面一行写明 App 在后台时收不到这台电脑的提醒；旧 Host 只报告 `attentionPush`。电脑的「设置 › 设备」也在这台手机的设备页写出锁屏提醒是否已开启（`Device.native.lockScreenPush`，手机在这台 Host 有订阅时为真）。打开后允许系统通知（含角标），并可独立开关「会话完成时锁屏提醒」与「会话异常或失败时锁屏提醒」（默认开启，向后兼容旧版单开关）。确认目标电脑后，App 在已验证的原生连接里登记 Apple 令牌。可以分别为每台电脑开关；关闭时需连上对应 Host 得到确认。手机被 Host 撤销后也会停止投递。某个「我的 Agent」在运行设置中关闭了对应类别的通知，或定时任务关闭了完成提醒时，Host 同样不会向手机推送该条提醒。
4. 可在 iOS 设置控制 Latch 通知和实时活动。iOS 17.2 及以上支持 Apple 远程启动实时活动。关闭实时活动或设备还没有活动令牌时，使用普通通知；会话完成与异常提醒始终走普通锁屏通知（附封闭词表原因、按电脑与类别划分的 `thread-id`、`interruption-level` 决策/异常为 `time-sensitive` 而完成为 `active`，以及未处理的待决策与异常计数 `badge`；私有会话仅发通用文案）。灵动岛的呈现取决于设备及系统设置。未开启 APNs 时，App 退后台仍在 30 秒连接窗口内结算的会话会发一条本机封闭词表提醒兜底。

```json
{
  "environment": "sandbox",
  "teamId": "<Apple Team ID>",
  "keyId": "<APNs Key ID>",
  "privateKey": "<Apple 提供的完整 PEM 私钥>"
}
```

## 收到后如何处理

点按提醒后，App 还没连上那台电脑时，顶部一条横幅写「正在打开提醒 · 连接 〈电脑名〉 中」，15 秒后改为「提醒会在 〈电脑名〉 连上后打开」，右侧「取消」放下这条提醒。这时切到别的页签即算回答，连上后不再把人拉回去。在锁屏或通知上选「核对并批准」或「核对并拒绝」后，审批卡里对应的按钮是实心的，上面一行写「你在通知里选了批准（拒绝），核对后点下方的按钮」；含标出的隐藏字符时，「允许」仍不画成实心。决定仍要人在卡上按。

锁屏和紧凑灵动岛显示 Latch 标识与待审批、待回答、运行中、已完成、执行失败或待更新状态。最小样式在多个并发项时显示计数角标，并由 VoiceOver 读出状态。前台打开 Latch 时，iPhone/iPad 顶栏提供通知中心铃铛（按「全部 / 待处理 / 异常 / 已完成」筛选、支持「全部已读」与左滑忽略），其他会话的新审批、提问、完成或异常按优先级排队以顶部非模态横幅提醒（附待处理计数、按事件与结束原因区分的具体提示语、非私有会话标题及 `+N` 通知中心入口），并记忆化同步主屏幕图标角标、在待处理与异常清零后自动撤下该电脑在锁屏残留的旧 APNs 通知；当前台没有远程推送活动而会话在运行或等你处理时，App 也会维护本地配套实时活动，并在锁屏或切入后台前刷新一次最新状态：单个会话运行时展示预设 Harness 名称、阶段进展（启动、等模型、跑命令、用工具、排队或无输出）、计划步数或三阶段进度条、实时计时，以及经本机共享钥匙串 AES-GCM 密文解封并带 `.privacySensitive()` 保护的非私有会话标题；多个会话并发运行时展示执行总数与各阶段分布摘要；待审批或待回答同时存在运行中会话时另行提示后台运行数；运行中的会话刚完成或异常结束时，实时活动不再立刻消失，而是以「已完成 / 执行失败」收尾态交由系统在 45 秒后自动收起（零后台唤醒开销）。锁屏与展开灵动岛提供「打开会话 / 查看列表 / 查看全部 / 去处理」等固定不透明路由入口（URL 不含会话或决定 ID），解锁后由 App 经已认证列表定位。展开公开审批时，已验证的 Agent 使用预设名，其他来源显示 Latch。手机可解封时，展开的灵动岛还会显示真实会话标题、单个常见文件名和操作。文件摘要可用清单文件名或文件范围，例如「修改文件 / 3 个 Swift 文件」。内置写文件工具确认目标不存在时可以显示「新建文件」。命令用独立样式展示完整匹配的已知命令。Host 判为高风险时显示「高风险」。摘要含这些详情时可选择「核对并拒绝」或「核对并批准」，解锁后在 App 核对并决定。其余审批显示「解锁查看审批」。提问显示「查看问题」，待更新时可打开 Latch 查看最新状态。普通锁屏通知（含会话完成与异常提醒）也可轻点打开对应会话，展开审批通知可选择「核对并批准」或「核对并拒绝」，都先打开 App 核对，不在通知上直接决定。

解锁后，App 连接原电脑并按本机的 Face ID 偏好验证。Host 再查这台设备对这条待办或已结束会话的权限。审批与提问会核对会话和决定标识，再显示对应抽屉；会话完成或异常提醒核对权限后直接打开该会话。文件审批列出设备有权看到的路径，双方完整、能比较时显示拟新增和移除的行数。执行端以结构化字段报告命令时，审批卡显示可滚动的命令原文，并单列已知的工作目录。批准、拒绝和回答仍经原有审批卡、Host 权限和回执流程。Host 写入审批回执后，原提醒即无法再定位这条审批，Agent 可以继续收尾。另一台设备已回答或权限已变化时，原提醒不能用于处理下一条。在手机上打开失败会话后，App 会向 Host 记为已打开，使各端「等你处理」同步消退。

同一台手机在同一个 Host 最多同时跟踪 8 条并发待决策事项，互不阻塞。投递失败会重试，可永久失效的活动启动令牌回退到普通通知。Apple 不保证抵达时间；短时有效的提醒可能在长时间离线时过期。活动状态两分钟后标为待更新。实时活动生成更新令牌后，App 可经已认证原生连接上的专用窄接口 `/link/api/native/attention-activity`（只接受已下发票据的 `{ route, ticket, update }`，无需打开正文验证窗口）登记更新令牌，使人在 Mac 或其他设备处理完毕后，Host 能立即请求 Apple 收起锁屏实时活动；更改订阅开关与预览密钥仍须正文验证窗口。App 退回后台时只清理本机进程内的其他电脑前台提示，不清除系统锁屏已送达的 APNs 通知。点开时始终向 Host 复核。

Apple 请求包含通用提醒和不透明路由信息。启动公开审批的实时活动时，Host 从结构化请求提取固定操作码、预设名、风险标记、已知文件类型与目标数，或与白名单完整匹配的命令和清单文件名。复合命令和重定向需要解锁查看。新版手机可经已认证的订阅登记提供一把预览密钥。Host 将长度受限、处理过不可见字符和已知秘密的会话标题与安全的单个文件名加密发送，密文绑定本次活动的路由和凭据。App 和实时活动扩展使用本机共享的钥匙串项，设备重启后首次解锁前无法使用。撤掉订阅或忘记电脑后，手机会删掉对应密钥。旧版应用、旧 Host 或无法解封时沿用通用摘要。普通通知和私有审批使用通用提示。路由信息无法授权读取会话或执行决定。

Host 将登记表加密写入 `identity/apns-devices.enc`，加密密钥在同目录私有文件中，均从数据导出排除。Apple 的签名私钥、预览密钥、会话名明文、任意命令参数、文件完整路径与正文均留在原有授权边界内。

Apple 的签名配置、App 的通知权限与网络条件都会影响真机结果。[Apple APNs 请求](https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns) · [Apple 实时活动通知](https://developer.apple.com/documentation/activitykit/starting-and-updating-live-activities-with-activitykit-push-notifications)
