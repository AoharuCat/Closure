use aho_corasick::{AhoCorasickBuilder, MatchKind};
use napi_derive::napi;
use rayon::prelude::*;
use rustc_hash::{FxHashMap, FxHashSet};

use crate::utf16::{str_utf16_len, Utf16IndexMap};

#[napi(object)]
#[derive(Clone, Debug)]
pub struct LabeledExcerpt {
    pub label: String,
    pub text: String,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct DeconProperNounLeakHit {
    pub term: String,
    pub count: u32,
    pub sample_offsets: Vec<u32>,
    pub paragraph_ids: Vec<String>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct DeconVerbatimCopyHit {
    pub source_label: String,
    pub matched_normalized: String,
    pub matched_excerpt: String,
    pub char_count: u32,
    pub paragraph_id: String,
    pub draft_offset: u32,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct DeconFiveGramOverlapHit {
    pub source_label: String,
    pub jaccard: f64,
    pub containment: f64,
    pub shared_shingle_count: u32,
    pub sample_overlaps: Vec<String>,
    pub flagged: bool,
}

#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct DeconVerbatimOptions {
    pub min_consecutive_chars: Option<u32>,
    pub max_hits_per_source: Option<u32>,
}

#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct DeconFiveGramOptions {
    pub n: Option<u32>,
    pub jaccard_warn_threshold: Option<f64>,
    pub containment_warn_threshold: Option<f64>,
    pub min_shared_shingles: Option<u32>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct DeconPlagiarismGuardNativeInput {
    pub draft_text: String,
    pub source_proper_nouns: Option<Vec<String>>,
    pub source_excerpts: Option<Vec<LabeledExcerpt>>,
    pub allowed_terms: Option<Vec<String>>,
    pub five_gram_options: Option<DeconFiveGramOptions>,
    pub verbatim_options: Option<DeconVerbatimOptions>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct DeconPlagiarismGuardNativeReport {
    pub has_warnings: bool,
    pub non_blocking: bool,
    pub proper_noun_leaks: Vec<DeconProperNounLeakHit>,
    pub verbatim_copies: Vec<DeconVerbatimCopyHit>,
    pub five_gram_overlaps: Vec<DeconFiveGramOverlapHit>,
    pub advisory_messages: Vec<String>,
}

#[inline]
fn round4(v: f64) -> f64 {
    (v * 10_000.0).round() / 10_000.0
}

#[inline]
fn is_ascii_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn is_ascii_term(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.is_empty() || !bytes[0].is_ascii_alphanumeric() {
        return false;
    }
    let mut prev_sep = false;
    for &b in bytes {
        if b.is_ascii_alphanumeric() {
            prev_sep = false;
        } else if b == b' ' || b == b'_' || b == b'-' {
            if prev_sep {
                return false;
            }
            prev_sep = true;
        } else {
            return false;
        }
    }
    !prev_sep
}

struct ParaSlice<'a> {
    id: String,
    raw: &'a str,
    byte_start: usize,
    utf16_offset: usize,
}

fn split_paras<'a>(text: &'a str) -> Vec<ParaSlice<'a>> {
    let mut out = Vec::new();
    let bytes = text.as_bytes();
    let len = bytes.len();
    let mut byte_cursor = 0usize;
    let mut u16_cursor = 0usize;
    let mut seq = 0usize;

    while byte_cursor <= len {
        let rel_nl = memchr::memchr(b'\n', &bytes[byte_cursor..]);
        let line_end_with_cr = match rel_nl {
            Some(off) => byte_cursor + off,
            None => len,
        };
        let has_cr = line_end_with_cr > byte_cursor && bytes[line_end_with_cr - 1] == b'\r';
        let line_end = if has_cr {
            line_end_with_cr - 1
        } else {
            line_end_with_cr
        };
        let raw = &text[byte_cursor..line_end];
        if !raw.trim().is_empty() {
            seq += 1;
            out.push(ParaSlice {
                id: format!("P{seq}"),
                raw,
                byte_start: byte_cursor,
                utf16_offset: u16_cursor,
            });
        }
        u16_cursor += str_utf16_len(raw);
        if rel_nl.is_some() {
            u16_cursor += if has_cr { 2 } else { 1 };
            byte_cursor = line_end_with_cr + 1;
        } else {
            break;
        }
    }
    out
}

