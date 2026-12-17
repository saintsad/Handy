use std::cmp::Ordering;

/// Hangul syllable block boundaries in Unicode.
const HANGUL_BASE: u32 = 0xAC00;
const HANGUL_END: u32 = 0xD7A3;
const JUNGSEONG_COUNT: u32 = 21;
const JONGSEONG_COUNT: u32 = 28;

const CHOSEONG: [char; 19] = [
    'ㄱ', 'ㄲ', 'ㄴ', 'ㄷ', 'ㄸ', 'ㄹ', 'ㅁ', 'ㅂ', 'ㅃ', 'ㅅ', 'ㅆ', 'ㅇ', 'ㅈ', 'ㅉ', 'ㅊ', 'ㅋ',
    'ㅌ', 'ㅍ', 'ㅎ',
];

const JUNGSEONG: [char; 21] = [
    'ㅏ', 'ㅐ', 'ㅑ', 'ㅒ', 'ㅓ', 'ㅔ', 'ㅕ', 'ㅖ', 'ㅗ', 'ㅘ', 'ㅙ', 'ㅚ', 'ㅛ', 'ㅜ', 'ㅝ', 'ㅞ',
    'ㅟ', 'ㅠ', 'ㅡ', 'ㅢ', 'ㅣ',
];

const JONGSEONG: [Option<char>; 28] = [
    None,
    Some('ㄱ'),
    Some('ㄲ'),
    Some('ㄳ'),
    Some('ㄴ'),
    Some('ㄵ'),
    Some('ㄶ'),
    Some('ㄷ'),
    Some('ㄹ'),
    Some('ㄺ'),
    Some('ㄻ'),
    Some('ㄼ'),
    Some('ㄽ'),
    Some('ㄾ'),
    Some('ㄿ'),
    Some('ㅀ'),
    Some('ㅁ'),
    Some('ㅂ'),
    Some('ㅄ'),
    Some('ㅅ'),
    Some('ㅆ'),
    Some('ㅇ'),
    Some('ㅈ'),
    Some('ㅊ'),
    Some('ㅋ'),
    Some('ㅌ'),
    Some('ㅍ'),
    Some('ㅎ'),
];

/// Common Korean particles (조사) and copula endings that commonly attach directly
/// to nouns/foreign words without whitespace. Ordered longest-first at match time.
const KOREAN_PARTICLES: &[&str] = &[
    "에서부터",
    "으로부터",
    "에서",
    "에게서",
    "한테서",
    "으로서",
    "으로써",
    "까지는",
    "까지도",
    "부터는",
    "에서도",
    "에서는",
    "으로는",
    "으로도",
    "이라고",
    "이라는",
    "이라면",
    "이라도",
    "이나마",
    "이든지",
    "입니다",
    "입니까",
    "이에요",
    "이었",
    "였어요",
    "에게는",
    "에게도",
    "한테는",
    "한테도",
    "처럼",
    "같이",
    "보다",
    "까지",
    "부터",
    "마저",
    "조차",
    "밖에",
    "대로",
    "만큼",
    "으로",
    "에게",
    "한테",
    "이랑",
    "하고",
    "라고",
    "라는",
    "라면",
    "라도",
    "이나",
    "거나",
    "든지",
    "이다",
    "이고",
    "이며",
    "예요",
    "인데",
    "가",
    "이",
    "은",
    "는",
    "을",
    "를",
    "의",
    "에",
    "로",
    "와",
    "과",
    "랑",
    "도",
    "만",
    "야",
    "아",
    "여",
    "나",
    "며",
    "고",
];

#[inline]
pub fn is_hangul_syllable(c: char) -> bool {
    let code = c as u32;
    (HANGUL_BASE..=HANGUL_END).contains(&code)
}

pub fn contains_hangul(s: &str) -> bool {
    s.chars().any(is_hangul_syllable)
}

