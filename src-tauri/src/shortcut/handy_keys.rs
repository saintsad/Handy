//! Handy-keys based keyboard shortcut implementation
//!
//! This module provides an alternative to Tauri's global-shortcut plugin
//! using the handy-keys library for more control over keyboard events.
//!
//! ## Architecture
//!
//! The implementation uses a dedicated manager thread that owns the `HotkeyManager`:
//!
//! ```text
//! ┌─────────────────┐     commands      ┌──────────────────────┐
//! │   Main Thread   │ ───────────────▶ │   Manager Thread     │
//! │                 │   (via channel)   │                      │
//! │ - register()    │                   │ - owns HotkeyManager │
//! │ - unregister()  │                   │ - polls for events   │
//! └─────────────────┘                   │ - dispatches actions │
//!                                       └──────────────────────┘
//! ```
//!
//! This design ensures thread-safety since `HotkeyManager` is only accessed
//! from a single thread. Commands (register/unregister) are sent via an mpsc
//! channel and responses are synchronously awaited.
//!
//! ## Recording Mode
//!
//! For UI key capture, a separate `KeyboardListener` is created on-demand and
//! polled from a dedicated recording thread. Events are emitted to the frontend
//! via Tauri's event system.

use handy_keys::{Hotkey, HotkeyId, HotkeyManager, HotkeyState, KeyboardListener};
use log::{debug, error, info, warn};
use serde::Serialize;
use specta::Type;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
#[cfg(target_os = "macos")]
use std::time::SystemTime;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

use crate::settings::{self, get_settings, ShortcutBinding};

use super::handler::handle_shortcut_event;

/// Commands that can be sent to the hotkey manager thread
enum ManagerCommand {
    Register {
        binding_id: String,
        hotkey_string: String,
        response: Sender<Result<(), String>>,
    },
    Unregister {
        binding_id: String,
        response: Sender<Result<(), String>>,
    },
    Shutdown,
}

/// State for the handy-keys shortcut manager
pub struct HandyKeysState {
    /// Channel to send commands to the manager thread (wrapped in Mutex for Sync)
    command_sender: Mutex<Sender<ManagerCommand>>,
    /// Handle to the manager thread (wrapped in Mutex for Sync, allows proper join on drop)
    thread_handle: Mutex<Option<JoinHandle<()>>>,
    /// Recording listener for UI key capture (only active during recording)
    recording_listener: Mutex<Option<KeyboardListener>>,
    /// Flag indicating if we're in recording mode
    is_recording: AtomicBool,
    /// The binding ID being recorded (if any)
    recording_binding_id: Mutex<Option<String>>,
    /// Flag to stop recording loop
    recording_running: Arc<AtomicBool>,
}

/// Key event sent to frontend during recording mode
#[derive(Debug, Clone, Serialize, Type)]
pub struct FrontendKeyEvent {
    /// Currently pressed modifier keys
    pub modifiers: Vec<String>,
    /// The key that was pressed (if any)
    pub key: Option<String>,
    /// Whether this is a key down event
    pub is_key_down: bool,
    /// The full hotkey string (e.g., "option+space")
    pub hotkey_string: String,
}

impl HandyKeysState {
    /// Create a new HandyKeysState
    pub fn new(app: AppHandle) -> Result<Self, String> {
        let (cmd_tx, cmd_rx) = mpsc::channel::<ManagerCommand>();

        // Start the manager thread
        let app_clone = app.clone();
        // Create the manager here rather than inside the thread so a startup
        // failure (e.g. missing Accessibility permission) reaches the caller,
        // which can then fall back to the Tauri implementation.
        let manager = HotkeyManager::new_with_blocking()
            .map_err(|e| format!("Failed to create HotkeyManager: {e}"))?;
        let thread_handle = thread::spawn(move || {
            Self::manager_thread(cmd_rx, app_clone, manager);
        });

        Ok(Self {
            command_sender: Mutex::new(cmd_tx),
            thread_handle: Mutex::new(Some(thread_handle)),
            recording_listener: Mutex::new(None),
            is_recording: AtomicBool::new(false),
            recording_binding_id: Mutex::new(None),
            recording_running: Arc::new(AtomicBool::new(false)),
        })
    }

