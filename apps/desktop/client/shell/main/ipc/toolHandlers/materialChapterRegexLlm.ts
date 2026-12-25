/**
 * 需求 A 叶模块：AI 生成本书专属行级分章正则（优先于 4,000 字 fixed-length）。
 * 1) 三段分层短行抽样（头 15% 跳前 3% / 中 40%–60% / 尾 15%，<= 6,000 字）；
 * 2) 严格复用 tavernCompat isRedosSuspect + 多重语法/探针防御；
 * 3) 逐行测试 1..120 字短行 + 250ms 熔断（绝不对 3MB 全文直接跑正则）；
 * 4) 首次与补修重试传不同 requestKey（防 PiDurable replay 撞键）；Hard Never-Throws。
 */
import { scanLines, type LineSpan } from '@closure/shared-contracts/server';
import { isRedosSuspect } from '@closure/creative-domains/runtime/tavernCompat/l1/regexSafety';
import { computeMedian, type ChapterBoundary } from './materialChapterFallback';
import type { MaterialGenerateText } from './materialIngest';

export const CHAPTER_REGEX_REQUEST_KEY_GEN = 'chapter-regex-gen';
export const CHAPTER_REGEX_REQUEST_KEY_REPAIR = 'chapter-regex-repair-1';
export const CHAPTER_REGEX_MAX_TOKENS = 512;

const SAMPLE_MAX_LINE_CHARS = 60;
const SAMPLE_MAX_PROMPT_CHARS = 6_000;
const SAMPLE_TARGET_PER_BUCKET = 36;
const MAX_LINE_TEST_LEN = 120;
const SCAN_CHECK_INTERVAL = 100;
const SCAN_BUDGET_MS = 250;
const SLOW_LINE_MS = 10;
const MIN_PATTERN_LEN = 2;
const MAX_PATTERN_LEN = 200;
const MAX_UNBOUNDED_QUANTIFIERS = 3;
const MIN_HITS = 3;
const MIN_MEDIAN_GAP = 400;
const MIN_COVERAGE = 0.6;
const MAX_GAP_MULTIPLIER = 25;
const MAX_GAP_FLOOR = 80_000;
const GIANT_OUTLIER_FLOOR = 20_000;
const GIANT_OUTLIER_MAX_RATIO = 0.3;

