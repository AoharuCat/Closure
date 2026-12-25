import type {
  DeconChapterLabels,
  DeconSpan,
  StyleExemplarSceneType,
} from '@closure/shared-contracts';
import {
  STYLE_EXEMPLAR_SCENE_TYPES,
  styleExemplarSceneTypeSchema,
} from '@closure/shared-contracts';
import { mapChaptersToBlockRanges } from '@closure/shell-core/core/materialParagraphMap';
import type { MaterialParagraphBlock } from '../ipc/toolHandlers/materialIngest';

export const EXEMPLAR_WINDOW_MIN_CHARS = 1_500;
export const EXEMPLAR_WINDOW_MAX_CHARS = 2_600;
export const EXEMPLAR_HARD_MIN_CHARS = 900;
export const EXEMPLAR_SCHEMA_MIN_CHARS = 100;
export const EXEMPLAR_SCHEMA_MAX_CHARS = 4_200;
export const CANDIDATE_POOL_MAX = 36;
export const EXEMPLAR_SEGMENT_COUNT = 8;
const PREVIEW_HEAD_CHARS = 280;
const PREVIEW_TAIL_CHARS = 180;

const DIALOGUE_RE = /[「『“”"]/g;
const TENSION_RE = /[！!？?]/g;
const HOOK_TAIL_RE = /[？?！!……—]|突然|忽然|猛地|声音|响起|脚步|推开|转身|开口|变了|僵住|消失/g;
const CHAPTER_HEADING_RE =
  /^(?:#{1,6}\s+)?(?:第\s*[0-9一二三四五六七八九十百千万零〇两]+\s*[章节回卷集幕部](?:\s|$|[:：·\-—])|Chapter\s+\d+(?:\s|$|[:：·\-—])|Prologue\b|Epilogue\b|序章|楔子|尾声|番外)/i;
const MARKDOWN_HEADING_RE = /^#{1,6}\s+\S/;
const META_PREFIX_RE =
  /^(?:【?\s*)?(?:作者(?:有话说|的话|菌|按|感言|寄语)|上架感言|完本感言|感言|请假条?|P\.?S\.?)\s*[：:.、\d】\n]/i;
const META_KEYWORD_RE =
  /求(?:月票|推荐票?|收藏|订阅|打赏|鲜花|评价|追读|关注|支持|银票|票)|请假条|断更|停更|加更|上架感言|作者(?:有话说|的话|感言)|打赏感谢|感谢.{0,12}(?:打赏|盟主|白银|黄金|月票|推荐)|(?:书友群|粉丝群|读者群|交流群|企鹅群|QQ群|群号)\s*[:：]?\s*\d{4,}|(?:^|\n)\s*P\.?S\.?\s*[：:.]/gi;
const PANEL_LINE_RE =
  /^(?:【[^】]{1,28}】|(?:LV\.?\s*\d+|等级|力量|敏捷|体质|智力|精神|生命值?|法力值?|魔法值?|经验值?|攻击力?|防御力?|技能|属性|称号|奖励|任务|系统提示|叮[！!])(?:\s|[:：]|$)|[^。！？!?“”「」『』]{1,12}[:：]\s*[\d+\-%/A-Za-z一二三四五六七八九十]+$)/i;

export interface ExemplarCandidate {
  readonly candidateId: string;
  readonly span: DeconSpan;
  readonly chapterLabel: string;
  readonly segmentIndex: number;
  readonly charCount: number;
  readonly dialogueRatio: number;
  readonly avgSentenceLen: number;
  readonly qualityScore: number;
  readonly bucketScores: Readonly<Record<StyleExemplarSceneType, number>>;
  readonly bestSceneType: StyleExemplarSceneType;
  readonly fullText: string;
  readonly previewHead: string;
  readonly previewTail: string;
}

const clampScore = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));
const countRe = (re: RegExp, text: string) => text.match(re)?.length ?? 0;
const spansOverlap = (
  a: { charStart: number; charEnd: number },
  b: { charStart: number; charEnd: number },
) => a.charStart < b.charEnd && b.charStart < a.charEnd;

