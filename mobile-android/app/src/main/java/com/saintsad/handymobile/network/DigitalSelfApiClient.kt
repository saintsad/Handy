package com.saintsad.handymobile.network

import android.util.Base64
import com.saintsad.handymobile.data.LocalVoiceLog
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.TimeUnit

data class ServerHealth(
    val ok: Boolean,
    val llmProvider: String,
    val llmConfigured: Boolean,
    val totalLogs: Int,
    val pendingLogs: Int,
    val totalMemories: Int
)

data class BatchUploadResult(
    val uploaded: Int,
    val duplicates: Int
)

data class SynthesizeStartResult(
    val started: Boolean,
    val running: Boolean,
    val remainingPending: Int,
    val message: String
)

data class JarvisChatResult(
    val sessionId: String,
    val answer: String,
    val provider: String,
    val usedMemoriesCount: Int,
    val savedToMemory: Boolean
)

data class SnapshotResult(
    val totalLogs: Int,
    val pendingLogs: Int,
    val totalMemories: Int,
    val coreMemories: Int,
    val personaMarkdown: String
)

data class InboxCaptureResponse(
    val ok: Boolean,
    val duplicate: Boolean,
    val appended: Boolean,
    val fileName: String?
)

data class PostProcessResponse(
    val processedText: String,
    val usedLlm: Boolean
)

data class AppActionResponse(
    val ok: Boolean,
    val duplicate: Boolean,
    val executedBy: String,
    val renderedUrl: String,
    val statusCode: Int,
    val reason: String?
)

object DigitalSelfApiClient {
    private val jsonMedia = "application/json; charset=utf-8".toMediaType()

    private val client = OkHttpClient.Builder()
        .connectTimeout(8, TimeUnit.SECONDS)
        .readTimeout(45, TimeUnit.SECONDS)
        .writeTimeout(20, TimeUnit.SECONDS)
        .build()

    private fun normalizeUrl(url: String): String {
        val cleaned = url.trim().trimEnd('/')
        require(cleaned.startsWith("http://") || cleaned.startsWith("https://")) {
            "서버 주소는 http:// 또는 https:// 로 시작해야 합니다."
        }
        return cleaned
    }

    private fun Request.Builder.withAuth(token: String): Request.Builder {
        val cleaned = token.trim()
        if (cleaned.isNotEmpty()) {
            header("Authorization", "Bearer $cleaned")
        }
        return this
    }

