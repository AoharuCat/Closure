import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import * as yaml from 'yaml';
import {
  createDefaultChapterDistributionPolicy,
  foldPathForDenyOrKey,
  hasExplicitR18Tag,
  normalizeUnicodePath,
  resolveEffectiveRatingTrack,
  type BookDistributionProfile,
  type CanonMemoryPolicy,
  type ChapterDistributionPolicy,
  type ChapterKind,
  type DistributionMode,
  type RatingCeilingPair,
} from '@closure/shared-contracts';
import {
  ProjectYamlReadError,
  readProjectDocumentAssembledSync,
} from '../tool/readShardedProjectYaml';
import { loadChapterRuleOverridesMapSync } from './projectRulesLoader';

export interface DualTrackChapterRecord {
  id: string;
  title: string;
  sortOrder?: number;
  chapterKind?: ChapterKind;
  displayNumber?: string;
  distributionMode?: DistributionMode;
  unlockedRatingCeiling?: RatingCeilingPair;
  canonMemoryPolicy?: CanonMemoryPolicy;
  sourceMainlineChapterId?: string;
  /** 章节正文全文或末尾原文切片 */
  bodyText?: string;
  /** 脱敏后的 S0/S1 剧情与关系里程碑事实摘要（供 12.5 -> 13 桥接） */
  sanitizedFactSummary?: string;
}

export interface DualTrackMemoryEntry {
  entryId: string;
  sourceChapterId: string;
  sourceChapterKind?: ChapterKind;
  sourceDistributionMode?: DistributionMode;
  sourceCanonMemoryPolicy?: CanonMemoryPolicy;
  /** 是否为未经脱敏的原始正文片段召回 */
  isRawExcerpt?: boolean;
  content: string;
}

export interface ComputedChapterNumberingItem {
  id: string;
  chapterKind: ChapterKind;
  /** 仅主线章拥有连续正整数序号（1, 2, ..., 12, 13），12.5 绝不挤占主线章号 */
  mainlineOrdinal: number | null;
  /** 展示章号：主线为 "12"，间章为 "12.5"/"12.6"，番外为 "番外1" */
  displayNumber: string;
}

export interface CrossChapterContextResolution {
  /** 供下一章直接承接的前文尾段原文（12.5 隔离时自动回溯至第 12 章主线尾段，确保 0 字节 12.5 原文泄漏） */
  previousChapterTail: string;
  /** 实际提供尾段原文的来源章节 ID */
  tailSourceChapterId: string | null;
  /** 来自 12.5（facts_only_sanitized）的脱敏事实桥接摘要列表 */
  sanitizedBridgeFacts: string[];
  /** 被物理隔离未注入原文的内部章节 ID 列表 */
  isolatedRawChapterIds: string[];
  /** 按目标章节分发模式过滤后的安全记忆条目 */
  allowedMemoryEntries: DualTrackMemoryEntry[];
  /** 是否对当前目标章豁免公开平台机审红线预检（纯 R18 与 internal_unlocked 为 true） */
  exemptFromPublicAuditRedline: boolean;
}

/**
 * 独立计算正篇主线章号与 `12.5` 间章 / 番外展示章号：
 * - 插入任意数量的 `interlude_bonus`（`12.5`、`12.6`）或 `side_story` 均不会把第 13 章挤成第 14 章。
 */
export function computeChapterDisplayNumberList(
  chapters: readonly Pick<
    DualTrackChapterRecord,
    'id' | 'chapterKind' | 'displayNumber' | 'sourceMainlineChapterId'
  >[],
): ComputedChapterNumberingItem[] {
  let mainlineCount = 0;
  let sideStoryCount = 0;
  const mainlineOrdinalById = new Map<string, number>();
  const interludeSubCountByAnchor = new Map<number, number>();

  // 第一遍先锁定所有主线章的连续正整数序号
  for (const ch of chapters) {
    const kind: ChapterKind = ch.chapterKind ?? 'mainline';
    if (kind === 'mainline') {
      mainlineCount += 1;
      mainlineOrdinalById.set(ch.id, mainlineCount);
    }
  }

  let currentMainlineCursor = 0;
  const result: ComputedChapterNumberingItem[] = [];

  for (const ch of chapters) {
    const kind: ChapterKind = ch.chapterKind ?? 'mainline';
    if (kind === 'mainline') {
      currentMainlineCursor = mainlineOrdinalById.get(ch.id) ?? currentMainlineCursor + 1;
      result.push({
        id: ch.id,
        chapterKind: 'mainline',
        mainlineOrdinal: currentMainlineCursor,
        displayNumber: ch.displayNumber?.trim() || String(currentMainlineCursor),
      });
      continue;
    }

    if (kind === 'interlude_bonus') {
      const anchorOrdinal =
        (ch.sourceMainlineChapterId
          ? mainlineOrdinalById.get(ch.sourceMainlineChapterId)
          : undefined) ?? currentMainlineCursor;
      const prevSub = interludeSubCountByAnchor.get(anchorOrdinal) ?? 0;
      const nextSub = prevSub + 1;
      interludeSubCountByAnchor.set(anchorOrdinal, nextSub);
      const decimalSuffix = nextSub === 1 ? 5 : 4 + nextSub; // 12.5, 12.6, 12.7...
      const computedDisplay = `${anchorOrdinal}.${decimalSuffix}`;
      result.push({
        id: ch.id,
        chapterKind: 'interlude_bonus',
        mainlineOrdinal: null,
        displayNumber: ch.displayNumber?.trim() || computedDisplay,
      });
      continue;
    }

    sideStoryCount += 1;
    result.push({
      id: ch.id,
      chapterKind: 'side_story',
      mainlineOrdinal: null,
      displayNumber: ch.displayNumber?.trim() || `番外${sideStoryCount}`,
    });
  }

  return result;
}

/**
 * 从指定主线章（如第 12 章）一键分叉衍生 `12.5` 间章属性包。
 */
export function deriveInterlude125PolicyFromMainline(params: {
  sourceMainlineChapterId: string;
  existingChapters: readonly Pick<
    DualTrackChapterRecord,
    'id' | 'chapterKind' | 'displayNumber' | 'sourceMainlineChapterId'
  >[];
  bookDistributionProfile: BookDistributionProfile;
}): ChapterDistributionPolicy & { insertAfterChapterId: string } {
  const basePolicy = createDefaultChapterDistributionPolicy(
    'interlude_bonus',
    params.bookDistributionProfile,
  );
  const simulated = [
    ...params.existingChapters,
    {
      id: '__pending_interlude__',
      chapterKind: 'interlude_bonus' as const,
      sourceMainlineChapterId: params.sourceMainlineChapterId,
    },
  ];
  const numbered = computeChapterDisplayNumberList(simulated);
  const pendingItem = numbered.find((item) => item.id === '__pending_interlude__');

  // 若同一主线章后已有 12.5，则插入在最后一个同源间章之后
  let insertAfterChapterId = params.sourceMainlineChapterId;
  for (const ch of params.existingChapters) {
    if (
      ch.chapterKind === 'interlude_bonus' &&
      ch.sourceMainlineChapterId === params.sourceMainlineChapterId
    ) {
      insertAfterChapterId = ch.id;
    }
  }

  return {
    ...basePolicy,
    displayNumber: pendingItem?.displayNumber ?? '0.5',
    sourceMainlineChapterId: params.sourceMainlineChapterId,
    insertAfterChapterId,
  };
}

