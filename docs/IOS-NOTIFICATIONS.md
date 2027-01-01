---
description: 已配对 iPhone 的锁屏通知、实时活动、Apple 凭据配置与重新验证待办。
sources:
  - apps/host/src/apple-push.ts
  - apps/host/src/native-push.ts
  - apps/host/src/push-channels.ts
  - apps/host/src/push-transport.ts
  - apps/host/src/relay-push.ts
  - apps/host/src/notifications.ts
  - apps/host/src/interrupted-notices.ts
  - native/ios/App/Conversation/Drawers.swift
  - native/ios/App/Inbox/PhoneNotificationCenterView.swift
  - native/ios/App/Inbox/PhoneQuestionReminders.swift
  - native/ios/App/Root/PhonePush.swift
  - native/ios/App/Root/QuestionLiveActivity.swift
  - native/ios/NotificationService/NotificationService.swift
  - native/ios/Shared/ApprovalSessionPreview.swift
  - native/ios/Shared/LatchQuestionAttributes.swift
  - native/ios/QuestionWidget/LatchQuestionWidget.swift
---
# iPhone 锁屏提醒与灵动岛

已配对的 iPhone 可以订阅这台 Host 的待审批、待回答提醒，以及会话完成或异常结束的提醒。只有阻塞本轮执行的提问才触发待回答提醒。允许继续执行的提问仍能在会话内作答。手机离开 App 超过 30 秒后中继隧道断开省电，之后的提醒只靠推送。Host 每次发送时按下面的顺序选一条路发给 Apple：

1. **`identity/apns.json`**：这台 Mac 自己的 Apple 密钥（直连 Apple，持久 HTTP/2 连接，正式与开发环境各一条），或文件里写明的中继推送桥（`mode: "relay-bridge"`）。文件存在但不能用时状态为 `unusable`，不会改走第 2 条。
2. **你自己的中继上的推送桥**：没有 `identity/apns.json` 时，Host 对已添加、可用、带注册密钥的中继逐个发空请求 `POST /v1/push` 探测（控制连接在线的优先）。推送桥先核对令牌：答 400 说明有桥，答 404 说明没有。令牌是该中继 `lrt1.` 注册密钥的 32 字节按小写十六进制写出，Linux 与 Workers 中继的推送桥默认都认它（各自另设 `tokenFile` 或 `PUSH_TOKEN` 时不认，探测得 404）。连接走中继控制连接同一套出站策略：自建节点先核对固定的证书公钥与名称再写入请求，Workers 节点按系统信任库。结果按中继记住：有桥 6 小时、无桥 1 小时、连不上 2 分钟后再探，中继列表变了立即重探；真实推送答 404 时记为无桥并改用下一个。
3. 都没有时状态为 `not-configured`，Host 发不了 Apple 推送；手机的锁屏提醒只能走 Bark、ntfy 或 Webhook 通道。

另有 Bark、ntfy 与 Webhook 通道（「设置 › 通用 › 手机推送」），经你自己的推送服务送达，与 Apple 推送互不依赖。

Apple 的过期时间按类别：完成与异常 24 小时，审批、提问与实时活动启动 1 小时，实时活动结束 5 分钟，撤回 1 小时。Apple 不保证抵达时间，也不保证送达。

## 配置

