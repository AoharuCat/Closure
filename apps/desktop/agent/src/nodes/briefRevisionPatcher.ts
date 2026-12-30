import {
  detectConservativeRatingScope,
  type BriefCharacterProgression,
  type BriefPlotPoint,
  type ChapterBrief,
} from '@closure/shared-contracts';
import { chapterBriefSchema } from '@closure/shared-contracts/agent-tools';
import { logger } from '../logger';
import type { DualTrackBlockedIds } from '../runtime/dualTrackCreativeSanitizer';
import { formatCompactPromptKv } from '../utils/compactPromptKv';
import {
  AUTHOR_ADJUDICATION_RESOLUTIONS_KEY,
  buildFindingSignature,
  collectEffectiveRecompileHints,
  filterPlanReviewForRecompile,
  mergeAuthorAdjudicationResolutions,
  parsePlanRevisionFeedback,
  type AuthorAdjudicationResolution,
  type ParsedPlanRevisionFeedback,
  type RecompileHint,
} from './briefRevisionFeedback';
import { enforceRequiredClauses, normalizeLlmBriefPatch } from './briefPatchNormalizer';
import { extractJson } from './extract-json';
import { isAbortError, type LlmNodeDeps } from './llm-node';

const isRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);

const MUTABLE_BRIEF_KEYS = [
  'goal',
  'ending',
  'opening',
  'nextHook',
  'pacing',
  'readerKnows',
  'protagonistKnows',
  'mustHide',
  'hintOnly',
  'doNotWrite',
  'plotPoints',
  'characterProgressions',
  'promiseTasks',
  'openDecisions',
  'manipulationDirectives',
] as const;

const FATAL_AUTHORITY_ERROR_RE =
  /native-chapter-source-changed|PiAdmissionAuthorityError|native-chapter-operation:|turn-parent-cancelled|turn-original-request-cancelled|native-session-parent-cancel|run-budget-|native-model-budget-/i;

function isFatalControlOrAuthorityError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted || isAbortError(err)) return true;
  if (!err || typeof err !== 'object') return false;
  const rec = err as { name?: unknown; message?: unknown };
  if (rec.name === 'AbortError' || rec.name === 'PiAdmissionAuthorityError') return true;
  return typeof rec.message === 'string' && FATAL_AUTHORITY_ERROR_RE.test(rec.message);
}

function violatesDualTrackPatch(
  value: unknown,
  allowAdult: boolean,
  blocked?: Partial<DualTrackBlockedIds>,
): boolean {
  if (allowAdult) return false;
  const serialized = JSON.stringify(value);
  if (detectConservativeRatingScope({ text: serialized }) === 'adult_only') return true;
  for (const idSet of [
    blocked?.blockedEntityIds,
    blocked?.blockedEpisodeIds,
    blocked?.blockedSceneIds,
  ]) {
    if (!idSet?.size) continue;
    for (const id of idSet) {
      if (id && serialized.includes(id)) return true;
    }
  }
  return false;
}