/**
 * 扩充后的双轨桥接脱敏残余词表（Wave A1 · 根治 M-P3-07）：
 * 覆盖中文/英文直白性器官、性行为与露骨体液/调教描述，兜底拦截任何误入
 * `sanitizedFactSummary` 的露骨残余词。
 */
export const SANITIZE_EXPLICIT_RESIDUE_REGEX =
  /(?:一丝不挂|赤身裸体|光着身子|衣不蔽体|交合|抽插|挺动|贯穿|顶弄|抵入|插入体内|高潮痉挛|高潮迭起|泄身|潮吹|失禁喷水|呻吟喘息|娇喘连连|淫叫|浪叫|体液交融|淫水|爱液|精液|白浊|射精|内射|颜射|口交|深喉|吞吐|舔舐私处|乳交|足交|指奸|自慰|阴茎|肉棒|阳具|龟头|阴道|花穴|嫩穴|蜜穴|私处|阴蒂|阴唇|肛门|后穴|菊穴|乳头|乳晕|调教凌辱|捆绑玩弄|\b(?:nsfw|r-?18g?|erotica|smut|bdsm|orgasm|ejaculat\w*|penis|vagina|clitoris|fellatio|cunnilingus|masturbat\w*|intercourse|cumshot|creampie)\b)/giu;

/** S0/S1 抽象关系事件 4 槽位事实模板（地点、时间、关系状态变化、承诺/道具交接）。 */
export interface SanitizedBridgeFactSlots {
  location?: string | null;
  time?: string | null;
  relationshipChange?: string | null;
  commitmentOrItemHandoff?: string | null;
}

export function sanitizeFactBridgeSummary(rawSummary: string): string {
  return rawSummary.replace(SANITIZE_EXPLICIT_RESIDUE_REGEX, '亲密相处').trim();
}

/**
 * 按 4 槽位抽象事实模板构造脱敏桥接摘要（仅输出 S0/S1 地点/时间/关系变化/承诺或道具交接），
 * 并强制过残余词脱敏正则兜底，确保 0 露骨描写进入后续公开主线章。
 */
export function buildSanitizedBridgeFactFromSlots(slots: SanitizedBridgeFactSlots): string {
  const parts: string[] = [];
  const pushSlot = (label: string, raw: string | null | undefined) => {
    if (typeof raw !== 'string') return;
    const cleaned = sanitizeFactBridgeSummary(raw).replace(/\s+/g, ' ').trim();
    if (cleaned.length > 0) {
      parts.push(`${label}：${cleaned}`);
    }
  };
  pushSlot('地点', slots.location);
  pushSlot('时间', slots.time);
  pushSlot('关系状态变化', slots.relationshipChange);
  pushSlot('承诺/道具交接', slots.commitmentOrItemHandoff);
  return parts.join('；');
}

const AUTHOR_ONLY_BLOCK_MARKER =
  /<!--\s*\/?\s*AUTHOR_ONLY(?:_start|_end)?\s*-->|<\s*\/?\s*author_only\b[^>]*>|\[\s*\/?\s*author_only\s*\]|"visibility"\s*:\s*"author_only"|visibility\s*[:=]\s*author_only|"author_only"\s*:\s*true|author_only\s*[:=]\s*true|"authorOnly"\s*:\s*true|authorOnly\s*[:=]\s*true/i;