/** Detects standalone chapter headings, author meta notes, or pure system/stat panels. */
export function isNoiseExemplarBlock(blockText: string, isChapterStart: boolean): boolean {
  const trimmed = blockText.trim();
  if (!trimmed) return true;
  const lines = trimmed
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return true;

  // Standalone short heading line at chapter start (or standalone markdown heading).
  if (lines.length === 1 && trimmed.length <= 60) {
    if (isChapterStart && CHAPTER_HEADING_RE.test(trimmed)) return true;
    if (MARKDOWN_HEADING_RE.test(trimmed)) return true;
  }

  // Author notes, PS blocks, ticket/follow requests, leave notices, QQ group notices.
  if (META_PREFIX_RE.test(trimmed)) return true;
  const metaHits = countRe(META_KEYWORD_RE, trimmed);
  if (metaHits >= 2 || (metaHits >= 1 && trimmed.length <= 320)) return true;

  // Pure system panel / attribute list block (>50% panel/key-value lines).
  if (lines.length >= 2) {
    const panelLines = lines.filter((l) => PANEL_LINE_RE.test(l)).length;
    if (panelLines / lines.length > 0.5) return true;
  } else {
    const bracketMatches = trimmed.match(/【[^】]+】/g);
    if (bracketMatches) {
      const bracketChars = bracketMatches.reduce((sum, m) => sum + m.length, 0);
      if (bracketChars / trimmed.length > 0.6) return true;
    }
  }
  return false;
}

