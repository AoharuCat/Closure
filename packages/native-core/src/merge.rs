use napi_derive::napi;
use rustc_hash::FxHashMap;

pub const DEFAULT_MINIMAL_CONFLICT_WINDOW_CHARS: u32 = 512;
const DEFAULT_MAX_DIFF_CELLS: usize = 250_000;

#[napi(object)]
#[derive(Clone, Debug)]
pub struct CharTextSpan {
    pub start: u32,
    pub end: u32,
    pub label: Option<String>,
}

#[napi(object)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CharDiffHunk {
    pub base_start: u32,
    pub base_end: u32,
    pub replacement: String,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct MinimalOverlapConflictWindow {
    pub index: u32,
    pub overlap_base_start: u32,
    pub overlap_base_end: u32,
    pub window_base_start: u32,
    pub window_base_end: u32,
    pub prefix_context: String,
    pub suffix_context: String,
    pub base_excerpt: String,
    pub main_excerpt: String,
    pub branch_excerpt: String,
    pub locked: Option<bool>,
    pub lock_label: Option<String>,
}

#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct CharThreeWayMergeOptions {
    pub context_window_chars: Option<u32>,
    pub base_locked_spans: Option<Vec<CharTextSpan>>,
    pub max_diff_cells: Option<u32>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct CharThreeWayMergeResult {
    pub ok: bool,
    pub merged_text: String,
    pub strategy: String,
    pub auto_merged_hunk_count: u32,
    pub conflicts: Vec<MinimalOverlapConflictWindow>,
    pub has_locked_violation: bool,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct ConflictResolutionEntry {
    pub index: u32,
    pub replacement: String,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct ApplyResolutionResult {
    pub ok: bool,
    pub merged_text: String,
    pub remaining_conflicts: Vec<MinimalOverlapConflictWindow>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct PreserveAuthorEditsResult {
    pub status: String,
    pub merged_text: String,
    pub auto_merged_hunk_count: Option<u32>,
    pub conflicts: Option<Vec<MinimalOverlapConflictWindow>>,
}

#[derive(Clone, Debug)]
struct InternalHunk {
    base_start: usize,
    base_end: usize,
    replacement: Vec<u16>,
}

struct Cluster {
    start: usize,
    end: usize,
    main: Vec<InternalHunk>,
    branch: Vec<InternalHunk>,
    locked_span: Option<CharTextSpan>,
}

#[inline]
fn is_surr_split(s: &[u16], i: usize) -> bool {
    i > 0
        && i < s.len()
        && (0xDC00..=0xDFFF).contains(&s[i])
        && (0xD800..=0xDBFF).contains(&s[i - 1])
}

#[inline]
fn clamp_surr(s: &[u16], i: usize) -> usize {
    let c = i.min(s.len());
    if is_surr_split(s, c) {
        c - 1
    } else {
        c
    }
}

fn trim_affixes(base: &[u16], target: &[u16]) -> (usize, usize, usize) {
    let lim = base.len().min(target.len());
    let mut p = 0usize;
    while p < lim && base[p] == target[p] {
        p += 1;
    }
    if is_surr_split(base, p) || is_surr_split(target, p) {
        p -= 1;
    }
    let mut s = 0usize;
    let blen = base.len();
    let tlen = target.len();
    while s < lim - p && base[blen - 1 - s] == target[tlen - 1 - s] {
        s += 1;
    }
    if s > 0 && blen - s > p && is_surr_split(base, blen - s) {
        s -= 1;
    }
    (p, blen - s, tlen - s)
}

fn lcs_diff<F>(m: usize, n: usize, eq: F) -> Vec<(usize, usize, usize, usize)>
where
    F: Fn(usize, usize) -> bool,
{
    let stride = n + 1;
    let mut dp = vec![0u32; (m + 1) * stride];
    for i in (0..m).rev() {
        let r = i * stride;
        let nr = (i + 1) * stride;
        for j in (0..n).rev() {
            dp[r + j] = if eq(i, j) {
                dp[nr + j + 1] + 1
            } else {
                dp[nr + j].max(dp[r + j + 1])
            };
        }
    }

    let mut out = Vec::new();
    let mut i = 0usize;
    let mut j = 0usize;
    while i < m || j < n {
        if i < m && j < n && eq(i, j) {
            i += 1;
            j += 1;
            continue;
        }
        let a0 = i;
        let b0 = j;
        while i < m || j < n {
            if i < m && j < n && eq(i, j) {
                break;
            }
            if i < m && (j == n || dp[(i + 1) * stride + j] >= dp[i * stride + j + 1]) {
                i += 1;
            } else if j < n {
                j += 1;
            }
        }
        out.push((a0, i, b0, j));
    }
    out
}

#[inline]
fn is_sent_sep_u16(c: u16) -> bool {
    matches!(
        c,
        0x000A // \n
        | 0x3002 // 。
        | 0xFF01 // ！
        | 0xFF1F // ？
        | 0xFF1B // ；
        | 0x002E // .
        | 0x0021 // !
        | 0x003F // ?
    )
}

#[inline]
fn is_snap_delim_u16(c: u16) -> bool {
    matches!(c, 0x000A | 0x3002 | 0xFF01 | 0xFF1F | 0xFF1B)
}

fn split_tokens<'a>(text: &'a [u16], mode: u8) -> Vec<(&'a [u16], usize, usize)> {
    let mut out = Vec::new();
    let len = text.len();
    let mut cur = 0usize;
    let mut i = 0usize;

    while i < len {
        let is_delim = if mode == 0 {
            is_sent_sep_u16(text[i])
        } else {
            text[i] == 0x000A
        };
        if is_delim {
            let mut end = i + 1;
            while end < len {
                let d = if mode == 0 {
                    is_sent_sep_u16(text[end])
                } else {
                    text[end] == 0x000A
                };
                if !d {
                    break;
                }
                end += 1;
            }
            out.push((&text[cur..end], cur, end));
            cur = end;
            i = end;
        } else {
            i += 1;
        }
    }
    if cur < len {
        out.push((&text[cur..len], cur, len));
    }
    out
}

fn diff_rec(
    base: &[u16],
    target: &[u16],
    off: usize,
    max: usize,
    depth: u8,
) -> Vec<InternalHunk> {
    if base == target {
        return Vec::new();
    }
    let (p, b_end, t_end) = trim_affixes(base, target);
    let a = &base[p..b_end];
    let b = &target[p..t_end];
    let base_off = off + p;
    if a.is_empty() && b.is_empty() {
        return Vec::new();
    }
    if a.is_empty() || b.is_empty() {
        return vec![InternalHunk {
            base_start: base_off,
            base_end: base_off + a.len(),
            replacement: b.to_vec(),
        }];
    }
    if a.len().saturating_mul(b.len()) <= max {
        return lcs_diff(a.len(), b.len(), |i, j| a[i] == b[j])
            .into_iter()
            .map(|(a0, a1, b0, b1)| InternalHunk {
                base_start: base_off + a0,
                base_end: base_off + a1,
                replacement: b[b0..b1].to_vec(),
            })
            .collect();
    }

    for mode in 0..=1u8 {
        let ta = split_tokens(a, mode);
        let tb = split_tokens(b, mode);
        if (ta.len() > 1 || tb.len() > 1) && ta.len().saturating_mul(tb.len()) <= max {
            let mut out = Vec::new();
            for (a0, a1, b0, b1) in lcs_diff(ta.len(), tb.len(), |i, j| ta[i].0 == tb[j].0) {
                let s0 = if a0 < ta.len() {
                    ta[a0].1
                } else if !ta.is_empty() {
                    ta[ta.len() - 1].2
                } else {
                    0
                };
                let s1 = if a1 > a0 { ta[a1 - 1].2 } else { s0 };
                let bs = &a[s0..s1];
                let mut ts = Vec::new();
                for tok in &tb[b0..b1] {
                    ts.extend_from_slice(tok.0);
                }
                if depth < 2
                    && !bs.is_empty()
                    && !ts.is_empty()
                    && (a1 - a0 < ta.len() || b1 - b0 < tb.len())
                {
                    out.extend(diff_rec(bs, &ts, base_off + s0, max, depth + 1));
                } else {
                    out.push(InternalHunk {
                        base_start: base_off + s0,
                        base_end: base_off + s1,
                        replacement: ts,
                    });
                }
            }
            return out;
        }
    }

    vec![InternalHunk {
        base_start: base_off,
        base_end: base_off + a.len(),
        replacement: b.to_vec(),
    }]
}

fn coalesce_close_hunks(base: &[u16], hunks: Vec<InternalHunk>) -> Vec<InternalHunk> {
    if hunks.len() < 2 {
        return hunks;
    }
    let mut iter = hunks.into_iter();
    let mut out = Vec::new();
    if let Some(first) = iter.next() {
        out.push(first);
    }
    for cur in iter {
        let prev = out.last_mut().unwrap();
        let gap = &base[prev.base_end..cur.base_start];
        if gap.len() <= 2 && !gap.iter().any(|&c| is_sent_sep_u16(c)) {
            prev.replacement.extend_from_slice(gap);
            prev.replacement.extend_from_slice(&cur.replacement);
            prev.base_end = cur.base_end;
        } else {
            out.push(cur);
        }
    }
    out
}

fn compute_internal_hunks(base: &[u16], target: &[u16], max_diff_cells: usize) -> Vec<InternalHunk> {
    let lim = if max_diff_cells > 0 {
        max_diff_cells
    } else {
        DEFAULT_MAX_DIFF_CELLS
    };
    coalesce_close_hunks(base, diff_rec(base, target, 0, lim, 0))
}

fn apply_hunks(base: &[u16], hunks: &[InternalHunk], start: usize, end: usize) -> Vec<u16> {
    if hunks.is_empty() {
        return base[start..end].to_vec();
    }
    let mut out = Vec::with_capacity(end.saturating_sub(start));
    let mut cur = start;
    for h in hunks {
        if h.base_start > cur {
            out.extend_from_slice(&base[cur..h.base_start]);
        }
        out.extend_from_slice(&h.replacement);
        cur = h.base_end;
    }
    if cur < end {
        out.extend_from_slice(&base[cur..end]);
    }
    out
}

fn find_intruded_lock<'a>(
    hunks: &[InternalHunk],
    spans: Option<&'a [CharTextSpan]>,
    len: usize,
) -> Option<&'a CharTextSpan> {
    let spans = spans?;
    if spans.is_empty() || hunks.is_empty() {
        return None;
    }
    for h in hunks {
        for sp in spans {
            if sp.label.as_deref() == Some("whole_doc_frontmatter") {
                return Some(sp);
            }
            let s = (sp.start as usize).min(len);
            let e = (sp.end as usize).min(len).max(s);
            if s == e {
                continue;
            }
            let intruded = if h.base_start < h.base_end {
                h.base_start < e && h.base_end > s
            } else {
                (h.base_start > s && h.base_start < e) || (s == 0 && e == len)
            };
            if intruded {
                return Some(sp);
            }
        }
    }
    None
}

