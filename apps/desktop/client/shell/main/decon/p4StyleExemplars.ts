import type {
  DeconChapterLabels,
  DeconEntityType,
  DeconStyleExemplarPack,
  DeconStyleProperNoun,
  Material,
  StyleExemplarItem,
} from '@closure/shared-contracts';
import {
  COMMON_GENERIC_NOUN_STOPWORDS,
  STYLE_EXEMPLAR_SCENE_TYPES,
  deconStyleExemplarPackSchema,
  detectConservativeRatingScope,
  styleExemplarSceneTypeSchema,
} from '@closure/shared-contracts';
import {
  buildChapterHeadings as buildDeconChapterHeadings,
  chapterShortLabel as deconChapterShortLabel,
} from '@closure/storage-engine/db/chapterHeadings';
import {
  getDeconJob,
  getEffectiveDeconDictionary,
  listEffectiveDeconEntities,
} from '@closure/storage-engine/db/closure-decon';
import type { MaterialParagraphBlock } from '../ipc/toolHandlers/materialIngest';
import { extractMaterialId } from './deconJob';
import { parseJsonObjectSlice } from '@closure/creative-domains/decon/deconLlmCore';
import { buildDeconNameCandidates } from './p1Dictionary';
import {
  getEffectiveDeconDictionary as getScopedDeconDictionary,
  listEffectiveDeconEntities as listScopedDeconEntities,
} from '@closure/creative-domains/decon/p1ScopedStore';
import {
  EXEMPLAR_LLM_MAX_TOKENS,
  MAP_LLM_MAX_TOKENS,
  MAP_TRIGGER_THRESHOLD,
  REDUCE_PROMPT_CHAR_CAP,
  runPickStyleExemplarsWithLlm,
  runStyleExemplarMapReduce,
  type ExemplarSelectLlmFn,
  type MapReduceHooks,
} from './p4StyleExemplarRunner';
import type { DeconCost } from '@closure/shared-contracts';
import type { DeconBoundaryStop } from './deconRun';
import {
  DECON_EXEMPLAR_MAP_SYSTEM_PROMPT,
  DECON_EXEMPLAR_SELECT_SYSTEM_PROMPT,
  EXEMPLAR_SCHEMA_MAX_CHARS,
  EXEMPLAR_SCHEMA_MIN_CHARS,
  EXEMPLAR_WINDOW_MAX_CHARS,
  EXEMPLAR_WINDOW_MIN_CHARS,
  buildStyleExemplarCandidates,
  parseExemplarSecondaryScenes,
  sanitizeExemplarTags,
  type ExemplarCandidate,
} from './styleExemplarCandidates';
import { buildStyleOnlyFallbackPayloadParts } from './styleOnlyRunner';

export {
  DECON_EXEMPLAR_MAP_SYSTEM_PROMPT,
  DECON_EXEMPLAR_SELECT_SYSTEM_PROMPT,
  EXEMPLAR_LLM_MAX_TOKENS,
  EXEMPLAR_WINDOW_MAX_CHARS,
  EXEMPLAR_WINDOW_MIN_CHARS,
  MAP_LLM_MAX_TOKENS,
  MAP_TRIGGER_THRESHOLD,
  REDUCE_PROMPT_CHAR_CAP,
  buildStyleExemplarCandidates,
  buildStyleOnlyFallbackPayloadParts,
  type ExemplarCandidate,
  type ExemplarSelectLlmFn,
};

const TARGET_MIN_COUNT = 12;
const TARGET_MAX_COUNT = 20;
const PROHIBITION_MAX_COUNT = 8;
const PROPER_NOUN_MAX_COUNT = 200;
const STOPWORDS: ReadonlySet<string> = new Set(COMMON_GENERIC_NOUN_STOPWORDS);
const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

