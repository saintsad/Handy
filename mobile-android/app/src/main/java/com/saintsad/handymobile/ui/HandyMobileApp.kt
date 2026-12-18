package com.saintsad.handymobile.ui

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.Settings
import android.view.inputmethod.InputMethodManager
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.VolumeUp
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Keyboard
import androidx.compose.material.icons.filled.Mic
import androidx.compose.material.icons.filled.Psychology
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import com.saintsad.handymobile.data.CorrectionDictionary
import com.saintsad.handymobile.data.LocalVoiceDb
import com.saintsad.handymobile.data.LocalVoiceLog
import com.saintsad.handymobile.data.PrefsStore
import com.saintsad.handymobile.data.VoiceTriggerParser
import com.saintsad.handymobile.network.DigitalSelfApiClient
import com.saintsad.handymobile.speech.JarvisTtsHelper
import com.saintsad.handymobile.speech.SpeechCaptureHelper
import com.saintsad.handymobile.sync.SyncCoordinator
import kotlinx.coroutines.launch
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

data class JarvisUiMessage(
    val isUser: Boolean,
    val text: String,
    val meta: String = ""
)

@Composable
fun HandyMobileApp() {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val prefs = remember { PrefsStore(context) }
    val db = remember { LocalVoiceDb(context) }

    var selectedTab by remember { mutableIntStateOf(0) }
    var logs by remember { mutableStateOf(db.listLogs(100)) }
    var unsyncedCount by remember { mutableIntStateOf(db.unsyncedCount()) }
    var statusBanner by remember { mutableStateOf("") }

    var hasAudioPermission by remember {
        mutableStateOf(
            ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) ==
                PackageManager.PERMISSION_GRANTED
        )
    }

    val permissionLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        hasAudioPermission = granted
        statusBanner = if (granted) "마이크 권한이 허용되었습니다." else "마이크 권한이 거부되었습니다."
    }

    fun reloadLocalLogs() {
        logs = db.listLogs(100)
        unsyncedCount = db.unsyncedCount()
    }

    // Text-to-Speech for Jarvis responses (zero-cost on-device engine)
    var isTtsSpeaking by remember { mutableStateOf(false) }
    var ttsStatusMsg by remember { mutableStateOf("") }
    val ttsHelper = remember {
        JarvisTtsHelper(
            context = context,
            onReadyChanged = { ready ->
                if (ready) ttsStatusMsg = ""
            },
            onSpeakingChanged = { speaking ->
                isTtsSpeaking = speaking
            },
            onStatusMessage = { msg ->
                ttsStatusMsg = msg
            }
        )
    }

    DisposableEffect(Unit) {
        onDispose {
            ttsHelper.shutdown()
        }
    }

    fun speakOut(text: String) {
        if (text.isBlank()) return
        ttsHelper.speak(text)
    }

    Scaffold(
        modifier = Modifier
            .fillMaxSize()
            .safeDrawingPadding(),
        bottomBar = {
            NavigationBar {
                NavigationBarItem(
                    selected = selectedTab == 0,
                    onClick = {
                        reloadLocalLogs()
                        selectedTab = 0
                    },
                    icon = { Icon(Icons.Default.Mic, contentDescription = null) },
                    label = { Text("생각 기록") }
                )
                NavigationBarItem(
                    selected = selectedTab == 1,
                    onClick = { selectedTab = 1 },
                    icon = { Icon(Icons.Default.Psychology, contentDescription = null) },
                    label = { Text("자비스") }
                )
                NavigationBarItem(
                    selected = selectedTab == 2,
                    onClick = { selectedTab = 2 },
                    icon = { Icon(Icons.Default.Settings, contentDescription = null) },
                    label = { Text("연동/키보드") }
                )
            }
        }
    ) { innerPadding ->
        Box(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
                .padding(horizontal = 16.dp, vertical = 10.dp)
        ) {
            when (selectedTab) {
                0 -> CaptureTab(
                    logs = logs,
                    unsyncedCount = unsyncedCount,
                    statusBanner = statusBanner,
                    hasAudioPermission = hasAudioPermission,
                    onRequestPermission = { permissionLauncher.launch(Manifest.permission.RECORD_AUDIO) },
                    onSaveThought = { text, durationMs ->
                        val corrected = CorrectionDictionary.applyFromPrefs(prefs, text)
                        db.insertLog(
                            deviceId = prefs.deviceId,
                            mode = "thought_capture",
                            rawText = text,
                            activeApp = context.packageName,
                            audioDurationMs = durationMs,
                            editedText = if (corrected != text) corrected else null
                        )
                        reloadLocalLogs()
                        statusBanner = "로컬에 저장되었습니다."
                        if (prefs.autoSyncAfterCapture) {
                            scope.launch {
                                runCatching { SyncCoordinator.syncPendingLogs(context) }
                                    .onSuccess { res ->
                                        reloadLocalLogs()
                                        if (res.uploaded > 0) {
                                            statusBanner = "저장 및 서버 업로드 완료 (${res.uploaded}건)"
                                        }
                                    }
                            }
                        }
                    },
                    onDeleteLog = { id ->
                        db.deleteLog(id)
                        reloadLocalLogs()
                    },
                    onSyncAll = { andSynthesize ->
                        scope.launch {
                            statusBanner = "서버로 업로드 중..."
                            runCatching {
                                val syncRes = SyncCoordinator.syncPendingLogs(context)
                                val dictCount = runCatching {
                                    SyncCoordinator.syncDictionary(context, force = true)
                                }.getOrDefault(-1)
                                val triggerCount = runCatching {
                                    SyncCoordinator.syncVoiceTriggers(context, force = true)
                                }.getOrDefault(-1)
                                val dictSuffix = buildString {
                                    if (dictCount >= 0) append(" · 사전 ${dictCount}개")
                                    if (triggerCount >= 0) append(" · 트리거 ${triggerCount}개")
                                    if (isNotEmpty()) append(" 동기화")
                                }
                                if (andSynthesize) {
                                    val synthRes = DigitalSelfApiClient.startSynthesis(
                                        prefs.serverUrl,
                                        prefs.apiToken,
                                        drainAll = true
                                    )
                                    "업로드 ${syncRes.uploaded}건 완료$dictSuffix · 서버 통합 학습 시작 (대기 ${synthRes.remainingPending}건)"
                                } else {
                                    "업로드 완료: 신규 ${syncRes.uploaded}건 (중복 ${syncRes.duplicates}건)$dictSuffix"
                                }
                            }.onSuccess { msg ->
                                reloadLocalLogs()
                                statusBanner = msg
                            }.onFailure { err ->
                                statusBanner = "동기화 실패: ${err.message}"
                            }
                        }
                    },
                    onStatusChange = { statusBanner = it }
                )

                1 -> JarvisTab(
                    prefs = prefs,
                    hasAudioPermission = hasAudioPermission,
                    onRequestPermission = { permissionLauncher.launch(Manifest.permission.RECORD_AUDIO) },
                    isTtsSpeaking = isTtsSpeaking,
                    ttsStatusMsg = ttsStatusMsg,
                    onSpeakText = { speakOut(it) },
                    onStopSpeaking = { ttsHelper.stop() },
                    onMemorySaved = { reloadLocalLogs() }
                )

                2 -> SettingsTab(
                    prefs = prefs,
                    hasAudioPermission = hasAudioPermission,
                    onRequestPermission = { permissionLauncher.launch(Manifest.permission.RECORD_AUDIO) }
                )
            }
        }
    }
}

