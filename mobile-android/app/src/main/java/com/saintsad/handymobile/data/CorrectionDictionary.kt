package com.saintsad.handymobile.data

import org.json.JSONArray
import org.json.JSONObject
import kotlin.math.max
import kotlin.math.min

data class CorrectionRule(
    val id: String,
    val wrong: String,
    val correct: String,
    val matchMode: String,
    val caseSensitive: Boolean,
    val enabled: Boolean
)

object CorrectionDictionary {
    private const val DEFAULT_JAMO_THRESHOLD = 0.22
    // Require at least 7 Jamo units (~3 Hangul syllables) for fuzzy matching so
    // short 1-2 syllable words (e.g. "고정") cannot overwrite unrelated words ("교정").
    private const val MIN_JAMO_FUZZY_UNITS = 7

    private val CHOSEONG = charArrayOf(
        'ㄱ', 'ㄲ', 'ㄴ', 'ㄷ', 'ㄸ', 'ㄹ', 'ㅁ', 'ㅂ', 'ㅃ', 'ㅅ',
        'ㅆ', 'ㅇ', 'ㅈ', 'ㅉ', 'ㅊ', 'ㅋ', 'ㅌ', 'ㅍ', 'ㅎ'
    )
    private val JUNGSEONG = charArrayOf(
        'ㅏ', 'ㅐ', 'ㅑ', 'ㅒ', 'ㅓ', 'ㅔ', 'ㅕ', 'ㅖ', 'ㅗ', 'ㅘ',
        'ㅙ', 'ㅚ', 'ㅛ', 'ㅜ', 'ㅝ', 'ㅞ', 'ㅟ', 'ㅠ', 'ㅡ', 'ㅢ', 'ㅣ'
    )
    private val JONGSEONG = charArrayOf(
        '\u0000', 'ㄱ', 'ㄲ', 'ㄳ', 'ㄴ', 'ㄵ', 'ㄶ', 'ㄷ', 'ㄹ', 'ㄺ',
        'ㄻ', 'ㄼ', 'ㄽ', 'ㄾ', 'ㄿ', 'ㅀ', 'ㅁ', 'ㅂ', 'ㅄ', 'ㅅ',
        'ㅆ', 'ㅇ', 'ㅈ', 'ㅊ', 'ㅋ', 'ㅌ', 'ㅍ', 'ㅎ'
    )

    // Longest-first Korean trailing particles to preserve when fuzzy matching stems
    private val KOREAN_PARTICLES = listOf(
        "에서는", "에서도", "으로는", "으로도", "에게서", "한테서",
        "에서", "에게", "한테", "으로", "부터", "까지", "처럼", "보다",
        "이랑", "이나", "하고", "에는", "에도", "와는", "과는",
        "은", "는", "이", "가", "을", "를", "의", "에", "로",
        "와", "과", "도", "만", "나", "랑", "께"
    )

    private sealed class Segment {
        data class Raw(val text: String) : Segment()
        data class Locked(val text: String) : Segment()
    }

    fun parseRules(rawJson: String): List<CorrectionRule> {
        val trimmed = rawJson.trim()
        if (trimmed.isEmpty()) return emptyList()
        return runCatching {
            val arr = if (trimmed.startsWith("{")) {
                JSONObject(trimmed).optJSONArray("entries") ?: JSONArray()
            } else {
                JSONArray(trimmed)
            }
            val list = ArrayList<CorrectionRule>(arr.length())
            for (i in 0 until arr.length()) {
                val obj = arr.optJSONObject(i) ?: continue
                val wrong = obj.optString("wrong", "").trim()
                val correct = obj.optString("correct", "").trim()
                if (wrong.isEmpty() || correct.isEmpty()) continue
                list.add(
                    CorrectionRule(
                        id = obj.optString("id", "rule_$i"),
                        wrong = wrong,
                        correct = correct,
                        matchMode = obj.optString("match_mode", "jamo_fuzzy"),
                        caseSensitive = obj.optBoolean("case_sensitive", false),
                        enabled = obj.optBoolean("enabled", true)
                    )
                )
            }
            list
        }.getOrDefault(emptyList())
    }

    fun applyFromPrefs(prefs: PrefsStore, text: String): String {
        if (text.isBlank()) return text
        val rules = parseRules(prefs.cachedDictionaryJson)
        return applyCorrections(text, rules)
    }

