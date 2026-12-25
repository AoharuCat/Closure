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
  growthCurveFieldSchema,
  inferCreativePhilosophyCandidates,
  infoReleaseMapSchema,
  mergeSceneCraftBlueprint,
  outlineV2Schema,
  projectDocumentSchema,
  sceneGraphSchema,
  sceneNodeSchema,
  screenwritingBlueprintCommitInputSchema,
  storyDecisionSchema,
  writingRulesConfigSchema,
  type AssetCardMutationActor,
  type CreativeFieldKey,
  type CreativePhilosophyDetectionCandidate,
  type HindsightRetainResult,
  type InfoReleaseEntry,
  type ProseScaleCalibration,
  type SceneNode,
  type ScreenwritingBlueprintCommitInput,
} from '@closure/shared-contracts';
import { registerSelfWrite } from '../../fs/projectWatcher';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { retainHindsightMemory } from '@closure/storage-engine/runtime/hindsight';
import { loadProject, saveProject } from '../../sync';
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

function collectTargetIds(input: ScreenwritingBlueprintCommitInput): string[] {
  const ids: string[] = [];
  for (const bone of input.characterBones ?? []) ids.push(bone.characterId);
  if (input.boxScript?.phaseId) ids.push(input.boxScript.phaseId);
  if (input.boxScript?.unitId) ids.push(input.boxScript.unitId);
  for (const ep of input.boxScript?.episodeUpdates ?? []) ids.push(ep.episodeId);
  for (const sc of input.scenes ?? []) {
    ids.push(sc.id);
    if (sc.episodeId) ids.push(sc.episodeId);
  }
  if (input.decision?.id) ids.push(input.decision.id);
  if (input.decision?.relatedEpisodeId) ids.push(input.decision.relatedEpisodeId);
  for (const pref of input.craftPreferences ?? []) {
    if (pref.chapterId) ids.push(pref.chapterId);
    for (const ref of pref.entityRefs ?? []) ids.push(ref);
  }
  return ids;
}

