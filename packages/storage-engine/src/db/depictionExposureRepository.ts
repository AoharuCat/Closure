import { createHash } from 'node:crypto';
import {
  DEFAULT_DEPICTION_EXCERPT_MAX_CHARS,
  DEPICTION_FOLDABLE_CHARACTER_SLOTS,
  type DepictionFoldableCharacterSlot,
  type RatingScopeTag,
} from '@closure/shared-contracts';
import { stripRestrictedTextBlocks } from '@closure/shell-core/core/restrictedBlockSanitizer';
import {
  DEPICTION_SCANNED_SENTINEL_ENTITY_ID,
  DEPICTION_SCANNED_SENTINEL_FACET_ID,
  DEPICTION_SCANNED_SENTINEL_FACET_KIND,
  countIndexedDepictionChapters,
  deleteDepictionExposuresForChapter,
  deleteProjectDepictionExposures,
  listProjectDepictionExposureRows,
  migrateLegacyProjectIdForDepictionExposure,
  queryChapterDepictionExposureContext,
  replaceChapterDepictionExposures,
  upsertChapterDepictionExposures,
} from './depictionExposureQueries';

export {
  DEPICTION_SCANNED_SENTINEL_ENTITY_ID,
  DEPICTION_SCANNED_SENTINEL_FACET_ID,
  DEPICTION_SCANNED_SENTINEL_FACET_KIND,
  countIndexedDepictionChapters,
  deleteDepictionExposuresForChapter,
  deleteProjectDepictionExposures,
  listProjectDepictionExposureRows,
  migrateLegacyProjectIdForDepictionExposure,
  queryChapterDepictionExposureContext,
  replaceChapterDepictionExposures,
  upsertChapterDepictionExposures,
};

export const DEPICTION_EXPOSURE_DDL = `
  CREATE TABLE IF NOT EXISTS project_depiction_exposure (
    project_id           TEXT NOT NULL,
    chapter_id           TEXT NOT NULL,
    entity_id            TEXT NOT NULL,
    facet_id             TEXT NOT NULL,
    facet_kind           TEXT NOT NULL,
    pov_track            TEXT NOT NULL DEFAULT 'main',
    in_story_time_anchor TEXT NOT NULL DEFAULT '',
    is_flashback         INTEGER NOT NULL DEFAULT 0 CHECK (is_flashback IN (0, 1)),
    excerpt              TEXT NOT NULL,
    source_content_hash  TEXT NOT NULL,
    rating_scope         TEXT NOT NULL DEFAULT 'general' CHECK (rating_scope IN ('general', 'adult_only')),
    updated_at_ms        INTEGER NOT NULL,
    PRIMARY KEY (project_id, chapter_id, entity_id, facet_id, rating_scope)
  );
  CREATE INDEX IF NOT EXISTS idx_depiction_exp_entity
    ON project_depiction_exposure (project_id, rating_scope, entity_id, updated_at_ms DESC);
  CREATE INDEX IF NOT EXISTS idx_depiction_exp_chapter
    ON project_depiction_exposure (project_id, chapter_id);
`;

export type DepictionFacetKind =
  DepictionFoldableCharacterSlot | 'cardless_mod' | 'indulgence' | 'scanned_marker';
export type DepictionFreshnessState = 'unestablished' | 'fresh' | 'fading';

export interface DepictionEntityDescriptor {
  readonly entityId: string;
  readonly name: string;
  readonly aliases?: readonly string[];
  readonly slots?: Partial<Record<DepictionFoldableCharacterSlot, string | readonly string[]>>;
  readonly propAppearance?: string | readonly string[];
}
export interface DepictionIndulgenceDescriptor {
  readonly id: string;
  readonly title?: string;
  readonly anchorKeywords?: readonly string[];
  readonly ratingScope?: RatingScopeTag;
}
export interface DepictionExposureRecord {
  readonly projectId: string;
  readonly chapterId: string;
  readonly entityId: string;
  readonly facetId: string;
  readonly facetKind: DepictionFacetKind;
  readonly povTrack: string;
  readonly inStoryTimeAnchor: string;
  readonly isFlashback: boolean;
  readonly excerpt: string;
  readonly sourceContentHash: string;
  readonly ratingScope: RatingScopeTag;
  readonly updatedAtMs: number;
}
export interface ExtractChapterDepictionInput {
  readonly projectId: string;
  readonly chapterId: string;
  readonly chapterText: string;
  readonly ratingScope?: RatingScopeTag;
  readonly povTrack?: string;
  readonly inStoryTimeAnchor?: string;
  readonly isFlashback?: boolean;
  readonly entities: readonly DepictionEntityDescriptor[];
  readonly indulgences?: readonly DepictionIndulgenceDescriptor[];
  readonly resolvedSubjectsBySentence?: Readonly<Record<number, readonly string[]>>;
  readonly sourceContentHash?: string;
  readonly nowMs?: number;
}