    fun applyCorrections(text: String, rules: List<CorrectionRule>): String {
        if (text.isBlank() || rules.isEmpty()) return text
        val active = rules
            .filter { it.enabled && it.wrong.isNotBlank() && it.correct.isNotBlank() }
            .sortedWith(
                compareBy<CorrectionRule> { modePriority(it.matchMode) }
                    .thenByDescending { it.wrong.length }
            )
        if (active.isEmpty()) return text

        var segments: List<Segment> = listOf(Segment.Raw(text))

        for (rule in active) {
            val next = ArrayList<Segment>(segments.size)
            for (seg in segments) {
                when (seg) {
                    is Segment.Locked -> next.add(seg)
                    is Segment.Raw -> {
                        val pieces = when (rule.matchMode) {
                            "exact" -> replaceExactSegmented(
                                seg.text,
                                rule.wrong,
                                rule.correct,
                                rule.caseSensitive
                            )
                            "regex" -> replaceRegexSegmented(
                                seg.text,
                                rule.wrong,
                                rule.correct
                            )
                            else -> {
                                val exactPieces = replaceExactSegmented(
                                    seg.text,
                                    rule.wrong,
                                    rule.correct,
                                    rule.caseSensitive
                                )
                                val combined = ArrayList<Segment>()
                                for (piece in exactPieces) {
                                    if (piece is Segment.Locked) {
                                        combined.add(piece)
                                    } else if (piece is Segment.Raw) {
                                        combined.addAll(
                                            replaceJamoFuzzySegmented(
                                                piece.text,
                                                rule.wrong,
                                                rule.correct
                                            )
                                        )
                                    }
                                }
                                combined
                            }
                        }
                        for (p in pieces) {
                            val t = when (p) {
                                is Segment.Raw -> p.text
                                is Segment.Locked -> p.text
                            }
                            if (t.isNotEmpty()) next.add(p)
                        }
                    }
                }
            }
            segments = next
        }

        return segments.joinToString("") {
            when (it) {
                is Segment.Raw -> it.text
                is Segment.Locked -> it.text
            }
        }
    }

    private fun modePriority(mode: String): Int = when (mode) {
        "exact" -> 0
        "regex" -> 1
        else -> 2
    }

    private fun isWordBoundaryChar(ch: Char?): Boolean {
        if (ch == null) return true
        return !ch.isLetterOrDigit()
    }

    private fun replaceExactSegmented(
        text: String,
        wrong: String,
        correct: String,
        caseSensitive: Boolean
    ): List<Segment> {
        if (wrong.isEmpty() || text.isEmpty()) return listOf(Segment.Raw(text))
        val asciiWord = wrong.all { it.code < 128 && (it.isLetterOrDigit() || it == '_' || it == ' ') }
        val out = ArrayList<Segment>()
        var cursor = 0
        while (cursor < text.length) {
            val idx = text.indexOf(wrong, startIndex = cursor, ignoreCase = !caseSensitive)
            if (idx < 0) {
                out.add(Segment.Raw(text.substring(cursor)))
                break
            }
            if (asciiWord) {
                val prev = if (idx > 0) text[idx - 1] else null
                val nextIdx = idx + wrong.length
                val nextCh = if (nextIdx < text.length) text[nextIdx] else null
                if (!isWordBoundaryChar(prev) || !isWordBoundaryChar(nextCh)) {
                    out.add(Segment.Raw(text.substring(cursor, idx + 1)))
                    cursor = idx + 1
                    continue
                }
            }
            if (idx > cursor) {
                out.add(Segment.Raw(text.substring(cursor, idx)))
            }
            out.add(Segment.Locked(correct))
            cursor = idx + wrong.length
        }
        return if (out.isEmpty()) listOf(Segment.Raw(text)) else out
    }

    private fun replaceRegexSegmented(
        text: String,
        pattern: String,
        correct: String
    ): List<Segment> {
        val regex = runCatching { Regex(pattern) }.getOrNull() ?: return listOf(Segment.Raw(text))
        val out = ArrayList<Segment>()
        var lastEnd = 0
        for (match in regex.findAll(text)) {
            if (match.range.isEmpty()) continue
            if (match.range.first > lastEnd) {
                out.add(Segment.Raw(text.substring(lastEnd, match.range.first)))
            }
            val replaced = runCatching {
                var expanded = correct
                for (gIdx in 1 until match.groupValues.size) {
                    expanded = expanded.replace("$$gIdx", match.groupValues[gIdx])
                }
                expanded
            }.getOrDefault(correct)
            out.add(Segment.Locked(replaced))
            lastEnd = match.range.last + 1
        }
        if (lastEnd < text.length) {
            out.add(Segment.Raw(text.substring(lastEnd)))
        }
        return if (out.isEmpty()) listOf(Segment.Raw(text)) else out
    }

