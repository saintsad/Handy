use chrono::Local;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use crate::settings::default_append_line_template;

const BLOCKED_URL_SCHEMES: &[&str] = &["file", "javascript", "data", "vbscript"];

/// Expands a leading `~/` or `~\` to the user's home directory when available.
pub fn expand_user_path(raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    if trimmed == "~" {
        if let Some(home) = home_dir() {
            return home;
        }
    } else if let Some(rest) = trimmed
        .strip_prefix("~/")
        .or_else(|| trimmed.strip_prefix("~\\"))
    {
        if let Some(home) = home_dir() {
            return home.join(rest);
        }
    }
    PathBuf::from(trimmed)
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

/// Formats an entry line from `line_template` using the current local time.
///
/// Supported placeholders:
/// - `{{YYYY-MM-DD HH:mm}}` / `{{datetime}}`
/// - `{{YYYY-MM-DD}}` / `{{date}}`
/// - `{{HH:mm}}` / `{{time}}`
/// - `{{HH:mm:ss}}`
/// - `{{text}}` / `${output}`
pub fn format_append_entry(line_template: &str, text: &str) -> String {
    let now = Local::now();
    format_append_entry_at(line_template, text, now)
}

fn format_append_entry_at(line_template: &str, text: &str, now: chrono::DateTime<Local>) -> String {
    let template = if line_template.trim().is_empty() {
        default_append_line_template()
    } else {
        line_template.to_string()
    };

    let clean_text = text.trim();
    let is_list_item =
        template.trim_start().starts_with("- ") || template.trim_start().starts_with("* ");
    let formatted_text = if is_list_item && clean_text.contains('\n') {
        clean_text
            .lines()
            .enumerate()
            .map(|(idx, line)| {
                if idx == 0 {
                    line.trim_end().to_string()
                } else {
                    format!("  {}", line.trim_end())
                }
            })
            .collect::<Vec<_>>()
            .join("\n")
    } else {
        clean_text.to_string()
    };

    let date_str = now.format("%Y-%m-%d").to_string();
    let time_str = now.format("%H:%M").to_string();
    let time_sec_str = now.format("%H:%M:%S").to_string();
    let datetime_str = now.format("%Y-%m-%d %H:%M").to_string();

    let mut rendered = template
        .replace("{{YYYY-MM-DD HH:mm}}", &datetime_str)
        .replace("{{datetime}}", &datetime_str)
        .replace("{{YYYY-MM-DD}}", &date_str)
        .replace("{{date}}", &date_str)
        .replace("{{HH:mm:ss}}", &time_sec_str)
        .replace("{{HH:mm}}", &time_str)
        .replace("{{time}}", &time_str);

    if rendered.contains("{{text}}") || rendered.contains("${output}") {
        rendered = rendered
            .replace("{{text}}", &formatted_text)
            .replace("${output}", &formatted_text);
    } else if !formatted_text.is_empty() {
        if !rendered.ends_with(' ') {
            rendered.push(' ');
        }
        rendered.push_str(&formatted_text);
    }

    rendered
}

pub fn expand_date_tokens_at(raw: &str, now: chrono::DateTime<Local>) -> String {
    let date_str = now.format("%Y-%m-%d").to_string();
    let time_str = now.format("%H:%M").to_string();
    let time_sec_str = now.format("%H:%M:%S").to_string();
    let datetime_str = now.format("%Y-%m-%d %H:%M").to_string();
    let year_str = now.format("%Y").to_string();
    let month_str = now.format("%m").to_string();
    let day_str = now.format("%d").to_string();
    let hour_str = now.format("%H").to_string();
    let min_str = now.format("%M").to_string();

    raw.replace("{{YYYY-MM-DD HH:mm}}", &datetime_str)
        .replace("{{datetime}}", &datetime_str)
        .replace("{{YYYY-MM-DD}}", &date_str)
        .replace("{{date}}", &date_str)
        .replace("{{YYYY}}", &year_str)
        .replace("{{MM}}", &month_str)
        .replace("{{DD}}", &day_str)
        .replace("{{HH:mm:ss}}", &time_sec_str)
        .replace("{{HH:mm}}", &time_str)
        .replace("{{time}}", &time_str)
        .replace("{{HH}}", &hour_str)
        .replace("{{mm}}", &min_str)
}

/// Converts an absolute local file path under `vault_base_hint` into a clean
/// vault-relative path for server/mobile sync, preserving already-relative paths.
pub fn normalize_vault_relative_path(raw: &str, vault_base_hint: Option<&Path>) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let expanded = expand_user_path(trimmed);
    if expanded.is_absolute() {
        if let Some(base) = vault_base_hint {
            if let Ok(rel) = expanded.strip_prefix(base) {
                let rel_str = rel.to_string_lossy().replace('\\', "/");
                if !rel_str.is_empty() {
                    return rel_str;
                }
            }
        }
        return trimmed.to_string();
    }
    trimmed
        .trim_start_matches("./")
        .trim_start_matches(".\\")
        .replace('\\', "/")
}

