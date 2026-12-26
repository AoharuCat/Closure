import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  doesEphemeralRevisionNoteApply,
  formatConditionalFeedbackPromptBlock,
  matchConditionalFeedbackRules,
  normalizeCreativePhilosophyArchetypes,
  normalizeFeedbackChapterKind,
  resolveEffectivePhilosophyLens,
  resolveEffectiveRatingTrack,
  resolveSceneEpisodeIds,
  resolveSceneLocationIds,
  type ChapterRuleOverrides,
  type ChapterSceneExecutionContract,
  type ConditionalFeedbackMatchContext,
  type ConditionalFeedbackRule,
  type ConditionalFeedbackScope,
  type CreativePhilosophy,
  type CreativePhilosophyArchetype,
  type EphemeralRevisionNote,
  type RevisionScope,
  type SceneGraph,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { isShowcaseSandboxPath } from '../runtime/drawVariants';

export interface CompiledConditionalFeedbackResult {
  readonly promptBlock: string;
  readonly matchedRules: readonly ConditionalFeedbackRule[];
  readonly ephemeralApplied: boolean;
  readonly allowAdult: boolean;
  readonly context: ConditionalFeedbackMatchContext;
}

export interface CompileConditionalFeedbackFromRunInput {
  readonly artifacts: Readonly<Record<string, unknown>>;
  readonly applyTo: ConditionalFeedbackScope;
  readonly projectPath?: string | null;
  readonly rulesConfig?: WritingRulesConfig | null;
  readonly chapterOverrides?: ChapterRuleOverrides;
  readonly allowAdult?: boolean;
  readonly chapterId?: string | null;
  readonly episodeId?: string | null;
  readonly includeEphemeralNote?: boolean;
  readonly maxMatchedRules?: number;
  readonly maxTotalChars?: number;
}
const asRec = (v: unknown) =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
const strOf = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
function pushTokens(target: Set<string>, raw: unknown): void {
  const direct = strOf(raw);
  if (direct) return void target.add(direct);
  if (!Array.isArray(raw)) return;
  for (const item of raw) {
    const s = strOf(item);
    if (s) target.add(s);
    const rec = asRec(item);
    for (const k of rec ? ['id', 'characterId', 'actorId', 'name', 'tag'] : []) {
      const val = strOf(rec![k]);
      if (val) target.add(val);
    }
  }
}

export function compileConditionalFeedbackBlock(
  rules: readonly ConditionalFeedbackRule[] | null | undefined,
  ephemeralNote: EphemeralRevisionNote | null | undefined,
  ctx: ConditionalFeedbackMatchContext,
  options?: { readonly includeEphemeralNote?: boolean },
): CompiledConditionalFeedbackResult {
  const allowAdult = ctx.allowAdult === true;
  const safeCtx: ConditionalFeedbackMatchContext = { ...ctx, allowAdult };
  const matchedRules = matchConditionalFeedbackRules(rules, safeCtx);
  const includeEphemeralNote = options?.includeEphemeralNote ?? ctx.applyTo === 'revise';
  const ephemeralApplied =
    includeEphemeralNote && doesEphemeralRevisionNoteApply(ephemeralNote, safeCtx.chapterId);
  const promptBlock = formatConditionalFeedbackPromptBlock({
    matchedRules,
    ephemeralNote,
    chapterId: safeCtx.chapterId,
    includeEphemeralNote,
    maxTotalChars: safeCtx.maxTotalChars,
  });
  return { promptBlock, matchedRules, ephemeralApplied, allowAdult, context: safeCtx };
}