    /// The main manager thread - owns the HotkeyManager and processes commands
    fn manager_thread(
        cmd_rx: Receiver<ManagerCommand>,
        app: AppHandle,
        initial_manager: HotkeyManager,
    ) {
        info!("handy-keys manager thread started");

        const RECOVERY_RETRY_INTERVAL: Duration = Duration::from_secs(2);
        #[cfg(target_os = "macos")]
        const SLEEP_JUMP_THRESHOLD: Duration = Duration::from_secs(10);

        let mut manager: Option<HotkeyManager> = Some(initial_manager);
        // Canonical binding table so shortcuts can be re-registered after recovery.
        let mut registered_bindings: HashMap<String, String> = HashMap::new();
        // Maps binding IDs to HotkeyIds and hotkey strings for the active HotkeyManager.
        let mut binding_to_hotkey: HashMap<String, HotkeyId> = HashMap::new();
        let mut hotkey_to_binding: HashMap<HotkeyId, (String, String)> = HashMap::new(); // (binding_id, hotkey_string)
        let mut pressed_bindings: HashMap<String, String> = HashMap::new();
        let mut next_recovery_at: Option<Instant> = None;
        let mut logged_recovery_error = false;

        #[cfg(target_os = "macos")]
        let mut last_mono = Instant::now();
        #[cfg(target_os = "macos")]
        let mut last_wall = SystemTime::now();

        loop {
            let mut needs_rebuild = false;

            #[cfg(target_os = "macos")]
            {
                let mono_elapsed = last_mono.elapsed();
                let wall_elapsed = SystemTime::now()
                    .duration_since(last_wall)
                    .unwrap_or(Duration::ZERO);
                last_mono = Instant::now();
                last_wall = SystemTime::now();

                if wall_elapsed > mono_elapsed.saturating_add(SLEEP_JUMP_THRESHOLD) {
                    info!(
                        "Detected system sleep/wake (wall={:?}, mono={:?}); refreshing handy-keys listener",
                        wall_elapsed, mono_elapsed
                    );
                    needs_rebuild = true;
                }
            }

            if let Some(active_manager) = manager.as_ref() {
                // Drain all pending hotkey events first so if a compound shortcut like
                // `transcribe_with_post_process` (`shift_left+fn`) fires alongside
                // `transcribe` (`fn`), the more specific post-process binding wins.
                let mut batch: Vec<(String, String, HotkeyState)> = Vec::new();
                loop {
                    match active_manager.poll_event() {
                        Ok(Some(event)) => {
                            if let Some((binding_id, hotkey_string)) =
                                hotkey_to_binding.get(&event.id)
                            {
                                batch.push((
                                    binding_id.clone(),
                                    hotkey_string.clone(),
                                    event.state,
                                ));
                            }
                        }
                        Ok(None) => break,
                        Err(handy_keys::Error::EventLoopNotRunning) => {
                            warn!("handy-keys event loop stopped unexpectedly; rebuilding HotkeyManager");
                            needs_rebuild = true;
                            break;
                        }
                        Err(e) => {
                            warn!("handy-keys poll_event error: {e}");
                            break;
                        }
                    }
                }

                let has_post_process_press = batch.iter().any(|(id, _, state)| {
                    settings::is_post_process_binding(id) && *state == HotkeyState::Pressed
                });
                let has_post_process_release = batch.iter().any(|(id, _, state)| {
                    settings::is_post_process_binding(id) && *state == HotkeyState::Released
                });

                for (binding_id, hotkey_string, state) in batch {
                    if binding_id == "transcribe"
                        && ((state == HotkeyState::Pressed && has_post_process_press)
                            || (state == HotkeyState::Released && has_post_process_release))
                    {
                        debug!(
                            "Suppressed '{}' ({}) in favor of simultaneous 'transcribe_with_post_process'",
                            binding_id, hotkey_string
                        );
                        continue;
                    }
                    debug!(
                        "handy-keys event: binding={}, hotkey={}, state={:?}",
                        binding_id, hotkey_string, state
                    );
                    let is_pressed = state == HotkeyState::Pressed;
                    if is_pressed {
                        pressed_bindings.insert(binding_id.clone(), hotkey_string.clone());
                    } else {
                        pressed_bindings.remove(&binding_id);
                    }
                    handle_shortcut_event(&app, &binding_id, &hotkey_string, is_pressed);
                }
            } else if next_recovery_at.is_some_and(|at| Instant::now() >= at) {
                needs_rebuild = true;
            }

            if needs_rebuild {
                Self::release_orphaned_presses(&app, &mut pressed_bindings);
                // Drop old manager before creating a new tap so the old CGEventTap tears down first.
                manager = None;
                binding_to_hotkey.clear();
                hotkey_to_binding.clear();

                match Self::rebuild_manager(
                    &registered_bindings,
                    &mut binding_to_hotkey,
                    &mut hotkey_to_binding,
                ) {
                    Ok(rebuilt) => {
                        manager = Some(rebuilt);
                        next_recovery_at = None;
                        logged_recovery_error = false;
                        info!(
                            "handy-keys listener recovered ({} binding(s) active)",
                            binding_to_hotkey.len()
                        );
                    }
                    Err(e) => {
                        if !logged_recovery_error {
                            error!("Failed to recover handy-keys listener: {e}");
                            logged_recovery_error = true;
                        } else {
                            debug!("Retrying handy-keys listener recovery: {e}");
                        }
                        next_recovery_at = Some(Instant::now() + RECOVERY_RETRY_INTERVAL);
                    }
                }
            }

            // Check for commands (non-blocking with timeout)
            match cmd_rx.recv_timeout(Duration::from_millis(10)) {
                Ok(cmd) => match cmd {
                    ManagerCommand::Register {
                        binding_id,
                        hotkey_string,
                        response,
                    } => {
                        let result = if let Some(active_manager) = manager.as_ref() {
                            Self::do_register(
                                active_manager,
                                &mut registered_bindings,
                                &mut binding_to_hotkey,
                                &mut hotkey_to_binding,
                                &binding_id,
                                &hotkey_string,
                            )
                        } else {
                            Err("Shortcut listener is recovering; please retry".to_string())
                        };
                        let _ = response.send(result);
                    }
                    ManagerCommand::Unregister {
                        binding_id,
                        response,
                    } => {
                        pressed_bindings.remove(&binding_id);
                        let result = Self::do_unregister(
                            manager.as_ref(),
                            &mut registered_bindings,
                            &mut binding_to_hotkey,
                            &mut hotkey_to_binding,
                            &binding_id,
                        );
                        let _ = response.send(result);
                    }
                    ManagerCommand::Shutdown => {
                        info!("handy-keys manager thread shutting down");
                        break;
                    }
                },
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    // No command, continue
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    info!("Command channel disconnected, shutting down");
                    break;
                }
            }
        }

