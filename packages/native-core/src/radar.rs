use std::sync::OnceLock;
use std::time::Instant;

use aho_corasick::{AhoCorasickBuilder, MatchKind};
use icu_segmenter::options::WordBreakInvariantOptions;
use icu_segmenter::{WordSegmenter, WordSegmenterBorrowed};
use napi_derive::napi;
use rayon::prelude::*;
use regex::Regex;
use rustc_hash::{FxHashMap, FxHashSet};

use crate::utf16::{str_utf16_len, LineColLocator, Utf16IndexMap};

const MAX_SPANS_PER_TERM: usize = 5;
const MAX_CROSS_LINE_QUOTE_SPAN: usize = 3;

#[napi(object)]
#[derive(Clone, Debug)]
pub struct RadarChapterInput {
    pub chapter_id: String,
    pub text: String,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct RepetitionRadarNativeInput {
    pub current_chapter: RadarChapterInput,
    pub recent_chapters: Option<Vec<RadarChapterInput>>,
    pub max_recent_chapters: Option<u32>,
    pub ignore_terms: Option<Vec<String>>,
    pub extra_stopwords: Option<Vec<String>>,
    pub narrative_only: Option<bool>,
    pub min_spike_count: Option<u32>,
    pub min_spike_per_kilo: Option<f64>,
    pub min_sticky_chapters: Option<u32>,
    pub min_sticky_total_count: Option<u32>,
    pub max_items: Option<u32>,
}

#[napi(object)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RepetitionRadarSpan {
    pub line: u32,
    pub column: u32,
    pub end_line: u32,
    pub end_column: u32,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct RadarChapterCount {
    pub chapter_id: String,
    pub count: u32,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct RepetitionRadarHit {
    pub term: String,
    pub kind: String,
    pub current_count: u32,
    pub current_per_kilo: f64,
    pub total_count: u32,
    pub total_per_kilo: f64,
    pub chapter_spread: u32,
    pub chapter_counts: Vec<RadarChapterCount>,
    pub current_chapter_spans: Vec<RepetitionRadarSpan>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct RepetitionRadarReport {
    pub chapter_id: String,
    pub window_chapter_ids: Vec<String>,
    pub scanned_chars: u32,
    pub narrative_visible_chars: u32,
    pub elapsed_ms: f64,
    pub items: Vec<RepetitionRadarHit>,
    pub spike_words: Vec<RepetitionRadarHit>,
    pub sticky_words: Vec<RepetitionRadarHit>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct Utf16Range {
    pub start: u32,
    pub end: u32,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct ThreeLayerRangesNative {
    pub dialogue_ranges: Vec<Utf16Range>,
    pub inner_monologue_ranges: Vec<Utf16Range>,
    pub protected_ranges: Vec<Utf16Range>,
}

pub(crate) fn zh_word_segmenter() -> WordSegmenterBorrowed<'static> {
    static SEG: OnceLock<WordSegmenterBorrowed<'static>> = OnceLock::new();
    *SEG.get_or_init(|| WordSegmenter::new_dictionary(WordBreakInvariantOptions::default()))
}

fn default_stopwords() -> &'static FxHashSet<&'static str> {
    static SET: OnceLock<FxHashSet<&'static str>> = OnceLock::new();
    SET.get_or_init(|| {
        [
            "我们", "你们", "他们", "她们", "它们", "自己", "彼此", "大家", "别人", "旁人", "众人",
            "有人", "没人", "这个", "那个", "这些", "那些", "这里", "那里", "这边", "那边", "这么",
            "那么", "这样", "那样", "如此", "什么", "怎么", "怎样", "如何", "哪里", "哪儿", "哪个",
            "哪些", "多少", "为什么", "为何", "谁也", "各自", "不是", "没有", "未曾", "曾经", "正在",
            "能够", "不会", "可以", "可能", "应该", "应当", "必须", "需要", "想要", "愿意", "对于",
            "关于", "按照", "根据", "通过", "为了", "因为", "由于", "所以", "因此", "于是", "但是",
            "不过", "然而", "可是", "虽然", "尽管", "即使", "就算", "哪怕", "如果", "假如", "若是",
            "倘若", "只要", "只有", "除非", "无论", "不管", "而且", "并且", "况且", "何况", "或者",
            "还是", "或是", "以及", "已经", "早已", "刚刚", "刚才", "现在", "此时", "此刻", "当时",
            "随后", "然后", "接着", "之后", "之前", "以前", "以后", "后来", "终于", "原本", "本来",
            "只是", "几乎", "大概", "也许", "或许", "果然", "居然", "竟然", "简直", "甚至", "尤其",
            "特别", "非常", "十分", "相当", "稍微", "略微", "时候", "时间", "地方", "东西", "事情",
            "样子", "问题", "情况", "结果", "原因", "里面", "外面", "上面", "下面", "前面", "后面",
            "左边", "右边", "中间", "旁边", "面前", "身后", "身边", "身上", "手里", "手中", "心中",
            "心里", "眼中", "眼里", "耳边", "脚下", "头顶", "出来", "起来", "下去", "上来", "上去",
            "下来", "过来", "过去", "进来", "进去", "出去", "回来", "回去", "一个", "两个", "三个",
            "几个", "一些", "一点", "一下", "一声", "一眼", "一句", "一切", "所有", "全部", "许多",
            "很多", "不少", "一样", "一般", "一直", "一起", "一边", "一面", "一阵", "一片", "一种",
            "口气", "知道", "觉得", "看到", "看见", "听到", "听见", "发现", "感觉", "感到", "以为",
            "认为", "开始", "继续", "准备", "打算", "决定", "成为", "变成", "出现", "存在", "离开",
            "回到",
        ]
        .into_iter()
        .collect()
    })
}

fn compound_boundary_particles() -> &'static FxHashSet<&'static str> {
    static SET: OnceLock<FxHashSet<&'static str>> = OnceLock::new();
    SET.get_or_init(|| {
        [
            "的", "地", "得", "了", "着", "过", "在", "是", "有", "把", "被", "将", "给", "让",
            "叫", "向", "往", "从", "对", "和", "与", "及", "或", "而", "但", "却", "又", "也",
            "都", "就", "才", "还", "很", "太", "更", "最", "不", "没", "别", "我", "你", "他",
            "她", "它", "这", "那", "哪", "谁",
        ]
        .into_iter()
        .collect()
    })
}

#[inline]
fn is_pure_numeral_or_ordinal(s: &str) -> bool {
    !s.is_empty()
        && s.chars().all(|c| {
            matches!(
                c,
                '0'..='9'
                    | '第'
                    | '零'
                    | '一'
                    | '二'
                    | '三'
                    | '四'
                    | '五'
                    | '六'
                    | '七'
                    | '八'
                    | '九'
                    | '十'
                    | '百'
                    | '千'
                    | '万'
                    | '两'
                    | '半'
                    | '几'
                    | '数'
                    | '章'
                    | '节'
                    | '卷'
                    | '回'
                    | '幕'
                    | '次'
                    | '遍'
                    | '个'
                    | '位'
                    | '名'
                    | '条'
                    | '声'
                    | '下'
                    | '点'
            )
        })
}

#[inline]
fn is_cjk(c: char) -> bool {
    ('\u{4E00}'..='\u{9FFF}').contains(&c)
}

#[inline]
fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

// ── Markdown + Three-Layer Masking (byte-offset native equivalent of markdown-mask.ts & threeLayerMask.ts) ──

struct MaskRegexes {
    fence: Regex,
    md_link: Regex,
    autolink: Regex,
    bare_url: Regex,
    structural: Regex,
    hr: Regex,
    chapter_heading: Regex,
    colon_thought: Regex,
    paren_thought: Regex,
    paren_cue: Regex,
}

fn mask_regexes() -> &'static MaskRegexes {
    static RE: OnceLock<MaskRegexes> = OnceLock::new();
    RE.get_or_init(|| MaskRegexes {
        fence: Regex::new(r"^(\s{0,3})(`{3,}|~{3,})(.*)$").unwrap(),
        md_link: Regex::new(r"!?\[[^\]\n]*\]\([^)\n]*\)").unwrap(),
        autolink: Regex::new(r"(?i)<[a-z][a-z0-9+.-]*:[^>\n]*>").unwrap(),
        bare_url: Regex::new(r"(?i)\bhttps?://[^\s)]+").unwrap(),
        structural: Regex::new(r"^\s{0,3}(?:#{1,6}\s|>|[-*+]\s|\d{1,3}[.)]\s|\|)").unwrap(),
        hr: Regex::new(r"^\s{0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$").unwrap(),
        chapter_heading: Regex::new(r"^\s*第[0-9一二三四五六七八九十百千万零两]+[章节卷回幕]")
            .unwrap(),
        colon_thought: Regex::new(
            r"(?:心想|暗想|暗道|心道|腹诽(?:道)?|暗忖|心下暗忖|暗自思忖|心里(?:想|暗骂|暗道|嘀咕|吐槽|呐喊)|在心(?:里|底|中)(?:默念|暗骂|暗道|吐槽|呐喊|盘算))[：:]\s*([^。！？\r\n]+[。！？…~～]?)",
        )
        .unwrap(),
        paren_thought: Regex::new(r"[（(]([^）)\r\n]{2,140})[）)]").unwrap(),
        paren_cue: Regex::new(
            r"[？！…~～]|(?:心想|暗道|真是|难道|该死|怎么会|不对|果然|总算|完了|糟了|这家伙|这人|这女人|这男人|偏偏|明明|见鬼|疯了|要命|我(?:怎么|得|要|可|不|真|偏|倒|非))",
        )
        .unwrap(),
    })
}

#[derive(Clone, Copy)]
struct ByteLine<'a> {
    start: usize,
    end: usize,
    text: &'a str,
    structural: bool,
}

fn split_byte_lines<'a>(content: &'a str) -> Vec<ByteLine<'a>> {
    let re = mask_regexes();
    let bytes = content.as_bytes();
    let mut lines = Vec::new();
    let mut start = 0usize;
    for nl in memchr::memchr_iter(b'\n', bytes) {
        let end = nl + 1;
        let text_end = if nl > start && bytes[nl - 1] == b'\r' {
            nl - 1
        } else {
            nl
        };
        let text = &content[start..text_end];
        let structural = re.structural.is_match(text)
            || re.hr.is_match(text)
            || re.chapter_heading.is_match(text);
        lines.push(ByteLine {
            start,
            end,
            text,
            structural,
        });
        start = end;
    }
    if start < content.len() {
        let mut text_end = content.len();
        if text_end > start && bytes[text_end - 1] == b'\r' {
            text_end -= 1;
        }
        let text = &content[start..text_end];
        let structural = re.structural.is_match(text)
            || re.hr.is_match(text)
            || re.chapter_heading.is_match(text);
        lines.push(ByteLine {
            start,
            end: content.len(),
            text,
            structural,
        });
    }
    lines
}