const ADULT_ONLY_BLOCK_MARKER =
  /<!--\s*\/?\s*ADULT_ONLY(?:_start|_end)?\s*-->|<\s*\/?\s*adult_only\b[^>]*>|\[\s*\/?\s*adult_only\s*\]|"adult_only"\s*:\s*true|adult_only\s*[:=]\s*true|"adultOnly"\s*:\s*true|adultOnly\s*[:=]\s*true|"explicitAdult"\s*:\s*true|explicitAdult\s*[:=]\s*true|"explicit_adult"\s*:\s*true|explicit_adult\s*[:=]\s*true|"rating_scope"\s*:\s*"adult_only"|"ratingScope"\s*:\s*"adult_only"|rating_scope\s*[:=]\s*adult_only|ratingScope\s*[:=]\s*adult_only|"distribution_mode"\s*:\s*"internal_unlocked"|"distributionMode"\s*:\s*"internal_unlocked"|distribution_mode\s*[:=]\s*internal_unlocked|distributionMode\s*[:=]\s*internal_unlocked|"canon_memory_policy"\s*:\s*"(?:isolated_if_branch|facts_only_sanitized)"|"canonMemoryPolicy"\s*:\s*"(?:isolated_if_branch|facts_only_sanitized)"|content_rating\s*[:=]\s*["']?(?:r18|18\+|nsfw|adult_only|adult)["']?|尺度轨[:：]\s*R18/i;

const AUTHOR_ONLY_HTML_FENCE_RE =
  /<!--\s*author_only(?:_start)?\s*-->[\s\S]*?(?:<!--\s*(?:\/\s*author_only|end_author_only|author_only_end)\s*-->|$)/gi;
const ADULT_ONLY_HTML_FENCE_RE =
  /<!--\s*adult_only(?:_start)?\s*-->[\s\S]*?(?:<!--\s*(?:\/\s*adult_only|end_adult_only|adult_only_end)\s*-->|$)/gi;
const ADULT_XML_SPAN_RE = /<\s*adult_only\b[^>]*>[\s\S]*?(?:<\s*\/\s*adult_only\s*>|$)/gi;
const AUTHOR_XML_SPAN_RE = /<\s*author_only\b[^>]*>[\s\S]*?(?:<\s*\/\s*author_only\s*>|$)/gi;
const ADULT_BRACKET_SPAN_RE = /\[\s*ADULT_ONLY\s*\][\s\S]*?\[\s*\/\s*ADULT_ONLY\s*\]/gi;
const AUTHOR_BRACKET_SPAN_RE = /\[\s*AUTHOR_ONLY\s*\][\s\S]*?\[\s*\/\s*AUTHOR_ONLY\s*\]/gi;
const ADULT_UNCLOSED_BRACKET_BLOCK_RE = /^[ \t]*\[\s*ADULT_ONLY\s*\][ \t]*(?:\r?\n[\s\S]*|$)/gim;
const AUTHOR_UNCLOSED_BRACKET_BLOCK_RE = /^[ \t]*\[\s*AUTHOR_ONLY\s*\][ \t]*(?:\r?\n[\s\S]*|$)/gim;

const FRONTMATTER_BLOCK_RE = /^\uFEFF?---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)??---[ \t]*(?:\r?\n|$)/;
const FRONTMATTER_ADULT_FALLBACK_RE =
  /(?:^|\n)[ \t]*(?:rating_scope|ratingScope)\s*:\s*['"]?adult_only['"]?|(?:^|\n)[ \t]*(?:distribution_mode|distributionMode)\s*:\s*['"]?internal_unlocked['"]?|(?:^|\n)[ \t]*(?:canon_memory_policy|canonMemoryPolicy)\s*:\s*['"]?(?:isolated_if_branch|facts_only_sanitized)['"]?|(?:^|\n)[ \t]*(?:adult_only|adultOnly|explicitAdult|explicit_adult|r18)\s*:\s*true\b|(?:^|\n)[ \t]*(?:content_rating|contentRating|track|rating_track|ratingTrack)\s*:\s*['"]?(?:r18|18\+|nsfw|adult_only|adult|dual_adult|dual_track_adult|adult_native_r18|internal_unlocked)['"]?/i;
const FRONTMATTER_AUTHOR_FALLBACK_RE =
  /(?:^|\n)[ \t]*(?:visibility\s*:\s*['"]?author_only['"]?|(?:author_only|authorOnly)\s*:\s*true\b)/i;
const ADULT_TRACK_VALUES = new Set([
  'adult_only',
  'dual_adult',
  'dual_track_adult',
  'adult_native_r18',
  'r18',
  'adult',
  'nsfw',
  '18+',
  'internal_unlocked',
]);

const isTruthyFlag = (v: unknown): boolean =>
  v === true || (typeof v === 'string' && v.trim().toLowerCase() === 'true');
const normLowerStr = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim().length > 0 ? v.trim().toLowerCase() : undefined;

function hasRestrictedFrontmatterDocument(
  text: string,
  opts: { stripAuthorOnly: boolean; stripAdultOnly: boolean },
): boolean {
  const match = text.match(FRONTMATTER_BLOCK_RE);
  const rawYaml = match?.[1] ?? '';
  if (!rawYaml.trim()) return false;
  try {
    const parsed = yaml.parse(rawYaml) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return isRestrictedJsonRecord(parsed as Record<string, unknown>, opts);
    }
  } catch {
    /* Malformed YAML: fall back to conservative regex */
  }
  return (
    (opts.stripAuthorOnly && FRONTMATTER_AUTHOR_FALLBACK_RE.test(rawYaml)) ||
    (opts.stripAdultOnly && FRONTMATTER_ADULT_FALLBACK_RE.test(rawYaml))
  );
}

const RESTRICTED_JSON_KEYS = new Set([
  'adult_only',
  'adultOnly',
  'explicitAdult',
  'explicit_adult',
  'r18',
  'rating_scope',
  'ratingScope',
  'distribution_mode',
  'distributionMode',
  'canon_memory_policy',
  'canonMemoryPolicy',
  'visibility',
  'author_only',
  'authorOnly',
  'content_rating',
  'contentRating',
  'track',
  'rating_track',
  'ratingTrack',
]);

function isRestrictedJsonRecord(
  rec: Record<string, unknown>,
  opts: { stripAuthorOnly: boolean; stripAdultOnly: boolean },
): boolean {
  if (
    opts.stripAuthorOnly &&
    (normLowerStr(rec.visibility) === 'author_only' ||
      isTruthyFlag(rec.author_only) ||
      isTruthyFlag(rec.authorOnly))
  )
    return true;
  if (opts.stripAdultOnly) {
    if (
      isTruthyFlag(rec.adult_only) ||
      isTruthyFlag(rec.adultOnly) ||
      isTruthyFlag(rec.explicitAdult) ||
      isTruthyFlag(rec.explicit_adult) ||
      isTruthyFlag(rec.r18)
    )
      return true;
    if (
      normLowerStr(rec.rating_scope) === 'adult_only' ||
      normLowerStr(rec.ratingScope) === 'adult_only'
    )
      return true;
    if (
      normLowerStr(rec.distribution_mode) === 'internal_unlocked' ||
      normLowerStr(rec.distributionMode) === 'internal_unlocked'
    )
      return true;
    for (const rawCanon of [rec.canon_memory_policy, rec.canonMemoryPolicy]) {
      const canon = normLowerStr(rawCanon);
      if (canon === 'isolated_if_branch' || canon === 'facts_only_sanitized') return true;
    }
    for (const rawTrack of [rec.track, rec.rating_track, rec.ratingTrack]) {
      const track = normLowerStr(rawTrack);
      if (track && ADULT_TRACK_VALUES.has(track)) return true;
    }
    for (const crRaw of [rec.content_rating, rec.contentRating]) {
      if (typeof crRaw === 'string') {
        if (
          ADULT_TRACK_VALUES.has(crRaw.trim().toLowerCase()) ||
          hasExplicitR18Tag(undefined, crRaw)
        )
          return true;
      } else if (crRaw && typeof crRaw === 'object' && !Array.isArray(crRaw)) {
        const crObj = crRaw as Record<string, unknown>;
        const sex = normLowerStr(crObj.sex),
          rating = normLowerStr(crObj.rating);
        if (
          isTruthyFlag(crObj.r18) ||
          sex === 's3' ||
          sex === 's4' ||
          (rating !== undefined &&
            (ADULT_TRACK_VALUES.has(rating) || hasExplicitR18Tag(undefined, rating)))
        )
          return true;
      }
    }
    if (Array.isArray(rec.tags)) {
      const strTags = rec.tags.filter((t): t is string => typeof t === 'string');
      if (
        hasExplicitR18Tag(strTags) ||
        strTags.some((t) => ADULT_TRACK_VALUES.has(t.trim().toLowerCase()))
      )
        return true;
    }
  }
  return false;
}

function pruneRestrictedJsonValue(
  value: unknown,
  opts: { stripAuthorOnly: boolean; stripAdultOnly: boolean },
): unknown {
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      if (
        item &&
        typeof item === 'object' &&
        !Array.isArray(item) &&
        isRestrictedJsonRecord(item as Record<string, unknown>, opts)
      )
        continue;
      const next = pruneRestrictedJsonValue(item, opts);
      if (next !== undefined) out.push(next);
    }
    return out;
  }
  if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    if (isRestrictedJsonRecord(rec, opts)) return undefined;
    const next: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) {
      if (RESTRICTED_JSON_KEYS.has(k) && v === undefined) continue;
      const pruned = pruneRestrictedJsonValue(v, opts);
      if (pruned !== undefined) next[k] = pruned;
    }
    return next;
  }
  return typeof value === 'string' ? stripStructuredRestrictedBlocks(value, opts) : value;
}

/**
 * 结构化块级/段落级/章节级隔离过滤器（对齐 Shell `restrictedBlockSanitizer.ts`）：
 * - 整篇受限 YAML frontmatter 直接整篇返回 `''`；
 * - 剥离 HTML 注释、XML 标签、成对多段方括号与独立行未闭合方括号围栏（未闭合 Fail-Closed 截断至 EOF）；
 * - 命中 Markdown 标题上的标记整节剥离至下一个同级/更高级标题，段落/代码块整块剥离。
 */