1. **Apple 密钥（这台 Mac）**：在 Apple Developer 账号下为 App ID `codes.latch.ios` 启用 Push Notifications 与 Time Sensitive Notifications，建一把 APNs 密钥（`.p8`），用相同团队的描述文件给 App、实时活动扩展及通知服务扩展（`LatchNotificationService`）签名安装。在这台 Mac 的桌面端「设置 › 通用 › 手机推送 › Apple 密钥」填 Team ID、Key ID、环境（正式或开发），首次保存选择 `.p8` 文件；后续仅修改 Team ID、Key ID 或环境时可省略 `.p8`，Host 沿用磁盘上已保存的 `0600` 私钥。只有经 `host.sock` 连接、有 `admin` 与 `secrets` 权限的桌面端能保存或移除（`PUT`、`DELETE /link/api/native/push/apns`）；Host 先校验私钥并写审计 `native.push.apns.changed`（只记动作与环境），再写入 `identity/apns.json`（`0600`），立即生效，不用重启。Host 只核对它是 P-256 私钥，不联系 Apple；保存后用「测试」确认。密钥不返回任何设备；`GET /link/api/native/push/status` 只对这台 Mac 的桌面端给出 Team ID、Key ID 与环境。也可手写该文件（见下例；自签不同 Bundle ID 时可加 `topic` 覆盖默认的 `codes.latch.ios`），Host 在启动时以及设置保存或移除时读取。
2. **中继推送桥**：没有 Apple 密钥时，在自己的中继上启用推送桥（见 [RELAY](RELAY.md#锁屏推送桥)），Host 自动发现，Mac 上不用配置。Apple 密钥只在中继上。也可在 `identity/apns.json` 写 `{"mode":"relay-bridge","url":"https://relay.example.com","token":"<桥令牌>","environment":"production"}` 指定一个推送桥（同样支持可选 `topic`）。
3. **Bark、ntfy、Webhook**：在「设置 › 通用 › 手机推送」添加，可分别勾选审批、提问、完成、异常并「测试」。凭据以 `0600` 保存在 `identity/push-channels.json`，出站请求经 `createEgressFetch` 做地址检查（云元数据地址始终禁止，勾选「允许内网地址」才放行局域网与 Tailscale），私有会话不带标题。服务答 2xx 才算送达；网络错误、超时、429 或 5xx 在 2 秒、10 秒后各重试一次，共 3 次，之后放弃，通道行写出最后的错误；其他 4xx 与出站被拒不重试。「测试」只试一次。送达记录（`identity/push-channels-state.json`）在送达或放弃后才写入，Host 中途停止时这条在重启后再发。
4. 在手机的「设置 → 通知」打开「这台电脑的锁屏提醒」，已登记后可在设置页点击「发送测试通知」端到端验证推送链路。这一行总在：Host 报告没有配置推送（`HostView.native.attentionPushState` 为 `not-configured`）或配置不能用（`unusable`，原因在那台电脑的 `host.log`）时，开关停用，下面一行写明 App 在后台时收不到这台电脑的提醒；Host 也拒绝新订阅（409 `push-unavailable`）。状态随配置与中继探测变化，不用重启；就绪时快照另有 `attentionPushVia`（`direct` 或 `relay-bridge`，手机在开关标题下写「直连」或「经中继」）、`attentionEnvironment` 与 `attentionWithdraw`；没有路径时已有订阅保留，路径恢复后继续发送；电脑已启用通用低功耗推送通道时，设置页同时标明已启用通道数；旧 Host 只报告 `attentionPush`。电脑的「设置 › 设备」也在这台手机的设备页写出锁屏提醒是否已开启（`Device.native.lockScreenPush`，手机在这台 Host 有订阅时为真）。若系统通知权限尚未申请（`.notDetermined`）或已被拒（`.denied`），设置顶部直接给出「开启权限」或「去开启」入口，首次连上电脑时若开启了角标或提醒也会引导申请一次系统权限，确保无 APNs 时图标角标与 30 秒后台兜底正常生效。独立开关「会话完成时提醒」与「会话异常或失败时提醒」（默认开启，向后兼容旧版单开关）同时控制 APNs 与 30 秒后台兜底；在「图标角标」选择本机与 APNs 同步的角标统计模式（`全部未读`［默认，Host 端未收到 `badgeMode` 时同样按 `all` 计算并直接统计通知流内所有活跃未读完成项、不局限于 16 条已推票据，含待处理、异常、未读已完成及其他在线电脑待处理项］、`仅待处理与异常`、`关闭`）；若系统通知已授权但单独关闭了「标记」权限，设置顶部直接提示并给出跳转系统通知设置的入口。确认目标电脑后，App 在已验证的原生连接里登记 Apple 令牌与本机预览密钥（即使关闭实时活动也登记预览密钥，用于通知服务扩展解封锁屏标题）；之后 iOS 轮换 APNs 令牌或在设置页切换提醒/角标偏好时可通过免正文窗口的窄接口 `POST /link/api/native/attention-token`（仅在 `route` 匹配已登记设备时更新令牌及非敏感提醒偏好，永不开通、关闭订阅或改动预览密钥）即时同步，打开正文窗口时合并为单次订阅提交避免重复请求。Host 重启后按 `instanceId` 与序号双轨重置水位并结合持久化去重窗口（`deliveredSettlementIds`），即使重启后短时间连续完成多个会话也绝不漏推、旧事件绝不重推。可以分别为每台电脑开关；关闭时需连上对应 Host 得到确认。手机被 Host 撤销后也会停止投递。某个「我的 Agent」在运行设置中关闭了对应类别的通知，或定时任务关闭了完成提醒时，Host 同样不会向手机推送该条提醒。
5. **环境**：广告 `attentionEnvironment` 的 Host 接受订阅与令牌续期里的 `environment`（`production` 或 `sandbox`），之后发给这台手机都用它（直连按它选 Apple 地址，推送桥请求里带上它）。手机没说时，Host 先用当前路径的默认环境（`apns.json` 的 `environment`，推送桥为正式），Apple 答令牌无效时换另一个环境再试一次，仍无效才删除订阅；试通的环境记入登记表。App 这样判断自己的环境：模拟器为 `sandbox`；包里没有 `embedded.mobileprovision`（App Store 与 TestFlight）为 `production`；有则读其中的 `aps-environment`（`development` 即 `sandbox`），读不出时不上报，由 Host 试。
6. 可在 iOS 设置控制 Latch 通知和实时活动。iOS 17.2 及以上支持 Apple 远程启动实时活动。关闭实时活动或设备还没有活动令牌时，使用普通通知；会话完成与异常提醒始终走普通锁屏通知（采用封闭词表结构化 `title` 与 `body`、不附模型名与 `Latch` 前缀，按电脑与类别划分 `thread-id`、`interruption-level`［决策/异常为 `time-sensitive` 并声明 Time Sensitive 权限，完成为 `active`］、`relevance-score`［决策 1.0 / 异常 0.85 / 完成 0.65］、对应操作分类 `category`［含锁屏隐藏预览占位文案 `hiddenPreviewsBodyPlaceholder`］以及遵循 `badgeMode` 的 `badge` 计数；非私有会话附经本机预览密钥 AES-GCM 加密的 `alertSession` 与 `mutable-content: 1`，由 `LatchNotificationService` 在设备端解封展示「会话标题 → 最新回复摘要」，过长以 `…` 省略、不展示模型名或项目名，无回复时保留状态正文，异常项在摘要前保留异常状态前缀；私有会话仅发通用文案且不含密文）。当审批或提问经实时活动（`apns-push-type: liveactivity`，协议本身不可携带 `aps.badge`）下发、或关闭弹窗但仍启用角标模式产生新未读项使角标上升，以及当待处理决策在 Mac 上处理完毕、或会话在任一端被打开/标为已读（`POST /link/api/tasks/:id/attend`）使角标计数下降时，Host 通过 `apns-push-type: alert`（无弹窗无提示音、`apns-priority: 5`、`apns-collapse-id: badge:<route>`）发送静默角标同步推送（多条并发实时活动合并为单次补发），及时更新或清零手机主屏幕图标角标。订阅里带 `withdraw` 的手机另收一条后台推送（见下「撤回」），由它移除已送达的那几条提醒并带上角标，这时不再单发角标同步。灵动岛的呈现取决于设备及系统设置。未开启 APNs 时，App 退后台进入 30 秒连接暂留期后，自适应填充立即转入零空包 `standby` 待机，同时在数据层维持轻量列表流（未开正文窗口时最多执行两次轻量元数据检查）；该窗口内结算的会话直接在数据层触发本机兜底提醒（非私有会话同样展示会话标题与最新回复摘要，私有会话仅用通用状态文案），并仅在未确认 APNs 且新公开未读超过既有下限时上调角标（绝不因剔除私有会话把既有角标刷回 `0`），同时把本地配套实时活动切换为 45 秒「已完成 / 执行失败」收尾卡片，打开对应会话后自动撤回。

```json
{
  "environment": "sandbox",
  "teamId": "<Apple Team ID>",
  "keyId": "<APNs Key ID>",
  "privateKey": "<Apple 提供的完整 PEM 私钥>"
}
```

## 发送顺序与撤回

Host 每一轮依次服务每台手机：先收起已处理决定的实时活动，再发下一条待决定，再发下一条完成或异常。一台手机发出一条后在同一轮里再轮到它，积压的提醒在一轮里发完（每次重新读取待决定，最多 24 次）。Apple 答「稍后重试」时这台手机 30 秒后再试。

完成与异常按通知流序号推进。通知流带 Host 的 `instanceId`；它变化即视为重启，从头读并按已送达的事件 ID 去重（每台手机记最近 64 条）。所以重启后的新结算不会因序号回到 1 而被跳过，已送达的也不会重发。

**撤回。** 订阅里带 `withdraw: true`（Host 广告 `attentionWithdraw` 时才接受）的手机，Host 在这些情况下把已送达提醒的票据排进撤回队列：决定在别处处理、取消或过期（离开待决定列表）；手机收到过的完成或异常在别处被打开（通知流里变为不活跃）。没有别的要发时，Host 发一条后台推送（`apns-push-type: background`、优先级 5、主题 `codes.latch.ios`、1 小时过期、无 collapse id），负载只有 `{"aps":{"content-available":1},"route":…,"dismiss":[票据…],"badgeCount":…}`：最多 16 个票据，角标为当时的计数（`badgeMode` 为关闭时不带）。每台手机 30 秒至多一条，队列最多 32 个；稍后重试最多 3 次，被拒（包括不认识这种请求的旧中继答 400）即丢弃。Apple 会限制后台推送的频率，App 被用户强制退出后也收不到，所以撤回只是尽力而为。直连与两种中继推送桥都能发这种推送。

App 收到带 `dismiss` 的推送时不连接、不解密、不刷新：核对 `route` 是本机登记过的、票据为 1 到 16 个 32 位十六进制、`badgeCount` 在 0 到 999 内，任一项不符即忽略；通过后只移除 `route` 与 `ticket` 都对得上的已送达远程提醒，角标模式未关闭时写入 `badgeCount`。实时活动的提醒不带 `route` 与 `ticket`，不在撤回范围内。

**被 Latch 重启打断。** Host 停止或崩溃时运行中的会话，在下次启动时记为中断（`runEnd.reason: host-stopped`）。Host 启动后的第一轮通知检查，把 24 小时内这样结束、还没打开、非归档、非团队成员的会话各报一条异常（`endReason: host-stopped`，通用推送标题「被 Latch 重启打断」）。报之前先把它的 ID 记入 `identity/interrupted-notices.json`（`0600`，最多 256 条），所以再重启一次不会重报。Host 运行期间因 Agent 进程被停而这样结束的会话，一看到就记入该文件，下次启动不当作重启报出。打开该会话或重新运行后，这条提醒退场。旧中继不认识这个细节时，Host 去掉细节重发一次，手机显示通用的异常文案。

## 收到后如何处理

点按提醒（远程推送或本机兜底通知）后，App 还没连上目标电脑或尚在恢复连接时，顶部一条横幅写「正在打开提醒 · 连接 〈电脑名〉 中」，15 秒后改为「提醒会在 〈电脑名〉 连上后打开」，右侧「取消」放下这条提醒。只有用户主动点按底部另一页签或「取消」才会取消待打开提醒；重连或冷启动期间的程序化状态恢复不会误清目标，也不会先去恢复旧电脑或旧会话。拨号时若存在待打开提醒，中继立即与局域网直连并发启动（不等待 250–600 ms 直连延迟），且后台直连升级与地址簿刷新在提醒完成定位前自动避让；身份核验完成后，已有实时私有快照时直接核对票据，否则并发拉取快照与票据定位；若初始列表尚未完整（`tasksComplete` 为假）或打开目标会话中途发生短暂断链，均保留待打开目标等待列表补齐或重连后自动完成跳转，不弹出误报提示。在锁屏或通知上选「核对并批准」或「核对并拒绝」后，审批卡里对应的按钮是实心的，上面一行写「你在通知里选了批准（拒绝），核对后点下方的按钮」；含标出的隐藏字符时，「允许」仍不画成实心。决定仍要人在卡上按。

单个运行会话显示计划进度时，实况活动按已读取的计划统计全部步骤，只有完成项计入分子。跳过项保留在总数内。

启用静默巡检的定时任务，Host 等待运行结算后再决定是否发送完成提醒。仅确认无变化并满足[静默巡检条件](architecture/agents-and-teams.md#静默巡检)时不发送。异常与需要处理的请求仍正常提醒。

锁屏和紧凑灵动岛显示 Latch 标识与待审批、待回答、运行中、已完成、执行失败或待更新状态。最小样式在多个并发项时显示计数角标，并由 VoiceOver 读出状态。前台打开 Latch 时，iPhone/iPad 顶栏提供通知中心铃铛（红/琥珀/深色语义角标，通知中心按「全部［分『需要你处理』『异常与待核对』『已完成』三组，未读少于总数时标明『共 N · M 未读』］ / 待处理 / 异常 / 已完成」筛选、支持「全部已读」「清空已读」、右滑标为已读与左滑忽略及轻触感反馈；时间戳统一使用 Host 校准的静态过去时间［`刚刚` / `N 分钟前` / `HH:mm` / `昨天 HH:mm`］，每分钟刷新一次而不读秒，非私有会话同时展示最新回复摘要；每个会话只保留最新一轮有效结算结果，会话重新开始运行或等待运行中的团队成员时旧完成与旧异常立即退场并同步撤回浮层横幅），其他会话的新审批、提问、完成或异常按优先级排队（且短时断连或 30 秒锁定重连回同一 Host 实例时保留水位，自动补弹离线期间刚完成的会话横幅）以安全区下方毛玻璃非模态横幅提醒（支持上滑关闭、自适应停留时长、单次抵达触感反馈、附高风险标签、非私有会话标题/Agent/项目与 `+N` 通知中心入口，且与提醒打开横幅互斥不重叠，应用内保持静音），并仅在前台 `.active`、已连接且已收到本次恢复后的最新实时快照（绝不用离线缓存、后台暂留/已休眠旧连接快照或 `.inactive` 过渡态）后按所选角标模式记忆化同步主屏幕图标角标（含其他在线电脑待处理数），在打开会话或角标清零后自动撤下对应的本地及锁屏残留 APNs 通知；仅在当前电脑实时传输可用且正文窗口已解锁并确认私有快照时，才抑制同一台电脑的前台 APNs 系统横幅；正文锁定、断线重连中、切回前台时才送达的本机兜底通知以及其他电脑的前台通知，一律保留静音系统横幅不漏提醒（系统提示音只留给后台与锁屏通知）；当前台没有远程推送活动而会话在运行或等你处理时，App 也会维护本地配套实时活动，并在锁屏或切入后台前刷新一次最新状态：单个会话运行时展示预设 Harness 名称、阶段进展（启动、等模型、跑命令、用工具、排队或无输出）、计划步数或三阶段进度条、实时计时，以及经本机共享钥匙串 AES-GCM 密文解封并带 `.privacySensitive()` 保护的非私有会话标题；多个会话并发运行时展示执行总数与各阶段分布摘要；待审批或待回答同时存在运行中会话时另行提示后台运行数；运行中的会话刚完成或异常结束时（包含 30 秒后台暂留期内），实时活动不再立刻消失，而是以「已完成 / 执行失败」加本次有界运行用时的收尾态交由系统在 45 秒后自动收起（零后台唤醒开销），点按「查看结果 / 去查看」经固定不透明 `settled` 路由直达刚结束的会话。锁屏与展开灵动岛提供「打开会话 / 查看结果 / 查看列表 / 查看全部 / 去处理」等固定不透明路由入口（URL 不含会话或决定 ID），解锁后由 App 经已认证列表定位。展开公开审批时，已验证的 Agent 使用预设名，其他来源显示 Latch。手机可解封时，展开的灵动岛还会显示真实会话标题、单个常见文件名和操作。文件摘要可用清单文件名或文件范围，例如「修改文件 / 3 个 Swift 文件」。内置写文件工具确认目标不存在时可以显示「新建文件」。命令用独立样式展示完整匹配的已知命令。Host 判为高风险时显示「高风险」。摘要含这些详情时可选择「核对并拒绝」或「核对并批准」，解锁后在 App 核对并决定。其余审批显示「解锁查看审批」。提问显示「查看问题」，待更新时可打开 Latch 查看最新状态。普通锁屏通知（含会话完成与异常提醒）也可轻点打开对应会话，展开审批通知可选择「核对并批准」或「核对并拒绝」，都先打开 App 核对，不在通知上直接决定。

解锁后，App 连接原电脑并按本机的 Face ID 偏好验证。Host 再查这台设备对这条待办或已结束会话的权限。审批与提问会核对会话和决定标识，属于聊天室成员的请求回到原群处理，其余打开对应抽屉；会话完成或异常提醒核对权限后直接打开该会话；聊天室整轮链路完成（`room-ready`）与成员失败可经锁屏推送（按私有会话通用文案下发）抵达，有步骤停住、等你继续（`room-limit`）时进通知中心与前台横幅，点击直达对应聊天室，查看或标为已读后同步 `POST /link/api/agent-rooms/:id/attend`。文件审批列出设备有权看到的路径，双方完整、能比较时显示拟新增和移除的行数。执行端以结构化字段报告命令时，审批卡显示可滚动的命令原文，并单列已知的工作目录。批准、拒绝和回答仍经原有审批卡、Host 权限和回执流程。Host 写入审批回执后，原提醒即无法再定位这条审批，Agent 可以继续收尾。另一台设备已回答或权限已变化时，原提醒不能用于处理下一条。在手机上打开已完成或失败/异常中断（含 `host-stopped`）会话、在会话列表或 Agent 话题左滑/长按「标为已读」，或在通知中心执行「全部已读」「清空已读」、标为已读或忽略后，App 会统一同步通知账本、列表已读点、本地及锁屏残留通知撤回与主屏幕图标角标（并在重连前先排队、连上且打开内容窗口后补发 `POST /tasks/:id/attend { opened: true }`，Host 同步对账通知流再广播与调度推送），使各端通知中心、桌面 Dock 与 APNs 角标一致消退；切回前台、收到远程/本地通知及后台撤回时强制重置本机角标缓存并按代际串行写入 `setBadgeCount`，避免后台推送后缓存错位导致角标滞留；通知中心同时展示「其他电脑待处理」与剩余待决策/待核对说明，并对结果未知项提供二次确认后的「已核对」入口（尚未核对的结果未知项不会在「全部已读」中静默忽略）。

同一台手机在同一个 Host 最多同时跟踪 8 条并发待决策事项，互不阻塞。Apple 答「稍后重试」时 30 秒后再发同一条；活动启动令牌被拒时（另一个环境也试过）改发普通通知。Apple 不保证抵达时间；短时有效的提醒可能在长时间离线时过期。活动状态两分钟后标为待更新。实时活动生成更新令牌后，App 可经已认证原生连接上的专用窄接口 `/link/api/native/attention-activity`（只接受已下发票据的 `{ route, ticket, update }`，无需打开正文验证窗口）登记更新令牌，使人在 Mac 或其他设备处理完毕后，Host 能立即请求 Apple 收起锁屏实时活动；更改订阅开关与预览密钥仍须正文验证窗口。App 退回后台时只清理本机进程内的其他电脑前台提示，不清除系统锁屏已送达的 APNs 通知。点开时始终向 Host 复核。

Apple 请求包含通用提醒和不透明路由信息。启动公开审批的实时活动时，Host 从结构化请求提取固定操作码、预设名、风险标记、已知文件类型与目标数，或与白名单完整匹配的命令和清单文件名。复合命令和重定向需要解锁查看。新版手机可经已认证的订阅登记提供一把预览密钥。Host 将长度受限、处理过不可见字符和已知秘密的会话标题（实时活动附安全的单个文件名，普通提醒附去除 Markdown、按中继字节上限截断并以 `…` 省略的可选最新回复或提问摘要）分别以域隔离 AAD 加密发送，密文绑定本次活动的路由和凭据。App、实时活动扩展与通知服务扩展使用本机共享的钥匙串项，设备重启后首次解锁前无法使用。撤掉订阅或忘记电脑后，手机会删掉对应密钥。旧版应用、旧 Host 或无法解封时沿用通用摘要。私有会话的审批与普通提醒永不携带密文预览，始终使用通用提示。路由信息无法授权读取会话或执行决定。

Host 将登记表加密写入 `identity/apns-devices.enc`，加密密钥在同目录私有文件中，均从数据导出排除。Apple 的签名私钥、预览密钥、会话名明文、任意命令参数、文件完整路径与正文均留在原有授权边界内。

Apple 的签名配置、App 的通知权限与网络条件都会影响真机结果。[Apple APNs 请求](https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns) · [Apple 实时活动通知](https://developer.apple.com/documentation/activitykit/starting-and-updating-live-activities-with-activitykit-push-notifications)
