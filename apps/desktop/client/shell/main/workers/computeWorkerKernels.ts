import { performance } from 'node:perf_hooks';

export interface DocHeadingStat {
  readonly level: number;
  readonly text: string;
  readonly line: number;
  readonly charOffset: number;
}

export interface DocChunkStatsInput {
  readonly text?: string;
  readonly chunks?: readonly string[];
  readonly readingSpeedCpm?: number;
}

export interface DocChunkStatsResult {
  readonly totalCharCount: number;
  readonly nonWhitespaceCharCount: number;
  readonly cjkCharCount: number;
  readonly latinWordCount: number;
  readonly paragraphCount: number;
  readonly sentenceCount: number;
  readonly dialogueCharCount: number;
  readonly dialogueRatio: number;
  readonly avgSentenceLength: number;
  readonly maxParagraphLength: number;
  readonly headings: readonly DocHeadingStat[];
  readonly estimatedReadMinutes: number;
  readonly chunkCount: number;
  readonly elapsedMs: number;
}

export type StaticProseLintLevel = 'L1' | 'L2' | 'L3' | 'L4';
export type StaticProseLintSeverity = 'info' | 'warn' | 'error';

export interface StaticProseLintIssue {
  readonly level: StaticProseLintLevel;
  readonly ruleId: string;
  readonly severity: StaticProseLintSeverity;
  readonly message: string;
  readonly line: number;
  readonly charOffset: number;
  readonly snippet: string;
}

export interface StaticProseLintInput {
  readonly text: string;
  readonly maxIssues?: number;
  readonly customBannedPhrases?: readonly string[];
}

export interface StaticProseLintResult {
  readonly levelScores: Readonly<Record<StaticProseLintLevel, number>>;
  readonly overallScore: number;
  readonly issueCount: number;
  readonly issues: readonly StaticProseLintIssue[];
  readonly metrics: {
    readonly totalChars: number;
    readonly paragraphCount: number;
    readonly sentenceCount: number;
    readonly dialogueRatio: number;
    readonly crutchDensityPer1k: number;
    readonly avgSentenceChars: number;
  };
  readonly elapsedMs: number;
}

const AI_SLOP_CRUTCH_PHRASES: readonly string[] = [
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
  'delve into',
  'a testament to',
  'shiver ran down',
];