/// Resolves an output file path with date placeholders and optional relative
/// vault root fallback when running locally on desktop.
pub fn resolve_output_file_path(
    file_path: &str,
    vault_base_hint: Option<&Path>,
    now: chrono::DateTime<Local>,
) -> Result<PathBuf, String> {
    let expanded_tokens = expand_date_tokens_at(file_path.trim(), now);
    if expanded_tokens.is_empty() {
        return Err("Output file path is not configured".to_string());
    }
    let user_path = expand_user_path(&expanded_tokens);
    if user_path.is_absolute() {
        return Ok(user_path);
    }
    if let Some(base) = vault_base_hint {
        return Ok(base.join(user_path));
    }
    if let Some(home) = home_dir() {
        return Ok(home.join("Documents").join("DigitalSelf").join(user_path));
    }
    Ok(user_path)
}

/// Percent-encodes UTF-8 strings for URL query/parameter substitution.
fn percent_encode_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len() * 2);
    for byte in input.as_bytes() {
        match *byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*byte as char)
            }
            _ => out.push_str(&format!("%{:02X}", byte)),
        }
    }
    out
}

/// Validates and renders an app URL template (e.g. `things:///add?title={{text}}`
/// or `https://hooks.example.com/...`) with URL-encoded placeholders.
pub fn render_app_url_template(
    url_template: &str,
    text: &str,
    raw_text: &str,
) -> Result<(String, String), String> {
    let template = url_template.trim();
    if template.is_empty() {
        return Err("App URL template is empty".to_string());
    }
    let Some((raw_scheme, _)) = template.split_once(':') else {
        return Err(
            "App URL template must start with a URL scheme (e.g. things:// or https://)"
                .to_string(),
        );
    };
    let scheme = raw_scheme.trim().to_ascii_lowercase();
    if scheme.is_empty()
        || !scheme
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-'))
    {
        return Err("Invalid URL scheme".to_string());
    }
    if BLOCKED_URL_SCHEMES.contains(&scheme.as_str()) {
        return Err(format!("Blocked URL scheme: {}", scheme));
    }

    let now = Local::now();
    let clean_text = text.trim();
    let clean_raw = if raw_text.trim().is_empty() {
        clean_text
    } else {
        raw_text.trim()
    };

    let enc_text = percent_encode_component(clean_text);
    let enc_raw = percent_encode_component(clean_raw);
    let enc_date = percent_encode_component(&now.format("%Y-%m-%d").to_string());
    let enc_time = percent_encode_component(&now.format("%H:%M").to_string());
    let enc_time_sec = percent_encode_component(&now.format("%H:%M:%S").to_string());
    let enc_dt = percent_encode_component(&now.format("%Y-%m-%d %H:%M").to_string());

    let mut rendered = template
        .replace("{{text}}", &enc_text)
        .replace("${output}", &enc_text)
        .replace("{{raw_text}}", &enc_raw)
        .replace("{{YYYY-MM-DD HH:mm}}", &enc_dt)
        .replace("{{datetime}}", &enc_dt)
        .replace("{{YYYY-MM-DD}}", &enc_date)
        .replace("{{date}}", &enc_date)
        .replace("{{HH:mm:ss}}", &enc_time_sec)
        .replace("{{HH:mm}}", &enc_time)
        .replace("{{time}}", &enc_time);

    if !template.contains("{{text}}")
        && !template.contains("${output}")
        && !template.starts_with("http://")
        && !template.starts_with("https://")
        && !clean_text.is_empty()
    {
        let sep = if rendered.contains('?') {
            "&text="
        } else {
            "?text="
        };
        rendered.push_str(sep);
        rendered.push_str(&enc_text);
    }

    Ok((rendered, scheme))
}