export function stripStructuredRestrictedBlocks(
  text: string,
  opts: { stripAuthorOnly: boolean; stripAdultOnly: boolean },
): string {
  if (!text || (!opts.stripAuthorOnly && !opts.stripAdultOnly)) return text;
  if (hasRestrictedFrontmatterDocument(text, opts)) return '';

  const matchesMarker = (line: string): boolean =>
    (opts.stripAuthorOnly && AUTHOR_ONLY_BLOCK_MARKER.test(line)) ||
    (opts.stripAdultOnly && ADULT_ONLY_BLOCK_MARKER.test(line));

  const trimmed = text.trim();
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const pruned = pruneRestrictedJsonValue(parsed, opts);
      return pruned === undefined ? '{}' : JSON.stringify(pruned, null, 2);
    } catch {
      /* 非合法 JSON，走下方 Markdown/段落块级扫描 */
    }
  }

  let preStripped = (text.startsWith('\uFEFF') ? text.slice(1) : text).replace(/\r\n/g, '\n');
  if (opts.stripAdultOnly) {
    preStripped = preStripped
      .replace(ADULT_ONLY_HTML_FENCE_RE, '')
      .replace(ADULT_XML_SPAN_RE, '')
      .replace(ADULT_BRACKET_SPAN_RE, '')
      .replace(ADULT_UNCLOSED_BRACKET_BLOCK_RE, '');
  }
  if (opts.stripAuthorOnly) {
    preStripped = preStripped
      .replace(AUTHOR_ONLY_HTML_FENCE_RE, '')
      .replace(AUTHOR_XML_SPAN_RE, '')
      .replace(AUTHOR_BRACKET_SPAN_RE, '')
      .replace(AUTHOR_UNCLOSED_BRACKET_BLOCK_RE, '');
  }

  const lines = preStripped.split('\n');
  const kept: string[] = [];
  let skipHeadingLevel: number | null = null;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const headingMatch = line.match(/^(#{1,6})\s+/);
    if (skipHeadingLevel !== null) {
      if (headingMatch && headingMatch[1]!.length <= skipHeadingLevel) skipHeadingLevel = null;
      else {
        i += 1;
        continue;
      }
    }
    if (headingMatch) {
      if (matchesMarker(line)) skipHeadingLevel = headingMatch[1]!.length;
      else kept.push(line);
      i += 1;
      continue;
    }

    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const fence = fenceMatch[1]!;
      const blockLines: string[] = [line];
      i += 1;
      while (i < lines.length) {
        const cur = lines[i]!;
        blockLines.push(cur);
        i += 1;
        if (cur.trim().startsWith(fence)) break;
      }
      if (!blockLines.some(matchesMarker)) kept.push(...blockLines);
      continue;
    }

    if (line.trim().length === 0) {
      kept.push(line);
      i += 1;
      continue;
    }

    const paraLines: string[] = [line];
    i += 1;
    while (i < lines.length) {
      const cur = lines[i]!;
      if (cur.trim().length === 0 || /^(#{1,6})\s+/.test(cur) || /^\s*(`{3,}|~{3,})/.test(cur))
        break;
      paraLines.push(cur);
      i += 1;
    }
    if (!paraLines.some(matchesMarker)) kept.push(...paraLines);
  }

  return kept
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 解析目标章节的前文尾段与跨章记忆隔离/贯通视图：
 * - 纯 R18 整书（`adult_native_r18`）或目标章本身为 `internal_unlocked`：全书前文尾段与记忆 100% 原生贯通，零隔离墙；
 * - 双轨模式（`dual_track_hybrid`）且目标章为公开章（如第 13 章）：
 *   - 紧邻前章若为 `12.5`（`facts_only_sanitized`），其未删减原文 **0 字节** 进入 `previousChapterTail`，自动回溯取第 12 章主线尾段，并仅提取 `12.5` 的脱敏事实摘要进入 `sanitizedBridgeFacts`；
 *   - `isolated_if_branch` 平行番外对主线完全不可见（尾段与记忆均 0 字节）。
 */
export function resolveCrossChapterCanonContext(params: {
  chapters: readonly DualTrackChapterRecord[];
  targetChapterId: string;
  bookDistributionProfile: BookDistributionProfile;
  memoryEntries?: readonly DualTrackMemoryEntry[];
  maxTailChars?: number;
}): CrossChapterContextResolution {
  const maxTailChars = params.maxTailChars ?? 1200;
  const targetIdx = params.chapters.findIndex((ch) => ch.id === params.targetChapterId);
  const targetChapter = targetIdx >= 0 ? params.chapters[targetIdx] : undefined;
  const precedingChapters =
    targetIdx >= 0 ? params.chapters.slice(0, targetIdx) : [...params.chapters];

  const defaultTargetPolicy = createDefaultChapterDistributionPolicy(
    targetChapter?.chapterKind ?? 'mainline',
    params.bookDistributionProfile,
  );
  const targetDistributionMode: DistributionMode =
    params.bookDistributionProfile === 'adult_native_r18'
      ? 'internal_unlocked'
      : params.bookDistributionProfile === 'public_serialized'
        ? 'public_platform'
        : (targetChapter?.distributionMode ?? defaultTargetPolicy.distributionMode);

  const isTargetUnlocked = resolveEffectiveRatingTrack({
    bookDistributionProfile: params.bookDistributionProfile,
    chapterDistributionMode: targetDistributionMode,
  }).allowAdult;

  // 纯 R18 整书模式：全书主线与番外 100% 原生贯通（除非某平行 IF 番外被显式设为 isolated_if_branch 且目标为主线）
  if (params.bookDistributionProfile === 'adult_native_r18') {
    const isolatedInR18 = new Set<string>();
    for (const ch of precedingChapters) {
      if (
        ch.canonMemoryPolicy === 'isolated_if_branch' &&
        (targetChapter?.chapterKind ?? 'mainline') === 'mainline'
      ) {
        isolatedInR18.add(ch.id);
      }
    }

    let tailSource: DualTrackChapterRecord | undefined;
    for (let i = precedingChapters.length - 1; i >= 0; i -= 1) {
      const candidate = precedingChapters[i]!;
      if (isolatedInR18.has(candidate.id)) {
        continue;
      }
      if ((candidate.bodyText ?? '').trim().length > 0) {
        tailSource = candidate;
        break;
      }
    }

    const rawTail = tailSource?.bodyText ?? '';
    const slicedTail =
      rawTail.length > maxTailChars ? rawTail.slice(rawTail.length - maxTailChars) : rawTail;

    const allowedMemories = (params.memoryEntries ?? []).filter((entry) => {
      if (
        (entry.sourceCanonMemoryPolicy === 'isolated_if_branch' ||
          isolatedInR18.has(entry.sourceChapterId)) &&
        (targetChapter?.chapterKind ?? 'mainline') === 'mainline'
      ) {
        return false;
      }
      return true;
    });

    return {
      previousChapterTail: slicedTail,
      tailSourceChapterId: tailSource?.id ?? null,
      sanitizedBridgeFacts: [],
      isolatedRawChapterIds: [...isolatedInR18],
      allowedMemoryEntries: allowedMemories,
      exemptFromPublicAuditRedline: true,
    };
  }

  // 若目标章自身是 12.5 internal_unlocked 解限章，允许直接读取其锚定主线章（如第 12 章）或紧邻前文
  if (isTargetUnlocked) {
    const isolatedIfBranches = new Set<string>();
    for (const ch of precedingChapters) {
      if (ch.canonMemoryPolicy === 'isolated_if_branch' && ch.id !== params.targetChapterId) {
        isolatedIfBranches.add(ch.id);
      }
    }

    let tailSource: DualTrackChapterRecord | undefined;
    if (targetChapter?.sourceMainlineChapterId) {
      tailSource = precedingChapters.find((c) => c.id === targetChapter.sourceMainlineChapterId);
    }
    if (!tailSource) {
      for (let i = precedingChapters.length - 1; i >= 0; i -= 1) {
        const candidate = precedingChapters[i]!;
        if (isolatedIfBranches.has(candidate.id)) continue;
        if ((candidate.bodyText ?? '').trim().length > 0) {
          tailSource = candidate;
          break;
        }
      }
    }
    const rawTail = tailSource?.bodyText ?? '';
    const slicedTail =
      rawTail.length > maxTailChars ? rawTail.slice(rawTail.length - maxTailChars) : rawTail;

    const allowedMemories = (params.memoryEntries ?? []).filter(
      (entry) =>
        entry.sourceCanonMemoryPolicy !== 'isolated_if_branch' &&
        !isolatedIfBranches.has(entry.sourceChapterId),
    );

    return {
      previousChapterTail: slicedTail,
      tailSourceChapterId: tailSource?.id ?? null,
      sanitizedBridgeFacts: [],
      isolatedRawChapterIds: [...isolatedIfBranches],
      allowedMemoryEntries: allowedMemories,
      exemptFromPublicAuditRedline: true,
    };
  }

  // 目标章为 public_platform（如公开正篇第 13 章）：严格执行防回流污染隔离墙
  let tailSource: DualTrackChapterRecord | undefined;
  const sanitizedBridgeFacts: string[] = [];
  const isolatedRawChapterIds: string[] = [];

  for (let i = precedingChapters.length - 1; i >= 0; i -= 1) {
    const ch = precedingChapters[i]!;
    const chDefault = createDefaultChapterDistributionPolicy(
      ch.chapterKind ?? 'mainline',
      params.bookDistributionProfile,
    );
    const chMode = ch.distributionMode ?? chDefault.distributionMode;
    const chCanon = ch.canonMemoryPolicy ?? chDefault.canonMemoryPolicy;

    if (chCanon === 'isolated_if_branch') {
      isolatedRawChapterIds.push(ch.id);
      continue;
    }

    if (chMode === 'internal_unlocked' || chCanon === 'facts_only_sanitized') {
      isolatedRawChapterIds.push(ch.id);
      if (!tailSource && chCanon === 'facts_only_sanitized' && ch.sanitizedFactSummary?.trim()) {
        sanitizedBridgeFacts.unshift(sanitizeFactBridgeSummary(ch.sanitizedFactSummary));
      } else if (
        tailSource &&
        chCanon === 'facts_only_sanitized' &&
        ch.sanitizedFactSummary?.trim()
      ) {
        sanitizedBridgeFacts.unshift(sanitizeFactBridgeSummary(ch.sanitizedFactSummary));
      }
      continue;
    }

    if (!tailSource && (ch.bodyText ?? '').trim().length > 0) {
      tailSource = ch;
    }
  }

  const rawTail = tailSource?.bodyText ?? '';
  const slicedTail =
    rawTail.length > maxTailChars ? rawTail.slice(rawTail.length - maxTailChars) : rawTail;

  const chapterPolicyMap = new Map<string, { mode: DistributionMode; canon: CanonMemoryPolicy }>();
  for (const ch of params.chapters) {
    const def = createDefaultChapterDistributionPolicy(
      ch.chapterKind ?? 'mainline',
      params.bookDistributionProfile,
    );
    chapterPolicyMap.set(ch.id, {
      mode: ch.distributionMode ?? def.distributionMode,
      canon: ch.canonMemoryPolicy ?? def.canonMemoryPolicy,
    });
  }

  const allowedMemoryEntries: DualTrackMemoryEntry[] = [];
  for (const entry of params.memoryEntries ?? []) {
    const mapped = chapterPolicyMap.get(entry.sourceChapterId);
    const mode = entry.sourceDistributionMode ?? mapped?.mode ?? 'public_platform';
    const canon = entry.sourceCanonMemoryPolicy ?? mapped?.canon ?? 'full_canon_merge';

    if (canon === 'isolated_if_branch') {
      continue;
    }
    if (mode === 'internal_unlocked' || canon === 'facts_only_sanitized') {
      if (entry.isRawExcerpt) {
        continue;
      }
      allowedMemoryEntries.push({
        ...entry,
        content: sanitizeFactBridgeSummary(entry.content),
      });
      continue;
    }
    allowedMemoryEntries.push(entry);
  }

  return {
    previousChapterTail: slicedTail,
    tailSourceChapterId: tailSource?.id ?? null,
    sanitizedBridgeFacts,
    isolatedRawChapterIds,
    allowedMemoryEntries,
    exemptFromPublicAuditRedline: false,
  };
}

function parseMarkdownFrontmatterAndBody(rawMarkdown: string): {
  frontmatter: Record<string, unknown>;
  body: string;
} {
  const normalized = rawMarkdown.startsWith('\uFEFF') ? rawMarkdown.slice(1) : rawMarkdown;
  const match = normalized.match(
    /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)??---[ \t]*(?:\r?\n([\s\S]*)|$)/,
  );
  if (!match) return { frontmatter: {}, body: normalized };
  try {
    const parsed = yaml.parse(match[1] ?? '');
    return {
      frontmatter:
        parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : {},
      body: match[2] ?? '',
    };
  } catch {
    return { frontmatter: {}, body: match[2] ?? normalized };
  }
}

function foldPathForContainment(p: string): string {
  return foldPathForDenyOrKey(resolve(p));
}

function isStrictlyInsideRoot(root: string, candidate: string): boolean {
  const rel = normalizeUnicodePath(
    relative(foldPathForContainment(root), foldPathForContainment(candidate)),
  );
  return (
    rel.length > 0 &&
    rel !== '..' &&
    !rel.startsWith(`..${sep}`) &&
    !rel.startsWith('../') &&
    !isAbsolute(rel)
  );
}

function resolveSafeProjectChapterFile(
  resolvedRoot: string,
  realRoot: string | undefined,
  relFile: string,
): string | undefined {
  if (!realRoot || !relFile || relFile.includes('\0')) return undefined;
  const absFile = resolve(resolvedRoot, relFile);
  if (!isStrictlyInsideRoot(resolvedRoot, absFile) || !existsSync(absFile)) return undefined;
  try {
    const realFile = realpathSync(absFile);
    return isStrictlyInsideRoot(realRoot, realFile) ? realFile : undefined;
  } catch {
    return undefined;
  }
}

function normalizeChapterKind(raw: unknown): ChapterKind | undefined {
  if (raw === 'mainline' || raw === 'interlude_bonus' || raw === 'side_story') {
    return raw;
  }
  if (raw === 'interlude') {
    return 'interlude_bonus';
  }
  return undefined;
}

function normalizeDistributionMode(raw: unknown): DistributionMode | undefined {
  return raw === 'public_platform' || raw === 'internal_unlocked' ? raw : undefined;
}

function normalizeCanonMemoryPolicy(raw: unknown): CanonMemoryPolicy | undefined {
  return raw === 'full_canon_merge' ||
    raw === 'facts_only_sanitized' ||
    raw === 'isolated_if_branch'
    ? raw
    : undefined;
}

/**
 * 从内存 artifacts 或项目磁盘（`project.yaml` + `settings/chapter-rule-overrides.json` + 可选章节 `.md`）
 * 组装有序的 `DualTrackChapterRecord[]`。
 */
export function loadDualTrackChapterRecordsSync(
  projectPath?: string | null,
  artifacts?: Readonly<Record<string, unknown>>,
  options?: { includeBodies?: boolean },
): DualTrackChapterRecord[] {
  const includeBodies = options?.includeBodies === true;
  let rawChapters: unknown[] | undefined;

  if (artifacts && Array.isArray(artifacts['novel_chapters'])) {
    rawChapters = artifacts['novel_chapters'] as unknown[];
  }
  if (!rawChapters && artifacts) {
    const basis = artifacts['native_chapter_source_basis'];
    const basisProj =
      basis && typeof basis === 'object'
        ? ((basis as Record<string, unknown>).project as Record<string, unknown> | undefined)
        : undefined;
    const novelRec =
      basisProj?.novel && typeof basisProj.novel === 'object'
        ? (basisProj.novel as Record<string, unknown>)
        : undefined;
    if (novelRec && Array.isArray(novelRec.chapters)) {
      rawChapters = novelRec.chapters as unknown[];
    }
  }
  if (!rawChapters && projectPath && projectPath.trim()) {
    const yamlPath = resolve(projectPath, 'project.yaml');
    if (existsSync(yamlPath)) {
      try {
        const doc = readProjectDocumentAssembledSync(projectPath);
        const novelRec =
          doc?.novel && typeof doc.novel === 'object'
            ? (doc.novel as Record<string, unknown>)
            : undefined;
        if (novelRec && Array.isArray(novelRec.chapters))
          rawChapters = novelRec.chapters as unknown[];
      } catch (err) {
        if (err instanceof ProjectYamlReadError && err.isShardError) throw err;
      }
    }
  }

  if (!rawChapters || rawChapters.length === 0) return [];

  const overridesMap = loadChapterRuleOverridesMapSync(projectPath);

  const indexed = rawChapters
    .map((entry, idx) => ({ entry, idx }))
    .filter((item): item is { entry: Record<string, unknown>; idx: number } =>
      Boolean(item.entry && typeof item.entry === 'object' && !Array.isArray(item.entry)),
    )
    .sort((a, b) => {
      const sa =
        typeof a.entry.sort_order === 'number'
          ? a.entry.sort_order
          : typeof a.entry.sortOrder === 'number'
            ? a.entry.sortOrder
            : a.idx;
      const sb =
        typeof b.entry.sort_order === 'number'
          ? b.entry.sort_order
          : typeof b.entry.sortOrder === 'number'
            ? b.entry.sortOrder
            : b.idx;
      return sa !== sb ? sa - sb : a.idx - b.idx;
    });

  const trimmedProjectPath = projectPath?.trim() ? projectPath.trim() : undefined;
  const resolvedProjectRoot = trimmedProjectPath ? resolve(trimmedProjectPath) : undefined;
  let realProjectRoot: string | undefined;
  if (resolvedProjectRoot && existsSync(resolvedProjectRoot)) {
    try {
      realProjectRoot = realpathSync(resolvedProjectRoot);
    } catch {
      realProjectRoot = undefined;
    }
  }

  const records: DualTrackChapterRecord[] = [];
  for (const { entry: ch } of indexed) {
    const id = typeof ch.id === 'string' ? ch.id.trim() : '';
    if (!id) continue;
    const title = typeof ch.title === 'string' && ch.title.trim() ? ch.title.trim() : id;

    let fm: Record<string, unknown> = {};
    let bodyText: string | undefined =
      typeof ch.bodyText === 'string'
        ? ch.bodyText
        : typeof ch.content === 'string'
          ? ch.content
          : undefined;

    if (resolvedProjectRoot) {
      const sections = Array.isArray(ch.sections) ? ch.sections : [];
      const firstSec =
        sections[0] && typeof sections[0] === 'object'
          ? (sections[0] as Record<string, unknown>)
          : undefined;
      const relFile =
        (typeof firstSec?.content_file === 'string' && firstSec.content_file.trim()
          ? firstSec.content_file.trim()
          : undefined) ??
        (typeof firstSec?.contentFile === 'string' && firstSec.contentFile.trim()
          ? firstSec.contentFile.trim()
          : undefined) ??
        `chapters/${id}.md`;
      const safeChapterFile = resolveSafeProjectChapterFile(
        resolvedProjectRoot,
        realProjectRoot,
        relFile,
      );
      if (safeChapterFile) {
        try {
          const parsedMd = parseMarkdownFrontmatterAndBody(readFileSync(safeChapterFile, 'utf-8'));
          fm = parsedMd.frontmatter;
          if (includeBodies && bodyText === undefined) bodyText = parsedMd.body.trim();
        } catch {
          /* ignore unreadable chapter file */
        }
      }
    }

    const overrideDist = overridesMap[id]?.distributionPolicy;
    const chapterKind =
      overrideDist?.chapterKind ??
      normalizeChapterKind(ch.chapter_kind ?? ch.chapterKind ?? fm.chapter_kind ?? fm.chapterKind);
    const displayNumberRaw =
      overrideDist?.displayNumber ??
      ch.display_number ??
      ch.displayNumber ??
      fm.display_number ??
      fm.displayNumber;
    const displayNumber =
      typeof displayNumberRaw === 'string' && displayNumberRaw.trim()
        ? displayNumberRaw.trim()
        : undefined;
    const distributionMode =
      overrideDist?.distributionMode ??
      normalizeDistributionMode(
        ch.distribution_mode ?? ch.distributionMode ?? fm.distribution_mode ?? fm.distributionMode,
      );
    const canonMemoryPolicy =
      overrideDist?.canonMemoryPolicy ??
      normalizeCanonMemoryPolicy(
        ch.canon_memory_policy ??
          ch.canonMemoryPolicy ??
          fm.canon_memory_policy ??
          fm.canonMemoryPolicy,
      );
    const sourceMainlineRaw =
      overrideDist?.sourceMainlineChapterId ??
      ch.source_mainline_chapter_id ??
      ch.sourceMainlineChapterId ??
      fm.source_mainline_chapter_id ??
      fm.sourceMainlineChapterId;
    const sourceMainlineChapterId =
      typeof sourceMainlineRaw === 'string' && sourceMainlineRaw.trim()
        ? sourceMainlineRaw.trim()
        : undefined;
    const sanitizedSummaryRaw =
      ch.sanitized_fact_summary ??
      ch.sanitizedFactSummary ??
      fm.sanitized_fact_summary ??
      fm.sanitizedFactSummary;
    const sanitizedFactSummary =
      typeof sanitizedSummaryRaw === 'string' && sanitizedSummaryRaw.trim()
        ? sanitizedSummaryRaw.trim()
        : undefined;
    const rawSortOrder =
      typeof ch.sort_order === 'number' && Number.isFinite(ch.sort_order)
        ? ch.sort_order
        : typeof ch.sortOrder === 'number' && Number.isFinite(ch.sortOrder)
          ? ch.sortOrder
          : undefined;

    records.push({
      id,
      title,
      ...(rawSortOrder !== undefined ? { sortOrder: rawSortOrder } : {}),
      ...(chapterKind ? { chapterKind } : {}),
      ...(displayNumber ? { displayNumber } : {}),
      ...(distributionMode ? { distributionMode } : {}),
      ...(canonMemoryPolicy ? { canonMemoryPolicy } : {}),
      ...(sourceMainlineChapterId ? { sourceMainlineChapterId } : {}),
      ...(bodyText !== undefined ? { bodyText } : {}),
      ...(sanitizedFactSummary ? { sanitizedFactSummary } : {}),
    });
  }

  return records;
}

export interface FilterWorldMemoryForTargetChapterParams<
  TMemory extends object = Record<string, unknown>,
> {
  worldMemory: TMemory;
  chapters: readonly DualTrackChapterRecord[];
  targetChapterId: string;
  bookDistributionProfile: BookDistributionProfile;
  targetChapterOverride?: Partial<
    Pick<
      DualTrackChapterRecord,
      'chapterKind' | 'distributionMode' | 'canonMemoryPolicy' | 'sourceMainlineChapterId'
    >
  >;
}

function doesEntryMatchIsolatedChapter(
  entryKey: string,
  sourceRecord: unknown,
  isolatedIds: ReadonlySet<string>,
): boolean {
  const trimmedKey = entryKey.trim();
  for (const chId of isolatedIds) {
    if (
      trimmedKey === chId ||
      trimmedKey.startsWith(`${chId}:`) ||
      trimmedKey.startsWith(`chapter:${chId}:`) ||
      trimmedKey.startsWith(`chapter:${chId}#`) ||
      trimmedKey.includes(`/${chId}.md`)
    ) {
      return true;
    }
  }
  if (sourceRecord && typeof sourceRecord === 'object' && !Array.isArray(sourceRecord)) {
    const rec = sourceRecord as Record<string, unknown>;
    const directChId =
      typeof rec.chapterId === 'string'
        ? rec.chapterId
        : typeof rec.sourceChapterId === 'string'
          ? rec.sourceChapterId
          : undefined;
    if (directChId && isolatedIds.has(directChId)) return true;

    const sourceRef =
      rec.sourceRef && typeof rec.sourceRef === 'object' && !Array.isArray(rec.sourceRef)
        ? (rec.sourceRef as Record<string, unknown>)
        : undefined;
    if (sourceRef) {
      const refChId =
        typeof sourceRef.chapterId === 'string'
          ? sourceRef.chapterId
          : typeof sourceRef.id === 'string'
            ? sourceRef.id
            : undefined;
      if (refChId && isolatedIds.has(refChId)) return true;
      const refPath =
        typeof sourceRef.path === 'string'
          ? normalizeUnicodePath(sourceRef.path).replace(/\\/g, '/')
          : '';
      if (refPath) {
        for (const chId of isolatedIds) {
          if (refPath.endsWith(`/${chId}.md`) || refPath === `${chId}.md`) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

function doesMarkdownHitSectionMatchIsolatedChapter(
  section: string,
  isolatedChapters: readonly DualTrackChapterRecord[],
): boolean {
  const firstLine = section.split(/\r?\n/, 1)[0] ?? '';
  for (const ch of isolatedChapters) {
    if (
      firstLine.includes(`出处：${ch.id}`) ||
      firstLine.includes(`(${ch.id})`) ||
      firstLine.includes(`## ${ch.id}`) ||
      (ch.title && firstLine.includes(`## ${ch.title}`))
    ) {
      return true;
    }
    if (ch.displayNumber && /^\d+\.\d+$/.test(ch.displayNumber)) {
      if (
        firstLine.includes(`第${ch.displayNumber}章`) ||
        firstLine.includes(`## ${ch.displayNumber}`) ||
        firstLine.includes(`${ch.displayNumber}·`)
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 面向 `writing-memory.ts` / `write-chapter.ts` 的世界记忆与语义召回双轨过滤器：
 * - `dual_track_hybrid` 写公开主线章时（`facts_only_sanitized`）：100% 物理剥离来自 `12.5`（`internal_unlocked`）及
 *   `isolated_if_branch` 章节的 `evidence` 原文切片、`semanticRecall` 原始片段与 `previous_chapter_tail` 露骨尾段，
 *   仅将 `12.5` 的脱敏事实摘要注入 `sanitizedBridgeFacts`；
 * - `adult_native_r18`（或目标章本身为 `internal_unlocked`）执行 `full_canon_merge` 全量贯通（仅平行 IF 分支除外）；
 * - 普通无双轨隔离触发的项目原引用返回 `worldMemory`，确保 0 字节零回归。
 */
export function filterWorldMemoryForTargetChapter<TMemory extends object = Record<string, unknown>>(
  params: FilterWorldMemoryForTargetChapterParams<TMemory>,
): TMemory {
  const effectiveChapters: DualTrackChapterRecord[] = (() => {
    const existingIdx = params.chapters.findIndex((c) => c.id === params.targetChapterId);
    if (existingIdx >= 0) {
      if (!params.targetChapterOverride) return [...params.chapters];
      const clone = [...params.chapters];
      clone[existingIdx] = { ...clone[existingIdx]!, ...params.targetChapterOverride };
      return clone;
    }
    if (!params.targetChapterOverride) return [...params.chapters];
    return [
      ...params.chapters,
      {
        id: params.targetChapterId,
        title: params.targetChapterId,
        ...params.targetChapterOverride,
      },
    ];
  })();

  const canonCtx = resolveCrossChapterCanonContext({
    chapters: effectiveChapters,
    targetChapterId: params.targetChapterId,
    bookDistributionProfile: params.bookDistributionProfile,
  });

  if (canonCtx.isolatedRawChapterIds.length === 0 && canonCtx.sanitizedBridgeFacts.length === 0) {
    return params.worldMemory;
  }

  const isolatedIdSet = new Set(canonCtx.isolatedRawChapterIds);
  const isolatedChapters = effectiveChapters.filter((c) => isolatedIdSet.has(c.id));
  const chapterPolicyById = new Map<string, { mode: DistributionMode; canon: CanonMemoryPolicy }>();
  for (const ch of effectiveChapters) {
    const def = createDefaultChapterDistributionPolicy(
      ch.chapterKind ?? 'mainline',
      params.bookDistributionProfile,
    );
    chapterPolicyById.set(ch.id, {
      mode: ch.distributionMode ?? def.distributionMode,
      canon: ch.canonMemoryPolicy ?? def.canonMemoryPolicy,
    });
  }

  const next = { ...(params.worldMemory as Record<string, unknown>) };
  let mutated = false;

  // 1. 过滤 semanticRecall 数组中的内部解限章原始片段
  if (Array.isArray(next.semanticRecall)) {
    const filteredRecall: unknown[] = [];
    for (const item of next.semanticRecall) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        filteredRecall.push(item);
        continue;
      }
      const rec = item as Record<string, unknown>;
      const srcChId =
        typeof rec.chapterId === 'string'
          ? rec.chapterId
          : typeof rec.sourceChapterId === 'string'
            ? rec.sourceChapterId
            : undefined;
      const mapped = srcChId ? chapterPolicyById.get(srcChId) : undefined;
      const mode =
        normalizeDistributionMode(rec.distributionMode ?? rec.sourceDistributionMode) ??
        mapped?.mode;
      const canon =
        normalizeCanonMemoryPolicy(rec.canonMemoryPolicy ?? rec.sourceCanonMemoryPolicy) ??
        mapped?.canon;
      const isIsolated =
        (srcChId !== undefined && isolatedIdSet.has(srcChId)) ||
        canon === 'isolated_if_branch' ||
        (!canonCtx.exemptFromPublicAuditRedline &&
          (mode === 'internal_unlocked' || canon === 'facts_only_sanitized'));

      if (isIsolated) {
        mutated = true;
        if (
          canon === 'facts_only_sanitized' &&
          rec.isRawExcerpt === false &&
          (typeof rec.content === 'string' || typeof rec.text === 'string')
        ) {
          const sanitizedText = sanitizeFactBridgeSummary(String(rec.content ?? rec.text ?? ''));
          filteredRecall.push({
            ...rec,
            ...(typeof rec.content === 'string' ? { content: sanitizedText } : {}),
            ...(typeof rec.text === 'string' ? { text: sanitizedText } : {}),
          });
        }
        continue;
      }
      filteredRecall.push(item);
    }
    next.semanticRecall = filteredRecall;
  }

  // 2. 过滤 query_story 产出的 evidence ({ text, sources }) 中的内部解限章原文块
  if (next.evidence && typeof next.evidence === 'object' && !Array.isArray(next.evidence)) {
    const ev = next.evidence as { text?: unknown; sources?: unknown };
    const isArraySources = Array.isArray(ev.sources);
    const rawSourcesObj =
      ev.sources && typeof ev.sources === 'object' && !isArraySources
        ? (ev.sources as Record<string, unknown>)
        : undefined;
    const rawSourcesArr = isArraySources ? (ev.sources as unknown[]) : undefined;
    const sourceEntries: Array<[string, unknown]> = rawSourcesObj
      ? Object.entries(rawSourcesObj)
      : rawSourcesArr
        ? rawSourcesArr.map((val, idx) => [String(idx), val])
        : [];
    const isolatedIndices = new Set<number>();
    const filteredSourcesObj: Record<string, unknown> = {};
    const filteredSourcesArr: unknown[] = [];

    sourceEntries.forEach(([entryKey, sourceVal], idx) => {
      if (doesEntryMatchIsolatedChapter(entryKey, sourceVal, isolatedIdSet)) {
        isolatedIndices.add(idx);
      } else if (rawSourcesObj) {
        filteredSourcesObj[entryKey] = sourceVal;
      } else if (rawSourcesArr) {
        filteredSourcesArr.push(sourceVal);
      }
    });

    let nextEvText = typeof ev.text === 'string' ? ev.text : undefined;
    if (typeof nextEvText === 'string' && nextEvText.length > 0) {
      // 拆离末尾冻结上下文与缺口 footer（如 `\n\n_阅读上下文...`）
      const footerMatch = nextEvText.match(/(\n\n(?:来源缺口:|图检索:|_阅读上下文\()[\s\S]*)$/);
      const footer = footerMatch ? footerMatch[1]! : '';
      const mainBody = footerMatch
        ? nextEvText.slice(0, nextEvText.length - footer.length)
        : nextEvText;

      if (mainBody.startsWith('## ')) {
        const hitBlocks = mainBody.split(/\n\n(?=##\s+)/);
        const canAlignByIndex = sourceEntries.length === hitBlocks.length;
        const keptBlocks = hitBlocks.filter((block, idx) => {
          if (canAlignByIndex && isolatedIndices.has(idx)) {
            return false;
          }
          if (doesMarkdownHitSectionMatchIsolatedChapter(block, isolatedChapters)) {
            return false;
          }
          return true;
        });
        if (keptBlocks.length !== hitBlocks.length) {
          mutated = true;
          nextEvText =
            keptBlocks.length > 0
              ? `${keptBlocks.join('\n\n')}${footer}`
              : footer.replace(/^\n+/, '');
        }
      } else if (isolatedIndices.size > 0 && isolatedIndices.size === sourceEntries.length) {
        mutated = true;
        nextEvText = footer.replace(/^\n+/, '');
      }
    }

    if (isolatedIndices.size > 0 || nextEvText !== ev.text) {
      mutated = true;
      next.evidence = {
        ...ev,
        ...(nextEvText !== undefined ? { text: nextEvText } : {}),
        ...(rawSourcesObj ? { sources: filteredSourcesObj } : {}),
        ...(rawSourcesArr ? { sources: filteredSourcesArr } : {}),
      };
    }
  }

  // 3. 若内存携带前文尾段，替换为经双轨隔离回溯后的安全主线尾段
  if (typeof next.previous_chapter_tail === 'string') {
    if (next.previous_chapter_tail !== canonCtx.previousChapterTail) {
      next.previous_chapter_tail = canonCtx.previousChapterTail;
      mutated = true;
    }
  }
  if (typeof next.previousChapterTail === 'string') {
    if (next.previousChapterTail !== canonCtx.previousChapterTail) {
      next.previousChapterTail = canonCtx.previousChapterTail;
      mutated = true;
    }
  }

  // 4. 注入脱敏事实桥接摘要（供 12.5 -> 13 主线承接关系/物品/状态变动事实而不带入露骨原文）
  if (canonCtx.sanitizedBridgeFacts.length > 0) {
    next.sanitizedBridgeFacts = canonCtx.sanitizedBridgeFacts;
    mutated = true;
  }

  return mutated ? (next as unknown as TMemory) : params.worldMemory;
}