fn snap_bound(base: &[u16], raw: usize, anchor: usize, is_start: bool) -> usize {
    if is_start {
        if raw == 0 {
            return 0;
        }
        let lim = raw + (anchor.saturating_sub(raw)) / 2;
        for i in raw..lim {
            if is_snap_delim_u16(base[i]) {
                return clamp_surr(base, i + 1);
            }
        }
        clamp_surr(base, raw)
    } else {
        if raw >= base.len() {
            return base.len();
        }
        let lim = anchor + (raw.saturating_sub(anchor)).div_ceil(2);
        let mut i = raw;
        while i > lim {
            i -= 1;
            if is_snap_delim_u16(base[i]) {
                return clamp_surr(base, i + 1);
            }
        }
        clamp_surr(base, raw)
    }
}

fn build_clusters(
    main_h: &[InternalHunk],
    branch_h: &[InternalHunk],
    spans: Option<&[CharTextSpan]>,
    len: usize,
) -> Vec<Cluster> {
    let mut clusters = Vec::new();
    let mut mi = 0usize;
    let mut bi = 0usize;

    while mi < main_h.len() || bi < branch_h.len() {
        let m_start = main_h.get(mi).map_or(usize::MAX, |h| h.base_start);
        let b_start = branch_h.get(bi).map_or(usize::MAX, |h| h.base_start);
        let start = m_start.min(b_start);
        let mut end = start;
        let mut main = Vec::new();
        let mut branch = Vec::new();

        loop {
            let pm = mi;
            let pb = bi;

            while mi < main_h.len() {
                let h = &main_h[mi];
                let ov = if main.is_empty() && branch.is_empty() {
                    h.base_start == start
                } else {
                    h.base_start < end
                        || (h.base_start == end && (h.base_start == h.base_end || end == start))
                };
                if !ov {
                    break;
                }
                main.push(h.clone());
                if h.base_end > end {
                    end = h.base_end;
                }
                mi += 1;
            }

            while bi < branch_h.len() {
                let h = &branch_h[bi];
                let ov = if main.is_empty() && branch.is_empty() {
                    h.base_start == start
                } else {
                    h.base_start < end
                        || (h.base_start == end && (h.base_start == h.base_end || end == start))
                };
                if !ov {
                    break;
                }
                branch.push(h.clone());
                if h.base_end > end {
                    end = h.base_end;
                }
                bi += 1;
            }

            if mi == pm && bi == pb {
                break;
            }
        }

        let locked_span = find_intruded_lock(&branch, spans, len).cloned();
        clusters.push(Cluster {
            start,
            end,
            main,
            branch,
            locked_span,
        });
    }
    clusters
}