/// Appends the formatted entry cleanly to the end of `file_path`, creating the
/// file (and any missing parent directories) if needed.
pub fn append_text_to_file_with_base(
    file_path: &str,
    vault_base_hint: Option<&Path>,
    line_template: &str,
    text: &str,
) -> Result<PathBuf, String> {
    let trimmed_text = text.trim();
    if trimmed_text.is_empty() {
        return Err("Nothing to append".to_string());
    }

    let now = Local::now();
    let resolved_path = resolve_output_file_path(file_path, vault_base_hint, now)?;
    if let Some(parent) = resolved_path.parent() {
        if !parent.as_os_str().is_empty() && !parent.exists() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create directory '{}': {}", parent.display(), e))?;
        }
    }

    let entry = format_append_entry_at(line_template, trimmed_text, now);

    // Check whether the existing file ends with a newline so we never glue
    // our line onto the end of the previous line.
    let needs_leading_newline = match File::open(&resolved_path) {
        Ok(mut f) => {
            let len = f.metadata().map(|m| m.len()).unwrap_or(0);
            if len == 0 {
                false
            } else {
                let mut last = [0u8; 1];
                f.seek(SeekFrom::End(-1))
                    .and_then(|_| f.read_exact(&mut last))
                    .map(|_| last[0] != b'\n')
                    .unwrap_or(false)
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
        Err(e) => {
            return Err(format!(
                "Failed to inspect '{}': {}",
                resolved_path.display(),
                e
            ));
        }
    };

    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&resolved_path)
        .map_err(|e| format!("Failed to open '{}': {}", resolved_path.display(), e))?;

    if needs_leading_newline {
        file.write_all(b"\n")
            .map_err(|e| format!("Failed to write '{}': {}", resolved_path.display(), e))?;
    }
    file.write_all(entry.as_bytes())
        .and_then(|_| file.write_all(b"\n"))
        .and_then(|_| file.sync_data())
        .map_err(|e| format!("Failed to write '{}': {}", resolved_path.display(), e))?;

    Ok(resolved_path)
}

pub fn append_text_to_file(
    file_path: &str,
    line_template: &str,
    text: &str,
) -> Result<PathBuf, String> {
    append_text_to_file_with_base(file_path, None, line_template, text)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    #[test]
    fn formats_default_template_with_timestamp_and_multiline_indent() {
        let dt = Local.with_ymd_and_hms(2026, 12, 18, 2, 5, 9).unwrap();
        let out = format_append_entry_at("- {{YYYY-MM-DD HH:mm}} {{text}}", "첫 줄\n둘째 줄", dt);
        assert_eq!(out, "- 2026-12-18 02:05 첫 줄\n  둘째 줄");
    }

    #[test]
    fn appends_cleanly_with_and_without_trailing_newline() {
        let dir = std::env::temp_dir().join(format!(
            "handy_file_output_test_{}",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let target = dir.join("nested").join("01_Inbox.md");

        fs::create_dir_all(target.parent().unwrap()).unwrap();
        fs::write(&target, "# Inbox\n- existing item").unwrap();

        let path_str = target.to_string_lossy().to_string();
        append_text_to_file(&path_str, "- {{text}}", "first captured note").unwrap();
        append_text_to_file(&path_str, "- {{text}}", "second captured note").unwrap();

        let contents = fs::read_to_string(&target).unwrap();
        assert_eq!(
            contents,
            "# Inbox\n- existing item\n- first captured note\n- second captured note\n"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn empty_file_path_returns_error() {
        let err = append_text_to_file("   ", "- {{text}}", "hello").unwrap_err();
        assert!(err.contains("not configured"));
    }

    #[test]
    fn normalizes_and_resolves_vault_relative_paths_with_date_tokens() {
        let vault = Path::new("/tmp/obsidian/Project");
        assert_eq!(
            normalize_vault_relative_path(
                "/tmp/obsidian/Project/Daily/{{YYYY-MM-DD}}.md",
                Some(vault)
            ),
            "Daily/{{YYYY-MM-DD}}.md"
        );
        assert_eq!(
            normalize_vault_relative_path("./Meetings/note.md", Some(vault)),
            "Meetings/note.md"
        );
        let dt = Local.with_ymd_and_hms(2026, 12, 18, 13, 30, 0).unwrap();
        let resolved =
            resolve_output_file_path("Daily/{{YYYY-MM-DD}}.md", Some(vault), dt).unwrap();
        assert_eq!(
            resolved,
            PathBuf::from("/tmp/obsidian/Project/Daily/2026-12-18.md")
        );
    }

    #[test]
    fn renders_app_url_template_and_blocks_unsafe_schemes() {
        let (url, scheme) =
            render_app_url_template("things:///add?title={{text}}", "장보기 & 우유", "raw")
                .unwrap();
        assert_eq!(scheme, "things");
        assert_eq!(
            url,
            "things:///add?title=%EC%9E%A5%EB%B3%B4%EA%B8%B0%20%26%20%EC%9A%B0%EC%9C%A0"
        );
        let blocked =
            render_app_url_template("file:///etc/passwd?q={{text}}", "hi", "hi").unwrap_err();
        assert!(blocked.contains("Blocked URL scheme"));
    }
}