function makeExemplarItem(
  cand: ExemplarCandidate,
  derived: string,
  ratingScope: 'general' | 'adult_only',
  idx: number,
  overrides: Partial<StyleExemplarItem> = {},
): StyleExemplarItem | null {
  const text = derived.slice(cand.span.charStart, cand.span.charEnd);
  if (text.length < EXEMPLAR_SCHEMA_MIN_CHARS || text.length > EXEMPLAR_SCHEMA_MAX_CHARS) {
    return null;
  }
  return {
    id: `ex-${cand.candidateId.toLowerCase()}-${idx + 1}`,
    sceneType: cand.bestSceneType,
    secondarySceneTypes: [],
    moodTags: [],
    title: `${cand.chapterLabel}代表段`.slice(0, 80),
    excerptText: text,
    charCount: text.length,
    score: cand.bucketScores[cand.bestSceneType],
    pinned: false,
    excluded: false,
    origin: 'decon_auto',
    chapterLabel: cand.chapterLabel.slice(0, 80),
    sourceAnchor: cand.span,
    ratingScope,
    ...overrides,
  };
}

/** Step 2 parser: backfills verbatim text strictly by `candidateId` anchor slice and extracts `craftNote` + `prohibitions`. */
export function resolveSelectedExemplarBundle(
  candidates: readonly ExemplarCandidate[],
  derived: string,
  llmRaw: string | null,
  ratingScope: 'general' | 'adult_only',
): { exemplars: StyleExemplarItem[]; prohibitions: string[] } {
  const byId = new Map(candidates.map((c) => [c.candidateId, c]));
  const items: StyleExemplarItem[] = [];
  const segByItemId = new Map<string, number>();
  const used = new Set<string>();
  const obj = llmRaw ? parseJsonObjectSlice(llmRaw) : null;
  const list = Array.isArray(obj?.selected) ? obj.selected : [];
  const prohibitions = sanitizeExemplarTags(obj?.prohibitions, 160, PROHIBITION_MAX_COUNT);
  for (const raw of list) {
    if (items.length >= TARGET_MAX_COUNT || !raw || typeof raw !== 'object') continue;
    const rec = raw as Record<string, unknown>;
    const cid = typeof rec.candidateId === 'string' ? rec.candidateId.trim() : '';
    const cand = byId.get(cid);
    if (!cand || used.has(cid)) continue;
    const scene = styleExemplarSceneTypeSchema.safeParse(rec.sceneType);
    const sceneType = scene.success ? scene.data : cand.bestSceneType;
    const craftNote =
      typeof rec.craftNote === 'string' && rec.craftNote.trim()
        ? rec.craftNote.trim().slice(0, 160)
        : undefined;
    const item = makeExemplarItem(cand, derived, ratingScope, items.length, {
      sceneType,
      secondarySceneTypes: parseExemplarSecondaryScenes(rec.secondarySceneTypes, sceneType),
      moodTags: sanitizeExemplarTags(rec.moodTags, 24, 6),
      title: (typeof rec.title === 'string' && rec.title.trim()
        ? rec.title.trim()
        : `${cand.chapterLabel}代表段`
      ).slice(0, 80),
      ...(craftNote ? { craftNote } : {}),
      score:
        typeof rec.score === 'number' && Number.isFinite(rec.score)
          ? Math.round(clamp(rec.score, 0, 100))
          : cand.bucketScores[sceneType],
      pinned: rec.recommendedPinned === true,
    });
    if (!item) continue;
    used.add(cid);
    items.push(item);
    segByItemId.set(item.id, cand.segmentIndex);
  }
  const targetMin = Math.min(TARGET_MIN_COUNT, candidates.length);
  const pushFallback = (cand: ExemplarCandidate) => {
    const item = makeExemplarItem(cand, derived, ratingScope, items.length);
    if (!item) return;
    used.add(cand.candidateId);
    items.push(item);
    segByItemId.set(item.id, cand.segmentIndex);
  };
  for (const st of STYLE_EXEMPLAR_SCENE_TYPES) {
    if (items.length >= targetMin) break;
    if (items.some((it) => it.sceneType === st)) continue;
    const best = candidates
      .filter((c) => !used.has(c.candidateId))
      .sort(
        (a, b) => b.bucketScores[st] - a.bucketScores[st] || b.qualityScore - a.qualityScore,
      )[0];
    if (best) pushFallback(best);
  }
  for (const cand of candidates
    .filter((c) => !used.has(c.candidateId))
    .sort((a, b) => b.qualityScore - a.qualityScore)) {
    if (items.length >= targetMin) break;
    pushFallback(cand);
  }
  // If >4 items are recommendedPinned, drop the lowest-scoring ones first.
  const pinnedAsc = items.filter((it) => it.pinned).sort((a, b) => a.score - b.score);
  let pinnedCount = pinnedAsc.length;
  for (const it of pinnedAsc) {
    if (pinnedCount <= 4) break;
    it.pinned = false;
    pinnedCount -= 1;
  }
  const desired = Math.min(4, Math.max(3, pinnedCount), items.length);
  const seenScenes = new Set(items.filter((i) => i.pinned).map((i) => i.sceneType));
  const seenSegs = new Set(items.filter((i) => i.pinned).map((i) => segByItemId.get(i.id) ?? -1));
  const ordered = [...items].sort((a, b) => b.score - a.score);
  for (const pass of [0, 1, 2]) {
    for (const it of ordered) {
      if (pinnedCount >= desired) break;
      const seg = segByItemId.get(it.id) ?? -1;
      if (it.pinned) continue;
      if (pass === 0 && (seenScenes.has(it.sceneType) || seenSegs.has(seg))) continue;
      if (pass === 1 && seenScenes.has(it.sceneType)) continue;
      it.pinned = true;
      seenScenes.add(it.sceneType);
      seenSegs.add(seg);
      pinnedCount += 1;
    }
  }
  return { exemplars: items, prohibitions };
}

