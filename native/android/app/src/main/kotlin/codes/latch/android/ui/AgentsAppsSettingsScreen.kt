package codes.latch.android.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.filled.ArrowUpward
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.VerticalDivider
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import codes.latch.android.model.AgentBatchItem
import codes.latch.android.model.AgentDetailTab
import codes.latch.android.model.AgentMemoryItem
import codes.latch.android.model.AgentMemoryProposalItem
import codes.latch.android.model.AppCatalogItem
import codes.latch.android.model.AutomationScheduleItem
import codes.latch.android.model.LatchUiState
import codes.latch.android.model.PersonalAgentItem
import codes.latch.android.model.ProjectRoom
import codes.latch.android.model.SessionSummaryItem
import codes.latch.android.model.canEditAgent
import codes.latch.android.theme.AccentChoice
import codes.latch.android.theme.LanguageChoice
import codes.latch.android.theme.LocalLatchColors
import codes.latch.android.theme.MotionChoice
import codes.latch.android.theme.SurfacePaletteChoice
import codes.latch.android.theme.ThemeModeChoice
import codes.latch.core.NativeConnectionMode
import codes.latch.core.PersonalAgentChats

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PersonalAgentsScreen(
  state: LatchUiState,
  onSelectAgent: (String?, AgentDetailTab) -> Unit,
  onOpenRoom: (ProjectRoom) -> Unit,
  onSetDetailTab: (AgentDetailTab) -> Unit,
  onRefresh: () -> Unit,
  onRetry: () -> Unit,
  onAbandon: () -> Unit,
  onCreateAgent: (name: String, description: String, instructions: String, harnessId: String, hue: String, bracket: String, eyes: String) -> Unit,
  onSendAgentPrompt: (PersonalAgentItem, String) -> Unit,
  onUpdateDraft: (String, String) -> Unit,
  onOpenDelegatedSession: (agentId: String, sessionId: String) -> Unit,
  onAddMemory: (agentId: String, text: String) -> Unit,
  onRemoveMemory: (agentId: String, memoryId: String) -> Unit,
  onDecideMemoryProposal: (agentId: String, proposalId: String, save: Boolean) -> Unit,
  onControlBatch: (agentId: String, batch: AgentBatchItem, action: String) -> Unit,
  onToggleAutomation: (AutomationScheduleItem) -> Unit,
  onTriggerAutomationNow: (AutomationScheduleItem) -> Unit,
  agentChatContent: @Composable (PersonalAgentItem) -> Unit,
  modifier: Modifier = Modifier,
) {
  val colors = LocalLatchColors.current
  val isZh = state.isZh
  var creatorOpen by remember(state.projectAccess) { mutableStateOf(false) }
  var schedulesSheetOpen by remember(state.projectAccess) { mutableStateOf(false) }
  val selectedAgent = state.selectedAgent

  Column(modifier.fillMaxSize().background(colors.sidebar).testTag("personal_agents_screen")) {
    if (state.chatOwner == null) AgentPendingWrite(state, onRetry, onAbandon)
    BoxWithConstraints(
      modifier = Modifier.weight(1f).fillMaxWidth(),
    ) {
      val isTabletWide = maxWidth >= 680.dp

      if (!isTabletWide && selectedAgent != null) {
        BackHandler { onSelectAgent(null, AgentDetailTab.CHAT) }
      }

      if (isTabletWide) {
        Row(modifier = Modifier.fillMaxSize()) {
          AgentDirectoryColumn(
            state = state,
            onSelectAgent = { agt -> onSelectAgent(agt.id, AgentDetailTab.CHAT) },
            onOpenRoom = onOpenRoom,
            onOpenCreator = { creatorOpen = true },
            onOpenSchedules = { schedulesSheetOpen = true },
            modifier = Modifier.width(340.dp).fillMaxHeight(),
          )
          VerticalDivider(color = colors.line)
          if (selectedAgent != null) {
            AgentWorkspacePane(
              state = state,
              agent = selectedAgent,
              showBackButton = false,
              onBack = { onSelectAgent(null, AgentDetailTab.CHAT) },
              onSetDetailTab = onSetDetailTab,
              onRefresh = onRefresh,
              onSendStarterPrompt = { txt -> onSendAgentPrompt(selectedAgent, txt) },
              onUpdateStarterDraft = { txt -> onUpdateDraft("agent_${selectedAgent.id}", txt) },
              onOpenDelegatedSession = { sid -> onOpenDelegatedSession(selectedAgent.id, sid) },
              onAddMemory = { txt -> onAddMemory(selectedAgent.id, txt) },
              onRemoveMemory = { mid -> onRemoveMemory(selectedAgent.id, mid) },
              onDecideMemoryProposal = { pid, save -> onDecideMemoryProposal(selectedAgent.id, pid, save) },
              onControlBatch = { bid, act -> onControlBatch(selectedAgent.id, bid, act) },
              onToggleAutomation = onToggleAutomation,
              onTriggerAutomationNow = onTriggerAutomationNow,
              agentChatContent = { agentChatContent(selectedAgent) },
              modifier = Modifier.weight(1f).fillMaxHeight(),
            )
          } else {
            Box(
              modifier = Modifier.weight(1f).fillMaxHeight().background(colors.canvas),
              contentAlignment = Alignment.Center,
            ) {
              Text(
                text = if (isZh) "从左侧选择一位 Agent 进入持久对话或主页工作台" else "Select an Agent on the left",
                style = MaterialTheme.typography.bodyMedium,
                color = colors.muted,
              )
            }
          }
        }
      } else {
        if (selectedAgent != null) {
          AgentWorkspacePane(
            state = state,
            agent = selectedAgent,
            showBackButton = true,
            onBack = { onSelectAgent(null, AgentDetailTab.CHAT) },
            onSetDetailTab = onSetDetailTab,
            onRefresh = onRefresh,
            onSendStarterPrompt = { txt -> onSendAgentPrompt(selectedAgent, txt) },
            onUpdateStarterDraft = { txt -> onUpdateDraft("agent_${selectedAgent.id}", txt) },
            onOpenDelegatedSession = { sid -> onOpenDelegatedSession(selectedAgent.id, sid) },
            onAddMemory = { txt -> onAddMemory(selectedAgent.id, txt) },
            onRemoveMemory = { mid -> onRemoveMemory(selectedAgent.id, mid) },
            onDecideMemoryProposal = { pid, save -> onDecideMemoryProposal(selectedAgent.id, pid, save) },
            onControlBatch = { bid, act -> onControlBatch(selectedAgent.id, bid, act) },
            onToggleAutomation = onToggleAutomation,
            onTriggerAutomationNow = onTriggerAutomationNow,
            agentChatContent = { agentChatContent(selectedAgent) },
            modifier = Modifier.fillMaxSize(),
          )
        } else {
          AgentDirectoryColumn(
            state = state,
            onSelectAgent = { agt -> onSelectAgent(agt.id, AgentDetailTab.CHAT) },
            onOpenRoom = onOpenRoom,
            onOpenCreator = { creatorOpen = true },
            onOpenSchedules = { schedulesSheetOpen = true },
            modifier = Modifier.fillMaxSize(),
          )
        }
      }
    }
  }

  if (creatorOpen) CreateAgentSheet(state, { creatorOpen = false }, onRetry, onAbandon, onRefresh, onCreateAgent)

  if (schedulesSheetOpen) {
    ModalBottomSheet(onDismissRequest = { schedulesSheetOpen = false }, containerColor = colors.raised) {
      Column(
        modifier = Modifier
          .fillMaxWidth()
          .verticalScroll(rememberScrollState())
          .padding(horizontal = 20.dp, vertical = 12.dp),
      ) {
        Text(
          text = if (isZh) "定时运行任务" else "Automation Schedules",
          style = MaterialTheme.typography.titleMedium,
          color = colors.ink,
        )
        Spacer(Modifier.height(10.dp))
        if (state.automations.isEmpty()) {
          Text(
            text = if (isZh) "当前没有已配置的定时任务。可在 Mac 桌面端或通过 Agent 主页创建定时巡检。" else "No automation schedules configured yet.",
            style = MaterialTheme.typography.bodyMedium,
            color = colors.muted,
            modifier = Modifier.padding(vertical = 12.dp),
          )
        } else {
          state.automations.forEach { sched ->
            AutomationScheduleRow(
              schedule = sched,
              enabled = state.canEditAgent(),
              isZh = isZh,
              onToggle = { onToggleAutomation(sched) },
              onRunNow = { onTriggerAutomationNow(sched) },
            )
            Spacer(Modifier.height(8.dp))
          }
        }
        Spacer(Modifier.height(16.dp))
      }
    }
  }
}

