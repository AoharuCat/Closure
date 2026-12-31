import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import {
  applyAssetCardActionsWithGuard,
  applyInfoReleaseActions,
  assertScenePlanStateUnchanged,
  createDefaultWritingRulesConfig,
  creativeBriefSchema,
  creativePreferencesSchema,
  detectConservativeRatingScope,
  growthCurveSchema,
  inferCreativePhilosophyCandidates,
  infoReleaseMapSchema,
  mergeSceneCraftBlueprint,
  outlineV2Schema,
  projectDocumentSchema,
  readGrowthCurves,
  readGrowthCurveSkipCount,
  sceneGraphSchema,
  sceneNodeSchema,
  screenwritingBlueprintCommitInputSchema,
  storyDecisionSchema,
  writingRulesConfigSchema,
  type AssetCardMutationActor,
  type CreativeFieldKey,
  type CreativePhilosophyDetectionCandidate,
  type GrowthCurve,
  type HindsightRetainResult,
  type InfoReleaseEntry,
  type ProseScaleCalibration,
  type SceneNode,
  type ScreenwritingBlueprintCommitInput,
} from '@closure/shared-contracts';
import { registerSelfWrite } from '../../fs/projectWatcher';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { retainHindsightMemory } from '@closure/storage-engine/runtime/hindsight';
import { loadProject, readProjectDocumentReadOnly, saveProject } from '../../sync';
import {
  assertNotShowcaseSandboxWrite,
  isShowcaseSandboxReadonlyError,
  isShowcaseSandboxTarget,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { notifyUI } from '@closure/shell-core/core/toolNotify';
import {
  checkCreativeFieldWriteAllowedForTrack,
  valueContainsAdultSignal,
} from './creativeFieldDualTrackGuard';
import {
  buildScreenwritingBlueprintErrorResponse,
  buildScreenwritingBlueprintToolResponse,
  runWithNativeProjectDocumentReceipt,
} from './nativeProjectDocumentReceipt';
import type { ToolHandler } from './types';

type ProjectDocument = ReturnType<typeof projectDocumentSchema.parse>;

export interface BlockedCharacterBoneMutation {
  readonly characterId: string;
  readonly reason: string;
  readonly blockedPaths?: readonly string[];
}

export interface ScreenwritingBlueprintCommitOptions {
  readonly readContext?: unknown;
  readonly allowAdultOverride?: boolean;
  readonly actor?: AssetCardMutationActor;
  readonly now?: string;
  readonly globalHindsightDbPath?: string;
  readonly retainHindsight?: typeof retainHindsightMemory;
  readonly saveProjectFn?: typeof saveProject;
  readonly assertScenePlanUnchangedFn?: typeof assertScenePlanStateUnchanged;
}

export interface ScreenwritingBlueprintCommitResult {
  readonly ok: boolean;
  readonly reason?: string;
  readonly message: string;
  readonly projectSaved: boolean;
  readonly saveCallCount: number;
  readonly updatedFields: readonly string[];
  readonly upsertedSceneIds: readonly string[];
  readonly mirroredInfoReleaseIds: readonly string[];
  readonly updatedEpisodeSceneRefs: Readonly<Record<string, readonly string[]>>;
  readonly blockedCharacterBones: readonly BlockedCharacterBoneMutation[];
  readonly sceneGraphLockedBlocked?: boolean;
  readonly warnings: readonly string[];
  readonly decisionId?: string;
  readonly writingRulesUpdated: boolean;
  readonly retainedPreferences: readonly HindsightRetainResult[];
  readonly detectedPhilosophyCandidates?: readonly CreativePhilosophyDetectionCandidate[];
  readonly nativeChapterSourceMutation?: unknown;
}

function failCommit(reason: string, message: string): ScreenwritingBlueprintCommitResult {
  return {
    ok: false,
    reason,
    message,
    projectSaved: false,
    saveCallCount: 0,
    updatedFields: [],
    upsertedSceneIds: [],
    mirroredInfoReleaseIds: [],
    updatedEpisodeSceneRefs: {},
    blockedCharacterBones: [],
    warnings: [],
    writingRulesUpdated: false,
    retainedPreferences: [],
  };
}

function cleanStr(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function readGrowthCurvesLenient(raw: unknown): { curves: GrowthCurve[]; droppedCount: number } {
  if (raw == null) return { curves: [], droppedCount: 0 };
  let droppedCount = readGrowthCurveSkipCount(raw);
  const curves: GrowthCurve[] = [];
  for (const item of readGrowthCurves(raw) ?? []) {
    const parsed = growthCurveSchema.safeParse(item);
    if (parsed.success) curves.push(parsed.data);
    else droppedCount += 1;
  }
  return { curves, droppedCount };
}

function pickDefined<T extends Record<string, unknown>>(
  src: T,
  keys: readonly (keyof T)[],
): Partial<T> {
  const out: Partial<T> = {};
  for (const k of keys) if (src[k] !== undefined) out[k] = src[k];
  return out;
}

function collectTargetIds(input: ScreenwritingBlueprintCommitInput): string[] {
  return [
    ...(input.characterBones ?? []).map((b) => b.characterId),
    input.boxScript?.phaseId,
    input.boxScript?.unitId,
    ...(input.boxScript?.episodeUpdates ?? []).map((e) => e.episodeId),
    ...(input.scenes ?? []).flatMap((s) => [s.id, s.episodeId]),
    input.decision?.id,
    input.decision?.relatedEpisodeId,
    ...(input.craftPreferences ?? []).flatMap((p) => [p.chapterId, ...(p.entityRefs ?? [])]),
  ].filter((id): id is string => Boolean(id));
}

function readAtlasKnownLocationIds(projectPath: string): Set<string> | null {
  const atlasPath = path.join(projectPath, 'maps', 'atlas.json');
  if (!existsSync(atlasPath)) return null;
  try {
    const raw = JSON.parse(readFileSync(atlasPath, 'utf8')) as Record<string, unknown>;
    const doms = (Array.isArray(raw.domains) ? raw.domains : []).map(asRecord);
    const items = [
      raw.objects,
      raw.locations,
      raw.maps,
      ...doms.flatMap((d) => [d.objects, d.maps]),
    ].flatMap((a) => (Array.isArray(a) ? a : []).map(asRecord));
    const vals = items.flatMap((r) => [r.id, r.objectId, r.locationId, r.mapId]);
    return new Set(vals.map(cleanStr).filter((s): s is string => Boolean(s)));
  } catch {
    return null;
  }
}

function persistProseScaleCalibrationUnlocked(
  projectPath: string,
  calibration: ProseScaleCalibration,
  nowIso: string,
): void {
  const settingsDir = path.join(projectPath, 'settings');
  const rulesPath = path.join(settingsDir, 'writing-rules.json');
  let base: Record<string, unknown> = {};
  if (existsSync(rulesPath)) {
    try {
      const parsed = JSON.parse(readFileSync(rulesPath, 'utf8'));
      base = asRecord(parsed);
    } catch {
      base = {};
    }
  }
  const existingCal = asRecord(base.proseScaleCalibration);
  const merged = writingRulesConfigSchema.parse({
    ...createDefaultWritingRulesConfig(),
    ...base,
    proseScaleCalibration: {
      ...existingCal,
      ...calibration,
      ...(calibration.targetProjection || existingCal.targetProjection
        ? {
            targetProjection: {
              ...asRecord(existingCal.targetProjection),
              ...(calibration.targetProjection ?? {}),
            },
          }
        : {}),
    },
    updatedAt: nowIso,
  });
  if (!existsSync(settingsDir)) mkdirSync(settingsDir, { recursive: true });
  registerSelfWrite(rulesPath);
  atomicWriteFileSync(rulesPath, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
}

function bumpFieldMetadata(
  doc: ProjectDocument,
  fields: ReadonlySet<CreativeFieldKey>,
  nowIso: string,
): void {
  if (fields.size === 0) return;
  const metaMap = { ...(doc.field_metadata ?? {}) };
  for (const key of fields) {
    const prev = metaMap[key];
    metaMap[key] = {
      version: (prev?.version ?? 0) + 1,
      source: 'agent',
      locked: prev?.locked ?? false,
      dependsOn: prev?.dependsOn ?? [],
      stale: false,
      lastSyncedAt: nowIso,
    };
  }
  doc.field_metadata = metaMap;
}

/** 1-Call Atomic Screenwriting Blueprint Commit Handler (Fail-Closed on 00000 sandbox & R18 dual-track). */
export async function handleScreenwritingBlueprintCommit(
  projectPath: string,
  rawInput: unknown,
  options: ScreenwritingBlueprintCommitOptions = {},
): Promise<ScreenwritingBlueprintCommitResult> {
  assertNotShowcaseSandboxWrite(projectPath);

  const parsed = screenwritingBlueprintCommitInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return failCommit(
      'invalid-input',
      `编剧蓝图提交参数无效（${issue?.path.join('.') || 'root'}：${issue?.message ?? 'schema error'}）。`,
    );
  }

  const input = parsed.data;
  const nowIso = options.now ?? new Date().toISOString();
  const actor: AssetCardMutationActor = options.actor ?? 'agent_tool';
  const saveFn = options.saveProjectFn ?? saveProject;
  const retainFn = options.retainHindsight ?? retainHindsightMemory;
  const assertScenePlanFn = options.assertScenePlanUnchangedFn ?? assertScenePlanStateUnchanged;

  return withProjectLock(projectPath, async () => {
    const currentDoc = loadProject(projectPath);
    if (!currentDoc) {
      return failCommit(
        'project-doc-unavailable',
        '无法读取项目设定文件（project.yaml），已拒绝原子蓝图提交。',
      );
    }

    const trackGuard = checkCreativeFieldWriteAllowedForTrack({
      projectDir: projectPath,
      doc: currentDoc as unknown as Record<string, unknown>,
      payload: input,
      readContext: options.readContext,
      targetIds: collectTargetIds(input),
      allowAdultOverride: options.allowAdultOverride,
      checkPayloadReferencedIds: true,
      fieldLabel: 'screenwriting_blueprint_commit',
    });

    const resolvedPreferences = (input.craftPreferences ?? []).map((pref) => {
      const text = [pref.content, pref.positiveReplacement ?? ''].filter(Boolean).join('\n');
      const adult =
        pref.ratingScope === 'adult_only' ||
        detectConservativeRatingScope({ text }) === 'adult_only' ||
        valueContainsAdultSignal(text, trackGuard.scope.adultCustomCategoryIds);
      return {
        pref,
        effectiveRatingScope: (adult ? 'adult_only' : 'general') as 'general' | 'adult_only',
      };
    });
    if (
      !trackGuard.allowed ||
      (!trackGuard.allowAdult &&
        resolvedPreferences.some((r) => r.effectiveRatingScope === 'adult_only'))
    )
      return failCommit(
        trackGuard.reason ?? 'dual-track-isolated',
        trackGuard.message ??
          'screenwriting_blueprint_commit 被双轨安全策略拒绝：全龄/公开轨禁止写入成人向/R18内容或偏好。',
      );
    if (
      resolvedPreferences.some(
        (r) => r.effectiveRatingScope === 'adult_only' && r.pref.scope === 'global',
      )
    )
      return failCommit(
        'adult-only-global-forbidden',
        'screenwriting_blueprint_commit 被双轨安全策略拒绝：含成人向/R18标记或正文的偏好禁止写入跨书全局库（scope=global）。',
      );

    const nextDoc: ProjectDocument = structuredClone(currentDoc);
    const touchedFields = new Set<CreativeFieldKey>();
    const updatedFields: string[] = [];
    const upsertedSceneIds: string[] = [];
    const mirroredInfoReleaseIds: string[] = [];
    const updatedEpisodeSceneRefs: Record<string, string[]> = {};
    const blockedCharacterBones: BlockedCharacterBoneMutation[] = [];
    const warnings: string[] = [];
    let sceneGraphLockedBlocked = false;
    let assetCardsChanged = false;
    let decisionId: string | undefined;
    let writingRulesUpdated = false;
    let pendingProseScaleCalibration: ProseScaleCalibration | undefined;
    let detectedPhilosophyCandidates: CreativePhilosophyDetectionCandidate[] | undefined;
    let docDirty = false;
    let rescuedGrowthDropped = 0;
    if (nextDoc.growth_curve === undefined && typeof readProjectDocumentReadOnly === 'function') {
      try {
        let rawGrowth: unknown;
        readProjectDocumentReadOnly(projectPath, (raw) => {
          rawGrowth = raw.growth_curve;
        });
        if (rawGrowth !== undefined) {
          const rescued = readGrowthCurvesLenient(rawGrowth);
          rescuedGrowthDropped = rescued.droppedCount;
          if (rescued.curves.length > 0) nextDoc.growth_curve = rescued.curves;
        }
      } catch {
        // Proceed with in-memory document state if raw fallback fails.
      }
    }
    const markTouched = (field: CreativeFieldKey, label: string = field) => {
      touchedFields.add(field);
      if (!updatedFields.includes(label)) updatedFields.push(label);
      docDirty = true;
    };

    // 1. Conception (creative_brief + creative_preferences + proseScaleCalibration)
    if (input.conception) {
      const c = input.conception;
      if (
        c.creativePhilosophy !== undefined ||
        c.coreSellingPoint !== undefined ||
        c.tone !== undefined ||
        c.taboos !== undefined
      ) {
        const existingBrief = (nextDoc.creative_brief ?? { rawRequirement: '' }) as Record<
          string,
          unknown
        >;
        const existingPhil = asRecord(existingBrief.creative_philosophy);
        const triage =
          c.creativePhilosophy?.triageNotes !== undefined || existingPhil.triageNotes !== undefined
            ? {
                triageNotes: {
                  ...asRecord(existingPhil.triageNotes),
                  ...(c.creativePhilosophy?.triageNotes ?? {}),
                },
              }
            : {};
        const mergedPhil =
          c.creativePhilosophy !== undefined
            ? { ...existingPhil, ...c.creativePhilosophy, ...triage }
            : undefined;
        nextDoc.creative_brief = creativeBriefSchema.parse({
          ...existingBrief,
          rawRequirement:
            typeof existingBrief.rawRequirement === 'string' ? existingBrief.rawRequirement : '',
          ...(mergedPhil !== undefined ? { creative_philosophy: mergedPhil } : {}),
          ...(c.coreSellingPoint !== undefined ? { core_selling_point: c.coreSellingPoint } : {}),
          ...(c.tone !== undefined ? { tone: c.tone } : {}),
          ...(c.taboos !== undefined ? { taboos: c.taboos } : {}),
        });
        const finalPhil = nextDoc.creative_brief.creative_philosophy;
        const hasConfirmedArchetypes =
          Array.isArray(finalPhil?.archetypes) &&
          finalPhil.archetypes.length > 0 &&
          finalPhil.authorConfirmed !== false;
        if (!hasConfirmedArchetypes) {
          const candidates = inferCreativePhilosophyCandidates({
            rawColloquialSeed: finalPhil?.rawColloquialSeed,
            premise: nextDoc.creative_brief.rawRequirement,
            logline: nextDoc.creative_brief.core_selling_point,
            synopsis: nextDoc.creative_brief.theme,
          });
          if (candidates.length > 0) detectedPhilosophyCandidates = candidates;
        }
        markTouched('creative_brief');
      }
      if (c.pinnedCraftGuideIds !== undefined) {
        const deduped = Array.from(
          new Set(c.pinnedCraftGuideIds.map((id) => id.trim()).filter(Boolean)),
        ).slice(0, 12);
        nextDoc.creative_preferences = creativePreferencesSchema.parse({
          ...(nextDoc.creative_preferences ?? {}),
          pinnedCraftGuideIds: deduped,
        });
        markTouched('creative_preferences');
      }
      if (c.proseScaleCalibration !== undefined) {
        // Deferred until Step 6 after assertScenePlanStateUnchanged passes (zero partial writes on failure)
        pendingProseScaleCalibration = c.proseScaleCalibration;
      }
    }

    // 2. Character Dramatic Bones + Four-Beat Journey
    if (input.characterBones?.length) {
      let cards = [...(nextDoc.asset_cards ?? [])];
      let cardsChanged = false;
      const { curves, droppedCount } = readGrowthCurvesLenient(nextDoc.growth_curve);
      if (droppedCount > 0) {
        rescuedGrowthDropped += droppedCount;
        if (curves.length > 0) nextDoc.growth_curve = curves;
      }
      let curvesChanged = false;

      for (const bone of input.characterBones) {
        if (bone.dramaticBone) {
          const existingCard = cards.find(
            (c) => c.id === bone.characterId && c.type === 'character',
          );
          if (!existingCard || existingCard.type !== 'character') {
            blockedCharacterBones.push({
              characterId: bone.characterId,
              reason: `角色卡 ${bone.characterId} 不存在，无法写入 dramaticBone。`,
            });
          } else {
            const effectiveActor =
              actor === 'author_ui' && bone.allowLockedOverwrite ? 'author_ui' : actor;
            const patch = {
              dramaticBone: { ...(existingCard.dramaticBone ?? {}), ...bone.dramaticBone },
            };
            const guardRes = applyAssetCardActionsWithGuard(
              cards,
              [{ op: 'update_card', cardId: bone.characterId, patch }],
              { actor: effectiveActor, now: nowIso },
            );
            if (guardRes.blocked.length > 0 || guardRes.stripped.length > 0) {
              const [blk, strp] = [guardRes.blocked[0], guardRes.stripped[0]];
              blockedCharacterBones.push({
                characterId: bone.characterId,
                reason:
                  blk?.reason ??
                  `角色卡 ${existingCard.name} 核心根骨已锁定，已拦截 dramaticBone 覆写。`,
                blockedPaths: blk?.blockedPaths ?? strp?.strippedPaths,
              });
            } else {
              cards = guardRes.cards;
              cardsChanged = true;
            }
          }
        }
        if (bone.fourBeatJourney) {
          const idx = curves.findIndex((c) => c.character_id === bone.characterId);
          const cur = idx >= 0 ? curves[idx]! : undefined;
          const next = {
            ...(cur ?? {
              character_id: bone.characterId,
              start_state: cleanStr(bone.fourBeatJourney.origin) ?? '初始状态',
              turning_points: [],
              regressions: [],
              linked_episode_ids: [],
            }),
            fourBeatJourney: { ...(cur?.fourBeatJourney ?? {}), ...bone.fourBeatJourney },
          };
          if (idx >= 0) curves[idx] = next;
          else curves.push(next);
          curvesChanged = true;
        }
      }
      if (cardsChanged) {
        nextDoc.asset_cards = cards;
        assetCardsChanged = true;
        markTouched('asset_cards');
      }
      if (curvesChanged) {
        nextDoc.growth_curve = curves;
        markTouched('growth_curve');
      }
    }

    // 3. Box-Script Budget (Phase / StoryUnit / Episodes)
    if (input.boxScript) {
      const { budget, phaseId, unitId, episodeUpdates } = input.boxScript;
      if (budget && (phaseId || unitId)) {
        const outline = outlineV2Schema.parse(nextDoc.outline_v2 ?? {});
        const targets = [
          ...(phaseId ? outline.phases.filter((p) => p.id === phaseId) : []),
          ...(unitId
            ? [
                ...outline.phases.flatMap((p) => p.story_units ?? []),
                ...(outline.story_units ?? []),
              ].filter((u) => u.id === unitId)
            : []),
        ];
        for (const t of targets) t.boxScriptBudget = { ...(t.boxScriptBudget ?? {}), ...budget };
        if (targets.length > 0) {
          nextDoc.outline_v2 = outline;
          markTouched('outline', 'outline_v2');
        }
      }
      if (episodeUpdates?.length) {
        const episodes = [...(nextDoc.episode_outlines ?? [])];
        let epChanged = false;
        for (const upd of episodeUpdates) {
          const idx = episodes.findIndex((ep) => ep.id === upd.episodeId);
          if (idx < 0) continue;
          episodes[idx] = {
            ...episodes[idx]!,
            ...pickDefined(upd, [
              'dramaticBudget',
              'activePhilosophyLens',
              'lensShiftReason',
              'purpose',
              'core_event',
              'hook',
              'emotional_beats',
              'pacing_beats',
            ]),
            ...(upd.sceneRefs !== undefined
              ? { sceneRefs: Array.from(new Set(upd.sceneRefs)) }
              : {}),
          };
          epChanged = true;
        }
        if (epChanged) {
          nextDoc.episode_outlines = episodes;
          markTouched('episode_outlines');
        }
      }
    }

    // 4. Scenes upsert + auto episode.sceneRefs[] + auto infoGapHook -> info_release_map mirror
    if (input.scenes?.length) {
      if (currentDoc.field_metadata?.scene_graph?.locked === true && actor !== 'author_ui') {
        sceneGraphLockedBlocked = true;
        warnings.push('scene_graph 字段已锁定，已拦截非作者直写的场景结构变更。');
      } else {
        const graph = sceneGraphSchema.parse(nextDoc.scene_graph ?? {});
        const nodes = [...graph.nodes];
        const episodes = [...(nextDoc.episode_outlines ?? [])];
        let infoMap = infoReleaseMapSchema.parse(nextDoc.info_release_map ?? {});
        const atlasLocationIds = readAtlasKnownLocationIds(projectPath);
        let episodesChanged = false;
        let infoMapChanged = false;

        for (const sc of input.scenes) {
          const existingIdx = nodes.findIndex((n) => n.id === sc.id);
          const existing = existingIdx >= 0 ? nodes[existingIdx] : undefined;
          const resolvedEpId = sc.episodeId ?? existing?.episodeId;
          const matchedEp = resolvedEpId
            ? episodes.find((ep) => ep.id === resolvedEpId)
            : undefined;
          const mergedBlueprint = mergeSceneCraftBlueprint(
            existing?.craftBlueprint,
            sc.craftBlueprint,
          );
          if (
            sc.craftBlueprint?.infoGapHook &&
            !Object.keys(sc.craftBlueprint.infoGapHook).length &&
            mergedBlueprint
          )
            delete mergedBlueprint.infoGapHook;
          const h = mergedBlueprint?.infoGapHook;
          const [rKnows, cBlinds, dIrony] = [
            cleanStr(h?.readerKnows),
            cleanStr(h?.characterBlinds),
            cleanStr(h?.dramaticIrony),
          ];
          const hasHook = Boolean(rKnows || cBlinds || dIrony);
          if (!hasHook && mergedBlueprint?.infoGapHook) delete mergedBlueprint.infoGapHook;
          const nextBp =
            mergedBlueprint && Object.keys(mergedBlueprint).length ? mergedBlueprint : undefined;
          const mergedLocs =
            sc.location_refs !== undefined
              ? [
                  ...new Set([
                    ...(existing?.locationIds ?? []),
                    ...(existing?.location_refs ?? []),
                    ...sc.location_refs,
                  ]),
                ]
              : undefined;
          const updPl =
            sc.episodeId !== undefined &&
            existing?.placement &&
            (existing.placement.status === 'unscheduled' || existing.episodeId !== sc.episodeId);
          const nextPlacement = updPl
            ? { status: 'scheduled' as const, episodeIds: [sc.episodeId!] }
            : existing?.placement;
          if (atlasLocationIds && sc.location_refs?.length) {
            const unknownLocs = sc.location_refs.filter((loc) => !atlasLocationIds.has(loc));
            if (unknownLocs.length > 0)
              warnings.push(
                `场次 ${sc.id} 引用了 maps/atlas.json 中未登记的地点 ID：${unknownLocs.join(', ')}`,
              );
          }
          const nextBase = existing ?? {
            id: sc.id,
            storyTime: sc.storyTime ?? nodes.length,
            presentationOrder: sc.presentationOrder ?? {
              chapter: matchedEp?.index ?? 0,
              pos: nodes.length,
            },
            role: sc.role ?? 'normal',
            lineTags: sc.lineTags ?? [],
          };
          const copyBase = { ...nextBase };
          if (!nextBp) delete copyBase.craftBlueprint;
          const nextNode: SceneNode = sceneNodeSchema.parse({
            ...copyBase,
            ...pickDefined(sc, [
              'title',
              'summary',
              'storyTime',
              'storyTimeLabel',
              'presentationOrder',
              'lineTags',
              'role',
              'outcomeType',
              'pacingRole',
              'assetRefs',
            ]),
            id: sc.id,
            ...(resolvedEpId !== undefined ? { episodeId: resolvedEpId } : {}),
            ...(nextPlacement !== undefined ? { placement: nextPlacement } : {}),
            ...(mergedLocs !== undefined
              ? { location_refs: mergedLocs, locationIds: mergedLocs }
              : {}),
            ...(nextBp !== undefined ? { craftBlueprint: nextBp } : {}),
          });
          if (existingIdx >= 0) nodes[existingIdx] = nextNode;
          else nodes.push(nextNode);
          upsertedSceneIds.push(sc.id);
          if (matchedEp) {
            const prevRefs = matchedEp.sceneRefs ?? [];
            if (!prevRefs.includes(sc.id)) {
              matchedEp.sceneRefs = [...prevRefs, sc.id];
              episodesChanged = true;
            }
            updatedEpisodeSceneRefs[matchedEp.id] = [...(matchedEp.sceneRefs ?? [])];
          }
          const entryId = `bp-info-${sc.id}`;
          if (hasHook) {
            const entry: InfoReleaseEntry = {
              id: entryId,
              sceneRef: sc.id,
              ...(resolvedEpId ? { episodeId: resolvedEpId } : {}),
              ...(rKnows ? { reveal: [rKnows] } : {}),
              ...(cBlinds ? { withhold: [cBlinds] } : {}),
              ...(dIrony ? { dramaticIrony: [dIrony] } : {}),
              notes: 'Mirrored from scene craftBlueprint.infoGapHook',
            };
            infoMap = applyInfoReleaseActions(infoMap, [{ op: 'add_entry', entry }]);
            mirroredInfoReleaseIds.push(entryId);
            infoMapChanged = true;
          } else if (infoMap.entries.some((e) => e.id === entryId)) {
            infoMap = applyInfoReleaseActions(infoMap, [{ op: 'remove_entry', entryId }]);
            infoMapChanged = true;
          }
        }
        const liveIds = new Set(nodes.map((n) => n.id));
        const orphanIds = infoMap.entries
          .filter(
            (e) =>
              e.id.startsWith('bp-info-') &&
              (!liveIds.has(e.sceneRef) || !liveIds.has(e.id.slice(8))),
          )
          .map((e) => e.id);
        if (orphanIds.length) {
          infoMap = applyInfoReleaseActions(
            infoMap,
            orphanIds.map((entryId) => ({ op: 'remove_entry', entryId })),
          );
          infoMapChanged = true;
        }

        nextDoc.scene_graph = { ...graph, nodes, version: graph.version + 1, updatedBy: 'agent' };
        assertScenePlanFn(currentDoc.scene_graph, nextDoc.scene_graph);
        markTouched('scene_graph');
        if (episodesChanged) {
          nextDoc.episode_outlines = episodes;
          markTouched('episode_outlines');
        }
        if (infoMapChanged) {
          nextDoc.info_release_map = {
            ...infoMap,
            version: infoMap.version + 1,
            updatedBy: 'agent',
          };
          markTouched('info_release_map');
        }
      }
    }

    // 5. Story Decision ADR append/upsert (preserves optional DeepInquiry provenance in landingState)
    if (input.decision) {
      const d = input.decision;
      const id = d.id ?? `dec_bp_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
      const inq = cleanStr(d.sourceInquiryRunId) ?? cleanStr(input.sourceInquiryRunId);
      const ls = cleanStr(d.landingState);
      const landingState = inq ? [ls, `inquiryRun:${inq}`].filter(Boolean).join(' | ') : ls;
      const entry = storyDecisionSchema.parse({
        ...d,
        id,
        ...(landingState ? { landingState } : {}),
        createdAt: nowIso,
      });
      const prevD = nextDoc.novel?.story_decisions ?? [];
      nextDoc.novel = {
        ...(nextDoc.novel ?? { chapters: [] }),
        story_decisions: prevD.some((i) => i.id === id)
          ? prevD.map((i) => (i.id === id ? entry : i))
          : [...prevD, entry],
      };
      decisionId = id;
      updatedFields.push('novel.story_decisions');
      docDirty = true;
    }

    // 6. Validate invariants BEFORE ANY disk write, then commit project.yaml & writing-rules.json atomically
    if (docDirty || pendingProseScaleCalibration !== undefined) {
      assertScenePlanFn(currentDoc.scene_graph, nextDoc.scene_graph);
    }
    const willRetainPrefs =
      resolvedPreferences.length > 0 && !isShowcaseSandboxTarget({ projectDir: projectPath });
    const hasAnyEffect = docDirty || pendingProseScaleCalibration !== undefined || willRetainPrefs;
    let saveCallCount = 0;
    const retainedPreferences: HindsightRetainResult[] = [];
    const performCommit = () => {
      if (docDirty) {
        if (rescuedGrowthDropped > 0)
          warnings.push(
            `growth_curve 存在 ${rescuedGrowthDropped} 条畸形历史记录，已按宽容策略跳过并保留有效曲线。`,
          );
        nextDoc.meta = {
          ...nextDoc.meta,
          version: (nextDoc.meta.version ?? 0) + 1,
          updated_at: nowIso,
        };
        bumpFieldMetadata(nextDoc, touchedFields, nowIso);
        registerSelfWrite(path.join(projectPath, 'project.yaml'));
        saveFn(projectPath, nextDoc);
        saveCallCount = 1;
      }
      if (pendingProseScaleCalibration !== undefined) {
        persistProseScaleCalibrationUnlocked(projectPath, pendingProseScaleCalibration, nowIso);
        writingRulesUpdated = true;
        updatedFields.push('writing_rules.proseScaleCalibration');
      }
      if (willRetainPrefs) {
        for (const { pref, effectiveRatingScope } of resolvedPreferences) {
          retainedPreferences.push(
            retainFn(
              projectPath,
              {
                content: pref.content,
                source: 'author_explicit',
                domain: pref.domain,
                scope: pref.scope,
                ratingScope: effectiveRatingScope,
                ...pickDefined(pref, [
                  'positiveReplacement',
                  'chapterId',
                  'entityRefs',
                  'canonicalKey',
                  'locked',
                ]),
                asDirective: true,
              },
              { globalDbPath: options.globalHindsightDbPath },
            ),
          );
        }
        if (retainedPreferences.length > 0) updatedFields.push('hindsight.craftPreferences');
      }
    };
    const nativeChapterSourceMutation = hasAnyEffect
      ? (await runWithNativeProjectDocumentReceipt(projectPath, [], performCommit)).mutation
      : undefined;

    // 8. Push UI live-refresh notifications & best-effort asset/SDK-NWM refresh (Hazard #11)
    if (saveCallCount > 0) notifyUI({ type: 'outline:changed', projectPath });
    if (writingRulesUpdated) {
      const p = 'settings/writing-rules.json';
      notifyUI({ type: 'file:changed', projectPath, path: p, paths: [p] });
    }
    if (retainedPreferences.length > 0) notifyUI({ type: 'hindsight:changed', projectPath });
    if (assetCardsChanged && !isShowcaseSandboxTarget({ projectDir: projectPath })) {
      void import('../../db/assetCardsIndexer')
        .then((m) => m.reindexAssetCards(projectPath))
        .catch(() => undefined);
      void import('../../graphRag/applicationProduction')
        .then((m) =>
          m.scheduleBestEffortSdkNwmPostWriteRefresh({
            projectPath,
            reason: 'screenwriting_blueprint_commit',
          }),
        )
        .catch(() => undefined);
    }

    const uniqueFields = Array.from(new Set(updatedFields));
    return {
      ok: true,
      message:
        uniqueFields.length > 0
          ? `编剧蓝图原子提交完成（更新域：${uniqueFields.join(', ')}；场景：${upsertedSceneIds.length}；信息差镜像：${mirroredInfoReleaseIds.length}；偏好沉淀：${retainedPreferences.length}）。`
          : '编剧蓝图提交无可变更项（no-op）。',
      projectSaved: saveCallCount > 0,
      saveCallCount,
      updatedFields: uniqueFields,
      upsertedSceneIds,
      mirroredInfoReleaseIds,
      updatedEpisodeSceneRefs,
      blockedCharacterBones,
      ...(sceneGraphLockedBlocked ? { sceneGraphLockedBlocked: true } : {}),
      warnings,
      ...(decisionId ? { decisionId } : {}),
      writingRulesUpdated,
      retainedPreferences,
      ...(detectedPhilosophyCandidates ? { detectedPhilosophyCandidates } : {}),
      ...(nativeChapterSourceMutation !== undefined ? { nativeChapterSourceMutation } : {}),
    };
  });
}

export const screenwritingBlueprintCommitHandler: ToolHandler = async (ctx) => {
  try {
    const rec = asRecord(ctx.params);
    const sanitizedParams: unknown = Array.isArray(rec.characterBones)
      ? {
          ...rec,
          characterBones: rec.characterBones.map((it) => {
            const { allowLockedOverwrite: _, ...rest } = asRecord(it);
            return it && typeof it === 'object' && !Array.isArray(it) ? rest : it;
          }),
        }
      : ctx.params;
    const result = await handleScreenwritingBlueprintCommit(ctx.projectDir, sanitizedParams, {
      readContext: ctx.readContext,
      actor: 'agent_tool',
    });
    return buildScreenwritingBlueprintToolResponse(result);
  } catch (err) {
    return buildScreenwritingBlueprintErrorResponse(err, isShowcaseSandboxReadonlyError(err));
  }
};