#[inline]
fn u16_to_string(slice: &[u16]) -> String {
    String::from_utf16_lossy(slice)
}

fn execute_merge(
    base_str: &str,
    main_str: &str,
    branch_str: &str,
    options: Option<&CharThreeWayMergeOptions>,
    res_map: Option<&FxHashMap<u32, Vec<u16>>>,
) -> CharThreeWayMergeResult {
    if branch_str == base_str || branch_str == main_str {
        return CharThreeWayMergeResult {
            ok: true,
            merged_text: main_str.to_string(),
            strategy: "identical".to_string(),
            auto_merged_hunk_count: 0,
            conflicts: Vec::new(),
            has_locked_violation: false,
        };
    }

    let base: Vec<u16> = base_str.encode_utf16().collect();
    let main: Vec<u16> = main_str.encode_utf16().collect();
    let branch: Vec<u16> = branch_str.encode_utf16().collect();

    let max_cells = options
        .and_then(|o| o.max_diff_cells)
        .map(|v| v as usize)
        .filter(|&v| v > 0)
        .unwrap_or(DEFAULT_MAX_DIFF_CELLS);
    let ctx = options
        .and_then(|o| o.context_window_chars)
        .unwrap_or(DEFAULT_MINIMAL_CONFLICT_WINDOW_CHARS) as usize;
    let locked_spans = options.and_then(|o| o.base_locked_spans.as_deref());

    let branch_h = compute_internal_hunks(&base, &branch, max_cells);
    let main_is_base = main == base;
    let main_h = if main_is_base {
        Vec::new()
    } else {
        compute_internal_hunks(&base, &main, max_cells)
    };

    if main_is_base && find_intruded_lock(&branch_h, locked_spans, base.len()).is_none() {
        return CharThreeWayMergeResult {
            ok: true,
            merged_text: branch_str.to_string(),
            strategy: "fast_forward".to_string(),
            auto_merged_hunk_count: branch_h.len() as u32,
            conflicts: Vec::new(),
            has_locked_violation: false,
        };
    }

    let mut out_u16: Vec<u16> = Vec::with_capacity(base.len().max(main.len()).max(branch.len()));
    let mut conflicts = Vec::new();
    let mut cur = 0usize;
    let mut auto_merged = 0u32;
    let mut has_lock = false;
    let mut ord = 0u32;

    for c in build_clusters(&main_h, &branch_h, locked_spans, base.len()) {
        if c.start > cur {
            out_u16.extend_from_slice(&base[cur..c.start]);
        }
        let m_ex = apply_hunks(&base, &c.main, c.start, c.end);
        let b_ex = apply_hunks(&base, &c.branch, c.start, c.end);
        let is_lock = c.locked_span.is_some();

        if is_lock || (!c.main.is_empty() && !c.branch.is_empty() && m_ex != b_ex) {
            let idx = ord;
            ord += 1;
            if let Some(replacement) = res_map.and_then(|m| m.get(&idx)) {
                out_u16.extend_from_slice(replacement);
            } else {
                if is_lock {
                    has_lock = true;
                }
                let ws = snap_bound(&base, c.start.saturating_sub(ctx), c.start, true);
                let we = snap_bound(&base, (c.end + ctx).min(base.len()), c.end, false);
                let (locked, lock_label) = match c.locked_span {
                    Some(sp) => (Some(true), sp.label),
                    None => (None, None),
                };
                conflicts.push(MinimalOverlapConflictWindow {
                    index: idx,
                    overlap_base_start: c.start as u32,
                    overlap_base_end: c.end as u32,
                    window_base_start: ws as u32,
                    window_base_end: we as u32,
                    prefix_context: u16_to_string(&base[ws..c.start]),
                    suffix_context: u16_to_string(&base[c.end..we]),
                    base_excerpt: u16_to_string(&base[c.start..c.end]),
                    main_excerpt: u16_to_string(&m_ex),
                    branch_excerpt: u16_to_string(&b_ex),
                    locked,
                    lock_label,
                });
                out_u16.extend_from_slice(&m_ex);
            }
        } else if !c.branch.is_empty() {
            out_u16.extend_from_slice(&b_ex);
            auto_merged += c.branch.len() as u32;
        } else {
            out_u16.extend_from_slice(&m_ex);
        }
        cur = c.end;
    }

    if cur < base.len() {
        out_u16.extend_from_slice(&base[cur..]);
    }

    let ok = conflicts.is_empty();
    CharThreeWayMergeResult {
        ok,
        merged_text: u16_to_string(&out_u16),
        strategy: if ok {
            "char_auto_merged".to_string()
        } else {
            "conflict".to_string()
        },
        auto_merged_hunk_count: auto_merged,
        conflicts,
        has_locked_violation: has_lock,
    }
}

