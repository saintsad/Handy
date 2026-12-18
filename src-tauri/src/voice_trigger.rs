use crate::settings::LLMPrompt;

#[derive(Debug, Clone, PartialEq)]
pub struct VoiceTriggerMatch<'a> {
    pub prompt: &'a LLMPrompt,
    pub matched_wake_word: String,
    pub matched_trigger: String,
    pub cleaned_text: String,
}

#[derive(Clone, Copy)]
struct TriggerCandidate<'a> {
    prompt: &'a LLMPrompt,
    raw_trigger: &'a str,
    normalized_len: usize,
}

fn is_separator_char(c: char) -> bool {
    c.is_whitespace()
        || matches!(
            c,
            ',' | '.'
                | ':'
                | ';'
                | '!'
                | '?'
                | '~'
                | '-'
                | '·'
                | '—'
                | '"'
                | '\''
                | '“'
                | '”'
                | '‘'
                | '’'
        )
}

fn is_boundary_trim_char(c: char) -> bool {
    c.is_whitespace() || matches!(c, ',' | ':' | ';' | '-' | '·' | '—')
}

fn normalized_chars(s: &str) -> Vec<char> {
    s.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(|c| c.to_lowercase())
        .collect()
}

fn skip_separators_forward(s: &str, start: usize) -> usize {
    for (offset, ch) in s[start..].char_indices() {
        if !is_separator_char(ch) {
            return start + offset;
        }
    }
    s.len()
}

fn skip_separators_backward(s: &str, idx: usize) -> usize {
    for (offset, ch) in s[..idx].char_indices().rev() {
        if !is_separator_char(ch) {
            return offset + ch.len_utf8();
        }
    }
    0
}

fn strip_ko_particle_forward(rest: &str) -> Option<usize> {
    for particle in ["으로", "로", "에"] {
        if let Some(after) = rest.strip_prefix(particle) {
            if after.chars().next().is_none_or(|c| !c.is_alphanumeric()) {
                return Some(particle.len());
            }
        }
    }
    None
}

fn strip_ko_particle_backward(prefix: &str) -> Option<usize> {
    for particle in ["으로", "로", "에"] {
        if let Some(before) = prefix.strip_suffix(particle) {
            if before
                .chars()
                .next_back()
                .is_some_and(|c| c.is_alphanumeric())
            {
                return Some(before.len());
            }
        }
    }
    None
}

/// Matches `pattern` at the start of `slice`, allowing whitespace inside the
/// spoken transcript (e.g. `"자 비스"` for `"자비스"`) and enforcing a non-alphanumeric
/// boundary at the end. Returns the byte length consumed from `slice`.
fn match_prefix_pattern(slice: &str, pattern: &str, allow_ko_particle: bool) -> Option<usize> {
    let target = normalized_chars(pattern);
    if target.is_empty() {
        return None;
    }

    let mut target_idx = 0usize;
    let mut end_byte = 0usize;

    for (byte_idx, ch) in slice.char_indices() {
        if target_idx == 0 && ch.is_whitespace() {
            return None;
        }
        if ch.is_whitespace() {
            continue;
        }
        if !ch.is_alphanumeric() {
            return None;
        }
        for lc in ch.to_lowercase() {
            if target.get(target_idx) != Some(&lc) {
                return None;
            }
            target_idx += 1;
        }
        if target_idx == target.len() {
            end_byte = byte_idx + ch.len_utf8();
            break;
        }
    }

    if target_idx != target.len() {
        return None;
    }

    let rest = &slice[end_byte..];
    match rest.chars().next() {
        None => Some(end_byte),
        Some(next_ch) if !next_ch.is_alphanumeric() => Some(end_byte),
        Some(_) if allow_ko_particle => {
            strip_ko_particle_forward(rest).map(|extra| end_byte + extra)
        }
        Some(_) => None,
    }
}

/// Symmetric reverse matcher at the end of `slice`. Returns the starting byte
/// index of the matched pattern inside `slice`.
fn match_suffix_pattern(slice: &str, pattern: &str, allow_ko_particle: bool) -> Option<usize> {
    if let Some(start) = match_suffix_exact(slice, pattern) {
        return Some(start);
    }
    if allow_ko_particle {
        if let Some(trimmed_end) = strip_ko_particle_backward(slice) {
            return match_suffix_exact(&slice[..trimmed_end], pattern);
        }
    }
    None
}