export function resolveSelectedExemplars(
  candidates: readonly ExemplarCandidate[],
  derived: string,
  llmRaw: string | null,
  ratingScope: 'general' | 'adult_only',
): StyleExemplarItem[] {
  return resolveSelectedExemplarBundle(candidates, derived, llmRaw, ratingScope).exemplars;
}

/** Step 3: Extracts Top-200 proper nouns from `entity` -> `dictionary` -> heuristic fallback. */
export function extractSourceProperNouns(
  materialRef: string,
  derivedHash: string,
  derived: string,
  jobId?: string,
): DeconStyleProperNoun[] {
  const byTerm = new Map<string, DeconStyleProperNoun>();
  const add = (raw: string, type: DeconEntityType, freq: number) => {
    const term = raw.trim();
    if (term.length < 2 || term.length > 40 || STOPWORDS.has(term)) return;
    const prev = byTerm.get(term);
    if (!prev || freq > prev.frequency) {
      byTerm.set(term, { term, type, frequency: Math.max(1, Math.round(freq)) });
    }
  };
  let scopedJob: ReturnType<typeof getDeconJob> = null;
  if (jobId) {
    try {
      scopedJob = getDeconJob(jobId);
    } catch {
      scopedJob = null;
    }
  }
  try {
    const rawEntities = scopedJob ? listScopedDeconEntities(jobId!, scopedJob) : undefined;
    for (const ent of listEffectiveDeconEntities(materialRef, derivedHash, rawEntities)) {
      if (ent.audit?.hallucinationFiltered === true) continue;
      const freq = ent.mentions.reduce((acc, m) => acc + m.count, 0) || 1;
      add(ent.canonicalName, ent.type, freq);
      for (const alias of ent.aliases) add(alias, ent.type, freq);
    }
  } catch {
    /* minimal test fallback */
  }
  if (byTerm.size === 0) {
    try {
      const rawDict = scopedJob ? getScopedDeconDictionary(jobId!, scopedJob) : undefined;
      for (const entry of getEffectiveDeconDictionary(materialRef, derivedHash, rawDict)?.entries ??
        []) {
        if (entry.confidence < 0.55) continue;
        if (entry.type !== 'person' && entry.type !== 'place' && entry.type !== 'organization') {
          continue;
        }
        add(entry.name, entry.type, Math.max(1, derived.split(entry.name).length - 1));
      }
    } catch {
      /* minimal test fallback */
    }
  }
  if (byTerm.size === 0) {
    for (const cand of buildDeconNameCandidates(derived, 120).candidates) {
      const total = cand.ngramCount + cand.namingCount + cand.dialogueCount;
      add(cand.name, cand.dialogueCount > 0 || cand.namingCount > 0 ? 'person' : 'concept', total);
    }
  }
  return [...byTerm.values()]
    .sort((a, b) => b.frequency - a.frequency || (a.term < b.term ? -1 : a.term > b.term ? 1 : 0))
    .slice(0, PROPER_NOUN_MAX_COUNT);
}