const DIALOGUE_ATTRIBUTION_RE = /(?:说道|问道|冷笑道|低声道|笑着说|开口道|沉声道|淡淡道)/g;
const CJK_CHAR_RE = /[\u3400-\u9fff\uf900-\ufaff]/g;
const LATIN_WORD_RE = /[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/g;
const DIALOGUE_SEGMENT_RE = /(?:“[^”\n]*”|「[^」\n]*」|『[^』\n]*』|"[^"\n]*")/g;
const HEADING_RE = /^(#{1,6})\s+(.+?)\s*$/;
const REPEATED_PUNCT_RE = /([！？!?，,。\.])\1{2,}/g;

export function createAbortError(message = 'compute-worker/aborted'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

export function checkAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError(
      signal.reason instanceof Error ? signal.reason.message : 'compute-worker/aborted',
    );
  }
}

export function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

export function locateLineAndColumn(
  lineStarts: readonly number[],
  offset: number,
): { line: number; column: number } {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (lineStarts[mid]! <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  const idx = Math.max(0, hi);
  return { line: idx + 1, column: offset - lineStarts[idx]! + 1 };
}

/**
 * Deterministic large-manuscript analytics: CJK/Latin counts, dialogue ratio, sentence/paragraph
 * structure, and Markdown heading outline.
 */
export function runDocChunkStats(
  input: DocChunkStatsInput,
  signal?: AbortSignal,
): DocChunkStatsResult {
  const startedAt = performance.now();
  checkAborted(signal);

  const chunks = input.chunks && input.chunks.length > 0 ? input.chunks : [input.text ?? ''];
  const fullText = chunks.length === 1 ? chunks[0]! : chunks.join('\n\n');
  const normalized = fullText.replace(/\r\n?/g, '\n');

  const totalCharCount = normalized.length;
  let nonWhitespaceCharCount = 0;
  for (let i = 0; i < normalized.length; i++) {
    const code = normalized.charCodeAt(i);
    if (code !== 32 && code !== 9 && code !== 10 && code !== 13 && code !== 0x3000) {
      nonWhitespaceCharCount += 1;
    }
  }

  const cjkMatches = normalized.match(CJK_CHAR_RE);
  const cjkCharCount = cjkMatches ? cjkMatches.length : 0;
  const latinMatches = normalized.match(LATIN_WORD_RE);
  const latinWordCount = latinMatches ? latinMatches.length : 0;

  let dialogueCharCount = 0;
  DIALOGUE_SEGMENT_RE.lastIndex = 0;
  let dMatch: RegExpExecArray | null;
  while ((dMatch = DIALOGUE_SEGMENT_RE.exec(normalized)) !== null) {
    dialogueCharCount += Math.max(0, dMatch[0].length - 2);
  }

  const headings: DocHeadingStat[] = [];
  const lines = normalized.split('\n');
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const hm = HEADING_RE.exec(line);
    if (hm) {
      headings.push({ level: hm[1]!.length, text: hm[2]!.trim(), line: i + 1, charOffset: offset });
    }
    offset += line.length + 1;
  }

  checkAborted(signal);

  const paragraphs = normalized
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  let maxParagraphLength = 0;
  for (const p of paragraphs) {
    if (p.length > maxParagraphLength) maxParagraphLength = p.length;
  }

  const sentences = normalized
    .split(/[。！？!?]+|\.\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 1);
  const sentenceCount = sentences.length;
  const totalSentenceChars = sentences.reduce((sum, s) => sum + s.length, 0);
  const avgSentenceLength =
    sentenceCount > 0 ? Number((totalSentenceChars / sentenceCount).toFixed(2)) : 0;

  const dialogueRatio =
    nonWhitespaceCharCount > 0
      ? Number(Math.min(1, dialogueCharCount / nonWhitespaceCharCount).toFixed(4))
      : 0;
  const speed = Math.max(100, input.readingSpeedCpm ?? 500);
  const estimatedReadMinutes = Number(((cjkCharCount + latinWordCount) / speed).toFixed(2));

  return {
    totalCharCount,
    nonWhitespaceCharCount,
    cjkCharCount,
    latinWordCount,
    paragraphCount: paragraphs.length,
    sentenceCount,
    dialogueCharCount,
    dialogueRatio,
    avgSentenceLength,
    maxParagraphLength,
    headings,
    estimatedReadMinutes,
    chunkCount: chunks.length,
    elapsedMs: performance.now() - startedAt,
  };
}

/**
 * Deterministic L1-L4 static prose lint kernel designed to run off the Electron Main thread.
 */
export function runStaticProseLint(
  input: StaticProseLintInput,
  signal?: AbortSignal,
): StaticProseLintResult {
  const startedAt = performance.now();
  checkAborted(signal);

  const normalized = (input.text ?? '').replace(/\r\n?/g, '\n');
  const maxIssues = Math.max(10, Math.min(500, Math.floor(input.maxIssues ?? 120)));
  const stats = runDocChunkStats({ text: normalized }, signal);
  const lineStarts = buildLineStarts(normalized);
  const issues: StaticProseLintIssue[] = [];
  const penalties: Record<StaticProseLintLevel, number> = { L1: 0, L2: 0, L3: 0, L4: 0 };

  const pushIssue = (issue: StaticProseLintIssue, penalty: number): void => {
    penalties[issue.level] += penalty;
    if (issues.length < maxIssues) issues.push(issue);
  };

  // L1: Mechanical punctuation & formatting
  REPEATED_PUNCT_RE.lastIndex = 0;
  let punctMatch: RegExpExecArray | null;
  while ((punctMatch = REPEATED_PUNCT_RE.exec(normalized)) !== null) {
    const loc = locateLineAndColumn(lineStarts, punctMatch.index);
    pushIssue(
      {
        level: 'L1',
        ruleId: 'L1-repeated-punctuation',
        severity: 'warn',
        message: `Repeated punctuation "${punctMatch[0]}"`,
        line: loc.line,
        charOffset: punctMatch.index,
        snippet: normalized.slice(
          Math.max(0, punctMatch.index - 12),
          punctMatch.index + punctMatch[0].length + 12,
        ),
      },
      3,
    );
  }

  const openCjkQuotes = (normalized.match(/“/g) ?? []).length;
  const closeCjkQuotes = (normalized.match(/”/g) ?? []).length;
  if (openCjkQuotes !== closeCjkQuotes) {
    pushIssue(
      {
        level: 'L1',
        ruleId: 'L1-unbalanced-cjk-quotes',
        severity: 'error',
        message: `Unbalanced CJK quotes: ${openCjkQuotes} opening vs ${closeCjkQuotes} closing`,
        line: 1,
        charOffset: 0,
        snippet: `“=${openCjkQuotes} / ”=${closeCjkQuotes}`,
      },
      12,
    );
  }

  // L2: AI-slop / crutch-word density
  const phrases = [...AI_SLOP_CRUTCH_PHRASES, ...(input.customBannedPhrases ?? [])];
  const lowerText = normalized.toLowerCase();
  let crutchHits = 0;
  for (const phrase of phrases) {
    if (!phrase) continue;
    const needle = phrase.toLowerCase();
    let from = 0;
    let phraseCount = 0;
    while (from < lowerText.length) {
      const idx = lowerText.indexOf(needle, from);
      if (idx === -1) break;
      crutchHits += 1;
      phraseCount += 1;
      if (phraseCount <= 3) {
        const loc = locateLineAndColumn(lineStarts, idx);
        pushIssue(
          {
            level: 'L2',
            ruleId: 'L2-crutch-phrase',
            severity: phraseCount >= 2 ? 'warn' : 'info',
            message: `Crutch/cliche phrase "${phrase}"`,
            line: loc.line,
            charOffset: idx,
            snippet: normalized
              .slice(Math.max(0, idx - 16), idx + phrase.length + 16)
              .replace(/\n/g, ' '),
          },
          2,
        );
      }
      from = idx + needle.length;
    }
  }
  const crutchDensityPer1k =
    stats.nonWhitespaceCharCount > 0
      ? Number(((crutchHits * 1000) / stats.nonWhitespaceCharCount).toFixed(2))
      : 0;
  if (crutchDensityPer1k > 4) {
    pushIssue(
      {
        level: 'L2',
        ruleId: 'L2-high-crutch-density',
        severity: 'warn',
        message: `High crutch-word density (${crutchDensityPer1k}/1k chars)`,
        line: 1,
        charOffset: 0,
        snippet: `${crutchHits} hits across ${stats.nonWhitespaceCharCount} chars`,
      },
      Math.min(25, Math.round(crutchDensityPer1k * 2)),
    );
  }

  checkAborted(signal);

  // L3: Sentence rhythm, run-ons & repetitive paragraph openers
  const sentenceRegex = /[^。！？!?\n]+(?:[。！？!?]+|$)/g;
  let sMatch: RegExpExecArray | null;
  let consecutiveSimilar = 0;
  let prevLen = -1;
  while ((sMatch = sentenceRegex.exec(normalized)) !== null) {
    const raw = sMatch[0].trim();
    if (raw.length < 4) continue;
    if (raw.length > 120) {
      const loc = locateLineAndColumn(lineStarts, sMatch.index);
      pushIssue(
        {
          level: 'L3',
          ruleId: 'L3-run-on-sentence',
          severity: 'warn',
          message: `Run-on sentence (${raw.length} chars > 120)`,
          line: loc.line,
          charOffset: sMatch.index,
          snippet: raw.slice(0, 64),
        },
        4,
      );
    }
    if (prevLen > 0 && Math.abs(raw.length - prevLen) <= 4) {
      consecutiveSimilar += 1;
      if (consecutiveSimilar === 4) {
        const loc = locateLineAndColumn(lineStarts, sMatch.index);
        pushIssue(
          {
            level: 'L3',
            ruleId: 'L3-monotonous-rhythm',
            severity: 'info',
            message: 'Monotonous rhythm: 5 consecutive sentences with near-identical length',
            line: loc.line,
            charOffset: sMatch.index,
            snippet: raw.slice(0, 48),
          },
          5,
        );
      }
    } else {
      consecutiveSimilar = 0;
    }
    prevLen = raw.length;
  }

  const paraBlocks = normalized.split(/\n{2,}/);
  let paraOffset = 0;
  let prevOpener = '';
  let sameOpenerStreak = 0;
  for (const rawPara of paraBlocks) {
    const trimmed = rawPara.trim();
    if (trimmed.length > 0) {
      const opener = trimmed.slice(0, 2);
      if (opener === prevOpener && opener.length === 2 && !opener.startsWith('#')) {
        sameOpenerStreak += 1;
        if (sameOpenerStreak === 2) {
          const loc = locateLineAndColumn(lineStarts, paraOffset);
          pushIssue(
            {
              level: 'L3',
              ruleId: 'L3-repetitive-paragraph-opener',
              severity: 'warn',
              message: `3 consecutive paragraphs begin with "${opener}"`,
              line: loc.line,
              charOffset: paraOffset,
              snippet: trimmed.slice(0, 48),
            },
            6,
          );
        }
      } else {
        sameOpenerStreak = 0;
      }
      prevOpener = opener;

      if (trimmed.length > 600) {
        const loc = locateLineAndColumn(lineStarts, paraOffset);
        pushIssue(
          {
            level: 'L4',
            ruleId: 'L4-wall-of-text',
            severity: 'warn',
            message: `Long uninterrupted paragraph (${trimmed.length} chars > 600)`,
            line: loc.line,
            charOffset: paraOffset,
            snippet: trimmed.slice(0, 64),
          },
          6,
        );
      }
    }
    paraOffset += rawPara.length + 2;
  }

  // L4: Repetitive dialogue attribution verbs
  let lastTag = '';
  let tagStreak = 0;
  DIALOGUE_ATTRIBUTION_RE.lastIndex = 0;
  let attrMatch: RegExpExecArray | null;
  while ((attrMatch = DIALOGUE_ATTRIBUTION_RE.exec(normalized)) !== null) {
    const tag = attrMatch[0];
    if (tag === lastTag) {
      tagStreak += 1;
      if (tagStreak === 2) {
        const loc = locateLineAndColumn(lineStarts, attrMatch.index);
        pushIssue(
          {
            level: 'L4',
            ruleId: 'L4-repetitive-dialogue-tag',
            severity: 'info',
            message: `Dialogue attribution "${tag}" repeated 3 times consecutively`,
            line: loc.line,
            charOffset: attrMatch.index,
            snippet: normalized
              .slice(Math.max(0, attrMatch.index - 16), attrMatch.index + 24)
              .replace(/\n/g, ' '),
          },
          4,
        );
      }
    } else {
      tagStreak = 0;
      lastTag = tag;
    }
  }

  const levelScores: Record<StaticProseLintLevel, number> = {
    L1: Math.max(0, 100 - penalties.L1),
    L2: Math.max(0, 100 - penalties.L2),
    L3: Math.max(0, 100 - penalties.L3),
    L4: Math.max(0, 100 - penalties.L4),
  };
  const overallScore = Math.round(
    (levelScores.L1 + levelScores.L2 + levelScores.L3 + levelScores.L4) / 4,
  );

  return {
    levelScores,
    overallScore,
    issueCount: issues.length,
    issues,
    metrics: {
      totalChars: stats.totalCharCount,
      paragraphCount: stats.paragraphCount,
      sentenceCount: stats.sentenceCount,
      dialogueRatio: stats.dialogueRatio,
      crutchDensityPer1k,
      avgSentenceChars: stats.avgSentenceLength,
    },
    elapsedMs: performance.now() - startedAt,
  };
}