@Composable
private fun CaptureTab(
    logs: List<LocalVoiceLog>,
    unsyncedCount: Int,
    statusBanner: String,
    hasAudioPermission: Boolean,
    onRequestPermission: () -> Unit,
    onSaveThought: (String, Long) -> Unit,
    onDeleteLog: (Long) -> Unit,
    onSyncAll: (Boolean) -> Unit,
    onStatusChange: (String) -> Unit
) {
    val context = LocalContext.current
    var draftText by remember { mutableStateOf("") }
    var isListening by remember { mutableStateOf(false) }

    val speechHelper = remember {
        SpeechCaptureHelper(
            context = context,
            onReady = {
                isListening = true
                onStatusChange("🎙️ 듣고 있습니다... 생각을 말씀하세요")
            },
            onRms = { rms ->
                val bars = ((rms + 2f) / 2f).toInt().coerceIn(0, 6)
                val meter = "▆".repeat(bars).padEnd(6, '▁')
                onStatusChange("🎙️ 녹음 중 (다시 누르면 변환) [$meter]")
            },
            onTranscribing = {
                isListening = false
                onStatusChange("⏳ 서버 AI가 음성을 텍스트로 변환 중...")
            },
            onPartial = { partial -> draftText = partial },
            onResult = { text, duration ->
                isListening = false
                draftText = ""
                onSaveThought(text, duration)
            },
            onError = { msg ->
                isListening = false
                onStatusChange(msg)
            }
        )
    }

    DisposableEffect(Unit) {
        onDispose { speechHelper.destroyRecognizer() }
    }

    Column(modifier = Modifier.fillMaxSize()) {
        Text(
            text = "Digital Self · 생각 수집",
            style = MaterialTheme.typography.titleLarge,
            fontWeight = FontWeight.Bold
        )
        Text(
            text = "폰에 로컬 저장 후 홈서버로 일괄 학습합니다",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant
        )
        Spacer(Modifier.height(10.dp))

        Card(
            colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
            modifier = Modifier.fillMaxWidth()
        ) {
            Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedTextField(
                    value = draftText,
                    onValueChange = { draftText = it },
                    modifier = Modifier.fillMaxWidth(),
                    placeholder = { Text("떠오른 생각이나 메모를 말하거나 입력하세요...") },
                    minLines = 2,
                    maxLines = 4
                )
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    Button(
                        modifier = Modifier.weight(1f),
                        colors = ButtonDefaults.buttonColors(
                            containerColor = if (isListening) MaterialTheme.colorScheme.secondary
                            else MaterialTheme.colorScheme.primary
                        ),
                        onClick = {
                            if (!hasAudioPermission) {
                                onRequestPermission()
                            } else if (isListening) {
                                speechHelper.stop()
                            } else {
                                speechHelper.start()
                            }
                        }
                    ) {
                        Icon(
                            if (isListening) Icons.Default.Stop else Icons.Default.Mic,
                            contentDescription = null
                        )
                        Spacer(Modifier.padding(3.dp))
                        Text(if (isListening) "듣기 중지" else "음성 기록")
                    }
                    OutlinedButton(
                        enabled = draftText.isNotBlank(),
                        onClick = {
                            val text = draftText.trim()
                            draftText = ""
                            onSaveThought(text, 0L)
                        }
                    ) {
                        Text("텍스트 저장")
                    }
                }
            }
        }

        Spacer(Modifier.height(10.dp))

        // Sync & Train Action Bar
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            OutlinedButton(
                modifier = Modifier.weight(1f),
                onClick = { onSyncAll(false) }
            ) {
                Text("업로드 (미전송 $unsyncedCount)")
            }
            Button(
                modifier = Modifier.weight(1.2f),
                colors = ButtonDefaults.buttonColors(containerColor = MaterialTheme.colorScheme.secondary),
                onClick = { onSyncAll(true) }
            ) {
                Text("업로드 + 서버 학습")
            }
        }

        if (statusBanner.isNotBlank()) {
            Spacer(Modifier.height(6.dp))
            Text(
                text = statusBanner,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.primary
            )
        }

        Spacer(Modifier.height(10.dp))
        Text(
            text = "모바일 로컬 히스토리 (${logs.size}건)",
            style = MaterialTheme.typography.titleSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant
        )
        Spacer(Modifier.height(6.dp))

        val dateFmt = remember { SimpleDateFormat("MM-dd HH:mm", Locale.getDefault()) }
        LazyColumn(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            items(logs, key = { it.id }) { item ->
                Card(
                    colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceVariant),
                    modifier = Modifier.fillMaxWidth()
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(10.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Row(
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                Text(
                                    text = dateFmt.format(Date(item.timestamp * 1000L)),
                                    fontSize = 11.sp,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant
                                )
                                Text(
                                    text = if (item.synced) "동기화됨" else "로컬 대기",
                                    fontSize = 11.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    color = if (item.synced) Color(0xFF4ADE80) else Color(0xFFFBBF24)
                                )
                                if (!item.activeApp.isNullOrBlank()) {
                                    Text(
                                        text = item.activeApp.substringAfterLast('.'),
                                        fontSize = 11.sp,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant
                                    )
                                }
                            }
                            Spacer(Modifier.height(3.dp))
                            Text(text = item.rawText, fontSize = 13.sp)
                        }
                        IconButton(onClick = { onDeleteLog(item.id) }) {
                            Icon(
                                Icons.Default.Delete,
                                contentDescription = "삭제",
                                tint = MaterialTheme.colorScheme.onSurfaceVariant
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun JarvisTab(
    prefs: PrefsStore,
    hasAudioPermission: Boolean,
    onRequestPermission: () -> Unit,
    isTtsSpeaking: Boolean,
    ttsStatusMsg: String,
    onSpeakText: (String) -> Unit,
    onStopSpeaking: () -> Unit,
    onMemorySaved: () -> Unit
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()

    var sessionId by remember { mutableStateOf<String?>(null) }
    var mode by remember { mutableStateOf("care") }
    var saveToMemory by remember { mutableStateOf(true) }
    var autoTts by remember { mutableStateOf(prefs.autoSpeakJarvis) }
    var input by remember { mutableStateOf("") }
    var sending by remember { mutableStateOf(false) }
    var isListening by remember { mutableStateOf(false) }
    val messages = remember {
        mutableStateListOf(
            JarvisUiMessage(
                isUser = false,
                text = "안녕하세요! 디지털 자아를 기반으로 기억을 찾거나 오늘 상태를 케어해 드릴게요. 무엇을 도와드릴까요?"
            )
        )
    }

    fun sendQuestion(text: String) {
        val cleaned = text.trim()
        if (cleaned.isEmpty() || sending) return
        messages.add(JarvisUiMessage(isUser = true, text = cleaned))
        sending = true
        scope.launch {
            runCatching {
                DigitalSelfApiClient.chatWithJarvis(
                    serverUrl = prefs.serverUrl,
                    token = prefs.apiToken,
                    sessionId = sessionId,
                    message = cleaned,
                    mode = mode,
                    saveToMemory = saveToMemory,
                    deviceId = prefs.deviceId
                )
            }.onSuccess { res ->
                sessionId = res.sessionId
                messages.add(
                    JarvisUiMessage(
                        isUser = false,
                        text = res.answer,
                        meta = "${res.provider} · 참고 기억 ${res.usedMemoriesCount}건"
                    )
                )
                if (res.savedToMemory) onMemorySaved()
                if (autoTts) onSpeakText(res.answer)
            }.onFailure { err ->
                messages.add(
                    JarvisUiMessage(
                        isUser = false,
                        text = "서버에 연결할 수 없습니다: ${err.message}\n(설정 탭에서 서버 주소 및 네트워크 연결을 확인하세요)"
                    )
                )
            }
            sending = false
        }
    }

    val speechHelper = remember {
        SpeechCaptureHelper(
            context = context,
            onReady = { isListening = true },
            onRms = { rms ->
                val bars = ((rms + 2f) / 2f).toInt().coerceIn(0, 6)
                val meter = "▆".repeat(bars).padEnd(6, '▁')
                input = "🎙️ [$meter]"
            },
            onTranscribing = {
                isListening = false
                input = "⏳ 변환 중..."
            },
            onPartial = { input = it },
            onResult = { text, _ ->
                isListening = false
                input = ""
                sendQuestion(text)
            },
            onError = { msg ->
                isListening = false
                input = ""
                messages.add(JarvisUiMessage(isUser = false, text = msg))
            }
        )
    }

    DisposableEffect(Unit) {
        onDispose { speechHelper.destroyRecognizer() }
    }

    Column(modifier = Modifier.fillMaxSize()) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically
        ) {
            Column {
                Text(
                    text = "자비스 (Jarvis)",
                    style = MaterialTheme.typography.titleLarge,
                    fontWeight = FontWeight.Bold
                )
                Text(
                    text = "내 디지털 자아 기반 질문 · 케어 · 음성 응답",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
            }
            Row(verticalAlignment = Alignment.CenterVertically) {
                if (isTtsSpeaking) {
                    OutlinedButton(
                        onClick = onStopSpeaking,
                        modifier = Modifier.padding(end = 6.dp)
                    ) {
                        Icon(
                            Icons.Default.Stop,
                            contentDescription = "읽기 멈춤",
                            tint = MaterialTheme.colorScheme.error
                        )
                        Spacer(Modifier.padding(2.dp))
                        Text("멈춤", fontSize = 11.sp)
                    }
                }
                Text("음성읽기", fontSize = 11.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
                Spacer(Modifier.padding(2.dp))
                Switch(
                    checked = autoTts,
                    onCheckedChange = {
                        autoTts = it
                        prefs.autoSpeakJarvis = it
                        if (!it) onStopSpeaking()
                    }
                )
            }
        }
        if (ttsStatusMsg.isNotBlank()) {
            Text(
                text = ttsStatusMsg,
                fontSize = 11.5.sp,
                color = MaterialTheme.colorScheme.error,
                modifier = Modifier.padding(top = 4.dp)
            )
        }

        Spacer(Modifier.height(6.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            listOf("care" to "케어/대화", "recall" to "기억 회상", "copilot" to "초안/보조").forEach { (id, label) ->
                FilterChip(
                    selected = mode == id,
                    onClick = { mode = id },
                    label = { Text(label, fontSize = 12.sp) }
                )
            }
        }

        Spacer(Modifier.height(8.dp))
        LazyColumn(
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth()
                .background(MaterialTheme.colorScheme.surface, RoundedCornerShape(12.dp))
                .padding(10.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp)
        ) {
            items(messages) { msg ->
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = if (msg.isUser) Arrangement.End else Arrangement.Start
                ) {
                    Card(
                        colors = CardDefaults.cardColors(
                            containerColor = if (msg.isUser) Color(0xFF233859) else Color(0xFF142620)
                        ),
                        modifier = Modifier.fillMaxWidth(0.88f)
                    ) {
                        Column(modifier = Modifier.padding(10.dp)) {
                            Text(text = msg.text, fontSize = 13.5.sp)
                            if (!msg.isUser) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                    verticalAlignment = Alignment.CenterVertically
                                ) {
                                    Text(
                                        text = msg.meta,
                                        fontSize = 11.sp,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant
                                    )
                                    IconButton(
                                        onClick = {
                                            if (isTtsSpeaking) onStopSpeaking() else onSpeakText(msg.text)
                                        }
                                    ) {
                                        Icon(
                                            if (isTtsSpeaking) Icons.Default.Stop
                                            else Icons.AutoMirrored.Filled.VolumeUp,
                                            contentDescription = if (isTtsSpeaking) "멈춤" else "읽어주기",
                                            tint = MaterialTheme.colorScheme.secondary
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        Row(verticalAlignment = Alignment.CenterVertically) {
            Checkbox(checked = saveToMemory, onCheckedChange = { saveToMemory = it })
            Text("내 질문도 디지털 자아에 기억 저장", fontSize = 12.sp)
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            IconButton(
                onClick = {
                    if (!hasAudioPermission) {
                        onRequestPermission()
                    } else if (isListening) {
                        speechHelper.stop()
                    } else {
                        onStopSpeaking()
                        speechHelper.start()
                    }
                }
            ) {
                Icon(
                    if (isListening) Icons.Default.Stop else Icons.Default.Mic,
                    contentDescription = "음성 질문",
                    tint = if (isListening) MaterialTheme.colorScheme.secondary
                    else MaterialTheme.colorScheme.primary
                )
            }
            OutlinedTextField(
                value = input,
                onValueChange = { input = it },
                modifier = Modifier.weight(1f),
                placeholder = { Text("자비스에게 물어보세요...") },
                singleLine = true
            )
            Button(
                enabled = input.isNotBlank() && !sending,
                onClick = {
                    val q = input
                    input = ""
                    sendQuestion(q)
                }
            ) {
                Text(if (sending) "..." else "전송")
            }
        }
    }
}

@Composable
private fun SettingsTab(
    prefs: PrefsStore,
    hasAudioPermission: Boolean,
    onRequestPermission: () -> Unit
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()

    var urlDraft by remember { mutableStateOf(prefs.serverUrl) }
    var tokenDraft by remember { mutableStateOf(prefs.apiToken) }
    var deviceDraft by remember { mutableStateOf(prefs.deviceId) }
    var autoSync by remember { mutableStateOf(prefs.autoSyncAfterCapture) }
    var useServerStt by remember { mutableStateOf(prefs.useServerStt) }
    var imeHoldToSpeak by remember { mutableStateOf(prefs.imeHoldToSpeak) }
    var statusMsg by remember { mutableStateOf("") }
    var cachedPersona by remember { mutableStateOf(prefs.cachedPersonaMarkdown) }
    var dictRuleCount by remember {
        mutableStateOf(CorrectionDictionary.parseRules(prefs.cachedDictionaryJson).size)
    }
    var triggerRuleCount by remember {
        mutableStateOf(VoiceTriggerParser.parseConfigJson(prefs.cachedVoiceTriggerConfigJson).rules.size)
    }
    var testField by remember { mutableStateOf("") }

    LaunchedEffect(Unit) {
        cachedPersona = prefs.cachedPersonaMarkdown
        dictRuleCount = CorrectionDictionary.parseRules(prefs.cachedDictionaryJson).size
        triggerRuleCount = VoiceTriggerParser.parseConfigJson(prefs.cachedVoiceTriggerConfigJson).rules.size
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState()),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        Text(
            text = "음성 키보드 & 홈서버 설정",
            style = MaterialTheme.typography.titleLarge,
            fontWeight = FontWeight.Bold
        )

        // 1. Voice Keyboard & Permissions
        Card(colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface)) {
            Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("1. 음성 키보드 활성화 (어느 앱에서나 사용)", fontWeight = FontWeight.SemiBold)
                Text(
                    text = "아래 버튼으로 'Handy 음성 키보드'를 켠 뒤, 입력창에서 키보드 전환 아이콘으로 선택하세요.",
                    fontSize = 12.sp,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Button(
                        modifier = Modifier.weight(1f),
                        onClick = {
                            context.startActivity(Intent(Settings.ACTION_INPUT_METHOD_SETTINGS))
                        }
                    ) {
                        Icon(Icons.Default.Keyboard, contentDescription = null)
                        Spacer(Modifier.padding(3.dp))
                        Text("1) 키보드 켜기", fontSize = 12.sp)
                    }
                    OutlinedButton(
                        modifier = Modifier.weight(1f),
                        onClick = {
                            val imm = context.getSystemService(InputMethodManager::class.java)
                            imm?.showInputMethodPicker()
                        }
                    ) {
                        Text("2) 키보드 전환", fontSize = 12.sp)
                    }
                }
                if (!hasAudioPermission) {
                    Button(
                        onClick = onRequestPermission,
                        colors = ButtonDefaults.buttonColors(containerColor = MaterialTheme.colorScheme.secondary),
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Text("마이크 권한 허용하기 (필수)")
                    }
                }
                OutlinedTextField(
                    value = testField,
                    onValueChange = { testField = it },
                    modifier = Modifier.fillMaxWidth(),
                    label = { Text("키보드 테스트 입력창 (눌러서 음성 키보드 확인)") },
                    minLines = 2
                )
            }
        }

        // 2. Home Server Settings
        Card(colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface)) {
            Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("2. 홈서버 연결 설정", fontWeight = FontWeight.SemiBold)
                Text(
                    text = "에뮬레이터: http://10.0.2.2:8790 · 실물 폰(같은 Wi-Fi): http://<맥IP>:8790",
                    fontSize = 11.5.sp,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
                OutlinedTextField(
                    value = urlDraft,
                    onValueChange = { urlDraft = it },
                    modifier = Modifier.fillMaxWidth(),
                    label = { Text("서버 URL") },
                    singleLine = true
                )
                OutlinedTextField(
                    value = tokenDraft,
                    onValueChange = { tokenDraft = it },
                    modifier = Modifier.fillMaxWidth(),
                    label = { Text("API 토큰 (선택)") },
                    singleLine = true
                )
                OutlinedTextField(
                    value = deviceDraft,
                    onValueChange = { deviceDraft = it },
                    modifier = Modifier.fillMaxWidth(),
                    label = { Text("기기 ID") },
                    singleLine = true
                )
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Text("말할 때마다 서버 자동 업로드", fontSize = 13.sp)
                    Switch(
                        checked = autoSync,
                        onCheckedChange = {
                            autoSync = it
                            prefs.autoSyncAfterCapture = it
                        }
                    )
                }
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text("서버 AI 음성인식 사용 (Gemini)", fontSize = 13.sp)
                        Text(
                            "끄면 기기 내장(Google/삼성) 음성인식을 사용합니다",
                            fontSize = 11.sp,
                            color = MaterialTheme.colorScheme.onSurfaceVariant
                        )
                    }
                    Switch(
                        checked = useServerStt,
                        onCheckedChange = {
                            useServerStt = it
                            prefs.useServerStt = it
                        }
                    )
                }
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text("키보드 누르고 말하기 (홀드)", fontSize = 13.sp)
                        Text(
                            "누른 채 말하고 손을 떼면 자동 입력 (키보드 '홀드' 체크와 연동)",
                            fontSize = 11.sp,
                            color = MaterialTheme.colorScheme.onSurfaceVariant
                        )
                    }
                    Switch(
                        checked = imeHoldToSpeak,
                        onCheckedChange = {
                            imeHoldToSpeak = it
                            prefs.imeHoldToSpeak = it
                        }
                    )
                }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedButton(
                        modifier = Modifier.weight(1f),
                        onClick = {
                            prefs.serverUrl = urlDraft
                            prefs.apiToken = tokenDraft
                            prefs.deviceId = deviceDraft
                            statusMsg = "설정을 저장했습니다."
                        }
                    ) {
                        Text("설정 저장")
                    }
                    Button(
                        modifier = Modifier.weight(1f),
                        onClick = {
                            prefs.serverUrl = urlDraft
                            prefs.apiToken = tokenDraft
                            prefs.deviceId = deviceDraft
                            scope.launch {
                                statusMsg = "연결 확인 중..."
                                runCatching {
                                    DigitalSelfApiClient.healthCheck(prefs.serverUrl, prefs.apiToken)
                                }.onSuccess { h ->
                                    statusMsg =
                                        "연결 성공! (${h.llmProvider} · 로그 ${h.totalLogs}건 · 기억 ${h.totalMemories}건)"
                                }.onFailure { err ->
                                    statusMsg = "연결 실패: ${err.message}"
                                }
                            }
                        }
                    ) {
                        Text("연결 테스트")
                    }
                }
                OutlinedButton(
                    modifier = Modifier.fillMaxWidth(),
                    onClick = {
                        prefs.serverUrl = urlDraft
                        prefs.apiToken = tokenDraft
                        scope.launch {
                            runCatching {
                                SyncCoordinator.syncDictionary(context, force = true)
                            }.onSuccess { count ->
                                dictRuleCount = count
                                statusMsg = "교정 사전 동기화 완료 (${count}개 규칙)"
                            }.onFailure { err ->
                                statusMsg = "교정 사전 동기화 실패: ${err.message}"
                            }
                        }
                    }
                ) {
                    Text("서버 교정 사전 동기화 (현재 ${dictRuleCount}개 규칙)")
                }

                OutlinedButton(
                    modifier = Modifier.fillMaxWidth(),
                    onClick = {
                        prefs.serverUrl = urlDraft
                        prefs.apiToken = tokenDraft
                        scope.launch {
                            runCatching {
                                SyncCoordinator.syncVoiceTriggers(context, force = true)
                            }.onSuccess { count ->
                                triggerRuleCount = count
                                statusMsg = "음성 트리거 동기화 완료 (${count}개 규칙)"
                            }.onFailure { err ->
                                statusMsg = "음성 트리거 동기화 실패: ${err.message}"
                            }
                        }
                    }
                ) {
                    Text("음성 트리거 동기화 (현재 ${triggerRuleCount}개 규칙)")
                }

                OutlinedButton(
                    modifier = Modifier.fillMaxWidth(),
                    onClick = {
                        prefs.serverUrl = urlDraft
                        prefs.apiToken = tokenDraft
                        val targetUrl = prefs.serverUrl.trim().trimEnd('/')
                        runCatching {
                            context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(targetUrl)))
                        }.onFailure { err ->
                            statusMsg = "웹 콘솔 열기 실패: ${err.message}"
                        }
                    }
                ) {
                    Text("서버 웹 콘솔 열기 (트리거·프롬프트 편집)")
                }

                OutlinedButton(
                    modifier = Modifier.fillMaxWidth(),
                    onClick = {
                        prefs.serverUrl = urlDraft
                        prefs.apiToken = tokenDraft
                        scope.launch {
                            runCatching {
                                DigitalSelfApiClient.fetchSnapshot(prefs.serverUrl, prefs.apiToken)
                            }.onSuccess { snap ->
                                prefs.cachedPersonaMarkdown = snap.personaMarkdown
                                cachedPersona = snap.personaMarkdown
                                statusMsg = "최신 Persona 캐시 내려받기 완료 (코어 기억 ${snap.coreMemories}건)"
                            }.onFailure { err ->
                                statusMsg = "스냅샷 내려받기 실패: ${err.message}"
                            }
                        }
                    }
                ) {
                    Text("최신 디지털 자아(persona.md) 캐시 내려받기")
                }

                if (statusMsg.isNotBlank()) {
                    Text(statusMsg, fontSize = 12.sp, color = MaterialTheme.colorScheme.primary)
                }
            }
        }

        if (cachedPersona.isNotBlank()) {
            Card(colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceVariant)) {
                Column(modifier = Modifier.padding(12.dp)) {
                    Text("오프라인 캐시된 Persona.md", fontWeight = FontWeight.SemiBold, fontSize = 13.sp)
                    Spacer(Modifier.height(6.dp))
                    Text(
                        text = cachedPersona.take(1500),
                        fontSize = 11.5.sp,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                }
            }
        }
    }
}
