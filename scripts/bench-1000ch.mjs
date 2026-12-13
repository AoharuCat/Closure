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
    for (let i = 0; i < runs; i++) {
      const t0 = performance.now();
      await fn();
      samples.push(performance.now() - t0);
    }
    return statsOf(samples);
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
              ? `CONSIDER targeted native optimization for: ${exceeding50ms.map((k) => k.name).join(', ')}`
              : 'NO Rust/napi-rs needed: ALL deterministic pure-CPU kernels stay strictly <= 50ms inside ClosureComputeWorker.',
        },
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