@Composable
private fun AgentDirectoryColumn(
  state: LatchUiState,
  onSelectAgent: (PersonalAgentItem) -> Unit,
  onOpenRoom: (ProjectRoom) -> Unit,
  onOpenCreator: () -> Unit,
  onOpenSchedules: () -> Unit,
  modifier: Modifier = Modifier,
) {
  val colors = LocalLatchColors.current
  val isZh = state.isZh
  val attentionAgents = remember(state.personalAgents) {
    state.personalAgents.filter { it.status == "waiting" || it.status == "failed" }
  }
  val workingAgents = remember(state.personalAgents) {
    state.personalAgents.filter { it.status == "running" }
  }
  val idleAgents = remember(state.personalAgents) {
    state.personalAgents.filter { it.status != "waiting" && it.status != "failed" && it.status != "running" }
  }

  Column(modifier = modifier.background(colors.sidebar)) {
    Row(
      modifier = Modifier
        .fillMaxWidth()
        .padding(horizontal = 16.dp, vertical = 12.dp),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      Column(modifier = Modifier.weight(1f)) {
        Text(
          text = if (isZh) "我的 Agent" else "My Agents",
          style = MaterialTheme.typography.headlineSmall,
          color = colors.ink,
        )
        Text(
          text = if (isZh) "对话、分工和聊天室" else "Chats and assignments",
          style = MaterialTheme.typography.bodySmall,
          color = colors.muted,
        )
      }
      if (state.automations.isNotEmpty()) {
        OutlinedButton(
          onClick = onOpenSchedules,
          contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp),
          modifier = Modifier.heightIn(min = 38.dp).padding(end = 8.dp),
        ) {
          Icon(Icons.Outlined.Schedule, contentDescription = if (isZh) "查看定时任务" else "View schedules", tint = colors.ink2, modifier = Modifier.size(15.dp))
          Spacer(Modifier.width(4.dp))
          Text("${state.automations.count { it.enabled }}", color = colors.ink2, style = MaterialTheme.typography.labelMedium)
        }
      }
      Button(
        onClick = onOpenCreator,
        enabled = state.canEditAgent(),
        colors = ButtonDefaults.buttonColors(containerColor = colors.accent, contentColor = Color.White),
        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp),
        modifier = Modifier
          .heightIn(min = 40.dp)
          .testTag("create_agent_btn"),
      ) {
        Text(if (isZh) "+ 新建" else "+ New", style = MaterialTheme.typography.labelLarge)
      }
    }

    HorizontalDivider(color = colors.line)

    LazyColumn(
      modifier = Modifier.fillMaxSize(),
      contentPadding = PaddingValues(horizontal = 14.dp, vertical = 12.dp),
      verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
      if (state.projectRooms.isNotEmpty() && state.projectAccess?.full == true && state.contentWindowOpen) {
        item(key = "project-room-heading") {
          Text(if (isZh) "项目讨论室" else "Project discussions", style = MaterialTheme.typography.titleSmall, color = colors.muted)
        }
        items(state.projectRooms, key = { "discussion-" + it.id }) { room ->
          ProjectRoomRow(room, state, onOpenRoom)
        }
      }
      if (state.personalAgents.isEmpty()) {
        item(key = "empty_agents") {
          Column(
            modifier = Modifier
              .fillMaxWidth()
              .clip(RoundedCornerShape(12.dp))
              .background(colors.card)
              .border(1.dp, colors.line, RoundedCornerShape(12.dp))
              .padding(20.dp),
          ) {
            Text(
              text = if (state.projectAccess?.full == true) {
                if (isZh) "尚未创建个人 Agent" else "No Personal Agents Yet"
              } else if (isZh) "个人 Agent 暂不可见" else "Personal Agents unavailable",
              style = MaterialTheme.typography.titleMedium,
              color = colors.ink,
            )
            Spacer(Modifier.height(6.dp))
            Text(
              text = if (state.projectAccess?.full == true) {
                if (isZh) "从 5 个模板中选择角色，或写下你的要求。" else "Choose a role template or write your own."
              } else if (isZh) "请先解锁，并核对此设备的数据范围。" else "Unlock and check this device’s data access.",
              style = MaterialTheme.typography.bodyMedium,
              color = colors.muted,
            )
          }
        }
      }

      if (attentionAgents.isNotEmpty()) {
        item(key = "hdr_attention") {
          AgentShelfHeader(
            title = if (isZh) "等你处理" else "Needs You",
            count = attentionAgents.size,
            tone = BadgeTone.AMBER_DECISION,
          )
        }
        items(attentionAgents, key = { it.id }) { agent ->
          PersonalAgentCardRow(
            agent = agent,
            selected = state.selectedAgentId == agent.id,
            isZh = isZh,
            onClick = { onSelectAgent(agent) },
          )
        }
      }

      if (workingAgents.isNotEmpty()) {
        item(key = "hdr_working") {
          AgentShelfHeader(
            title = if (isZh) "在工作" else "Working",
            count = workingAgents.size,
            tone = BadgeTone.ACCENT_RUNNING,
          )
        }
        items(workingAgents, key = { it.id }) { agent ->
          PersonalAgentCardRow(
            agent = agent,
            selected = state.selectedAgentId == agent.id,
            isZh = isZh,
            onClick = { onSelectAgent(agent) },
          )
        }
      }

      if (idleAgents.isNotEmpty()) {
        if (attentionAgents.isNotEmpty() || workingAgents.isNotEmpty()) {
          item(key = "hdr_idle") {
            AgentShelfHeader(
              title = if (isZh) "你的 Agent" else "Your Agents",
              count = idleAgents.size,
              tone = BadgeTone.NEUTRAL_INK,
            )
          }
        }
        items(idleAgents, key = { it.id }) { agent ->
          PersonalAgentCardRow(
            agent = agent,
            selected = state.selectedAgentId == agent.id,
            isZh = isZh,
            onClick = { onSelectAgent(agent) },
          )
        }
      }
    }
  }
}

@Composable
private fun AgentShelfHeader(title: String, count: Int, tone: BadgeTone) {
  val colors = LocalLatchColors.current
  Row(
    modifier = Modifier.padding(top = 4.dp, bottom = 2.dp, start = 4.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(6.dp),
  ) {
    Text(title, style = MaterialTheme.typography.labelLarge, color = colors.muted)
    HighContrastCountBadge(count = count, tone = tone)
  }
}

@Composable
private fun PersonalAgentCardRow(
  agent: PersonalAgentItem,
  selected: Boolean,
  isZh: Boolean,
  onClick: () -> Unit,
) {
  val colors = LocalLatchColors.current
  val faceState = when (agent.status) {
    "running" -> AgentFaceState.RUNNING
    "waiting" -> AgentFaceState.WAITING
    "failed" -> AgentFaceState.FAILED
    else -> AgentFaceState.IDLE
  }
  val attentionBorder = when (agent.status) {
    "waiting" -> colors.amber.copy(alpha = 0.45f)
    "failed" -> colors.red.copy(alpha = 0.45f)
    else -> colors.line
  }

  LatchListRowPill(
    selected = selected,
    onClick = onClick,
    cornerRadius = 14.dp,
    attentionBorder = if (!selected) attentionBorder else null,
    modifier = Modifier
      .fillMaxWidth()
      .background(colors.card, RoundedCornerShape(14.dp))
      .testTag("agent_card_${agent.id}"),
  ) {
    Row(
      modifier = Modifier
        .fillMaxWidth()
        .padding(horizontal = 13.dp, vertical = 12.dp),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      AgentFace(
        hue = agent.hue,
        bracket = agent.bracket,
        eyes = agent.eyes,
        state = faceState,
        size = 44.dp,
      )
      Spacer(Modifier.width(12.dp))
      Column(modifier = Modifier.weight(1f)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
          Text(
            text = agent.name,
            style = MaterialTheme.typography.titleSmall,
            color = colors.ink,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f, fill = false),
          )
          when (agent.status) {
            "waiting" -> StatusPillTag(if (isZh) "待确认" else "Waiting", colors.amberSoft, colors.amber)
            "running" -> StatusPillTag(if (isZh) "工作中" else "Working", colors.accentSoft, colors.accentInk)
            "failed" -> StatusPillTag(if (isZh) "异常" else "Failed", colors.redSoft, colors.red)
          }
        }
        if (agent.description.isNotBlank()) {
          Spacer(Modifier.height(2.dp))
          Text(
            text = agent.description,
            style = MaterialTheme.typography.bodySmall,
            color = colors.muted,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
          )
        }
        Spacer(Modifier.height(6.dp))
        androidx.compose.foundation.layout.FlowRow(
          horizontalArrangement = Arrangement.spacedBy(8.dp),
          verticalArrangement = Arrangement.spacedBy(3.dp),
        ) {
          Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            EngineTile(harnessId = agent.harnessId, size = 13.dp)
            Text(engineDisplayName(agent.harnessId), style = MaterialTheme.typography.labelMedium, color = colors.muted)
          }
          Text(
            text = if (isZh) "记忆 ${agent.memoryCount}" else "${agent.memoryCount} mem",
            style = MaterialTheme.typography.labelMedium,
            color = colors.faint,
          )
          if (agent.activeCodeSessions > 0) {
            Text(
              text = if (isZh) "派发 ${agent.activeCodeSessions}" else "${agent.activeCodeSessions} code",
              style = MaterialTheme.typography.labelMedium,
              color = colors.accentInk,
            )
          }
          if (agent.scheduleCount > 0) {
            Text(
              text = if (isZh) "定时 ${agent.scheduleCount}" else "${agent.scheduleCount} cron",
              style = MaterialTheme.typography.labelMedium,
              color = colors.muted,
            )
          }
        }
      }
    }
  }
}