fn match_suffix_exact(slice: &str, pattern: &str) -> Option<usize> {
    let target = normalized_chars(pattern);
    if target.is_empty() {
        return None;
    }

    let mut target_idx = target.len();
    let mut start_byte = slice.len();

    for (byte_idx, ch) in slice.char_indices().rev() {
        if target_idx == target.len() && ch.is_whitespace() {
            return None;
        }
        if ch.is_whitespace() {
            continue;
        }
        if !ch.is_alphanumeric() {
            return None;
        }
        let lower_chars: Vec<char> = ch.to_lowercase().collect();
        for lc in lower_chars.into_iter().rev() {
            if target_idx == 0 || target[target_idx - 1] != lc {
                return None;
            }
            target_idx -= 1;
        }
        if target_idx == 0 {
            start_byte = byte_idx;
            break;
        }
    }

    if target_idx != 0 {
        return None;
    }

    match slice[..start_byte].chars().next_back() {
        None => Some(start_byte),
        Some(prev_ch) if !prev_ch.is_alphanumeric() => Some(start_byte),
        Some(_) => None,
    }
}

fn has_meaningful_body(text: &str) -> bool {
    text.chars().any(char::is_alphanumeric)
}

fn build_sorted_triggers<'a>(prompts: &'a [LLMPrompt]) -> Vec<TriggerCandidate<'a>> {
    let mut candidates = Vec::new();
    for prompt in prompts {
        for trigger in &prompt.voice_triggers {
            let trimmed = trigger.trim();
            let norm_len = normalized_chars(trimmed).len();
            if norm_len > 0 {
                candidates.push(TriggerCandidate {
                    prompt,
                    raw_trigger: trimmed,
                    normalized_len: norm_len,
                });
            }
        }
    }
    // Longest match wins so e.g. "인박스로 저장" beats "인박스".
    candidates.sort_by(|a, b| {
        b.normalized_len
            .cmp(&a.normalized_len)
            .then_with(|| b.raw_trigger.len().cmp(&a.raw_trigger.len()))
    });
    candidates
}

fn sorted_wake_words(wake_words: &[String]) -> Vec<&str> {
    let mut words: Vec<&str> = wake_words
        .iter()
        .map(|w| w.trim())
        .filter(|w| !normalized_chars(w).is_empty())
        .collect();
    words.sort_by(|a, b| {
        normalized_chars(b)
            .len()
            .cmp(&normalized_chars(a).len())
            .then_with(|| b.len().cmp(&a.len()))
    });
    words
}

/// Parses a leading or trailing `<wake_word> + <trigger>` (or trailing
/// `<trigger> + <wake_word>`) command from transcribed text.
///
/// Only matches at the very start or very end of the transcript so occurrences
/// in the middle of normal dictation never trigger accidentally.
pub fn parse_voice_trigger<'a>(
    text: &str,
    wake_words: &[String],
    prompts: &'a [LLMPrompt],
) -> Option<VoiceTriggerMatch<'a>> {
    parse_voice_trigger_with_options(text, wake_words, prompts, false)
}