        info!("handy-keys manager thread stopped");
    }

    fn release_orphaned_presses(app: &AppHandle, pressed_bindings: &mut HashMap<String, String>) {
        for (binding_id, hotkey_string) in pressed_bindings.drain() {
            debug!(
                "Releasing orphaned handy-keys press '{}' ({}) across listener reset",
                binding_id, hotkey_string
            );
            handle_shortcut_event(app, &binding_id, &hotkey_string, false);
        }
    }

    fn rebuild_manager(
        registered_bindings: &HashMap<String, String>,
        binding_to_hotkey: &mut HashMap<String, HotkeyId>,
        hotkey_to_binding: &mut HashMap<HotkeyId, (String, String)>,
    ) -> Result<HotkeyManager, String> {
        let rebuilt = HotkeyManager::new_with_blocking()
            .map_err(|e| format!("Failed to recreate HotkeyManager: {e}"))?;

        for (binding_id, hotkey_string) in registered_bindings {
            let hotkey: Hotkey = match hotkey_string.parse() {
                Ok(h) => h,
                Err(e) => {
                    error!(
                        "Skipping invalid hotkey '{}' for '{}' during recovery: {}",
                        hotkey_string, binding_id, e
                    );
                    continue;
                }
            };
            match rebuilt.register(hotkey) {
                Ok(id) => {
                    binding_to_hotkey.insert(binding_id.clone(), id);
                    hotkey_to_binding.insert(id, (binding_id.clone(), hotkey_string.clone()));
                }
                Err(e) => {
                    error!(
                        "Failed to re-register handy-keys shortcut '{}' ({}): {}",
                        binding_id, hotkey_string, e
                    );
                }
            }
        }

        Ok(rebuilt)
    }

    /// Register a hotkey
    fn do_register(
        manager: &HotkeyManager,
        registered_bindings: &mut HashMap<String, String>,
        binding_to_hotkey: &mut HashMap<String, HotkeyId>,
        hotkey_to_binding: &mut HashMap<HotkeyId, (String, String)>,
        binding_id: &str,
        hotkey_string: &str,
    ) -> Result<(), String> {
        let hotkey: Hotkey = hotkey_string
            .parse()
            .map_err(|e| format!("Failed to parse hotkey '{}': {}", hotkey_string, e))?;

        let id = manager
            .register(hotkey)
            .map_err(|e| format!("Failed to register hotkey: {}", e))?;

        registered_bindings.insert(binding_id.to_string(), hotkey_string.to_string());
        binding_to_hotkey.insert(binding_id.to_string(), id);
        hotkey_to_binding.insert(id, (binding_id.to_string(), hotkey_string.to_string()));

        debug!(
            "Registered handy-keys shortcut: {} -> {:?}",
            binding_id, hotkey
        );
        Ok(())
    }

    /// Unregister a hotkey
    fn do_unregister(
        manager: Option<&HotkeyManager>,
        registered_bindings: &mut HashMap<String, String>,
        binding_to_hotkey: &mut HashMap<String, HotkeyId>,
        hotkey_to_binding: &mut HashMap<HotkeyId, (String, String)>,
        binding_id: &str,
    ) -> Result<(), String> {
        registered_bindings.remove(binding_id);
        if let Some(id) = binding_to_hotkey.remove(binding_id) {
            if let Some(manager) = manager {
                manager
                    .unregister(id)
                    .map_err(|e| format!("Failed to unregister hotkey: {}", e))?;
            }
            hotkey_to_binding.remove(&id);
            debug!("Unregistered handy-keys shortcut: {}", binding_id);
        }
        Ok(())
    }

    /// Register a shortcut binding
    pub fn register(&self, binding: &ShortcutBinding) -> Result<(), String> {
        let (tx, rx) = mpsc::channel();
        self.command_sender
            .lock()
            .map_err(|_| "Failed to lock command_sender")?
            .send(ManagerCommand::Register {
                binding_id: binding.id.clone(),
                hotkey_string: binding.current_binding.clone(),
                response: tx,
            })
            .map_err(|_| "Failed to send register command")?;

        rx.recv()
            .map_err(|_| "Failed to receive register response")?
    }

    /// Unregister a shortcut binding
    pub fn unregister(&self, binding: &ShortcutBinding) -> Result<(), String> {
        let (tx, rx) = mpsc::channel();
        self.command_sender
            .lock()
            .map_err(|_| "Failed to lock command_sender")?
            .send(ManagerCommand::Unregister {
                binding_id: binding.id.clone(),
                response: tx,
            })
            .map_err(|_| "Failed to send unregister command")?;

        rx.recv()
            .map_err(|_| "Failed to receive unregister response")?
    }

    /// Start recording mode for a specific binding
    pub fn start_recording(&self, app: &AppHandle, binding_id: String) -> Result<(), String> {
        if self.is_recording.load(Ordering::SeqCst) {
            return Err("Already recording".into());
        }

        // Create a new keyboard listener for recording
        let listener = KeyboardListener::new()
            .map_err(|e| format!("Failed to create keyboard listener: {}", e))?;

        {
            let mut recording = self
                .recording_listener
                .lock()
                .map_err(|_| "Failed to lock recording_listener")?;
            *recording = Some(listener);
        }
        {
            let mut binding = self
                .recording_binding_id
                .lock()
                .map_err(|_| "Failed to lock recording_binding_id")?;
            *binding = Some(binding_id);
        }

        self.is_recording.store(true, Ordering::SeqCst);
        self.recording_running.store(true, Ordering::SeqCst);

        // Start a thread to emit key events to the frontend
        let app_clone = app.clone();
        let recording_running = Arc::clone(&self.recording_running);
        thread::spawn(move || {
            Self::recording_loop(app_clone, recording_running);
        });

        debug!("Started handy-keys recording mode");
        Ok(())
    }

    /// Recording loop - emits key events to frontend during recording
    fn recording_loop(app: AppHandle, running: Arc<AtomicBool>) {
        while running.load(Ordering::SeqCst) {
            let event = {
                let state = match app.try_state::<HandyKeysState>() {
                    Some(s) => s,
                    None => break,
                };
                let listener = state.recording_listener.lock().ok();
                listener.as_ref().and_then(|l| l.as_ref()?.try_recv())
            };

            if let Some(key_event) = event {
                // Convert to frontend-friendly format
                let frontend_event = FrontendKeyEvent {
                    modifiers: modifiers_to_strings(key_event.modifiers),
                    key: key_event.key.map(|k| k.to_string().to_lowercase()),
                    is_key_down: key_event.is_key_down,
                    hotkey_string: key_event
                        .as_hotkey()
                        .map(|h| h.to_handy_string())
                        .unwrap_or_default(),
                };

                // Emit to frontend
                if let Err(e) = app.emit("handy-keys-event", &frontend_event) {
                    error!("Failed to emit key event: {}", e);
                }
            } else {
                thread::sleep(std::time::Duration::from_millis(10));
            }
        }

        debug!("Recording loop ended");
    }

    /// Stop recording mode
    pub fn stop_recording(&self) -> Result<(), String> {
        self.is_recording.store(false, Ordering::SeqCst);
        self.recording_running.store(false, Ordering::SeqCst);

        {
            let mut recording = self
                .recording_listener
                .lock()
                .map_err(|_| "Failed to lock recording_listener")?;
            *recording = None;
        }
        {
            let mut binding = self
                .recording_binding_id
                .lock()
                .map_err(|_| "Failed to lock recording_binding_id")?;
            *binding = None;
        }

        debug!("Stopped handy-keys recording mode");
        Ok(())
    }
}