@Composable
private fun StatusPillTag(label: String, bg: Color, fg: Color) {
  Box(
    modifier = Modifier
      .clip(RoundedCornerShape(6.dp))
      .background(bg)
      .padding(horizontal = 6.dp, vertical = 2.dp),
  ) {
    Text(label, style = MaterialTheme.typography.labelSmall, color = fg)
  }
}

@Composable
private fun AgentWorkspacePane(
  state: LatchUiState,
  agent: PersonalAgentItem,
  showBackButton: Boolean,
  onBack: () -> Unit,
  onSetDetailTab: (AgentDetailTab) -> Unit,
  onRefresh: () -> Unit,
  onSendStarterPrompt: (String) -> Unit,
  onUpdateStarterDraft: (String) -> Unit,
  onOpenDelegatedSession: (String) -> Unit,
  onAddMemory: (String) -> Unit,
  onRemoveMemory: (String) -> Unit,
  onDecideMemoryProposal: (proposalId: String, save: Boolean) -> Unit,
  onControlBatch: (batch: AgentBatchItem, action: String) -> Unit,
  onToggleAutomation: (AutomationScheduleItem) -> Unit,
  onTriggerAutomationNow: (AutomationScheduleItem) -> Unit,
  agentChatContent: @Composable () -> Unit,
  modifier: Modifier = Modifier,
) {
  val colors = LocalLatchColors.current
  val isZh = state.isZh
  val faceState = when (agent.status) {
    "running" -> AgentFaceState.RUNNING
    "waiting" -> AgentFaceState.WAITING
    "failed" -> AgentFaceState.FAILED
    else -> AgentFaceState.IDLE
  }

  Column(modifier = modifier.background(colors.canvas).testTag("agent_workspace_pane")) {
    // Workspace top header with AgentFace + in-place `对话 | 主页` toggle
    Row(
      modifier = Modifier
        .fillMaxWidth()
        .background(colors.raised)
        .padding(horizontal = 10.dp, vertical = 8.dp),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      if (showBackButton) {
        IconButton(onClick = onBack, modifier = Modifier.size(40.dp).testTag("agent_back_btn")) {
          Icon(Icons.AutoMirrored.Outlined.ArrowBack, if (isZh) "返回" else "Back", tint = colors.ink)
        }
      }
      AgentFace(
        hue = agent.hue,
        bracket = agent.bracket,
        eyes = agent.eyes,
        state = faceState,
        size = 34.dp,
      )
      Spacer(Modifier.width(9.dp))
      Column(modifier = Modifier.weight(1f)) {
        Text(
          text = agent.name,
          style = MaterialTheme.typography.titleSmall,
          fontWeight = FontWeight.SemiBold,
          color = colors.ink,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
        )
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
          EngineTile(harnessId = agent.harnessId, size = 12.dp)
          Text(
            text = listOfNotNull(engineDisplayName(agent.harnessId), state.selectedSession?.projectName?.takeIf {
              state.chatOwner?.id == agent.id && it.isNotBlank()
            }).joinToString(" · "),
            style = MaterialTheme.typography.labelMedium,
            color = colors.muted,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
          )
        }
      }

      // Segmented `对话 | 主页` switch (`AgentChat.swift` parity)
      Row(
        modifier = Modifier
          .clip(RoundedCornerShape(10.dp))
          .background(colors.sunken)
          .border(1.dp, colors.line, RoundedCornerShape(10.dp))
          .padding(2.dp),
      ) {
        listOf(
          AgentDetailTab.CHAT to (if (isZh) "对话" else "Chat"),
          AgentDetailTab.HOME to (if (isZh) "主页" else "Home"),
        ).forEach { (tab, label) ->
          val active = state.agentDetailTab == tab
          Box(
            modifier = Modifier
              .clip(RoundedCornerShape(8.dp))
              .background(if (active) colors.card else Color.Transparent)
              .semantics { selected = active }
              .clickable { onSetDetailTab(tab) }
              .padding(horizontal = 12.dp, vertical = 6.dp)
              .testTag("agent_tab_${tab.name.lowercase()}"),
          ) {
            Text(
              text = label,
              style = MaterialTheme.typography.labelLarge,
              color = if (active) colors.ink else colors.muted,
            )
          }
        }
      }
    }

    HorizontalDivider(color = colors.line)

    when (state.agentDetailTab) {
      AgentDetailTab.CHAT -> {
        if (agent.chatSessionId != null) {
          Box(modifier = Modifier.weight(1f).fillMaxWidth()) {
            agentChatContent()
          }
        } else if (agent.phase != PersonalAgentChats.Phase.EMPTY || !agent.available || !state.canEditAgent()) {
          AgentChatNotice(state, agent, onRefresh, Modifier.weight(1f).fillMaxWidth())
        } else {
          AgentFirstChatStarter(
            agent = agent,
            draft = state.drafts["agent_${agent.id}"].orEmpty(),
            isZh = isZh,
            onDraftChange = onUpdateStarterDraft,
            onSend = onSendStarterPrompt,
            modifier = Modifier.weight(1f).fillMaxWidth(),
          )
        }
      }
      AgentDetailTab.HOME -> {
        if (state.agentProfileLoading) LinearProgressIndicator(modifier = Modifier.fillMaxWidth(), color = colors.accent)
        if (state.agentProfileError) Row(Modifier.fillMaxWidth().background(colors.amberSoft).padding(horizontal = 14.dp),
          verticalAlignment = Alignment.CenterVertically) {
          Text(if (isZh) "主页读取失败" else "Could not load the profile", modifier = Modifier.weight(1f), color = colors.ink)
          TextButton(onClick = onRefresh) { Text(if (isZh) "重试" else "Retry") }
        }
        AgentHomeWorkbench(
          state = state,
          agent = agent,
          onOpenDelegatedSession = onOpenDelegatedSession,
          onAddMemory = onAddMemory,
          onRemoveMemory = onRemoveMemory,
          onDecideMemoryProposal = onDecideMemoryProposal,
          onControlBatch = onControlBatch,
          onToggleAutomation = onToggleAutomation,
          onTriggerAutomationNow = onTriggerAutomationNow,
          modifier = Modifier.weight(1f).fillMaxWidth(),
        )
      }
    }
  }
}