function readAtlasKnownLocationIds(projectPath: string): Set<string> | null {
  const atlasPath = path.join(projectPath, 'maps', 'atlas.json');
  if (!existsSync(atlasPath)) return null;
  try {
    const raw = JSON.parse(readFileSync(atlasPath, 'utf8')) as Record<string, unknown>;
    const ids = new Set<string>();
    const collect = (arr: unknown) => {
      if (!Array.isArray(arr)) return;
      for (const item of arr) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        for (const k of ['id', 'objectId', 'locationId', 'mapId']) {
          if (typeof rec[k] === 'string' && rec[k].trim()) ids.add(rec[k].trim());
        }
      }
    };
    collect(raw.objects);
    collect(raw.locations);
    collect(raw.maps);
    if (Array.isArray(raw.domains)) {
      for (const d of raw.domains) {
        if (d && typeof d === 'object') {
          const dr = d as Record<string, unknown>;
          collect(dr.objects);
          collect(dr.maps);
        }
      }
    }
    return ids;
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
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
        base = parsed as Record<string, unknown>;
    } catch {
      base = {};
    }
  }
  const existingCal =
    base.proseScaleCalibration &&
    typeof base.proseScaleCalibration === 'object' &&
    !Array.isArray(base.proseScaleCalibration)
      ? (base.proseScaleCalibration as Record<string, unknown>)
      : {};
  const merged = writingRulesConfigSchema.parse({
    ...createDefaultWritingRulesConfig(),
    ...base,
    proseScaleCalibration: {
      ...existingCal,
      ...calibration,
      ...(calibration.targetProjection || existingCal.targetProjection
        ? {
            targetProjection: {
              ...((existingCal.targetProjection as Record<string, unknown> | undefined) ?? {}),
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

/**
 * 1-Call Atomic Screenwriting Blueprint Commit Handler (Wave 19B).
 * Fail-Closed on `00000` sandbox & R18 dual-track, single `withProjectLock` + single `saveProject`,
 * respects locked character core fields (`dramaticBone`), auto-syncs `episode.sceneRefs[]`,
 * auto-mirrors `craftBlueprint.infoGapHook` -> `info_release_map`, and forwards `craftPreferences` to Hindsight.
 */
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

    // Pre-validate ALL craftPreferences BEFORE any disk mutation (conservative adult text detection + adult_only/global ban)
    const resolvedPreferences = (input.craftPreferences ?? []).map((pref) => {
      const combinedText = [pref.content, pref.positiveReplacement ?? '']
        .filter(Boolean)
        .join('\n');
      const inferredScope = detectConservativeRatingScope({ text: combinedText });
      const hasAdultSignal =
        inferredScope === 'adult_only' ||
        valueContainsAdultSignal(combinedText, trackGuard.scope.adultCustomCategoryIds);
      const effectiveRatingScope: 'general' | 'adult_only' =
        pref.ratingScope === 'adult_only' || hasAdultSignal ? 'adult_only' : 'general';
      return { pref, effectiveRatingScope };
    });

    const hasAdultPref = resolvedPreferences.some((r) => r.effectiveRatingScope === 'adult_only');
    if (!trackGuard.allowed || (!trackGuard.allowAdult && hasAdultPref)) {
      return failCommit(
        trackGuard.reason ?? 'dual-track-isolated',
        trackGuard.message ??
          'screenwriting_blueprint_commit 被双轨安全策略拒绝：全龄/公开轨禁止写入成人向/R18内容或偏好。',
      );
    }
    if (
      resolvedPreferences.some(
        (r) => r.effectiveRatingScope === 'adult_only' && r.pref.scope === 'global',
      )
    ) {
      return failCommit(
        'adult-only-global-forbidden',
        'screenwriting_blueprint_commit 被双轨安全策略拒绝：含成人向/R18标记或正文的偏好禁止写入跨书全局库（scope=global）。',
      );
    }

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
        const existingPhil =
          existingBrief.creative_philosophy && typeof existingBrief.creative_philosophy === 'object'
            ? (existingBrief.creative_philosophy as Record<string, unknown>)
            : {};
        const existingTriage =
          existingPhil.triageNotes &&
          typeof existingPhil.triageNotes === 'object' &&
          !Array.isArray(existingPhil.triageNotes)
            ? (existingPhil.triageNotes as Record<string, unknown>)
            : {};
        const mergedPhil =
          c.creativePhilosophy !== undefined
            ? {
                ...existingPhil,
                ...c.creativePhilosophy,
                ...(c.creativePhilosophy.triageNotes !== undefined ||
                existingPhil.triageNotes !== undefined
                  ? {
                      triageNotes: {
                        ...existingTriage,
                        ...(c.creativePhilosophy.triageNotes ?? {}),
                      },
                    }
                  : {}),
              }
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
        touchedFields.add('creative_brief');
        updatedFields.push('creative_brief');
        docDirty = true;
      }
      if (c.pinnedCraftGuideIds !== undefined) {
        const deduped = Array.from(
          new Set(c.pinnedCraftGuideIds.map((id) => id.trim()).filter(Boolean)),
        ).slice(0, 12);
        nextDoc.creative_preferences = creativePreferencesSchema.parse({
          ...(nextDoc.creative_preferences ?? {}),
          pinnedCraftGuideIds: deduped,
        });
        touchedFields.add('creative_preferences');
        updatedFields.push('creative_preferences');
        docDirty = true;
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
      const curves = nextDoc.growth_curve ? growthCurveFieldSchema.parse(nextDoc.growth_curve) : [];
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
            // Non-UI callers can NEVER self-escalate to author_ui via payload allowLockedOverwrite
            const effectiveActor: AssetCardMutationActor =
              actor === 'author_ui' && bone.allowLockedOverwrite ? 'author_ui' : actor;
            const guardRes = applyAssetCardActionsWithGuard(
              cards,
              [
                {
                  op: 'update_card',
                  cardId: bone.characterId,
                  patch: {
                    dramaticBone: { ...(existingCard.dramaticBone ?? {}), ...bone.dramaticBone },
                  },
                },
              ],
              { actor: effectiveActor, now: nowIso },
            );
            if (guardRes.blocked.length > 0 || guardRes.stripped.length > 0) {
              const blk = guardRes.blocked[0];
              const strp = guardRes.stripped[0];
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
          if (idx >= 0) {
            curves[idx] = {
              ...curves[idx]!,
              fourBeatJourney: { ...(curves[idx]!.fourBeatJourney ?? {}), ...bone.fourBeatJourney },
            };
          } else {
            curves.push({
              character_id: bone.characterId,
              start_state: cleanStr(bone.fourBeatJourney.origin) ?? '初始状态',
              turning_points: [],
              regressions: [],
              linked_episode_ids: [],
              fourBeatJourney: bone.fourBeatJourney,
            });
          }
          curvesChanged = true;
        }
      }
      if (cardsChanged) {
        nextDoc.asset_cards = cards;
        assetCardsChanged = true;
        touchedFields.add('asset_cards');
        updatedFields.push('asset_cards');
        docDirty = true;
      }
      if (curvesChanged) {
        nextDoc.growth_curve = curves;
        touchedFields.add('growth_curve');
        updatedFields.push('growth_curve');
        docDirty = true;
      }
    }

    // 3. Box-Script Budget (Phase / StoryUnit / Episodes)
    if (input.boxScript) {
      const bs = input.boxScript;
      if (bs.budget && (bs.phaseId || bs.unitId)) {
        const outline = outlineV2Schema.parse(nextDoc.outline_v2 ?? {});
        let outlineChanged = false;
        if (bs.phaseId) {
          const phase = outline.phases.find((p) => p.id === bs.phaseId);
          if (phase) {
            phase.boxScriptBudget = { ...(phase.boxScriptBudget ?? {}), ...bs.budget };
            outlineChanged = true;
          }
        }
        if (bs.unitId) {
          for (const phase of outline.phases) {
            const unit = phase.story_units?.find((u) => u.id === bs.unitId);
            if (unit) {
              unit.boxScriptBudget = { ...(unit.boxScriptBudget ?? {}), ...bs.budget };
              outlineChanged = true;
            }
          }
          const rootUnit = outline.story_units?.find((u) => u.id === bs.unitId);
          if (rootUnit) {
            rootUnit.boxScriptBudget = { ...(rootUnit.boxScriptBudget ?? {}), ...bs.budget };
            outlineChanged = true;
          }
        }
        if (outlineChanged) {
          nextDoc.outline_v2 = outline;
          touchedFields.add('outline');
          updatedFields.push('outline_v2');
          docDirty = true;
        }
      }
      if (bs.episodeUpdates?.length) {
        const episodes = [...(nextDoc.episode_outlines ?? [])];
        let epChanged = false;
        for (const upd of bs.episodeUpdates) {
          const idx = episodes.findIndex((ep) => ep.id === upd.episodeId);
          if (idx < 0) continue;
          episodes[idx] = {
            ...episodes[idx]!,
            ...(upd.dramaticBudget !== undefined ? { dramaticBudget: upd.dramaticBudget } : {}),
            ...(upd.activePhilosophyLens !== undefined
              ? { activePhilosophyLens: upd.activePhilosophyLens }
              : {}),
            ...(upd.lensShiftReason !== undefined ? { lensShiftReason: upd.lensShiftReason } : {}),
            ...(upd.sceneRefs !== undefined
              ? { sceneRefs: Array.from(new Set(upd.sceneRefs)) }
              : {}),
            ...(upd.purpose !== undefined ? { purpose: upd.purpose } : {}),
            ...(upd.core_event !== undefined ? { core_event: upd.core_event } : {}),
            ...(upd.hook !== undefined ? { hook: upd.hook } : {}),
            ...(upd.emotional_beats !== undefined ? { emotional_beats: upd.emotional_beats } : {}),
            ...(upd.pacing_beats !== undefined ? { pacing_beats: upd.pacing_beats } : {}),
          };
          epChanged = true;
        }
        if (epChanged) {
          nextDoc.episode_outlines = episodes;
          touchedFields.add('episode_outlines');
          updatedFields.push('episode_outlines');
          docDirty = true;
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
          const mergedLocationRefs =
            sc.location_refs !== undefined
              ? Array.from(new Set([...(existing?.location_refs ?? []), ...sc.location_refs]))
              : existing?.location_refs;
          if (atlasLocationIds && sc.location_refs?.length) {
            const unknownLocs = sc.location_refs.filter((loc) => !atlasLocationIds.has(loc));
            if (unknownLocs.length > 0) {
              warnings.push(
                `场次 ${sc.id} 引用了 maps/atlas.json 中未登记的地点 ID：${unknownLocs.join(', ')}`,
              );
            }
          }

          const nextNode: SceneNode = sceneNodeSchema.parse({
            ...(existing ?? {
              id: sc.id,
              storyTime: sc.storyTime ?? nodes.length,
              presentationOrder: sc.presentationOrder ?? {
                chapter: matchedEp?.index ?? 0,
                pos: nodes.length,
              },
              role: sc.role ?? 'normal',
              lineTags: sc.lineTags ?? [],
            }),
            id: sc.id,
            ...(resolvedEpId !== undefined ? { episodeId: resolvedEpId } : {}),
            ...(sc.title !== undefined ? { title: sc.title } : {}),
            ...(sc.summary !== undefined ? { summary: sc.summary } : {}),
            ...(sc.storyTime !== undefined ? { storyTime: sc.storyTime } : {}),
            ...(sc.storyTimeLabel !== undefined ? { storyTimeLabel: sc.storyTimeLabel } : {}),
            ...(sc.presentationOrder !== undefined
              ? { presentationOrder: sc.presentationOrder }
              : {}),
            ...(sc.lineTags !== undefined ? { lineTags: sc.lineTags } : {}),
            ...(sc.role !== undefined ? { role: sc.role } : {}),
            ...(sc.outcomeType !== undefined ? { outcomeType: sc.outcomeType } : {}),
            ...(sc.pacingRole !== undefined ? { pacingRole: sc.pacingRole } : {}),
            ...(sc.assetRefs !== undefined ? { assetRefs: sc.assetRefs } : {}),
            ...(mergedLocationRefs !== undefined ? { location_refs: mergedLocationRefs } : {}),
            ...(mergedBlueprint !== undefined ? { craftBlueprint: mergedBlueprint } : {}),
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
          const hook = mergedBlueprint?.infoGapHook;
          if (
            hook &&
            (cleanStr(hook.readerKnows) ||
              cleanStr(hook.characterBlinds) ||
              cleanStr(hook.dramaticIrony))
          ) {
            const entryId = `bp-info-${sc.id}`;
            const entry: InfoReleaseEntry = {
              id: entryId,
              sceneRef: sc.id,
              ...(resolvedEpId ? { episodeId: resolvedEpId } : {}),
              ...(cleanStr(hook.readerKnows) ? { reveal: [cleanStr(hook.readerKnows)!] } : {}),
              ...(cleanStr(hook.characterBlinds)
                ? { withhold: [cleanStr(hook.characterBlinds)!] }
                : {}),
              ...(cleanStr(hook.dramaticIrony)
                ? { dramaticIrony: [cleanStr(hook.dramaticIrony)!] }
                : {}),
              notes: 'Mirrored from scene craftBlueprint.infoGapHook',
            };
            infoMap = applyInfoReleaseActions(infoMap, [{ op: 'add_entry', entry }]);
            mirroredInfoReleaseIds.push(entryId);
            infoMapChanged = true;
          }
        }

        nextDoc.scene_graph = { ...graph, nodes, version: graph.version + 1, updatedBy: 'agent' };
        assertScenePlanFn(currentDoc.scene_graph, nextDoc.scene_graph);
        touchedFields.add('scene_graph');
        updatedFields.push('scene_graph');
        docDirty = true;
        if (episodesChanged) {
          nextDoc.episode_outlines = episodes;
          touchedFields.add('episode_outlines');
          if (!updatedFields.includes('episode_outlines')) updatedFields.push('episode_outlines');
        }
        if (infoMapChanged) {
          nextDoc.info_release_map = {
            ...infoMap,
            version: infoMap.version + 1,
            updatedBy: 'agent',
          };
          touchedFields.add('info_release_map');
          updatedFields.push('info_release_map');
        }
      }
    }

    // 5. Story Decision ADR append/upsert (preserves optional DeepInquiry provenance in landingState)
    if (input.decision) {
      const d = input.decision;
      const id = d.id ?? `dec_bp_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
      const inquiryRunId = cleanStr(d.sourceInquiryRunId) ?? cleanStr(input.sourceInquiryRunId);
      const landingState = inquiryRunId
        ? [cleanStr(d.landingState), `inquiryRun:${inquiryRunId}`].filter(Boolean).join(' | ')
        : cleanStr(d.landingState);
      const entry = storyDecisionSchema.parse({
        id,
        summary: d.summary,
        reason: d.reason,
        risk: d.risk,
        alternatives: d.alternatives,
        status: d.status,
        source: d.source,
        ...(d.relatedEpisodeId ? { relatedEpisodeId: d.relatedEpisodeId } : {}),
        ...(landingState ? { landingState } : {}),
        createdAt: nowIso,
      });
      if (!nextDoc.novel) nextDoc.novel = { chapters: [] };
      const decisions = [...(nextDoc.novel.story_decisions ?? [])];
      const idx = decisions.findIndex((item) => item.id === id);
      if (idx >= 0) decisions[idx] = entry;
      else decisions.push(entry);
      nextDoc.novel = { ...nextDoc.novel, story_decisions: decisions };
      decisionId = id;
      updatedFields.push('novel.story_decisions');
      docDirty = true;
    }

    // 6. Validate invariants BEFORE ANY disk write, then commit project.yaml & writing-rules.json atomically
    if (docDirty || pendingProseScaleCalibration !== undefined) {
      assertScenePlanFn(currentDoc.scene_graph, nextDoc.scene_graph);
    }
    let saveCallCount = 0;
    if (docDirty) {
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

    // 7. Forward pre-validated craftPreferences to Hindsight (`author_explicit`, effective conservative ratingScope)
    const retainedPreferences: HindsightRetainResult[] = [];
    if (resolvedPreferences.length > 0 && !isShowcaseSandboxTarget({ projectDir: projectPath })) {
      for (const { pref, effectiveRatingScope } of resolvedPreferences) {
        retainedPreferences.push(
          retainFn(
            projectPath,
            {
              content: pref.content,
              ...(pref.positiveReplacement
                ? { positiveReplacement: pref.positiveReplacement }
                : {}),
              source: 'author_explicit',
              domain: pref.domain,
              scope: pref.scope,
              ratingScope: effectiveRatingScope,
              ...(pref.chapterId ? { chapterId: pref.chapterId } : {}),
              ...(pref.entityRefs ? { entityRefs: pref.entityRefs } : {}),
              ...(pref.canonicalKey ? { canonicalKey: pref.canonicalKey } : {}),
              ...(pref.locked !== undefined ? { locked: pref.locked } : {}),
              asDirective: true,
            },
            { globalDbPath: options.globalHindsightDbPath },
          ),
        );
      }
      if (retainedPreferences.length > 0) updatedFields.push('hindsight.craftPreferences');
    }

    // 8. Push UI live-refresh notifications & best-effort asset/SDK-NWM refresh (Hazard #11)
    if (saveCallCount > 0) notifyUI({ type: 'outline:changed', projectPath });
    if (writingRulesUpdated) {
      notifyUI({
        type: 'file:changed',
        projectPath,
        path: 'settings/writing-rules.json',
        paths: ['settings/writing-rules.json'],
      });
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
    };
  });
}

export const screenwritingBlueprintCommitHandler: ToolHandler = async (ctx) => {
  try {
    // Strip allowLockedOverwrite for LLM/agent tool payloads before handler parsing
    let sanitizedParams: unknown = ctx.params;
    if (ctx.params && typeof ctx.params === 'object' && !Array.isArray(ctx.params)) {
      const rec = ctx.params as Record<string, unknown>;
      if (Array.isArray(rec.characterBones)) {
        sanitizedParams = {
          ...rec,
          characterBones: rec.characterBones.map((item) => {
            if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
            const { allowLockedOverwrite: _stripped, ...rest } = item as Record<string, unknown>;
            return rest;
          }),
        };
      }
    }
    const result = await handleScreenwritingBlueprintCommit(ctx.projectDir, sanitizedParams, {
      readContext: ctx.readContext,
      actor: 'agent_tool',
    });
    return {
      title: 'screenwriting_blueprint_commit',
      output: result.message,
      ...(result.ok ? {} : { isError: true }),
      metadata: { ...result },
    };
  } catch (err) {
    if (isShowcaseSandboxReadonlyError(err)) {
      return {
        title: 'screenwriting_blueprint_commit',
        output: '00000 示范书处于只读沙盒模式，禁止写入编剧蓝图或沉淀偏好。',
        isError: true,
        metadata: { ok: false, reason: 'showcase-sandbox-readonly' },
      };
    }
    const msg = err instanceof Error ? err.message : String(err);
    return {
      title: 'screenwriting_blueprint_commit',
      output: `编剧蓝图原子提交失败：${msg}`,
      isError: true,
      metadata: { ok: false, reason: 'commit-error', error: msg },
    };
  }
};