impl Drop for HandyKeysState {
    fn drop(&mut self) {
        // Signal recording to stop
        self.recording_running.store(false, Ordering::SeqCst);
        self.is_recording.store(false, Ordering::SeqCst);

        // Send shutdown command
        if let Ok(sender) = self.command_sender.lock() {
            let _ = sender.send(ManagerCommand::Shutdown);
        }

        // Wait for the manager thread to finish
        if let Ok(mut handle) = self.thread_handle.lock() {
            if let Some(h) = handle.take() {
                let _ = h.join();
            }
        }
    }
}

/// Convert handy-keys Modifiers to a list of strings
fn modifiers_to_strings(modifiers: handy_keys::Modifiers) -> Vec<String> {
    let mut result = Vec::new();

    if modifiers.contains(handy_keys::Modifiers::CTRL) {
        result.push("ctrl".to_string());
    }
    if modifiers.contains(handy_keys::Modifiers::OPT) {
        #[cfg(target_os = "macos")]
        result.push("option".to_string());
        #[cfg(not(target_os = "macos"))]
        result.push("alt".to_string());
    }
    if modifiers.contains(handy_keys::Modifiers::SHIFT) {
        result.push("shift".to_string());
    }
    if modifiers.contains(handy_keys::Modifiers::CMD) {
        #[cfg(target_os = "macos")]
        result.push("command".to_string());
        #[cfg(not(target_os = "macos"))]
        result.push("super".to_string());
    }
    if modifiers.contains(handy_keys::Modifiers::FN) {
        result.push("fn".to_string());
    }

    result
}

