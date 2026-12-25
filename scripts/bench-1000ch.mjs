#!/usr/bin/env node
/**
 * Closure 0.5.0+ Reproducible 1,000-Chapter Stress Benchmark (`fast-anything` discipline)
 *
 * Zero-dependency harness generating an isolated %TEMP% 1,000-chapter novel project:
 *   - 1,000 chapters (`chapters/ch-0001.md` .. `chapters/ch-1000.md`), including a 50,000-char mega-chapter (`ch-0500.md`)
 *   - ~5 MB monolithic canon JSON + sharded canon entity files
 *   - 10 MB reference material text file
 *   - 200-turn chat transcript JSONL
 *
 * Measures with A/A noise control (warmup + median/p95 across N runs):
 *   1. Large-file chunked window read (64 KiB) vs full read on 10 MB material
 *   2. Monolithic (~5 MB) vs sharded canon parse + mutate + save latency
 *   3. Main-thread event-loop stall (`setInterval` lag) during `ClosureComputeWorker` vs synchronous baseline
 *   4. Pure CPU kernel timing report explicitly checking whether ANY deterministic pure-CPU kernel exceeds 50 ms
 *
 * Usage:
 *   node scripts/bench-1000ch.mjs --quick
 *   node scripts/bench-1000ch.mjs [--runs 9] [--json] [--keep-tmp]
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { opendir, open, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort } from 'node:worker_threads';

const __filename = fileURLToPath(import.meta.url);

// ---------------------------------------------------------------------------
// Deterministic pure-CPU & async-FS kernels (mirror computeWorkerProtocol.ts)
// ---------------------------------------------------------------------------
const AI_SLOP_CRUTCH_PHRASES = [
  '不由得',
  '不禁',
  '仿佛',
  '宛如',
  '与此同时',
  '空气仿佛凝固',
  '眸光微动',
  '一丝不易察觉',
  '深吸一口气',
  '嘴角微微上扬',
];
const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/g;
const LATIN_RE = /[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/g;
const DIALOGUE_RE = /(?:“[^”\n]*”|「[^」\n]*」|"[^"\n]*")/g;
const HEADING_RE = /^(#{1,6})\s+(.+?)\s*$/;
const REPEATED_PUNCT_RE = /([！？!?，,。\.])\1{2,}/g;
const DIALOGUE_TAG_RE = /(?:说道|问道|冷笑道|低声道|沉声道|淡淡道)/g;

function runDocChunkStatsKernel(text) {
  const t0 = performance.now();
  const normalized = text.replace(/\r\n?/g, '\n');
  let nonWs = 0;
  for (let i = 0; i < normalized.length; i++) {
    const c = normalized.charCodeAt(i);
    if (c !== 32 && c !== 9 && c !== 10 && c !== 13 && c !== 0x3000) nonWs += 1;
  }
  const cjk = (normalized.match(CJK_RE) ?? []).length;
  const latin = (normalized.match(LATIN_RE) ?? []).length;
  let dialogueChars = 0;
  DIALOGUE_RE.lastIndex = 0;
  let m;
  while ((m = DIALOGUE_RE.exec(normalized)) !== null) dialogueChars += Math.max(0, m[0].length - 2);
  const headings = [];
  const lines = normalized.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const hm = HEADING_RE.exec(lines[i]);
    if (hm) headings.push({ level: hm[1].length, text: hm[2], line: i + 1 });
  }
  const paragraphs = normalized.split(/\n{2,}/).filter((p) => p.trim().length > 0);
  const sentences = normalized.split(/[。！？!?]+|\.\s+|\n+/).filter((s) => s.trim().length > 1);
  return {
    totalChars: normalized.length,
    nonWs,
    cjk,
    latin,
    paragraphs: paragraphs.length,
    sentences: sentences.length,
    dialogueRatio: nonWs > 0 ? dialogueChars / nonWs : 0,
    headings: headings.length,
    elapsedMs: performance.now() - t0,
  };
}

function runStaticProseLintKernel(text) {
  const t0 = performance.now();
  const normalized = text.replace(/\r\n?/g, '\n');
  const stats = runDocChunkStatsKernel(normalized);
  let issues = 0;

  // L1
  REPEATED_PUNCT_RE.lastIndex = 0;
  while (REPEATED_PUNCT_RE.exec(normalized) !== null) issues += 1;
  const openQ = (normalized.match(/“/g) ?? []).length;
  const closeQ = (normalized.match(/”/g) ?? []).length;
  if (openQ !== closeQ) issues += 1;

  // L2
  const lower = normalized.toLowerCase();
  let crutchHits = 0;
  for (const phrase of AI_SLOP_CRUTCH_PHRASES) {
    let from = 0;
    while (from < lower.length) {
      const idx = lower.indexOf(phrase, from);
      if (idx === -1) break;
      crutchHits += 1;
      issues += 1;
      from = idx + phrase.length;
    }
  }

  // L3
  const sentRe = /[^。！？!?\n]+(?:[。！？!?]+|$)/g;
  let prevLen = -1;
  let streak = 0;
  let sm;
  while ((sm = sentRe.exec(normalized)) !== null) {
    const len = sm[0].trim().length;
    if (len < 4) continue;
    if (len > 120) issues += 1;
    if (prevLen > 0 && Math.abs(len - prevLen) <= 4) {
      streak += 1;
      if (streak === 4) issues += 1;
    } else {
      streak = 0;
    }
    prevLen = len;
  }

  // L4
  for (const block of normalized.split(/\n{2,}/)) {
    if (block.trim().length > 600) issues += 1;
  }
  DIALOGUE_TAG_RE.lastIndex = 0;
  let lastTag = '';
  let tagStreak = 0;
  let tm;
  while ((tm = DIALOGUE_TAG_RE.exec(normalized)) !== null) {
    if (tm[0] === lastTag) {
      tagStreak += 1;
      if (tagStreak === 2) issues += 1;
    } else {
      tagStreak = 0;
      lastTag = tm[0];
    }
  }

  return {
    issues,
    crutchHits,
    totalChars: stats.totalChars,
    elapsedMs: performance.now() - t0,
  };
}

async function runFsBfsSearchAsync(rootDir, query, maxMatches = 200) {
  const t0 = performance.now();
  const needle = query.toLowerCase();
  const queue = [rootDir];
  let scannedFiles = 0;
  let matches = 0;

  while (queue.length > 0 && matches < maxMatches) {
    const dir = queue.shift();
    const dh = await opendir(dir);
    for await (const ent of dh) {
      if (ent.isSymbolicLink()) continue;
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === '.git' || ent.name === '.closure') continue;
        queue.push(abs);
      } else if (ent.isFile() && ent.name.endsWith('.md')) {
        scannedFiles += 1;
        const content = await readFile(abs, 'utf8');
        if (content.toLowerCase().includes(needle)) {
          matches += 1;
          if (matches >= maxMatches) break;
        }
      }
    }
  }

  return { scannedFiles, matches, elapsedMs: performance.now() - t0 };
}

function runSyncSearchAndLintBaseline(chaptersDir, megaText, query) {
  const t0 = performance.now();
  const needle = query.toLowerCase();
  const entries = fs.readdirSync(chaptersDir, { withFileTypes: true });
  let scannedFiles = 0;
  let matches = 0;
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith('.md')) continue;
    scannedFiles += 1;
    const content = fs.readFileSync(path.join(chaptersDir, ent.name), 'utf8');
    if (content.toLowerCase().includes(needle)) matches += 1;
  }
  // Perform 5x prose lint + stats passes to simulate heavy foreground CPU burst on mega-chapter
  let totalIssues = 0;
  for (let i = 0; i < 5; i++) {
    totalIssues += runStaticProseLintKernel(megaText).issues;
    runDocChunkStatsKernel(megaText);
  }
  return { scannedFiles, matches, totalIssues, elapsedMs: performance.now() - t0 };
}

// ---------------------------------------------------------------------------
// Wave 0-B Rust R1–R5 JS baseline kernels (deterministic, zero external deps)
// ---------------------------------------------------------------------------

// R1: Bounded char-level 3-way merge (mirrors packages/shared-contracts/src/utils/charThreeWayMerge.ts)
const R1_SPLIT_RES = [/\n{2,}/g, /[。！？；.!?\n]+/g, /\n/g];
const R1_SENT_SEP_RE = /[\n。！？；.!?]/;
const R1_DEFAULT_MAX_DIFF_CELLS = 250_000;
const R1_DEFAULT_CTX_WINDOW = 512;

function r1IsSurrSplit(s, i) {
  return (
    i > 0 &&
    i < s.length &&
    s.charCodeAt(i) >= 0xdc00 &&
    s.charCodeAt(i) <= 0xdfff &&
    s.charCodeAt(i - 1) >= 0xd800 &&
    s.charCodeAt(i - 1) <= 0xdbff
  );
}

function r1ClampSurr(s, i) {
  const c = Math.max(0, Math.min(s.length, i));
  return r1IsSurrSplit(s, c) ? c - 1 : c;
}

function r1TrimAffixes(base, target) {
  const lim = Math.min(base.length, target.length);
  let p = 0;
  while (p < lim && base.charCodeAt(p) === target.charCodeAt(p)) p += 1;
  if (r1IsSurrSplit(base, p) || r1IsSurrSplit(target, p)) p -= 1;
  let s = 0;
  while (
    s < lim - p &&
    base.charCodeAt(base.length - 1 - s) === target.charCodeAt(target.length - 1 - s)
  ) {
    s += 1;
  }
  if (s > 0 && base.length - s > p && r1IsSurrSplit(base, base.length - s)) s -= 1;
  return [p, base.length - s, target.length - s];
}

function r1LcsDiff(m, n, eq) {
  const stride = n + 1;
  const dp = new Int32Array((m + 1) * stride);
  for (let i = m - 1; i >= 0; i -= 1) {
    const r = i * stride;
    const nr = (i + 1) * stride;
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[r + j] = eq(i, j) ? dp[nr + j + 1] + 1 : Math.max(dp[nr + j], dp[r + j + 1]);
    }
  }
  const out = [];
  for (let i = 0, j = 0; i < m || j < n; ) {
    if (i < m && j < n && eq(i, j)) {
      i += 1;
      j += 1;
      continue;
    }
    const a0 = i;
    const b0 = j;
    while (i < m || j < n) {
      if (i < m && j < n && eq(i, j)) break;
      if (i < m && (j === n || dp[(i + 1) * stride + j] >= dp[i * stride + j + 1])) i += 1;
      else if (j < n) j += 1;
    }
    out.push([a0, i, b0, j]);
  }
  return out;
}

function r1SplitTokens(text, re) {
  const out = [];
  let cur = 0;
  re.lastIndex = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const end = m.index + m[0].length;
    out.push([text.slice(cur, end), cur, end]);
    cur = end;
  }
  if (cur < text.length) out.push([text.slice(cur), cur, text.length]);
  return out;
}

function r1DiffRec(base, target, off, max, d) {
  if (base === target) return [];
  const [p, bEnd, tEnd] = r1TrimAffixes(base, target);
  const a = base.slice(p, bEnd);
  const b = target.slice(p, tEnd);
  const baseOff = off + p;
  if (!a && !b) return [];
  if (!a || !b) return [{ baseStart: baseOff, baseEnd: baseOff + a.length, replacement: b }];
  if (a.length * b.length <= max) {
    return r1LcsDiff(a.length, b.length, (i, j) => a.charCodeAt(i) === b.charCodeAt(j)).map(
      ([a0, a1, b0, b1]) => ({
        baseStart: baseOff + a0,
        baseEnd: baseOff + a1,
        replacement: b.slice(b0, b1),
      }),
    );
  }
  for (const re of R1_SPLIT_RES) {
    const ta = r1SplitTokens(a, re);
    const tb = r1SplitTokens(b, re);
    if ((ta.length > 1 || tb.length > 1) && ta.length * tb.length <= max) {
      const out = [];
      for (const [a0, a1, b0, b1] of r1LcsDiff(
        ta.length,
        tb.length,
        (i, j) => ta[i][0] === tb[j][0],
      )) {
        const s0 = a0 < ta.length ? ta[a0][1] : ta.length ? ta[ta.length - 1][2] : 0;
        const s1 = a1 > a0 ? ta[a1 - 1][2] : s0;
        const bs = a.slice(s0, s1);
        const ts = tb
          .slice(b0, b1)
          .map((t) => t[0])
          .join('');
        if (d < 2 && bs && ts && (a1 - a0 < ta.length || b1 - b0 < tb.length)) {
          out.push(...r1DiffRec(bs, ts, baseOff + s0, max, d + 1));
        } else {
          out.push({ baseStart: baseOff + s0, baseEnd: baseOff + s1, replacement: ts });
        }
      }
      return out;
    }
  }
  return [{ baseStart: baseOff, baseEnd: baseOff + a.length, replacement: b }];
}

function r1CoalesceCloseHunks(base, hunks) {
  if (hunks.length < 2) return hunks;
  const out = [hunks[0]];
  for (let i = 1; i < hunks.length; i += 1) {
    const prev = out[out.length - 1];
    const cur = hunks[i];
    const gap = base.slice(prev.baseEnd, cur.baseStart);
    if (gap.length <= 2 && !R1_SENT_SEP_RE.test(gap)) {
      out[out.length - 1] = {
        baseStart: prev.baseStart,
        baseEnd: cur.baseEnd,
        replacement: prev.replacement + gap + cur.replacement,
      };
    } else {
      out.push(cur);
    }
  }
  return out;
}

function r1ApplyHunks(base, hunks, start, end) {
  if (!hunks.length) return base.slice(start, end);
  const parts = [];
  let cur = start;
  for (const h of hunks) {
    if (h.baseStart > cur) parts.push(base.slice(cur, h.baseStart));
    parts.push(h.replacement);
    cur = h.baseEnd;
  }
  return cur < end ? parts.join('') + base.slice(cur, end) : parts.join('');
}

function r1SnapBound(base, raw, anchor, isStart) {
  if (isStart ? raw <= 0 : raw >= base.length) return isStart ? 0 : base.length;
  const lim = isStart
    ? raw + Math.floor((anchor - raw) / 2)
    : anchor + Math.ceil((raw - anchor) / 2);
  for (let i = isStart ? raw : raw - 1; isStart ? i < lim : i >= lim; i += isStart ? 1 : -1) {
    if ('\n。！？；'.includes(base[i])) return r1ClampSurr(base, i + 1);
  }
  return r1ClampSurr(base, raw);
}

function runR1CharThreeWayMergeKernel(base, main, branch) {
  const mainH = r1CoalesceCloseHunks(base, r1DiffRec(base, main, 0, R1_DEFAULT_MAX_DIFF_CELLS, 0));
  const branchH = r1CoalesceCloseHunks(
    base,
    r1DiffRec(base, branch, 0, R1_DEFAULT_MAX_DIFF_CELLS, 0),
  );
  const clusters = [];
  for (let mi = 0, bi = 0; mi < mainH.length || bi < branchH.length; ) {
    const start = Math.min(mainH[mi]?.baseStart ?? Infinity, branchH[bi]?.baseStart ?? Infinity);
    let end = start;
    const mArr = [];
    const bArr = [];
    const pull = (src, idx, dst) => {
      while (idx < src.length) {
        const h = src[idx];
        const ov =
          !mArr.length && !bArr.length
            ? h.baseStart === start
            : h.baseStart < end ||
              (h.baseStart === end && (h.baseStart === h.baseEnd || end === start));
        if (!ov) break;
        dst.push(h);
        if (h.baseEnd > end) end = h.baseEnd;
        idx += 1;
      }
      return idx;
    };
    for (;;) {
      const pm = mi;
      const pb = bi;
      mi = pull(mainH, mi, mArr);
      bi = pull(branchH, bi, bArr);
      if (mi === pm && bi === pb) break;
    }
    clusters.push({ start, end, main: mArr, branch: bArr });
  }
  const parts = [];
  let cur = 0;
  let conflicts = 0;
  let autoMerged = 0;
  for (const c of clusters) {
    if (c.start > cur) parts.push(base.slice(cur, c.start));
    const mEx = r1ApplyHunks(base, c.main, c.start, c.end);
    const bEx = r1ApplyHunks(base, c.branch, c.start, c.end);
    if (c.main.length > 0 && c.branch.length > 0 && mEx !== bEx) {
      conflicts += 1;
      r1SnapBound(base, Math.max(0, c.start - R1_DEFAULT_CTX_WINDOW), c.start, true);
      r1SnapBound(base, Math.min(base.length, c.end + R1_DEFAULT_CTX_WINDOW), c.end, false);
      parts.push(mEx);
    } else if (c.branch.length > 0) {
      parts.push(bEx);
      autoMerged += c.branch.length;
    } else {
      parts.push(mEx);
    }
    cur = c.end;
  }
  if (cur < base.length) parts.push(base.slice(cur));
  return { mergedLen: parts.join('').length, conflicts, autoMerged };
}

// R2: repetitionRadar (Intl.Segmenter + 3-layer dialogue mask + 8-gram across 50 diverse chapters)
//     + deconPlagiarismGuard (r+=1 18-char seed-Map verbatim + 5-gram + 200 proper nouns with word bounds)
const R2_NORM_RE = /[^\p{L}\p{N}]+/gu;
const R2_ASCII_RE = /^[A-Za-z0-9]+(?:[ _-][A-Za-z0-9]+)*$/;
const R2_WORD_SEG = new Intl.Segmenter('zh', { granularity: 'word' });
const R2_DIALOGUE_MASK_RE = /“[^”\n]*”|「[^」\n]*」|『[^』\n]*』/g;
const R2_WORD_CHAR_RE = /[A-Za-z0-9_]/;
const R2_STOPWORDS = new Set([
  '我们',
  '他们',
  '自己',
  '这个',
  '那个',
  '什么',
  '怎么',
  '已经',
  '没有',
  '不是',
  '可以',
  '因为',
  '所以',
  '但是',
  '然而',
  '时候',
  '地方',
  '东西',
  '起来',
  '出去',
]);

function r2MaskDialogue(text) {
  return text.replace(R2_DIALOGUE_MASK_RE, (m) => '。'.repeat(m.length));
}

function runR2RepetitionAndDeconKernel(chapters50, draftText, sourceExcerpts, properNouns200) {
  // 1) Cross-chapter 8-gram + Intl.Segmenter word/phrase radar across 50 diverse chapters
  const globalGramDocs = new Map();
  const phraseCounts = new Map();
  let totalEightGrams = 0;
  let segmentedWords = 0;
  for (let c = 0; c < chapters50.length; c += 1) {
    const masked = r2MaskDialogue(chapters50[c]);
    const norm = masked.replace(R2_NORM_RE, '');
    const seen = new Set();
    for (let i = 0; i <= norm.length - 8; i += 1) {
      const g = norm.slice(i, i + 8);
      if (seen.has(g)) continue;
      seen.add(g);
      totalEightGrams += 1;
      globalGramDocs.set(g, (globalGramDocs.get(g) ?? 0) + 1);
    }
    // Segment narrative layer (mirrors repetitionRadar.ts hot path)
    let prevWord = '';
    for (const seg of R2_WORD_SEG.segment(masked)) {
      if (!seg.isWordLike) continue;
      const w = seg.segment;
      if (w.length < 2 || R2_STOPWORDS.has(w)) {
        prevWord = '';
        continue;
      }
      segmentedWords += 1;
      phraseCounts.set(w, (phraseCounts.get(w) ?? 0) + 1);
      if (prevWord) {
        const bg = `${prevWord}${w}`;
        phraseCounts.set(bg, (phraseCounts.get(bg) ?? 0) + 1);
      }
      prevWord = w;
    }
  }
  let repeatedAcross5 = 0;
  for (const count of globalGramDocs.values()) {
    if (count >= 5) repeatedAcross5 += 1;
  }

  // 2) Decon plagiarism guard: 200 proper noun leaks with ASCII word bounds & paragraph tracking
  const paras = draftText
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0)
    .map((raw, i) => ({ id: `P${i + 1}`, lower: raw.toLowerCase() }));
  let nounHits = 0;
  for (let i = 0; i < properNouns200.length; i += 1) {
    const rawTerm = properNouns200[i].trim();
    const term = rawTerm.toLowerCase();
    const isAscii = R2_ASCII_RE.test(rawTerm);
    for (let p = 0; p < paras.length; p += 1) {
      const line = paras[p].lower;
      let from = 0;
      let foundInPara = false;
      while (from <= line.length - term.length) {
        const idx = line.indexOf(term, from);
        if (idx < 0) break;
        const end = idx + term.length;
        if (
          !isAscii ||
          (!R2_WORD_CHAR_RE.test(line[idx - 1] ?? '') && !R2_WORD_CHAR_RE.test(line[end] ?? ''))
        ) {
          nounHits += 1;
          foundInPara = true;
        }
        from = end;
      }
      if (foundInPara && nounHits > 10_000) break;
    }
  }

  // 3) 5-gram Jaccard/containment + seed-Map r+=1 18-char verbatim overlap (mirrors deconPlagiarismGuard.ts)
  const draftNorm = draftText.toLowerCase().replace(R2_NORM_RE, '');
  const draftFive = new Set();
  for (let i = 0; i <= draftNorm.length - 5 && draftFive.size < 50_000; i += 1) {
    draftFive.add(draftNorm.slice(i, i + 5));
  }
  const minLen = 18;
  let verbatimHits = 0;
  let sharedFiveTotal = 0;
  for (const src of sourceExcerpts) {
    const srcNorm = src.toLowerCase().replace(R2_NORM_RE, '');
    const srcFive = new Set();
    for (let i = 0; i <= srcNorm.length - 5 && srcFive.size < 50_000; i += 1) {
      srcFive.add(srcNorm.slice(i, i + 5));
    }
    for (const sh of srcFive) {
      if (draftFive.has(sh)) sharedFiveTotal += 1;
    }
    const seedIdx = new Map();
    for (let r = 0; r <= srcNorm.length - minLen; r += 1) {
      const seed = srcNorm.slice(r, r + minLen);
      const arr = seedIdx.get(seed);
      if (arr) {
        if (arr.length < 4) arr.push(r);
      } else {
        seedIdx.set(seed, [r]);
      }
    }
    for (let i = 0; i <= draftNorm.length - minLen; ) {
      const pos = seedIdx.get(draftNorm.slice(i, i + minLen));
      if (!pos) {
        i += 1;
        continue;
      }
      let best = minLen;
      for (const rp of pos) {
        let l = minLen;
        while (
          i + l < draftNorm.length &&
          rp + l < srcNorm.length &&
          draftNorm[i + l] === srcNorm[rp + l]
        ) {
          l += 1;
        }
        if (l > best) best = l;
      }
      verbatimHits += 1;
      i += best;
    }
  }
  return {
    totalEightGrams,
    uniqueEightGrams: globalGramDocs.size,
    segmentedWords,
    repeatedAcross5,
    nounHits,
    verbatimHits,
    sharedFiveTotal,
  };
}

// R3: Multi-pass static prose lint (stylometrics + aiSlop + antiAi11 + screenwritingScales on 50K chars)
const R3_PURPLE_RE = [
  /璀璨夺目|流光溢彩|美轮美奂|如梦似幻|恍若隔世|金碧辉煌|气势磅礴|荡气回肠/g,
  /波澜壮阔|光影交错|斑驳陆离|星河倾泻|命运交织|灵魂深处|血脉偾张|刻骨铭心/g,
  /痛彻心扉|肝肠寸断|撕心裂肺|如痴如醉|倾国倾城|绝世无双|惊艳绝伦|鬼斧神工/g,
];
const R3_MOD_STACK_RE =
  /(?:[\u4e00-\u9fff]{2,5}的){2,}|(?:[\u4e00-\u9fff]{2,4}地){2,}|[\u4e00-\u9fff]{2,4}的[\u4e00-\u9fff]{1,4}而[\u4e00-\u9fff]{2,4}的/g;
const R3_VERB_RE =
  /(?:走|跑|站|坐|躺|抓|握|捏|推|拉|拽|抬|低|转|看|盯|望|扫|听|闻|咬|吞|吐|喝|吃|倒|泼|摔|砸|敲|拍|按|点|划|割|劈|刺|挡|退|冲|跃|落|停|收|放|递|接|掏|摸|擦|拧|折|撕|扯|掀|推开|合上|关上|打开|踩|踏|迈|弯|伸|缩|抽|拔|扣|锁|解|系|披|脱|穿|塞|扔|抛|捡|举|扛|背|抱|扶|按住|摁|甩|拨|翻|写|画|刻|烧|熄|亮|响|震|颤|滴|流|涌|飘|吹|刮|淋|浸|沉|浮|裂|碎|断|折断|卡住|滑落)/g;
const R3_SINGLE_MOD_RE = /[\u4e00-\u9fff]{2,4}[的地]/g;
const R3_AI_SLOP_DIMS = [
  /空气仿佛凝固|时间仿佛静止|死一般的寂静|眼中闪过一丝|眼底闪过一抹|唇角勾起一抹|嘴角勾起一抹|瞳孔猛地一缩|倒吸一口凉气|如遭雷击|五味杂陈|百感交集|命运的齿轮|这一刻，/g,
  /不是[^，。！？\n]{1,24}，而是[^，。！？\n]{1,24}|既[^，。！？\n]{1,18}，又[^，。！？\n]{1,18}，(?:更|还)[^，。！？\n]{1,18}|一[边面][^，。！？\n]{1,16}，一[边面][^，。！？\n]{1,16}/g,
  /难以言喻|无法形容|不可名状|莫名的(?:情绪|感觉|悸动|压迫|哀伤|恐惧)|复杂的情绪|深深地(?:震撼|触动|烙印|刺痛)|无比(?:震撼|震惊|沉重|压抑|复杂|荒诞)/g,
  /(?:他|她|他们|众人)并不知道|殊不知|却不知|一切才刚刚开始|真正的考验才刚刚开始|总而言之|归根结底|说到底/g,
];
const R3_ANTI_AI_11 = [
  /(?:不是[^，。！？；\n]{1,18}[，,]?而是[^，。！？；\n]{1,18}[，,；;]?甚至|既[^，。！？；\n]{1,14}[，,]?又[^，。！？；\n]{1,14}[，,]?(?:甚至|也|更)[^，。！？；\n]{1,16})/gu,
  /(?:一股难以言喻的复杂情绪涌上心头|空气仿佛(?:瞬间)?凝固了?|内心掀起了?惊涛骇浪)/gu,
  /(?:与此同时|然而[，,]?值得注意的是|不可否认的是|在?某种程度上|显而易见的是)/gu,
  /(?:指节发白|瞳孔骤缩|嘴角勾起一抹[^，。！？\n]{0,8}弧度|喉结(?:微不可察地|上下)?滚动|眸色一沉)/gu,
  /(?:这一刻[，,]?[他她我]终于明白了[^。！？\n]{1,24}的真谛|命运的齿轮(?:悄然|就此)?开始转动|从这一刻起[，,]?一切都(?:彻底)?改变了)/gu,
  /(?:像一把无形的刀|宛如[^，。！？\n]{2,14}一般|犹如[^，。！？\n]{2,14}利刃|仿佛一头[^，。！？\n]{2,12}野兽)/gu,
  /(?:冷静地分析着(?:当前|眼前)?的?局势|条理清晰地(?:反思|审视|剖析)|陷入了深深的自我剖析)/gu,
  /(?:因为[他她]深知|这正是[他她]想要的|[他她]之所以这么做[，,]?是为了|目的正是为了让)/gu,
  /(?:(?:[^，。！？；：\n]{1,8}的){3,}[^，。！？；：\n]{1,8})/gu,
  /(?:时间一分一秒(?:地)?过去|夜幕悄然降临|不知过了多久|随着时间的推移)/gu,
];
const R3_SUBJECTIVE_RE =
  /(?:心想|暗想|心头|心底|心里|觉得|感到|意识到|想起|恍然|明白|视线|目光|眼神|耳边|喉咙|胸口|心跳|呼吸|眼前|脑海|忍不住|暗自|不由得|仿佛|似乎)/;
const R3_EXPOSITION_RE =
  /(?:因为|所以|其实|事实上|所谓|原本|一直以来|众所周知|换句话说|也就是说|要知道|毕竟|本质上)/;
const R3_EMOT_PUNCT_RE = /[、！？]|……|——/g;
const R3_CLAUSE_NODE_RE = /[、，；]/g;

const R3_WORD_SEG = new Intl.Segmenter('zh-CN', { granularity: 'word' });
const R3_DIALOGUE_QUOTE_RE = /“[^”\n]*”|「[^」\n]*」|『[^』\n]*』|"[^"\n]*"/g;

function r3StripDialogueQuotes(text) {
  return text.replace(R3_DIALOGUE_QUOTE_RE, ' ');
}

function r3MtldOneDir(tokens, ttrThreshold = 0.72) {
  if (tokens.length === 0) return 0;
  let factors = 0;
  let count = 0;
  const seen = new Set();
  for (let i = 0; i < tokens.length; i += 1) {
    count += 1;
    seen.add(tokens[i]);
    if (seen.size / count <= ttrThreshold) {
      factors += 1;
      count = 0;
      seen.clear();
    }
  }
  if (count > 0) {
    const finalTtr = seen.size / count;
    if (finalTtr < 1) factors += (1 - finalTtr) / (1 - ttrThreshold);
  }
  return factors <= 0 ? tokens.length : tokens.length / factors;
}

function runR3MultiPassProseLintKernel(text) {
  let findings = 0;
  // Pass 1: base stats & basic prose lint
  const baseLint = runStaticProseLintKernel(text);
  findings += baseLint.issues;

  // Pass 2: literaryStylometrics (dialogue mask + burstiness + bidirectional MTLD via Intl.Segmenter + purple prose)
  const narrativeText = r3StripDialogueQuotes(text);
  const sentences = narrativeText.split(/[。！？!?\n]+/).filter((s) => s.trim().length > 1);
  let sumLen = 0;
  for (const s of sentences) sumLen += s.length;
  const meanLen = sentences.length > 0 ? sumLen / sentences.length : 0;
  let variance = 0;
  for (const s of sentences) variance += (s.length - meanLen) ** 2;
  const cv = meanLen > 0 ? Math.sqrt(variance / Math.max(1, sentences.length)) / meanLen : 0;

  const tokens = [];
  for (const seg of R3_WORD_SEG.segment(narrativeText)) {
    if (!seg.isWordLike) continue;
    const tok = seg.segment.trim().toLowerCase();
    if (tok.length > 0) tokens.push(tok);
  }
  const mtldFwd = r3MtldOneDir(tokens, 0.72);
  const mtldBwd = r3MtldOneDir([...tokens].reverse(), 0.72);
  const mtld = Number(((mtldFwd + mtldBwd) / 2).toFixed(2));

  for (const re of R3_PURPLE_RE) {
    re.lastIndex = 0;
    findings += (narrativeText.match(re) ?? []).length;
  }
  findings += (narrativeText.match(R3_MOD_STACK_RE) ?? []).length;
  const verbCount = (narrativeText.match(R3_VERB_RE) ?? []).length;
  const modCount = (narrativeText.match(R3_SINGLE_MOD_RE) ?? []).length;

  // Pass 3: aiSlopSixDimDetector (6-dim passes on narrative layer)
  for (const re of R3_AI_SLOP_DIMS) {
    re.lastIndex = 0;
    findings += (narrativeText.match(re) ?? []).length;
  }

  // Pass 4: chineseAntiAiElevenCriteria (10 regex criteria + clause rhythm CV)
  for (const re of R3_ANTI_AI_11) {
    re.lastIndex = 0;
    while (re.exec(narrativeText) !== null) findings += 1;
  }

  // Pass 5: screenwritingProseScales (paragraph-level POV/tug/exposition/clause-node/punct)
  const paras = text.split(/\n{2,}/).filter((p) => p.trim().length > 0);
  let subjParas = 0;
  let expoParas = 0;
  let dialParas = 0;
  let clauseNodes = 0;
  for (const p of paras) {
    if (R3_SUBJECTIVE_RE.test(p)) subjParas += 1;
    if (R3_EXPOSITION_RE.test(p)) expoParas += 1;
    if (p.includes('“') || p.includes('「')) dialParas += 1;
    clauseNodes += (p.match(R3_CLAUSE_NODE_RE) ?? []).length;
  }
  const emotPunct = (text.match(R3_EMOT_PUNCT_RE) ?? []).length;
  return {
    findings,
    cv: Number(cv.toFixed(3)),
    mtld,
    tokenCount: tokens.length,
    modVerbRatio: verbCount > 0 ? Number((modCount / verbCount).toFixed(3)) : 0,
    subjParas,
    expoParas,
    dialParas,
    clauseNodes,
    emotPunct,
  };
}

// R4: 1,000-chapter parallel FS walk + substring search + SHA-256 hashing
async function runR4ParallelWalkSearchHashAsync(chaptersDir, query, concurrency = 16) {
  const needle = Buffer.from(query, 'utf8');
  const filePaths = [];
  const dh = await opendir(chaptersDir);
  for await (const ent of dh) {
    if (ent.isFile() && ent.name.endsWith('.md')) {
      filePaths.push(path.join(chaptersDir, ent.name));
    }
  }
  let nextIdx = 0;
  let matches = 0;
  let totalBytes = 0;
  let hashXor = 0;
  async function worker() {
    for (;;) {
      const idx = nextIdx++;
      if (idx >= filePaths.length) break;
      const buf = await readFile(filePaths[idx]);
      totalBytes += buf.byteLength;
      if (buf.indexOf(needle) !== -1) matches += 1;
      const digest = createHash('sha256').update(buf).digest();
      hashXor ^= digest.readUInt32LE(0);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(concurrency, filePaths.length) }, () => worker()),
  );
  return { files: filePaths.length, matches, totalBytes, hashXor };
}

// R5: Batch float32 cosine similarity top-K + RRF fusion (5,000 x 768-dim vectors)
function buildR5VectorFixture(count = 5000, dim = 768) {
  const vectors = new Float32Array(count * dim);
  let seed = 0x12345678;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return (seed / 0xffffffff) * 2 - 1;
  };
  for (let i = 0; i < count; i += 1) {
    const off = i * dim;
    let sq = 0;
    for (let d = 0; d < dim; d += 1) {
      const v = nextRand();
      vectors[off + d] = v;
      sq += v * v;
    }
    const inv = 1 / Math.sqrt(sq || 1);
    for (let d = 0; d < dim; d += 1) vectors[off + d] *= inv;
  }
  const query = new Float32Array(dim);
  let qsq = 0;
  for (let d = 0; d < dim; d += 1) {
    const v = nextRand();
    query[d] = v;
    qsq += v * v;
  }
  const qinv = 1 / Math.sqrt(qsq || 1);
  for (let d = 0; d < dim; d += 1) query[d] *= qinv;

  // Secondary deterministic BM25-like ranking list for RRF fusion
  const bm25Order = new Int32Array(count);
  for (let i = 0; i < count; i += 1) bm25Order[i] = (i * 7919) % count;
  return { vectors, query, bm25Order, count, dim };
}

function runR5CosineTopKRrfKernel(fixture, topK = 20, rrfK = 60) {
  const { vectors, query, bm25Order, count, dim } = fixture;
  const topScores = new Float32Array(topK);
  const topIds = new Int32Array(topK);
  topScores.fill(-Infinity);
  topIds.fill(-1);
  let minSlot = 0;
  let minScore = -Infinity;

  for (let i = 0; i < count; i += 1) {
    const off = i * dim;
    let dot = 0;
    for (let d = 0; d < dim; d += 1) dot += vectors[off + d] * query[d];
    if (dot > minScore) {
      topScores[minSlot] = dot;
      topIds[minSlot] = i;
      minScore = topScores[0];
      minSlot = 0;
      for (let k = 1; k < topK; k += 1) {
        if (topScores[k] < minScore) {
          minScore = topScores[k];
          minSlot = k;
        }
      }
    }
  }

  // Sort dense top-K descending and fuse with top-K*4 BM25 ranks via RRF
  const denseIdx = Array.from({ length: topK }, (_, k) => ({ id: topIds[k], score: topScores[k] }))
    .filter((x) => x.id >= 0)
    .sort((a, b) => b.score - a.score);
  const rrfScores = new Map();
  for (let r = 0; r < denseIdx.length; r += 1) {
    const id = denseIdx[r].id;
    rrfScores.set(id, (rrfScores.get(id) ?? 0) + 1 / (rrfK + r + 1));
  }
  const bm25Limit = Math.min(count, topK * 4);
  for (let r = 0; r < bm25Limit; r += 1) {
    const id = bm25Order[r];
    rrfScores.set(id, (rrfScores.get(id) ?? 0) + 1 / (rrfK + r + 1));
  }
  const fused = [...rrfScores.entries()].sort((a, b) => b[1] - a[1]).slice(0, topK);
  return {
    top1Id: fused[0]?.[0] ?? -1,
    top1Rrf: fused[0]?.[1] ? Number(fused[0][1].toFixed(6)) : 0,
    fusedCount: fused.length,
  };
}

function buildR1Fixture() {
  // Build ~25,000-char CJK chapter structured into ~110 distinct paragraphs so paragraph->sentence->char LCS all run
  const places = [
    '钟楼',
    '断桥',
    '青石巷',
    '藏书阁',
    '雾港',
    '西山驿',
    '古渡口',
    '回廊',
    '星台',
    '旧街',
  ];
  const actors = ['林砚', '沈清河', '陆野', '苏晚', '顾言', '周衡', '许岚', '陈默'];
  const verbs = ['推开', '扣住', '折断', '擦拭', '握紧', '掀开', '凝视', '踩过', '拾起', '压低'];
  const objs = [
    '铜环',
    '星图石碑',
    '煤油灯',
    '残页',
    '铁钥匙',
    '木匣',
    '旧信封',
    '青瓷杯',
    '罗盘',
    '暗格',
  ];
  const paras = [];
  let len = 0;
  let i = 0;
  while (len < 25_000) {
    const a = actors[i % actors.length];
    const b = actors[(i + 3) % actors.length];
    const p = places[(i * 7) % places.length];
    const v = verbs[(i * 5) % verbs.length];
    const o = objs[(i * 3) % objs.length];
    const line = `第${i + 1}节，${a}在${p}${v}${o}，低声盘算着下一步退路。“这里风大，先走。”${b}收起手里的短尺，朝台阶尽头抬了抬下巴。石阶上留着潮湿的脚印，远处隐约传来铁门落锁的闷响，时间一分一秒地流走，两人都没有再回头。`;
    paras.push(line);
    len += line.length + 2;
    i += 1;
  }
  const base = paras.join('\n\n').slice(0, 25_000);
  const splitParas = base.split('\n\n');
  const mainParas = [...splitParas];
  const branchParas = [...splitParas];
  // 5 disjoint edits on main, 5 disjoint edits on branch, plus 2 overlapping conflict paragraphs
  for (const idx of [8, 22, 38, 60, 82]) {
    if (mainParas[idx]) mainParas[idx] = mainParas[idx].replace('退路', '生路与暗道');
  }
  for (const idx of [14, 28, 44, 68, 90]) {
    if (branchParas[idx]) branchParas[idx] = branchParas[idx].replace('脚印', '新刻记号');
  }
  for (const idx of [50, 75]) {
    if (mainParas[idx]) mainParas[idx] = mainParas[idx].replace('闷响', '急促钟声');
    if (branchParas[idx]) branchParas[idx] = branchParas[idx].replace('闷响', '沉重鼓点');
  }
  return { base, main: mainParas.join('\n\n'), branch: branchParas.join('\n\n') };
}

function buildR2Fixture() {
  // Generate 50 genuinely diverse ~2,200-char chapters (deterministic LCG lexicon -> ~1,800+ unique 8-grams/ch)
  const chars =
    '风雪夜归人青石桥雾林深处古寺钟声远灯火残月冷雨阶前孤影长街寂静烟波江湖剑气山河星辰梦醒';
  const nouns = [
    '林砚',
    '沈清河',
    '钟楼',
    '星图石碑',
    '赤铁罗盘',
    '青铜灯盏',
    '断雁驿',
    '玄霜剑',
    '长夜司',
    '雾港口',
  ];
  const verbs = ['推开', '凝视', '握紧', '擦过', '藏入', '拆解', '记下', '扣住', '追踪', '越过'];
  let seed = 0x9e3779b9;
  const rnd = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed;
  };
  const chapters50 = [];
  for (let c = 0; c < 50; c += 1) {
    const lines = [];
    let total = 0;
    while (total < 2200) {
      let frag = '';
      for (let k = 0; k < 24; k += 1) {
        frag += chars[rnd() % chars.length];
      }
      const line = `${nouns[rnd() % nouns.length]}${verbs[rnd() % verbs.length]}${frag}，“${frag.slice(0, 8)}。”`;
      lines.push(line);
      total += line.length + 1;
    }
    chapters50.push(lines.join('\n'));
  }
  const draftText = `${chapters50[0].slice(0, 3000)}\n${chapters50[1].slice(0, 3000)}\n${chapters50[2].slice(0, 3000)}\n${chapters50[3].slice(0, 3000)}`;
  const sourceExcerpts = chapters50
    .slice(0, 5)
    .map((ch, idx) =>
      idx === 0 ? `${ch.slice(0, 1800)}${draftText.slice(240, 290)}` : ch.slice(0, 1800),
    );
  const properNouns200 = Array.from({ length: 200 }, (_, i) =>
    i < 10 ? nouns[i] : i % 5 === 0 ? `ArcEntity_${i}` : `专名_${String(i).padStart(3, '0')}`,
  );
  return { chapters50, draftText, sourceExcerpts, properNouns200 };
}

function buildR3Fixture() {
  // Diverse 50,000-char fixture with real dialogue quotes, clichés, parallelisms, purple modifiers & summary tails
  const blocks = [
    '林砚推开青石门，空气仿佛凝固了一般。他不是在逃避，而是在等待，甚至连呼吸都变得难以言喻的沉重。“你真以为钥匙还在？”沈清河冷笑道，指节发白。',
    '夜幕悄然降临，璀璨夺目的星河倾泻在古老的屋檐上，光影交错间命运的齿轮悄然开始转动。她冷静地分析着当前的局势，因为她深知这正是他想要的。',
    '陈默抓起铁勺敲在碗沿上，水渍溅上袖口。他转过身，锁上木门，弯腰拾起地上裂开的铜环。“走吧。”声音很低，没有多余解释。',
    '与此同时，时间一分一秒地过去，一股难以言喻的复杂情绪涌上心头。他瞳孔骤缩，喉结上下滚动，仿佛一头被困住的野兽，像一把无形的刀刺破寂静。',
    '然而她并不知道，这一切才刚刚开始。从这一刻起，一切都彻底改变了，属于旧城的故事落下了帷幕。',
  ];
  const out = [];
  let len = 0;
  let i = 0;
  while (len < 50_000) {
    const b = `${blocks[i % blocks.length]}（节${i + 1}）`;
    out.push(b);
    len += b.length + 2;
    i += 1;
  }
  return out.join('\n\n').slice(0, 50_000);
}

// ---------------------------------------------------------------------------
// Worker Thread entrypoint (real ClosureComputeWorker thread inside harness)
// ---------------------------------------------------------------------------
if (!isMainThread && parentPort) {
  parentPort.on('message', async (msg) => {
    try {
      if (msg.type === 'shutdown') {
        parentPort.postMessage({ type: 'shutdown-ack' });
        parentPort.close();
        return;
      }
      if (msg.type === 'doc-chunk-stats') {
        const res = runDocChunkStatsKernel(msg.text);
        parentPort.postMessage({ id: msg.id, ok: true, result: res });
      } else if (msg.type === 'static-prose-lint') {
        const res = runStaticProseLintKernel(msg.text);
        parentPort.postMessage({ id: msg.id, ok: true, result: res });
      } else if (msg.type === 'fs-bfs-search') {
        const res = await runFsBfsSearchAsync(msg.rootDir, msg.query, msg.maxMatches ?? 200);
        parentPort.postMessage({ id: msg.id, ok: true, result: res });
      } else if (msg.type === 'combined-burst') {
        const searchRes = await runFsBfsSearchAsync(msg.chaptersDir, msg.query, 500);
        let totalIssues = 0;
        let lastStatsMs = 0;
        let lastLintMs = 0;
        for (let i = 0; i < 5; i++) {
          const lint = runStaticProseLintKernel(msg.megaText);
          const stats = runDocChunkStatsKernel(msg.megaText);
          totalIssues += lint.issues;
          lastLintMs = lint.elapsedMs;
          lastStatsMs = stats.elapsedMs;
        }
        parentPort.postMessage({
          id: msg.id,
          ok: true,
          result: { ...searchRes, totalIssues, lastStatsMs, lastLintMs },
        });
      }
    } catch (err) {
      parentPort.postMessage({
        id: msg.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
} else {
  // -------------------------------------------------------------------------
  // Main benchmark driver
  // -------------------------------------------------------------------------
  const args = new Set(process.argv.slice(2));
  const quick = args.has('--quick');
  const jsonOutput = args.has('--json');
  const keepTmp = args.has('--keep-tmp');
  const runsArgIdx = process.argv.indexOf('--runs');
  const measuredRuns =
    runsArgIdx >= 0 && process.argv[runsArgIdx + 1]
      ? Math.max(3, Number.parseInt(process.argv[runsArgIdx + 1], 10) || 5)
      : quick
        ? 5
        : 9;
  const warmupRuns = quick ? 1 : 2;

  function statsOf(samples) {
    const sorted = [...samples].sort((a, b) => a - b);
    const n = sorted.length;
    const mid = Math.floor(n / 2);
    const median = n % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    const p95Idx = Math.min(n - 1, Math.ceil(n * 0.95) - 1);
    const p95 = sorted[p95Idx];
    const min = sorted[0];
    const max = sorted[n - 1];
    return {
      medianMs: Number(median.toFixed(3)),
      p95Ms: Number(p95.toFixed(3)),
      minMs: Number(min.toFixed(3)),
      maxMs: Number(max.toFixed(3)),
    };
  }

  async function measureSamples(fn, runs = measuredRuns, warmups = warmupRuns) {
    for (let i = 0; i < warmups; i++) await fn();
    const samples = [];
    const heapBefore = process.memoryUsage().heapUsed;
    for (let i = 0; i < runs; i++) {
      const t0 = performance.now();
      await fn();
      samples.push(performance.now() - t0);
    }
    const heapDeltaBytes = process.memoryUsage().heapUsed - heapBefore;
    return {
      ...statsOf(samples),
      heapDeltaMiB: Number((heapDeltaBytes / (1024 * 1024)).toFixed(3)),
    };
  }

  function buildSyntheticProject(rootDir) {
    const t0 = performance.now();
    const chaptersDir = path.join(rootDir, 'chapters');
    const canonDir = path.join(rootDir, 'canon');
    const shardsDir = path.join(canonDir, 'shards');
    const materialsDir = path.join(rootDir, 'materials');
    const chatDir = path.join(rootDir, 'chat');
    for (const d of [chaptersDir, shardsDir, materialsDir, chatDir]) {
      fs.mkdirSync(d, { recursive: true });
    }

    // 1. 1,000 chapters (~2.2 KB each) + ch-0500.md (50,000-char mega-chapter)
    const paraA =
      '林砚推开青石门，风从廊道尽头吹来。“你确定钥匙还在钟楼吗？”沈清河低声道，指尖拂过冰冷的铜环，不由得皱起眉头。';
    const paraB =
      '夜色压低了檐角，远处的灯火映在石阶上。两人沿着潮湿的台阶向上走，每一步都发出沉闷的回响，星图石碑的秘密近在眼前。';
    const normalChapterBody = `# 第 X 章 钟楼密语\n\n${`${paraA}\n\n${paraB}\n\n`.repeat(14)}`;
    const megaChapterBlock = `## 分节 钟楼回响\n\n${paraA}\n\n${paraB}\n\n“星图石碑就在顶层！”他说道。“别回头。”她说道。“快走！”他说道。\n\n`;
    const megaChapterText =
      `# 第 500 章 终局长夜（五万字测试章）\n\n${megaChapterBlock.repeat(Math.ceil(50_000 / megaChapterBlock.length))}`.slice(
        0,
        50_000,
      );

    for (let i = 1; i <= 1000; i++) {
      const num = String(i).padStart(4, '0');
      const filePath = path.join(chaptersDir, `ch-${num}.md`);
      if (i === 500) {
        fs.writeFileSync(filePath, megaChapterText, 'utf8');
      } else {
        const marker = i % 25 === 0 ? '\n关键线索：星图石碑共振坐标。\n' : '';
        fs.writeFileSync(
          filePath,
          `---\nchapter_id: ch-${num}\n---\n${normalChapterBody}${marker}`,
          'utf8',
        );
      }
    }

    // 2. ~5 MB monolithic canon + 500 sharded entity files (~10 KB each)
    const entityCount = 500;
    const lorePad =
      '星图纪元档案记录着七座古城的星轨共振历史与人物关系网络，涵盖势力、地点、器物与时间线考证。'.repeat(
        78,
      );
    const monolithicEntities = [];
    for (let i = 0; i < entityCount; i++) {
      const id = `entity-${String(i).padStart(4, '0')}`;
      const entity = {
        id,
        name: `角色档案_${id}`,
        kind: i % 3 === 0 ? 'character' : i % 3 === 1 ? 'location' : 'artifact',
        version: 1,
        tags: ['主线', `卷${(i % 10) + 1}`, '考据'],
        bio: lorePad,
      };
      monolithicEntities.push(entity);
      fs.writeFileSync(path.join(shardsDir, `${id}.json`), JSON.stringify(entity), 'utf8');
    }
    const monolithicPath = path.join(canonDir, 'monolithic-canon.json');
    const monolithicJson = JSON.stringify({ schemaVersion: 1, entities: monolithicEntities });
    fs.writeFileSync(monolithicPath, monolithicJson, 'utf8');
    const monolithicBytes = fs.statSync(monolithicPath).size;

    // 3. 10 MB reference material file
    const materialPath = path.join(materialsDir, 'reference-10mb.txt');
    const lineChunk = '古代天文历法与建筑声学考据资料：钟楼共鸣腔体结构与星盘刻度测绘记录。\n';
    const chunkBuf = Buffer.from(lineChunk.repeat(256), 'utf8');
    const targetBytes = 10 * 1024 * 1024;
    const fd = fs.openSync(materialPath, 'w');
    try {
      let written = 0;
      while (written < targetBytes) {
        const len = Math.min(chunkBuf.length, targetBytes - written);
        fs.writeSync(fd, chunkBuf, 0, len);
        written += len;
      }
    } finally {
      fs.closeSync(fd);
    }

    // 4. 200-turn chat transcript JSONL
    const chatPath = path.join(chatDir, 'session-200turns.jsonl');
    const chatLines = [];
    for (let turn = 1; turn <= 200; turn++) {
      chatLines.push(
        JSON.stringify({
          turn,
          role: turn % 2 === 1 ? 'user' : 'assistant',
          ts: 1733350000000 + turn * 1000,
          content: `第 ${turn} 轮讨论：围绕第 ${((turn * 5) % 1000) + 1} 章的星图石碑伏笔与人物动机节奏展开分析与修订建议。`,
        }),
      );
    }
    fs.writeFileSync(chatPath, `${chatLines.join('\n')}\n`, 'utf8');

    return {
      setupMs: Number((performance.now() - t0).toFixed(2)),
      chaptersDir,
      megaChapterPath: path.join(chaptersDir, 'ch-0500.md'),
      megaChapterText,
      monolithicPath,
      monolithicBytes,
      targetShardPath: path.join(shardsDir, 'entity-0250.json'),
      materialPath,
      materialBytes: fs.statSync(materialPath).size,
      chatPath,
      chapterCount: 1000,
      chatTurns: 200,
    };
  }

  function createBenchWorker() {
    const worker = new Worker(__filename);
    let seq = 1;
    const pending = new Map();
    worker.on('message', (msg) => {
      if (msg.type === 'shutdown-ack') return;
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      if (msg.ok) entry.resolve(msg.result);
      else entry.reject(new Error(msg.error));
    });
    return {
      call(payload) {
        const id = `w-${seq++}`;
        return new Promise((resolve, reject) => {
          pending.set(id, { resolve, reject });
          worker.postMessage({ ...payload, id });
        });
      },
      async dispose() {
        worker.postMessage({ type: 'shutdown' });
        await worker.terminate();
      },
    };
  }

  async function measureEventLoopLagDuring(fn) {
    const intervalMs = 10;
    const lags = [];
    let expected = performance.now() + intervalMs;
    const timer = setInterval(() => {
      const now = performance.now();
      lags.push(Math.max(0, now - expected));
      expected = now + intervalMs;
    }, intervalMs);

    const t0 = performance.now();
    try {
      await fn();
    } finally {
      clearInterval(timer);
    }
    const wallMs = performance.now() - t0;
    // Capture one final tick lag if synchronous work completely starved setInterval
    const finalLag = Math.max(0, performance.now() - expected);
    if (lags.length === 0) lags.push(finalLag);
    else lags.push(finalLag);
    const lagStats = statsOf(lags);
    return {
      wallMs: Number(wallMs.toFixed(3)),
      ticksObserved: lags.length,
      maxLagMs: lagStats.maxMs,
      p95LagMs: lagStats.p95Ms,
      medianLagMs: lagStats.medianMs,
    };
  }

  async function main() {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-bench-1000ch-'));
    const benchWorker = createBenchWorker();
    const overallStart = performance.now();

    try {
      const fixture = buildSyntheticProject(tmpRoot);

      // 0. A/A Noise Control (two identical micro-trials, 5x 50k-char stats passes per sample)
      const aaRun1 = await measureSamples(() => {
        for (let k = 0; k < 5; k++) runDocChunkStatsKernel(fixture.megaChapterText);
      });
      const aaRun2 = await measureSamples(() => {
        for (let k = 0; k < 5; k++) runDocChunkStatsKernel(fixture.megaChapterText);
      });
      const aaDriftPct =
        aaRun1.medianMs > 0
          ? Number(
              ((Math.abs(aaRun1.medianMs - aaRun2.medianMs) / aaRun1.medianMs) * 100).toFixed(2),
            )
          : 0;

      // 1. Large-file chunked read (64 KiB viewport window) vs full read on 10 MB material
      const fullReadStats = await measureSamples(async () => {
        const buf = await readFile(fixture.materialPath);
        if (buf.length < 1024) throw new Error('unexpected read size');
      });
      const chunkedReadStats = await measureSamples(async () => {
        const fh = await open(fixture.materialPath, 'r');
        try {
          const buf = Buffer.allocUnsafe(64 * 1024);
          await fh.read(buf, 0, buf.length, 5 * 1024 * 1024);
        } finally {
          await fh.close();
        }
      });

      // 2. Monolithic (~5 MB) vs sharded canon parse + mutate + save
      let monoRev = 1;
      const monolithicStats = await measureSamples(() => {
        const parsed = JSON.parse(fs.readFileSync(fixture.monolithicPath, 'utf8'));
        parsed.entities[250].version = ++monoRev;
        fs.writeFileSync(fixture.monolithicPath, JSON.stringify(parsed), 'utf8');
      });
      let shardRev = 1;
      const shardedStats = await measureSamples(() => {
        const parsed = JSON.parse(fs.readFileSync(fixture.targetShardPath, 'utf8'));
        parsed.version = ++shardRev;
        fs.writeFileSync(fixture.targetShardPath, JSON.stringify(parsed), 'utf8');
      });

      // 3. Main-thread event-loop stall: Synchronous baseline vs ClosureComputeWorker
      const syncBurstLag = await measureEventLoopLagDuring(() => {
        runSyncSearchAndLintBaseline(
          fixture.chaptersDir,
          fixture.megaChapterText,
          '星图石碑共振坐标',
        );
      });
      const workerBurstLag = await measureEventLoopLagDuring(async () => {
        await benchWorker.call({
          type: 'combined-burst',
          chaptersDir: fixture.chaptersDir,
          megaText: fixture.megaChapterText,
          query: '星图石碑共振坐标',
        });
      });

      // 4. Pure CPU kernel timing report inside ClosureComputeWorker (<= 50ms check)
      const docStatsKernelSamples = [];
      const lintKernelSamples = [];
      const bfsSearchSamples = [];
      const chatParseSamples = [];

      // Warmup worker
      await benchWorker.call({ type: 'doc-chunk-stats', text: fixture.megaChapterText });
      await benchWorker.call({ type: 'static-prose-lint', text: fixture.megaChapterText });
      await benchWorker.call({
        type: 'fs-bfs-search',
        rootDir: fixture.chaptersDir,
        query: '星图石碑共振坐标',
      });

      for (let i = 0; i < measuredRuns; i++) {
        const sRes = await benchWorker.call({
          type: 'doc-chunk-stats',
          text: fixture.megaChapterText,
        });
        docStatsKernelSamples.push(sRes.elapsedMs);
        const lRes = await benchWorker.call({
          type: 'static-prose-lint',
          text: fixture.megaChapterText,
        });
        lintKernelSamples.push(lRes.elapsedMs);
        const fRes = await benchWorker.call({
          type: 'fs-bfs-search',
          rootDir: fixture.chaptersDir,
          query: '星图石碑共振坐标',
        });
        bfsSearchSamples.push(fRes.elapsedMs);
        const c0 = performance.now();
        const lines = fs.readFileSync(fixture.chatPath, 'utf8').trim().split('\n');
        for (const line of lines) JSON.parse(line);
        chatParseSamples.push(performance.now() - c0);
      }

      const pureCpuKernels = {
        docChunkStats50kChars: statsOf(docStatsKernelSamples),
        staticProseLint50kChars: statsOf(lintKernelSamples),
        chat200TurnJsonlParse: statsOf(chatParseSamples),
      };
      const asyncFsKernels = {
        fsBfsSearch1000Chapters: statsOf(bfsSearchSamples),
      };

      const exceeding50ms = Object.entries(pureCpuKernels)
        .filter(([, s]) => s.medianMs > 50 || s.p95Ms > 50)
        .map(([name, s]) => ({ name, medianMs: s.medianMs, p95Ms: s.p95Ms }));

      // 5. Wave 0-B Rust R1–R5 JS baseline kernels (warmup + median/p95 + heap delta)
      const r1Fixture = buildR1Fixture();
      const r1Check = runR1CharThreeWayMergeKernel(
        r1Fixture.base,
        r1Fixture.main,
        r1Fixture.branch,
      );
      if (!(r1Check.autoMerged > 0 && r1Check.conflicts > 0)) {
        throw new Error(
          `R1 fixture sanity check failed: autoMerged=${r1Check.autoMerged}, conflicts=${r1Check.conflicts}`,
        );
      }
      const r1Stats = await measureSamples(() =>
        runR1CharThreeWayMergeKernel(r1Fixture.base, r1Fixture.main, r1Fixture.branch),
      );

      const r2Fixture = buildR2Fixture();
      const r2Check = runR2RepetitionAndDeconKernel(
        r2Fixture.chapters50,
        r2Fixture.draftText,
        r2Fixture.sourceExcerpts,
        r2Fixture.properNouns200,
      );
      const r2Stats = await measureSamples(() =>
        runR2RepetitionAndDeconKernel(
          r2Fixture.chapters50,
          r2Fixture.draftText,
          r2Fixture.sourceExcerpts,
          r2Fixture.properNouns200,
        ),
      );

      const r3FixtureText = buildR3Fixture();
      const r3Check = runR3MultiPassProseLintKernel(r3FixtureText);
      const r3Stats = await measureSamples(() => runR3MultiPassProseLintKernel(r3FixtureText));

      const r4Stats = await measureSamples(() =>
        runR4ParallelWalkSearchHashAsync(fixture.chaptersDir, '星图石碑共振坐标', 16),
      );

      const r5Fixture = buildR5VectorFixture(5000, 768);
      const r5Stats = await measureSamples(() => runR5CosineTopKRrfKernel(r5Fixture, 20, 60));

      const rustR1ToR5Baselines = {
        r1_charThreeWayMerge_25kCjk: {
          ...r1Stats,
          autoMerged: r1Check.autoMerged,
          conflicts: r1Check.conflicts,
        },
        r2_repetitionRadar50ch_decon200Nouns: {
          ...r2Stats,
          uniqueEightGrams: r2Check.uniqueEightGrams,
          segmentedWords: r2Check.segmentedWords,
          verbatimHits: r2Check.verbatimHits,
        },
        r3_multiPassProseLint_50kChars: {
          ...r3Stats,
          findings: r3Check.findings,
          tokenCount: r3Check.tokenCount,
          mtld: r3Check.mtld,
        },
        r4_parallelWalkSearchSha256_1000ch: r4Stats,
        r5_cosineTopKRrf_5000x768f32: r5Stats,
      };

      const report = {
        mode: quick ? 'quick' : 'full',
        runs: measuredRuns,
        warmupRuns,
        totalBenchmarkMs: Number((performance.now() - overallStart).toFixed(1)),
        fixture: {
          chapters: fixture.chapterCount,
          megaChapterChars: fixture.megaChapterText.length,
          monolithicCanonMB: Number((fixture.monolithicBytes / (1024 * 1024)).toFixed(2)),
          materialMB: Number((fixture.materialBytes / (1024 * 1024)).toFixed(2)),
          chatTurns: fixture.chatTurns,
          setupMs: fixture.setupMs,
        },
        aaNoiseControl: {
          a1: aaRun1,
          a2: aaRun2,
          medianDriftPct: aaDriftPct,
        },
        largeFileRead10MB: {
          fullRead: fullReadStats,
          chunked64KiBWindow: chunkedReadStats,
          speedupX:
            chunkedReadStats.medianMs > 0
              ? Number((fullReadStats.medianMs / chunkedReadStats.medianMs).toFixed(2))
              : null,
        },
        canonParseSave5MB: {
          monolithic: monolithicStats,
          shardedSingleEntity: shardedStats,
          speedupX:
            shardedStats.medianMs > 0
              ? Number((monolithicStats.medianMs / shardedStats.medianMs).toFixed(2))
              : null,
        },
        mainThreadEventLoopStall: {
          syncBaseline: syncBurstLag,
          closureComputeWorker: workerBurstLag,
        },
        pureCpuKernelReport: {
          thresholdMs: 50,
          kernels: pureCpuKernels,
          asyncFsBfsSearch1000Chapters: asyncFsKernels.fsBfsSearch1000Chapters,
          anyPureCpuKernelExceeds50ms: exceeding50ms.length > 0,
          exceedingKernels: exceeding50ms,
          rustNapiRecommendation:
            exceeding50ms.length > 0
              ? `[legacy 3 worker kernels only] CONSIDER targeted native optimization for: ${exceeding50ms.map((k) => k.name).join(', ')}`
              : '[legacy 3 worker kernels only] Legacy single-pass worker kernels stay <= 50ms; see rustR1ToR5Baselines for Wave 2 native-core R1–R5 evaluation.',
        },
        rustR1ToR5Baselines,
      };

      if (jsonOutput) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      } else {
        const lines = [
          '=== Closure 1,000-Chapter Stress Benchmark ===',
          `Mode: ${report.mode} (warmup=${warmupRuns}, runs=${measuredRuns}) | Total: ${report.totalBenchmarkMs}ms`,
          `Fixture: ${report.fixture.chapters} chapters (ch-0500=${report.fixture.megaChapterChars} chars), canon=${report.fixture.monolithicCanonMB}MB, material=${report.fixture.materialMB}MB, chat=${report.fixture.chatTurns} turns (setup ${report.fixture.setupMs}ms)`,
          '',
          `[A/A Noise Control] A1 median=${aaRun1.medianMs}ms (p95=${aaRun1.p95Ms}ms) vs A2 median=${aaRun2.medianMs}ms (p95=${aaRun2.p95Ms}ms) | drift=${aaDriftPct}%`,
          `[1. 10MB Material Read] Full=${fullReadStats.medianMs}ms (p95=${fullReadStats.p95Ms}ms) vs 64KiB Chunked=${chunkedReadStats.medianMs}ms (p95=${chunkedReadStats.p95Ms}ms) -> ${report.largeFileRead10MB.speedupX}x faster`,
          `[2. 5MB Canon Parse/Save] Monolithic=${monolithicStats.medianMs}ms (p95=${monolithicStats.p95Ms}ms) vs Sharded=${shardedStats.medianMs}ms (p95=${shardedStats.p95Ms}ms) -> ${report.canonParseSave5MB.speedupX}x faster`,
          `[3. Main-Thread Stall] Sync baseline maxLag=${syncBurstLag.maxLagMs}ms (p95=${syncBurstLag.p95LagMs}ms, wall=${syncBurstLag.wallMs}ms) vs ClosureComputeWorker maxLag=${workerBurstLag.maxLagMs}ms (p95=${workerBurstLag.p95LagMs}ms, wall=${workerBurstLag.wallMs}ms)`,
          '[4. Pure CPU Kernel Timing (inside ClosureComputeWorker)]',
          `  - doc-chunk-stats (50k chars):     median=${pureCpuKernels.docChunkStats50kChars.medianMs}ms, p95=${pureCpuKernels.docChunkStats50kChars.p95Ms}ms`,
          `  - static-prose-lint (50k chars):   median=${pureCpuKernels.staticProseLint50kChars.medianMs}ms, p95=${pureCpuKernels.staticProseLint50kChars.p95Ms}ms`,
          `  - chat-200turn-jsonl-parse:        median=${pureCpuKernels.chat200TurnJsonlParse.medianMs}ms, p95=${pureCpuKernels.chat200TurnJsonlParse.p95Ms}ms`,
          `  - fs-bfs-search (1,000 ch async):  median=${asyncFsKernels.fsBfsSearch1000Chapters.medianMs}ms, p95=${asyncFsKernels.fsBfsSearch1000Chapters.p95Ms}ms`,
          '[5. Wave 0-B Rust R1–R5 JS Baseline Kernels]',
          `  - R1 charThreeWayMerge (25k CJK):       median=${r1Stats.medianMs}ms, p95=${r1Stats.p95Ms}ms, heapDelta=${r1Stats.heapDeltaMiB}MiB`,
          `  - R2 repRadar(50ch)+decon(200 nouns):   median=${r2Stats.medianMs}ms, p95=${r2Stats.p95Ms}ms, heapDelta=${r2Stats.heapDeltaMiB}MiB`,
          `  - R3 multiPassProseLint (50k chars):    median=${r3Stats.medianMs}ms, p95=${r3Stats.p95Ms}ms, heapDelta=${r3Stats.heapDeltaMiB}MiB`,
          `  - R4 parallelWalk+Search+SHA256(1000):  median=${r4Stats.medianMs}ms, p95=${r4Stats.p95Ms}ms, heapDelta=${r4Stats.heapDeltaMiB}MiB`,
          `  - R5 cosineTopK+RRF (5000x768 f32):     median=${r5Stats.medianMs}ms, p95=${r5Stats.p95Ms}ms, heapDelta=${r5Stats.heapDeltaMiB}MiB`,
          `Verdict (>50ms pure CPU kernel?): ${report.pureCpuKernelReport.anyPureCpuKernelExceeds50ms ? 'YES' : 'NO'} — ${report.pureCpuKernelReport.rustNapiRecommendation}`,
        ];
        process.stdout.write(`${lines.join('\n')}\n`);
      }
    } finally {
      await benchWorker.dispose();
      if (!keepTmp) {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    }
  }

  main().catch((err) => {
    process.stderr.write(
      `[bench-1000ch] FAILED: ${err instanceof Error ? err.stack : String(err)}\n`,
    );
    process.exit(1);
  });
}