/// Like [`parse_voice_trigger`], optionally allowing command-only utterances
/// with an empty body (used when selected text supplies the target input).
pub fn parse_voice_trigger_with_options<'a>(
    text: &str,
    wake_words: &[String],
    prompts: &'a [LLMPrompt],
    allow_empty_body: bool,
) -> Option<VoiceTriggerMatch<'a>> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }

    let wake_list = sorted_wake_words(wake_words);
    if wake_list.is_empty() {
        return None;
    }

    let triggers = build_sorted_triggers(prompts);
    if triggers.is_empty() {
        return None;
    }

    // 1. Prefix: <wake_word> <sep> <trigger> <sep> <body>
    for wake in &wake_list {
        if let Some(wake_len) = match_prefix_pattern(trimmed, wake, false) {
            let after_wake = skip_separators_forward(trimmed, wake_len);
            if after_wake == wake_len && !trimmed[wake_len..].is_empty() {
                continue;
            }
            let trigger_slice = &trimmed[after_wake..];
            for cand in &triggers {
                if let Some(trig_len) = match_prefix_pattern(trigger_slice, cand.raw_trigger, true)
                {
                    let body_raw_start = after_wake + trig_len;
                    // Must have a separator (or end) between trigger and body.
                    if body_raw_start < trimmed.len()
                        && trimmed[body_raw_start..]
                            .chars()
                            .next()
                            .is_some_and(char::is_alphanumeric)
                    {
                        continue;
                    }
                    let body_start = skip_separators_forward(trimmed, body_raw_start);
                    let cleaned = trimmed[body_start..]
                        .trim_start_matches(is_boundary_trim_char)
                        .trim();
                    if allow_empty_body || has_meaningful_body(cleaned) {
                        return Some(VoiceTriggerMatch {
                            prompt: cand.prompt,
                            matched_wake_word: (*wake).to_string(),
                            matched_trigger: cand.raw_trigger.to_string(),
                            cleaned_text: cleaned.to_string(),
                        });
                    }
                }
            }
        }
    }

    // 2. Suffix: ignore trailing punctuation/whitespace before inspecting the tail.
    let tail_end = skip_separators_backward(trimmed, trimmed.len());
    if tail_end == 0 {
        return None;
    }
    let tail_slice = &trimmed[..tail_end];

    // 2a. Suffix order A: <body> <sep> <wake_word> <sep> <trigger>
    for cand in &triggers {
        if let Some(trig_start) = match_suffix_pattern(tail_slice, cand.raw_trigger, true) {
            let before_trig = skip_separators_backward(tail_slice, trig_start);
            if before_trig == 0 || before_trig == trig_start {
                continue;
            }
            let wake_slice = &tail_slice[..before_trig];
            for wake in &wake_list {
                if let Some(wake_start) = match_suffix_pattern(wake_slice, wake, false) {
                    let cleaned = tail_slice[..wake_start]
                        .trim_end_matches(is_boundary_trim_char)
                        .trim();
                    if allow_empty_body || has_meaningful_body(cleaned) {
                        return Some(VoiceTriggerMatch {
                            prompt: cand.prompt,
                            matched_wake_word: (*wake).to_string(),
                            matched_trigger: cand.raw_trigger.to_string(),
                            cleaned_text: cleaned.to_string(),
                        });
                    }
                }
            }
        }
    }

    // 2b. Suffix order B: <body> <sep> <trigger> <sep> <wake_word>
    for wake in &wake_list {
        if let Some(wake_start) = match_suffix_pattern(tail_slice, wake, false) {
            let before_wake = skip_separators_backward(tail_slice, wake_start);
            if before_wake == 0 || before_wake == wake_start {
                continue;
            }
            let trig_slice = &tail_slice[..before_wake];
            for cand in &triggers {
                if let Some(trig_start) = match_suffix_pattern(trig_slice, cand.raw_trigger, true) {
                    let cleaned = tail_slice[..trig_start]
                        .trim_end_matches(is_boundary_trim_char)
                        .trim();
                    if allow_empty_body || has_meaningful_body(cleaned) {
                        return Some(VoiceTriggerMatch {
                            prompt: cand.prompt,
                            matched_wake_word: (*wake).to_string(),
                            matched_trigger: cand.raw_trigger.to_string(),
                            cleaned_text: cleaned.to_string(),
                        });
                    }
                }
            }
        }
    }

    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::settings::{default_append_line_template, PostProcessOutputTarget};

    fn make_prompt(id: &str, triggers: &[&str]) -> LLMPrompt {
        LLMPrompt {
            id: id.to_string(),
            name: id.to_string(),
            prompt: String::new(),
            voice_triggers: triggers.iter().map(|s| s.to_string()).collect(),
            use_llm: true,
            output_target: PostProcessOutputTarget::Paste,
            output_file_path: String::new(),
            append_line_template: default_append_line_template(),
            app_url_template: String::new(),
        }
    }

    fn wake_words() -> Vec<String> {
        vec!["자비스".to_string(), "Jarvis".to_string()]
    }

    #[test]
    fn matches_prefix_with_punctuation_and_spaces() {
        let prompts = vec![make_prompt(
            "inbox",
            &["인박스", "인박스로 저장", "생각 저장"],
        )];
        let res = parse_voice_trigger(
            "자비스, 인박스로 저장: 내일 오전 10시에 치과 예약하기.",
            &wake_words(),
            &prompts,
        )
        .expect("should match prefix");

        assert_eq!(res.prompt.id, "inbox");
        assert_eq!(res.matched_trigger, "인박스로 저장");
        assert_eq!(res.cleaned_text, "내일 오전 10시에 치과 예약하기.");
    }

    #[test]
    fn matches_prefix_with_split_wake_word_and_ko_particle() {
        let prompts = vec![make_prompt("inbox", &["인박스"])];
        let res = parse_voice_trigger(
            "자 비스 인박스로, 홈서버 도커 설정 정리",
            &wake_words(),
            &prompts,
        )
        .expect("should match normalized wake word and particle");

        assert_eq!(res.prompt.id, "inbox");
        assert_eq!(res.cleaned_text, "홈서버 도커 설정 정리");
    }

    #[test]
    fn matches_suffix_wake_then_trigger() {
        let prompts = vec![make_prompt("en", &["영어로", "영작"])];
        let res = parse_voice_trigger(
            "오늘 회의는 내일 오후 3시로 미룹시다, 자비스 영어로.",
            &wake_words(),
            &prompts,
        )
        .expect("should match suffix wake+trigger");

        assert_eq!(res.prompt.id, "en");
        assert_eq!(res.cleaned_text, "오늘 회의는 내일 오후 3시로 미룹시다");
    }

    #[test]
    fn matches_suffix_trigger_then_wake_and_preserves_question_mark() {
        let prompts = vec![make_prompt("inbox", &["인박스", "인박스로 저장"])];
        let res = parse_voice_trigger(
            "지금 이 아이디어 괜찮은가? 인박스로 저장 자비스!",
            &wake_words(),
            &prompts,
        )
        .expect("should match suffix trigger+wake");

        assert_eq!(res.prompt.id, "inbox");
        assert_eq!(res.matched_trigger, "인박스로 저장");
        assert_eq!(res.cleaned_text, "지금 이 아이디어 괜찮은가?");
    }

    #[test]
    fn matches_english_wake_word_case_insensitive() {
        let prompts = vec![make_prompt("inbox", &["inbox"])];
        let res = parse_voice_trigger("jarvis, inbox: buy coffee beans", &wake_words(), &prompts)
            .expect("should match English wake word");

        assert_eq!(res.prompt.id, "inbox");
        assert_eq!(res.cleaned_text, "buy coffee beans");
    }

    #[test]
    fn ignores_trigger_or_wake_in_middle_or_alone() {
        let prompts = vec![make_prompt("inbox", &["인박스", "인박스로 저장"])];

        assert!(parse_voice_trigger(
            "오늘 자비스 인박스 기능을 구현해서 테스트했다.",
            &wake_words(),
            &prompts
        )
        .is_none());

        assert!(parse_voice_trigger(
            "내일 인박스 확인해서 답변 보내드릴게요.",
            &wake_words(),
            &prompts
        )
        .is_none());

        assert!(
            parse_voice_trigger("자비스 오늘 날씨가 꽤 춥네요.", &wake_words(), &prompts).is_none()
        );

        assert!(parse_voice_trigger(
            "자비스가 인박스 기능을 만들었어요.",
            &wake_words(),
            &prompts
        )
        .is_none());
    }

    #[test]
    fn ignores_trigger_when_body_becomes_empty() {
        let prompts = vec![make_prompt("inbox", &["인박스"])];
        assert!(parse_voice_trigger("자비스, 인박스.", &wake_words(), &prompts).is_none());
        assert!(parse_voice_trigger("인박스 자비스", &wake_words(), &prompts).is_none());
    }

    #[test]
    fn allows_empty_body_for_selected_text_commands() {
        let prompts = vec![
            make_prompt("inbox", &["인박스", "인박스로 저장"]),
            make_prompt("en", &["영어로"]),
        ];

        let m1 = parse_voice_trigger_with_options(
            "자비스, 인박스로 저장!",
            &wake_words(),
            &prompts,
            true,
        )
        .expect("should match wake+trigger command-only");
        assert_eq!(m1.prompt.id, "inbox");
        assert_eq!(m1.cleaned_text, "");

        let m2 = parse_voice_trigger_with_options("영어로 자비스.", &wake_words(), &prompts, true)
            .expect("should match trigger+wake command-only");
        assert_eq!(m2.prompt.id, "en");
        assert_eq!(m2.cleaned_text, "");

        // Still requires a registered trigger even when empty body is allowed.
        assert!(
            parse_voice_trigger_with_options("자비스, 안녕", &wake_words(), &prompts, true)
                .is_none()
        );
    }
}