/// Validate a shortcut string for the HandyKeys implementation.
/// HandyKeys is more permissive: allows modifier-only combos and the fn key.
pub fn validate_shortcut(raw: &str) -> Result<(), String> {
    if raw.trim().is_empty() {
        return Err("Shortcut cannot be empty".into());
    }
    // HandyKeys accepts modifier-only, key-only, and modifier+key combos
    // Just verify the string is parseable
    raw.parse::<Hotkey>()
        .map(|_| ())
        .map_err(|e| format!("Invalid shortcut for HandyKeys: {}", e))
}

/// Initialize handy-keys shortcuts
pub fn init_shortcuts(app: &AppHandle) -> Result<(), String> {
    let state = HandyKeysState::new(app.clone())?;

    let default_bindings = settings::get_default_settings().bindings;
    let user_settings = settings::load_or_create_app_settings(app);

    // Register all bindings except cancel (which is dynamic)
    for (id, default_binding) in default_bindings {
        if id == "cancel" {
            continue;
        }
        // Skip post-processing shortcuts when the feature is disabled
        if settings::is_post_process_binding(&id) && !user_settings.post_process_enabled {
            continue;
        }

        let binding = user_settings
            .bindings
            .get(&id)
            .cloned()
            .unwrap_or(default_binding);

        if binding.current_binding.trim().is_empty() {
            continue;
        }

        if let Err(e) = state.register(&binding) {
            error!(
                "Failed to register handy-keys shortcut {} during init: {}",
                id, e
            );
        }
    }

    app.manage(state);
    info!("handy-keys shortcuts initialized");
    Ok(())
}