export interface QueryDepictionExposureInput {
  readonly projectId: string;
  readonly chapterId: string;
  readonly onStageEntityIds: readonly string[];
  /** Strictly 1-based (`1..N`) chapter ordinal map. */
  readonly narrativeOrderMap: Readonly<Record<string, number>>;
  readonly allowAdult: boolean;
  readonly adultChapterIds?: readonly string[];
  readonly povKind?: 'author' | 'reader' | 'character';
  /** Strictly 1-based (`1..N`) inclusive maximum visible chapter ordinal. */
  readonly horizonMaxOrdinal?: number;
  /** Optional 1-based (`1..N`) ordinal of `chapterId` when not yet in `narrativeOrderMap`. */
  readonly targetChapterOrdinal?: number;
  readonly expectedFacetsByEntity?: Readonly<
    Record<string, ReadonlyArray<{ readonly facetId: string; readonly facetKind: string }>>
  >;
  readonly minorEntityIds?: readonly string[];
  readonly cooldownChapters?: number;
  readonly regularFadingChapters?: number;
  readonly minorFadingChapters?: number;
}

export interface DepictionExposureContextEntry {
  readonly entityId: string;
  readonly facetId: string;
  readonly facetKind: string;
  readonly state: DepictionFreshnessState;
  readonly inCooldown: boolean;
  readonly narrativeDistance: number;
  readonly lastChapterId?: string;
  readonly lastExcerpt?: string;
  readonly povTrack?: string;
  readonly inStoryTimeAnchor?: string;
}

export interface DepictionExposureContextResult {
  readonly backfillProgress: { readonly done: number; readonly total: number };
  readonly entries: DepictionExposureContextEntry[];
  /** Strictly 1-based (`1..N`) chapter ordinals where each indulgence obsession appeared. */
  readonly indulgenceRecentHits: Record<string, number[]>;
  /** Authoritative 1-based (`1..N`) ordinal of the queried target chapter. */
  readonly referenceOrdinal: number;
}

const PHRASE_SPLIT_RE = /[，,、；;。！？!?\n/|：:（）()【】[\]]+/u;
const CARDLESS_MOD_RE =
  /([\u4e00-\u9fa5]{2,4})(?:的(?:黑|白|红|蓝|银|金|灰|长|短|旧|破|薄|厚)?[\u4e00-\u9fa5]{1,3}|大衣|风衣|外套|长袍|制服|披风|长发|短发|眉眼|眼眸|瞳孔|神色|面容|嗓音|长刀|短刀|长剑|手套|丝袜|围巾)/gu;
const CARDLESS_STOPWORDS = new Set([
  '但是',
  '因为',
  '所以',
  '然后',
  '虽然',
  '已经',
  '自己',
  '什么',
  '没有',
  '不是',
  '这个',
  '那个',
  '他们',
  '她们',
  '我们',
  '你们',
  '这里',
  '那里',
  '现在',
  '刚才',
  '时候',
  '突然',
  '慢慢',
  '轻轻',
  '微微',
  '缓缓',
  '还是',
  '只是',
  '其实',
  '如果',
  '可是',
  '不过',
  '于是',
  '而且',
  '或者',
  '一样',
]);

