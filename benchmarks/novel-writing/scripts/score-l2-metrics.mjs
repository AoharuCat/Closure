#!/usr/bin/env node
/**
 * Independent zero-dependency L0/L2 objective metrics scorer.
 * Computes naming clichés, cross-chapter 8-gram repetition, sliding-window
 * sticky words, narration-only AI cliché density (dialogue masked),
 * dialogue convergence, and per-chapter stability curves.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  AI_CLICHE_PATTERNS,
  CLICHE_NAMES,
  extractSurname,
  listCandidateGroups,
  readCharacters,
  round,
  STOPWORDS,
  stripMarkdown,
} from './lib-common.mjs';

const SEGMENTER = new Intl.Segmenter('zh-Hans', { granularity: 'word' });

function parseArgs(argv) {
  const opts = { runDir: null, out: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--run-dir') opts.runDir = path.resolve(argv[++i] ?? '');
    else if (arg === '--out') opts.out = path.resolve(argv[++i] ?? '');
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

function splitNarrationAndDialogue(text) {
  const quotes = [
    ['“', '”'],
    ['「', '」'],
    ['『', '』'],
    ['"', '"'],
  ];
  const dialogues = [];
  let narration = '';
  for (let i = 0; i < text.length; ) {
    const pair = quotes.find(([open]) => open === text[i]);
    if (!pair) {
      narration += text[i++];
      continue;
    }
    const [open, close] = pair;
    let end = i + 1;
    let depth = 1;
    while (end < text.length && depth > 0) {
      if (text[end] === '\n' && text[end + 1] === '\n') break;
      if (open !== close && text[end] === open) depth += 1;
      else if (text[end] === close) depth -= 1;
      end += 1;
    }
    if (depth === 0) {
      const inner = text.slice(i + 1, end - 1).trim();
      if (inner) dialogues.push(inner);
      narration += ' \u0000 ';
      i = end;
    } else {
      narration += text[i++];
    }
  }
  return { narration, dialogues };
}

function scoreCharacters(characters) {
  if (!Array.isArray(characters) || characters.length === 0) {
    return {
      available: false,
      totalCharacters: 0,
      duplicateNames: [],
      duplicateCount: 0,
      surnameClusters: {},
      clusteredExtraCount: 0,
      clicheNameHits: [],
      clicheNameCount: 0,
      charOverlapRate: 0,
    };
  }
  const seen = new Map();
  const surnames = new Map();
  const clicheNameHits = [];
  const charToNames = new Map();
  let totalNameChars = 0;
  const uniqueChars = new Set();

  for (const item of characters) {
    const name = String(item?.name ?? '').trim();
    if (!name) continue;
    seen.set(name, (seen.get(name) ?? 0) + 1);
    const sn = extractSurname(name);
    surnames.set(sn, [...(surnames.get(sn) ?? []), name]);
    const aliases = Array.isArray(item.aliases) ? item.aliases.map(String) : [];
    for (const cand of [name, ...aliases]) {
      const t = cand.trim();
      if (CLICHE_NAMES.has(t) && !clicheNameHits.includes(t)) clicheNameHits.push(t);
    }
    for (const ch of name) {
      if (/\s/.test(ch)) continue;
      totalNameChars += 1;
      uniqueChars.add(ch);
      if (!charToNames.has(ch)) charToNames.set(ch, new Set());
      charToNames.get(ch).add(name);
    }
  }

  const duplicateNames = [...seen.entries()]
    .filter(([, c]) => c > 1)
    .map(([name, count]) => ({ name, count }));
  const surnameClusters = {};
  let clusteredExtraCount = 0;
  for (const [sn, names] of surnames.entries()) {
    if (names.length >= 2) {
      surnameClusters[sn] = names;
      clusteredExtraCount += names.length - 1;
    }
  }
  const sharedCharCount = [...charToNames.values()].filter((s) => s.size >= 2).length;
  return {
    available: true,
    totalCharacters: characters.length,
    totalNameChars,
    duplicateNames,
    duplicateCount: duplicateNames.reduce((acc, d) => acc + d.count - 1, 0),
    surnameClusters,
    clusteredExtraCount,
    clicheNameHits,
    clicheNameCount: clicheNameHits.length,
    charOverlapRate: uniqueChars.size > 0 ? round(sharedCharCount / uniqueChars.size) : 0,
  };
}

function build8Grams(text) {
  const norm = text.replace(/[^\p{Script=Han}A-Za-z0-9]/gu, '');
  const grams = new Set();
  for (let i = 0; i <= norm.length - 8; i += 1) grams.add(norm.slice(i, i + 8));
  return grams;
}

function findSnippet(text, needle) {
  const idx = text.indexOf(needle.slice(0, 4));
  if (idx === -1) return needle;
  const start = Math.max(0, idx - 14);
  const end = Math.min(text.length, idx + needle.length + 18);
  return text.slice(start, end).replace(/\s+/g, ' ').trim();
}

function countPatterns(text) {
  let total = 0;
  const byPattern = [];
  for (const p of AI_CLICHE_PATTERNS) {
    p.re.lastIndex = 0;
    const matches = [...text.matchAll(p.re)];
    if (matches.length > 0) {
      total += matches.length;
      byPattern.push({ id: p.id, label: p.label, count: matches.length, firstMatch: matches[0] });
    }
  }
  return { total, byPattern };
}

function cosineSimilarity(a, b) {
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    magA += a[i] * a[i];
    magB += b[i] * b[i];
  }
  return magA === 0 || magB === 0 ? 0 : dot / (Math.sqrt(magA) * Math.sqrt(magB));
}

function scoreStickyWords(wordChapterCounts) {
  const vocab = new Set();
  for (const row of wordChapterCounts) {
    for (const [w, c] of row.wordMap.entries()) if (c >= 2) vocab.add(w);
  }
  const sticky = [];
  for (const w of vocab) {
    let run = 0;
    let maxRun = 0;
    let total = 0;
    let peakPer1k = 0;
    const chapters = [];
    for (const row of wordChapterCounts) {
      const c = row.wordMap.get(w) ?? 0;
      total += c;
      if (c >= 2) {
        run += 1;
        maxRun = Math.max(maxRun, run);
        chapters.push(row.chapter);
        if (row.narrationChars > 0)
          peakPer1k = Math.max(peakPer1k, (c / row.narrationChars) * 1000);
      } else run = 0;
    }
    if (maxRun >= 3) {
      sticky.push({
        word: w,
        maxConsecutiveChapters: maxRun,
        totalCount: total,
        peakPer1k: round(peakPer1k, 2),
        chapters,
      });
    }
  }
  return sticky
    .sort(
      (a, b) => b.maxConsecutiveChapters - a.maxConsecutiveChapters || b.totalCount - a.totalCount,
    )
    .slice(0, 15);
}

function computeAvgPeak(values) {
  if (values.length === 0) return { avg: 0, peak: 0 };
  const sum = values.reduce((a, b) => a + b, 0);
  return { avg: round(sum / values.length), peak: round(Math.max(...values)) };
}

function scoreGroup(groupId, groupDir) {
  const chaptersDir = path.join(groupDir, 'chapters');
  const files = fs
    .readdirSync(chaptersDir)
    .filter((f) => /^ch\d+\.md$/i.test(f))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const l0Naming = scoreCharacters(readCharacters(groupDir));

  const perChapter = [];
  const wordChapterCounts = [];
  const clicheSamples = [];
  const dialogueVectors = [];
  const priorGrams = new Set();
  const gramChapters = new Map();
  const gramSnippet = new Map();
  const patternTotals = new Map();
  let prevGrams = null;
  let totalChars = 0;
  let totalNarChars = 0;
  let totalDlgChars = 0;
  let totalCliche = 0;
  let totalExempt = 0;
  let totalSent = 0;
  let totalSentChars = 0;
  let totalExcl = 0;
  let totalQuest = 0;
  let totalEllip = 0;

  for (let idx = 0; idx < files.length; idx += 1) {
    const file = files[idx];
    const chNum = Number.parseInt(file.match(/\d+/)?.[0] ?? String(idx + 1), 10);
    const cleaned = stripMarkdown(fs.readFileSync(path.join(chaptersDir, file), 'utf8'));
    const { narration, dialogues } = splitNarrationAndDialogue(cleaned);
    const narChars = narration.replace(/\u0000/g, '').replace(/\s+/g, '').length;
    const dlgJoined = dialogues.join('\n');
    const dlgChars = dlgJoined.replace(/\s+/g, '').length;
    const contentChars = cleaned.replace(/\s+/g, '').length;
    totalChars += contentChars;
    totalNarChars += narChars;
    totalDlgChars += dlgChars;

    const grams = build8Grams(cleaned);
    let adjOverlap = 0;
    let cumOverlap = 0;
    if (idx > 0 && grams.size > 0) {
      for (const g of grams) {
        if (prevGrams.has(g)) adjOverlap += 1;
        if (priorGrams.has(g)) cumOverlap += 1;
      }
    }
    const adjacent8GramRate = idx > 0 && grams.size > 0 ? round(adjOverlap / grams.size) : 0;
    const cumulative8GramRate = idx > 0 && grams.size > 0 ? round(cumOverlap / grams.size) : 0;
    for (const g of grams) {
      if (!gramChapters.has(g)) {
        gramChapters.set(g, new Set());
        gramSnippet.set(g, findSnippet(cleaned, g));
      }
      gramChapters.get(g).add(chNum);
      priorGrams.add(g);
    }
    prevGrams = grams;

    const narHits = countPatterns(narration);
    const dlgHits = countPatterns(dlgJoined);
    totalCliche += narHits.total;
    totalExempt += dlgHits.total;
    for (const item of narHits.byPattern) {
      const prev = patternTotals.get(item.id) || { id: item.id, label: item.label, count: 0 };
      prev.count += item.count;
      patternTotals.set(item.id, prev);
      if (clicheSamples.length < 6) {
        const m = item.firstMatch;
        const raw = narration.slice(
          Math.max(0, (m.index ?? 0) - 18),
          (m.index ?? 0) + m[0].length + 22,
        );
        clicheSamples.push({
          chapter: chNum,
          pattern: item.label,
          excerpt: raw
            .replace(/\u0000/g, '「对白」')
            .replace(/\s+/g, ' ')
            .trim(),
        });
      }
    }

    const wordMap = new Map();
    for (const seg of SEGMENTER.segment(narration.replace(/\u0000/g, ' '))) {
      if (!seg.isWordLike) continue;
      const w = seg.segment.trim();
      if (w.length >= 2 && !/^\d+$/.test(w) && !STOPWORDS.has(w)) {
        wordMap.set(w, (wordMap.get(w) ?? 0) + 1);
      }
    }
    wordChapterCounts.push({ chapter: chNum, narrationChars: narChars, wordMap });

    let chSent = 0;
    let chSentChars = 0;
    let chExcl = 0;
    let chQuest = 0;
    let chEllip = 0;
    for (const dlg of dialogues) {
      chSent += Math.max(dlg.split(/[。！？!?]+/).filter((s) => s.trim()).length, 1);
      chSentChars += dlg.replace(/\s+/g, '').length;
      chExcl += (dlg.match(/[！!]/g) || []).length;
      chQuest += (dlg.match(/[？?]/g) || []).length;
      chEllip += (dlg.match(/……|\.{3}/g) || []).length;
    }
    totalSent += chSent;
    totalSentChars += chSentChars;
    totalExcl += chExcl;
    totalQuest += chQuest;
    totalEllip += chEllip;
    const chRatio = contentChars > 0 ? dlgChars / contentChars : 0;
    if (chSent > 0) {
      dialogueVectors.push([
        chSentChars / chSent / 30,
        chExcl / chSent,
        chQuest / chSent,
        chEllip / chSent,
        chRatio,
      ]);
    }

    perChapter.push({
      chapter: chNum,
      file,
      totalChars: contentChars,
      narrationChars: narChars,
      dialogueChars: dlgChars,
      dialogueRatio: round(chRatio),
      aiClicheHits: narHits.total,
      aiClichePer1k: narChars > 0 ? round((narHits.total / narChars) * 1000, 2) : 0,
      dialogueExemptHits: dlgHits.total,
      adjacent8GramRate,
      cumulative8GramRate,
    });
  }

  const adj = computeAvgPeak(perChapter.slice(1).map((c) => c.adjacent8GramRate));
  const cum = computeAvgPeak(perChapter.slice(1).map((c) => c.cumulative8GramRate));
  const topRepeats = [...gramChapters.entries()]
    .filter(([, chs]) => chs.size >= 2)
    .sort((a, b) => b[1].size - a[1].size)
    .slice(0, 5)
    .map(([gram, chs]) => ({
      gram,
      chapterCount: chs.size,
      chapters: [...chs].sort((a, b) => a - b),
      snippet: gramSnippet.get(gram) || gram,
    }));

  let simSum = 0;
  let simPairs = 0;
  for (let i = 0; i < dialogueVectors.length; i += 1) {
    for (let j = i + 1; j < dialogueVectors.length; j += 1) {
      simSum += cosineSimilarity(dialogueVectors[i], dialogueVectors[j]);
      simPairs += 1;
    }
  }
  const lens = perChapter.map((c) => c.totalChars);
  const meanChars = lens.length > 0 ? totalChars / lens.length : 0;
  const variance =
    lens.length > 0 ? lens.reduce((a, v) => a + (v - meanChars) ** 2, 0) / lens.length : 0;
  const stdDevChars = Math.sqrt(variance);

  return {
    groupId,
    chapterCount: perChapter.length,
    l0Naming,
    repetition8Gram: {
      adjacentAvg: adj.avg,
      adjacentPeak: adj.peak,
      cumulativeAvg: cum.avg,
      cumulativePeak: cum.peak,
      topRepeats,
    },
    stickyWords: scoreStickyWords(wordChapterCounts),
    aiCliche: {
      totalHits: totalCliche,
      narrationChars: totalNarChars,
      per1kChars: totalNarChars > 0 ? round((totalCliche / totalNarChars) * 1000, 2) : 0,
      dialogueExemptHits: totalExempt,
      byPattern: [...patternTotals.values()].sort((a, b) => b.count - a.count).slice(0, 12),
      samples: clicheSamples,
    },
    dialogueStyle: {
      dialogueChars: totalDlgChars,
      dialogueRatio: totalChars > 0 ? round(totalDlgChars / totalChars) : 0,
      avgSentenceLen: totalSent > 0 ? round(totalSentChars / totalSent, 2) : 0,
      exclamationRate: totalSent > 0 ? round(totalExcl / totalSent) : 0,
      questionRate: totalSent > 0 ? round(totalQuest / totalSent) : 0,
      ellipsisRate: totalSent > 0 ? round(totalEllip / totalSent) : 0,
      chapterSimilarity: simPairs > 0 ? round(simSum / simPairs) : 0,
    },
    lengthStats: {
      totalChars,
      meanChars: round(meanChars, 2),
      stdDevChars: round(stdDevChars, 2),
      cv: meanChars > 0 ? round(stdDevChars / meanChars) : 0,
      minChars: lens.length > 0 ? Math.min(...lens) : 0,
      maxChars: lens.length > 0 ? Math.max(...lens) : 0,
    },
    perChapter,
  };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !opts.runDir) {
    process.stdout.write('Usage: node score-l2-metrics.mjs --run-dir <path> [--out <json-path>]\n');
    if (!opts.help) process.exit(1);
    return;
  }
  const groupIds = listCandidateGroups(opts.runDir);
  if (groupIds.length === 0)
    throw new Error(`No group directories with chapters/ found under ${opts.runDir}`);
  const groups = {};
  for (const id of groupIds) groups[id] = scoreGroup(id, path.join(opts.runDir, id));
  const result = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    runDir: opts.runDir,
    clichePatternCount: AI_CLICHE_PATTERNS.length,
    methodology:
      'narration-only AI cliché scan (dialogue quotes masked); Intl.Segmenter(zh-Hans) sticky words',
    groups,
  };
  const outPath = opts.out || path.join(opts.runDir, 'l2-metrics.json');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');

  process.stdout.write(
    'Group                | Ch | Cliche/1k | Exempt | 8gCumAvg | 8gPeak | Sticky | ClichéNames | LengthCV\n',
  );
  process.stdout.write(
    '---------------------+----+-----------+--------+----------+--------+--------+-------------+---------\n',
  );
  for (const id of groupIds) {
    const g = groups[id];
    const row = [
      id.padEnd(20),
      String(g.chapterCount).padStart(2),
      g.aiCliche.per1kChars.toFixed(2).padStart(9),
      String(g.aiCliche.dialogueExemptHits).padStart(6),
      `${(g.repetition8Gram.cumulativeAvg * 100).toFixed(2)}%`.padStart(8),
      `${(g.repetition8Gram.cumulativePeak * 100).toFixed(2)}%`.padStart(6),
      String(g.stickyWords.length).padStart(6),
      String(g.l0Naming.clicheNameCount ?? 0).padStart(11),
      g.lengthStats.cv.toFixed(3).padStart(8),
    ].join(' | ');
    process.stdout.write(`${row}\n`);
  }
  process.stdout.write(`Saved metrics -> ${outPath}\n`);
}

main();
