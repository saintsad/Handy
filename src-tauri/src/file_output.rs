use chrono::Local;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::PathBuf;

use crate::settings::default_append_line_template;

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

/// Appends the formatted entry cleanly to the end of `file_path`, creating the
/// file (and any missing parent directories) if needed.
pub fn append_text_to_file(
    file_path: &str,
    line_template: &str,
    text: &str,
) -> Result<PathBuf, String> {
    let trimmed_path = file_path.trim();
    if trimmed_path.is_empty() {
        return Err("Output file path is not configured".to_string());
    }

    let trimmed_text = text.trim();
    if trimmed_text.is_empty() {
        return Err("Nothing to append".to_string());
    }

    let resolved_path = expand_user_path(trimmed_path);
    if let Some(parent) = resolved_path.parent() {
        if !parent.as_os_str().is_empty() && !parent.exists() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create directory '{}': {}", parent.display(), e))?;
        }
    }

    let entry = format_append_entry(line_template, trimmed_text);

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
}
