package com.saintsad.handymobile.sync

import android.content.Context
import com.saintsad.handymobile.data.LocalVoiceDb
import com.saintsad.handymobile.data.PrefsStore
import com.saintsad.handymobile.network.BatchUploadResult
import com.saintsad.handymobile.network.DigitalSelfApiClient

object SyncCoordinator {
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

        return BatchUploadResult(totalUploaded, totalDuplicates)
    }
}