fn merge_byte_ranges(mut ranges: Vec<(usize, usize)>) -> Vec<(usize, usize)> {
    if ranges.len() <= 1 {
        return ranges;
    }
    ranges.sort_unstable_by_key(|r| r.0);
    let mut merged: Vec<(usize, usize)> = Vec::with_capacity(ranges.len());
    for (s, e) in ranges {
        if let Some(last) = merged.last_mut() {
            if s <= last.1 {
                if e > last.1 {
                    last.1 = e;
                }
                continue;
            }
        }
        merged.push((s, e));
    }
    merged
}

#[inline]
fn is_in_ranges(idx: usize, ranges: &[(usize, usize)]) -> bool {
    // Binary search on sorted disjoint ranges
    let pos = ranges.partition_point(|r| r.1 <= idx);
    if let Some(&(s, e)) = ranges.get(pos) {
        idx >= s && idx < e
    } else {
        false
    }
}

#[inline]
fn overlaps_any(start: usize, end: usize, ranges: &[(usize, usize)]) -> bool {
    let pos = ranges.partition_point(|r| r.1 <= start);
    if let Some(&(s, _)) = ranges.get(pos) {
        s < end
    } else {
        false
    }
}

fn subtract_byte_ranges(
    target: &[(usize, usize)],
    cuts: &[(usize, usize)],
) -> Vec<(usize, usize)> {
    if target.is_empty() || cuts.is_empty() {
        return target.to_vec();
    }
    let mut out = Vec::with_capacity(target.len());
    for &(start, end) in target {
        let mut cursor = start;
        for &(cs, ce) in cuts {
            if ce <= cursor {
                continue;
            }
            if cs >= end {
                break;
            }
            if cs > cursor {
                out.push((cursor, cs.min(end)));
            }
            cursor = cursor.max(ce.min(end));
            if cursor >= end {
                break;
            }
        }
        if cursor < end {
            out.push((cursor, end));
        }
    }
    merge_byte_ranges(out)
}

