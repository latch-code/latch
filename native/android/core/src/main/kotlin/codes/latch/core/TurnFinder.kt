package codes.latch.core

/** Finds the turns whose text holds a word. A turn's text is lowered once, however often it is searched. */
class TurnFinder(private val words: (ProjectedTurn) -> String?) {
  private var lowered: Map<ProjectedTurn, String> = emptyMap()

  /** [query] is lower case. An older search may still run when the next one begins. */
  @Synchronized
  fun find(turns: List<ProjectedTurn>, query: String): List<ProjectedTurn> {
    lowered = turns.associateWith { turn ->
      lowered[turn] ?: listOfNotNull(turn.userText, turn.assistantText, words(turn)).joinToString("\n").lowercase()
    }
    return turns.filter { query in lowered.getValue(it) }
  }
}