const THEMATIC_BREAK_RE = /^([-_*])(?:[ \t]*\1){2,}$/;
const DIALOGUE_LEAD_RE = /^[“"「『]/;
const BACKREF_RE = /(?<!\\)(?:\\\\)*(?:\\[1-9]|\\k<)/;
const LOOKBEHIND_RE = /(?<!\\)(?:\\\\)*\(\?<[=!]/;
const PROBE_ZH = '今天天气很好，他推开门走了出去。';
const PROBE_EN = 'He walked out of the room silently.';
export const CHAPTER_REGEX_SYSTEM_PROMPT =
  '你是长篇小说结构分析器。根据三段短行样本判断是否有稳定章节标题行格式。' +
  '若有，输出匹配单行 trim 文本的 JS 正则（首尾锚定 ^...$，禁反向引用/后行断言/跨行通配/嵌套量词），' +
  'flags 仅限 "u" 或 "iu"。只输出纯 JSON：{"hasChapters":boolean,"pattern":string|null,"flags":"u"|"iu","reason"?:string}。';

function pickEvenly<T>(items: readonly T[], limit: number): T[] {
  if (items.length <= limit) return [...items];
  if (limit <= 1) return [items[0]!];
  return Array.from(
    { length: limit },
    (_, i) => items[Math.round((i * (items.length - 1)) / (limit - 1))]!,
  );
}

/** 三段分层短行抽样：头 15%（跳前 3% 目录簇） / 中 40%–60% / 尾 15%。 */
export function sampleShortLinesForChapterRegex(text: string, preScanned?: LineSpan[]): string[] {
  const len = text.length;
  if (len === 0) return [];
  const lines = preScanned ?? scanLines(text);
  const headMin = len >= 10_000 ? len * 0.03 : 0;
  const buckets: [string[], string[], string[]] = [[], [], []];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const t = line.trimmed;
    if (
      !t ||
      t.length > SAMPLE_MAX_LINE_CHARS ||
      THEMATIC_BREAK_RE.test(t) ||
      DIALOGUE_LEAD_RE.test(t)
    )
      continue;
    const tag = `${i === 0 || !lines[i - 1]!.trimmed ? '[空行前]' : ''}${i + 1 >= lines.length || !lines[i + 1]!.trimmed ? '[空行后]' : ''}`;
    const entry = tag ? `${tag} ${t}` : t;
    if (line.start >= headMin && line.start <= len * 0.15) buckets[0].push(entry);
    else if (line.start >= len * 0.4 && line.start <= len * 0.6) buckets[1].push(entry);
    else if (line.start >= len * 0.85) buckets[2].push(entry);
  }
  const capped: string[] = [];
  let totalChars = 0;
  for (const row of buckets.flatMap((b) => pickEvenly(b, SAMPLE_TARGET_PER_BUCKET))) {
    if (totalChars + row.length + 1 > SAMPLE_MAX_PROMPT_CHARS) break;
    capped.push(row);
    totalChars += row.length + 1;
  }
  return capped;
}

export type SafeRegexResult = { ok: true; regex: RegExp } | { ok: false; reason: string };

function inspectPatternStructure(body: string): { topAlt: boolean; unbounded: number } {
  let depth = 0,
    inClass = false,
    topAlt = false,
    unbounded = 0;
  for (let i = 0; i < body.length; i += 1) {
    const c = body[i]!;
    if (c === '\\') {
      i += 1;
      continue;
    }
    if (inClass) {
      if (c === ']') inClass = false;
      continue;
    }
    if (c === '[') inClass = true;
    else if (c === '(') depth += 1;
    else if (c === ')' && depth > 0) depth -= 1;
    else if (c === '|' && depth === 0) topAlt = true;
    else if (c === '+' || c === '*' || (c === '{' && /^\{\s*\d+\s*,\s*\}/.test(body.slice(i))))
      unbounded += 1;
  }
  return { topAlt, unbounded };
}

/** 严格 ReDoS 与语法安全校验（复用 isRedosSuspect + 强制整行锚定 + 无界量词上限）。 */
export function validateSafeLineChapterRegex(pattern: string, flags: string): SafeRegexResult {
  if (flags !== 'u' && flags !== 'iu') return { ok: false, reason: 'invalid-flags' };
  if (pattern.length < MIN_PATTERN_LEN || pattern.length > MAX_PATTERN_LEN) {
    return { ok: false, reason: 'invalid-length' };
  }
  if (
    !pattern.startsWith('^') ||
    !pattern.endsWith('$') ||
    /(?<!\\)(?:\\\\)*\\$/.test(pattern.slice(0, -1))
  ) {
    return { ok: false, reason: 'missing-anchors' };
  }
  const { topAlt, unbounded } = inspectPatternStructure(pattern.slice(1, -1));
  if (topAlt) return { ok: false, reason: 'ungrouped-alternation' };
  if (unbounded > MAX_UNBOUNDED_QUANTIFIERS) return { ok: false, reason: 'too-many-quantifiers' };
  if (BACKREF_RE.test(pattern)) return { ok: false, reason: 'unsafe-backreference' };
  if (LOOKBEHIND_RE.test(pattern)) return { ok: false, reason: 'unsafe-lookbehind' };
  if (pattern.includes('[\\s\\S]') || pattern.includes('[\\S\\s]') || pattern.includes('[^]')) {
    return { ok: false, reason: 'unsafe-multiline-wildcard' };
  }
  if (isRedosSuspect(pattern)) return { ok: false, reason: 'unsafe-redos' };
  let regex: RegExp;
  try {
    regex = new RegExp(pattern, flags);
  } catch {
    return { ok: false, reason: 'invalid-syntax' };
  }
  if (regex.test('')) return { ok: false, reason: 'matches-empty' };
  if (regex.test(PROBE_ZH) || regex.test(PROBE_EN)) return { ok: false, reason: 'matches-prose' };
  return { ok: true, regex };
}

export type VerifyRegexSplitResult =
  | { ok: true; boundaries: ChapterBoundary[]; hitCount: number; medianGap: number }
  | { ok: false; reason: string; detail: string; sampleHits: string[] };

/** 逐行安全扫描与全书量化验算（含 250ms 熔断预算）。 */
export function verifyRegexChapterSplit(
  text: string,
  regex: RegExp,
  preScanned?: LineSpan[],
  budgetMs: number = SCAN_BUDGET_MS,
): VerifyRegexSplitResult {
  const lines = preScanned ?? scanLines(text);
  const startMs = Date.now();
  const hits: Array<{ start: number; title: string }> = [];
  const sampleHits: string[] = [];

  const fail = (reason: string, detail: string): VerifyRegexSplitResult => ({
    ok: false,
    reason,
    detail,
    sampleHits,
  });
  for (let i = 0; i < lines.length; i += 1) {
    if (i > 0 && i % SCAN_CHECK_INTERVAL === 0 && Date.now() - startMs > budgetMs) {
      return fail('scan-timeout', `超 ${budgetMs}ms 熔断`);
    }
    const line = lines[i]!;
    const t = line.trimmed;
    if (!t || t.length > MAX_LINE_TEST_LEN) continue;
    const t0 = Date.now();
    const matched = regex.test(t);
    if (Date.now() - t0 > SLOW_LINE_MS && Date.now() - startMs > budgetMs) {
      return fail('scan-timeout', `超 ${budgetMs}ms 熔断`);
    }
    if (!matched) continue;
    hits.push({ start: line.start, title: t });
    if (sampleHits.length < 8) sampleHits.push(t);
  }
  const maxHits = Math.max(500, Math.ceil(text.length / 300));
  if (hits.length < MIN_HITS) return fail('too-few-hits', `仅命中 ${hits.length} 条`);
  if (hits.length > maxHits) return fail('too-many-hits', `命中 ${hits.length}>${maxHits}`);
  const gaps: number[] = [];
  for (let i = 1; i < hits.length; i += 1) gaps.push(hits[i]!.start - hits[i - 1]!.start);
  gaps.push(text.length - hits[hits.length - 1]!.start);
  const medianGap = computeMedian(gaps);
  if (medianGap < MIN_MEDIAN_GAP) return fail('low-median', `中位 ${Math.round(medianGap)} 字`);
  const coverage = 1 - hits[0]!.start / text.length;
  if (coverage < MIN_COVERAGE) return fail('low-coverage', `覆盖 ${(coverage * 100).toFixed(1)}%`);
  const maxGap = Math.max(...gaps);
  if (maxGap > Math.max(medianGap * MAX_GAP_MULTIPLIER, MAX_GAP_FLOOR)) {
    return fail('outlier-gap', `最大章距 ${maxGap} 字`);
  }
  const outlierSum = gaps.reduce(
    (s, g) => s + (g > Math.max(medianGap * 8, GIANT_OUTLIER_FLOOR) ? g : 0),
    0,
  );
  if (outlierSum / text.length > GIANT_OUTLIER_MAX_RATIO) {
    return fail(
      'giant-outlier-ratio',
      `巨型段占比 ${((outlierSum / text.length) * 100).toFixed(1)}%`,
    );
  }

  const boundaries: ChapterBoundary[] = [];
  if (hits[0]!.start > 0 && text.slice(0, hits[0]!.start).trim() !== '') {
    boundaries.push({ start: 0, end: hits[0]!.start, title: null });
  }
  for (let i = 0; i < hits.length; i += 1) {
    const start = hits[i]!.start;
    const end = i + 1 < hits.length ? hits[i + 1]!.start : text.length;
    if (text.slice(start, end).trim() !== '')
      boundaries.push({ start, end, title: hits[i]!.title });
  }
  return { ok: true, boundaries, hitCount: hits.length, medianGap };
}

interface ParsedRegexJson {
  hasChapters: boolean;
  pattern: string | null;
  flags: string;
}

/** 严格解析 LLM 输出 JSON。 */
export function parseLlmChapterRegexResponse(raw: string): ParsedRegexJson | null {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    const obj = JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>;
    if (!obj || typeof obj !== 'object' || typeof obj.hasChapters !== 'boolean') return null;
    if (!obj.hasChapters) return { hasChapters: false, pattern: null, flags: 'u' };
    if (typeof obj.pattern !== 'string' || !obj.pattern.trim()) return null;
    const flags = typeof obj.flags === 'string' ? obj.flags : 'u';
    return { hasChapters: true, pattern: obj.pattern, flags };
  } catch {
    return null;
  }
}