fn normalize_chars(text: &str) -> Vec<char> {
    let mut out = Vec::with_capacity(text.len() / 2);
    for ch in text.chars() {
        if ch.is_alphanumeric() {
            for lc in ch.to_lowercase() {
                out.push(lc);
            }
        }
    }
    out
}

#[napi]
pub fn normalize_for_five_gram_scan(text: String) -> String {
    if text.is_empty() {
        return String::new();
    }
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        if ch.is_alphanumeric() {
            for lc in ch.to_lowercase() {
                out.push(lc);
            }
        }
    }
    out
}

fn scan_proper_nouns_impl(
    draft_text: &str,
    paras: &[ParaSlice<'_>],
    source_proper_nouns: &[String],
    allowed_terms: &[String],
) -> Vec<DeconProperNounLeakHit> {
    if draft_text.is_empty() || source_proper_nouns.is_empty() {
        return Vec::new();
    }

    let mut allowed: FxHashSet<String> = FxHashSet::default();
    for t in allowed_terms {
        let trimmed = t.trim();
        if !trimmed.is_empty() {
            allowed.insert(trimmed.to_lowercase());
        }
    }

    struct Cand {
        term: String,
        lower: String,
        ascii: bool,
    }

    let mut seen: FxHashSet<String> = FxHashSet::default();
    let mut cands: Vec<Cand> = Vec::new();
    for raw in source_proper_nouns {
        let term = raw.trim();
        if str_utf16_len(term) < 2 {
            continue;
        }
        let lower = term.to_lowercase();
        if seen.contains(&lower) || allowed.contains(&lower) {
            continue;
        }
        seen.insert(lower.clone());
        cands.push(Cand {
            term: term.to_string(),
            lower,
            ascii: is_ascii_term(term),
        });
    }
    if cands.is_empty() {
        return Vec::new();
    }

    let patterns: Vec<&str> = cands.iter().map(|c| c.lower.as_str()).collect();
    let ac = match AhoCorasickBuilder::new()
        .match_kind(MatchKind::Standard)
        .build(&patterns)
    {
        Ok(ac) => ac,
        Err(_) => return Vec::new(),
    };

    let mut counts = vec![0u32; cands.len()];
    let mut sample_offsets: Vec<Vec<u32>> = vec![Vec::new(); cands.len()];
    let mut paragraph_ids: Vec<Vec<String>> = vec![Vec::new(); cands.len()];

    let mut last_end = vec![0usize; cands.len()];
    let mut matched_in_para = vec![false; cands.len()];
    let mut touched_in_para: Vec<usize> = Vec::new();

    for para in paras {
        let p_lower = para.raw.to_lowercase();
        let p_bytes = p_lower.as_bytes();
        let mut u16_map: Option<Utf16IndexMap> = None;

        for mat in ac.find_overlapping_iter(&p_lower) {
            let cid = mat.pattern().as_usize();
            let start = mat.start();
            let end = mat.end();
            if start < last_end[cid] {
                continue;
            }
            // Mirror JS `from = end` even when boundary check fails, or only advance on match?
            // In JS: `const idx = p.lower.indexOf(c.lower, from); ... from = end;`
            // Advancing `last_end[cid] = end` matches JS non-overlapping scan per candidate.
            last_end[cid] = end;

            if cands[cid].ascii {
                let before_ok = start == 0 || !is_ascii_word_byte(p_bytes[start - 1]);
                let after_ok = end >= p_bytes.len() || !is_ascii_word_byte(p_bytes[end]);
                if !before_ok || !after_ok {
                    continue;
                }
            }

            counts[cid] += 1;
            if !matched_in_para[cid] {
                matched_in_para[cid] = true;
                touched_in_para.push(cid);
                if paragraph_ids[cid].len() < 8 {
                    paragraph_ids[cid].push(para.id.clone());
                }
            }
            if sample_offsets[cid].len() < 5 {
                let map = u16_map.get_or_insert_with(|| Utf16IndexMap::new(&p_lower));
                let local_u16 = map.byte_to_utf16(start);
                sample_offsets[cid].push((para.utf16_offset + local_u16) as u32);
            }
        }

        // Reset per-paragraph tracking cleanly
        last_end.fill(0);
        for cid in touched_in_para.drain(..) {
            matched_in_para[cid] = false;
        }
    }

    let mut hits = Vec::new();
    for (cid, cand) in cands.into_iter().enumerate() {
        if counts[cid] > 0 {
            hits.push(DeconProperNounLeakHit {
                term: cand.term,
                count: counts[cid],
                sample_offsets: std::mem::take(&mut sample_offsets[cid]),
                paragraph_ids: std::mem::take(&mut paragraph_ids[cid]),
            });
        }
    }
    hits
}

#[napi]
pub fn scan_decon_proper_noun_leaks(
    draft_text: String,
    source_proper_nouns: Vec<String>,
    allowed_terms: Vec<String>,
) -> Vec<DeconProperNounLeakHit> {
    let paras = split_paras(&draft_text);
    scan_proper_nouns_impl(&draft_text, &paras, &source_proper_nouns, &allowed_terms)
}

#[derive(Clone, Copy)]
struct NormCharMeta {
    utf16_offset: usize,
    byte_start: usize,
    byte_end: usize,
    para_idx: usize,
}

fn detect_verbatim_for_excerpt(
    draft_text: &str,
    d_norm: &[char],
    n_meta: &[NormCharMeta],
    para_ids: &[&str],
    ex: &LabeledExcerpt,
    min_len: usize,
    max_per: usize,
) -> Vec<DeconVerbatimCopyHit> {
    let r_norm = normalize_chars(&ex.text);
    if r_norm.len() < min_len {
        return Vec::new();
    }

    let mut idx: FxHashMap<&[char], Vec<usize>> = FxHashMap::default();
    idx.reserve(r_norm.len() - min_len + 1);
    for r in 0..=(r_norm.len() - min_len) {
        let seed = &r_norm[r..r + min_len];
        let entry = idx.entry(seed).or_insert_with(|| Vec::with_capacity(2));
        if entry.len() < 4 {
            entry.push(r);
        }
    }

    let mut hits = Vec::new();
    let mut i = 0usize;
    let mut got = 0usize;
    while i + min_len <= d_norm.len() && got < max_per {
        let seed = &d_norm[i..i + min_len];
        let Some(positions) = idx.get(seed) else {
            i += 1;
            continue;
        };
        let mut best = min_len;
        for &rp in positions {
            let mut l = min_len;
            while i + l < d_norm.len() && rp + l < r_norm.len() && d_norm[i + l] == r_norm[rp + l] {
                l += 1;
            }
            if l > best {
                best = l;
            }
        }
        let start_meta = n_meta[i];
        let end_meta = n_meta[i + best - 1];
        let matched_normalized: String = d_norm[i..i + best].iter().collect();
        let matched_excerpt = draft_text[start_meta.byte_start..end_meta.byte_end]
            .trim()
            .to_string();
        hits.push(DeconVerbatimCopyHit {
            source_label: ex.label.clone(),
            matched_normalized,
            matched_excerpt,
            char_count: best as u32,
            paragraph_id: para_ids[start_meta.para_idx].to_string(),
            draft_offset: start_meta.utf16_offset as u32,
        });
        got += 1;
        i += best;
    }
    hits
}

fn detect_verbatim_impl(
    draft_text: &str,
    paras: &[ParaSlice<'_>],
    source_excerpts: &[LabeledExcerpt],
    options: Option<&DeconVerbatimOptions>,
) -> Vec<DeconVerbatimCopyHit> {
    let min_len = options
        .and_then(|o| o.min_consecutive_chars)
        .filter(|&v| v >= 6)
        .unwrap_or(18) as usize;
    let max_per = options
        .and_then(|o| o.max_hits_per_source)
        .filter(|&v| v >= 1)
        .unwrap_or(3) as usize;

    if draft_text.is_empty() || source_excerpts.is_empty() {
        return Vec::new();
    }

    let mut d_norm: Vec<char> = Vec::with_capacity(draft_text.len() / 2);
    let mut n_meta: Vec<NormCharMeta> = Vec::with_capacity(draft_text.len() / 2);
    let para_ids: Vec<&str> = paras.iter().map(|p| p.id.as_str()).collect();

    for (p_idx, p) in paras.iter().enumerate() {
        let mut local_u16 = 0usize;
        for (local_byte, ch) in p.raw.char_indices() {
            let u16_len = ch.len_utf16();
            if ch.is_alphanumeric() {
                let abs_byte_start = p.byte_start + local_byte;
                let abs_byte_end = abs_byte_start + ch.len_utf8();
                for lc in ch.to_lowercase() {
                    d_norm.push(lc);
                    n_meta.push(NormCharMeta {
                        utf16_offset: p.utf16_offset + local_u16,
                        byte_start: abs_byte_start,
                        byte_end: abs_byte_end,
                        para_idx: p_idx,
                    });
                }
            }
            local_u16 += u16_len;
        }
    }

    if d_norm.len() < min_len {
        return Vec::new();
    }

    if source_excerpts.len() >= 4 {
        let per_ex: Vec<Vec<DeconVerbatimCopyHit>> = source_excerpts
            .par_iter()
            .map(|ex| {
                detect_verbatim_for_excerpt(
                    draft_text, &d_norm, &n_meta, &para_ids, ex, min_len, max_per,
                )
            })
            .collect();
        per_ex.into_iter().flatten().collect()
    } else {
        let mut all = Vec::new();
        for ex in source_excerpts {
            all.extend(detect_verbatim_for_excerpt(
                draft_text, &d_norm, &n_meta, &para_ids, ex, min_len, max_per,
            ));
        }
        all
    }
}

#[napi]
pub fn detect_verbatim_passage_copies(
    draft_text: String,
    source_excerpts: Vec<LabeledExcerpt>,
    options: Option<DeconVerbatimOptions>,
) -> Vec<DeconVerbatimCopyHit> {
    let paras = split_paras(&draft_text);
    detect_verbatim_impl(&draft_text, &paras, &source_excerpts, options.as_ref())
}

struct ShingleSet {
    ordered: Vec<String>,
    set: FxHashSet<String>,
}

fn build_char_shingles(chars: &[char], n: usize, cap: usize) -> ShingleSet {
    if chars.len() < n || n == 0 || cap == 0 {
        return ShingleSet {
            ordered: Vec::new(),
            set: FxHashSet::default(),
        };
    }
    let est = (chars.len() - n + 1).min(cap);
    let mut ordered = Vec::with_capacity(est);
    let mut set = FxHashSet::default();
    set.reserve(est);
    for i in 0..=(chars.len() - n) {
        if set.len() >= cap {
            break;
        }
        let s: String = chars[i..i + n].iter().collect();
        if set.insert(s.clone()) {
            ordered.push(s);
        }
    }
    ShingleSet { ordered, set }
}

fn evaluate_five_gram_impl(
    draft_norm_chars: &[char],
    source_excerpts: &[LabeledExcerpt],
    options: Option<&DeconFiveGramOptions>,
) -> Vec<DeconFiveGramOverlapHit> {
    let n = options.and_then(|o| o.n).filter(|&v| v >= 1).unwrap_or(5) as usize;
    let j_th = options
        .and_then(|o| o.jaccard_warn_threshold)
        .unwrap_or(0.14);
    let c_th = options
        .and_then(|o| o.containment_warn_threshold)
        .unwrap_or(0.25);
    let min_sh = options.and_then(|o| o.min_shared_shingles).unwrap_or(12);

    let d_set = build_char_shingles(draft_norm_chars, n, 50_000);
    if d_set.set.is_empty() || source_excerpts.is_empty() {
        return Vec::new();
    }

    let eval_one = |ex: &LabeledExcerpt| -> Option<DeconFiveGramOverlapHit> {
        let r_chars = normalize_chars(&ex.text);
        let r_set = build_char_shingles(&r_chars, n, 50_000);
        if r_set.set.is_empty() {
            return None;
        }
        let (sm, lg) = if d_set.set.len() <= r_set.set.len() {
            (&d_set, &r_set.set)
        } else {
            (&r_set, &d_set.set)
        };
        let mut shared = 0u32;
        let mut sample_overlaps = Vec::with_capacity(5);
        for s in &sm.ordered {
            if lg.contains(s) {
                shared += 1;
                if sample_overlaps.len() < 5 {
                    sample_overlaps.push(s.clone());
                }
            }
        }
        let union = d_set.set.len() + r_set.set.len() - (shared as usize);
        let jaccard = if union > 0 {
            round4(shared as f64 / union as f64)
        } else {
            0.0
        };
        let min_len_set = d_set.set.len().min(r_set.set.len());
        let containment = round4(shared as f64 / min_len_set as f64);
        let flagged = shared >= min_sh && (jaccard >= j_th || containment >= c_th);
        Some(DeconFiveGramOverlapHit {
            source_label: ex.label.clone(),
            jaccard,
            containment,
            shared_shingle_count: shared,
            sample_overlaps,
            flagged,
        })
    };

    if source_excerpts.len() >= 4 {
        source_excerpts.par_iter().filter_map(eval_one).collect()
    } else {
        source_excerpts.iter().filter_map(eval_one).collect()
    }
}

#[napi]
pub fn evaluate_five_gram_similarity(
    draft_text: String,
    source_excerpts: Vec<LabeledExcerpt>,
    options: Option<DeconFiveGramOptions>,
) -> Vec<DeconFiveGramOverlapHit> {
    let draft_chars = normalize_chars(&draft_text);
    evaluate_five_gram_impl(&draft_chars, &source_excerpts, options.as_ref())
}

#[napi]
pub fn run_decon_plagiarism_guard_native(
    input: DeconPlagiarismGuardNativeInput,
) -> DeconPlagiarismGuardNativeReport {
    let paras = split_paras(&input.draft_text);
    let source_nouns = input.source_proper_nouns.as_deref().unwrap_or(&[]);
    let allowed = input.allowed_terms.as_deref().unwrap_or(&[]);
    let excerpts = input.source_excerpts.as_deref().unwrap_or(&[]);

    let proper_noun_leaks = scan_proper_nouns_impl(&input.draft_text, &paras, source_nouns, allowed);
    let verbatim_copies = detect_verbatim_impl(
        &input.draft_text,
        &paras,
        excerpts,
        input.verbatim_options.as_ref(),
    );
    let draft_chars = normalize_chars(&input.draft_text);
    let five_gram_overlaps =
        evaluate_five_gram_impl(&draft_chars, excerpts, input.five_gram_options.as_ref());

    let mut advisory_messages = Vec::new();
    for l in &proper_noun_leaks {
        advisory_messages.push(format!(
            "[拆书防串名] 疑似原书专名「{}」（{}处/{}）。",
            l.term,
            l.count,
            l.paragraph_ids.join("、")
        ));
    }
    for c in &verbatim_copies {
        let short_excerpt: String = c.matched_excerpt.chars().take(28).collect();
        advisory_messages.push(format!(
            "[拆书防照搬] {}与「{}」连续重合{}字（「{}」）。",
            c.paragraph_id, c.source_label, c.char_count, short_excerpt
        ));
    }
    let mut has_flagged_overlap = false;
    for h in &five_gram_overlaps {
        if h.flagged {
            has_flagged_overlap = true;
            advisory_messages.push(format!(
                "[拆书防抄袭软提醒] 与「{}」5-gram 重合偏高（J={},C={}）。",
                h.source_label, h.jaccard, h.containment
            ));
        }
    }

    let has_warnings =
        !proper_noun_leaks.is_empty() || !verbatim_copies.is_empty() || has_flagged_overlap;

    DeconPlagiarismGuardNativeReport {
        has_warnings,
        non_blocking: true,
        proper_noun_leaks,
        verbatim_copies,
        five_gram_overlaps,
        advisory_messages,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_proper_nouns_with_ascii_boundaries_and_utf16_offsets() {
        let draft = "🔥萧炎拔剑看着Alice，但Alicia不是目标。\n第二段萧炎再次出现。";
        let paras = split_paras(draft);
        let hits = scan_proper_nouns_impl(
            draft,
            &paras,
            &["萧炎".into(), "Alice".into(), "忽略词".into()],
            &["忽略词".into()],
        );
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].term, "萧炎");
        assert_eq!(hits[0].count, 2);
        // 🔥 is 2 UTF-16 code units, so 萧炎 starts at offset 2
        assert_eq!(hits[0].sample_offsets[0], 2);
        assert_eq!(hits[0].paragraph_ids, vec!["P1", "P2"]);
        assert_eq!(hits[1].term, "Alice");
        assert_eq!(hits[1].count, 1);
    }

    #[test]
    fn detects_verbatim_and_five_gram_overlap() {
        let shared = "北境星门在寒冬子夜缓缓开启，守门长老点燃了青铜古灯照亮石阶。";
        let draft = format!("序言。{shared}尾声。");
        let excerpts = vec![LabeledExcerpt {
            label: "style:excerpt".into(),
            text: shared.into(),
        }];
        let paras = split_paras(&draft);
        let copies = detect_verbatim_impl(&draft, &paras, &excerpts, None);
        assert_eq!(copies.len(), 1);
        assert!(copies[0].char_count >= 18);
        assert_eq!(copies[0].paragraph_id, "P1");
        assert_eq!(copies[0].draft_offset, 3);

        let norm = normalize_chars(&draft);
        let overlaps = evaluate_five_gram_impl(&norm, &excerpts, None);
        assert_eq!(overlaps.len(), 1);
        assert!(overlaps[0].flagged);
    }
}
