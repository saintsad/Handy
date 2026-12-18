package com.saintsad.handymobile.data

import android.content.Context
import android.os.Build

class PrefsStore(context: Context) {
    private val prefs = context.getSharedPreferences("handy_digital_self_prefs", Context.MODE_PRIVATE)

    var serverUrl: String
        get() = prefs.getString(KEY_SERVER_URL, DEFAULT_SERVER_URL) ?: DEFAULT_SERVER_URL
        set(value) = prefs.edit().putString(KEY_SERVER_URL, value.trim().trimEnd('/')).apply()

    var apiToken: String
        get() = prefs.getString(KEY_API_TOKEN, "") ?: ""
        set(value) = prefs.edit().putString(KEY_API_TOKEN, value.trim()).apply()

    var deviceId: String
        get() = prefs.getString(KEY_DEVICE_ID, defaultDeviceId()) ?: defaultDeviceId()
        set(value) {
            val cleaned = value.trim().ifEmpty { defaultDeviceId() }
            prefs.edit().putString(KEY_DEVICE_ID, cleaned).apply()
        }

    var autoSyncAfterCapture: Boolean
        get() = prefs.getBoolean(KEY_AUTO_SYNC, true)
        set(value) = prefs.edit().putBoolean(KEY_AUTO_SYNC, value).apply()

    var autoSpeakJarvis: Boolean
        get() = prefs.getBoolean(KEY_AUTO_TTS, true)
        set(value) = prefs.edit().putBoolean(KEY_AUTO_TTS, value).apply()

    var useServerStt: Boolean
        get() = prefs.getBoolean(KEY_USE_SERVER_STT, true)
        set(value) = prefs.edit().putBoolean(KEY_USE_SERVER_STT, value).apply()

    var imeHoldToSpeak: Boolean
        get() = prefs.getBoolean(KEY_IME_HOLD_TO_SPEAK, true)
        set(value) = prefs.edit().putBoolean(KEY_IME_HOLD_TO_SPEAK, value).apply()

    var cachedPersonaMarkdown: String
        get() = prefs.getString(KEY_CACHED_PERSONA, "") ?: ""
        set(value) = prefs.edit().putString(KEY_CACHED_PERSONA, value).apply()

    var cachedDictionaryJson: String
        get() = prefs.getString(KEY_CACHED_DICTIONARY, "") ?: ""
        set(value) = prefs.edit().putString(KEY_CACHED_DICTIONARY, value).apply()

    var dictionarySyncedAtMs: Long
        get() = prefs.getLong(KEY_DICTIONARY_SYNCED_AT, 0L)
        set(value) = prefs.edit().putLong(KEY_DICTIONARY_SYNCED_AT, value).apply()

    var cachedVoiceTriggerConfigJson: String
        get() = prefs.getString(KEY_CACHED_VOICE_TRIGGERS, "") ?: ""
        set(value) = prefs.edit().putString(KEY_CACHED_VOICE_TRIGGERS, value).apply()

    var voiceTriggersSyncedAtMs: Long
        get() = prefs.getLong(KEY_VOICE_TRIGGERS_SYNCED_AT, 0L)
        set(value) = prefs.edit().putLong(KEY_VOICE_TRIGGERS_SYNCED_AT, value).apply()

    private fun defaultDeviceId(): String {
        val model = (Build.MODEL ?: "android").lowercase().replace(Regex("[^a-z0-9]+"), "-").trim('-')
        return "android-${model.ifEmpty { "device" }}"
    }

    companion object {
        const val DEFAULT_SERVER_URL = "http://10.0.2.2:8790"
        private const val KEY_SERVER_URL = "server_url"
        private const val KEY_API_TOKEN = "api_token"
        private const val KEY_DEVICE_ID = "device_id"
        private const val KEY_AUTO_SYNC = "auto_sync"
        private const val KEY_AUTO_TTS = "auto_tts"
        private const val KEY_USE_SERVER_STT = "use_server_stt"
        private const val KEY_IME_HOLD_TO_SPEAK = "ime_hold_to_speak"
        private const val KEY_CACHED_PERSONA = "cached_persona"
        private const val KEY_CACHED_DICTIONARY = "cached_dictionary_json"
        private const val KEY_DICTIONARY_SYNCED_AT = "dictionary_synced_at_ms"
        private const val KEY_CACHED_VOICE_TRIGGERS = "cached_voice_triggers_json"
        private const val KEY_VOICE_TRIGGERS_SYNCED_AT = "voice_triggers_synced_at_ms"
    }
}