export type LlmChapterRegexOutcome =
  | { ok: true; boundaries: ChapterBoundary[]; pattern: string; flags: string; notes: string[] }
  | { ok: false; reason: string; notes: string[] };

function formatRepairPrompt(samples: readonly string[], msg: string, hits: readonly string[]) {
  const lines = ['<短行样本>', ...samples, '</短行样本>', msg];
  if (hits.length > 0) lines.push('代表命中行：', ...hits.map((s) => `- ${s}`));
  return [
    ...lines,
    '请修正并仅输出纯 JSON；若无稳定章标返回 {"hasChapters":false,"pattern":null,"flags":"u"}。',
  ].join('\n');
}

/** 执行 AI 行级分章正则生成 + 最多 1 次诊断补修（Hard Never-Throws）。 */
export async function runLlmChapterRegexSynthesis(
  normalized: string,
  generate: MaterialGenerateText | undefined,
  generateSubject: { projectPath: string; subjectKey: string } | undefined,
): Promise<LlmChapterRegexOutcome> {
  if (!generate) return { ok: false, reason: 'llm-unavailable', notes: [] };
  const lines = scanLines(normalized);
  const samples = sampleShortLinesForChapterRegex(normalized, lines);
  if (samples.length < 5) return { ok: false, reason: 'insufficient-samples', notes: [] };
  let prompt = ['<短行样本>', ...samples, '</短行样本>', '请分析这些行并输出 JSON。'].join('\n');
  let lastReason = 'unknown';
  const retry = (reason: string, msg: string, hits: readonly string[] = []) => {
    lastReason = reason;
    prompt = formatRepairPrompt(samples, msg, hits);
  };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let rawText = '';
    try {
      const resp = await generate({
        system: CHAPTER_REGEX_SYSTEM_PROMPT,
        user: prompt,
        maxTokens: CHAPTER_REGEX_MAX_TOKENS,
        requestKey:
          attempt === 0 ? CHAPTER_REGEX_REQUEST_KEY_GEN : CHAPTER_REGEX_REQUEST_KEY_REPAIR,
        ...(generateSubject ?? {}),
      });
      rawText = (resp?.text ?? '').trim();
    } catch {
      return { ok: false, reason: 'llm-unavailable', notes: [] };
    }
    const parsed = parseLlmChapterRegexResponse(rawText);
    if (!parsed) {
      retry('invalid-json', '上次输出非合法 JSON。');
      continue;
    }
    if (!parsed.hasChapters || parsed.pattern === null)
      return { ok: false, reason: 'no-chapters', notes: [] };
    const safe = validateSafeLineChapterRegex(parsed.pattern, parsed.flags);
    if (!safe.ok) {
      retry(
        safe.reason,
        `上次正则 ${parsed.pattern} (flags="${parsed.flags}") 未通过安全校验：${safe.reason}。`,
      );
      continue;
    }
    const verified = verifyRegexChapterSplit(normalized, safe.regex, lines);
    if (!verified.ok) {
      retry(
        verified.reason,
        `上次正则 ${parsed.pattern} 验算失败：${verified.reason}（${verified.detail}）。`,
        verified.sampleHits,
      );
      continue;
    }
    const tag = attempt === 0 ? '' : '（经 1 次自动补修）';
    return {
      ok: true,
      boundaries: verified.boundaries,
      pattern: parsed.pattern,
      flags: parsed.flags,
      notes: [
        `已由 AI 生成本书专属行级分章正则${tag}（${verified.hitCount} 章，中位 ${Math.round(verified.medianGap)} 字）。`,
      ],
    };
  }
  return { ok: false, reason: lastReason, notes: [] };
}
