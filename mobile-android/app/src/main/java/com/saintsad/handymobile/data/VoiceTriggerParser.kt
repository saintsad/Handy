package com.saintsad.handymobile.data

import org.json.JSONArray
import org.json.JSONObject

data class VoiceTriggerRule(
    val id: String,
    val name: String,
    val prompt: String,
    val voiceTriggers: List<String>,
    val useLlm: Boolean,
    val outputTarget: String,
    val outputFilePath: String,
    val appendLineTemplate: String,
    val appUrlTemplate: String
)

data class VoiceTriggerConfig(
    val enabled: Boolean,
    val wakeWords: List<String>,
    val rules: List<VoiceTriggerRule>
)

data class VoiceTriggerMatch(
    val rule: VoiceTriggerRule,
    val matchedWakeWord: String,
    val matchedTrigger: String,
    val cleanedText: String
)

private data class TriggerCandidate(
    val rule: VoiceTriggerRule,
    val rawTrigger: String,
    val normalizedLen: Int
)

object VoiceTriggerParser {
    private const val DEFAULT_TEMPLATE = "- {{YYYY-MM-DD HH:mm}} {{text}}"
    private val KO_PARTICLES = listOf("으로", "로", "에")
    private val EXTRA_SEPARATORS = setOf(',', '.', ':', ';', '!', '?', '~', '-', '·', '—', '"', '\'', '“', '”', '‘', '’')
    private val BOUNDARY_TRIMS = setOf(',', ':', ';', '-', '·', '—')

    fun defaultConfig(): VoiceTriggerConfig = VoiceTriggerConfig(
        enabled = true,
        wakeWords = listOf("자비스", "Jarvis"),
        rules = listOf(
            VoiceTriggerRule(
                id = "default_inbox_capture",
                name = "Inbox Save",
                prompt = "",
                voiceTriggers = listOf("인박스", "인박스로 저장", "생각 저장"),
                useLlm = false,
                outputTarget = "append_file",
                outputFilePath = "01_Inbox.md",
                appendLineTemplate = DEFAULT_TEMPLATE,
                appUrlTemplate = ""
            )
        )
    )

    fun parseConfigJson(rawJson: String): VoiceTriggerConfig {
        if (rawJson.isBlank()) return defaultConfig()
        return runCatching {
            val obj = JSONObject(rawJson)
            val fallback = defaultConfig()
            val enabled = obj.optBoolean("enabled", true)

            val wakeArr = obj.optJSONArray("wake_words")
            val wakeWords = if (wakeArr != null) {
                val list = mutableListOf<String>()
                for (i in 0 until wakeArr.length()) {
                    val w = wakeArr.optString(i, "").trim()
                    if (w.isNotEmpty() && list.none { it.equals(w, ignoreCase = true) }) list.add(w)
                }
                list
            } else {
                fallback.wakeWords
            }

            val rulesArr = obj.optJSONArray("rules")
            val rules = if (rulesArr != null) {
                val list = mutableListOf<VoiceTriggerRule>()
                for (i in 0 until rulesArr.length()) {
                    val r = rulesArr.optJSONObject(i) ?: continue
                    val triggersArr = r.optJSONArray("voice_triggers") ?: JSONArray()
                    val triggers = mutableListOf<String>()
                    for (j in 0 until triggersArr.length()) {
                        val t = triggersArr.optString(j, "").trim()
                        if (t.isNotEmpty() && triggers.none { it.equals(t, ignoreCase = true) }) {
                            triggers.add(t)
                        }
                    }
                    val rawTarget = r.optString("output_target", "paste")
                    val outputTarget = when (rawTarget) {
                        "append_file", "app_scheme" -> rawTarget
                        else -> "paste"
                    }
                    list.add(
                        VoiceTriggerRule(
                            id = r.optString("id", "rule_$i"),
                            name = r.optString("name", "Rule ${i + 1}"),
                            prompt = r.optString("prompt", ""),
                            voiceTriggers = triggers,
                            useLlm = r.optBoolean("use_llm", true),
                            outputTarget = outputTarget,
                            outputFilePath = r.optString("output_file_path", "").trim(),
                            appendLineTemplate = r.optString("append_line_template", DEFAULT_TEMPLATE)
                                .ifBlank { DEFAULT_TEMPLATE },
                            appUrlTemplate = r.optString("app_url_template", "").trim()
                        )
                    )
                }
                list
            } else {
                fallback.rules
            }

            VoiceTriggerConfig(enabled = enabled, wakeWords = wakeWords, rules = rules)
        }.getOrElse { defaultConfig() }
    }