    private fun replaceJamoFuzzySegmented(
        text: String,
        wrong: String,
        correct: String
    ): List<Segment> {
        val wrongUnits = decomposeToJamoUnits(wrong)
        if (wrongUnits.size < MIN_JAMO_FUZZY_UNITS) return listOf(Segment.Raw(text))

        val wrongTokens = wrong.trim().split(Regex("\\s+")).filter { it.isNotEmpty() }
        val windowTokenCount = max(1, wrongTokens.size)
        val rawTokens = splitWithOffsets(text)
        if (rawTokens.isEmpty() || rawTokens.size < windowTokenCount) {
            return listOf(Segment.Raw(text))
        }

        val out = ArrayList<Segment>()
        var byteCursor = 0
        var idx = 0
        while (idx + windowTokenCount <= rawTokens.size) {
            val firstTok = rawTokens[idx]
            val lastTok = rawTokens[idx + windowTokenCount - 1]
            val spanStart = firstTok.start
            val spanEnd = lastTok.end
            val span = text.substring(spanStart, spanEnd)

            val (stem, particle) = if (windowTokenCount == 1) {
                splitKoreanParticle(span)
            } else {
                val (lastStem, lastPart) = splitKoreanParticle(lastTok.text)
                if (lastPart.isNotEmpty() && lastStem.isNotEmpty()) {
                    val prefix = text.substring(spanStart, lastTok.start)
                    Pair(prefix + lastStem, lastPart)
                } else {
                    Pair(span, "")
                }
            }

            val stemClean = stem.trim { !it.isLetterOrDigit() }
            if (stemClean == correct) {
                idx++
                continue
            }
            val stemUnits = decomposeToJamoUnits(stemClean)
            if (stemUnits.isNotEmpty()) {
                val lenDiff = kotlin.math.abs(stemUnits.size - wrongUnits.size)
                val maxUnits = max(stemUnits.size, wrongUnits.size)
                if (lenDiff <= max(1, maxUnits / 4)) {
                    val dist = jamoNormalizedDistance(stemUnits, wrongUnits)
                    if (dist <= DEFAULT_JAMO_THRESHOLD) {
                        if (spanStart > byteCursor) {
                            out.add(Segment.Raw(text.substring(byteCursor, spanStart)))
                        }
                        // Preserve outer punctuation around stem if any
                        val leadingPunct = stem.takeWhile { !it.isLetterOrDigit() }
                        val trailingPunct = if (particle.isEmpty()) {
                            stem.takeLastWhile { !it.isLetterOrDigit() }
                        } else ""
                        if (leadingPunct.isNotEmpty()) out.add(Segment.Raw(leadingPunct))
                        out.add(Segment.Locked(correct))
                        if (particle.isNotEmpty()) out.add(Segment.Raw(particle))
                        if (trailingPunct.isNotEmpty()) out.add(Segment.Raw(trailingPunct))
                        byteCursor = spanEnd
                        idx += windowTokenCount
                        continue
                    }
                }
            }
            idx++
        }

        if (byteCursor < text.length) {
            out.add(Segment.Raw(text.substring(byteCursor)))
        }
        return if (out.isEmpty()) listOf(Segment.Raw(text)) else out
    }

    private data class TokenSpan(val text: String, val start: Int, val end: Int)

    private fun splitWithOffsets(text: String): List<TokenSpan> {
        val list = ArrayList<TokenSpan>()
        var i = 0
        while (i < text.length) {
            while (i < text.length && text[i].isWhitespace()) i++
            if (i >= text.length) break
            val start = i
            while (i < text.length && !text[i].isWhitespace()) i++
            list.add(TokenSpan(text.substring(start, i), start, i))
        }
        return list
    }

    private fun splitKoreanParticle(word: String): Pair<String, String> {
        val trimmed = word.trim()
        if (trimmed.length < 2) return Pair(trimmed, "")
        for (p in KOREAN_PARTICLES) {
            if (trimmed.length > p.length && trimmed.endsWith(p)) {
                val stem = trimmed.substring(0, trimmed.length - p.length)
                if (stem.isNotEmpty() && stem.last().isLetterOrDigit()) {
                    return Pair(stem, p)
                }
            }
        }
        return Pair(trimmed, "")
    }