/// Decomposes a string into normalized Jamo + ASCII alphanumeric units.
/// Whitespace and punctuation are stripped so split syllables/words compare uniformly.
pub fn decompose_to_jamo_units(input: &str) -> Vec<char> {
    let mut units = Vec::with_capacity(input.chars().count() * 3);
    for c in input.chars() {
        if is_hangul_syllable(c) {
            let offset = (c as u32) - HANGUL_BASE;
            let cho = (offset / (JUNGSEONG_COUNT * JONGSEONG_COUNT)) as usize;
            let jung = ((offset % (JUNGSEONG_COUNT * JONGSEONG_COUNT)) / JONGSEONG_COUNT) as usize;
            let jong = (offset % JONGSEONG_COUNT) as usize;

            units.push(CHOSEONG[cho]);
            push_expanded_jungseong(&mut units, JUNGSEONG[jung]);
            if let Some(coda) = JONGSEONG[jong] {
                push_expanded_jongseong(&mut units, coda);
            }
        } else if c.is_alphanumeric() {
            for lc in c.to_lowercase() {
                units.push(lc);
            }
        }
    }
    units
}

fn push_expanded_jungseong(out: &mut Vec<char>, vowel: char) {
    match vowel {
        'ㅘ' => out.extend(['ㅗ', 'ㅏ']),
        'ㅙ' => out.extend(['ㅗ', 'ㅐ']),
        'ㅚ' => out.extend(['ㅗ', 'ㅣ']),
        'ㅝ' => out.extend(['ㅜ', 'ㅓ']),
        'ㅞ' => out.extend(['ㅜ', 'ㅔ']),
        'ㅟ' => out.extend(['ㅜ', 'ㅣ']),
        'ㅢ' => out.extend(['ㅡ', 'ㅣ']),
        _ => out.push(vowel),
    }
}

fn push_expanded_jongseong(out: &mut Vec<char>, coda: char) {
    match coda {
        'ㄳ' => out.extend(['ㄱ', 'ㅅ']),
        'ㄵ' => out.extend(['ㄴ', 'ㅈ']),
        'ㄶ' => out.extend(['ㄴ', 'ㅎ']),
        'ㄺ' => out.extend(['ㄹ', 'ㄱ']),
        'ㄻ' => out.extend(['ㄹ', 'ㅁ']),
        'ㄼ' => out.extend(['ㄹ', 'ㅂ']),
        'ㄽ' => out.extend(['ㄹ', 'ㅅ']),
        'ㄾ' => out.extend(['ㄹ', 'ㅌ']),
        'ㄿ' => out.extend(['ㄹ', 'ㅍ']),
        'ㅀ' => out.extend(['ㄹ', 'ㅎ']),
        'ㅄ' => out.extend(['ㅂ', 'ㅅ']),
        _ => out.push(coda),
    }
}

/// Substitution cost between two normalized Jamo/alphanumeric units.
/// Phonetically close Korean vowels/consonants cost 0.45 instead of 1.0.
fn jamo_sub_cost(a: char, b: char) -> f64 {
    if a == b {
        return 0.0;
    }
    let (x, y) = if a <= b { (a, b) } else { (b, a) };
    let confusable = matches!(
        (x, y),
        // Vowels commonly confused by ASR in Korean
        ('ㅗ', 'ㅜ')
            | ('ㅐ', 'ㅔ')
            | ('ㅓ', 'ㅗ')
            | ('ㅏ', 'ㅓ')
            | ('ㅑ', 'ㅕ')
            | ('ㅛ', 'ㅠ')
            | ('ㅒ', 'ㅖ')
            | ('ㅡ', 'ㅣ')
            | ('ㅡ', 'ㅓ')
            // Consonants (lenis / aspirated / fortis & nasals/liquids)
            | ('ㄱ', 'ㅋ')
            | ('ㄱ', 'ㄲ')
            | ('ㄲ', 'ㅋ')
            | ('ㄷ', 'ㅌ')
            | ('ㄷ', 'ㄸ')
            | ('ㄸ', 'ㅌ')
            | ('ㅂ', 'ㅍ')
            | ('ㅂ', 'ㅃ')
            | ('ㅃ', 'ㅍ')
            | ('ㅈ', 'ㅊ')
            | ('ㅈ', 'ㅉ')
            | ('ㅉ', 'ㅊ')
            | ('ㅅ', 'ㅆ')
            | ('ㅁ', 'ㄴ')
            | ('ㄴ', 'ㄹ')
            | ('ㅇ', 'ㅎ')
    );
    if confusable {
        0.45
    } else {
        1.0
    }
}

