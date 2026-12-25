use std::cmp::Ordering;
use std::collections::BinaryHeap;

use napi::bindgen_prelude::{Buffer, Float32Array};
use napi_derive::napi;
use rayon::prelude::*;
use rustc_hash::{FxHashMap, FxHashSet};

// ── Public N-API Types ──

#[napi(object)]
#[derive(Clone, Debug)]
pub struct CosineTopKHit {
    pub index: u32,
    pub cosine: f64,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct CauchyDedupResult {
    pub kept_indices: Vec<u32>,
    pub pruned_count: u32,
    pub early_exits: u32,
    pub unvectorized_retained_count: u32,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct RrfArmInput {
    pub weight: f64,
    pub keys: Vec<String>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct RrfKeyMultiplier {
    pub key: String,
    pub multiplier: f64,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct RrfFusedEntry {
    pub key: String,
    pub score: f64,
}

// ── SIMD / 8-Way Unrolled Little-Endian Float32 Kernels ──

#[inline(always)]
fn read_f32_le(bytes: &[u8], idx: usize) -> f32 {
    let off = idx * 4;
    f32::from_le_bytes([bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]])
}

#[cfg(any(target_arch = "x86", target_arch = "x86_64"))]
#[target_feature(enable = "avx2,fma")]
unsafe fn dot_unit_avx2_fma(query: &[f32], cand_bytes: &[u8]) -> f32 {
    #[cfg(target_arch = "x86")]
    use std::arch::x86::*;
    #[cfg(target_arch = "x86_64")]
    use std::arch::x86_64::*;

    let dim = query.len();
    let q_ptr = query.as_ptr();
    let c_ptr = cand_bytes.as_ptr() as *const f32;

    let mut acc0 = _mm256_setzero_ps();
    let mut acc1 = _mm256_setzero_ps();
    let mut acc2 = _mm256_setzero_ps();
    let mut acc3 = _mm256_setzero_ps();

    let mut i = 0usize;
    while i + 32 <= dim {
        let q0 = _mm256_loadu_ps(q_ptr.add(i));
        let c0 = _mm256_loadu_ps(c_ptr.add(i));
        acc0 = _mm256_fmadd_ps(q0, c0, acc0);

        let q1 = _mm256_loadu_ps(q_ptr.add(i + 8));
        let c1 = _mm256_loadu_ps(c_ptr.add(i + 8));
        acc1 = _mm256_fmadd_ps(q1, c1, acc1);

        let q2 = _mm256_loadu_ps(q_ptr.add(i + 16));
        let c2 = _mm256_loadu_ps(c_ptr.add(i + 16));
        acc2 = _mm256_fmadd_ps(q2, c2, acc2);

        let q3 = _mm256_loadu_ps(q_ptr.add(i + 24));
        let c3 = _mm256_loadu_ps(c_ptr.add(i + 24));
        acc3 = _mm256_fmadd_ps(q3, c3, acc3);

        i += 32;
    }

    while i + 8 <= dim {
        let q0 = _mm256_loadu_ps(q_ptr.add(i));
        let c0 = _mm256_loadu_ps(c_ptr.add(i));
        acc0 = _mm256_fmadd_ps(q0, c0, acc0);
        i += 8;
    }

    acc0 = _mm256_add_ps(_mm256_add_ps(acc0, acc1), _mm256_add_ps(acc2, acc3));
    let hi128 = _mm256_extractf128_ps(acc0, 1);
    let lo128 = _mm256_castps256_ps128(acc0);
    let sum128 = _mm_add_ps(lo128, hi128);
    let shuf = _mm_movehdup_ps(sum128);
    let sums = _mm_add_ps(sum128, shuf);
    let shuf2 = _mm_movehl_ps(shuf, sums);
    let mut sum = _mm_cvtss_f32(_mm_add_ss(sums, shuf2));

    while i < dim {
        sum += *q_ptr.add(i) * read_f32_le(cand_bytes, i);
        i += 1;
    }
    sum
}

#[cfg(any(target_arch = "x86", target_arch = "x86_64"))]
#[target_feature(enable = "avx2,fma")]
unsafe fn dot_and_norm_avx2_fma(query: &[f32], cand_bytes: &[u8]) -> (f32, f32) {
    #[cfg(target_arch = "x86")]
    use std::arch::x86::*;
    #[cfg(target_arch = "x86_64")]
    use std::arch::x86_64::*;

    let dim = query.len();
    let q_ptr = query.as_ptr();
    let c_ptr = cand_bytes.as_ptr() as *const f32;

    let mut d0 = _mm256_setzero_ps();
    let mut d1 = _mm256_setzero_ps();
    let mut n0 = _mm256_setzero_ps();
    let mut n1 = _mm256_setzero_ps();

    let mut i = 0usize;
    while i + 16 <= dim {
        let q0 = _mm256_loadu_ps(q_ptr.add(i));
        let c0 = _mm256_loadu_ps(c_ptr.add(i));
        d0 = _mm256_fmadd_ps(q0, c0, d0);
        n0 = _mm256_fmadd_ps(c0, c0, n0);

        let q1 = _mm256_loadu_ps(q_ptr.add(i + 8));
        let c1 = _mm256_loadu_ps(c_ptr.add(i + 8));
        d1 = _mm256_fmadd_ps(q1, c1, d1);
        n1 = _mm256_fmadd_ps(c1, c1, n1);

        i += 16;
    }

    while i + 8 <= dim {
        let q0 = _mm256_loadu_ps(q_ptr.add(i));
        let c0 = _mm256_loadu_ps(c_ptr.add(i));
        d0 = _mm256_fmadd_ps(q0, c0, d0);
        n0 = _mm256_fmadd_ps(c0, c0, n0);
        i += 8;
    }

    let hsum = |v: __m256| -> f32 {
        let hi = _mm256_extractf128_ps(v, 1);
        let lo = _mm256_castps256_ps128(v);
        let s1 = _mm_add_ps(lo, hi);
        let s2 = _mm_add_ps(s1, _mm_movehdup_ps(s1));
        _mm_cvtss_f32(_mm_add_ss(s2, _mm_movehl_ps(s2, s2)))
    };

    let mut dot = hsum(_mm256_add_ps(d0, d1));
    let mut norm_sq = hsum(_mm256_add_ps(n0, n1));

    while i < dim {
        let cv = read_f32_le(cand_bytes, i);
        dot += *q_ptr.add(i) * cv;
        norm_sq += cv * cv;
        i += 1;
    }
    (dot, norm_sq)
}

#[inline]
fn dot_unit_scalar_unrolled(query: &[f32], cand_bytes: &[u8]) -> f32 {
    let dim = query.len();
    let mut s0 = 0.0f32;
    let mut s1 = 0.0f32;
    let mut s2 = 0.0f32;
    let mut s3 = 0.0f32;
    let mut s4 = 0.0f32;
    let mut s5 = 0.0f32;
    let mut s6 = 0.0f32;
    let mut s7 = 0.0f32;
    let mut i = 0usize;
    while i + 8 <= dim {
        s0 += query[i] * read_f32_le(cand_bytes, i);
        s1 += query[i + 1] * read_f32_le(cand_bytes, i + 1);
        s2 += query[i + 2] * read_f32_le(cand_bytes, i + 2);
        s3 += query[i + 3] * read_f32_le(cand_bytes, i + 3);
        s4 += query[i + 4] * read_f32_le(cand_bytes, i + 4);
        s5 += query[i + 5] * read_f32_le(cand_bytes, i + 5);
        s6 += query[i + 6] * read_f32_le(cand_bytes, i + 6);
        s7 += query[i + 7] * read_f32_le(cand_bytes, i + 7);
        i += 8;
    }
    let mut sum = (s0 + s1) + (s2 + s3) + (s4 + s5) + (s6 + s7);
    while i < dim {
        sum += query[i] * read_f32_le(cand_bytes, i);
        i += 1;
    }
    sum
}

#[inline]
fn dot_and_norm_scalar_unrolled(query: &[f32], cand_bytes: &[u8]) -> (f32, f32) {
    let dim = query.len();
    let mut d0 = 0.0f32;
    let mut d1 = 0.0f32;
    let mut d2 = 0.0f32;
    let mut d3 = 0.0f32;
    let mut n0 = 0.0f32;
    let mut n1 = 0.0f32;
    let mut n2 = 0.0f32;
    let mut n3 = 0.0f32;
    let mut i = 0usize;
    while i + 4 <= dim {
        let c0 = read_f32_le(cand_bytes, i);
        let c1 = read_f32_le(cand_bytes, i + 1);
        let c2 = read_f32_le(cand_bytes, i + 2);
        let c3 = read_f32_le(cand_bytes, i + 3);
        d0 += query[i] * c0;
        d1 += query[i + 1] * c1;
        d2 += query[i + 2] * c2;
        d3 += query[i + 3] * c3;
        n0 += c0 * c0;
        n1 += c1 * c1;
        n2 += c2 * c2;
        n3 += c3 * c3;
        i += 4;
    }
    let mut dot = (d0 + d1) + (d2 + d3);
    let mut norm_sq = (n0 + n1) + (n2 + n3);
    while i < dim {
        let c = read_f32_le(cand_bytes, i);
        dot += query[i] * c;
        norm_sq += c * c;
        i += 1;
    }
    (dot, norm_sq)
}

#[inline]
fn has_avx2_fma() -> bool {
    #[cfg(any(target_arch = "x86", target_arch = "x86_64"))]
    {
        is_x86_feature_detected!("avx2") && is_x86_feature_detected!("fma")
    }
    #[cfg(not(any(target_arch = "x86", target_arch = "x86_64")))]
    {
        false
    }
}

#[inline]
fn compute_cosine_bytes(
    query_unit: &[f32],
    cand_bytes: &[u8],
    pre_normalized: bool,
    use_avx2: bool,
) -> Option<f64> {
    if cand_bytes.len() != query_unit.len() * 4 {
        return None;
    }
    if pre_normalized {
        let dot = if use_avx2 {
            #[cfg(any(target_arch = "x86", target_arch = "x86_64"))]
            unsafe {
                dot_unit_avx2_fma(query_unit, cand_bytes)
            }
            #[cfg(not(any(target_arch = "x86", target_arch = "x86_64")))]
            {
                dot_unit_scalar_unrolled(query_unit, cand_bytes)
            }
        } else {
            dot_unit_scalar_unrolled(query_unit, cand_bytes)
        };
        if dot.is_finite() {
            Some(dot as f64)
        } else {
            None
        }
    } else {
        let (dot, norm_sq) = if use_avx2 {
            #[cfg(any(target_arch = "x86", target_arch = "x86_64"))]
            unsafe {
                dot_and_norm_avx2_fma(query_unit, cand_bytes)
            }
            #[cfg(not(any(target_arch = "x86", target_arch = "x86_64")))]
            {
                dot_and_norm_scalar_unrolled(query_unit, cand_bytes)
            }
        } else {
            dot_and_norm_scalar_unrolled(query_unit, cand_bytes)
        };
        let norm_sq64 = norm_sq as f64;
        if !dot.is_finite() || !norm_sq64.is_finite() || norm_sq64 <= 1e-12 {
            return None;
        }
        Some((dot as f64) / norm_sq64.sqrt())
    }
}

fn normalize_slice_l2(vec: &[f32]) -> Option<Vec<f32>> {
    if vec.is_empty() {
        return None;
    }
    let mut norm_sq = 0.0f64;
    for &v in vec {
        if !v.is_finite() {
            return None;
        }
        let vf = v as f64;
        norm_sq += vf * vf;
    }
    if norm_sq <= 1e-12 {
        return None;
    }
    let inv = 1.0 / norm_sq.sqrt();
    let mut out = Vec::with_capacity(vec.len());
    for &v in vec {
        out.push(((v as f64) * inv) as f32);
    }
    Some(out)
}

fn normalize_le_bytes_l2(bytes: &[u8], dim: usize) -> Option<Vec<f32>> {
    if dim == 0 || bytes.len() != dim * 4 {
        return None;
    }
    let mut norm_sq = 0.0f64;
    for i in 0..dim {
        let v = read_f32_le(bytes, i);
        if !v.is_finite() {
            return None;
        }
        let vf = v as f64;
        norm_sq += vf * vf;
    }
    if norm_sq <= 1e-12 {
        return None;
    }
    let inv = 1.0 / norm_sq.sqrt();
    let mut out = Vec::with_capacity(dim);
    for i in 0..dim {
        out.push(((read_f32_le(bytes, i) as f64) * inv) as f32);
    }
    Some(out)
}

// ── Min-Heap Wrapper for Deterministic Top-K (cosine DESC, index ASC) ──

#[derive(Clone, Copy, Debug)]
struct MinTopKEntry {
    index: u32,
    cosine: f64,
}

impl PartialEq for MinTopKEntry {
    fn eq(&self, other: &Self) -> bool {
        self.index == other.index && self.cosine.to_bits() == other.cosine.to_bits()
    }
}
impl Eq for MinTopKEntry {}

// BinaryHeap is a max-heap, so order WORSE items (lower cosine, or higher index on tie) as GREATER
// so `peek()` is always the worst item in our top-K heap!
impl Ord for MinTopKEntry {
    fn cmp(&self, other: &Self) -> Ordering {
        other
            .cosine
            .total_cmp(&self.cosine)
            .then_with(|| self.index.cmp(&other.index))
    }
}
impl PartialOrd for MinTopKEntry {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

#[inline]
fn heap_push_bounded(heap: &mut BinaryHeap<MinTopKEntry>, entry: MinTopKEntry, k: usize) {
    if heap.len() < k {
        heap.push(entry);
    } else if let Some(&worst) = heap.peek() {
        // Entry is strictly better than worst iff entry < worst under MinTopKEntry ordering
        if entry < worst {
            heap.pop();
            heap.push(entry);
        }
    }
}

// ── Exported N-API Functions ──

#[napi]
pub fn normalize_vector_l2(vec: Float32Array) -> Option<Float32Array> {
    normalize_slice_l2(vec.as_ref()).map(Float32Array::new)
}

fn batch_cosine_top_k_slices(
    query: &[f32],
    candidates: &[&[u8]],
    dim: usize,
    top_k: usize,
    min_cosine: f64,
    pre_normalized: bool,
) -> Vec<CosineTopKHit> {
    if dim == 0 || top_k == 0 || query.len() != dim || candidates.is_empty() {
        return Vec::new();
    }
    let query_unit = if pre_normalized {
        if !query.iter().all(|v| v.is_finite()) {
            return Vec::new();
        }
        query.to_vec()
    } else {
        match normalize_slice_l2(query) {
            Some(u) => u,
            None => return Vec::new(),
        }
    };

    let use_avx2 = has_avx2_fma();
    let k = top_k.min(candidates.len());

    let mut final_heap: BinaryHeap<MinTopKEntry> = if candidates.len() >= 512 {
        candidates
            .par_iter()
            .enumerate()
            .fold(
                || BinaryHeap::with_capacity(k + 1),
                |mut heap, (idx, blob)| {
                    if let Some(cos) =
                        compute_cosine_bytes(&query_unit, blob, pre_normalized, use_avx2)
                    {
                        if cos >= min_cosine {
                            heap_push_bounded(
                                &mut heap,
                                MinTopKEntry {
                                    index: idx as u32,
                                    cosine: cos,
                                },
                                k,
                            );
                        }
                    }
                    heap
                },
            )
            .reduce(
                || BinaryHeap::with_capacity(k + 1),
                |mut a, b| {
                    for entry in b {
                        heap_push_bounded(&mut a, entry, k);
                    }
                    a
                },
            )
    } else {
        let mut heap = BinaryHeap::with_capacity(k + 1);
        for (idx, blob) in candidates.iter().enumerate() {
            if let Some(cos) = compute_cosine_bytes(&query_unit, blob, pre_normalized, use_avx2) {
                if cos >= min_cosine {
                    heap_push_bounded(
                        &mut heap,
                        MinTopKEntry {
                            index: idx as u32,
                            cosine: cos,
                        },
                        k,
                    );
                }
            }
        }
        heap
    };

    let mut out: Vec<CosineTopKHit> = Vec::with_capacity(final_heap.len());
    while let Some(e) = final_heap.pop() {
        out.push(CosineTopKHit {
            index: e.index,
            cosine: e.cosine,
        });
    }
    // Sort deterministically: cosine DESC, index ASC
    out.sort_by(|a, b| {
        b.cosine
            .total_cmp(&a.cosine)
            .then_with(|| a.index.cmp(&b.index))
    });
    out
}

#[napi]
pub fn batch_cosine_top_k(
    query: Float32Array,
    candidate_blobs: Vec<Buffer>,
    dim: u32,
    top_k: u32,
    min_cosine: f64,
    pre_normalized: Option<bool>,
) -> Vec<CosineTopKHit> {
    let slices: Vec<&[u8]> = candidate_blobs.iter().map(|b| b.as_ref()).collect();
    batch_cosine_top_k_slices(
        query.as_ref(),
        &slices,
        dim as usize,
        top_k as usize,
        min_cosine,
        pre_normalized.unwrap_or(false),
    )
}

fn compute_residual_impl(
    query_unit: &[f32],
    primary_blobs: &[&[u8]],
    alpha: f64,
    min_residual_norm: f64,
) -> Option<Vec<f32>> {
    if query_unit.is_empty() || primary_blobs.is_empty() {
        return None;
    }
    let dim = query_unit.len();
    let mut centroid_raw = vec![0.0f32; dim];
    let mut valid_count = 0usize;

    for blob in primary_blobs {
        if let Some(unit) = normalize_le_bytes_l2(blob, dim) {
            for i in 0..dim {
                centroid_raw[i] += unit[i];
            }
            valid_count += 1;
        }
    }
    if valid_count == 0 {
        return None;
    }
    let centroid_unit = normalize_slice_l2(&centroid_raw)?;

    let mut dot = 0.0f64;
    for i in 0..dim {
        dot += (query_unit[i] as f64) * (centroid_unit[i] as f64);
    }
    let proj = dot.max(0.0);
    let clamped_alpha = alpha.clamp(0.1, 1.0);

    let mut residual = vec![0.0f32; dim];
    let mut norm_sq = 0.0f64;
    for i in 0..dim {
        let val = (query_unit[i] as f64) - clamped_alpha * proj * (centroid_unit[i] as f64);
        residual[i] = val as f32;
        norm_sq += val * val;
    }
    let norm = norm_sq.sqrt();
    if !norm.is_finite() || norm < min_residual_norm {
        return None;
    }
    for v in &mut residual {
        *v = ((*v as f64) / norm) as f32;
    }
    Some(residual)
}

#[napi]
pub fn compute_residual_query_vector(
    query_unit: Float32Array,
    primary_blobs: Vec<Buffer>,
    alpha: Option<f64>,
    min_residual_norm: Option<f64>,
) -> Option<Float32Array> {
    let slices: Vec<&[u8]> = primary_blobs.iter().map(|b| b.as_ref()).collect();
    compute_residual_impl(
        query_unit.as_ref(),
        &slices,
        alpha.unwrap_or(0.85),
        min_residual_norm.unwrap_or(0.12),
    )
    .map(Float32Array::new)
}

struct UnitWithSuffix {
    unit: Vec<f32>,
    suffix_norm: Vec<f32>,
}

fn build_unit_with_suffix(bytes: &[u8], dim: usize) -> Option<UnitWithSuffix> {
    let unit = normalize_le_bytes_l2(bytes, dim)?;
    let mut suffix_norm = vec![0.0f32; dim + 1];
    let mut tail_sq = 0.0f64;
    for i in (0..dim).rev() {
        let v = unit[i] as f64;
        tail_sq += v * v;
        suffix_norm[i] = tail_sq.sqrt() as f32;
    }
    suffix_norm[dim] = 0.0;
    Some(UnitWithSuffix { unit, suffix_norm })
}

#[inline]
fn is_cosine_above_threshold_pruned(
    a: &UnitWithSuffix,
    b: &UnitWithSuffix,
    threshold: f64,
    stride: usize,
) -> (bool, bool) {
    let dim = a.unit.len();
    if dim != b.unit.len() {
        return (false, false);
    }
    let mut partial_dot = 0.0f64;
    let mut i = 0usize;
    while i < dim {
        let end = (i + stride).min(dim);
        for j in i..end {
            partial_dot += (a.unit[j] as f64) * (b.unit[j] as f64);
        }
        i = end;
        if i < dim {
            let max_rem = (a.suffix_norm[i] as f64) * (b.suffix_norm[i] as f64);
            if partial_dot + max_rem < threshold - 1e-7 {
                return (false, true);
            }
            if partial_dot - max_rem >= threshold + 1e-7 {
                return (true, true);
            }
        }
    }
    (partial_dot >= threshold, false)
}

fn cauchy_dedup_impl(
    vectors: &[Option<&[u8]>],
    dim: usize,
    cosine_threshold: f64,
    block_size: usize,
    limit: Option<usize>,
) -> CauchyDedupResult {
    let stride = block_size.max(1);
    let mut kept_indices: Vec<u32> = Vec::with_capacity(vectors.len());
    let mut kept_vecs: Vec<UnitWithSuffix> = Vec::new();
    let mut pruned_count = 0u32;
    let mut early_exits = 0u32;
    let mut unvectorized_retained_count = 0u32;

    for (idx, opt_bytes) in vectors.iter().enumerate() {
        let Some(bytes) = opt_bytes else {
            // HARD INVARIANT: unvectorized items are NEVER dropped
            kept_indices.push(idx as u32);
            unvectorized_retained_count += 1;
            continue;
        };
        let Some(vec) = build_unit_with_suffix(bytes, dim) else {
            kept_indices.push(idx as u32);
            unvectorized_retained_count += 1;
            continue;
        };

        let mut is_dup = false;
        for existing in &kept_vecs {
            let (above, early) =
                is_cosine_above_threshold_pruned(&vec, existing, cosine_threshold, stride);
            if early {
                early_exits += 1;
            }
            if above {
                is_dup = true;
                break;
            }
        }
        if is_dup {
            pruned_count += 1;
            continue;
        }
        kept_indices.push(idx as u32);
        kept_vecs.push(vec);
    }

    if let Some(lim) = limit {
        kept_indices.truncate(lim);
    }

    CauchyDedupResult {
        kept_indices,
        pruned_count,
        early_exits,
        unvectorized_retained_count,
    }
}

#[napi]
pub fn cauchy_schwarz_dedup_indices(
    vectors: Vec<Option<Buffer>>,
    dim: u32,
    cosine_threshold: f64,
    block_size: Option<u32>,
    limit: Option<u32>,
) -> CauchyDedupResult {
    let slices: Vec<Option<&[u8]>> = vectors.iter().map(|o| o.as_deref()).collect();
    cauchy_dedup_impl(
        &slices,
        dim as usize,
        cosine_threshold,
        block_size.unwrap_or(16) as usize,
        limit.map(|v| v as usize),
    )
}

#[napi]
pub fn fuse_rrf_rankings(
    arms: Vec<RrfArmInput>,
    k: f64,
    multipliers: Option<Vec<RrfKeyMultiplier>>,
    limit: Option<u32>,
) -> Vec<RrfFusedEntry> {
    let mut scores: FxHashMap<String, f64> = FxHashMap::default();
    for arm in &arms {
        if !arm.weight.is_finite() || arm.weight == 0.0 {
            continue;
        }
        let mut seen_in_arm: FxHashSet<&str> = FxHashSet::default();
        for (idx, key) in arm.keys.iter().enumerate() {
            if !seen_in_arm.insert(key.as_str()) {
                continue;
            }
            let rank = (idx + 1) as f64;
            let delta = arm.weight / (k + rank);
            *scores.entry(key.clone()).or_insert(0.0) += delta;
        }
    }

    if let Some(mults) = multipliers {
        let mut mult_map: FxHashMap<String, f64> = FxHashMap::default();
        for m in mults {
            mult_map.insert(m.key, m.multiplier);
        }
        for (key, score) in &mut scores {
            if let Some(&mul) = mult_map.get(key) {
                *score *= mul;
            }
        }
    }

    let mut out: Vec<RrfFusedEntry> = scores
        .into_iter()
        .map(|(key, score)| RrfFusedEntry { key, score })
        .collect();
    out.sort_by(|a, b| {
        b.score
            .total_cmp(&a.score)
            .then_with(|| a.key.cmp(&b.key))
    });
    if let Some(lim) = limit {
        out.truncate(lim as usize);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn to_le_bytes(v: &[f32]) -> Vec<u8> {
        let mut out = Vec::with_capacity(v.len() * 4);
        for &x in v {
            out.extend_from_slice(&x.to_le_bytes());
        }
        out
    }

    #[test]
    fn batch_cosine_top_k_matches_exact_ranking() {
        let q = [1.0f32, 0.0, 0.0, 0.0];
        let b0 = to_le_bytes(&[0.5, 0.5, 0.0, 0.0]);
        let b1 = to_le_bytes(&[1.0, 0.0, 0.0, 0.0]);
        let b2 = to_le_bytes(&[0.0, 1.0, 0.0, 0.0]);
        let b3 = to_le_bytes(&[0.9, 0.1, 0.0, 0.0]);
        let slices: Vec<&[u8]> = vec![&b0, &b1, &b2, &b3];
        let hits = batch_cosine_top_k_slices(&q, &slices, 4, 2, 0.5, false);
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].index, 1);
        assert!((hits[0].cosine - 1.0).abs() < 1e-6);
        assert_eq!(hits[1].index, 3);
    }

    #[test]
    fn cauchy_dedup_never_drops_unvectorized_and_prunes_near_duplicates() {
        let mut v1 = vec![0.0f32; 64];
        v1[0] = 1.0;
        let mut v2 = vec![0.0f32; 64];
        v2[0] = 0.99;
        v2[1] = 0.1;
        let mut v3 = vec![0.0f32; 64];
        v3[63] = 1.0;

        let b1 = to_le_bytes(&v1);
        let b2 = to_le_bytes(&v2);
        let b3 = to_le_bytes(&v3);

        let inputs: Vec<Option<&[u8]>> = vec![Some(&b1), None, Some(&b2), Some(&b3), None];
        let res = cauchy_dedup_impl(&inputs, 64, 0.92, 16, None);
        assert_eq!(res.kept_indices, vec![0, 1, 3, 4]);
        assert_eq!(res.pruned_count, 1);
        assert_eq!(res.unvectorized_retained_count, 2);
        assert!(res.early_exits >= 1);
    }

    #[test]
    fn residual_vector_is_orthogonal_when_alpha_one() {
        let q = [0.6f32, 0.8, 0.0, 0.0];
        let p = to_le_bytes(&[1.0, 0.0, 0.0, 0.0]);
        let r = compute_residual_impl(&q, &[&p], 1.0, 0.1).unwrap();
        assert!(r[0].abs() < 1e-6);
        assert!((r[1] - 1.0).abs() < 1e-6);
    }

    #[test]
    fn fuse_rrf_deterministic_order() {
        let fused = fuse_rrf_rankings(
            vec![
                RrfArmInput {
                    weight: 1.0,
                    keys: vec!["a".into(), "b".into()],
                },
                RrfArmInput {
                    weight: 1.0,
                    keys: vec!["b".into(), "a".into()],
                },
            ],
            60.0,
            None,
            None,
        );
        assert_eq!(fused.len(), 2);
        // Tie broken deterministically by key ASC
        assert_eq!(fused[0].key, "a");
        assert_eq!(fused[1].key, "b");
        assert!((fused[0].score - fused[1].score).abs() < 1e-12);
    }
}