function validateAndMergeLlmPatch(
  baseBrief: ChapterBrief,
  rawPatch: Record<string, unknown>,
  guards: {
    allowAdult: boolean;
    dualTrackBlocked?: Partial<DualTrackBlockedIds>;
    mandatoryMustHideItems?: readonly string[];
    lockedDoNotWriteItems?: readonly string[];
  },
): ChapterBrief | null {
  const normalizedPatch = normalizeLlmBriefPatch(rawPatch);
  const merged: Record<string, unknown> = { ...baseBrief };
  let appliedAny = false;
  for (const key of MUTABLE_BRIEF_KEYS) {
    if (
      !Object.prototype.hasOwnProperty.call(normalizedPatch, key) ||
      normalizedPatch[key] === undefined
    ) {
      continue;
    }
    let nextVal = normalizedPatch[key];
    if (violatesDualTrackPatch(nextVal, guards.allowAdult, guards.dualTrackBlocked)) {
      logger.warn(
        { field: key },
        'brief-revision-patcher: rejected dual-track violating patch field',
      );
      continue;
    }
    if (key === 'plotPoints') {
      if (!Array.isArray(nextVal)) continue;
      const origPoints = baseBrief.plotPoints ?? [];
      if (origPoints.length > 0) {
        if (nextVal.length !== origPoints.length) continue;
        const origIds = new Set(origPoints.map((p) => p.sceneId));
        const nextIds = nextVal.map((p) =>
          isRecord(p) && typeof p.sceneId === 'string' ? p.sceneId : null,
        );
        if (nextIds.some((id) => id === null)) continue;
        const nextIdSet = new Set(nextIds as string[]);
        if (nextIdSet.size !== origIds.size || ![...origIds].every((id) => nextIdSet.has(id))) {
          continue;
        }
      }
    }
    if (key === 'mustHide') {
      const checked = enforceRequiredClauses(nextVal, guards.mandatoryMustHideItems);
      if (!checked.ok) {
        logger.warn('brief-revision-patcher: rejected non-string mustHide patch');
        continue;
      }
      if (checked.reappended) {
        logger.info('brief-revision-patcher: re-appended mandatory isolation items to mustHide');
      }
      nextVal = checked.value;
    }
    if (key === 'doNotWrite') {
      const checked = enforceRequiredClauses(nextVal, guards.lockedDoNotWriteItems);
      if (!checked.ok) {
        logger.warn('brief-revision-patcher: rejected non-string doNotWrite patch');
        continue;
      }
      if (checked.reappended) {
        logger.info('brief-revision-patcher: re-appended locked system clauses to doNotWrite');
      }
      nextVal = checked.value;
    }
    merged[key] = nextVal;
    appliedAny = true;
  }
  if (!appliedAny) return null;
  const parsed = chapterBriefSchema.safeParse(merged);
  if (!parsed.success) {
    logger.warn(
      { issues: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') },
      'brief-revision-patcher: LLM patch rejected by chapterBriefSchema',
    );
    return null;
  }
  return parsed.data;
}

const scrubTerms = (text: string, terms: readonly string[], replacement: string): string =>
  terms.reduce(
    (acc, term) => (term && acc.includes(term) ? acc.split(term).join(replacement) : acc),
    text,
  );

function applyDeterministicBriefPatch(
  baseBrief: ChapterBrief,
  items: ReadonlyArray<{ dimension?: string; grounding?: string; note: string }>,
  supplement: string | undefined,
  guards: { allowAdult: boolean; dualTrackBlocked?: Partial<DualTrackBlockedIds> },
): { brief: ChapterBrief; mutated: boolean } {
  let mutated = false;
  const nextPlotPoints: BriefPlotPoint[] | undefined = baseBrief.plotPoints?.map((p) =>
    structuredClone(p),
  );
  const nextProgressions: BriefCharacterProgression[] | undefined =
    baseBrief.characterProgressions?.map((p) => ({ ...p }));
  let nextDoNotWrite = baseBrief.doNotWrite;

  for (const item of items) {
    const g = item.grounding ?? '';
    const quoted = Array.from(
      new Set(
        [...item.note.matchAll(/[「『"“]([^」』"”]{2,40})[」』"”]/g)]
          .map((m) => m[1]?.trim())
          .filter((s): s is string => Boolean(s)),
      ),
    );
    const rawRepl =
      /(?:改为|修改为|替换为|改写为|调整为)\s*[「『"“]?([^」』"”。；;\n]{2,80})[」』"”]?/
        .exec(item.note)?.[1]
        ?.trim();
    if (rawRepl && violatesDualTrackPatch(rawRepl, guards.allowAdult, guards.dualTrackBlocked)) {
      logger.warn(
        'brief-revision-patcher: rejected dual-track violating deterministic replacement',
      );
      continue;
    }
    const repl = rawRepl;

    const ppIdx = /plotPoints\[(\d+)\]/i.exec(g)?.[1];
    const ppTarget =
      ppIdx !== undefined && nextPlotPoints ? nextPlotPoints[Number(ppIdx)] : undefined;
    if (ppTarget) {
      const lg = g.toLowerCase();
      const hook = ppTarget.craftBlueprint?.infoGapHook;
      if (lg.includes('infogaphook') && hook) {
        const field: 'readerKnows' | 'characterBlinds' | 'dramaticIrony' = lg.includes(
          'characterblinds',
        )
          ? 'characterBlinds'
          : lg.includes('dramaticirony')
            ? 'dramaticIrony'
            : 'readerKnows';
        const cur = hook[field];
        if (typeof cur === 'string') {
          const next =
            quoted.length > 0
              ? scrubTerms(cur, quoted, repl ?? '待后续揭示的表层异常')
              : (repl ?? '');
          if (next !== cur) {
            hook[field] = next || undefined;
            mutated = true;
          }
        }
      } else if (typeof ppTarget.summary === 'string' && quoted.length > 0) {
        const next = scrubTerms(ppTarget.summary, quoted, repl ?? '（按审阅意见收束细节）');
        if (next !== ppTarget.summary) {
          ppTarget.summary = next;
          mutated = true;
        }
      }
    }

    const cpIdx = /characterProgressions\[(\d+)\]/i.exec(g)?.[1];
    const cpTarget =
      cpIdx !== undefined && nextProgressions ? nextProgressions[Number(cpIdx)] : undefined;
    if (cpTarget) {
      if (g.toLowerCase().includes('turningpoint') && cpTarget.turningPoint) {
        if (repl) cpTarget.turningPoint = repl;
        else delete cpTarget.turningPoint;
        mutated = true;
      } else if (typeof cpTarget.to === 'string') {
        const next =
          quoted.length > 0
            ? scrubTerms(cpTarget.to, quoted, repl ?? '保持当前状态（冲突动作已按审阅意见移除）')
            : (repl ?? cpTarget.to);
        if (next !== cpTarget.to) {
          cpTarget.to = next;
          mutated = true;
        }
      }
    }
  }

  if (supplement?.trim()) {
    if (violatesDualTrackPatch(supplement, guards.allowAdult, guards.dualTrackBlocked)) {
      logger.warn('brief-revision-patcher: rejected dual-track violating deterministic supplement');
    } else {
      const directive = `[作者重编指示] ${supplement.trim()}`;
      if (!nextDoNotWrite?.includes(directive)) {
        nextDoNotWrite = nextDoNotWrite ? `${nextDoNotWrite}；${directive}` : directive;
        mutated = true;
      }
    }
  }
  if (!mutated) return { brief: baseBrief, mutated: false };
  if (
    violatesDualTrackPatch(
      { nextPlotPoints, nextProgressions, nextDoNotWrite },
      guards.allowAdult,
      guards.dualTrackBlocked,
    )
  ) {
    logger.warn('brief-revision-patcher: rejected dual-track violating deterministic brief patch');
    return { brief: baseBrief, mutated: false };
  }
  const parsed = chapterBriefSchema.safeParse({
    ...baseBrief,
    ...(nextPlotPoints ? { plotPoints: nextPlotPoints } : {}),
    ...(nextProgressions ? { characterProgressions: nextProgressions } : {}),
    ...(nextDoNotWrite !== undefined ? { doNotWrite: nextDoNotWrite } : {}),
  });
  return parsed.success
    ? { brief: parsed.data, mutated: true }
    : { brief: baseBrief, mutated: false };
}

/**
 * Executes a bounded 0-tool single-round LLM revision pass (with deterministic fallback)
 * to genuinely mutate conflicting `ChapterBrief` fields when author revision feedback or
 * unresolved recompile hints are present.
 */
async function applyBriefRevisionPatch(input: {
  brief: ChapterBrief;
  parsedFeedback: ParsedPlanRevisionFeedback;
  recompileHints: readonly RecompileHint[];
  resolutions: readonly AuthorAdjudicationResolution[];
  llmDeps?: LlmNodeDeps;
  allowAdult: boolean;
  dualTrackBlocked?: Partial<DualTrackBlockedIds>;
  mandatoryMustHideItems?: readonly string[];
  lockedDoNotWriteItems?: readonly string[];
}): Promise<{ brief: ChapterBrief; appliedBy: 'llm' | 'deterministic' | 'none' }> {
  const {
    brief,
    parsedFeedback,
    recompileHints,
    resolutions,
    llmDeps,
    allowAdult,
    dualTrackBlocked,
    mandatoryMustHideItems,
    lockedDoNotWriteItems,
  } = input;
  const targets: Array<{ dimension?: string; grounding?: string; note: string }> =
    parsedFeedback.reviseItems.map(({ dimension, grounding, note }) => ({
      ...(dimension ? { dimension } : {}),
      ...(grounding ? { grounding } : {}),
      note,
    }));
  const seen = new Set(parsedFeedback.reviseItems.map((i) => i.signature));
  for (const h of recompileHints) {
    const sig = buildFindingSignature(h.dimension, h.grounding, h.note);
    if (!seen.has(sig)) {
      seen.add(sig);
      targets.push(h);
    }
  }
  if (targets.length === 0 && !parsedFeedback.supplement?.trim()) {
    return { brief, appliedBy: 'none' };
  }

  if (typeof llmDeps?.generate === 'function') {
    try {
      const mutableSlice: Record<string, unknown> = {};
      for (const k of MUTABLE_BRIEF_KEYS) {
        if (brief[k] !== undefined) mutableSlice[k] = brief[k];
      }
      const system =
        '角色：写章任务卡精准修订器（零工具单轮结构化修补，只输出纯 JSON 对象）。\n' +
        '任务：按作者勾选的修订意见、补充说明与规划审核硬问题，直接修改 ChapterBrief 中冲突字段（plotPoints/craftBlueprint.infoGapHook/characterProgressions/mustHide/hintOnly/doNotWrite/readerKnows/protagonistKnows/goal/ending/promiseTasks/openDecisions），真正消除冲突，严禁原样照抄冲突原文。\n' +
        '字段类型硬约束：goal/ending/opening/nextHook/pacing/readerKnows/protagonistKnows/mustHide/hintOnly/doNotWrite 以及 plotPoints[*].{title,summary,continuity}、craftBlueprint.{goal,obstacle,tacticShift,relationAdvanceCapNote,infoGapHook.*,scenario3x3.*,staging.*,cadenceAndAnchors.*} 均为**单字符串**（多条要点请用中文分号「；」合并为一个字符串，严禁输出字符串数组）；plotPoints/characterProgressions/promiseTasks/openDecisions/manipulationDirectives 为对象数组；manipulationDirectives[*].mode 仅限枚举 protagonist_advantage|reveal_first|sustain_unknown|method_foreseen|omniscient_coincidence|subjective_mislead（严禁自造别名），manipulationDirectives[*].actions 仅限非空数组且元素只取 plant|withhold|release|dramatic_irony。\n' +
        '安全硬约束：1) 仅输出需修改字段的纯 JSON 对象（plotPoints 必须保留原有 sceneId 不可删空）；2) 严禁修改作者已勾选「保留」的条款；3) 全龄轨严禁引入成人或敏感实体。';
      const user = [
        `[评级轨道] ${allowAdult ? 'adult_allowed' : 'all_ages_strict'}`,
        `[待修改的规划问题与作者修订决策]\n${formatCompactPromptKv(targets)}`,
        ...(parsedFeedback.supplement?.trim()
          ? [`[作者补充修订指示]\n${parsedFeedback.supplement.trim()}`]
          : []),
        ...(resolutions.length > 0
          ? [
              `[作者已拍板保留/忽略条款（严禁反向修改）]\n${formatCompactPromptKv(
                resolutions.map(({ decision, dimension, grounding, note }) => ({
                  decision,
                  dimension,
                  grounding,
                  note,
                })),
              )}`,
            ]
          : []),
        `[当前任务卡可修订字段]\n${formatCompactPromptKv(mutableSlice)}`,
        '请仅输出需变更字段的纯 JSON 对象。',
      ].join('\n\n');
      const res = await llmDeps.generate(
        [{ id: 'brief-revision-patch-user', role: 'user', content: user, createdAt: Date.now() }],
        system,
        [],
        llmDeps.signal ?? new AbortController().signal,
        {
          ...(llmDeps.modelRef ? { modelRef: llmDeps.modelRef } : {}),
          ...(llmDeps.thinking ? { thinking: llmDeps.thinking } : {}),
          ...(llmDeps.fallbacks?.length ? { fallbacks: llmDeps.fallbacks } : {}),
          ...(llmDeps.taskType ? { taskType: llmDeps.taskType } : {}),
        },
      );
      const parsedJson = JSON.parse(extractJson(res.content)) as unknown;
      if (isRecord(parsedJson)) {
        const merged = validateAndMergeLlmPatch(brief, parsedJson, {
          allowAdult,
          dualTrackBlocked,
          mandatoryMustHideItems,
          lockedDoNotWriteItems,
        });
        if (merged) return { brief: merged, appliedBy: 'llm' };
      }
      logger.warn(
        'brief-revision-patcher: LLM returned no valid patch fields; falling back to deterministic cleanup',
      );
    } catch (err) {
      if (isFatalControlOrAuthorityError(err, llmDeps.signal)) throw err;
      logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'brief-revision-patcher: single-round LLM revision failed; falling back to deterministic cleanup',
      );
    }
  }
  const det = applyDeterministicBriefPatch(brief, targets, parsedFeedback.supplement, {
    allowAdult,
    dualTrackBlocked,
  });
  return { brief: det.brief, appliedBy: det.mutated ? 'deterministic' : 'none' };
}

export interface PreparedBriefRevisionContext {
  rawPlanReview: unknown;
  parsedRevisionFeedback: ParsedPlanRevisionFeedback;
  authorResolutions: AuthorAdjudicationResolution[];
  effectivePlanReview: unknown;
  recompileHints: RecompileHint[];
}

export function prepareBriefRevisionContext(
  artifacts: Record<string, unknown>,
): PreparedBriefRevisionContext {
  const rawPlanReview = artifacts['plan_review'];
  const parsedRevisionFeedback = parsePlanRevisionFeedback(
    artifacts['revision_feedback'],
    rawPlanReview,
  );
  const authorResolutions = mergeAuthorAdjudicationResolutions(
    artifacts[AUTHOR_ADJUDICATION_RESOLUTIONS_KEY],
    parsedRevisionFeedback,
  );
  return {
    rawPlanReview,
    parsedRevisionFeedback,
    authorResolutions,
    effectivePlanReview: filterPlanReviewForRecompile(rawPlanReview, authorResolutions),
    recompileHints: collectEffectiveRecompileHints(rawPlanReview, authorResolutions),
  };
}

export async function validateAndPatchCompiledBrief(input: {
  chapterBrief: ChapterBrief;
  revisionCtx: PreparedBriefRevisionContext;
  artifacts: Record<string, unknown>;
  llmDeps?: LlmNodeDeps;
  allowAdult: boolean;
  dualTrackBlocked?: Partial<DualTrackBlockedIds>;
  mandatoryMustHideItems?: readonly string[];
  lockedDoNotWriteItems?: readonly string[];
}): Promise<
  { ok: true; data: ChapterBrief; commitArtifacts: () => void } | { ok: false; message: string }
> {
  const initialParsed = chapterBriefSchema.safeParse(input.chapterBrief);
  if (!initialParsed.success) {
    return {
      ok: false,
      message: initialParsed.error.issues
        .map((i) => `${i.path.join('.')}: ${i.message}`)
        .join('; '),
    };
  }
  const revisionPatch = await applyBriefRevisionPatch({
    brief: initialParsed.data,
    parsedFeedback: input.revisionCtx.parsedRevisionFeedback,
    recompileHints: input.revisionCtx.recompileHints,
    resolutions: input.revisionCtx.authorResolutions,
    llmDeps: input.llmDeps,
    allowAdult: input.allowAdult,
    dualTrackBlocked: input.dualTrackBlocked,
    mandatoryMustHideItems: input.mandatoryMustHideItems,
    lockedDoNotWriteItems: input.lockedDoNotWriteItems,
  });
  const finalParsed = chapterBriefSchema.safeParse(revisionPatch.brief);
  if (!finalParsed.success) {
    return {
      ok: false,
      message: finalParsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    };
  }
  const commitArtifacts = () => {
    if (input.revisionCtx.authorResolutions.length > 0) {
      input.artifacts[AUTHOR_ADJUDICATION_RESOLUTIONS_KEY] = input.revisionCtx.authorResolutions;
    }
    if (input.revisionCtx.parsedRevisionFeedback.hasAuthorFeedback) {
      delete input.artifacts['revision_feedback'];
      delete input.artifacts['plan_review'];
    } else if (
      isRecord(input.revisionCtx.rawPlanReview) &&
      input.revisionCtx.rawPlanReview.verdict === 'escalate'
    ) {
      delete input.artifacts['plan_review'];
    }
  };
  return { ok: true, data: finalParsed.data, commitArtifacts };
}
