package codes.latch.android.ui

import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import codes.latch.core.SlashEdit

/**
 * The composer's text with its caret. The words belong to the ViewModel, so a draft outlives the page; the caret and
 * the keyboard's composition live here. Words that come from elsewhere, such as a card's or the empty draft after a
 * send, replace the text and put the caret behind them.
 *
 * `read` gives the draft as it is now: a page that has not been drawn again yet must not undo what was typed since.
 */
@Stable
internal class ComposerText(private val read: () -> String, private val report: (String) -> Unit) {
  var value by mutableStateOf(behind(read()))
    private set
  val text: String get() = value.text
  /** Where typing goes on. Null while something is selected. */
  val caret: Int? get() = value.selection.takeIf { it.collapsed }?.start

  fun type(next: TextFieldValue) = take(next)
  fun replace(text: String) = take(behind(text))
  fun place(edit: SlashEdit) = take(TextFieldValue(edit.text, TextRange(edit.selectionStart, edit.selectionEnd)))

  /** The draft on the page has changed. Nothing happens when that was this text. */
  fun follow() {
    val draft = read()
    if (draft != value.text) value = behind(draft)
  }

  private fun take(next: TextFieldValue) {
    if (next.text != value.text) {
      report(next.text)
      // The ViewModel keeps no draft beyond its limit.
      if (read() != next.text) return
    }
    value = next
  }

  private fun behind(text: String) = TextFieldValue(text, TextRange(text.length))
}