#[napi]
pub fn compute_bounded_char_diff_hunks(
    base: String,
    target: String,
    max_diff_cells: Option<u32>,
) -> Vec<CharDiffHunk> {
    let base_u16: Vec<u16> = base.encode_utf16().collect();
    let target_u16: Vec<u16> = target.encode_utf16().collect();
    let lim = max_diff_cells
        .map(|v| v as usize)
        .filter(|&v| v > 0)
        .unwrap_or(DEFAULT_MAX_DIFF_CELLS);
    compute_internal_hunks(&base_u16, &target_u16, lim)
        .into_iter()
        .map(|h| CharDiffHunk {
            base_start: h.base_start as u32,
            base_end: h.base_end as u32,
            replacement: u16_to_string(&h.replacement),
        })
        .collect()
}

#[napi]
pub fn merge_text_char_level_three_way(
    base: String,
    main: String,
    branch: String,
    options: Option<CharThreeWayMergeOptions>,
) -> CharThreeWayMergeResult {
    execute_merge(&base, &main, &branch, options.as_ref(), None)
}

#[napi]
pub fn apply_minimal_window_resolution(
    base: String,
    main: String,
    branch: String,
    resolutions: Vec<ConflictResolutionEntry>,
    options: Option<CharThreeWayMergeOptions>,
) -> ApplyResolutionResult {
    let mut map: FxHashMap<u32, Vec<u16>> = FxHashMap::default();
    for entry in resolutions {
        map.insert(entry.index, entry.replacement.encode_utf16().collect());
    }
    let r = execute_merge(&base, &main, &branch, options.as_ref(), Some(&map));
    ApplyResolutionResult {
        ok: r.ok,
        merged_text: r.merged_text,
        remaining_conflicts: r.conflicts,
    }
}

