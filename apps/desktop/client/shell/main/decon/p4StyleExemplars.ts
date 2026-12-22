import type {
  DeconChapterLabels,
  DeconEntityType,
  DeconSpan,
  DeconStyleExemplarPack,
  DeconStyleProperNoun,
  Material,
  StyleExemplarItem,
  StyleExemplarSceneType,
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
} from '../db/chapterHeadings';
import {
  getDeconJob,
  getEffectiveDeconDictionary,
  listEffectiveDeconEntities,
} from '../db/closure-decon';
import {
  getEffectiveDeconDictionary as getScopedDeconDictionary,
  listEffectiveDeconEntities as listScopedDeconEntities,
} from './p1ScopedStore';
import type { MaterialParagraphBlock } from '../ipc/toolHandlers/materialIngest';
import { extractMaterialId } from './deconJob';
import { parseJsonObjectSlice } from './deconLlmCore';
import { buildDeconNameCandidates } from './p1Dictionary';
import {
  EXEMPLAR_SCHEMA_MAX_CHARS,
  EXEMPLAR_SCHEMA_MIN_CHARS,
  EXEMPLAR_WINDOW_MAX_CHARS,
  EXEMPLAR_WINDOW_MIN_CHARS,
  buildStyleExemplarCandidates,
  type ExemplarCandidate,
} from './styleOnlyRunner';

export {
  EXEMPLAR_WINDOW_MAX_CHARS,
  EXEMPLAR_WINDOW_MIN_CHARS,
  buildStyleExemplarCandidates,
  type ExemplarCandidate,
};

export const EXEMPLAR_LLM_MAX_TOKENS = 4_096;
const PROMPT_CHAR_CAP = 22_000;
const TARGET_MIN_COUNT = 12;
const TARGET_MAX_COUNT = 20;
const PROPER_NOUN_MAX_COUNT = 200;
const STOPWORDS: ReadonlySet<string> = new Set(COMMON_GENERIC_NOUN_STOPWORDS);
const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

export const DECON_EXEMPLAR_SELECT_SYSTEM_PROMPT = [
  '你是小说文风编辑，负责从给定候选段落（C01..C36）中精选 12–20 段最能代表本书文风质感的标志性原文范段。',
  '仅输出纯 JSON 对象，不要解释或前后缀：',
  '{"selected":[{"candidateId":"C01","sceneType":"opening_hook","secondarySceneTypes":["atmosphere_desc"],"moodTags":["冷峻","悬疑"],"title":"雨夜开局定调","score":92,"recommendedPinned":true}]}',
  'sceneType 枚举固定：opening_hook / daily_dialogue / conflict_climax / atmosphere_desc / inner_turn / ending_hook。',
  '要求：均衡覆盖 6 类场景；recommendedPinned 精确标注 3–4 段核心定调锚点；title 简洁 <= 24 字；不要复述原文正文；禁止调用任何工具。',
].join('\n');

function buildSelectionPrompt(candidates: readonly ExemplarCandidate[]): string {
  const head = `共 ${candidates.length} 个完整段落候选，请精选 ${Math.min(TARGET_MIN_COUNT, candidates.length)}–${Math.min(TARGET_MAX_COUNT, candidates.length)} 段：`;
  const lines = [head];
  let total = head.length;
  for (const c of candidates) {
    const block = `[${c.candidateId}] ${c.chapterLabel} · ${c.charCount}字 · 对白${Math.round(c.dialogueRatio * 100)}% · 均句${c.avgSentenceLen} · 初判:${c.bestSceneType}\n首：${c.previewHead}${c.previewTail ? `\n尾：${c.previewTail}` : ''}`;
    if (total + block.length + 1 > PROMPT_CHAR_CAP) break;
    lines.push(block);
    total += block.length + 1;
  }
  return lines.join('\n');
}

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