/// Normalized weighted Jamo edit distance in [0.0, 1.0].
pub fn jamo_normalized_distance(a: &[char], b: &[char]) -> f64 {
    if a.is_empty() && b.is_empty() {
        return 0.0;
    }
    let max_len = a.len().max(b.len()) as f64;
    if a.is_empty() || b.is_empty() {
        return 1.0;
    }

    let mut prev: Vec<f64> = (0..=b.len()).map(|j| j as f64).collect();
    let mut curr = vec![0.0; b.len() + 1];

    for (i, &ca) in a.iter().enumerate() {
        curr[0] = (i + 1) as f64;
        for (j, &cb) in b.iter().enumerate() {
            let del = prev[j + 1] + 1.0;
            let ins = curr[j] + 1.0;
            let sub = prev[j] + jamo_sub_cost(ca, cb);
            curr[j + 1] = del.min(ins).min(sub);
        }
        std::mem::swap(&mut prev, &mut curr);
    }

    prev[b.len()] / max_len
}

/// Splits a trailing Korean particle from `token` if the stem before it is non-empty.
/// Returns `(stem, particle_suffix)`.
pub fn split_korean_particle(token: &str) -> (&str, &str) {
    let mut best: Option<(&str, &str)> = None;
    for particle in KOREAN_PARTICLES {
        if let Some(stem) = token.strip_suffix(particle) {
            if !stem.is_empty() && stem.chars().any(char::is_alphanumeric) {
                let candidate = (stem, &token[stem.len()..]);
                match best {
                    None => best = Some(candidate),
                    Some((_, prev_p)) if particle.len() > prev_p.len() => best = Some(candidate),
                    _ => {}
                }
            }
        }
    }
    best.unwrap_or((token, ""))
}

/// Checks whether the character immediately following an exact match is a valid boundary:
/// end-of-string, non-alphanumeric, or (for multi-char Hangul/mixed terms) the start of a
/// recognized Korean particle.
fn has_valid_match_end(rest: &str, rule_has_hangul: bool, rule_char_count: usize) -> bool {
    let Some(next_char) = rest.chars().next() else {
        return true;
    };
    if !next_char.is_alphanumeric() {
        return true;
    }
    if rule_has_hangul && rule_char_count >= 2 && is_hangul_syllable(next_char) {
        // Accept when the remainder up to the next non-alphanumeric char is a known particle.
        let tail_end = rest
            .char_indices()
            .find(|(_, c)| !c.is_alphanumeric())
            .map(|(idx, _)| idx)
            .unwrap_or(rest.len());
        let tail = &rest[..tail_end];
        return KOREAN_PARTICLES.contains(&tail);
    }
    false
}