    private fun pushExpandedJungseong(out: MutableList<Char>, vowel: Char) {
        when (vowel) {
            'ㅘ' -> { out.add('ㅗ'); out.add('ㅏ') }
            'ㅙ' -> { out.add('ㅗ'); out.add('ㅐ') }
            'ㅚ' -> { out.add('ㅗ'); out.add('ㅣ') }
            'ㅝ' -> { out.add('ㅜ'); out.add('ㅓ') }
            'ㅞ' -> { out.add('ㅜ'); out.add('ㅔ') }
            'ㅟ' -> { out.add('ㅜ'); out.add('ㅣ') }
            'ㅢ' -> { out.add('ㅡ'); out.add('ㅣ') }
            else -> out.add(vowel)
        }
    }

    private fun pushExpandedJongseong(out: MutableList<Char>, coda: Char) {
        when (coda) {
            'ㄳ' -> { out.add('ㄱ'); out.add('ㅅ') }
            'ㄵ' -> { out.add('ㄴ'); out.add('ㅈ') }
            'ㄶ' -> { out.add('ㄴ'); out.add('ㅎ') }
            'ㄺ' -> { out.add('ㄹ'); out.add('ㄱ') }
            'ㄻ' -> { out.add('ㄹ'); out.add('ㅁ') }
            'ㄼ' -> { out.add('ㄹ'); out.add('ㅂ') }
            'ㄽ' -> { out.add('ㄹ'); out.add('ㅅ') }
            'ㄾ' -> { out.add('ㄹ'); out.add('ㅌ') }
            'ㄿ' -> { out.add('ㄹ'); out.add('ㅍ') }
            'ㅀ' -> { out.add('ㄹ'); out.add('ㅎ') }
            'ㅄ' -> { out.add('ㅂ'); out.add('ㅅ') }
            else -> out.add(coda)
        }
    }

    private fun decomposeToJamoUnits(input: String): List<Char> {
        val units = ArrayList<Char>(input.length * 3)
        for (ch in input.lowercase()) {
            if (ch.isWhitespace()) continue
            val code = ch.code
            if (code in 0xAC00..0xD7A3) {
                val sIdx = code - 0xAC00
                val cho = sIdx / (21 * 28)
                val jung = (sIdx % (21 * 28)) / 28
                val jong = sIdx % 28
                units.add(CHOSEONG[cho])
                pushExpandedJungseong(units, JUNGSEONG[jung])
                if (jong != 0) pushExpandedJongseong(units, JONGSEONG[jong])
            } else if (ch.isLetterOrDigit()) {
                units.add(ch)
            }
        }
        return units
    }

    private fun jamoSubCost(a: Char, b: Char): Double {
        if (a == b) return 0.0
        val (x, y) = if (a <= b) a to b else b to a
        val confusable = when (x to y) {
            'ㅗ' to 'ㅜ', 'ㅐ' to 'ㅔ', 'ㅓ' to 'ㅗ', 'ㅏ' to 'ㅓ',
            'ㅑ' to 'ㅕ', 'ㅛ' to 'ㅠ', 'ㅒ' to 'ㅖ', 'ㅡ' to 'ㅣ', 'ㅡ' to 'ㅓ',
            'ㄱ' to 'ㅋ', 'ㄱ' to 'ㄲ', 'ㄲ' to 'ㅋ',
            'ㄷ' to 'ㅌ', 'ㄷ' to 'ㄸ', 'ㄸ' to 'ㅌ',
            'ㅂ' to 'ㅍ', 'ㅂ' to 'ㅃ', 'ㅃ' to 'ㅍ',
            'ㅈ' to 'ㅊ', 'ㅈ' to 'ㅉ', 'ㅉ' to 'ㅊ',
            'ㅅ' to 'ㅆ', 'ㅁ' to 'ㄴ', 'ㄴ' to 'ㄹ', 'ㅇ' to 'ㅎ' -> true
            else -> false
        }
        return if (confusable) 0.45 else 1.0
    }

    private fun jamoNormalizedDistance(a: List<Char>, b: List<Char>): Double {
        val n = a.size
        val m = b.size
        if (n == 0 && m == 0) return 0.0
        if (n == 0 || m == 0) return 1.0
        var prev = DoubleArray(m + 1) { it.toDouble() }
        var curr = DoubleArray(m + 1)
        for (i in 1..n) {
            curr[0] = i.toDouble()
            for (j in 1..m) {
                val cost = jamoSubCost(a[i - 1], b[j - 1])
                curr[j] = min(min(curr[j - 1] + 1.0, prev[j] + 1.0), prev[j - 1] + cost)
            }
            val tmp = prev
            prev = curr
            curr = tmp
        }
        return prev[m] / max(n, m).toDouble()
    }
}
