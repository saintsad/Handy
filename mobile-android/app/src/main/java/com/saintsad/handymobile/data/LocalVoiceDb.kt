package com.saintsad.handymobile.data

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import android.os.Build
import java.util.UUID

data class LocalVoiceLog(
    val id: Long,
    val eventUuid: String,
    val deviceId: String,
    val deviceName: String,
    val timestamp: Long,
    val mode: String,
    val rawText: String,
    val editedText: String?,
    val language: String,
    val activeApp: String?,
    val audioDurationMs: Long,
    val synced: Boolean,
    val inboxPending: Boolean = false,
    val lineTemplate: String? = null,
    val targetPath: String? = null
)

class LocalVoiceDb(context: Context) :
    SQLiteOpenHelper(context, "handy_mobile_logs.db", null, 3) {

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS voice_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                event_uuid TEXT NOT NULL UNIQUE,
                device_id TEXT NOT NULL,
                device_name TEXT NOT NULL,
                timestamp INTEGER NOT NULL,
                mode TEXT NOT NULL,
                raw_text TEXT NOT NULL,
                edited_text TEXT,
                language TEXT NOT NULL,
                active_app TEXT,
                audio_duration_ms INTEGER NOT NULL DEFAULT 0,
                synced INTEGER NOT NULL DEFAULT 0,
                inbox_pending INTEGER NOT NULL DEFAULT 0,
                line_template TEXT,
                target_path TEXT
            )
            """.trimIndent()
        )
        db.execSQL("CREATE INDEX IF NOT EXISTS idx_voice_logs_synced ON voice_logs(synced, id ASC)")
        db.execSQL("CREATE INDEX IF NOT EXISTS idx_voice_logs_inbox ON voice_logs(inbox_pending, id ASC)")
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        if (oldVersion < 2) {
            runCatching {
                db.execSQL("ALTER TABLE voice_logs ADD COLUMN inbox_pending INTEGER NOT NULL DEFAULT 0")
            }
            runCatching {
                db.execSQL("ALTER TABLE voice_logs ADD COLUMN line_template TEXT")
            }
            db.execSQL("CREATE INDEX IF NOT EXISTS idx_voice_logs_inbox ON voice_logs(inbox_pending, id ASC)")
        }
        if (oldVersion < 3) {
            runCatching {
                db.execSQL("ALTER TABLE voice_logs ADD COLUMN target_path TEXT")
            }
        }
    }

    fun insertLog(
        deviceId: String,
        mode: String,
        rawText: String,
        activeApp: String?,
        language: String = "ko",
        audioDurationMs: Long = 0L,
        editedText: String? = null
    ): LocalVoiceLog? {
        return insertInternal(
            deviceId = deviceId,
            mode = mode,
            rawText = rawText,
            activeApp = activeApp,
            language = language,
            audioDurationMs = audioDurationMs,
            editedText = editedText,
            synced = false,
            inboxPending = false,
            lineTemplate = null
        )
    }

    fun insertInboxPending(
        deviceId: String,
        rawText: String,
        cleanedText: String,
        activeApp: String?,
        language: String = "ko",
        audioDurationMs: Long = 0L,
        lineTemplate: String? = null,
        targetPath: String? = null
    ): LocalVoiceLog? = insertInternal(
        deviceId = deviceId,
        mode = "thought_capture",
        rawText = rawText,
        activeApp = activeApp,
        language = language,
        audioDurationMs = audioDurationMs,
        editedText = cleanedText,
        // `/api/v1/inbox` ingests the voice log AND appends the file atomically.
        synced = true,
        inboxPending = true,
        lineTemplate = lineTemplate,
        targetPath = targetPath
    )

    private fun insertInternal(
        deviceId: String,
        mode: String,
        rawText: String,
        activeApp: String?,
        language: String,
        audioDurationMs: Long,
        editedText: String?,
        synced: Boolean,
        inboxPending: Boolean,
        lineTemplate: String?,
        targetPath: String? = null
    ): LocalVoiceLog? {
        val cleaned = rawText.trim()
        if (cleaned.isEmpty()) return null

        val cleanedEdited = editedText?.trim()?.takeIf { it.isNotEmpty() && (inboxPending || it != cleaned) }
        val nowSec = System.currentTimeMillis() / 1000L
        val uuid = UUID.randomUUID().toString()
        val devName = Build.MODEL ?: "Android"

        val values = ContentValues().apply {
            put("event_uuid", uuid)
            put("device_id", deviceId)
            put("device_name", devName)
            put("timestamp", nowSec)
            put("mode", mode)
            put("raw_text", cleaned)
            if (cleanedEdited == null) putNull("edited_text") else put("edited_text", cleanedEdited)
            put("language", language)
            if (activeApp.isNullOrBlank()) putNull("active_app") else put("active_app", activeApp)
            put("audio_duration_ms", audioDurationMs)
            put("synced", if (synced) 1 else 0)
            put("inbox_pending", if (inboxPending) 1 else 0)
            if (lineTemplate.isNullOrBlank()) putNull("line_template") else put("line_template", lineTemplate)
            if (targetPath.isNullOrBlank()) putNull("target_path") else put("target_path", targetPath.trim())
        }

        val id = writableDatabase.insert("voice_logs", null, values)
        if (id <= 0L) return null

        return LocalVoiceLog(
            id = id,
            eventUuid = uuid,
            deviceId = deviceId,
            deviceName = devName,
            timestamp = nowSec,
            mode = mode,
            rawText = cleaned,
            editedText = cleanedEdited,
            language = language,
            activeApp = activeApp,
            audioDurationMs = audioDurationMs,
            synced = synced,
            inboxPending = inboxPending,
            lineTemplate = lineTemplate,
            targetPath = targetPath?.trim()?.takeIf { it.isNotEmpty() }
        )
    }

    fun listLogs(limit: Int = 100): List<LocalVoiceLog> {
        val list = mutableListOf<LocalVoiceLog>()
        readableDatabase.rawQuery(
            "SELECT * FROM voice_logs ORDER BY timestamp DESC, id DESC LIMIT ?",
            arrayOf(limit.toString())
        ).use { cursor ->
            while (cursor.moveToNext()) {
                list.add(
                    LocalVoiceLog(
                        id = cursor.getLong(cursor.getColumnIndexOrThrow("id")),
                        eventUuid = cursor.getString(cursor.getColumnIndexOrThrow("event_uuid")),
                        deviceId = cursor.getString(cursor.getColumnIndexOrThrow("device_id")),
                        deviceName = cursor.getString(cursor.getColumnIndexOrThrow("device_name")),
                        timestamp = cursor.getLong(cursor.getColumnIndexOrThrow("timestamp")),
                        mode = cursor.getString(cursor.getColumnIndexOrThrow("mode")),
                        rawText = cursor.getString(cursor.getColumnIndexOrThrow("raw_text")),
                        editedText = cursor.getString(cursor.getColumnIndexOrThrow("edited_text")),
                        language = cursor.getString(cursor.getColumnIndexOrThrow("language")),
                        activeApp = cursor.getString(cursor.getColumnIndexOrThrow("active_app")),
                        audioDurationMs = cursor.getLong(cursor.getColumnIndexOrThrow("audio_duration_ms")),
                        synced = cursor.getInt(cursor.getColumnIndexOrThrow("synced")) == 1,
                        inboxPending = cursor.getInt(cursor.getColumnIndexOrThrow("inbox_pending")) == 1,
                        lineTemplate = cursor.getString(cursor.getColumnIndexOrThrow("line_template")),
                        targetPath = cursor.getString(cursor.getColumnIndexOrThrow("target_path"))
                    )
                )
            }
        }
        return list
    }

    fun listPendingInbox(limit: Int = 50): List<LocalVoiceLog> {
        val list = mutableListOf<LocalVoiceLog>()
        readableDatabase.rawQuery(
            "SELECT * FROM voice_logs WHERE inbox_pending = 1 ORDER BY id ASC LIMIT ?",
            arrayOf(limit.toString())
        ).use { cursor ->
            while (cursor.moveToNext()) {
                list.add(
                    LocalVoiceLog(
                        id = cursor.getLong(cursor.getColumnIndexOrThrow("id")),
                        eventUuid = cursor.getString(cursor.getColumnIndexOrThrow("event_uuid")),
                        deviceId = cursor.getString(cursor.getColumnIndexOrThrow("device_id")),
                        deviceName = cursor.getString(cursor.getColumnIndexOrThrow("device_name")),
                        timestamp = cursor.getLong(cursor.getColumnIndexOrThrow("timestamp")),
                        mode = cursor.getString(cursor.getColumnIndexOrThrow("mode")),
                        rawText = cursor.getString(cursor.getColumnIndexOrThrow("raw_text")),
                        editedText = cursor.getString(cursor.getColumnIndexOrThrow("edited_text")),
                        language = cursor.getString(cursor.getColumnIndexOrThrow("language")),
                        activeApp = cursor.getString(cursor.getColumnIndexOrThrow("active_app")),
                        audioDurationMs = cursor.getLong(cursor.getColumnIndexOrThrow("audio_duration_ms")),
                        synced = cursor.getInt(cursor.getColumnIndexOrThrow("synced")) == 1,
                        inboxPending = true,
                        lineTemplate = cursor.getString(cursor.getColumnIndexOrThrow("line_template")),
                        targetPath = cursor.getString(cursor.getColumnIndexOrThrow("target_path"))
                    )
                )
            }
        }
        return list
    }

    fun markInboxSent(ids: List<Long>) {
        if (ids.isEmpty()) return
        val db = writableDatabase
        db.beginTransaction()
        try {
            val values = ContentValues().apply {
                put("inbox_pending", 0)
                put("synced", 1)
            }
            for (id in ids) {
                db.update("voice_logs", values, "id = ?", arrayOf(id.toString()))
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    fun listUnsyncedLogs(limit: Int = 50): List<LocalVoiceLog> {
        val list = mutableListOf<LocalVoiceLog>()
        readableDatabase.rawQuery(
            "SELECT * FROM voice_logs WHERE synced = 0 ORDER BY id ASC LIMIT ?",
            arrayOf(limit.toString())
        ).use { cursor ->
            while (cursor.moveToNext()) {
                list.add(
                    LocalVoiceLog(
                        id = cursor.getLong(cursor.getColumnIndexOrThrow("id")),
                        eventUuid = cursor.getString(cursor.getColumnIndexOrThrow("event_uuid")),
                        deviceId = cursor.getString(cursor.getColumnIndexOrThrow("device_id")),
                        deviceName = cursor.getString(cursor.getColumnIndexOrThrow("device_name")),
                        timestamp = cursor.getLong(cursor.getColumnIndexOrThrow("timestamp")),
                        mode = cursor.getString(cursor.getColumnIndexOrThrow("mode")),
                        rawText = cursor.getString(cursor.getColumnIndexOrThrow("raw_text")),
                        editedText = cursor.getString(cursor.getColumnIndexOrThrow("edited_text")),
                        language = cursor.getString(cursor.getColumnIndexOrThrow("language")),
                        activeApp = cursor.getString(cursor.getColumnIndexOrThrow("active_app")),
                        audioDurationMs = cursor.getLong(cursor.getColumnIndexOrThrow("audio_duration_ms")),
                        synced = false
                    )
                )
            }
        }
        return list
    }

    fun markSynced(ids: List<Long>) {
        if (ids.isEmpty()) return
        val db = writableDatabase
        db.beginTransaction()
        try {
            val values = ContentValues().apply { put("synced", 1) }
            for (id in ids) {
                db.update("voice_logs", values, "id = ?", arrayOf(id.toString()))
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    fun deleteLog(id: Long) {
        writableDatabase.delete("voice_logs", "id = ?", arrayOf(id.toString()))
    }

    fun unsyncedCount(): Int {
        readableDatabase.rawQuery(
            "SELECT COUNT(*) FROM voice_logs WHERE synced = 0 OR inbox_pending = 1",
            null
        ).use { c ->
            return if (c.moveToFirst()) c.getInt(0) else 0
        }
    }

    fun totalCount(): Int {
        readableDatabase.rawQuery("SELECT COUNT(*) FROM voice_logs", null).use { c ->
            return if (c.moveToFirst()) c.getInt(0) else 0
        }
    }
}