export function normalizeDepictionPhrase(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

export function computeDepictionFacetId(entityId: string, slot: string, phrase: string): string {
  const norm = normalizeDepictionPhrase(phrase);
  return createHash('sha1')
    .update(`${entityId}:${slot}:${norm}`, 'utf8')
    .digest('hex')
    .slice(0, 12);
}

function sanitizeTextForScope(raw: string, ratingScope: RatingScopeTag): string {
  return stripRestrictedTextBlocks(raw, {
    stripAuthorOnly: true,
    stripAdultOnly: ratingScope !== 'adult_only',
  });
}

function splitSentences(text: string): string[] {
  const out: string[] = [];
  for (const para of text.replace(/\r\n?/g, '\n').split('\n')) {
    const trimmed = para.trim();
    if (!trimmed) continue;
    for (const part of trimmed.match(/[^。！？!?；;]+[。！？!?；;]?/gu) ?? [trimmed]) {
      const clean = part.trim();
      if (clean.length > 0) out.push(clean);
    }
  }
  return out;
}

function truncateExcerpt(raw: string, ratingScope: RatingScopeTag): string {
  const cleaned = sanitizeTextForScope(raw, ratingScope).replace(/\s+/g, ' ').trim();
  return cleaned.length <= DEFAULT_DEPICTION_EXCERPT_MAX_CHARS
    ? cleaned
    : `${cleaned.slice(0, DEFAULT_DEPICTION_EXCERPT_MAX_CHARS - 1)}…`;
}

function extractSlotPhrases(value: string | readonly string[] | undefined): string[] {
  if (!value) return [];
  const seen = new Set<string>();
  const phrases: string[] = [];
  for (const item of typeof value === 'string' ? [value] : value) {
    for (const part of item.split(PHRASE_SPLIT_RE)) {
      const trimmed = part.trim();
      const norm = normalizeDepictionPhrase(trimmed);
      if (norm.length < 2 || seen.has(norm)) continue;
      seen.add(norm);
      phrases.push(trimmed);
    }
  }
  return phrases;
}

function entityCooccursNearSentence(
  sentences: readonly string[],
  idx: number,
  entityId: string,
  names: readonly string[],
  resolvedSubjectsBySentence?: Readonly<Record<number, readonly string[]>>,
): boolean {
  const start = Math.max(0, idx - 1);
  const end = Math.min(sentences.length - 1, idx + 1);
  for (let i = start; i <= end; i += 1) {
    if (resolvedSubjectsBySentence?.[i]?.includes(entityId)) return true;
    const lower = sentences[i]!.toLowerCase();
    if (names.some((name) => name && lower.includes(name))) return true;
  }
  return false;
}

function extractCardlessModifiers(sentence: string, entityNames: readonly string[]): string[] {
  const found: string[] = [];
  CARDLESS_MOD_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CARDLESS_MOD_RE.exec(sentence)) !== null) {
    const phrase = match[1]?.trim();
    if (!phrase || phrase.length < 2 || phrase.length > 4 || CARDLESS_STOPWORDS.has(phrase))
      continue;
    const lower = phrase.toLowerCase();
    if (entityNames.some((n) => n && (n.includes(lower) || lower.includes(n)))) continue;
    found.push(phrase);
  }
  return found;
}