#[napi]
pub fn preserve_author_edits_on_rederive(
    base: String,
    current_with_author_edits: String,
    rederived: String,
    options: Option<CharThreeWayMergeOptions>,
) -> PreserveAuthorEditsResult {
    let r = execute_merge(
        &base,
        &current_with_author_edits,
        &rederived,
        options.as_ref(),
        None,
    );
    if r.ok && !r.has_locked_violation {
        PreserveAuthorEditsResult {
            status: "preserved".to_string(),
            merged_text: r.merged_text,
            auto_merged_hunk_count: Some(r.auto_merged_hunk_count),
            conflicts: None,
        }
    } else {
        PreserveAuthorEditsResult {
            status: "conflict_needs_review".to_string(),
            merged_text: r.merged_text,
            auto_merged_hunk_count: None,
            conflicts: Some(r.conflicts),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn auto_merges_disjoint_and_preserves_surrogates() {
        let base = "序幕🔥星海远征开始。尾声🌌归航结束。";
        let main = "序幕🔥星海远征正式开始。尾声🌌归航结束。";
        let branch = "序幕🔥星海远征开始。尾声🌌全员归航结束。";
        let r = execute_merge(base, main, branch, None, None);
        assert!(r.ok);
        assert_eq!(r.strategy, "char_auto_merged");
        assert_eq!(r.merged_text, "序幕🔥星海远征正式开始。尾声🌌全员归航结束。");
    }

    #[test]
    fn lock_guard_blocks_fast_forward_and_whole_doc() {
        let locked = "<!-- LOCKED -->\n世界铁律：绝不允许时间倒流复活亡者。\n<!-- /LOCKED -->";
        let writable = "\n普通设定：北境冬季长达六个月。";
        let base = format!("{locked}{writable}");
        let tamper = format!("{}{writable}", locked.replace("绝不允许", "允许消耗灵石"));
        let opts = CharThreeWayMergeOptions {
            context_window_chars: None,
            max_diff_cells: None,
            base_locked_spans: Some(vec![CharTextSpan {
                start: 0,
                end: locked.encode_utf16().count() as u32,
                label: Some("comment_fence".to_string()),
            }]),
        };
        let blocked = execute_merge(&base, &base, &tamper, Some(&opts), None);
        assert!(!blocked.ok);
        assert!(blocked.has_locked_violation);
        assert_eq!(blocked.strategy, "conflict");
        assert_eq!(blocked.conflicts.len(), 1);
        assert_eq!(blocked.conflicts[0].locked, Some(true));
        assert_eq!(
            blocked.conflicts[0].lock_label.as_deref(),
            Some("comment_fence")
        );

        let append = format!("{base}\n追加一句。");
        let whole_opts = CharThreeWayMergeOptions {
            context_window_chars: None,
            max_diff_cells: None,
            base_locked_spans: Some(vec![CharTextSpan {
                start: 0,
                end: base.encode_utf16().count() as u32,
                label: Some("whole_doc_frontmatter".to_string()),
            }]),
        };
        let whole_blocked = execute_merge(&base, &base, &append, Some(&whole_opts), None);
        assert!(!whole_blocked.ok);
        assert!(whole_blocked.has_locked_violation);
    }

    #[test]
    fn symmetric_pure_insert_and_replace_conflict() {
        let base = "甲乙丙丁戊";
        let ins = "甲乙【插】丙丁戊";
        let rep = "甲乙新段戊";
        let fwd = execute_merge(base, ins, rep, None, None);
        let rev = execute_merge(base, rep, ins, None, None);
        assert!(!fwd.ok && !rev.ok);
        assert_eq!(fwd.conflicts.len(), 1);
        assert_eq!(rev.conflicts.len(), 1);
    }
}
