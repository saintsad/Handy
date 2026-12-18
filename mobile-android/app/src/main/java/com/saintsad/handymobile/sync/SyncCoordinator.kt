package com.saintsad.handymobile.sync

import android.content.Context
import com.saintsad.handymobile.data.CorrectionDictionary
import com.saintsad.handymobile.data.LocalVoiceDb
import com.saintsad.handymobile.data.PrefsStore
import com.saintsad.handymobile.data.VoiceTriggerParser
import com.saintsad.handymobile.network.BatchUploadResult
import com.saintsad.handymobile.network.DigitalSelfApiClient

object SyncCoordinator {
    private const val DICTIONARY_SYNC_INTERVAL_MS = 5 * 60 * 1000L
    private const val VOICE_TRIGGERS_SYNC_INTERVAL_MS = 5 * 60 * 1000L

    suspend fun syncPendingLogs(context: Context): BatchUploadResult {
        val prefs = PrefsStore(context)
        val db = LocalVoiceDb(context)
        var totalUploaded = 0
        var totalDuplicates = 0

        while (true) {
            val batch = db.listUnsyncedLogs(50)
            if (batch.isEmpty()) break
            val res = DigitalSelfApiClient.uploadLogsBatch(
                serverUrl = prefs.serverUrl,
                token = prefs.apiToken,
                logs = batch
            )
            db.markSynced(batch.map { it.id })
            totalUploaded += res.uploaded
            totalDuplicates += res.duplicates
        }

        // Drain any offline inbox captures to /api/v1/inbox (event_uuid idempotent).
        while (true) {
            val inboxBatch = db.listPendingInbox(50)
            if (inboxBatch.isEmpty()) break
            val sentIds = mutableListOf<Long>()
            for (item in inboxBatch) {
                val res = DigitalSelfApiClient.sendInboxCapture(
                    serverUrl = prefs.serverUrl,
                    token = prefs.apiToken,
                    item = item
                )
                sentIds.add(item.id)
                if (res.duplicate) totalDuplicates++ else totalUploaded++
            }
            db.markInboxSent(sentIds)
        }

        // Also opportunistically refresh cached dictionary & voice triggers from server
        runCatching { syncDictionary(context, force = false) }
        runCatching { syncVoiceTriggers(context, force = false) }

        return BatchUploadResult(totalUploaded, totalDuplicates)
    }

    suspend fun syncVoiceTriggers(context: Context, force: Boolean = true): Int {
        val prefs = PrefsStore(context)
        val url = prefs.serverUrl.trim()
        if (!url.startsWith("http://") && !url.startsWith("https://")) {
            return VoiceTriggerParser.parseConfigJson(prefs.cachedVoiceTriggerConfigJson).rules.size
        }
        val now = System.currentTimeMillis()
        if (!force && prefs.cachedVoiceTriggerConfigJson.isNotEmpty() &&
            (now - prefs.voiceTriggersSyncedAtMs) < VOICE_TRIGGERS_SYNC_INTERVAL_MS
        ) {
            return VoiceTriggerParser.parseConfigJson(prefs.cachedVoiceTriggerConfigJson).rules.size
        }
        val json = DigitalSelfApiClient.fetchVoiceTriggerConfigJson(url, prefs.apiToken)
        prefs.cachedVoiceTriggerConfigJson = json
        prefs.voiceTriggersSyncedAtMs = now
        return VoiceTriggerParser.parseConfigJson(json).rules.size
    }

    suspend fun syncDictionary(context: Context, force: Boolean = true): Int {
        val prefs = PrefsStore(context)
        val url = prefs.serverUrl.trim()
        if (!url.startsWith("http://") && !url.startsWith("https://")) {
            return CorrectionDictionary.parseRules(prefs.cachedDictionaryJson).size
        }
        val now = System.currentTimeMillis()
        if (!force && prefs.cachedDictionaryJson.isNotEmpty() &&
            (now - prefs.dictionarySyncedAtMs) < DICTIONARY_SYNC_INTERVAL_MS
        ) {
            return CorrectionDictionary.parseRules(prefs.cachedDictionaryJson).size
        }
        val json = DigitalSelfApiClient.fetchDictionaryJson(url, prefs.apiToken)
        prefs.cachedDictionaryJson = json
        prefs.dictionarySyncedAtMs = now
        return CorrectionDictionary.parseRules(json).size
    }
}