/** Step 2: Parses LLM selection and backfills verbatim text strictly by `candidateId` anchor slice. */
export function resolveSelectedExemplars(
  candidates: readonly ExemplarCandidate[],
  derived: string,
  llmRaw: string | null,
  ratingScope: 'general' | 'adult_only',
): StyleExemplarItem[] {
  const byId = new Map(candidates.map((c) => [c.candidateId, c]));
  const items: StyleExemplarItem[] = [];
  const used = new Set<string>();
  const obj = llmRaw ? parseJsonObjectSlice(llmRaw) : null;
  const list = Array.isArray(obj?.selected) ? obj.selected : [];

  for (const raw of list) {
    if (items.length >= TARGET_MAX_COUNT || !raw || typeof raw !== 'object') continue;
    const rec = raw as Record<string, unknown>;
    const cid = typeof rec.candidateId === 'string' ? rec.candidateId.trim() : '';
    const cand = byId.get(cid);
    if (!cand || used.has(cid)) continue;
    const scene = styleExemplarSceneTypeSchema.safeParse(rec.sceneType);
    const sceneType = scene.success ? scene.data : cand.bestSceneType;
    const secondarySceneTypes = (
      Array.isArray(rec.secondarySceneTypes) ? rec.secondarySceneTypes : []
    )
      .map((s) => styleExemplarSceneTypeSchema.safeParse(s))
      .filter(
        (sp): sp is { success: true; data: StyleExemplarSceneType } =>
          sp.success && sp.data !== sceneType,
      )
      .map((sp) => sp.data)
      .filter((v, i, a) => a.indexOf(v) === i)
      .slice(0, 2);
    const moodTags = (Array.isArray(rec.moodTags) ? rec.moodTags : [])
      .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
      .map((t) => t.trim().slice(0, 24))
      .slice(0, 6);
    const title = (
      typeof rec.title === 'string' && rec.title.trim()
        ? rec.title.trim()
        : `${cand.chapterLabel}代表段`
    ).slice(0, 80);
    const score =
      typeof rec.score === 'number' && Number.isFinite(rec.score)
        ? Math.round(clamp(rec.score, 0, 100))
        : cand.bucketScores[sceneType];
    const item = makeExemplarItem(cand, derived, ratingScope, items.length, {
      sceneType,
      secondarySceneTypes,
      moodTags,
      title,
      score,
      pinned: rec.recommendedPinned === true,
    });
    if (!item) continue;
    used.add(cid);
    items.push(item);
  }

  const targetMin = Math.min(TARGET_MIN_COUNT, candidates.length);
  const pushFallback = (cand: ExemplarCandidate) => {
    const item = makeExemplarItem(cand, derived, ratingScope, items.length);
    if (!item) return;
    used.add(cand.candidateId);
    items.push(item);
  };
  for (const st of STYLE_EXEMPLAR_SCENE_TYPES) {
    if (items.length >= targetMin) break;
    if (items.some((it) => it.sceneType === st)) continue;
    const best = candidates
      .filter((c) => !used.has(c.candidateId))
      .sort((a, b) => b.bucketScores[st] - a.bucketScores[st])[0];
    if (best) pushFallback(best);
  }
  for (const cand of candidates
    .filter((c) => !used.has(c.candidateId))
    .sort((a, b) => b.bucketScores[b.bestSceneType] - a.bucketScores[a.bestSceneType])) {
    if (items.length >= targetMin) break;
    pushFallback(cand);
  }

  let pinnedCount = items.filter((it) => it.pinned).length;
  for (const it of items) {
    if (it.pinned && pinnedCount > 4) {
      it.pinned = false;
      pinnedCount -= 1;
    }
  }
  const desired = Math.min(4, Math.max(3, pinnedCount), items.length);
  const seenScenes = new Set(items.filter((i) => i.pinned).map((i) => i.sceneType));
  const ordered = [...items].sort((a, b) => b.score - a.score);
  for (const pass of [0, 1]) {
    for (const it of ordered) {
      if (pinnedCount >= desired) break;
      if (it.pinned || (pass === 0 && seenScenes.has(it.sceneType))) continue;
      it.pinned = true;
      seenScenes.add(it.sceneType);
      pinnedCount += 1;
    }
  }
  return items;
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
  readonly selectWithLlm?: (system: string, user: string) => Promise<string | null>;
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
  let llmRaw: string | null = null;
  if (input.selectWithLlm) {
    try {
      llmRaw = await input.selectWithLlm(
        DECON_EXEMPLAR_SELECT_SYSTEM_PROMPT,
        buildSelectionPrompt(candidates),
      );
    } catch {
      llmRaw = null;
    }
  }
  const ratingScope = resolveMaterialRatingScope(input.material);
  const exemplars = resolveSelectedExemplars(candidates, input.derived, llmRaw, ratingScope);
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
  extends Omit<ExtractStyleExemplarPackInput, 'selectWithLlm'> {
  readonly pass: string;
  readonly unit: string;
  readonly job: Parameters<typeof import('./deconRun').runDeconLlmCall>[0]['job'];
  readonly generate: Parameters<typeof import('./deconRun').runDeconLlmCall>[0]['generate'];
  readonly notify?: Parameters<typeof import('./deconRun').runDeconLlmCall>[0]['notify'];
  readonly nowIsoFn: () => string;
  readonly useLlm: boolean;
}

export async function pickStyleExemplarsWithLlm(
  input: PickStyleExemplarsWithLlmInput,
): Promise<{ pack?: DeconStyleExemplarPack; cappedMessage?: string }> {
  let cappedMessage: string | undefined;
  const selectWithLlm = async (system: string, user: string): Promise<string | null> => {
    const { capDeconUnit, runDeconLlmCall } = await import('./deconRun');
    const pickCall = await runDeconLlmCall({
      jobId: input.jobId,
      pass: input.pass,
      unit: input.unit,
      slot: 'writer-draft',
      system,
      user,
      maxTokens: EXEMPLAR_LLM_MAX_TOKENS,
      budget: input.job.budget,
      cost: input.job.cost,
      job: input.job,
      generate: input.generate,
      notify: input.notify,
      nowIso: input.nowIsoFn,
      label: '范段精选',
    });
    if (!pickCall.ok) {
      if (pickCall.kind === 'budget-capped') {
        capDeconUnit(input.jobId, input.pass, input.unit, pickCall.note, input.nowIsoFn());
        cappedMessage = pickCall.note;
      }
      return null;
    }
    return pickCall.text;
  };
  const pack =
    (await extractStyleExemplarPack({
      ...input,
      ...(input.useLlm ? { selectWithLlm } : {}),
    })) ?? undefined;
  return { pack, ...(cappedMessage ? { cappedMessage } : {}) };
}

export function buildStyleOnlyFallbackPayloadParts(
  materialName: string,
  materialId: string,
  statsText: string,
  avgSentence: number,
  dialogueRatio: number,
  pack: DeconStyleExemplarPack,
): { sections: Record<string, string>; excerptAnchor: DeconSpan; primaryLength: number } {
  const primary = pack.exemplars.find((e) => e.pinned && !e.excluded) ?? pack.exemplars[0]!;
  return {
    sections: {
      voice: `轻模式已提取 ${pack.exemplars.length} 段标志性原文范段（均句长 ${avgSentence.toFixed(1)} 字，对白占比 ${(dialogueRatio * 100).toFixed(1)}%），写章时直接以原文范段定调。`,
      stats: statsText,
      excerpt: ['```text', primary.excerptText, '```'].join('\n'),
      appendix: `来源：《${materialName}》（材料 ${materialId}）。本报告为本地拆书私用的节选级引用，不复制全文。`,
    },
    excerptAnchor: primary.sourceAnchor ?? {
      chapterIndex: 0,
      charStart: 0,
      charEnd: Math.min(primary.excerptText.length, 200),
      paraStart: 0,
      paraEnd: 1,
    },
    primaryLength: primary.excerptText.length,
  };
}