export function computeStructuralMetrics(text: string): {
  dialogueRatio: number;
  avgSentenceLen: number;
  sentenceStdDev: number;
  shortRatio: number;
  uniqueCharRatio: number;
  punctVariety: number;
  qualityScore: number;
} {
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const dialogueRatio =
    lines.length === 0 ? 0 : lines.filter((l) => /[「『“”"]/.test(l)).length / lines.length;
  const sentences = text
    .split(/[。！？!?…]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const lens = sentences.map((s) => s.length);
  const avgSentenceLen = lens.length === 0 ? 0 : lens.reduce((a, b) => a + b, 0) / lens.length;
  const variance =
    lens.length === 0 ? 0 : lens.reduce((a, l) => a + (l - avgSentenceLen) ** 2, 0) / lens.length;
  const sentenceStdDev = Math.sqrt(variance);
  const shortRatio = lens.length === 0 ? 0 : lens.filter((l) => l <= 14).length / lens.length;

  const compact = text.replace(/\s+/g, '');
  const uniqueCharRatio = compact.length === 0 ? 0 : new Set(compact).size / compact.length;
  const punctCategories = ['，', '。', '！', '？', '；', '：', '—', '…'].filter((p) =>
    text.includes(p),
  ).length;
  const punctVariety = punctCategories / 8;

  // Genre-neutral prose richness signal (burstiness + vocabulary diversity + punctuation flow).
  const lenScore =
    text.length >= EXEMPLAR_WINDOW_MIN_CHARS && text.length <= EXEMPLAR_WINDOW_MAX_CHARS
      ? 16
      : text.length >= EXEMPLAR_HARD_MIN_CHARS
        ? 11
        : clampScore((text.length / EXEMPLAR_HARD_MIN_CHARS) * 10, 2, 10);
  const qualityScore = Math.round(
    clampScore(
      clampScore(uniqueCharRatio * 55, 0, 32) +
        clampScore(sentenceStdDev * 2.1, 0, 26) +
        clampScore(punctVariety * 20, 0, 18) +
        clampScore(shortRatio * 14, 0, 8) +
        lenScore,
      0,
      100,
    ),
  );
  return {
    dialogueRatio,
    avgSentenceLen,
    sentenceStdDev,
    shortRatio,
    uniqueCharRatio,
    punctVariety,
    qualityScore,
  };
}

function scoreWindow(
  text: string,
  meta: {
    segmentIndex: number;
    isEarly: boolean;
    isHead: boolean;
    isTail: boolean;
    highlight: number;
  },
) {
  const m = computeStructuralMetrics(text);
  const lenK = Math.max(0.5, text.length / 1_000);
  const tension = countRe(TENSION_RE, text) / lenK;
  const dialogueMarks = countRe(DIALOGUE_RE, text) / lenK;
  const burstNorm = clampScore(m.sentenceStdDev / 14, 0, 1);
  const richNorm = clampScore((m.uniqueCharRatio - 0.18) / 0.35, 0, 1);
  const s = (n: number) => Math.round(clampScore(n, 0, 100));

  // Strictly genre-neutral structural scoring; gentle +12 highlight bonus only.
  const scores: Record<StyleExemplarSceneType, number> = {
    opening_hook: s(
      (meta.isEarly ? 30 : 12) +
        (meta.isHead ? 28 : 0) +
        m.qualityScore * 0.25 +
        clampScore(tension * 2.2, 0, 10) +
        clampScore((1 - Math.abs(m.dialogueRatio - 0.35)) * 8, 0, 8),
    ),
    daily_dialogue: s(
      clampScore((1 - Math.abs(m.dialogueRatio - 0.6) / 0.45) * 62, 0, 62) +
        clampScore(dialogueMarks * 2.2, 0, 18) +
        richNorm * 14 +
        (meta.highlight === 0 ? 6 : 0),
    ),
    conflict_climax: s(
      (meta.highlight ? 12 : 0) +
        clampScore(m.shortRatio * 34, 0, 30) +
        clampScore(tension * 4.5, 0, 34) +
        burstNorm * 16 +
        richNorm * 8,
    ),
    atmosphere_desc: s(
      clampScore(m.dialogueRatio < 0.22 ? 42 : Math.max(0, 42 - m.dialogueRatio * 75), 0, 42) +
        richNorm * 26 +
        clampScore((m.avgSentenceLen - 14) * 1.1, 0, 18) +
        clampScore(m.punctVariety * 14, 0, 14),
    ),
    inner_turn: s(
      clampScore((1 - Math.abs(m.dialogueRatio - 0.25) / 0.42) * 34, 0, 34) +
        burstNorm * 24 +
        richNorm * 22 +
        clampScore(m.punctVariety * 16, 0, 12) +
        clampScore(tension * 1.4, 0, 8),
    ),
    ending_hook: s(
      (meta.isTail ? 44 : 12) +
        clampScore(countRe(HOOK_TAIL_RE, text.slice(-180)) * 9, 0, 28) +
        clampScore(tension * 2.0, 0, 14) +
        m.qualityScore * 0.14,
    ),
  };

  let bestSceneType: StyleExemplarSceneType = 'atmosphere_desc';
  for (const st of STYLE_EXEMPLAR_SCENE_TYPES) {
    if (scores[st] > scores[bestSceneType]) bestSceneType = st;
  }
  return { scores, bestSceneType, ...m };
}

interface RawCandidate {
  span: DeconSpan;
  chapterLabel: string;
  segmentIndex: number;
  text: string;
  scored: ReturnType<typeof scoreWindow>;
}

/** Step 0+1: Denoised, genre-neutral 8-segment uniform sampling (`C01..C36`) with full window text. */
export function buildStyleExemplarCandidates(
  derived: string,
  blocks: readonly MaterialParagraphBlock[],
  chapters: ReadonlyArray<{ index: number; charStart: number; charEnd: number }>,
  labelsByChapter: ReadonlyMap<number, DeconChapterLabels>,
  chapterLabel: (chapterIndex: number) => string,
): ExemplarCandidate[] {
  if (chapters.length === 0 || blocks.length === 0) return [];
  const allRaw: RawCandidate[] = [];
  const ranges = mapChaptersToBlockRanges(blocks, chapters);

  for (let ci = 0; ci < chapters.length; ci += 1) {
    const ch = chapters[ci]!;
    const range = ranges[ci];
    if (!range) continue;
    const highlights = labelsByChapter.get(ch.index)?.highlightSpans ?? [];
    const segmentIndex = Math.min(
      EXEMPLAR_SEGMENT_COUNT - 1,
      Math.floor((ci / chapters.length) * EXEMPLAR_SEGMENT_COUNT),
    );
    const isNoiseAt = (relIdx: number) => {
      const b = blocks[range.first + relIdx]!;
      return isNoiseExemplarBlock(derived.slice(b.start, b.end), relIdx === 0);
    };
    let firstNonNoise = 0;
    while (firstNonNoise < range.count && isNoiseAt(firstNonNoise)) firstNonNoise += 1;
    let lastNonNoise = range.count - 1;
    while (lastNonNoise >= 0 && isNoiseAt(lastNonNoise)) lastNonNoise -= 1;

    let ptr = 0;
    while (ptr < range.count) {
      if (isNoiseAt(ptr)) {
        ptr += 1;
        continue;
      }
      const startPtr = ptr;
      const sBlock = blocks[range.first + startPtr]!;
      let endPtr = startPtr;
      while (endPtr + 1 < range.count) {
        if (isNoiseAt(endPtr + 1)) break;
        const curLen = blocks[range.first + endPtr]!.end - sBlock.start;
        const nextLen = blocks[range.first + endPtr + 1]!.end - sBlock.start;
        if (
          (curLen >= EXEMPLAR_WINDOW_MIN_CHARS && nextLen > EXEMPLAR_WINDOW_MAX_CHARS) ||
          nextLen > EXEMPLAR_SCHEMA_MAX_CHARS
        ) {
          break;
        }
        endPtr += 1;
        if (nextLen >= EXEMPLAR_WINDOW_MAX_CHARS) break;
      }
      const eBlock = blocks[range.first + endPtr]!;
      const text = derived.slice(sBlock.start, eBlock.end);
      if (text.length >= EXEMPLAR_SCHEMA_MIN_CHARS && text.length <= EXEMPLAR_SCHEMA_MAX_CHARS) {
        const span: DeconSpan = {
          chapterIndex: ch.index,
          charStart: sBlock.start,
          charEnd: eBlock.end,
          paraStart: range.first + startPtr,
          paraEnd: range.first + endPtr + 1,
        };
        const highlight = highlights.some((h) => spansOverlap(h, span)) ? 1 : 0;
        const isHead = startPtr === firstNonNoise;
        allRaw.push({
          span,
          chapterLabel: chapterLabel(ch.index),
          segmentIndex,
          text,
          scored: scoreWindow(text, {
            segmentIndex,
            isEarly: segmentIndex === 0,
            isHead,
            isTail: endPtr === lastNonNoise,
            highlight,
          }),
        });
      }
      ptr = endPtr + 1;
    }
  }

  // Adaptive length floor: prefer >= 900-char windows; fall back to >= 100 for short books/fixtures.
  const longEnough = allRaw.filter((item) => item.text.length >= EXEMPLAR_HARD_MIN_CHARS);
  const raw = longEnough.length >= 6 ? longEnough : allRaw;
  if (raw.length === 0) return [];

  const picked: RawCandidate[] = [];
  const tryPick = (item: RawCandidate): boolean => {
    if (
      picked.length >= CANDIDATE_POOL_MAX ||
      picked.some((p) => spansOverlap(p.span, item.span))
    ) {
      return false;
    }
    picked.push(item);
    return true;
  };

  // Pre-sort per scene type using structural quality tie-breaker (never charStart bias).
  const byScene = new Map<StyleExemplarSceneType, RawCandidate[]>();
  for (const st of STYLE_EXEMPLAR_SCENE_TYPES) {
    byScene.set(
      st,
      [...raw].sort(
        (a, b) =>
          b.scored.scores[st] - a.scored.scores[st] ||
          b.scored.qualityScore - a.scored.qualityScore ||
          a.segmentIndex - b.segmentIndex,
      ),
    );
  }

  // 8-segment round-robin quota + 6-scene balance up to CANDIDATE_POOL_MAX (36).
  const segCounts = new Map<number, number>();
  const sceneCounts = new Map<StyleExemplarSceneType, number>();
  const targetPerScene = Math.ceil(CANDIDATE_POOL_MAX / STYLE_EXEMPLAR_SCENE_TYPES.length);

  for (let round = 0; round < 6 && picked.length < CANDIDATE_POOL_MAX; round += 1) {
    for (
      let seg = 0;
      seg < EXEMPLAR_SEGMENT_COUNT && picked.length < CANDIDATE_POOL_MAX;
      seg += 1
    ) {
      const segOrder = STYLE_EXEMPLAR_SCENE_TYPES.slice().sort(
        (a, b) => (sceneCounts.get(a) ?? 0) - (sceneCounts.get(b) ?? 0),
      );
      let matched = false;
      for (const st of segOrder) {
        if ((sceneCounts.get(st) ?? 0) >= targetPerScene && round < 4) continue;
        const cand = byScene
          .get(st)!
          .find(
            (item) =>
              item.segmentIndex === seg && !picked.some((p) => spansOverlap(p.span, item.span)),
          );
        if (cand && tryPick(cand)) {
          segCounts.set(seg, (segCounts.get(seg) ?? 0) + 1);
          sceneCounts.set(st, (sceneCounts.get(st) ?? 0) + 1);
          matched = true;
          break;
        }
      }
      if (!matched && round === 0) {
        const anyInSeg = raw
          .filter(
            (item) =>
              item.segmentIndex === seg && !picked.some((p) => spansOverlap(p.span, item.span)),
          )
          .sort((a, b) => b.scored.qualityScore - a.scored.qualityScore)[0];
        if (anyInSeg && tryPick(anyInSeg)) {
          segCounts.set(seg, (segCounts.get(seg) ?? 0) + 1);
          sceneCounts.set(
            anyInSeg.scored.bestSceneType,
            (sceneCounts.get(anyInSeg.scored.bestSceneType) ?? 0) + 1,
          );
        }
      }
    }
  }

  // Top up remaining pool slots by least-represented segment + qualityScore.
  if (picked.length < Math.min(CANDIDATE_POOL_MAX, raw.length)) {
    const rest = [...raw].sort(
      (a, b) =>
        (segCounts.get(a.segmentIndex) ?? 0) - (segCounts.get(b.segmentIndex) ?? 0) ||
        b.scored.qualityScore - a.scored.qualityScore,
    );
    for (const item of rest) {
      if (picked.length >= CANDIDATE_POOL_MAX) break;
      if (tryPick(item)) {
        segCounts.set(item.segmentIndex, (segCounts.get(item.segmentIndex) ?? 0) + 1);
      }
    }
  }

  return picked
    .sort((a, b) => a.span.charStart - b.span.charStart)
    .map((entry, idx) => ({
      candidateId: `C${String(idx + 1).padStart(2, '0')}`,
      span: entry.span,
      chapterLabel: entry.chapterLabel,
      segmentIndex: entry.segmentIndex,
      charCount: entry.text.length,
      dialogueRatio: Number(entry.scored.dialogueRatio.toFixed(2)),
      avgSentenceLen: Number(entry.scored.avgSentenceLen.toFixed(1)),
      qualityScore: entry.scored.qualityScore,
      bucketScores: entry.scored.scores,
      bestSceneType: entry.scored.bestSceneType,
      fullText: entry.text,
      previewHead: entry.text.slice(0, PREVIEW_HEAD_CHARS),
      previewTail:
        entry.text.length > PREVIEW_HEAD_CHARS ? entry.text.slice(-PREVIEW_TAIL_CHARS) : '',
    }));
}

export const DECON_EXEMPLAR_MAP_SYSTEM_PROMPT = [
  '你是眼光极毒的小说文学主编，正在精读每段完整原文，淘汰水文与过渡段，只挑真正体现作者独门笔触的代表性段落。',
  '评分标准：0–40 坚决淘汰流水账过渡、设定说明灌水、平庸无个人辨识度的常规正文；75–100 只留名场面、犀利对白、神级节奏、强氛围或独到内心戏。',
  '仅输出纯 JSON 对象，不要解释或前后缀：',
  '{"kept":[{"candidateId":"C01","sceneType":"daily_dialogue","secondarySceneTypes":["inner_turn"],"moodTags":["吐槽","轻快"],"score":88,"reason":"<=36字看点"}]}',
  'sceneType 枚举固定：opening_hook / daily_dialogue / conflict_climax / atmosphere_desc / inner_turn / ending_hook。',
  '每批保留最顶尖的 3–4 段；不要复述原文；禁止调用任何工具。',
].join('\n');

export const DECON_EXEMPLAR_SELECT_SYSTEM_PROMPT = [
  '你是毒舌文学主编，负责通读候选段落的**完整原文**，终审精选 12–20 段最能代表本书独门笔触的标志性原文范段，并反推作者硬禁则。',
  '仅输出纯 JSON 对象，不要解释或前后缀：',
  '{"selected":[{"candidateId":"C01","sceneType":"opening_hook","secondarySceneTypes":["atmosphere_desc"],"moodTags":["冷峻","悬疑"],"title":"雨夜开局定调","craftNote":"<=50字说明本段最值得模仿的笔触/节奏","score":92,"recommendedPinned":true}],"prohibitions":["4-6条从作者笔触反推的硬禁则/防AI腔红线，每条<=80字，禁抽象文学说教"]}',
  'sceneType 枚举固定：opening_hook / daily_dialogue / conflict_climax / atmosphere_desc / inner_turn / ending_hook。',
  '要求：均衡覆盖 6 类场景与全书前中后段；recommendedPinned 精确标注 3–4 段跨场景且分散全书的核心锚点；title <= 24 字；craftNote 只点名本段具体笔触/节奏手法；不要复述原文正文；禁止调用任何工具。',
].join('\n');

export function buildFullTextBatchPrompt(
  candidates: readonly ExemplarCandidate[],
  header: string,
  charCap: number,
  extraStats?: string,
): string {
  const head = [
    header,
    ...(extraStats?.trim() ? ['【机械统计参考（仅作校准）】', extraStats.trim()] : []),
  ].join('\n');
  const lines = [head];
  let total = head.length;
  for (const c of candidates) {
    const block = [
      `[${c.candidateId}] 区间${c.segmentIndex + 1}/8 · ${c.chapterLabel} · ${c.charCount}字 · 对白${Math.round(c.dialogueRatio * 100)}% · 均句${c.avgSentenceLen} · 初判:${c.bestSceneType}`,
      c.fullText,
    ].join('\n');
    if (total + block.length + 2 > charCap && lines.length > 1) break;
    lines.push(block);
    total += block.length + 2;
  }
  return lines.join('\n\n');
}

export function sanitizeExemplarTags(raw: unknown, maxLen: number, maxCount: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    if (typeof item !== 'string') continue;
    const t = item.trim().slice(0, maxLen);
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
    if (out.length >= maxCount) break;
  }
  return out;
}

export function parseExemplarSecondaryScenes(
  raw: unknown,
  primary: StyleExemplarSceneType,
): StyleExemplarSceneType[] {
  const out: StyleExemplarSceneType[] = [];
  for (const s of Array.isArray(raw) ? raw : []) {
    const sp = styleExemplarSceneTypeSchema.safeParse(s);
    if (sp.success && sp.data !== primary && !out.includes(sp.data)) out.push(sp.data);
    if (out.length >= 2) break;
  }
  return out;
}