    fun parseFromPrefs(
        prefs: PrefsStore,
        text: String,
        allowEmptyBody: Boolean = false
    ): VoiceTriggerMatch? {
        val cfg = parseConfigJson(prefs.cachedVoiceTriggerConfigJson)
        if (!cfg.enabled) return null
        return parse(text, cfg.wakeWords, cfg.rules, allowEmptyBody)
    }

    fun parse(
        text: String,
        wakeWords: List<String>,
        rules: List<VoiceTriggerRule>,
        allowEmptyBody: Boolean = false
    ): VoiceTriggerMatch? {
        val trimmed = text.trim()
        if (trimmed.isEmpty()) return null

        val wakeList = wakeWords
            .map { it.trim() }
            .filter { normalizedString(it).isNotEmpty() }
            .sortedWith(compareByDescending<String> { normalizedString(it).length }.thenByDescending { it.length })
        if (wakeList.isEmpty()) return null

        val triggers = rules.flatMap { rule ->
            rule.voiceTriggers.mapNotNull { t ->
                val clean = t.trim()
                val normLen = normalizedString(clean).length
                if (normLen > 0) TriggerCandidate(rule, clean, normLen) else null
            }
        }.sortedWith(compareByDescending<TriggerCandidate> { it.normalizedLen }.thenByDescending { it.rawTrigger.length })
        if (triggers.isEmpty()) return null

        // 1. Prefix: <wake> <sep> <trigger> <sep> <body>
        for (wake in wakeList) {
            val wakeLen = matchPrefixPattern(trimmed, wake, allowKoParticle = false) ?: continue
            val afterWake = skipSeparatorsForward(trimmed, wakeLen)
            if (afterWake == wakeLen && wakeLen < trimmed.length) continue
            val triggerSlice = trimmed.substring(afterWake)
            for (cand in triggers) {
                val trigLen = matchPrefixPattern(triggerSlice, cand.rawTrigger, allowKoParticle = true) ?: continue
                val bodyRawStart = afterWake + trigLen
                if (bodyRawStart < trimmed.length && Character.isLetterOrDigit(trimmed[bodyRawStart])) {
                    continue
                }
                val bodyStart = skipSeparatorsForward(trimmed, bodyRawStart)
                val cleaned = trimBoundaryStart(trimmed.substring(bodyStart)).trim()
                if (allowEmptyBody || hasMeaningfulBody(cleaned)) {
                    return VoiceTriggerMatch(cand.rule, wake, cand.rawTrigger, cleaned)
                }
            }
        }

        // 2. Suffix: ignore trailing punctuation/whitespace
        val tailEnd = skipSeparatorsBackward(trimmed, trimmed.length)
        if (tailEnd == 0) return null
        val tailSlice = trimmed.substring(0, tailEnd)

        // 2a. <body> <sep> <wake> <sep> <trigger>
        for (cand in triggers) {
            val trigStart = matchSuffixPattern(tailSlice, cand.rawTrigger, allowKoParticle = true) ?: continue
            val beforeTrig = skipSeparatorsBackward(tailSlice, trigStart)
            if (beforeTrig == 0 || beforeTrig == trigStart) continue
            val wakeSlice = tailSlice.substring(0, beforeTrig)
            for (wake in wakeList) {
                val wakeStart = matchSuffixPattern(wakeSlice, wake, allowKoParticle = false) ?: continue
                val cleaned = trimBoundaryEnd(tailSlice.substring(0, wakeStart)).trim()
                if (allowEmptyBody || hasMeaningfulBody(cleaned)) {
                    return VoiceTriggerMatch(cand.rule, wake, cand.rawTrigger, cleaned)
                }
            }
        }

        // 2b. <body> <sep> <trigger> <sep> <wake>
        for (wake in wakeList) {
            val wakeStart = matchSuffixPattern(tailSlice, wake, allowKoParticle = false) ?: continue
            val beforeWake = skipSeparatorsBackward(tailSlice, wakeStart)
            if (beforeWake == 0 || beforeWake == wakeStart) continue
            val trigSlice = tailSlice.substring(0, beforeWake)
            for (cand in triggers) {
                val trigStart = matchSuffixPattern(trigSlice, cand.rawTrigger, allowKoParticle = true) ?: continue
                val cleaned = trimBoundaryEnd(tailSlice.substring(0, trigStart)).trim()
                if (allowEmptyBody || hasMeaningfulBody(cleaned)) {
                    return VoiceTriggerMatch(cand.rule, wake, cand.rawTrigger, cleaned)
                }
            }
        }

        return null
    }