export function resolveMaterialRatingScope(material: Material): 'general' | 'adult_only' {
  return detectConservativeRatingScope({
    explicitScope: material.ratingScope,
    name: material.name,
    filePath: material.provenance.sourcePath,
    title: material.provenance.description ?? undefined,
  }) === 'adult_only'
    ? 'adult_only'
    : 'general';
}

export interface ExtractStyleExemplarPackInput {
  readonly mode: 'style_only' | 'full_decon';
  readonly jobId: string;
  readonly material: Material;
  readonly materialRef: string;
  readonly derivedHash: string;
  readonly derived: string;
  readonly blocks: readonly MaterialParagraphBlock[];
  readonly labelsByChapter: ReadonlyMap<number, DeconChapterLabels>;
  readonly nowIso: string;
  readonly styleStatsSummary?: string;
  readonly selectWithLlm?: ExemplarSelectLlmFn;
  readonly mapReduceHooks?: MapReduceHooks;
}

/** Shared 3-step exemplar pack extractor consumed by both `style_only` and full decon `p4:style`. */
export async function extractStyleExemplarPack(
  input: ExtractStyleExemplarPackInput,
): Promise<DeconStyleExemplarPack | null> {
  const headings = buildDeconChapterHeadings(input.derived, input.material.chapters);
  const candidates = buildStyleExemplarCandidates(
    input.derived,
    input.blocks,
    input.material.chapters,
    input.labelsByChapter,
    (ci) => deconChapterShortLabel(headings.get(ci), ci),
  );
  if (candidates.length === 0) return null;
  const llmRaw = input.selectWithLlm
    ? await runStyleExemplarMapReduce(
        candidates,
        input.selectWithLlm,
        input.styleStatsSummary,
        input.mapReduceHooks,
      )
    : null;
  if (input.mapReduceHooks?.isStopped?.()) return null;
  const ratingScope = resolveMaterialRatingScope(input.material);
  const { exemplars, prohibitions } = resolveSelectedExemplarBundle(
    candidates,
    input.derived,
    llmRaw,
    ratingScope,
  );
  if (exemplars.length === 0) return null;
  const parsed = deconStyleExemplarPackSchema.safeParse({
    schemaVersion: 1,
    mode: input.mode,
    bookTitle: input.material.name || null,
    materialId: extractMaterialId(input.materialRef),
    materialRef: input.materialRef,
    sourceJobId: input.jobId,
    ratingScope,
    exemplars,
    prohibitions,
    sourceProperNouns: extractSourceProperNouns(
      input.materialRef,
      input.derivedHash,
      input.derived,
      input.jobId,
    ),
    extractedAt: input.nowIso,
  });
  return parsed.success ? parsed.data : null;
}

export interface PickStyleExemplarsWithLlmInput
  extends Omit<ExtractStyleExemplarPackInput, 'selectWithLlm' | 'mapReduceHooks'> {
  readonly pass: string;
  readonly unit: string;
  readonly job: Parameters<typeof import('./deconRun').runDeconLlmCall>[0]['job'];
  readonly initialCost?: DeconCost;
  readonly generate: Parameters<typeof import('./deconRun').runDeconLlmCall>[0]['generate'];
  readonly notify?: Parameters<typeof import('./deconRun').runDeconLlmCall>[0]['notify'];
  readonly nowIsoFn: () => string;
  readonly useLlm: boolean;
}

export async function pickStyleExemplarsWithLlm(input: PickStyleExemplarsWithLlmInput): Promise<{
  pack?: DeconStyleExemplarPack;
  cappedMessage?: string;
  boundaryStop?: DeconBoundaryStop;
  cost: DeconCost;
}> {
  return runPickStyleExemplarsWithLlm({
    ...input,
    runExtract: (selectWithLlm, mapReduceHooks) =>
      extractStyleExemplarPack({ ...input, selectWithLlm, mapReduceHooks }),
  });
}
