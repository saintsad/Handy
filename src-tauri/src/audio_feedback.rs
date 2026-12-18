use crate::audio_toolkit::audio::output_device_name;
use crate::settings::SoundTheme;
use crate::settings::{self, AppSettings};
use log::{debug, error, warn};
use rodio::cpal::traits::HostTrait;
use rodio::DeviceSinkBuilder;
use std::fs::File;
use std::io::{BufReader, Cursor, Read, Seek};
use std::path::{Path, PathBuf};
use std::thread;
use tauri::{AppHandle, Manager};

pub enum SoundType {
    Start,
    Stop,
    Saved,
}

fn resolve_sound_path(
    app: &AppHandle,
    settings: &AppSettings,
    sound_type: SoundType,
) -> Option<PathBuf> {
    let sound_file = get_sound_path(settings, sound_type);
    let base_dir = get_sound_base_dir(settings);
    match base_dir {
        tauri::path::BaseDirectory::AppData => {
            crate::portable::resolve_app_data(app, &sound_file).ok()
        }
        _ => app.path().resolve(&sound_file, base_dir).ok(),
    }
}

fn get_sound_path(settings: &AppSettings, sound_type: SoundType) -> String {
    match (settings.sound_theme, sound_type) {
        (SoundTheme::Custom, SoundType::Start) => "custom_start.wav".to_string(),
        (SoundTheme::Custom, SoundType::Stop) => "custom_stop.wav".to_string(),
        (_, SoundType::Start) => settings.sound_theme.to_start_path(),
        (_, SoundType::Stop) => settings.sound_theme.to_stop_path(),
        (_, SoundType::Saved) => String::new(),
    }
}

fn get_sound_base_dir(settings: &AppSettings) -> tauri::path::BaseDirectory {
    match settings.sound_theme {
        SoundTheme::Custom => tauri::path::BaseDirectory::AppData,
        _ => tauri::path::BaseDirectory::Resource,
    }
}

pub fn play_feedback_sound(app: &AppHandle, sound_type: SoundType) {
    let settings = settings::get_settings(app);
    if matches!(sound_type, SoundType::Saved) {
        if settings.audio_feedback_volume <= 0.0 {
            return;
        }
        let app_handle = app.clone();
        thread::spawn(move || {
            if let Err(e) = play_saved_chime(&app_handle) {
                error!("Failed to play saved chime: {}", e);
            }
        });
        return;
    }
    if !settings.audio_feedback {
        return;
    }
    if let Some(path) = resolve_sound_path(app, &settings, sound_type) {
        play_sound_async(app, path);
    }
}

pub fn play_feedback_sound_blocking(app: &AppHandle, sound_type: SoundType) {
    let settings = settings::get_settings(app);
    if !settings.audio_feedback {
        return;
    }
    if matches!(sound_type, SoundType::Saved) {
        if let Err(e) = play_saved_chime(app) {
            error!("Failed to play saved chime: {}", e);
        }
        return;
    }
    if let Some(path) = resolve_sound_path(app, &settings, sound_type) {
        play_sound_blocking(app, &path);
    }
}

pub fn play_test_sound(app: &AppHandle, sound_type: SoundType) {
    let settings = settings::get_settings(app);
    if matches!(sound_type, SoundType::Saved) {
        if let Err(e) = play_saved_chime(app) {
            error!("Failed to play saved chime: {}", e);
        }
        return;
    }
    if let Some(path) = resolve_sound_path(app, &settings, sound_type) {
        play_sound_blocking(app, &path);
    }
}

fn play_sound_async(app: &AppHandle, path: PathBuf) {
    let app_handle = app.clone();
    thread::spawn(move || {
        if let Err(e) = play_sound_at_path(&app_handle, path.as_path()) {
            error!("Failed to play sound '{}': {}", path.display(), e);
        }
    });
}

fn play_sound_blocking(app: &AppHandle, path: &Path) {
    if let Err(e) = play_sound_at_path(app, path) {
        error!("Failed to play sound '{}': {}", path.display(), e);
    }
}

fn play_sound_at_path(app: &AppHandle, path: &Path) -> Result<(), Box<dyn std::error::Error>> {
    let settings = settings::get_settings(app);
    let volume = settings.audio_feedback_volume;
    let selected_device = settings.selected_output_device.clone();
    play_audio_file(path, selected_device, volume)
}

fn play_audio_file(
    path: &std::path::Path,
    selected_device: Option<String>,
    volume: f32,
) -> Result<(), Box<dyn std::error::Error>> {
    let file = File::open(path)?;
    play_audio_source(BufReader::new(file), selected_device, volume)
}

fn play_saved_chime(app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    let settings = settings::get_settings(app);
    let wav_bytes = build_soft_saved_chime_wav()?;
    play_audio_source(
        BufReader::new(Cursor::new(wav_bytes)),
        settings.selected_output_device.clone(),
        settings.audio_feedback_volume.clamp(0.0, 1.0),
    )
}

fn build_soft_saved_chime_wav() -> Result<Vec<u8>, Box<dyn std::error::Error>> {
    let sample_rate = 44_100u32;
    let spec = hound::WavSpec {
        channels: 1,
        sample_rate,
        bits_per_sample: 16,
        sample_format: hound::SampleFormat::Int,
    };
    let mut bytes = Vec::new();
    {
        let mut writer = hound::WavWriter::new(Cursor::new(&mut bytes), spec)?;
        // Gentle two-note ascending chime (G5 -> D6), ~280ms total.
        let notes = [(783.99f32, 0.0f32, 0.14f32), (1174.66f32, 0.09f32, 0.19f32)];
        let total_samples = (0.29f32 * sample_rate as f32) as usize;
        for i in 0..total_samples {
            let t = i as f32 / sample_rate as f32;
            let mut sample = 0.0f32;
            for &(freq, start, dur) in &notes {
                if t >= start && t <= start + dur {
                    let local_t = t - start;
                    let attack = (local_t / 0.008).min(1.0);
                    let decay = (-local_t * 18.0).exp();
                    sample += (2.0 * std::f32::consts::PI * freq * local_t).sin() * attack * decay;
                }
            }
            let clamped = (sample * 0.55).clamp(-1.0, 1.0);
            writer.write_sample((clamped * i16::MAX as f32) as i16)?;
        }
        writer.finalize()?;
    }
    Ok(bytes)
}

fn play_audio_source<R: Read + Seek + Send + Sync + 'static>(
    source: R,
    selected_device: Option<String>,
    volume: f32,
) -> Result<(), Box<dyn std::error::Error>> {
    let sink_builder = if let Some(device_name) = selected_device {
        if device_name == "Default" {
            debug!("Using default device");
            DeviceSinkBuilder::from_default_device()?
        } else {
            let host = crate::audio_toolkit::get_cpal_host();
            let found_device = host
                .output_devices()?
                .find(|device| output_device_name(device).as_deref() == Some(&device_name));

            match found_device {
                Some(device) => DeviceSinkBuilder::from_device(device)?,
                None => {
                    warn!("Device '{}' not found, using default device", device_name);
                    DeviceSinkBuilder::from_default_device()?
                }
            }
        }
    } else {
        debug!("Using default device");
        DeviceSinkBuilder::from_default_device()?
    };

    // rodio defaults to a fixed 2048-frame buffer, which some Bluetooth
    // outputs reject (#2524).
    let device_sink = sink_builder
        .with_buffer_size(rodio::cpal::BufferSize::Default)
        .open_stream()?;
    let mixer = device_sink.mixer();

    let player = rodio::play(mixer, source)?;
    player.set_volume(volume);
    player.sleep_until_end();

    Ok(())
}