@Composable
private fun AgentFirstChatStarter(
  agent: PersonalAgentItem,
  draft: String,
  isZh: Boolean,
  onDraftChange: (String) -> Unit,
  onSend: (String) -> Unit,
  modifier: Modifier = Modifier,
) {
  val colors = LocalLatchColors.current
  val starters = remember(agent.id, isZh) {
    if (isZh) {
      listOf(
        "你能帮我做什么？",
        "先确认目标，再帮我分工。",
        "帮我整理项目风险和下一步。",
      )
    } else {
      listOf(
        "What can you help with?",
        "Check the goal and divide the work.",
        "Summarize risks and next steps.",
      )
    }
  }

  Column(modifier = modifier.background(colors.canvas).imePadding()) {
    BoxWithConstraints(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
      val compact = maxHeight < 330.dp
      Column(
        modifier = Modifier
          .widthIn(max = 480.dp)
          .fillMaxWidth()
          .verticalScroll(rememberScrollState())
          .padding(horizontal = 18.dp, vertical = if (compact) 8.dp else 16.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
      ) {
        if (!compact) {
          AgentFace(hue = agent.hue, bracket = agent.bracket, eyes = agent.eyes, size = 50.dp)
          Spacer(Modifier.height(8.dp))
          Text(agent.name, style = MaterialTheme.typography.titleMedium, color = colors.ink)
        }
        if (agent.description.isNotBlank() && (!compact || draft.isBlank())) {
          Spacer(Modifier.height(4.dp))
          Text(agent.description, style = MaterialTheme.typography.bodyMedium, color = colors.muted, maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
        if (draft.isBlank()) {
          Spacer(Modifier.height(if (compact) 8.dp else 20.dp))
          Text(if (isZh) "选一句填入草稿" else "Start a draft", style = MaterialTheme.typography.labelLarge, color = colors.muted)
          Spacer(Modifier.height(5.dp))
        } else if (compact) {
          Text(if (isZh) "发给 ${agent.name}" else "To ${agent.name}", style = MaterialTheme.typography.labelLarge, color = colors.muted)
        }
        if (draft.isBlank()) starters.forEach { prompt ->
          Surface(
            shape = RoundedCornerShape(12.dp),
            color = colors.card,
            modifier = Modifier
              .fillMaxWidth()
              .padding(vertical = 4.dp)
              .border(1.dp, colors.line, RoundedCornerShape(12.dp))
              .latchPressable { onDraftChange(prompt) },
          ) {
            Text(
              text = prompt,
              style = MaterialTheme.typography.bodyMedium,
              color = colors.ink2,
              modifier = Modifier.padding(horizontal = 14.dp, vertical = 11.dp),
            )
          }
        }
      }
    }

    // Starter composer
    Box(
      modifier = Modifier
        .fillMaxWidth()
        .padding(horizontal = 12.dp, vertical = 10.dp)
        .clip(RoundedCornerShape(26.dp))
        .background(colors.raised)
        .border(1.dp, colors.lineStrong, RoundedCornerShape(26.dp))
        .padding(8.dp),
    ) {
      Row(verticalAlignment = Alignment.Bottom, modifier = Modifier.fillMaxWidth()) {
        Box(
          modifier = Modifier
            .weight(1f)
            .padding(horizontal = 10.dp, vertical = 8.dp),
        ) {
          if (draft.isEmpty()) {
            Text(
              text = if (isZh) "发消息给${agent.name}…" else "Message ${agent.name}…",
              maxLines = 1, overflow = TextOverflow.Ellipsis,
              style = MaterialTheme.typography.bodyMedium,
              color = colors.faint,
            )
          }
          BasicTextField(
            value = draft,
            onValueChange = onDraftChange,
            textStyle = MaterialTheme.typography.bodyMedium.copy(color = colors.ink),
            cursorBrush = SolidColor(colors.accent),
            maxLines = 6,
            modifier = Modifier.fillMaxWidth().semantics { contentDescription = if (isZh) "给${agent.name}的消息" else "Message ${agent.name}" }.testTag("agent_starter_input"),
          )
        }
        val canSend = draft.isNotBlank()
        Box(
          modifier = Modifier
            .size(42.dp)
            .clip(CircleShape)
            .background(if (canSend) colors.accent else colors.sunken)
            .latchPressable(enabled = canSend) {
              val text = draft.trim()
              if (text.isNotEmpty()) onSend(text)
            }
            .testTag("agent_starter_send_btn"),
          contentAlignment = Alignment.Center,
        ) {
          Icon(
            imageVector = Icons.Filled.ArrowUpward,
            contentDescription = if (isZh) "发送" else "Send",
            tint = if (canSend) Color.White else colors.faint,
            modifier = Modifier.size(18.dp),
          )
        }
      }
    }
  }
}

@Composable
private fun AgentHomeWorkbench(
  state: LatchUiState,
  agent: PersonalAgentItem,
  onOpenDelegatedSession: (String) -> Unit,
  onAddMemory: (String) -> Unit,
  onRemoveMemory: (String) -> Unit,
  onDecideMemoryProposal: (proposalId: String, save: Boolean) -> Unit,
  onControlBatch: (batch: AgentBatchItem, action: String) -> Unit,
  onToggleAutomation: (AutomationScheduleItem) -> Unit,
  onTriggerAutomationNow: (AutomationScheduleItem) -> Unit,
  modifier: Modifier = Modifier,
) {
  val colors = LocalLatchColors.current
  val isZh = state.isZh
  val canEdit = state.canEditAgent() && !state.agentProfileLoading && !state.agentProfileError
  var newMemoryText by remember(agent.id, state.projectAccess) { mutableStateOf("") }
  var showSuggestions by remember(agent.id, state.projectAccess) { mutableStateOf(false) }
  var addingMemory by remember(agent.id, state.projectAccess) { mutableStateOf(false) }
  androidx.compose.runtime.LaunchedEffect(state.agentMemories) {
    if (newMemoryText.isNotBlank() && state.agentMemories.any { it.text == newMemoryText.trim() }) {
      newMemoryText = ""
      addingMemory = false
    }
  }

  val delegatedSessions = remember(state.sessions, agent.dispatched, state.agentBatches) {
    val dispatched = agent.dispatched + state.agentBatches.flatMap { batch -> batch.tasks.mapNotNull { it.sessionId } }
    state.sessions.filter { it.id in dispatched && !it.archived }
  }
  val agentSchedules = remember(state.automations, agent.id) {
    state.automations.filter { it.ownerAgentId == agent.id }
  }

  LazyColumn(
    modifier = modifier.background(colors.sidebar).testTag("agent_home_workbench"),
    contentPadding = PaddingValues(16.dp),
    verticalArrangement = Arrangement.spacedBy(14.dp),
  ) {
    // 1. Role & Instructions Card
    item(key = "role_card") {
      SettingsCard(title = if (isZh) "角色指令与能力" else "Instructions & Capabilities") {
        Text(
          text = (state.agentInstructions ?: agent.instructions).ifBlank {
            when {
              state.agentProfileLoading -> if (isZh) "读取角色指令…" else "Loading instructions…"
              state.agentProfileError -> if (isZh) "指令暂不可用" else "Instructions unavailable"
              else -> if (isZh) "未设置额外指令" else "No custom instructions"
            }
          },
          style = MaterialTheme.typography.bodyMedium,
          color = colors.ink2,
        )
        Spacer(Modifier.height(10.dp))
        Row(
          modifier = Modifier.horizontalScroll(rememberScrollState()),
          horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
          listOfNotNull(
            engineDisplayName(agent.harnessId),
            if (agent.chatSessionId != null) (if (isZh) "主聊天" else "Main chat") else null,
            if (isZh) "记忆 ${agent.memoryCount}" else "${agent.memoryCount} memories",
            if (agentSchedules.isNotEmpty()) (if (isZh) "定时 ${agentSchedules.size}" else "${agentSchedules.size} schedules") else null,
          ).forEach { cap ->
            StatusPillTag(cap, colors.sunken, colors.muted)
          }
        }
      }
    }

    // 2. Live Delegated Batches (`分工批次`)
    if (state.agentBatches.isNotEmpty()) {
      item(key = "batches_card") {
        SettingsCard(title = if (isZh) "派发分工批次" else "Delegated Batches") {
          state.agentBatches.forEachIndexed { idx, batch ->
            if (idx > 0) {
              Spacer(Modifier.height(10.dp))
              HorizontalDivider(color = colors.line)
              Spacer(Modifier.height(10.dp))
            }
            AgentBatchCardContent(
              batch = batch,
              isZh = isZh,
              enabled = canEdit,
              onControl = { act -> onControlBatch(batch, act) },
              onOpenSession = onOpenDelegatedSession,
            )
          }
        }
      }
    }

    // 3. Active Delegated Code Sessions (`派发的代码会话`)
    item(key = "delegated_sessions") {
      SettingsCard(title = if (isZh) "派发的代码会话 (${delegatedSessions.size})" else "Delegated Code Sessions (${delegatedSessions.size})") {
        if (delegatedSessions.isEmpty()) {
          Text(
            text = if (isZh) "主聊天派发的代码会话会显示在这里。" else "No active delegated code sessions.",
            style = MaterialTheme.typography.bodySmall,
            color = colors.muted,
          )
        } else {
          delegatedSessions.forEach { sess ->
            DelegatedSessionRow(
              session = sess,
              isZh = isZh,
              onClick = { onOpenDelegatedSession(sess.id) },
            )
            Spacer(Modifier.height(6.dp))
          }
        }
      }
    }

    // 4. Memory Proposals & Saved Memories
    item(key = "memories_card") {
      SettingsCard(
        title = if (isZh) "私有记忆" else "Private memories",
        action = {
          IconButton(onClick = { addingMemory = !addingMemory }, enabled = canEdit || addingMemory) {
            if (addingMemory) Icon(Icons.Filled.Close, if (isZh) "收起记忆输入框" else "Hide memory editor")
            else Icon(Icons.Outlined.Add, if (isZh) "添加记忆" else "Add memory")
          }
        },
      ) {
        if (addingMemory) {
          Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedTextField(
              value = newMemoryText,
              onValueChange = { newMemoryText = it },
              label = { Text(if (isZh) "新记忆" else "New memory") },
              singleLine = true,
              enabled = canEdit,
              modifier = Modifier.weight(1f),
            )
            Button(
              onClick = { onAddMemory(newMemoryText.trim()) },
              enabled = newMemoryText.isNotBlank() && canEdit,
              colors = ButtonDefaults.buttonColors(containerColor = colors.accent, contentColor = Color.White),
              modifier = Modifier.heightIn(min = 44.dp),
            ) {
              Text(if (isZh) "记住" else "Save")
            }
          }
          Spacer(Modifier.height(8.dp))
        }
        if (state.agentMemoryProposals.isNotEmpty()) {
          val count = state.agentMemoryProposals.size
          TextButton(onClick = { showSuggestions = !showSuggestions }) {
            Icon(
              if (showSuggestions) Icons.Filled.KeyboardArrowDown else Icons.AutoMirrored.Filled.KeyboardArrowRight,
              contentDescription = null, modifier = Modifier.size(18.dp), tint = colors.muted,
            )
            Spacer(Modifier.width(4.dp))
            Text(if (isZh) {
              if (showSuggestions) "收起记忆建议" else "记忆建议（$count）"
            } else if (showSuggestions) "Hide suggestions" else "Memory suggestions ($count)", color = colors.muted)
          }
          if (showSuggestions) state.agentMemoryProposals.asReversed().forEach { prop ->
            MemoryProposalCard(
              proposal = prop,
              enabled = canEdit,
              isZh = isZh,
              onSave = { onDecideMemoryProposal(prop.id, true) },
              onDismiss = { onDecideMemoryProposal(prop.id, false) },
            )
            Spacer(Modifier.height(8.dp))
          }
        }

        if (state.agentMemories.isEmpty() && !state.agentProfileError && !state.agentProfileLoading) {
          Text(
            text = if (isZh) "还没有记忆" else "No memories yet",
            style = MaterialTheme.typography.bodySmall,
            color = colors.muted,
          )
        } else {
          state.agentMemories.forEach { mem ->
            MemoryItemRow(
              memory = mem,
              enabled = canEdit,
              isZh = isZh,
              onDelete = { onRemoveMemory(mem.id) },
            )
            Spacer(Modifier.height(6.dp))
          }
        }

      }
    }

    // 5. Agent Schedules
    item(key = "schedules_card") {
      SettingsCard(title = if (isZh) "专属定时运行 (${agentSchedules.size})" else "Agent Schedules (${agentSchedules.size})") {
        if (agentSchedules.isEmpty()) {
          Text(
            text = if (isZh) "该 Agent 暂无绑定的定时运行任务。" else "No schedules bound to this Agent.",
            style = MaterialTheme.typography.bodySmall,
            color = colors.muted,
          )
        } else {
          agentSchedules.forEach { sched ->
            AutomationScheduleRow(
              schedule = sched,
              enabled = state.canEditAgent(),
              isZh = isZh,
              onToggle = { onToggleAutomation(sched) },
              onRunNow = { onTriggerAutomationNow(sched) },
            )
            Spacer(Modifier.height(8.dp))
          }
        }
      }
    }
  }
}

@Composable
private fun AgentBatchCardContent(
  batch: AgentBatchItem,
  isZh: Boolean,
  enabled: Boolean,
  onControl: (String) -> Unit,
  onOpenSession: (String) -> Unit,
) {
  val colors = LocalLatchColors.current
  var stop by remember(batch.id, batch.revision) { mutableStateOf(false) }
  if (stop && enabled) AgentConfirm(isZh, if (isZh) "停止本批分工？" else "Stop this batch?",
    if (isZh) "将取消排队任务，停止追加，并请求停止本批新开的代码会话中最初一轮。已有改动仍会保留，已发出的提问仍可能收到回复。"
    else "Cancel queued work and additions. Request a stop for the initial turn of each new code session. Edits stay and sent questions may still receive replies.",
    if (isZh) "停止分工" else "Stop batch", { stop = false }, { onControl("stop") })
  Column(modifier = Modifier.fillMaxWidth()) {
    Row(verticalAlignment = Alignment.CenterVertically) {
      Text(
        text = if (isZh) "进度 ${batch.completedCount}/${batch.totalCount}" else "${batch.completedCount}/${batch.totalCount} done",
        style = MaterialTheme.typography.titleSmall,
        color = colors.ink,
        modifier = Modifier.weight(1f),
      )
      if (batch.status == "running") {
        if (batch.tasks.any { it.status == "queued" }) TextButton(enabled = enabled, onClick = { onControl("pause") }) { Text(if (isZh) "暂停" else "Pause", color = colors.amber) }
        TextButton(enabled = enabled, onClick = { stop = true }) { Text(if (isZh) "停止" else "Stop", color = colors.red) }
      } else if (batch.status == "paused") {
        TextButton(enabled = enabled, onClick = { onControl("resume") }) { Text(if (isZh) "继续" else "Resume", color = colors.accentInk) }
        TextButton(enabled = enabled, onClick = { stop = true }) { Text(if (isZh) "停止" else "Stop", color = colors.red) }
      }
    }
    LinearProgressIndicator(
      progress = { (batch.completedCount.toFloat() / batch.totalCount.coerceAtLeast(1)).coerceIn(0f, 1f) },
      color = colors.accent,
      trackColor = colors.sunken,
      modifier = Modifier.fillMaxWidth().height(5.dp).clip(RoundedCornerShape(3.dp)),
    )
    Spacer(Modifier.height(8.dp))
    batch.tasks.forEach { task ->
      Row(
        modifier = Modifier
          .fillMaxWidth()
          .clip(RoundedCornerShape(8.dp))
          .background(colors.sunken)
          .then(
            if (task.sessionId != null) Modifier.clickable { onOpenSession(task.sessionId) } else Modifier,
          )
          .padding(horizontal = 10.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        Column(modifier = Modifier.weight(1f)) {
          Text(task.title, style = MaterialTheme.typography.bodySmall, color = colors.ink, maxLines = 1, overflow = TextOverflow.Ellipsis)
          if (task.summary.isNotBlank()) {
            Text(task.summary, style = MaterialTheme.typography.labelSmall, color = colors.muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
          }
        }
        if (task.sessionId != null) {
          Text(if (isZh) "查看 →" else "Open →", style = MaterialTheme.typography.labelMedium, color = colors.accentInk)
        }
      }
      Spacer(Modifier.height(4.dp))
    }
  }
}

@Composable
private fun DelegatedSessionRow(
  session: SessionSummaryItem,
  isZh: Boolean,
  onClick: () -> Unit,
) {
  val colors = LocalLatchColors.current
  Row(
    modifier = Modifier
      .fillMaxWidth()
      .clip(RoundedCornerShape(10.dp))
      .background(colors.sunken)
      .border(1.dp, colors.line, RoundedCornerShape(10.dp))
      .latchPressable(onClick = onClick)
      .padding(horizontal = 12.dp, vertical = 10.dp),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    EngineTile(harnessId = session.harnessId, size = 16.dp)
    Spacer(Modifier.width(10.dp))
    Column(modifier = Modifier.weight(1f)) {
      Text(session.title, style = MaterialTheme.typography.bodyMedium, color = colors.ink, maxLines = 1, overflow = TextOverflow.Ellipsis)
      Text("${session.projectName} · ${session.relativeTime.ifBlank { session.status }}", style = MaterialTheme.typography.labelSmall, color = colors.muted)
    }
    Text(if (isZh) "进入代码 →" else "Code →", style = MaterialTheme.typography.labelMedium, color = colors.accentInk)
  }
}

@Composable
private fun MemoryProposalCard(
  proposal: AgentMemoryProposalItem,
  enabled: Boolean,
  isZh: Boolean,
  onSave: () -> Unit,
  onDismiss: () -> Unit,
) {
  val colors = LocalLatchColors.current
  Column(
    modifier = Modifier
      .fillMaxWidth()
      .clip(RoundedCornerShape(10.dp))
      .background(colors.amberSoft)
      .border(1.dp, colors.amber.copy(alpha = 0.4f), RoundedCornerShape(10.dp))
      .padding(12.dp),
  ) {
    if (proposal.external) Text(if (isZh) "来自外部内容，保存后仅作资料。" else "External content. Saved as reference only.", color = colors.amber)
    Text(proposal.text, style = MaterialTheme.typography.bodyMedium, color = colors.ink)
    if (proposal.reason.isNotBlank()) {
      Spacer(Modifier.height(2.dp))
      Text(proposal.reason, style = MaterialTheme.typography.bodySmall, color = colors.muted)
    }
    Spacer(Modifier.height(8.dp))
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
      Button(
        onClick = onSave,
        enabled = enabled,
        colors = ButtonDefaults.buttonColors(containerColor = colors.accent, contentColor = Color.White),
        modifier = Modifier.heightIn(min = 36.dp),
      ) {
        Text(if (proposal.external) (if (isZh) "保存为资料" else "Save as reference") else (if (isZh) "记住" else "Remember"))
      }
      OutlinedButton(enabled = enabled, onClick = onDismiss, modifier = Modifier.heightIn(min = 36.dp)) {
        Text(if (isZh) "忽略" else "Ignore", color = colors.ink2)
      }
    }
  }
}

@Composable
private fun MemoryItemRow(
  memory: AgentMemoryItem,
  enabled: Boolean,
  isZh: Boolean,
  onDelete: () -> Unit,
) {
  val colors = LocalLatchColors.current
  Row(
    modifier = Modifier
      .fillMaxWidth()
      .clip(RoundedCornerShape(10.dp))
      .background(colors.sunken)
      .padding(horizontal = 12.dp, vertical = 8.dp),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    Column(modifier = Modifier.weight(1f)) {
      Text(memory.text, style = MaterialTheme.typography.bodyMedium, color = colors.ink)
      Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
        if (memory.inferred) Text(if (isZh) "它推断的" else "Inferred", style = MaterialTheme.typography.labelSmall, color = colors.muted)
        if (memory.externalSource) {
          StatusPillTag(if (isZh) "来自外部内容" else "External source", colors.amberSoft, colors.amber)
        }
        if (memory.updatedAt.isNotBlank()) {
          Text(memory.updatedAt, style = MaterialTheme.typography.labelSmall, color = colors.faint)
        }
      }
    }
    var remove by remember(memory) { mutableStateOf(false) }
    if (remove && enabled) AgentConfirm(isZh, if (isZh) "删除这条记忆？" else "Delete this memory?", memory.text,
      if (isZh) "删除" else "Delete", { remove = false }, onDelete)
    IconButton(enabled = enabled, onClick = { remove = true }, modifier = Modifier.size(44.dp)) {
      Icon(Icons.Outlined.Delete, contentDescription = if (isZh) "删除记忆" else "Delete", tint = colors.muted, modifier = Modifier.size(18.dp))
    }
  }
}

@Composable
private fun AutomationScheduleRow(
  schedule: AutomationScheduleItem,
  enabled: Boolean,
  isZh: Boolean,
  onToggle: () -> Unit,
  onRunNow: () -> Unit,
) {
  val colors = LocalLatchColors.current
  Row(
    modifier = Modifier
      .fillMaxWidth()
      .clip(RoundedCornerShape(10.dp))
      .background(colors.sunken)
      .padding(horizontal = 12.dp, vertical = 10.dp),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    Column(modifier = Modifier.weight(1f)) {
      Text(schedule.name, style = MaterialTheme.typography.titleSmall, color = colors.ink)
      Text(
        text = buildString {
          append(schedule.scheduleText)
          if (!schedule.nextRunText.isNullOrBlank()) append(" · ${schedule.nextRunText}")
        },
        style = MaterialTheme.typography.labelSmall,
        color = colors.muted,
      )
    }
    var decision by remember(schedule.id, schedule.revision) { mutableStateOf<String?>(null) }
    decision?.takeIf { enabled }?.let { kind ->
      val action = when (kind) {
        "run" -> if (isZh) "立即运行" else "Run now"
        else -> if (isZh) "启用定时" else "Enable"
      }
      val effect = when (kind) {
        "run" -> if (isZh) "将在配对电脑上执行一次，不更改定时计划。" else "Run once on the paired computer. The schedule stays unchanged."
        else -> if (isZh) "将在配对电脑上按此时间自动执行。" else "Runs automatically on the paired computer at this time."
      }
      AgentConfirm(isZh, schedule.name, schedule.scheduleText + "\n\n" + effect, action,
        { decision = null }, if (kind == "run") onRunNow else onToggle)
    }
    TextButton(enabled = enabled, onClick = { decision = "run" }, modifier = Modifier.heightIn(min = 38.dp)) {
      Text(if (isZh) "立即运行" else "Run", color = colors.accentInk)
    }
    Switch(checked = schedule.enabled, enabled = enabled, onCheckedChange = { if (it) decision = "enable" else onToggle() },
      modifier = Modifier.semantics { contentDescription = schedule.name })
  }
}

/**
 * Companion Apps & Extensions Inspector (`AGENTS.md` invariant: never imply OS sandboxing;
 * truthfully state that native mobile iframe/webview app pages are not yet implemented).
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AppsCatalogScreen(
  state: LatchUiState,
  onInspectApp: (AppCatalogItem?) -> Unit = {},
  onOpenOriginatedSession: (String) -> Unit = {},
) {
  val colors = LocalLatchColors.current
  val isZh = state.isZh
  val inspectedApp = remember(state.selectedAppId, state.appsCatalog) {
    state.appsCatalog.firstOrNull { it.id == state.selectedAppId }
  }

  Column(
    modifier = Modifier
      .fillMaxSize()
      .background(colors.sidebar)
      .testTag("apps_catalog_screen"),
  ) {
    Column(modifier = Modifier.padding(horizontal = 16.dp, vertical = 12.dp)) {
      Text(
        text = if (isZh) "应用与扩展检视" else "Apps & Extensions",
        style = MaterialTheme.typography.headlineSmall,
        color = colors.ink,
      )
      Text(
        text = if (isZh) {
          "检视已配对 Mac 上的插件应用能力、数据状态与关联会话（插件是可信本机代码，并非 OS 沙箱）"
        } else {
          "Inspect plugin capabilities, storage status & originated sessions on your paired Mac"
        },
        style = MaterialTheme.typography.bodySmall,
        color = colors.muted,
      )
    }
    HorizontalDivider(color = colors.line)

    LazyColumn(
      contentPadding = PaddingValues(14.dp),
      verticalArrangement = Arrangement.spacedBy(10.dp),
      modifier = Modifier.fillMaxSize(),
    ) {
      if (state.appsCatalog.isEmpty()) {
        item {
          Column(
            modifier = Modifier
              .fillMaxWidth()
              .clip(RoundedCornerShape(12.dp))
              .background(colors.card)
              .border(1.dp, colors.line, RoundedCornerShape(12.dp))
              .padding(20.dp),
          ) {
            Text(
              text = if (isZh) "当前连接的 Mac 尚未安装带应用页的插件" else "No App Extensions Installed",
              style = MaterialTheme.typography.titleSmall,
              color = colors.ink,
            )
            Spacer(Modifier.height(4.dp))
            Text(
              text = if (isZh) "可在 Mac 桌面端「设置 › 插件」中添加扩展；移动端支持检视其已批准能力、存储占用、诊断记录及发起的会话。" else "Install app extensions in Latch Desktop Settings > Plugins.",
              style = MaterialTheme.typography.bodyMedium,
              color = colors.muted,
            )
          }
        }
      }

      items(state.appsCatalog, key = { it.id }) { app ->
        val originatedCount = remember(state.sessions, app.id, app.title) {
          state.sessions.count { it.originAppTitle == app.title || it.originAppTitle == app.id }
        }
        Column(
          modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(colors.card)
            .border(1.dp, colors.line, RoundedCornerShape(12.dp))
            .latchPressable { onInspectApp(app) }
            .padding(14.dp)
            .testTag("app_card_${app.id}"),
        ) {
          Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
              text = app.title,
              style = MaterialTheme.typography.titleSmall,
              color = colors.ink,
              modifier = Modifier.weight(1f),
            )
            if (app.version.isNotBlank()) {
              StatusPillTag("v${app.version}", colors.sunken, colors.muted)
            }
          }
          Spacer(Modifier.height(4.dp))
          Text(app.summary, style = MaterialTheme.typography.bodySmall, color = colors.muted)
          Spacer(Modifier.height(8.dp))
          Row(
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
          ) {
            StatusPillTag(
              label = if (isZh) "能力 ${app.capabilities.size}" else "${app.capabilities.size} capabilities",
              bg = colors.sunken,
              fg = colors.ink2,
            )
            if (originatedCount > 0) {
              StatusPillTag(
                label = if (isZh) "关联会话 $originatedCount" else "$originatedCount sessions",
                bg = colors.accentSoft,
                fg = colors.accentInk,
              )
            }
          }
        }
      }
    }
  }

  if (inspectedApp != null) {
    val detail = state.appInspector
    val originatedSessions = remember(state.sessions, inspectedApp.id, inspectedApp.title) {
      state.sessions.filter { it.originAppTitle == inspectedApp.title || it.originAppTitle == inspectedApp.id }
    }

    ModalBottomSheet(onDismissRequest = { onInspectApp(null) }, containerColor = colors.raised) {
      Column(
        modifier = Modifier
          .fillMaxWidth()
          .padding(horizontal = 20.dp, vertical = 12.dp),
      ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
          Text(
            text = inspectedApp.title,
            style = MaterialTheme.typography.titleMedium,
            color = colors.ink,
            modifier = Modifier.weight(1f),
          )
          if (inspectedApp.version.isNotBlank()) {
            StatusPillTag("v${inspectedApp.version}", colors.sunken, colors.muted)
          }
        }
        Spacer(Modifier.height(4.dp))
        Text(inspectedApp.summary, style = MaterialTheme.typography.bodySmall, color = colors.muted)

        Spacer(Modifier.height(10.dp))
        Box(
          modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(colors.sunken)
            .border(1.dp, colors.line, RoundedCornerShape(10.dp))
            .padding(12.dp),
        ) {
          Text(
            text = if (isZh) {
              "原生插件页面框尚未实现：移动端不挂载插件 Web 页面，仅检视其已批准清单能力、持久化文档状态与关联会话。"
            } else {
              "Native mobile plugin page frame is not yet implemented; inspect approved capabilities, data status & sessions below."
            },
            style = MaterialTheme.typography.bodySmall,
            color = colors.ink2,
          )
        }

        Spacer(Modifier.height(12.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp), modifier = Modifier.fillMaxWidth()) {
          Column(
            modifier = Modifier
              .weight(1f)
              .clip(RoundedCornerShape(10.dp))
              .background(colors.card)
              .border(1.dp, colors.line, RoundedCornerShape(10.dp))
              .padding(12.dp),
          ) {
            Text(if (isZh) "存储数据" else "App Data", style = MaterialTheme.typography.labelMedium, color = colors.muted)
            Spacer(Modifier.height(4.dp))
            val kb = ((detail?.storageBytes ?: 0L) + 1023L) / 1024L
            Text(
              text = if (isZh) "${detail?.documentCount ?: 0} 份文档 · ${kb} KB" else "${detail?.documentCount ?: 0} docs · ${kb} KB",
              style = MaterialTheme.typography.titleSmall,
              color = colors.ink,
            )
          }
          Column(
            modifier = Modifier
              .weight(1f)
              .clip(RoundedCornerShape(10.dp))
              .background(colors.card)
              .border(1.dp, colors.line, RoundedCornerShape(10.dp))
              .padding(12.dp),
          ) {
            Text(if (isZh) "运行诊断" else "Diagnostics", style = MaterialTheme.typography.labelMedium, color = colors.muted)
            Spacer(Modifier.height(4.dp))
            val errCount = detail?.diagnosticsCount ?: 0
            Text(
              text = if (errCount == 0) (if (isZh) "正常（0 条告警）" else "Healthy (0 warnings)") else (if (isZh) "$errCount 条诊断记录" else "$errCount entries"),
              style = MaterialTheme.typography.titleSmall,
              color = if (errCount == 0) colors.green else colors.amber,
            )
          }
        }

        val diagText = detail?.diagnosticsSummary
        if (!diagText.isNullOrBlank()) {
          Spacer(Modifier.height(6.dp))
          Text(diagText, style = MaterialTheme.typography.labelSmall, color = colors.amber)
        }

        Spacer(Modifier.height(12.dp))
        Text(
          text = if (isZh) "已批准清单能力" else "Approved Manifest Capabilities",
          style = MaterialTheme.typography.labelLarge,
          color = colors.ink,
        )
        Spacer(Modifier.height(6.dp))
        if (inspectedApp.capabilities.isEmpty()) {
          Text(
            text = if (isZh) "仅基础隔离页面能力（无额外宿主方法授权）" else "Base page capabilities only",
            style = MaterialTheme.typography.bodySmall,
            color = colors.muted,
          )
        } else {
          Row(
            modifier = Modifier.horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
          ) {
            inspectedApp.capabilities.forEach { cap ->
              StatusPillTag(cap, colors.card, colors.ink2)
            }
          }
        }

        if (originatedSessions.isNotEmpty()) {
          Spacer(Modifier.height(12.dp))
          Text(
            text = if (isZh) "由该应用发起的会话" else "Originated Sessions",
            style = MaterialTheme.typography.labelLarge,
            color = colors.ink,
          )
          Spacer(Modifier.height(6.dp))
          originatedSessions.take(4).forEach { sess ->
            DelegatedSessionRow(
              session = sess,
              isZh = isZh,
              onClick = {
                onInspectApp(null)
                onOpenOriginatedSession(sess.id)
              },
            )
            Spacer(Modifier.height(6.dp))
          }
        }
        Spacer(Modifier.height(18.dp))
      }
    }
  }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SettingsScreen(
  state: LatchUiState,
  onSelectUsageRange: (String) -> Unit,
  onSetConnectionMode: (String, NativeConnectionMode) -> Unit = { _, _ -> },
  onOpenAddComputer: () -> Unit,
  onReconnectComputer: () -> Unit,
  onRemoveComputer: (String) -> Unit,
  onUpdateAppearance: (
    ThemeModeChoice,
    SurfacePaletteChoice,
    AccentChoice,
    MotionChoice,
    LanguageChoice,
    Boolean,
  ) -> Unit,
) {
  val colors = LocalLatchColors.current
  val isZh = state.isZh
  val context = LocalContext.current
  var licensesOpen by rememberSaveable { mutableStateOf(false) }

  LazyColumn(
    modifier = Modifier
      .fillMaxSize()
      .background(colors.sidebar)
      .testTag("settings_screen"),
    contentPadding = PaddingValues(16.dp),
    verticalArrangement = Arrangement.spacedBy(14.dp),
  ) {
    item {
      Text(if (isZh) "设置" else "Settings", style = MaterialTheme.typography.headlineSmall, color = colors.ink)
    }

    // 1. Paired Computers & Per-Computer Connection Mode (`AUTO` / `RELAY_PREFERRED` / `RELAY_ONLY`)
    item {
      SettingsCard(title = if (isZh) "已配对电脑与连接路由" else "Paired Computers & Routing") {
        state.pairedDevices.forEach { dev ->
          val isActive = dev.hostId == state.activeHostId
          val connLabel = when {
            !isActive -> if (isZh) "待机" else "Standby"
            state.connectionState == "direct" -> if (isZh) "局域网直连" else "Direct LAN"
            state.connectionState == "relay" -> if (isZh) "盲中继加密" else "Blind Relay"
            state.connectionState == "reconnecting" || state.connectionState == "connecting" -> if (isZh) "正在连接…" else "Connecting…"
            else -> if (isZh) "离线" else "Offline"
          }
          Row(
            modifier = Modifier.fillMaxWidth().padding(vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
          ) {
            Column(modifier = Modifier.weight(1f)) {
              Text(dev.hostName, style = MaterialTheme.typography.titleSmall, color = colors.ink)
              Text(
                text = "Host ID: ${dev.hostId.take(12)}… · $connLabel",
                style = MaterialTheme.typography.labelSmall,
                color = colors.muted,
              )
            }
            TextButton(onClick = onReconnectComputer, modifier = Modifier.heightIn(min = 42.dp)) {
              Text(if (isZh) "重连" else "Reconnect", color = colors.accentInk)
            }
            TextButton(
              onClick = { onRemoveComputer(dev.hostId) },
              modifier = Modifier.heightIn(min = 42.dp),
            ) {
              Text(if (isZh) "移除" else "Remove", color = colors.red)
            }
          }

          if (isActive) {
            val activeMode = state.connectionModes[dev.hostId] ?: NativeConnectionMode.AUTO
            Spacer(Modifier.height(6.dp))
            Text(
              text = if (isZh) "连接策略" else "Connection Mode",
              style = MaterialTheme.typography.labelMedium,
              color = colors.muted,
            )
            Spacer(Modifier.height(6.dp))
            Row(
              modifier = Modifier.horizontalScroll(rememberScrollState()),
              horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
              listOf(
                NativeConnectionMode.AUTO to (if (isZh) "自动（直连优先）" else "Auto (LAN First)"),
                NativeConnectionMode.RELAY_PREFERRED to (if (isZh) "优先中继" else "Prefer Relay"),
                NativeConnectionMode.RELAY_ONLY to (if (isZh) "仅经中继" else "Relay Only"),
              ).forEach { (mode, label) ->
                val sel = activeMode == mode
                OutlinedButton(
                  onClick = { onSetConnectionMode(dev.hostId, mode) },
                  modifier = Modifier.heightIn(min = 38.dp).testTag("conn_mode_${mode.name.lowercase()}"),
                ) {
                  Text(label, color = if (sel) colors.accentInk else colors.ink2, style = MaterialTheme.typography.labelLarge)
                }
              }
            }
            Spacer(Modifier.height(4.dp))
            Text(
              text = if (isZh) {
                "自动模式并发竞速局域网直连与盲中继，并在空闲时无感升级回局域网直连；仅经中继模式不发起局域网探测。"
              } else {
                "Auto races Direct LAN and Relay concurrently and upgrades back to LAN when idle."
              },
              style = MaterialTheme.typography.bodySmall,
              color = colors.faint,
            )
          }
        }
        Spacer(Modifier.height(10.dp))
        OutlinedButton(
          onClick = onOpenAddComputer,
          modifier = Modifier.fillMaxWidth().heightIn(min = 44.dp),
        ) {
          Text(if (isZh) "+ 配对新电脑" else "+ Pair Another Mac", color = colors.ink)
        }
      }
    }

    // 2. Quota & Usage (`AGENTS.md`: 模型密钥只在本机 Mac 填写，不返回任何设备)
    item {
      SettingsCard(title = if (isZh) "额度与用量" else "Quota & Token Usage") {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
          listOf("24h", "7d", "30d", "90d").forEach { r ->
            val sel = state.usageRange == r
            OutlinedButton(
              onClick = { onSelectUsageRange(r) },
              modifier = Modifier.heightIn(min = 38.dp),
            ) {
              Text(r, color = if (sel) colors.accentInk else colors.muted)
            }
          }
        }
        Spacer(Modifier.height(8.dp))
        Text(
          text = if (isZh) "区间累计用量：${state.usageTotalTokensText}" else "Total Usage: ${state.usageTotalTokensText}",
          style = MaterialTheme.typography.bodyMedium,
          color = colors.ink,
        )
        state.quotaRows.forEach { q ->
          Spacer(Modifier.height(12.dp))
          Row(verticalAlignment = Alignment.CenterVertically) {
            EngineTile(harnessId = q.harnessId, size = 16.dp)
            Spacer(Modifier.width(7.dp))
            Text(q.label, style = MaterialTheme.typography.bodySmall, color = colors.ink, modifier = Modifier.weight(1f))
            Text("${q.usedPercent}% · ${q.windowText}", style = MaterialTheme.typography.labelSmall, color = colors.muted)
          }
          if (!q.expiryText.isNullOrBlank()) {
            Spacer(Modifier.height(2.dp))
            Text(q.expiryText, style = MaterialTheme.typography.labelSmall, color = colors.faint)
          }
          Spacer(Modifier.height(5.dp))
          LinearProgressIndicator(
            progress = { (q.usedPercent / 100f).coerceIn(0f, 1f) },
            color = when (q.state) {
              "exhausted" -> colors.red
              "warning" -> colors.amber
              else -> colors.accent
            },
            trackColor = colors.sunken,
            modifier = Modifier.fillMaxWidth().height(6.dp).clip(RoundedCornerShape(3.dp)),
          )
        }
        Spacer(Modifier.height(10.dp))
        Text(
          text = if (isZh) "模型 API 密钥仅在 Mac 本机填写与保存，不会传输到移动设备。" else "Model API keys stay exclusively on your Mac.",
          style = MaterialTheme.typography.bodySmall,
          color = colors.faint,
        )
      }
    }

    // 3. Security & Biometric Lock
    item {
      SettingsCard(title = if (isZh) "安全与正文验证窗口" else "Security & Content Window") {
        Row(
          modifier = Modifier.fillMaxWidth(),
          verticalAlignment = Alignment.CenterVertically,
        ) {
          Column(modifier = Modifier.weight(1f)) {
            Text(
              text = if (isZh) "开启正文前要求生物识别验证" else "Require Biometrics for Content Window",
              style = MaterialTheme.typography.bodyMedium,
              color = colors.ink,
            )
            Text(
              text = if (isZh) "每次开启 10 分钟会话正文窗口时调用系统指纹/面容验证；进入后台立即撤下私有正文与排队草稿。" else "Prompt Android BiometricPrompt when opening a 10-min content lease.",
              style = MaterialTheme.typography.bodySmall,
              color = colors.muted,
            )
          }
          Switch(
            checked = state.biometricLockEnabled,
            onCheckedChange = { enabled ->
              onUpdateAppearance(
                state.themeMode, state.surfacePalette, state.accentChoice,
                state.motionChoice, state.languageChoice, enabled,
              )
            },
          )
        }
      }
    }

    // 4. Appearance, Accent, Motion & Language
    item {
      SettingsCard(title = if (isZh) "外观、配色、动效与语言" else "Appearance & Language") {
        Text(if (isZh) "明暗模式" else "Theme Mode", style = MaterialTheme.typography.labelMedium, color = colors.muted)
        Spacer(Modifier.height(6.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
          listOf(
            ThemeModeChoice.SYSTEM to (if (isZh) "跟随系统" else "System"),
            ThemeModeChoice.LIGHT to (if (isZh) "浅色" else "Light"),
            ThemeModeChoice.DARK to (if (isZh) "深色" else "Dark"),
          ).forEach { (choice, label) ->
            val sel = state.themeMode == choice
            OutlinedButton(
              onClick = {
                onUpdateAppearance(
                  choice, state.surfacePalette, state.accentChoice,
                  state.motionChoice, state.languageChoice, state.biometricLockEnabled,
                )
              },
              modifier = Modifier.heightIn(min = 38.dp).testTag("theme_mode_${choice.name}"),
            ) {
              Text(label, color = if (sel) colors.accentInk else colors.ink2)
            }
          }
        }

        Spacer(Modifier.height(10.dp))
        Text(if (isZh) "底色质感" else "Surface Palette", style = MaterialTheme.typography.labelMedium, color = colors.muted)
        Spacer(Modifier.height(6.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
          listOf(
            SurfacePaletteChoice.INK to (if (isZh) "墨黑/纯白" else "Ink"),
            SurfacePaletteChoice.MIST to (if (isZh) "冷雾" else "Mist"),
            SurfacePaletteChoice.WARM to (if (isZh) "暖纸" else "Warm"),
          ).forEach { (choice, label) ->
            val sel = state.surfacePalette == choice
            OutlinedButton(
              onClick = {
                onUpdateAppearance(
                  state.themeMode, choice, state.accentChoice,
                  state.motionChoice, state.languageChoice, state.biometricLockEnabled,
                )
              },
              modifier = Modifier.heightIn(min = 38.dp),
            ) {
              Text(label, color = if (sel) colors.accentInk else colors.ink2)
            }
          }
        }

        Spacer(Modifier.height(10.dp))
        Text(if (isZh) "主色调" else "Accent", style = MaterialTheme.typography.labelMedium, color = colors.muted)
        Spacer(Modifier.height(6.dp))
        Row(
          modifier = Modifier.horizontalScroll(rememberScrollState()),
          horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
          listOf(
            AccentChoice.BLUE to (if (isZh) "经典蓝" else "Blue"),
            AccentChoice.PINE to (if (isZh) "松石绿" else "Pine"),
            AccentChoice.SLATE to (if (isZh) "岩灰蓝" else "Slate"),
            AccentChoice.PLUM to (if (isZh) "梅紫" else "Plum"),
            AccentChoice.SAND to (if (isZh) "暖金沙" else "Sand"),
          ).forEach { (acc, label) ->
            val sel = state.accentChoice == acc
            OutlinedButton(
              onClick = {
                onUpdateAppearance(
                  state.themeMode, state.surfacePalette, acc,
                  state.motionChoice, state.languageChoice, state.biometricLockEnabled,
                )
              },
              modifier = Modifier.heightIn(min = 38.dp),
            ) {
              Text(label, color = if (sel) colors.accentInk else colors.ink2)
            }
          }
        }

        Spacer(Modifier.height(10.dp))
        Row(
          modifier = Modifier.fillMaxWidth(),
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.SpaceBetween,
        ) {
          Text(if (isZh) "减弱动态效果" else "Reduced Motion", style = MaterialTheme.typography.bodyMedium, color = colors.ink)
          Switch(
            checked = state.motionChoice == MotionChoice.REDUCED,
            onCheckedChange = { red ->
              onUpdateAppearance(
                state.themeMode, state.surfacePalette, state.accentChoice,
                if (red) MotionChoice.REDUCED else MotionChoice.SYSTEM,
                state.languageChoice, state.biometricLockEnabled,
              )
            },
          )
        }

        Spacer(Modifier.height(6.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
          listOf(
            LanguageChoice.ZH_CN to "简体中文",
            LanguageChoice.EN to "English",
          ).forEach { (lang, label) ->
            val sel = state.languageChoice == lang
            OutlinedButton(
              onClick = {
                onUpdateAppearance(
                  state.themeMode, state.surfacePalette, state.accentChoice,
                  state.motionChoice, lang, state.biometricLockEnabled,
                )
              },
              modifier = Modifier.heightIn(min = 38.dp),
            ) {
              Text(label, color = if (sel) colors.accentInk else colors.ink2)
            }
          }
        }
      }
    }

    // 5. About & Bundled Open-Source Licenses
    item {
      SettingsCard(title = if (isZh) "关于 Latch Android" else "About Latch Android") {
        Text(
          text = "Latch Android 0.2.0 · Pure Kotlin & Jetpack Compose",
          style = MaterialTheme.typography.bodyMedium,
          color = colors.ink,
        )
        Spacer(Modifier.height(8.dp))
        OutlinedButton(
          onClick = { licensesOpen = true },
          modifier = Modifier.fillMaxWidth().heightIn(min = 44.dp).testTag("open_licenses_btn"),
        ) {
          Text(if (isZh) "查看开源许可与商标声明" else "Open-Source Licenses & Notices", color = colors.ink)
        }
      }
    }
  }

  if (licensesOpen) {
    val combinedText = remember {
      val files = listOf("NOTICE-android.txt", "SOURCES.txt", "NOTICE-brands.txt", "LICENSE-lobe-icons.txt", "LICENSE-Apache-2.0.txt")
      files.joinToString("\n\n" + "=".repeat(48) + "\n\n") { fname ->
        runCatching {
          context.assets.open("licenses/$fname").bufferedReader().use { it.readText() }
        }.getOrDefault("")
      }
    }
    ModalBottomSheet(onDismissRequest = { licensesOpen = false }, containerColor = colors.raised) {
      LazyColumn(
        modifier = Modifier
          .fillMaxWidth()
          .heightIn(min = 320.dp, max = 560.dp)
          .padding(16.dp),
      ) {
        item {
          Text(combinedText, fontFamily = FontFamily.Monospace, fontSize = 11.sp, color = colors.ink2)
        }
      }
    }
  }
}

@Composable
private fun SettingsCard(
  title: String,
  action: (@Composable () -> Unit)? = null,
  content: @Composable () -> Unit,
) {
  val colors = LocalLatchColors.current
  Column(
    modifier = Modifier
      .fillMaxWidth()
      .clip(RoundedCornerShape(12.dp))
      .background(colors.card)
      .border(1.dp, colors.line, RoundedCornerShape(12.dp))
      .padding(16.dp),
  ) {
    if (action == null) {
      Text(title, style = MaterialTheme.typography.titleMedium, color = colors.ink)
      Spacer(Modifier.height(10.dp))
    } else {
      Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
        Text(title, style = MaterialTheme.typography.titleMedium, color = colors.ink, modifier = Modifier.weight(1f))
        action()
      }
    }
    content()
  }
}