/// Register a shortcut
pub fn register_shortcut(app: &AppHandle, binding: ShortcutBinding) -> Result<(), String> {
    if binding.current_binding.trim().is_empty() {
        return Ok(());
    }
    let state = app
        .try_state::<HandyKeysState>()
        .ok_or("HandyKeysState not initialized")?;
    state.register(&binding)
}

/// Unregister a shortcut
pub fn unregister_shortcut(app: &AppHandle, binding: ShortcutBinding) -> Result<(), String> {
    if binding.current_binding.trim().is_empty() {
        return Ok(());
    }
    let state = app
        .try_state::<HandyKeysState>()
        .ok_or("HandyKeysState not initialized")?;
    state.unregister(&binding)
}

/// Start key recording mode
#[tauri::command]
#[specta::specta]
pub fn start_handy_keys_recording(app: AppHandle, binding_id: String) -> Result<(), String> {
    let settings = get_settings(&app);
    if settings.keyboard_implementation != settings::KeyboardImplementation::HandyKeys {
        return Err("handy-keys is not the active keyboard implementation".into());
    }

    // While Secure Input is active the tap receives no KeyDown/KeyUp, so the
    // recorder would silently capture just the modifier and overwrite the
    // binding with it (issue #1578). Refuse instead; the frontend maps this
    // marker to a localized explanation, and the noted impact makes the
    // warning banner appear with the full story.
    if crate::secure_input::is_enabled_now() {
        crate::secure_input::note_recorder_blocked(&app);
        return Err("secure-input-active".into());
    }

    let state = app
        .try_state::<HandyKeysState>()
        .ok_or("HandyKeysState not initialized")?;

    // Suspend every registered shortcut so a combo that overlaps an existing
    // binding can't fire it (or have its keys swallowed) mid-capture.
    super::suspend_all_shortcuts(&app);

    let result = state.start_recording(&app, binding_id);
    if result.is_err() {
        super::resume_all_shortcuts(&app);
    }
    result
}

/// Stop key recording mode
#[tauri::command]
#[specta::specta]
pub fn stop_handy_keys_recording(app: AppHandle) -> Result<(), String> {
    let settings = get_settings(&app);
    if settings.keyboard_implementation != settings::KeyboardImplementation::HandyKeys {
        return Err("handy-keys is not the active keyboard implementation".into());
    }

    let state = app
        .try_state::<HandyKeysState>()
        .ok_or("HandyKeysState not initialized")?;

    // Restore shortcuts from settings regardless of how recording ended.
    // A commit has already registered the new binding via change_binding;
    // re-registering it here fails cleanly and is ignored.
    let result = state.stop_recording();
    super::resume_all_shortcuts(&app);
    result
}