fn mask_inline_code(line: &str, offset: usize, ranges: &mut Vec<(usize, usize)>) {
    let bytes = line.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;
    while i < len {
        if bytes[i] == b'`' {
            let start = i;
            while i < len && bytes[i] == b'`' {
                i += 1;
            }
            let tick_len = i - start;
            // Find matching closing run of `tick_len` backticks with at least 1 char inside
            let mut j = i + 1;
            let mut found = None;
            while j + tick_len <= len {
                if bytes[j] == b'`' {
                    let close_start = j;
                    while j < len && bytes[j] == b'`' {
                        j += 1;
                    }
                    if j - close_start == tick_len {
                        found = Some(j);
                        break;
                    }
                } else {
                    j += 1;
                }
            }
            if let Some(end) = found {
                ranges.push((offset + start, offset + end));
                i = end;
            }
        } else {
            i += 1;
        }
    }
}

fn compute_markdown_masked_ranges(content: &str, lines: &[ByteLine<'_>]) -> Vec<(usize, usize)> {
    let re = mask_regexes();
    let mut ranges = Vec::new();
    let mut cursor = 0usize;

    // 1. Frontmatter
    if let Some(first) = lines.first() {
        if first.text.trim() == "---" {
            for (idx, line) in lines.iter().enumerate().skip(1) {
                let t = line.text.trim();
                if t == "---" || t == "..." {
                    ranges.push((first.start, line.end));
                    cursor = idx + 1;
                    break;
                }
            }
        }
    }

    // 2. Fenced code blocks & inline elements
    let mut fence: Option<(u8, usize, usize)> = None;
    for line in lines.iter().skip(cursor) {
        if let Some((f_char, f_len, f_start)) = fence {
            if let Some(cap) = re.fence.captures(line.text) {
                let ticks = cap.get(2).map_or("", |m| m.as_str());
                let rest = cap.get(3).map_or("", |m| m.as_str());
                if ticks.as_bytes().first() == Some(&f_char)
                    && ticks.len() >= f_len
                    && rest.trim().is_empty()
                {
                    ranges.push((f_start, line.end));
                    fence = None;
                }
            }
            continue;
        }
        if let Some(cap) = re.fence.captures(line.text) {
            if let Some(ticks) = cap.get(2) {
                let t = ticks.as_str();
                fence = Some((t.as_bytes()[0], t.len(), line.start));
                continue;
            }
        }
        if line.text.contains('`') {
            mask_inline_code(line.text, line.start, &mut ranges);
        }
        if line.text.contains('[') {
            for m in re.md_link.find_iter(line.text) {
                ranges.push((line.start + m.start(), line.start + m.end()));
            }
        }
        if line.text.contains('<') {
            for m in re.autolink.find_iter(line.text) {
                ranges.push((line.start + m.start(), line.start + m.end()));
            }
        }
        if line.text.contains("http") || line.text.contains("HTTP") {
            for m in re.bare_url.find_iter(line.text) {
                ranges.push((line.start + m.start(), line.start + m.end()));
            }
        }
    }
    if let Some((_, _, f_start)) = fence {
        ranges.push((f_start, content.len()));
    }
    merge_byte_ranges(ranges)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum DelimKind {
    Dialogue,
    Monologue,
}

#[derive(Clone, Copy)]
struct OpenDelim {
    opener: char,
    closer: char,
    byte_idx: usize,
    kind: DelimKind,
}

#[inline]
fn opener_info(c: char) -> Option<(char, DelimKind)> {
    match c {
        '\u{201C}' => Some(('\u{201D}', DelimKind::Dialogue)),
        '「' => Some(('」', DelimKind::Dialogue)),
        '『' => Some(('』', DelimKind::Monologue)),
        '〈' => Some(('〉', DelimKind::Monologue)),
        '〖' => Some(('〗', DelimKind::Monologue)),
        '【' => Some(('】', DelimKind::Monologue)),
        '\u{2018}' => Some(('\u{2019}', DelimKind::Monologue)),
        _ => None,
    }
}

#[inline]
fn is_directional_closer(c: char) -> bool {
    matches!(c, '\u{201D}' | '」' | '』' | '〉' | '〗' | '】' | '\u{2019}')
}

fn find_xml_thought_tags(content: &str, masked: &[(usize, usize)], out: &mut Vec<(usize, usize)>) {
    if !content.contains('<') {
        return;
    }
    let lower = content.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let mut pos = 0usize;
    while let Some(rel) = memchr::memchr(b'<', &bytes[pos..]) {
        let start = pos + rel;
        let rest = &lower[start + 1..];
        let tag_name = if rest.starts_with("thought") {
            Some("thought")
        } else if rest.starts_with("inner") {
            Some("inner")
        } else if rest.starts_with("monologue") {
            Some("monologue")
        } else {
            None
        };
        if let Some(tag) = tag_name {
            let after_tag = start + 1 + tag.len();
            let boundary_ok = bytes
                .get(after_tag)
                .map_or(false, |&b| !b.is_ascii_alphanumeric() && b != b'_');
            if boundary_ok {
                if let Some(gt_rel) = memchr::memchr(b'>', &bytes[after_tag..]) {
                    let body_start = after_tag + gt_rel + 1;
                    let close_pat = format!("</{tag}>");
                    if let Some(close_rel) = lower[body_start..].find(&close_pat) {
                        let end = body_start + close_rel + close_pat.len();
                        if masked.is_empty() || !is_in_ranges(start, masked) {
                            out.push((start, end));
                        }
                        pos = end;
                        continue;
                    }
                }
            }
        }
        pos = start + 1;
    }
}

fn find_italic_thoughts(
    content: &str,
    masked: &[(usize, usize)],
    dialogue: &[(usize, usize)],
    out: &mut Vec<(usize, usize)>,
) {
    if !content.contains('*') {
        return;
    }
    let bytes = content.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;
    while i < len {
        if bytes[i] == b'*' {
            // Must not be preceded or followed by '*'
            let prev_star = i > 0 && bytes[i - 1] == b'*';
            let next_star = i + 1 < len && bytes[i + 1] == b'*';
            if prev_star || next_star {
                while i < len && bytes[i] == b'*' {
                    i += 1;
                }
                continue;
            }
            if i + 1 >= len || bytes[i + 1].is_ascii_whitespace() {
                i += 1;
                continue;
            }
            // Scan until closing single '*' on same line
            let inner_start = i + 1;
            let mut j = inner_start;
            let mut found_end = None;
            while j < len {
                let b = bytes[j];
                if b == b'\n' || b == b'\r' {
                    break;
                }
                if b == b'*' {
                    let after_star = j + 1 < len && bytes[j + 1] == b'*';
                    let before_ws = j > inner_start && bytes[j - 1].is_ascii_whitespace();
                    if !after_star && !before_ws && j > inner_start {
                        found_end = Some(j + 1);
                    }
                    break;
                }
                j += 1;
            }
            if let Some(end) = found_end {
                let inner = &content[inner_start..(end - 1)];
                let cjk_count = inner.chars().filter(|&c| is_cjk(c)).count();
                if cjk_count >= 2
                    && (masked.is_empty() || !is_in_ranges(i, masked))
                    && !overlaps_any(i, end, dialogue)
                {
                    out.push((i, end));
                    i = end;
                    continue;
                }
            }
            i += 1;
        } else {
            i += 1;
        }
    }
}

fn compute_three_layer_ranges_bytes(
    content: &str,
    lines: &[ByteLine<'_>],
    masked: &[(usize, usize)],
) -> (
    Vec<(usize, usize)>,
    Vec<(usize, usize)>,
    Vec<(usize, usize)>,
) {
    let re = mask_regexes();
    let mut raw_dialogue: Vec<(usize, usize)> = Vec::new();
    let mut raw_monologue: Vec<(usize, usize)> = Vec::new();
    let mut unclosed_by_line: Vec<(usize, OpenDelim)> = Vec::new();

    // Pass 1: per-line directional stack with ancestor rollback
    for (line_idx, line) in lines.iter().enumerate() {
        let mut stack: Vec<OpenDelim> = Vec::new();
        for (rel_byte, ch) in line.text.char_indices() {
            let abs = line.start + rel_byte;
            if let Some((closer, kind)) = opener_info(ch) {
                if !masked.is_empty() && is_in_ranges(abs, masked) {
                    continue;
                }
                stack.push(OpenDelim {
                    opener: ch,
                    closer,
                    byte_idx: abs,
                    kind,
                });
            } else if is_directional_closer(ch) {
                if !masked.is_empty() && is_in_ranges(abs, masked) {
                    continue;
                }
                if let Some(pos) = stack.iter().rposition(|e| e.closer == ch) {
                    let matched = stack[pos];
                    stack.truncate(pos);
                    let span = (matched.byte_idx, abs + ch.len_utf8());
                    if matched.kind == DelimKind::Dialogue {
                        raw_dialogue.push(span);
                    } else {
                        raw_monologue.push(span);
                    }
                }
            }
        }
        if !stack.is_empty() && !line.structural {
            unclosed_by_line.push((line_idx, stack[0]));
        }
    }

    // Pass 2: bounded cross-line recovery (<= 3 non-empty lines)
    if !unclosed_by_line.is_empty() {
        let mut prelim = raw_dialogue.clone();
        prelim.extend_from_slice(&raw_monologue);
        let prelim_merged = merge_byte_ranges(prelim);

        for (line_idx, entry) in unclosed_by_line {
            if overlaps_any(entry.byte_idx, entry.byte_idx + 1, &prelim_merged) {
                continue;
            }
            let start_line = lines[line_idx];
            let mut non_empty = 0usize;
            for next_line in lines.iter().skip(line_idx + 1) {
                if non_empty >= MAX_CROSS_LINE_QUOTE_SPAN || next_line.structural {
                    break;
                }
                if next_line.text.trim().is_empty() {
                    continue;
                }
                non_empty += 1;

                if entry.kind == DelimKind::Dialogue
                    && non_empty == 1
                    && start_line
                        .text
                        .trim_start()
                        .starts_with(|c| c == '\u{201C}' || c == '「')
                    && next_line.text.trim_start().starts_with(entry.opener)
                {
                    raw_dialogue.push((entry.byte_idx, start_line.start + start_line.text.len()));
                    break;
                }

                let mut found_close_end = None;
                let mut hit_same_opener = false;
                for (rel_byte, ch) in next_line.text.char_indices() {
                    let abs = next_line.start + rel_byte;
                    if !masked.is_empty() && is_in_ranges(abs, masked) {
                        continue;
                    }
                    if ch == entry.opener {
                        hit_same_opener = true;
                        break;
                    }
                    if ch == entry.closer {
                        found_close_end = Some(abs + ch.len_utf8());
                        break;
                    }
                }

                if let Some(close_end) = found_close_end {
                    let span = (entry.byte_idx, close_end);
                    if entry.kind == DelimKind::Dialogue {
                        raw_dialogue.push(span);
                    } else {
                        raw_monologue.push(span);
                    }
                    break;
                }
                if hit_same_opener {
                    break;
                }
            }
        }
    }

    // Pass 3: single-line paired ASCII double quotes `"..."`
    {
        let mut dir_all = raw_dialogue.clone();
        dir_all.extend_from_slice(&raw_monologue);
        let dir_merged = merge_byte_ranges(dir_all);

        for line in lines {
            if line.structural || !line.text.contains('"') {
                continue;
            }
            let mut open_abs: Option<usize> = None;
            for rel_byte in memchr::memchr_iter(b'"', line.text.as_bytes()) {
                let abs = line.start + rel_byte;
                if (!masked.is_empty() && is_in_ranges(abs, masked))
                    || overlaps_any(abs, abs + 1, &dir_merged)
                {
                    continue;
                }
                if let Some(oa) = open_abs {
                    if !content[oa + 1..abs].trim().is_empty() {
                        raw_dialogue.push((oa, abs + 1));
                    }
                    open_abs = None;
                } else {
                    open_abs = Some(abs);
                }
            }
        }
    }

    let dialogue_ranges = merge_byte_ranges(raw_dialogue);

    // Pass 4: non-bracket inner monologue
    find_xml_thought_tags(content, masked, &mut raw_monologue);
    find_italic_thoughts(content, masked, &dialogue_ranges, &mut raw_monologue);

    for cap in re.colon_thought.captures_iter(content) {
        if let Some(body) = cap.get(1) {
            let s = body.start();
            let e = body.end();
            if (masked.is_empty() || !is_in_ranges(s, masked))
                && !overlaps_any(s, e, &dialogue_ranges)
            {
                raw_monologue.push((s, e));
            }
        }
    }

    for cap in re.paren_thought.captures_iter(content) {
        if let (Some(full), Some(inner)) = (cap.get(0), cap.get(1)) {
            let s = full.start();
            let e = full.end();
            if re.paren_cue.is_match(inner.as_str())
                && (masked.is_empty() || !is_in_ranges(s, masked))
                && !overlaps_any(s, e, &dialogue_ranges)
            {
                raw_monologue.push((s, e));
            }
        }
    }

    let inner_monologue_ranges =
        subtract_byte_ranges(&merge_byte_ranges(raw_monologue), &dialogue_ranges);
    let mut protected = dialogue_ranges.clone();
    protected.extend_from_slice(&inner_monologue_ranges);
    let protected_ranges = merge_byte_ranges(protected);

    (dialogue_ranges, inner_monologue_ranges, protected_ranges)
}

#[napi]
pub fn compute_three_layer_ranges_native(content: String) -> ThreeLayerRangesNative {
    let lines = split_byte_lines(&content);
    let masked = compute_markdown_masked_ranges(&content, &lines);
    let (dlg, mono, prot) = compute_three_layer_ranges_bytes(&content, &lines, &masked);
    let map = Utf16IndexMap::new(&content);
    let convert = |v: Vec<(usize, usize)>| -> Vec<Utf16Range> {
        v.into_iter()
            .map(|(s, e)| Utf16Range {
                start: map.byte_to_utf16(s) as u32,
                end: map.byte_to_utf16(e) as u32,
            })
            .collect()
    };
    ThreeLayerRangesNative {
        dialogue_ranges: convert(dlg),
        inner_monologue_ranges: convert(mono),
        protected_ranges: convert(prot),
    }
}

/// Mask byte ranges in-place with equal-UTF-8-byte-length, visible, non-word-like punctuation
/// (`;` = 1B, `§` = 2B, `。` = 3B, `§§` = 4B) preserving UTF-8 offsets, UTF-16 offsets, and visible code-point counts!
fn mask_ranges_equal_byte_len(buf: &mut [u8], ranges: &[(usize, usize)]) {
    for &(start, end) in ranges {
        let s = start.min(buf.len());
        let e = end.min(buf.len());
        let mut i = s;
        while i < e {
            let b = buf[i];
            if b < 0x80 {
                if b != b'\n' && b != b'\r' {
                    buf[i] = b';';
                }
                i += 1;
            } else if b < 0xE0 {
                // 2-byte UTF-8 -> '§' (0xC2, 0xA7)
                if i + 2 <= e {
                    buf[i] = 0xC2;
                    buf[i + 1] = 0xA7;
                }
                i += 2;
            } else if b < 0xF0 {
                // 3-byte UTF-8 -> '。' (0xE3, 0x80, 0x82)
                if i + 3 <= e {
                    buf[i] = 0xE3;
                    buf[i + 1] = 0x80;
                    buf[i + 2] = 0x82;
                }
                i += 3;
            } else {
                // 4-byte UTF-8 (surrogate pair in UTF-16) -> "§§" (2 code points = 2 UTF-16 units)
                if i + 4 <= e {
                    buf[i] = 0xC2;
                    buf[i + 1] = 0xA7;
                    buf[i + 2] = 0xC2;
                    buf[i + 3] = 0xA7;
                }
                i += 4;
            }
        }
    }
}

fn prepare_chapter_radar_view(
    text: &str,
    narrative_only: bool,
    ignore_ac: Option<&aho_corasick::AhoCorasick>,
) -> String {
    let mut bytes = text.as_bytes().to_vec();
    if narrative_only {
        let lines = split_byte_lines(text);
        let masked = compute_markdown_masked_ranges(text, &lines);
        let (_, _, protected) = compute_three_layer_ranges_bytes(text, &lines, &masked);
        if !protected.is_empty() {
            mask_ranges_equal_byte_len(&mut bytes, &protected);
        }
        if !masked.is_empty() {
            mask_ranges_equal_byte_len(&mut bytes, &masked);
        }
    }
    if let Some(ac) = ignore_ac {
        let view_ref = unsafe { std::str::from_utf8_unchecked(&bytes) };
        let matches: Vec<(usize, usize)> = ac
            .find_iter(view_ref)
            .map(|m| (m.start(), m.end()))
            .collect();
        if !matches.is_empty() {
            mask_ranges_equal_byte_len(&mut bytes, &matches);
        }
    }
    // Safety: mask_ranges_equal_byte_len replaces valid UTF-8 sequences with valid UTF-8 of identical byte length.
    unsafe { String::from_utf8_unchecked(bytes) }
}

#[inline]
fn count_visible_code_points(s: &str) -> u32 {
    let mut count = 0u32;
    for ch in s.chars() {
        if !matches!(ch, ' ' | '\n' | '\r' | '\t' | '\u{3000}') {
            count += 1;
        }
    }
    count
}

#[inline]
fn analyze_segment(s: &str) -> (usize, bool) {
    let mut cp_len = 0usize;
    let mut has_cjk = false;
    for ch in s.chars() {
        if is_cjk(ch) {
            has_cjk = true;
        }
        cp_len += 1;
    }
    (cp_len, has_cjk)
}

struct TermAccumulator {
    total_count: u32,
    by_chapter: Vec<u32>,
    current_offsets: Vec<(usize, usize)>, // (byte_start, byte_end) in current chapter
    is_compound: bool,
    parts: Vec<String>,
}

#[derive(Default)]
struct PrevTok<'a> {
    active: bool,
    text: &'a str,
    start: usize,
    end: usize,
    cp_len: usize,
    has_cjk: bool,
}

#[napi]
pub fn scan_cross_chapter_repetition_radar(
    input: RepetitionRadarNativeInput,
) -> RepetitionRadarReport {
    let started = Instant::now();

    let max_recent = input.max_recent_chapters.unwrap_or(3) as usize;
    let mut window_chapters: Vec<&RadarChapterInput> = Vec::with_capacity(1 + max_recent);
    window_chapters.push(&input.current_chapter);
    if let Some(ref recent) = input.recent_chapters {
        for ch in recent {
            if ch.chapter_id != input.current_chapter.chapter_id
                && window_chapters.len() <= max_recent
            {
                window_chapters.push(ch);
            }
        }
    }

    let chapter_count = window_chapters.len();
    let narrative_only = input.narrative_only.unwrap_or(true);
    let min_spike_count = input.min_spike_count.unwrap_or(4);
    let min_spike_per_kilo = input.min_spike_per_kilo.unwrap_or(1.5);
    let min_sticky_chapters = input
        .min_sticky_chapters
        .unwrap_or(if chapter_count >= 2 { 2 } else { 1 });
    let min_sticky_total_count = input.min_sticky_total_count.unwrap_or(4);
    let max_items = input.max_items.unwrap_or(20) as usize;

    let mut ignore_terms: Vec<String> = input
        .ignore_terms
        .unwrap_or_default()
        .into_iter()
        .filter(|t| !t.is_empty())
        .collect();
    ignore_terms.sort_by(|a, b| b.len().cmp(&a.len()));
    let ignore_set: FxHashSet<&str> = ignore_terms.iter().map(|s| s.as_str()).collect();
    let ignore_ac = if ignore_terms.is_empty() {
        None
    } else {
        AhoCorasickBuilder::new()
            .match_kind(MatchKind::LeftmostLongest)
            .build(&ignore_terms)
            .ok()
    };

    let base_stops = default_stopwords();
    let extra_stops: FxHashSet<&str> = input
        .extra_stopwords
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .map(|s| s.as_str())
        .collect();
    let is_stopword = |tok: &str| base_stops.contains(tok) || extra_stops.contains(tok);
    let particles = compound_boundary_particles();

    // Preprocess chapter views (parallel when >= 2 chapters)
    let views: Vec<(String, u32, u32)> = if chapter_count >= 2 {
        window_chapters
            .par_iter()
            .map(|ch| {
                let scanned = str_utf16_len(&ch.text) as u32;
                let view = prepare_chapter_radar_view(&ch.text, narrative_only, ignore_ac.as_ref());
                let vis = count_visible_code_points(&view);
                (view, vis, scanned)
            })
            .collect()
    } else {
        window_chapters
            .iter()
            .map(|ch| {
                let scanned = str_utf16_len(&ch.text) as u32;
                let view = prepare_chapter_radar_view(&ch.text, narrative_only, ignore_ac.as_ref());
                let vis = count_visible_code_points(&view);
                (view, vis, scanned)
            })
            .collect()
    };

    let scanned_chars: u32 = views.iter().map(|v| v.2).sum();
    let current_narrative_chars: u32 = views[0].1;
    let total_narrative_chars: u32 = views.iter().map(|v| v.1).sum();

    let segmenter = zh_word_segmenter();
    let mut stats: FxHashMap<String, TermAccumulator> = FxHashMap::default();
    stats.reserve(512);

    fn record_current(
        stats: &mut FxHashMap<String, TermAccumulator>,
        chapter_count: usize,
        term: String,
        start: usize,
        end: usize,
        is_compound: bool,
        parts: Option<Vec<String>>,
    ) {
        let acc = stats.entry(term).or_insert_with(|| TermAccumulator {
            total_count: 0,
            by_chapter: vec![0u32; chapter_count],
            current_offsets: Vec::with_capacity(MAX_SPANS_PER_TERM),
            is_compound,
            parts: parts.unwrap_or_default(),
        });
        acc.total_count += 1;
        acc.by_chapter[0] += 1;
        if acc.current_offsets.len() < MAX_SPANS_PER_TERM {
            acc.current_offsets.push((start, end));
        }
    }

    // Reusable scratch buffer for compound concatenation to avoid per-token heap allocations
    let mut scratch = String::with_capacity(32);

    for (chapter_idx, (view, _, _)) in views.iter().enumerate() {
        if chapter_idx > 0 && stats.is_empty() {
            break;
        }
        let mut prev_prev = PrevTok::default();
        let mut prev = PrevTok::default();

        let mut seg_start = 0usize;
        for (seg_end, word_type) in segmenter.segment_str(view).iter_with_word_type() {
            if seg_end == 0 {
                continue;
            }
            let start = seg_start;
            let end = seg_end;
            seg_start = seg_end;

            if !word_type.is_word_like() {
                prev_prev.active = false;
                prev.active = false;
                continue;
            }

            let token = &view[start..end];
            let (cp_len, has_cjk) = analyze_segment(token);

            if chapter_idx == 0 {
                if has_cjk
                    && (2..=8).contains(&cp_len)
                    && !is_stopword(token)
                    && !ignore_set.contains(token)
                    && !is_pure_numeral_or_ordinal(token)
                {
                    record_current(
                        &mut stats,
                        chapter_count,
                        token.to_string(),
                        start,
                        end,
                        false,
                        None,
                    );
                }

                if prev.active
                    && prev.end == start
                    && prev.has_cjk
                    && has_cjk
                    && !particles.contains(prev.text)
                    && !particles.contains(token)
                {
                    let combined_len = prev.cp_len + cp_len;
                    if (3..=6).contains(&combined_len) {
                        scratch.clear();
                        scratch.push_str(prev.text);
                        scratch.push_str(token);
                        if !is_stopword(&scratch)
                            && !ignore_set.contains(scratch.as_str())
                            && !is_pure_numeral_or_ordinal(&scratch)
                        {
                            record_current(
                                &mut stats,
                                chapter_count,
                                scratch.clone(),
                                prev.start,
                                end,
                                true,
                                Some(vec![prev.text.to_string(), token.to_string()]),
                            );
                        }
                    }

                    if prev_prev.active
                        && prev_prev.end == prev.start
                        && prev_prev.has_cjk
                        && !particles.contains(prev_prev.text)
                        && prev_prev.cp_len + combined_len == 4
                    {
                        scratch.clear();
                        scratch.push_str(prev_prev.text);
                        scratch.push_str(prev.text);
                        scratch.push_str(token);
                        if !is_stopword(&scratch)
                            && !ignore_set.contains(scratch.as_str())
                            && !is_pure_numeral_or_ordinal(&scratch)
                        {
                            let mut p12 = String::with_capacity(prev_prev.text.len() + prev.text.len());
                            p12.push_str(prev_prev.text);
                            p12.push_str(prev.text);
                            let mut p23 = String::with_capacity(prev.text.len() + token.len());
                            p23.push_str(prev.text);
                            p23.push_str(token);
                            record_current(
                                &mut stats,
                                chapter_count,
                                scratch.clone(),
                                prev_prev.start,
                                end,
                                true,
                                Some(vec![
                                    prev_prev.text.to_string(),
                                    prev.text.to_string(),
                                    token.to_string(),
                                    p12,
                                    p23,
                                ]),
                            );
                        }
                    }
                }
            } else {
                // Fast lane for historical chapters: only update existing candidates
                if has_cjk && (2..=8).contains(&cp_len) {
                    if let Some(acc) = stats.get_mut(token) {
                        acc.total_count += 1;
                        acc.by_chapter[chapter_idx] += 1;
                    }
                }
                if prev.active && prev.end == start && prev.has_cjk && has_cjk {
                    let combined_len = prev.cp_len + cp_len;
                    if (3..=6).contains(&combined_len) {
                        scratch.clear();
                        scratch.push_str(prev.text);
                        scratch.push_str(token);
                        if let Some(acc) = stats.get_mut(scratch.as_str()) {
                            acc.total_count += 1;
                            acc.by_chapter[chapter_idx] += 1;
                        }
                    }
                    if prev_prev.active
                        && prev_prev.end == prev.start
                        && prev_prev.has_cjk
                        && prev_prev.cp_len + combined_len == 4
                    {
                        scratch.clear();
                        scratch.push_str(prev_prev.text);
                        scratch.push_str(prev.text);
                        scratch.push_str(token);
                        if let Some(acc) = stats.get_mut(scratch.as_str()) {
                            acc.total_count += 1;
                            acc.by_chapter[chapter_idx] += 1;
                        }
                    }
                }
            }

            prev_prev = prev;
            prev = PrevTok {
                active: true,
                text: token,
                start,
                end,
                cp_len,
                has_cjk,
            };
        }
    }

    struct QualifiedEntry {
        acc: TermAccumulator,
        is_spike: bool,
        is_sticky: bool,
        chapter_spread: u32,
        current_count: u32,
        current_per_kilo: f64,
        total_per_kilo: f64,
    }

    let mut qualified: FxHashMap<String, QualifiedEntry> = FxHashMap::default();
    for (term, acc) in stats {
        let current_count = acc.by_chapter[0];
        if current_count == 0 {
            continue;
        }
        let chapter_spread = acc.by_chapter.iter().filter(|&&c| c > 0).count() as u32;
        let current_per_kilo = if current_narrative_chars > 0 {
            (current_count as f64 / current_narrative_chars as f64) * 1000.0
        } else {
            0.0
        };
        let total_per_kilo = if total_narrative_chars > 0 {
            (acc.total_count as f64 / total_narrative_chars as f64) * 1000.0
        } else {
            0.0
        };

        let is_spike = current_count >= min_spike_count && current_per_kilo >= min_spike_per_kilo;
        let is_sticky = chapter_count >= 2
            && ((chapter_spread >= min_sticky_chapters
                && acc.total_count >= min_sticky_total_count)
                || (chapter_spread >= 3 && acc.total_count >= 3));

        if is_spike || is_sticky {
            qualified.insert(
                term,
                QualifiedEntry {
                    acc,
                    is_spike,
                    is_sticky,
                    chapter_spread,
                    current_count,
                    current_per_kilo,
                    total_per_kilo,
                },
            );
        }
    }

    // Subsumption: if compound covers >= 80% of part occurrences, drop fragment part
    let mut subsumed: Vec<String> = Vec::new();
    for entry in qualified.values() {
        if !entry.acc.is_compound || entry.acc.parts.is_empty() {
            continue;
        }
        for part in &entry.acc.parts {
            if let Some(part_entry) = qualified.get(part) {
                if (entry.acc.total_count as f64) >= (part_entry.acc.total_count as f64) * 0.8 {
                    subsumed.push(part.clone());
                }
            }
        }
    }
    for part in subsumed {
        qualified.remove(&part);
    }

    let mut ranked: Vec<(String, QualifiedEntry)> = qualified.into_iter().collect();
    ranked.sort_by(|(term_a, a), (term_b, b)| {
        let score_a = a.current_count * 2 + a.acc.total_count + a.chapter_spread * 2;
        let score_b = b.current_count * 2 + b.acc.total_count + b.chapter_spread * 2;
        score_b
            .cmp(&score_a)
            .then_with(|| str_utf16_len(term_b).cmp(&str_utf16_len(term_a)))
            .then_with(|| term_a.cmp(term_b))
    });
    ranked.truncate(max_items);

    let locator = if ranked.is_empty() {
        None
    } else {
        Some(LineColLocator::new(&input.current_chapter.text))
    };

    let mut items = Vec::with_capacity(ranked.len());
    for (term, entry) in ranked {
        let kind = if entry.is_spike && entry.is_sticky {
            "both"
        } else if entry.is_spike {
            "spike"
        } else {
            "sticky"
        };

        let mut chapter_counts = Vec::new();
        for (i, &count) in entry.acc.by_chapter.iter().enumerate() {
            if count > 0 {
                chapter_counts.push(RadarChapterCount {
                    chapter_id: window_chapters[i].chapter_id.clone(),
                    count,
                });
            }
        }

        let loc = locator.as_ref().unwrap();
        let current_chapter_spans = entry
            .acc
            .current_offsets
            .iter()
            .map(|&(s, e)| {
                let (line, column) = loc.locate_byte(&input.current_chapter.text, s);
                let (end_line, end_column) =
                    loc.locate_span_end_byte(&input.current_chapter.text, s, e);
                RepetitionRadarSpan {
                    line,
                    column,
                    end_line,
                    end_column,
                }
            })
            .collect();

        items.push(RepetitionRadarHit {
            term,
            kind: kind.to_string(),
            current_count: entry.current_count,
            current_per_kilo: round2(entry.current_per_kilo),
            total_count: entry.acc.total_count,
            total_per_kilo: round2(entry.total_per_kilo),
            chapter_spread: entry.chapter_spread,
            chapter_counts,
            current_chapter_spans,
        });
    }

    let spike_words: Vec<RepetitionRadarHit> = items
        .iter()
        .filter(|it| it.kind == "spike" || it.kind == "both")
        .cloned()
        .collect();
    let sticky_words: Vec<RepetitionRadarHit> = items
        .iter()
        .filter(|it| it.kind == "sticky" || it.kind == "both")
        .cloned()
        .collect();

    RepetitionRadarReport {
        chapter_id: input.current_chapter.chapter_id.clone(),
        window_chapter_ids: window_chapters
            .iter()
            .map(|c| c.chapter_id.clone())
            .collect(),
        scanned_chars,
        narrative_visible_chars: current_narrative_chars,
        elapsed_ms: round2(started.elapsed().as_secs_f64() * 1000.0),
        items,
        spike_words,
        sticky_words,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn radar_detects_spike_subsumes_parts_and_masks_dialogue_and_names() {
        let ch1 = "沈寒川冷冷盯住前方，瞳孔微缩。他又看了一眼，瞳孔微缩。走廊尽头灯光一闪，瞳孔微缩。沈寒川握紧长刀，瞳孔微缩。沈寒川沉声说：“瞳孔微缩和沈寒川在对话里不算数。”沈寒川又走了一步，瞳孔微缩。";
        let report = scan_cross_chapter_repetition_radar(RepetitionRadarNativeInput {
            current_chapter: RadarChapterInput {
                chapter_id: "ch01".into(),
                text: ch1.into(),
            },
            recent_chapters: None,
            max_recent_chapters: None,
            ignore_terms: Some(vec!["沈寒川".into()]),
            extra_stopwords: None,
            narrative_only: Some(true),
            min_spike_count: Some(4),
            min_spike_per_kilo: Some(1.5),
            min_sticky_chapters: None,
            min_sticky_total_count: None,
            max_items: Some(20),
        });
        assert!(report.items.iter().any(|h| h.term == "瞳孔微缩"));
        assert!(!report.items.iter().any(|h| h.term == "沈寒川" || h.term == "寒川"));
        let hit = report.items.iter().find(|h| h.term == "瞳孔微缩").unwrap();
        // 5 narrative occurrences (the 1 inside quotes is masked)
        assert_eq!(hit.current_count, 5);
        assert_eq!(hit.current_chapter_spans[0].line, 1);
        assert_eq!(hit.current_chapter_spans[0].column, 11);
        assert_eq!(hit.current_chapter_spans[0].end_column, 14);
    }
}
