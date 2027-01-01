package codes.latch.core

import java.time.LocalDate
import java.time.format.DateTimeFormatter
import java.time.format.ResolverStyle
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.doubleOrNull

/**
 * What an agent set as the limits of one answer, beside its choices and the range of a number. The Host applies the
 * same rule again (`questionProblem`), so an answer it would refuse is not offered for sending.
 */
data class QuestionLimits(
  /** Characters of an answer in the person's own words. */
  val minLength: Int? = null,
  val maxLength: Int? = null,
  val format: Format? = null,
  /** Answers of a question that takes several; the person's own words count as one. */
  val minAnswers: Int? = null,
  val maxAnswers: Int? = null,
) {
  enum class Format(val key: String) { EMAIL("email"), URI("uri"), DATE("date"), DATE_TIME("date-time") }

  /** What kind of question the limits are for. `input` as the agent sent it; null: words, or a choice beside them. */
  data class Field(val multiple: Boolean, val options: Int, val input: String?) {
    internal val takesWords get() = input != "options"
    /** Length and format are for the answer itself, not for a remark beside a choice. */
    internal val isWords get() = input == null && options == 0
  }

  /** The limits in a few words, before there is an answer. Null when there are none to tell. */
  fun hint(field: Field, isZh: Boolean): String? {
    if (field.options > 0) {
      if (!field.multiple) return null
      val possible = field.options + if (field.takesWords) 1 else 0
      return range(minAnswers?.takeIf { it > 1 }, maxAnswers?.takeIf { it < possible }, isZh, answers = true)
    }
    if (!field.isWords) return null
    val kind = when (format) {
      Format.EMAIL -> if (isZh) "邮箱地址" else "Email address"
      Format.URI -> if (isZh) "完整网址" else "Full URL"
      Format.DATE -> if (isZh) "日期，如 2026-12-31" else "Date, such as 2026-12-31"
      Format.DATE_TIME -> if (isZh) "日期和时间，如 2026-12-31T09:30Z" else "Date and time, such as 2026-12-31T09:30Z"
      null -> null
    }
    val length = range(minLength?.takeIf { it > 1 }, maxLength?.takeIf { it < ANSWER_LENGTH }, isZh, answers = false)
    return listOfNotNull(kind, length).joinToString(" · ").ifEmpty { null }
  }

  /** Which limit this answer breaks. Null also while nothing is answered: whether that may stay so is `optional`. */
  fun problem(field: Field, chosen: Int, text: String, isZh: Boolean): String? {
    val own = text.trim()
    val count = chosen + if (own.isEmpty()) 0 else 1
    if (count == 0) return null
    fun short(words: String) = listOfNotNull(words, hint(field, isZh)).joinToString(" · ")
    if (field.multiple) {
      if (minAnswers != null && count < minAnswers) {
        val n = minAnswers - count
        return short(if (isZh) "还差 $n 项" else "$n more to choose")
      }
      if (maxAnswers != null && count > maxAnswers) {
        val n = count - maxAnswers
        return short(if (isZh) "多了 $n 项" else "$n too many")
      }
    }
    if (own.isEmpty() || !field.isWords) return null
    // Code points, as the Host counts them: an emoji made of several counts as several.
    val length = own.codePointCount(0, own.length)
    if (minLength != null && length < minLength) {
      val n = minLength - length
      return short(if (isZh) "还差 $n 个字" else if (n == 1) "1 more character" else "$n more characters")
    }
    if (maxLength != null && length > maxLength) {
      val n = length - maxLength
      return short(if (isZh) "多了 $n 个字" else if (n == 1) "1 character too many" else "$n characters too many")
    }
    return when (format) {
      Format.EMAIL -> if (EMAIL.matches(own)) null else if (isZh) "请填写邮箱地址" else "Enter an email address"
      Format.URI -> if (URI.matches(own)) null else if (isZh) "请填写完整网址，如 https://" else "Enter a full URL, such as https://"
      Format.DATE -> if (isDate(own)) null else if (isZh) "请填写日期，如 2026-12-31" else "Enter a date, such as 2026-12-31"
      Format.DATE_TIME -> if (isDateTime(own)) null
      else if (isZh) "请填写日期和时间，如 2026-12-31T09:30Z" else "Enter a date and time, such as 2026-12-31T09:30Z"
      null -> null
    }
  }

  companion object {
    /** The Host takes no longer answer than this, so an agent's limit above it says nothing to the person. */
    const val ANSWER_LENGTH = 2000
    private val EMAIL = Regex("[^\\s@]+@[^\\s@]+")
    private val URI = Regex("[A-Za-z][A-Za-z0-9+.-]*:\\S+")
    private val DATE = Regex("[0-9]{4}-[0-9]{2}-[0-9]{2}")
    private val DATE_TIME = Regex(
      "([0-9]{4}-[0-9]{2}-[0-9]{2})[Tt](([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9]([.][0-9]+)?)?|24:00(:00([.]0+)?)?)([Zz]|[+-]([01][0-9]|2[0-3]):[0-5][0-9])?",
    )
    /** Strict, so that February 30 is not read as another day. */
    private val calendar = DateTimeFormatter.ofPattern("uuuu-MM-dd").withResolverStyle(ResolverStyle.STRICT)

    fun read(question: JsonObject): QuestionLimits {
      fun limit(key: String) = (question[key] as? JsonPrimitive)?.takeIf { !it.isString }?.doubleOrNull
        ?.takeIf { it >= 0 && it <= Int.MAX_VALUE }?.toInt()
      return QuestionLimits(
        limit("minLength"), limit("maxLength"),
        question["format"]?.strOrNull()?.let { key -> Format.entries.firstOrNull { it.key == key } },
        limit("minAnswers"), limit("maxAnswers"),
      )
    }

    private fun isDate(text: String) = DATE.matches(text) && runCatching { LocalDate.parse(text, calendar) }.isSuccess
    /** ISO 8601 with an optional zone. The Host's own parser takes a few looser spellings that nobody types here. */
    private fun isDateTime(text: String) = DATE_TIME.matchEntire(text)?.let { isDate(it.groupValues[1]) } == true

    private fun range(least: Int?, most: Int?, isZh: Boolean, answers: Boolean): String? = when {
      least != null && most != null && least == most ->
        if (answers) { if (isZh) "选 $least 项" else "Choose $least" } else if (isZh) "$least 个字" else "Exactly $least characters"
      least != null && most != null ->
        if (answers) { if (isZh) "选 $least–$most 项" else "Choose $least–$most" } else if (isZh) "$least–$most 个字" else "$least–$most characters"
      least != null ->
        if (answers) { if (isZh) "至少选 $least 项" else "Choose at least $least" } else if (isZh) "至少 $least 个字" else "At least $least characters"
      most != null ->
        if (answers) { if (isZh) "最多选 $most 项" else "Choose at most $most" } else if (isZh) "最多 $most 个字" else "At most $most characters"
      else -> null
    }
  }
}