    private fun isSeparatorChar(c: Char): Boolean = c.isWhitespace() || c in EXTRA_SEPARATORS

    private fun normalizedString(s: String): String = buildString {
        for (c in s) {
            if (Character.isLetterOrDigit(c)) append(c.lowercaseChar())
        }
    }

    private fun hasMeaningfulBody(s: String): Boolean = s.any { Character.isLetterOrDigit(it) }

    private fun trimBoundaryStart(s: String): String {
        var i = 0
        while (i < s.length && (s[i].isWhitespace() || s[i] in BOUNDARY_TRIMS)) i++
        return s.substring(i)
    }

    private fun trimBoundaryEnd(s: String): String {
        var i = s.length
        while (i > 0 && (s[i - 1].isWhitespace() || s[i - 1] in BOUNDARY_TRIMS)) i--
        return s.substring(0, i)
    }

    private fun skipSeparatorsForward(s: String, start: Int): Int {
        var i = start
        while (i < s.length && isSeparatorChar(s[i])) i++
        return i
    }

    private fun skipSeparatorsBackward(s: String, end: Int): Int {
        var i = end
        while (i > 0 && isSeparatorChar(s[i - 1])) i--
        return i
    }

    private fun matchPrefixPattern(slice: String, pattern: String, allowKoParticle: Boolean): Int? {
        val target = normalizedString(pattern)
        if (target.isEmpty()) return null

        var targetIdx = 0
        var endIdx = 0
        for (i in slice.indices) {
            val ch = slice[i]
            if (targetIdx == 0 && ch.isWhitespace()) return null
            if (ch.isWhitespace()) continue
            if (!Character.isLetterOrDigit(ch)) return null
            if (ch.lowercaseChar() != target[targetIdx]) return null
            targetIdx++
            if (targetIdx == target.length) {
                endIdx = i + 1
                break
            }
        }
        if (targetIdx != target.length) return null

        if (endIdx == slice.length || !Character.isLetterOrDigit(slice[endIdx])) {
            return endIdx
        }
        if (allowKoParticle) {
            val rest = slice.substring(endIdx)
            for (particle in KO_PARTICLES) {
                if (rest.startsWith(particle)) {
                    val after = endIdx + particle.length
                    if (after == slice.length || !Character.isLetterOrDigit(slice[after])) {
                        return after
                    }
                }
            }
        }
        return null
    }

    private fun matchSuffixPattern(slice: String, pattern: String, allowKoParticle: Boolean): Int? {
        matchSuffixExact(slice, pattern)?.let { return it }
        if (allowKoParticle) {
            for (particle in KO_PARTICLES) {
                if (slice.endsWith(particle)) {
                    val beforeLen = slice.length - particle.length
                    if (beforeLen > 0 && Character.isLetterOrDigit(slice[beforeLen - 1])) {
                        matchSuffixExact(slice.substring(0, beforeLen), pattern)?.let { return it }
                    }
                }
            }
        }
        return null
    }

    private fun matchSuffixExact(slice: String, pattern: String): Int? {
        val target = normalizedString(pattern)
        if (target.isEmpty()) return null

        var targetIdx = target.length
        var startIdx = slice.length
        for (i in slice.length - 1 downTo 0) {
            val ch = slice[i]
            if (targetIdx == target.length && ch.isWhitespace()) return null
            if (ch.isWhitespace()) continue
            if (!Character.isLetterOrDigit(ch)) return null
            targetIdx--
            if (ch.lowercaseChar() != target[targetIdx]) return null
            if (targetIdx == 0) {
                startIdx = i
                break
            }
        }
        if (targetIdx != 0) return null
        return if (startIdx == 0 || !Character.isLetterOrDigit(slice[startIdx - 1])) startIdx else null
    }
}