/// Replaces exact boundary-aware occurrences of `wrong` with `correct` in `segment`.
/// Returns `(updated_ranges_and_strings, hit_count)` where each item is `(is_locked, text)`.
pub fn replace_exact_segmented(
    segment: &str,
    wrong: &str,
    correct: &str,
    case_sensitive: bool,
) -> (Vec<(bool, String)>, u64) {
    if wrong.is_empty() || segment.is_empty() {
        return (vec![(false, segment.to_string())], 0);
    }

    let rule_has_hangul = contains_hangul(wrong);
    let rule_char_count = wrong.chars().count();

    if case_sensitive {
        return replace_exact_case_sensitive(
            segment,
            wrong,
            correct,
            rule_has_hangul,
            rule_char_count,
        );
    }

    // Case-insensitive search using lowercase mapping only when ASCII-only or safe byte mapping.
    // To keep byte offsets exact across Unicode, walk char boundaries and compare lowercased slices.
    let wrong_lower = wrong.to_lowercase();
    let wrong_chars: Vec<char> = wrong_lower.chars().collect();
    let seg_char_indices: Vec<(usize, char)> = segment.char_indices().collect();

    if seg_char_indices.len() < wrong_chars.len() {
        return (vec![(false, segment.to_string())], 0);
    }

    let mut out: Vec<(bool, String)> = Vec::new();
    let mut hits = 0u64;
    let mut last_byte = 0usize;
    let mut ci = 0usize;

    while ci + wrong_chars.len() <= seg_char_indices.len() {
        let start_byte = seg_char_indices[ci].0;
        let end_char_idx = ci + wrong_chars.len();
        let end_byte = if end_char_idx < seg_char_indices.len() {
            seg_char_indices[end_char_idx].0
        } else {
            segment.len()
        };

        let prev_ok = ci == 0 || !seg_char_indices[ci - 1].1.is_alphanumeric();
        if prev_ok {
            let slice = &segment[start_byte..end_byte];
            if slice.to_lowercase() == wrong_lower
                && has_valid_match_end(&segment[end_byte..], rule_has_hangul, rule_char_count)
            {
                if start_byte > last_byte {
                    out.push((false, segment[last_byte..start_byte].to_string()));
                }
                out.push((true, correct.to_string()));
                if slice != correct {
                    hits += 1;
                }
                last_byte = end_byte;
                ci = end_char_idx;
                continue;
            }
        }
        ci += 1;
    }

    if hits == 0 {
        return (vec![(false, segment.to_string())], 0);
    }
    if last_byte < segment.len() {
        out.push((false, segment[last_byte..].to_string()));
    }
    (out, hits)
}

fn replace_exact_case_sensitive(
    segment: &str,
    wrong: &str,
    correct: &str,
    rule_has_hangul: bool,
    rule_char_count: usize,
) -> (Vec<(bool, String)>, u64) {
    let mut out: Vec<(bool, String)> = Vec::new();
    let mut hits = 0u64;
    let mut last_byte = 0usize;
    let mut search_from = 0usize;

    while let Some(rel_idx) = segment[search_from..].find(wrong) {
        let start = search_from + rel_idx;
        let end = start + wrong.len();
        let prev_ok = segment[..start]
            .chars()
            .next_back()
            .is_none_or(|c| !c.is_alphanumeric());

        if prev_ok && has_valid_match_end(&segment[end..], rule_has_hangul, rule_char_count) {
            if start > last_byte {
                out.push((false, segment[last_byte..start].to_string()));
            }
            out.push((true, correct.to_string()));
            if &segment[start..end] != correct {
                hits += 1;
            }
            last_byte = end;
            search_from = end;
        } else {
            let next_char_len = segment[start..].chars().next().map_or(1, char::len_utf8);
            search_from = start + next_char_len;
        }
    }

    if hits == 0 {
        return (vec![(false, segment.to_string())], 0);
    }
    if last_byte < segment.len() {
        out.push((false, segment[last_byte..].to_string()));
    }
    (out, hits)
}

/// Extracts leading/trailing non-alphanumeric punctuation from a whitespace token.
fn trim_token_punctuation(token: &str) -> (&str, &str, &str) {
    let start = token
        .char_indices()
        .find(|(_, c)| c.is_alphanumeric())
        .map(|(i, _)| i)
        .unwrap_or(token.len());
    if start == token.len() {
        return (token, "", "");
    }
    let end = token
        .char_indices()
        .rev()
        .find(|(_, c)| c.is_alphanumeric())
        .map(|(i, c)| i + c.len_utf8())
        .unwrap_or(start);
    (&token[..start], &token[start..end], &token[end..])
}

/// Minimum Jamo/alphanumeric unit count required for fuzzy matching.
/// 7 units corresponds to roughly 3 Hangul syllables (e.g. "핸디투", "클로드"),
/// preventing 1-2 syllable rules like "고정" or "오토" from corrupting unrelated
/// common Korean words such as "교정" or "오타".
pub const MIN_JAMO_FUZZY_UNITS: usize = 7;

/// Returns `true` when `term` contains Hangul and is long enough for safe
/// Jamo fuzzy matching without risking short-word collisions.
pub fn is_safe_for_jamo_fuzzy(term: &str) -> bool {
    contains_hangul(term) && decompose_to_jamo_units(term).len() >= MIN_JAMO_FUZZY_UNITS
}