    private fun executeJson(req: Request): JSONObject {
        client.newCall(req).execute().use { resp ->
            val body = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) {
                val msg = runCatching { JSONObject(body).optString("error") }.getOrNull()
                throw IOException(
                    if (!msg.isNullOrBlank()) "서버 오류 (${resp.code}): $msg"
                    else "서버 오류 (${resp.code}): $body"
                )
            }
            return if (body.isBlank()) JSONObject() else JSONObject(body)
        }
    }

    suspend fun healthCheck(serverUrl: String, token: String): ServerHealth =
        withContext(Dispatchers.IO) {
            val base = normalizeUrl(serverUrl)
            val healthObj = executeJson(
                Request.Builder()
                    .url("$base/health")
                    .withAuth(token)
                    .get()
                    .build()
            )
            // Also verify /api/v1/snapshot auth
            executeJson(
                Request.Builder()
                    .url("$base/api/v1/snapshot")
                    .withAuth(token)
                    .get()
                    .build()
            )
            val stats = healthObj.optJSONObject("stats") ?: JSONObject()
            ServerHealth(
                ok = healthObj.optBoolean("ok", false),
                llmProvider = healthObj.optString("llm_provider", "none"),
                llmConfigured = healthObj.optBoolean("llm_configured", false),
                totalLogs = stats.optInt("total_logs", 0),
                pendingLogs = stats.optInt("pending_logs", 0),
                totalMemories = stats.optInt("total_memories", 0)
            )
        }

    suspend fun uploadLogsBatch(
        serverUrl: String,
        token: String,
        logs: List<LocalVoiceLog>
    ): BatchUploadResult = withContext(Dispatchers.IO) {
        if (logs.isEmpty()) return@withContext BatchUploadResult(0, 0)
        val base = normalizeUrl(serverUrl)
        val arr = JSONArray()
        for (item in logs) {
            arr.put(
                JSONObject().apply {
                    put("event_uuid", item.eventUuid)
                    put("device_id", item.deviceId)
                    put("device_name", item.deviceName)
                    put("platform", "android")
                    put("timestamp", item.timestamp)
                    put("mode", item.mode)
                    put("raw_text", item.rawText)
                    if (!item.editedText.isNullOrBlank()) put("edited_text", item.editedText)
                    put("language", item.language)
                    if (!item.activeApp.isNullOrBlank()) put("active_app", item.activeApp)
                    put("audio_duration_ms", item.audioDurationMs)
                }
            )
        }
        val payload = JSONObject().put("logs", arr).toString().toRequestBody(jsonMedia)
        val obj = executeJson(
            Request.Builder()
                .url("$base/api/v1/logs/batch")
                .withAuth(token)
                .post(payload)
                .build()
        )
        BatchUploadResult(
            uploaded = obj.optInt("inserted", 0),
            duplicates = obj.optInt("duplicates", 0)
        )
    }

    suspend fun startSynthesis(
        serverUrl: String,
        token: String,
        drainAll: Boolean = true
    ): SynthesizeStartResult = withContext(Dispatchers.IO) {
        val base = normalizeUrl(serverUrl)
        val payload = JSONObject()
            .put("drain_all", drainAll)
            .put("batch_limit", 40)
            .toString()
            .toRequestBody(jsonMedia)
        val obj = executeJson(
            Request.Builder()
                .url("$base/api/v1/synthesize/start")
                .withAuth(token)
                .post(payload)
                .build()
        )
        val prog = obj.optJSONObject("progress") ?: JSONObject()
        val stats = obj.optJSONObject("stats") ?: JSONObject()
        SynthesizeStartResult(
            started = obj.optBoolean("started", false),
            running = prog.optBoolean("running", false),
            remainingPending = stats.optInt("pending_logs", 0),
            message = prog.optString("last_message", "")
        )
    }

    suspend fun chatWithJarvis(
        serverUrl: String,
        token: String,
        sessionId: String?,
        message: String,
        mode: String,
        saveToMemory: Boolean,
        deviceId: String
    ): JarvisChatResult = withContext(Dispatchers.IO) {
        val base = normalizeUrl(serverUrl)
        val payload = JSONObject().apply {
            if (!sessionId.isNullOrBlank()) put("session_id", sessionId)
            put("message", message)
            put("mode", mode)
            put("save_to_memory", saveToMemory)
            put("device_id", deviceId)
            put("platform", "android")
        }.toString().toRequestBody(jsonMedia)

        val obj = executeJson(
            Request.Builder()
                .url("$base/api/v1/chat")
                .withAuth(token)
                .post(payload)
                .build()
        )
        val used = obj.optJSONArray("used_memories")
        JarvisChatResult(
            sessionId = obj.optString("session_id", sessionId ?: ""),
            answer = obj.optString("answer", ""),
            provider = obj.optString("provider", ""),
            usedMemoriesCount = used?.length() ?: 0,
            savedToMemory = obj.optBoolean("saved_to_memory", false)
        )
    }

    suspend fun askJarvisQuick(
        serverUrl: String,
        token: String,
        question: String
    ): String = withContext(Dispatchers.IO) {
        val base = normalizeUrl(serverUrl)
        val payload = JSONObject()
            .put("question", question)
            .put("mode", "copilot")
            .toString()
            .toRequestBody(jsonMedia)
        val obj = executeJson(
            Request.Builder()
                .url("$base/api/v1/ask")
                .withAuth(token)
                .post(payload)
                .build()
        )
        obj.optString("answer", "")
    }

    suspend fun transcribeAudio(
        serverUrl: String,
        token: String,
        wavBytes: ByteArray
    ): String = withContext(Dispatchers.IO) {
        val base = normalizeUrl(serverUrl)
        val b64 = Base64.encodeToString(wavBytes, Base64.NO_WRAP)
        val payload = JSONObject()
            .put("audio_base64", b64)
            .put("mime_type", "audio/wav")
            .put("language", "ko")
            .toString()
            .toRequestBody(jsonMedia)
        val obj = executeJson(
            Request.Builder()
                .url("$base/api/v1/transcribe")
                .withAuth(token)
                .post(payload)
                .build()
        )
        obj.optString("text", "").trim()
    }

    suspend fun fetchSnapshot(serverUrl: String, token: String): SnapshotResult =
        withContext(Dispatchers.IO) {
            val base = normalizeUrl(serverUrl)
            val obj = executeJson(
                Request.Builder()
                    .url("$base/api/v1/snapshot")
                    .withAuth(token)
                    .get()
                    .build()
            )
            val stats = obj.optJSONObject("stats") ?: JSONObject()
            SnapshotResult(
                totalLogs = stats.optInt("total_logs", 0),
                pendingLogs = stats.optInt("pending_logs", 0),
                totalMemories = stats.optInt("total_memories", 0),
                coreMemories = stats.optInt("core_memories", 0),
                personaMarkdown = obj.optString("persona_markdown", "")
            )
        }

    suspend fun fetchDictionaryJson(serverUrl: String, token: String): String =
        withContext(Dispatchers.IO) {
            val base = normalizeUrl(serverUrl)
            val obj = executeJson(
                Request.Builder()
                    .url("$base/api/v1/dictionary")
                    .withAuth(token)
                    .get()
                    .build()
            )
            obj.toString()
        }

    suspend fun fetchVoiceTriggerConfigJson(serverUrl: String, token: String): String =
        withContext(Dispatchers.IO) {
            val base = normalizeUrl(serverUrl)
            val obj = executeJson(
                Request.Builder()
                    .url("$base/api/v1/voice-triggers")
                    .withAuth(token)
                    .get()
                    .build()
            )
            obj.toString()
        }

    suspend fun sendInboxCapture(
        serverUrl: String,
        token: String,
        item: LocalVoiceLog
    ): InboxCaptureResponse = withContext(Dispatchers.IO) {
        val base = normalizeUrl(serverUrl)
        val text = item.editedText?.takeIf { it.isNotBlank() } ?: item.rawText
        val payload = JSONObject().apply {
            put("event_uuid", item.eventUuid)
            put("device_id", item.deviceId)
            put("device_name", item.deviceName)
            put("platform", "android")
            put("timestamp", item.timestamp)
            put("text", text)
            put("raw_text", item.rawText)
            put("language", item.language)
            if (!item.activeApp.isNullOrBlank()) put("active_app", item.activeApp)
            put("audio_duration_ms", item.audioDurationMs)
            if (!item.targetPath.isNullOrBlank()) put("target_path", item.targetPath)
            if (!item.lineTemplate.isNullOrBlank()) put("line_template", item.lineTemplate)
        }.toString().toRequestBody(jsonMedia)
        val obj = executeJson(
            Request.Builder()
                .url("$base/api/v1/inbox")
                .withAuth(token)
                .post(payload)
                .build()
        )
        InboxCaptureResponse(
            ok = obj.optBoolean("ok", true),
            duplicate = obj.optBoolean("duplicate", false),
            appended = obj.optBoolean("appended", false),
            fileName = obj.optString("file_name", "").takeIf { it.isNotBlank() }
        )
    }

    suspend fun postProcessText(
        serverUrl: String,
        token: String,
        text: String,
        ruleId: String?,
        prompt: String?,
        activeApp: String?
    ): PostProcessResponse = withContext(Dispatchers.IO) {
        val base = normalizeUrl(serverUrl)
        val payload = JSONObject().apply {
            put("text", text)
            if (!ruleId.isNullOrBlank()) put("rule_id", ruleId)
            if (!prompt.isNullOrBlank()) put("prompt", prompt)
            put("inject_dictionary", true)
            put("inject_digital_self", true)
            if (!activeApp.isNullOrBlank()) put("active_app", activeApp)
        }.toString().toRequestBody(jsonMedia)
        val obj = executeJson(
            Request.Builder()
                .url("$base/api/v1/post-process")
                .withAuth(token)
                .post(payload)
                .build()
        )
        PostProcessResponse(
            processedText = obj.optString("processed_text", text).ifBlank { text },
            usedLlm = obj.optBoolean("used_llm", false)
        )
    }

    suspend fun executeAppAction(
        serverUrl: String,
        token: String,
        deviceId: String,
        text: String,
        rawText: String?,
        ruleId: String?,
        urlTemplate: String?,
        activeApp: String?,
        audioDurationMs: Long
    ): AppActionResponse = withContext(Dispatchers.IO) {
        val base = normalizeUrl(serverUrl)
        val payload = JSONObject().apply {
            put("event_uuid", java.util.UUID.randomUUID().toString())
            put("device_id", deviceId)
            put("device_name", android.os.Build.MODEL ?: "Android")
            put("platform", "android")
            put("timestamp", System.currentTimeMillis() / 1000L)
            put("text", text)
            if (!rawText.isNullOrBlank()) put("raw_text", rawText)
            if (!ruleId.isNullOrBlank()) put("rule_id", ruleId)
            if (!urlTemplate.isNullOrBlank()) put("url_template", urlTemplate)
            if (!activeApp.isNullOrBlank()) put("active_app", activeApp)
            put("audio_duration_ms", audioDurationMs)
        }.toString().toRequestBody(jsonMedia)
        val obj = executeJson(
            Request.Builder()
                .url("$base/api/v1/app-action")
                .withAuth(token)
                .post(payload)
                .build()
        )
        AppActionResponse(
            ok = obj.optBoolean("ok", false),
            duplicate = obj.optBoolean("duplicate", false),
            executedBy = obj.optString("executed_by", "client"),
            renderedUrl = obj.optString("rendered_url", ""),
            statusCode = obj.optInt("status_code", 0),
            reason = obj.optString("reason", "").takeIf { it.isNotBlank() }
        )
    }
}