/** 0-LLM entity x facet-slot depiction extractor with ±1 sentence entity co-occurrence guard. */
export function extractChapterDepictionExposures(
  input: ExtractChapterDepictionInput,
): DepictionExposureRecord[] {
  const ratingScope: RatingScopeTag = input.ratingScope === 'adult_only' ? 'adult_only' : 'general';
  const sentences = splitSentences(sanitizeTextForScope(input.chapterText, ratingScope));
  if (sentences.length === 0) return [];

  const sourceContentHash =
    input.sourceContentHash?.trim() ||
    createHash('sha256').update(input.chapterText, 'utf8').digest('hex');
  const povTrack = input.povTrack?.trim() || 'main';
  const inStoryTimeAnchor = input.inStoryTimeAnchor?.trim() || '';
  const isFlashback = input.isFlashback === true;
  const updatedAtMs = input.nowMs ?? Date.now();
  const dedup = new Map<string, DepictionExposureRecord>();

  const addRecord = (
    entityId: string,
    facetId: string,
    facetKind: DepictionFacetKind,
    rawSentence: string,
  ): void => {
    const excerpt = truncateExcerpt(rawSentence, ratingScope);
    const key = `${entityId}\0${facetId}`;
    if (!excerpt || dedup.has(key)) return;
    dedup.set(key, {
      projectId: input.projectId,
      chapterId: input.chapterId,
      entityId,
      facetId,
      facetKind,
      povTrack,
      inStoryTimeAnchor,
      isFlashback,
      excerpt,
      sourceContentHash,
      ratingScope,
      updatedAtMs,
    });
  };

  for (const entity of input.entities) {
    const names = [entity.name, ...(entity.aliases ?? [])]
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (names.length === 0 && !input.resolvedSubjectsBySentence) continue;

    const slotPhrases: Array<{
      slot: DepictionFoldableCharacterSlot;
      phrase: string;
      norm: string;
    }> = [];
    for (const slot of DEPICTION_FOLDABLE_CHARACTER_SLOTS) {
      for (const phrase of extractSlotPhrases(entity.slots?.[slot])) {
        slotPhrases.push({ slot, phrase, norm: normalizeDepictionPhrase(phrase) });
      }
    }
    for (const phrase of extractSlotPhrases(entity.propAppearance)) {
      slotPhrases.push({ slot: 'ironicProp', phrase, norm: normalizeDepictionPhrase(phrase) });
    }

    if (slotPhrases.length > 0) {
      for (let i = 0; i < sentences.length; i += 1) {
        if (
          !entityCooccursNearSentence(
            sentences,
            i,
            entity.entityId,
            names,
            input.resolvedSubjectsBySentence,
          )
        )
          continue;
        const normSentence = normalizeDepictionPhrase(sentences[i]!);
        for (const item of slotPhrases) {
          if (normSentence.includes(item.norm)) {
            addRecord(
              entity.entityId,
              computeDepictionFacetId(entity.entityId, item.slot, item.phrase),
              item.slot,
              sentences[i]!,
            );
          }
        }
      }
    } else {
      const modCounts = new Map<string, { count: number; sentence: string }>();
      for (let i = 0; i < sentences.length; i += 1) {
        if (
          !entityCooccursNearSentence(
            sentences,
            i,
            entity.entityId,
            names,
            input.resolvedSubjectsBySentence,
          )
        )
          continue;
        for (const mod of extractCardlessModifiers(sentences[i]!, names)) {
          const prev = modCounts.get(mod);
          if (prev) prev.count += 1;
          else modCounts.set(mod, { count: 1, sentence: sentences[i]! });
        }
      }
      for (const [mod, info] of [...modCounts.entries()]
        .sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]))
        .slice(0, 6)) {
        addRecord(
          entity.entityId,
          computeDepictionFacetId(entity.entityId, 'cardless_mod', mod),
          'cardless_mod',
          info.sentence,
        );
      }
    }
  }

  for (const ind of input.indulgences ?? []) {
    if (ind.ratingScope === 'adult_only' && ratingScope !== 'adult_only') continue;
    const keywords = (ind.anchorKeywords?.length ? ind.anchorKeywords : [ind.title ?? ''])
      .map((k) => k.trim())
      .filter((k) => k.length >= 2);
    if (keywords.length === 0) continue;
    const entityId = `indulgence:${ind.id}`;
    for (const sentence of sentences) {
      const normSentence = normalizeDepictionPhrase(sentence);
      for (const kw of keywords) {
        const normKw = normalizeDepictionPhrase(kw);
        if (normKw.length >= 2 && normSentence.includes(normKw)) {
          addRecord(
            entityId,
            computeDepictionFacetId(entityId, 'indulgence', kw),
            'indulgence',
            sentence,
          );
        }
      }
    }
  }

  return [...dedup.values()];
}

export function makeDepictionScannedSentinelRecord(input: {
  readonly projectId: string;
  readonly chapterId: string;
  readonly sourceContentHash: string;
  readonly ratingScope: RatingScopeTag;
  readonly nowMs?: number;
}): DepictionExposureRecord {
  return {
    projectId: input.projectId,
    chapterId: input.chapterId,
    entityId: DEPICTION_SCANNED_SENTINEL_ENTITY_ID,
    facetId: DEPICTION_SCANNED_SENTINEL_FACET_ID,
    facetKind: DEPICTION_SCANNED_SENTINEL_FACET_KIND,
    povTrack: 'main',
    inStoryTimeAnchor: '',
    isFlashback: false,
    excerpt: '',
    sourceContentHash: input.sourceContentHash,
    ratingScope: input.ratingScope === 'adult_only' ? 'adult_only' : 'general',
    updatedAtMs: input.nowMs ?? Date.now(),
  };
}
