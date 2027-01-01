package codes.latch.android.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ErrorOutline
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import codes.latch.android.theme.LocalLatchColors
import codes.latch.core.LimitTime
import codes.latch.core.ProjectedTurn
import codes.latch.core.TurnEnd
import kotlinx.coroutines.delay

/** How a turn ended, if not with a plain answer, and for the latest one what leads on from it. */
@Composable
internal fun TurnEndView(
  turn: ProjectedTurn,
  end: TurnEnd?,
  can: TurnEnd.Can,
  ready: Boolean,
  harness: String,
  isZh: Boolean,
  onSend: (text: String, at: Long?) -> Unit,
  onNewSession: (upTo: String) -> Unit,
) {
  val colors = LocalLatchColors.current
  val run = end?.run
  val interrupted = end?.interrupted ?: (turn.outcome == "interrupted")
  val failed = !interrupted && (end != null || turn.outcome == "failed")
  val words = when {
    run != null || turn.failures.isNotEmpty() -> null
    interrupted -> if (isZh) "回复中断" else "Reply interrupted"
    failed -> if (isZh) "执行失败" else "Failed"
    turn.outcome == "stopped" -> if (isZh) "已停止" else "Stopped"
    else -> return
  }
  val now = minuteClock(listOfNotNull(end?.resetsAt) + turn.failures.mapNotNull { it.resetsAt })
  Column(Modifier.fillMaxWidth().padding(top = 10.dp).testTag("turn_end"), verticalArrangement = Arrangement.spacedBy(2.dp)) {
    when {
      run != null -> EndLine(run.words(harness, isZh), if (run.reason == TurnEnd.Reason.EXITED) colors.red else colors.amber)
      words != null -> Text(words, style = MaterialTheme.typography.labelMedium,
        color = if (failed) colors.red else colors.muted)
      else -> for (note in turn.failures) {
        val resets = note.resetsAt?.takeIf { it > now }?.let { " · " + LimitTime.left(it, now, isZh) }
        EndLine(note.text + resets.orEmpty(), colors.red)
      }
    }
    val ways = end?.ways(can, now).orEmpty()
    if (ways.isNotEmpty()) TurnWays(end!!, ways, ready, now, isZh, onSend, onNewSession)
  }
}

@Composable
private fun EndLine(text: String, tint: Color) =
  Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
    Icon(Icons.Outlined.ErrorOutline, null, Modifier.padding(top = 2.dp).size(16.dp), tint)
    Text(text, style = MaterialTheme.typography.bodyMedium, color = LocalLatchColors.current.ink2)
  }

@Composable
private fun TurnWays(
  end: TurnEnd,
  ways: List<TurnEnd.Way>,
  ready: Boolean,
  now: Long,
  isZh: Boolean,
  onSend: (text: String, at: Long?) -> Unit,
  onNewSession: (upTo: String) -> Unit,
) {
  val colors = LocalLatchColors.current
  var asking by remember(end) { mutableStateOf<TurnEnd.Way?>(null) }
  FlowRow {
    for (way in ways) TextButton(
      enabled = ready,
      contentPadding = PaddingValues(horizontal = 10.dp),
      modifier = Modifier.heightIn(min = 44.dp).testTag("turn_" + way.step.name.lowercase() + if (way.at == null) "" else "_later"),
      onClick = {
        if (way.step == TurnEnd.Step.RETRY && end.effects.warning(isZh) != null) asking = way
        else if (way.step == TurnEnd.Step.NEW_SESSION) onNewSession(end.upTo)
        else end.prompt(way.step, isZh)?.let { onSend(it, way.at) }
      },
    ) {
      Text(end.label(way, now, isZh), style = MaterialTheme.typography.labelLarge,
        color = if (way == ways.first()) colors.accentInk else colors.ink2)
    }
  }
  asking?.let { way ->
    AgentConfirm(isZh, if (isZh) "重试这一轮？" else "Retry this turn?", end.effects.warning(isZh).orEmpty(),
      end.label(way, now, isZh), { asking = null }) { end.resend?.let { onSend(it, way.at) } }
  }
}

/** The time, read again every minute while one of `until` lies ahead. */
@Composable
internal fun minuteClock(until: List<Long>): Long {
  var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
  if (until.any { it > now }) LaunchedEffect(Unit) {
    while (true) {
      delay(60_000 - System.currentTimeMillis() % 60_000)
      now = System.currentTimeMillis()
    }
  }
  return now
}