/// Applies Jamo-based fuzzy matching on a raw text segment for a single `wrong -> correct` rule.
/// Checks both 1-token (with optional Korean particle split) and up to 3-token n-grams.
pub fn replace_jamo_fuzzy_segmented(
    segment: &str,
    wrong: &str,
    correct: &str,
    threshold: f64,
) -> (Vec<(bool, String)>, u64) {
    let wrong_units = decompose_to_jamo_units(wrong);
    if wrong_units.len() < MIN_JAMO_FUZZY_UNITS || segment.trim().is_empty() {
        return (vec![(false, segment.to_string())], 0);
    }

    // Collect whitespace-delimited token byte spans so original whitespace is preserved.
    let mut token_spans: Vec<(usize, usize)> = Vec::new();
    let mut in_token = false;
    let mut tok_start = 0usize;
    for (idx, c) in segment.char_indices() {
        if c.is_whitespace() {
            if in_token {
                token_spans.push((tok_start, idx));
                in_token = false;
            }
        } else if !in_token {
            tok_start = idx;
            in_token = true;
        }
    }
    if in_token {
        token_spans.push((tok_start, segment.len()));
    }
    if token_spans.is_empty() {
        return (vec![(false, segment.to_string())], 0);
    }

    let mut out: Vec<(bool, String)> = Vec::new();
    let mut hits = 0u64;
    let mut last_byte = 0usize;
    let mut i = 0usize;

    while i < token_spans.len() {
        let mut best: Option<(usize, String, f64)> = None;

        for n in (1..=3).rev() {
            if i + n > token_spans.len() {
                continue;
            }
            let span_start = token_spans[i].0;
            let span_end = token_spans[i + n - 1].1;

            // Skip n-grams separated by punctuation inside the inner tokens.
            if n > 1 {
                let inner_punct = (i..i + n - 1).any(|k| {
                    let tok = &segment[token_spans[k].0..token_spans[k].1];
                    !trim_token_punctuation(tok).2.is_empty()
                        || !trim_token_punctuation(tok).0.is_empty()
                });
                if inner_punct {
                    continue;
                }
            }

            let first_tok = &segment[token_spans[i].0..token_spans[i].1];
            let last_tok = &segment[token_spans[i + n - 1].0..token_spans[i + n - 1].1];
            let (lead_punc, _, _) = trim_token_punctuation(first_tok);
            let (_, _, trail_punc) = trim_token_punctuation(last_tok);

            let core_start = span_start + lead_punc.len();
            let core_end = span_end - trail_punc.len();
            if core_start >= core_end {
                continue;
            }
            let core = &segment[core_start..core_end];

            // Build candidate(s): full core, and (if Hangul) stem with trailing particle split.
            let (stem, particle) = split_korean_particle(core);
            let candidates: Vec<(&str, &str)> = if !particle.is_empty() {
                vec![(stem, particle), (core, "")]
            } else {
                vec![(core, "")]
            };

            let effective_threshold = if n > 1 { threshold * 0.85 } else { threshold };

            for (cand, part) in candidates {
                if cand == correct {
                    continue;
                }
                let cand_units = decompose_to_jamo_units(cand);
                if cand_units.is_empty() {
                    continue;
                }

                let len_diff = cand_units.len().abs_diff(wrong_units.len());
                let max_units = cand_units.len().max(wrong_units.len());
                if len_diff > (max_units / 4).max(1) {
                    continue;
                }

                let dist = jamo_normalized_distance(&cand_units, &wrong_units);
                if dist <= effective_threshold {
                    let replacement = format!("{lead_punc}{correct}{part}{trail_punc}");
                    let take = match &best {
                        None => true,
                        Some((_, _, best_dist)) => match dist.partial_cmp(best_dist) {
                            Some(Ordering::Less) => true,
                            _ => false,
                        },
                    };
                    if take {
                        best = Some((n, replacement, dist));
                    }
                }
            }
        }

        if let Some((n, replacement, _)) = best {
            let span_start = token_spans[i].0;
            let span_end = token_spans[i + n - 1].1;
            if span_start > last_byte {
                out.push((false, segment[last_byte..span_start].to_string()));
            }
            out.push((true, replacement));
            hits += 1;
            last_byte = span_end;
            i += n;
        } else {
            i += 1;
        }
    }

    if hits == 0 {
        return (vec![(false, segment.to_string())], 0);
    }
    if last_byte < segment.len() {
        out.push((false, segment[last_byte..].to_string()));
    }
    (out, hits)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn jamo_decomposes_hangul_and_ascii() {
        assert_eq!(
            decompose_to_jamo_units("우타"),
            vec!['ㅇ', 'ㅜ', 'ㅌ', 'ㅏ']
        );
        assert_eq!(
            decompose_to_jamo_units("오타"),
            vec!['ㅇ', 'ㅗ', 'ㅌ', 'ㅏ']
        );
        assert_eq!(
            decompose_to_jamo_units("Handy2"),
            vec!['h', 'a', 'n', 'd', 'y', '2']
        );
    }

    #[test]
    fn jamo_distance_recognizes_confusable_korean_vowels() {
        let a = decompose_to_jamo_units("우타");
        let b = decompose_to_jamo_units("오타");
        let dist = jamo_normalized_distance(&a, &b);
        assert!(dist < 0.20, "expected low distance, got {dist}");

        let c = decompose_to_jamo_units("안티그레비티");
        let d = decompose_to_jamo_units("안티그래비티");
        let dist2 = jamo_normalized_distance(&c, &d);
        assert!(dist2 < 0.10, "expected low distance, got {dist2}");
    }

    #[test]
    fn exact_replacement_preserves_korean_particles() {
        let (segs, hits) = replace_exact_segmented("오늘 우타가 너무 많네.", "우타", "오타", false);
        assert_eq!(hits, 1);
        let text: String = segs.into_iter().map(|(_, s)| s).collect();
        assert_eq!(text, "오늘 오타가 너무 많네.");
    }

    #[test]
    fn exact_replacement_does_not_corrupt_unrelated_compound_word() {
        let (segs, hits) = replace_exact_segmented("한국어 공부를 한다.", "한국", "Korea", false);
        assert_eq!(hits, 0);
        let text: String = segs.into_iter().map(|(_, s)| s).collect();
        assert_eq!(text, "한국어 공부를 한다.");

        let (segs2, hits2) = replace_exact_segmented("한국에서 왔다.", "한국", "Korea", false);
        assert_eq!(hits2, 1);
        let text2: String = segs2.into_iter().map(|(_, s)| s).collect();
        assert_eq!(text2, "Korea에서 왔다.");
    }

    #[test]
    fn jamo_fuzzy_replacement_fixes_phonetic_typo_and_keeps_particle() {
        let (segs, hits) = replace_jamo_fuzzy_segmented(
            "안티그레비티에서 실행했다.",
            "안티그래비티",
            "Antigravity",
            0.25,
        );
        assert_eq!(hits, 1);
        let text: String = segs.into_iter().map(|(_, s)| s).collect();
        assert_eq!(text, "Antigravity에서 실행했다.");
    }

    #[test]
    fn jamo_fuzzy_skips_short_two_syllable_rules_to_avoid_collisions() {
        // 2-syllable words ("고정" = 5 jamo) must not fuzzy-overwrite "교정".
        let (segs, hits) =
            replace_jamo_fuzzy_segmented("오타 교정 기능이 안 돼요", "고정", "과정", 0.22);
        assert_eq!(hits, 0);
        let text: String = segs.into_iter().map(|(_, s)| s).collect();
        assert_eq!(text, "오타 교정 기능이 안 돼요");
    }

    #[test]
    fn jamo_fuzzy_replacement_fixes_split_ngram() {
        let (segs, hits) =
            replace_jamo_fuzzy_segmented("지금 핸디 투를 쓰고 있어", "핸디투", "Handy2", 0.25);
        assert_eq!(hits, 1);
        let text: String = segs.into_iter().map(|(_, s)| s).collect();
        assert_eq!(text, "지금 Handy2를 쓰고 있어");
    }
}
