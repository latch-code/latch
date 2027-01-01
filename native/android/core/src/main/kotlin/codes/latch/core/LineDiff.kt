package codes.latch.core

/** The comparison `apps/web/src/diff.ts` makes; both read `packages/testkit/vectors/line-diff-v1.json`. */
class LineDiff private constructor(val added: Int, val removed: Int, val hunks: List<Hunk>) {
  enum class Kind { CONTEXT, ADD, REMOVE }

  data class Line(val kind: Kind, val text: String)

  /** A side without a line starts at the line before it. */
  data class Hunk(val oldStart: Int, val oldLines: Int, val newStart: Int, val newLines: Int, val lines: List<Line>)

  /** Lines both sides share: where the run starts in each, and how long it is. */
  private class Run(val old: Int, val new: Int, val length: Int)

  companion object {
    /** A changed middle that takes more added and removed lines than this is shown as replaced. */
    private const val MAX_EDITS = 1000
    private const val CONTEXT = 3

    fun of(old: String?, new: String): LineDiff {
      val a = split(old.orEmpty())
      val b = split(new)
      val lines = ArrayList<Line>(a.size + b.size)
      var i = 0
      var j = 0
      // Each changed stretch lists what it removes first.
      for (run in commonRuns(a, b)) {
        while (i < run.old) lines.add(Line(Kind.REMOVE, a[i++]))
        while (j < run.new) lines.add(Line(Kind.ADD, b[j++]))
        repeat(run.length) { lines.add(Line(Kind.CONTEXT, a[i++])) }
        j += run.length
      }
      return LineDiff(lines.count { it.kind == Kind.ADD }, lines.count { it.kind == Kind.REMOVE }, hunks(lines))
    }

    private fun split(text: String): List<String> = if (text.isEmpty()) emptyList() else
      text.split("\r\n", "\n").let { if (it.last().isEmpty()) it.dropLast(1) else it }

    private fun hunks(lines: List<Line>): List<Hunk> {
      val ranges = ArrayList<IntRange>()
      lines.forEachIndexed { at, line ->
        if (line.kind == Kind.CONTEXT) return@forEachIndexed
        val last = ranges.lastOrNull()
        if (last != null && at - last.last - 1 <= CONTEXT * 2) ranges[ranges.lastIndex] = last.first..at else ranges.add(at..at)
      }
      var at = 0
      var old = 0
      var new = 0
      return ranges.map { range ->
        val from = maxOf(0, range.first - CONTEXT)
        while (at < from) {
          if (lines[at].kind != Kind.ADD) old++
          if (lines[at].kind != Kind.REMOVE) new++
          at++
        }
        val shown = lines.subList(from, minOf(lines.size, range.last + CONTEXT + 1))
        val oldLines = shown.count { it.kind != Kind.ADD }
        val newLines = shown.count { it.kind != Kind.REMOVE }
        Hunk(if (oldLines == 0) old else old + 1, oldLines, if (newLines == 0) new else new + 1, newLines, shown)
      }
    }

    /** Every line two texts share, in order; the last run is their common end, which may be empty. */
    private fun commonRuns(a: List<String>, b: List<String>): List<Run> {
      var start = 0
      while (start < a.size && start < b.size && a[start] == b[start]) start++
      var endA = a.size
      var endB = b.size
      while (endA > start && endB > start && a[endA - 1] == b[endB - 1]) { endA--; endB-- }
      return listOf(Run(0, 0, start)) + middleRuns(a, b, start, endA, endB) + Run(endA, endB, a.size - endA)
    }

    /** The edits no script between two middles can do without: the lines that only one of them has, wherever they stand. */
    private fun fewestEdits(a: List<String>, b: List<String>): Int {
      val surplus = HashMap<String, Int>()
      for (line in a) surplus.merge(line, 1, Int::plus)
      for (line in b) surplus.merge(line, -1, Int::plus)
      return surplus.values.sumOf { kotlin.math.abs(it) }
    }

    /** Whether the furthest path to diagonal `k` after `edits` comes from the one above it, by adding a line. */
    private inline fun fromAbove(k: Int, edits: Int, reached: (Int) -> Int) = k == -edits || k != edits && reached(k - 1) < reached(k + 1)

    /** The common runs of the shortest edit script between two middles (Myers), or none when it takes more than the limit. */
    private fun middleRuns(a: List<String>, b: List<String>, start: Int, endA: Int, endB: Int): List<Run> {
      val m = endA - start
      val n = endB - start
      if (m == 0 || n == 0) return emptyList()
      // A file written anew is told at once, without the search running up to its limit.
      if (m + n > MAX_EDITS && fewestEdits(a.subList(start, endA), b.subList(start, endB)) > MAX_EDITS) return emptyList()
      // `reach[k + MAX_EDITS + 1]`: how far into `a` a path ending on diagonal `k` (`a` minus `b`) gets with the edits so far.
      val reach = IntArray(2 * MAX_EDITS + 3)
      val rounds = ArrayList<IntArray>()
      for (edits in 0..MAX_EDITS) {
        for (diagonal in -edits..edits step 2) {
          val at = diagonal + MAX_EDITS + 1
          var x = if (fromAbove(diagonal, edits) { reach[it + MAX_EDITS + 1] }) reach[at + 1] else reach[at - 1] + 1
          while (x < m && x - diagonal < n && a[start + x] == b[start + x - diagonal]) x++
          reach[at] = x
          if (x < m || x - diagonal < n) continue
          val runs = ArrayList<Run>()
          var k = diagonal
          // The first lines differ, so no run comes before the first edit.
          for (round in edits downTo 1) {
            val before = rounds[round - 1]
            val above = fromAbove(k, round) { before[it + round - 1] }
            val from = if (above) before[k + round] else before[k + round - 2] + 1
            if (x > from) runs.add(Run(start + from, start + from - k, x - from))
            x = if (above) from else from - 1
            k += if (above) 1 else -1
          }
          return runs.asReversed()
        }
        rounds.add(reach.copyOfRange(MAX_EDITS + 1 - edits, MAX_EDITS + 2 + edits))
      }
      return emptyList()
    }
  }
}