export function compileConditionalFeedbackFromRun(
  input: CompileConditionalFeedbackFromRunInput,
): CompiledConditionalFeedbackResult {
  const a = input.artifacts;
  const bi = asRec(a['chapter_brief_input']);
  const brief = asRec(a['chapter_brief']);
  const epId = strOf(input.episodeId) ?? strOf(bi?.episodeId);
  const chapterId =
    strOf(input.chapterId) ??
    strOf(bi?.chapterId) ??
    strOf(asRec(a['draft.initial'])?.chapterId) ??
    strOf(brief?.chapterId) ??
    epId;
  const rawRec =
    asRec(input.rulesConfig) ??
    asRec(a['writing_rules'] ?? a['writing_rules_config'] ?? a['writingRules']);
  const rules = Array.isArray(rawRec?.conditionalFeedbackRules)
    ? (rawRec.conditionalFeedbackRules as ConditionalFeedbackRule[])
    : [];
  const ephemeralNote = asRec(rawRec?.ephemeralRevisionNote) as EphemeralRevisionNote | undefined;
  const dist =
    input.chapterOverrides?.distributionPolicy ?? asRec(a['chapter_distribution_policy']);
  const allowAdult =
    typeof input.allowAdult === 'boolean'
      ? input.allowAdult
      : resolveEffectiveRatingTrack({
          bookDistributionProfile: strOf(rawRec?.bookDistributionProfile),
          chapterDistributionMode: strOf(dist?.distributionMode),
        }).allowAdult;
  const chars = new Set<string>();
  const tags = new Set<string>();
  const lenses = new Set<string>();
  const contract = a['chapter_screenwriting_contract'] as ChapterSceneExecutionContract | undefined;
  const graph = a['scene_graph'] as SceneGraph | undefined;
  for (const s of [
    bi?.characterIds,
    brief?.characterIds,
    brief?.presentCharacters,
    brief?.characters,
    brief?.cast,
    asRec(asRec(a['cast_declaration'])?.declaration)?.present,
  ])
    pushTokens(chars, s);
  for (const s of [bi?.sceneTags, brief?.sceneTags, brief?.tags, a['genre_tags']])
    pushTokens(tags, s);
  pushTokens(lenses, bi?.philosophyLenses);
  for (const sc of contract?.scenes ?? []) {
    pushTokens(chars, sc.assetRefs);
    pushTokens(tags, resolveSceneLocationIds(sc, { locationCardIds: new Set() }));
    pushTokens(lenses, sc.craftBlueprint?.activePhilosophyLens);
  }
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
  const epNodes = epId
    ? nodes.filter(
        (n) =>
          resolveSceneEpisodeIds(n).includes(epId) ||
          asRec(n)?.episodeRef === epId ||
          n.id === epId,
      )
    : [];
  for (const n of epNodes.length ? epNodes : nodes) {
    const rec = asRec(n);
    pushTokens(chars, n.assetRefs);
    for (const t of [rec?.tags, rec?.sceneTags, rec?.mood]) pushTokens(tags, t);
    pushTokens(lenses, n.craftBlueprint?.activePhilosophyLens);
  }
  const bookPhil = asRec(asRec(a['creative_brief'])?.creative_philosophy) as CreativePhilosophy;
  const sceneLens = lenses.size
    ? normalizeCreativePhilosophyArchetypes([...lenses] as CreativePhilosophyArchetype[])
    : undefined;
  const lensOut = resolveEffectivePhilosophyLens({
    book: bookPhil,
    episodeBudget: contract?.episode,
    ...(sceneLens ? { scene: { activePhilosophyLens: sceneLens } } : {}),
  });
  pushTokens(lenses, lensOut.effectiveArchetypes);
  const rawKind = strOf(dist?.chapterKind) ?? strOf(bi?.chapterKind) ?? strOf(brief?.chapterKind);
  return compileConditionalFeedbackBlock(
    rules,
    ephemeralNote,
    {
      applyTo: input.applyTo,
      allowAdult,
      chapterId,
      characterIds: [...chars],
      sceneTags: [...tags],
      philosophyLenses: [...lenses],
      chapterKind: normalizeFeedbackChapterKind(rawKind),
      maxMatchedRules: input.maxMatchedRules,
      maxTotalChars: input.maxTotalChars,
    },
    { includeEphemeralNote: input.includeEphemeralNote },
  );
}

const noteApplies = (raw: unknown, id?: string | null) =>
  doesEphemeralRevisionNoteApply(asRec(raw) as EphemeralRevisionNote | undefined, id);

export function clearConsumedEphemeralRevisionNoteSync(input: {
  projectPath?: string | null;
  artifacts?: Record<string, unknown>;
  chapterId?: string | null;
}): boolean {
  const { projectPath, artifacts, chapterId } = input;
  if (projectPath && isShowcaseSandboxPath(projectPath)) return false;
  let cleared = false;
  for (const k of ['writing_rules', 'writing_rules_config', 'writingRules'] as const) {
    const rec = asRec(artifacts?.[k]);
    if (!rec || !noteApplies(rec.ephemeralRevisionNote, chapterId)) continue;
    const clone = { ...rec };
    delete clone.ephemeralRevisionNote;
    artifacts![k] = clone;
    cleared = true;
  }
  const rulesPath = projectPath?.trim() ? resolve(projectPath, 'settings/writing-rules.json') : '';
  if (!rulesPath || !existsSync(rulesPath)) return cleared;
  try {
    const raw = JSON.parse(readFileSync(rulesPath, 'utf-8')) as Record<string, unknown>;
    if (!noteApplies(raw?.ephemeralRevisionNote, chapterId)) return cleared;
    delete raw.ephemeralRevisionNote;
    atomicWriteFileSync(rulesPath, `${JSON.stringify(raw, null, 2)}\n`, 'utf-8');
    return true;
  } catch {
    return cleared;
  }
}

export {
  settleConditionalFeedbackTtlAfterChapterSync,
  type SettleConditionalFeedbackTtlInput,
  type SettleConditionalFeedbackTtlResult,
} from './conditionalFeedbackTtlSettlement';

export const resolveWholeChapterReshapeDirective = (scope?: RevisionScope | null): string =>
  scope === 'whole_chapter_reshape'
    ? '【受护栏整章重塑档位（whole_chapter_reshape）】\n- 允许重排全章场景节奏、段落切分、叙事张力梯度与修辞结构，适度放宽局部字数与段落改写比例限制。\n- 绝对硬红线（零放宽）：已确立事实、时间线顺序、P0 角色认知隔离边界、全龄/成人分级双轨边界与作者显式 hard 锁定项必须 100% 守恒，严禁吃书、剧透未知信息或越级突破尺度上限。'
    : '';
