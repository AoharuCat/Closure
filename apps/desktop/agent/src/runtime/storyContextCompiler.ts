import {
  collectAllStoryUnits,
  collectRelevantDecisions,
  isSceneInEpisode,
  normalizeStoryUnitSixSteps,
  normalizeUnitPhase,
  resolveEffectiveRatingTrack,
  resolveEpisodeUnitRef,
  storyDecisionSchema,
  truncateCompactText,
  type ActorAgendaClock,
  type AssetCard,
  type CausalRipple,
  type ChapterBrief,
  type ChapterChainProjectInput,
  type EpisodeOutline,
  type FactionWorldClock,
  type NativeReadContext,
  type PiNativeChapterSourceBasis,
  type PlotRulerBand,
  type ProjectThemeInput,
  type PromiseRegistry,
  type RelationshipGraph,
  type SceneAgendaSubtextItem,
  type SceneGraph,
  type SceneNode,
  type StoryDecision,
  type StructureStrictness,
  type UndercurrentCollisionItem,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import {
  compileSceneAgendaSubtexts,
  compileUndercurrentCollisions,
  loadSafeAtlasPreloadSync,
} from '../nodes/world-sim-precheck';
import {
  ensureClosedPrivateCognitionTags,
  resolveDirectorEpistemicContext,
} from '../nodes/epistemicPreloadBridge';
import { buildStyleContext, readStyleCardBody } from '../tool/style-card';
import { formatCompactPromptKv } from '../utils/compactPromptKv';
import { collectUncollectedPromisesForDirector } from './directorPromiseCollector';
import { collectBlockedAdultIds } from './dualTrackCreativeSanitizer';
export { collectUncollectedPromisesForDirector };
import {
  compileAntiAiCraftWorkshopRules,
  compileWriterChapterRules,
  extractChapterRuleOverrides,
  loadProjectWritingRulesSync,
  type CompiledWriterChapterRules,
  type CompileWriterChapterRulesOptions,
} from '../writing-rules';
import { compileStyleExemplarPromptBundle } from '../writing-rules/styleExemplarCompiler';
import {
  isPureProsePhase2Active,
  readTavernSovereigntyFromArtifacts,
  resolveMutedClosureSlots,
  type TavernSovereigntyRuntimeOptions,
} from './tavernSovereignty';
import { buildContextDeliveryReceipt, type ContextDeliveryReceipt } from './contextDeliveryReceipt';
export interface PreWriteAdvisoryWarning {
  code:
    | 'prewrite-valve-advisory'
    | 'readiness-skip-advisory'
    | 'style-card-unavailable'
    | 'world-source-refreshed'
    | 'world-source-degraded';
  severity: 'advisory';
  message: string;
  details?: Record<string, unknown>;
}
const isRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const nonEmptyRecord = (v: unknown): Record<string, unknown> | undefined =>
  isRecord(v) && Object.keys(v).length > 0 ? v : undefined;
export function attachPreWriteAdvisoryWarnings(
  initialArtifacts: Record<string, unknown>,
  warnings: readonly PreWriteAdvisoryWarning[],
): void {
  if (warnings.length === 0) return;
  const existing = Array.isArray(initialArtifacts['prewrite_advisory_warnings'])
    ? (initialArtifacts['prewrite_advisory_warnings'] as PreWriteAdvisoryWarning[])
    : [];
  const merged = [...existing, ...warnings];
  initialArtifacts['prewrite_advisory_warnings'] = merged;
  const briefInput = initialArtifacts['chapter_brief_input'];
  if (isRecord(briefInput)) briefInput.prewriteAdvisoryWarnings = merged;
}
/** Load optional `settings/style.md` and compile `style_context` gracefully. */
export async function loadOptionalStyleContext(projectPath: string): Promise<{
  styleContext?: string;
  styleSource: PiNativeChapterSourceBasis['style'];
  warning?: PreWriteAdvisoryWarning;
}> {
  let observed: PiNativeChapterSourceBasis['style'] | undefined;
  let body: string | undefined;
  try {
    body = await readStyleCardBody(projectPath, (source) => {
      observed = source;
    });
  } catch (err) {
    return {
      styleSource: { state: 'absent' },
      warning: {
        code: 'style-card-unavailable',
        severity: 'advisory',
        message: `可选风格卡读取失败，已优雅降级为无风格卡续写：${err instanceof Error ? err.message : String(err)}`,
      },
    };
  }
  if (!observed) {
    return {
      styleSource: { state: 'absent' },
      warning: {
        code: 'style-card-unavailable',
        severity: 'advisory',
        message: '可选风格卡（settings/style.md）暂时不可读，已按无风格卡优雅降级继续写作。',
      },
    };
  }
  const styleContext = body ? buildStyleContext(body) || undefined : undefined;
  return { ...(styleContext ? { styleContext } : {}), styleSource: observed };
}
export function trimNonEmptyScalar(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
export function trimNonEmptyStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.map(trimNonEmptyScalar).filter((item): item is string => Boolean(item));
  return items.length > 0 ? items : undefined;
}
export function compactPlotRulerBandForDirector(raw: unknown): PlotRulerBand | undefined {
  if (!isRecord(raw)) return undefined;
  const { min, p25, p75, max, variance_note } = raw;
  const nums = [min, p25, p75, max];
  if (nums.some((v) => typeof v !== 'number' || !Number.isFinite(v))) return undefined;
  const varianceNote = trimNonEmptyScalar(variance_note);
  return {
    min: min as number,
    p25: p25 as number,
    p75: p75 as number,
    max: max as number,
    ...(varianceNote ? { variance_note: varianceNote } : {}),
  };
}
export function extractStructureStrictnessFromBrief(
  rawBrief: unknown,
): StructureStrictness | undefined {
  if (!isRecord(rawBrief)) return undefined;
  const s = rawBrief.structure_strictness;
  return s === 'commercial_tight' || s === 'balanced_organic' || s === 'literary_freeform'
    ? s
    : undefined;
}
export function compactPlotRulerForDirector(
  rawBrief: unknown,
): Record<string, unknown> | undefined {
  if (!isRecord(rawBrief)) return undefined;
  const out: Record<string, unknown> = {};
  const structureStrictness = extractStructureStrictnessFromBrief(rawBrief);
  if (structureStrictness) out.structureStrictness = structureStrictness;
  const r = isRecord(rawBrief.plot_ruler_profile) ? rawBrief.plot_ruler_profile : undefined;
  if (r) {
    const label = trimNonEmptyScalar(r.label);
    const coreRhythmFormula = trimNonEmptyScalar(r.coreRhythmFormula);
    if (label) out.label = label;
    if (coreRhythmFormula) out.coreRhythmFormula = coreRhythmFormula;
    for (const k of [
      'compressionToReboundRatioBand',
      'unitChapterSpanBand',
      'hookDensityPer10EpisodesBand',
      'foreshadowDensityPer10kBand',
    ] as const) {
      const band = compactPlotRulerBandForDirector(r[k]);
      if (band) out[k] = band;
    }
    if (
      typeof r.sellingPointMaxStarvationChapters === 'number' &&
      Number.isFinite(r.sellingPointMaxStarvationChapters)
    ) {
      out.sellingPointMaxStarvationChapters = r.sellingPointMaxStarvationChapters;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
export function resolveDirectorEpisodeOutlineContext(args: {
  episodeId: string;
  episodeOutlines: readonly EpisodeOutline[] | undefined;
  initialArtifacts: Record<string, unknown>;
}) {
  const { episodeId, episodeOutlines, initialArtifacts } = args;
  const ep = Array.isArray(episodeOutlines)
    ? (episodeOutlines.find((item) => item?.id === episodeId) as
        | Record<string, unknown>
        | undefined)
    : undefined;
  const unitRef = ep ? resolveEpisodeUnitRef(ep) : undefined;
  const outlineV2 = isRecord(initialArtifacts['outline_v2'])
    ? initialArtifacts['outline_v2']
    : undefined;
  const phasesRaw = (
    Array.isArray(outlineV2?.phases)
      ? outlineV2.phases
      : Array.isArray(initialArtifacts['outline_phases'])
        ? initialArtifacts['outline_phases']
        : undefined
  ) as ReadonlyArray<Record<string, unknown>> | undefined;
  const allUnits = collectAllStoryUnits({
    phases: phasesRaw as
      | ReadonlyArray<{ id?: string; story_units?: ReadonlyArray<Record<string, unknown>> }>
      | undefined,
    story_units: (Array.isArray(outlineV2?.story_units)
      ? outlineV2.story_units
      : Array.isArray(initialArtifacts['story_units'])
        ? initialArtifacts['story_units']
        : undefined) as ReadonlyArray<Record<string, unknown>> | undefined,
  });
  const matchedUnit = unitRef
    ? (allUnits.find((u) => u.id === unitRef) as unknown as Record<string, unknown> | undefined)
    : undefined;
  const phaseRef = trimNonEmptyScalar(ep?.phase_ref) ?? trimNonEmptyScalar(matchedUnit?.phase_ref);
  const matchedPhase =
    phaseRef && Array.isArray(phasesRaw)
      ? phasesRaw.find((p) => isRecord(p) && p.id === phaseRef)
      : undefined;
  return {
    ep,
    matchedUnit,
    matchedPhase,
    unitRef,
    structureStrictness: extractStructureStrictnessFromBrief(initialArtifacts['creative_brief']),
    freeformOverride: Boolean(
      ep?.freeform_override === true ||
        matchedUnit?.freeform_override === true ||
        matchedPhase?.freeform_override === true,
    ),
    intentionalVarianceReason:
      trimNonEmptyScalar(ep?.intentional_variance_reason) ??
      trimNonEmptyScalar(matchedUnit?.intentional_variance_reason) ??
      trimNonEmptyScalar(matchedPhase?.intentional_variance_reason),
  };
}
export function collectInSceneDisguisersForDirector(args: {
  assetCards: unknown;
  chapterNodes: readonly SceneNode[];
  ep: Record<string, unknown> | undefined;
  matchedUnit: Record<string, unknown> | undefined;
}): Array<Record<string, unknown>> {
  const { assetCards, chapterNodes, ep, matchedUnit } = args;
  const presentIds = new Set<string>();
  for (const node of chapterNodes) {
    for (const ref of node.assetRefs ?? [])
      if (typeof ref === 'string' && ref.trim()) presentIds.add(ref.trim());
    const nodePov = trimNonEmptyScalar((node as Record<string, unknown>).pov);
    if (nodePov) presentIds.add(nodePov);
  }
  if (Array.isArray(ep?.character_progressions)) {
    for (const prog of ep.character_progressions) {
      const cid = isRecord(prog) ? trimNonEmptyScalar(prog.characterId) : undefined;
      if (cid) presentIds.add(cid);
    }
  }
  const unitDisguiserIds = new Set<string>();
  const unitDisguiserFallback = new Map<string, { id: string; role: string }>();
  if (Array.isArray(matchedUnit?.functional_cast)) {
    for (const member of matchedUnit.functional_cast) {
      if (!isRecord(member)) continue;
      const cid = trimNonEmptyScalar(member.character_id ?? member.characterId);
      const role = trimNonEmptyScalar(
        member.role ?? member.functional_role ?? member.functionalRole,
      );
      if (cid) {
        presentIds.add(cid);
        if (role?.includes('伪装')) {
          unitDisguiserIds.add(cid);
          unitDisguiserFallback.set(cid, { id: cid, role });
        }
      }
    }
  }

  const out: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();
  if (Array.isArray(assetCards)) {
    for (const rawCard of assetCards) {
      if (!isRecord(rawCard) || (rawCard.type !== undefined && rawCard.type !== 'character'))
        continue;
      const id = trimNonEmptyScalar(rawCard.id);
      if (!id || seen.has(id) || (presentIds.size > 0 && !presentIds.has(id))) continue;
      const basics = isRecord(rawCard.basics) ? rawCard.basics : undefined;
      const functionalRole = trimNonEmptyScalar(basics?.functionalRole);
      const hasMasquerade =
        Array.isArray(rawCard.masqueradeIdentities) && rawCard.masqueradeIdentities.length > 0;
      if (!(functionalRole?.includes('伪装') || hasMasquerade || unitDisguiserIds.has(id)))
        continue;
      const personality = isRecord(rawCard.personality) ? rawCard.personality : undefined;
      const surface = trimNonEmptyScalar(personality?.surface);
      const innerTruth = trimNonEmptyScalar(personality?.innerTruth);
      seen.add(id);
      out.push({
        id,
        name: trimNonEmptyScalar(rawCard.name) ?? id,
        functionalRole: functionalRole ?? unitDisguiserFallback.get(id)?.role ?? '伪装人物',
        ...(surface ? { surface } : {}),
        ...(innerTruth ? { innerTruth } : {}),
      });
    }
  }
  for (const [id, fallback] of unitDisguiserFallback) {
    if (!seen.has(id)) {
      seen.add(id);
      out.push({ id, name: id, functionalRole: fallback.role });
    }
  }
  return out.slice(0, 6);
}
export function resolveDirectorEffectiveEpisodeIds(
  episodeId: string,
  mountedEpisodeIds?: readonly string[],
  initialArtifacts?: Record<string, unknown>,
): string[] {
  const fromArtifact = Array.isArray(initialArtifacts?.['mounted_episode_ids'])
    ? (initialArtifacts!['mounted_episode_ids'] as unknown[]).filter(
        (v): v is string => typeof v === 'string' && v.trim().length > 0,
      )
    : [];
  return Array.from(
    new Set(
      [...(mountedEpisodeIds ?? []), ...fromArtifact, episodeId]
        .map((id) => id.trim())
        .filter(Boolean),
    ),
  );
}
export function selectDirectorChapterNodes(
  sceneGraph: SceneGraph | undefined,
  episodeIds: readonly string[],
  episodeOutlines?: readonly EpisodeOutline[],
): SceneNode[] {
  if (!sceneGraph?.nodes?.length) return [];
  const epContext = episodeOutlines ? { episodes: episodeOutlines } : undefined;
  return sceneGraph.nodes.filter((n) =>
    episodeIds.some((epId) => isSceneInEpisode(n, epId, epContext)),
  );
}
export function buildDirectorSpatialAndWorldSimContext(args: {
  projectPath: string;
  episodeId: string;
  effectiveEpisodeIds: readonly string[];
  chapterNodes: readonly SceneNode[];
  sceneGraph?: SceneGraph;
  episodeOutlines?: readonly EpisodeOutline[];
  initialArtifacts: Record<string, unknown>;
  leaderBrief?: ChapterBrief;
}): string {
  const { projectPath, episodeId, chapterNodes, initialArtifacts } = args;
  const assetCards = Array.isArray(initialArtifacts['asset_cards'])
    ? (initialArtifacts['asset_cards'] as AssetCard[])
    : [];
  const cardIds = assetCards
    .map((c) => c?.id)
    .filter((id): id is string => typeof id === 'string' && id.length > 0);
  const rawRc = initialArtifacts['read_context'];
  const readContext = isRecord(rawRc)
    ? rawRc.context
      ? (rawRc.context as NativeReadContext)
      : 'h' in rawRc && 'pov' in rawRc
        ? (rawRc as unknown as NativeReadContext)
        : undefined
    : undefined;

  const payload: Record<string, unknown> = {};
  try {
    const atlasPreload = loadSafeAtlasPreloadSync({
      projectPath,
      readContext,
      chapterScenes: chapterNodes,
      assetCards,
      cardIds,
      atlasToolPayload: initialArtifacts['atlas_tool_payload'],
      sceneGraph: args.sceneGraph,
      episodeId,
      episodeOutlines: args.episodeOutlines,
      worldStateSnapshot: initialArtifacts['world_state_snapshot'],
      relationshipGraph: initialArtifacts['character_graph_edges'] as RelationshipGraph | undefined,
    });
    if (atlasPreload.hasActiveAtlas) {
      if (atlasPreload.spatialTacticalPacket)
        payload.spatialTacticalPacket = atlasPreload.spatialTacticalPacket;
      else if (atlasPreload.summaryText) payload.atlasSummary = atlasPreload.summaryText;
      if (atlasPreload.fogBoundaries?.length) payload.fogBoundaries = atlasPreload.fogBoundaries;
    }
  } catch {
    // Best-effort spatial preload.
  }

  const asArr = <T>(k: string) =>
    Array.isArray(initialArtifacts[k]) ? (initialArtifacts[k] as T[]) : undefined;
  const precomputedUndercurrents = asArr<UndercurrentCollisionItem>(
    'world_sim_v2_undercurrent_collisions',
  );
  const precomputedSubtexts = asArr<SceneAgendaSubtextItem>('world_sim_v2_scene_agenda_subtexts');

  const onStageCharIds = new Set<string>();
  const sceneLocationIds = new Set<string>();
  const charIds = new Set(assetCards.filter((c) => c?.type === 'character').map((c) => c.id));
  const locIds = new Set(assetCards.filter((c) => c?.type === 'location').map((c) => c.id));
  for (const ref of chapterNodes.flatMap((sc) => sc.assetRefs ?? [])) {
    if (charIds.has(ref)) onStageCharIds.add(ref);
    if (locIds.has(ref)) sceneLocationIds.add(ref);
  }

  const actorClocks = asArr<ActorAgendaClock>('world_sim_actor_agenda_clocks');
  const factionClocks = asArr<FactionWorldClock>('world_sim_faction_world_clocks');
  const ripples = asArr<CausalRipple>('world_sim_causal_ripples');
  const rawDays = initialArtifacts['world_sim_story_time_days'];
  const currentStoryTimeDays = typeof rawDays === 'number' ? rawDays : undefined;

  const undercurrentCollisions = precomputedUndercurrents?.length
    ? precomputedUndercurrents
    : actorClocks?.length || factionClocks?.length || ripples?.length
      ? compileUndercurrentCollisions({
          episodeId,
          episodeIds: args.effectiveEpisodeIds,
          currentStoryTimeDays,
          onStageCharacterIds: onStageCharIds,
          sceneLocationIds,
          actorClocks,
          factionClocks,
          ripples,
        })
      : undefined;
  if (undercurrentCollisions?.length) payload.undercurrentCollisions = undercurrentCollisions;

  const sceneAgendaSubtexts = precomputedSubtexts?.length
    ? precomputedSubtexts
    : assetCards.length > 0 &&
        (actorClocks?.length || ripples?.length || initialArtifacts['cognition_snapshot'])
      ? compileSceneAgendaSubtexts({
          assetCards,
          chapterScenes: chapterNodes,
          onStageCharacterIds: onStageCharIds,
          actorClocks,
          ripples,
          cognitionSnapshot: initialArtifacts['cognition_snapshot'],
          brief: args.leaderBrief,
        }).sceneAgendaSubtexts
      : undefined;
  if (sceneAgendaSubtexts?.length) payload.sceneAgendaSubtexts = sceneAgendaSubtexts;

  let directorAllowAdult = false;
  try {
    const cfg = loadProjectWritingRulesSync(projectPath, initialArtifacts);
    const ov = cfg
      ? extractChapterRuleOverrides(initialArtifacts, { projectPath, episodeId })
      : undefined;
    if (cfg) {
      directorAllowAdult = resolveEffectiveRatingTrack({
        bookDistributionProfile: cfg.bookDistributionProfile,
        chapterDistributionMode: ov?.distributionPolicy?.distributionMode,
      }).allowAdult;
    }
  } catch {
    // fail-closed all-ages
  }
  const dirEpistemic = resolveDirectorEpistemicContext({
    projectPath,
    initialArtifacts,
    leaderBrief: args.leaderBrief,
    assetCards,
    chapterNodes,
    onStageCharIds,
    readContext,
    allowAdult: directorAllowAdult,
  });
  if (dirEpistemic.epistemicPartitionMarkdown)
    payload.epistemicPartition = dirEpistemic.epistemicPartitionMarkdown;
  if (dirEpistemic.outdatedNpcAwareness?.length)
    payload.outdatedNpcAwareness = dirEpistemic.outdatedNpcAwareness;

  return Object.keys(payload).length === 0
    ? ''
    : ensureClosedPrivateCognitionTags(
        truncateCompactText(formatCompactPromptKv(payload), 2200),
        2200,
      );
}
export function buildDirectorWritingRulesAndContractContext(args: {
  projectPath: string;
  episodeId: string;
  initialArtifacts: Record<string, unknown>;
  tavernSovereignty?: TavernSovereigntyRuntimeOptions;
}): string {
  const { projectPath, episodeId, initialArtifacts } = args;
  const mutedSlots = resolveMutedClosureSlots(
    args.tavernSovereignty ?? readTavernSovereigntyFromArtifacts(initialArtifacts),
  );
  const payload: Record<string, unknown> = {};
  try {
    const rulesConfig = loadProjectWritingRulesSync(projectPath, initialArtifacts);
    if (rulesConfig) {
      const overrides = extractChapterRuleOverrides(initialArtifacts, { projectPath, episodeId });
      const ratingTrack = resolveEffectiveRatingTrack({
        bookDistributionProfile: rulesConfig.bookDistributionProfile,
        chapterDistributionMode: overrides?.distributionPolicy?.distributionMode,
      });
      payload.bookDistributionProfile = rulesConfig.bookDistributionProfile;
      payload.ratingTrack = { allowAdult: ratingTrack.allowAdult, track: ratingTrack.track };
      if (!mutedSlots.has('camera.D6')) {
        const customLexicon = rulesConfig.cameraDiscipline?.rhetoric?.projectCustomLexicon
          ?.filter((s: string) => s.trim())
          .slice(0, 6);
        if (customLexicon?.length) payload.customForbiddenLexicon = customLexicon;
      }
      if (
        !mutedSlots.has('camera.D4') &&
        rulesConfig.cameraDiscipline?.dialogue?.dialogueRatioTier
      ) {
        payload.dialogueRatioTier = rulesConfig.cameraDiscipline.dialogue.dialogueRatioTier;
      }
    }
  } catch {
    // Graceful fallback when rules file is absent or unreadable.
  }

  const creativeBrief = isRecord(initialArtifacts['creative_brief'])
    ? initialArtifacts['creative_brief']
    : undefined;
  const worldSetting = isRecord(initialArtifacts['world_setting'])
    ? initialArtifacts['world_setting']
    : undefined;
  const pickStrings = (val: unknown, cap = 6): string[] => {
    const list = trimNonEmptyStringList(val);
    if (list) return list.slice(0, cap);
    const single = trimNonEmptyScalar(val);
    return single ? [single] : [];
  };
  const lists: Array<[string, string[]]> = [
    ['commitments', pickStrings(creativeBrief?.commitments)],
    [
      'taboos',
      [...new Set([...pickStrings(creativeBrief?.taboos), ...pickStrings(worldSetting?.taboos)])],
    ],
    ['userConstraints', pickStrings(creativeBrief?.userConstraints)],
    ['worldConstitution', pickStrings(worldSetting?.world_constitution, 4)],
    ['worldGuardrails', pickStrings(worldSetting?.world_guardrails, 4)],
  ];
  for (const [k, vals] of lists) if (vals.length) payload[k] = vals;

  const styleContext = mutedSlots.has('prose_order')
    ? undefined
    : trimNonEmptyScalar(initialArtifacts['style_context']);
  if (styleContext) payload.styleContext = truncateCompactText(styleContext, 280);
  const prevTail = trimNonEmptyScalar(initialArtifacts['previous_chapter_tail']);
  if (prevTail)
    payload.previousChapterTail = prevTail.length > 300 ? `…${prevTail.slice(-300)}` : prevTail;

  return Object.keys(payload).length === 0
    ? ''
    : truncateCompactText(formatCompactPromptKv(payload), 1200);
}
export function projectActiveDecisionsForDirector(
  rawDecisions: unknown,
): Array<Record<string, unknown>> {
  if (!Array.isArray(rawDecisions)) return [];
  const validParsed: StoryDecision[] = [];
  const fallbackLoose: Array<Record<string, unknown>> = [];
  for (const item of rawDecisions) {
    if (!isRecord(item)) continue;
    const parsed = storyDecisionSchema.safeParse(item);
    if (parsed.success) {
      validParsed.push(parsed.data);
      continue;
    }
    const status = typeof item.status === 'string' ? item.status : undefined;
    if (status === 'superseded' || status === 'dropped') continue;
    if (item.id !== undefined || item.summary !== undefined) {
      const reason = trimNonEmptyScalar(item.reason);
      fallbackLoose.push({
        id: item.id,
        summary: item.summary,
        status: item.status,
        source: item.source,
        ...(reason ? { reason } : {}),
      });
    }
  }
  const collectByStatus = (status: 'decided' | 'open', cap: number) =>
    collectRelevantDecisions(validParsed, {
      status,
      newestFirst: true,
      includeEpisodeScoped: true,
    }).slice(0, cap);
  const activeParsed = [...collectByStatus('decided', 12), ...collectByStatus('open', 8)].map(
    (d) => ({
      id: d.id,
      summary: d.summary,
      status: d.status,
      source: d.source,
      ...(d.reason ? { reason: d.reason } : {}),
    }),
  );
  return [...activeParsed, ...fallbackLoose];
}
export function buildDirectorClimaxDirectiveContext(args: {
  episodeId: string;
  mountedEpisodeIds?: readonly string[];
  episodeOutlines?: readonly EpisodeOutline[];
  initialArtifacts: Record<string, unknown>;
  sceneGraph?: SceneGraph;
  leaderBrief?: ChapterBrief;
  allowAdult?: boolean;
}): string {
  const {
    episodeId,
    mountedEpisodeIds,
    episodeOutlines,
    initialArtifacts,
    sceneGraph,
    leaderBrief,
  } = args;
  const {
    ep,
    matchedUnit,
    unitRef,
    structureStrictness,
    freeformOverride,
    intentionalVarianceReason,
  } = resolveDirectorEpisodeOutlineContext({ episodeId, episodeOutlines, initialArtifacts });
  const unitPhase = ep ? normalizeUnitPhase(ep.unit_phase) : undefined;
  const conflictChain = isRecord(ep?.conflict_chain) ? ep.conflict_chain : undefined;
  const twistType = trimNonEmptyScalar(conflictChain?.twist_type);
  const climaxStakesCard = nonEmptyRecord(ep?.climax_stakes_card);

  const effectiveEpisodeIds = resolveDirectorEffectiveEpisodeIds(
    episodeId,
    mountedEpisodeIds,
    initialArtifacts,
  );
  const chapterNodes = selectDirectorChapterNodes(sceneGraph, effectiveEpisodeIds, episodeOutlines);
  const chapterSceneIds = new Set(chapterNodes.map((n) => n.id));
  const climaxSceneIds = chapterNodes
    .filter(
      (n) => n.pacingRole === 'climax' || n.role === 'core-anchor' || n.outcomeType === '反转',
    )
    .map((n) => n.id);

  const hasLeaderClimaxIntent = Boolean(leaderBrief?.climaxAndTwistPlan);
  const isClimaxTriggered = Boolean(
    unitPhase === 'climax' ||
      unitPhase === 'harvest' ||
      climaxStakesCard ||
      twistType ||
      climaxSceneIds.length > 0 ||
      hasLeaderClimaxIntent,
  );
  const hasFreeformGuardrail = Boolean(
    freeformOverride || intentionalVarianceReason || structureStrictness === 'literary_freeform',
  );
  if (!isClimaxTriggered && !hasFreeformGuardrail) return '';

  const freeformGuardrail = hasFreeformGuardrail
    ? {
        ...(structureStrictness ? { structureStrictness } : {}),
        ...(freeformOverride ? { freeformOverride: true } : {}),
        ...(intentionalVarianceReason ? { intentionalVarianceReason } : {}),
        directive: isClimaxTriggered
          ? '命中自由破格/刻意留白声明：严禁拉回标准爽文钩子、严禁强行拔高或填满高潮四重结算，同等尊重惨胜/无功而返/静水深流留白/黑色幽默。'
          : '命中自由破格/刻意留白声明：严禁拉回标准爽文钩子或硬套高潮模板，普通章保持自然呼吸并省略 climaxAndTwistPlan。',
      }
    : undefined;
  if (!isClimaxTriggered) return formatCompactPromptKv({ freeformGuardrail });

  const sixSteps = matchedUnit ? normalizeStoryUnitSixSteps(matchedUnit) : undefined;
  const suppliesPrerequisiteFor = Array.isArray(matchedUnit?.supplies_prerequisite_for)
    ? trimNonEmptyStringList(matchedUnit.supplies_prerequisite_for)
    : undefined;
  const antiBlockLock = nonEmptyRecord(matchedUnit?.anti_block_lock);
  const antiDeflationRenewal = nonEmptyRecord(matchedUnit?.anti_deflation_renewal);
  const causalPrerequisites =
    suppliesPrerequisiteFor || antiBlockLock || antiDeflationRenewal
      ? {
          ...(suppliesPrerequisiteFor ? { suppliesPrerequisiteFor } : {}),
          ...(antiBlockLock ? { antiBlockLock } : {}),
          ...(antiDeflationRenewal ? { antiDeflationRenewal } : {}),
        }
      : undefined;

  const blockedIds =
    args.allowAdult === true
      ? undefined
      : collectBlockedAdultIds({
          ...initialArtifacts,
          ...(episodeOutlines ? { episode_outlines: episodeOutlines } : {}),
          ...(sceneGraph ? { scene_graph: sceneGraph } : {}),
        });
  const uncollectedPromises = collectUncollectedPromisesForDirector(
    initialArtifacts['promise_registry'] as PromiseRegistry | undefined,
    chapterSceneIds,
    episodeId,
    { allowAdult: args.allowAdult === true, ...blockedIds },
  );
  const inSceneDisguisers = collectInSceneDisguisersForDirector({
    assetCards: initialArtifacts['asset_cards'],
    chapterNodes,
    ep,
    matchedUnit,
  });
  const plotRuler = compactPlotRulerForDirector(initialArtifacts['creative_brief']);
  const unitTitle = trimNonEmptyScalar(matchedUnit?.title);
  const plotMode = trimNonEmptyScalar(matchedUnit?.plot_mode);

  return formatCompactPromptKv({
    ...(unitPhase ? { unitPhase } : {}),
    ...(unitRef ? { unitRef } : {}),
    ...(unitTitle ? { unitTitle } : {}),
    ...(plotMode ? { plotMode } : {}),
    ...(sixSteps && Object.keys(sixSteps).length > 0 ? { sixSteps } : {}),
    ...(causalPrerequisites ? { causalPrerequisites } : {}),
    ...(climaxStakesCard ? { climaxStakesCard } : {}),
    ...(conflictChain ? { conflictChain } : {}),
    ...(climaxSceneIds.length > 0 ? { climaxSceneIds } : {}),
    ...(uncollectedPromises.length > 0 ? { uncollectedPromises } : {}),
    ...(inSceneDisguisers.length > 0 ? { inSceneDisguisers } : {}),
    ...(plotRuler ? { plotRuler } : {}),
    ...(freeformGuardrail ? { freeformGuardrail } : {}),
    settlementDiscipline:
      'payoffSettlement 严禁四选全满，强制只挑最贴合味道的 1-2 项写透，其余留空（禁路人围观倒吸凉气复读）；同等尊重惨胜/无功而返/静水深流留白/黑色幽默。',
    ...(hasLeaderClimaxIntent ? { leaderClimaxAndTwistPlan: leaderBrief!.climaxAndTwistPlan } : {}),
  });
}
export function buildProjectTheme(project: ChapterChainProjectInput): ProjectThemeInput | null {
  const declaredThemes = Array.from(
    new Set(
      [
        trimNonEmptyScalar(project.project_theme),
        trimNonEmptyScalar(project.creative_brief?.theme),
      ].filter((v): v is string => Boolean(v)),
    ),
  );
  const themeMappings: ProjectThemeInput['themeMappings'] = [];
  if (Array.isArray(project.asset_cards)) {
    for (const card of project.asset_cards) {
      if (
        !isRecord(card) ||
        card.type !== 'visual_motif' ||
        typeof card.id !== 'string' ||
        !card.id
      )
        continue;
      if (!isRecord(card.themeMapping)) continue;
      const surface = trimNonEmptyScalar(card.themeMapping.surface);
      const middle = trimNonEmptyScalar(card.themeMapping.middle);
      const deep = trimNonEmptyScalar(card.themeMapping.deep);
      if (surface || middle || deep) {
        themeMappings.push({
          cardId: card.id,
          cardName: typeof card.name === 'string' ? card.name : card.id,
          ...(surface ? { surface } : {}),
          ...(middle ? { middle } : {}),
          ...(deep ? { deep } : {}),
        });
      }
    }
  }
  const briefObj = isRecord(project.creative_brief) ? project.creative_brief : undefined;
  const coreSellingPoint = trimNonEmptyScalar(briefObj?.core_selling_point);
  const readerDesireSubstitute = trimNonEmptyScalar(briefObj?.reader_desire_substitute);
  const primaryPlotModes = trimNonEmptyStringList(briefObj?.primary_plot_modes);
  const sellingPointKeywords = trimNonEmptyStringList(briefObj?.selling_point_keywords);
  if (
    !declaredThemes.length &&
    !themeMappings.length &&
    !coreSellingPoint &&
    !readerDesireSubstitute &&
    !primaryPlotModes &&
    !sellingPointKeywords
  )
    return null;
  return {
    declaredThemes,
    themeMappings,
    ...(coreSellingPoint ? { coreSellingPoint } : {}),
    ...(readerDesireSubstitute ? { readerDesireSubstitute } : {}),
    ...(primaryPlotModes ? { primaryPlotModes } : {}),
    ...(sellingPointKeywords ? { sellingPointKeywords } : {}),
  };
}
export interface CompiledChapterStoryContext {
  effectiveEpisodeIds: string[];
  chapterNodes: SceneNode[];
  spatialAndWorldSimContext: string;
  writingRulesAndContractContext: string;
  climaxDirectiveContext: string;
  activeDecisions: Array<Record<string, unknown>>;
  mutedClosureSlots?: readonly string[];
  readonly deliveryReceipt?: ContextDeliveryReceipt;
}
export function compileSovereignAntiAiWorkshopBlock(args: {
  enabled: boolean;
  dimensions?: NonNullable<Parameters<typeof compileAntiAiCraftWorkshopRules>[0]>['dimensions'];
  tavernSovereignty?: TavernSovereigntyRuntimeOptions | null;
}): string {
  return !args.enabled || resolveMutedClosureSlots(args.tavernSovereignty).has('anti_ai_slop')
    ? ''
    : compileAntiAiCraftWorkshopRules({ dimensions: args.dimensions });
}
export function compileSovereignWriterChapterRules(
  config: WritingRulesConfig,
  options?: CompileWriterChapterRulesOptions & {
    tavernSovereignty?: TavernSovereigntyRuntimeOptions | null;
  },
): CompiledWriterChapterRules {
  const sovereignty = options?.tavernSovereignty;
  const mutedSlots = resolveMutedClosureSlots(sovereignty);
  const pureProse = isPureProsePhase2Active(sovereignty);
  if (!sovereignty || (mutedSlots.size === 0 && !pureProse))
    return compileWriterChapterRules(config, options);
  const mergedMuted = options?.sovereignty?.mutedSlots
    ? new Set([...options.sovereignty.mutedSlots, ...mutedSlots])
    : mutedSlots;
  return compileWriterChapterRules(config, {
    ...options,
    sovereignty: {
      mutedSlots: mergedMuted,
      pureProse: pureProse || options?.sovereignty?.pureProse === true,
    },
  });
}

/** Canonical single-source chapter story context compiler for Director & Stage 1 (Context Compile). */
export function compileChapterStoryContext(args: {
  projectPath: string;
  episodeId: string;
  mountedEpisodeIds?: readonly string[];
  episodeOutlines?: readonly EpisodeOutline[];
  sceneGraph?: SceneGraph;
  initialArtifacts: Record<string, unknown>;
  leaderBrief?: ChapterBrief;
  tavernSovereignty?: TavernSovereigntyRuntimeOptions;
}): CompiledChapterStoryContext {
  const effectiveEpisodeIds = resolveDirectorEffectiveEpisodeIds(
    args.episodeId,
    args.mountedEpisodeIds,
    args.initialArtifacts,
  );
  const chapterNodes = selectDirectorChapterNodes(
    args.sceneGraph,
    effectiveEpisodeIds,
    args.episodeOutlines,
  );
  const mutedSlots = resolveMutedClosureSlots(
    args.tavernSovereignty ?? readTavernSovereigntyFromArtifacts(args.initialArtifacts),
  );
  const spatialAndWorldSimContext = buildDirectorSpatialAndWorldSimContext({
    ...args,
    effectiveEpisodeIds,
    chapterNodes,
  });
  const writingRulesAndContractContext = buildDirectorWritingRulesAndContractContext(args);
  const climaxDirectiveContext = buildDirectorClimaxDirectiveContext({ ...args });
  const activeDecisions = projectActiveDecisionsForDirector(
    args.initialArtifacts['story_decisions'],
  );
  const mutedClosureSlots = mutedSlots.size > 0 ? Array.from(mutedSlots) : undefined;
  const matchedEp = args.episodeOutlines?.find((e) => e?.id === args.episodeId);
  const styleExemplarDelivery = args.initialArtifacts['style_exemplar_delivery_summary']
    ? undefined
    : compileStyleExemplarPromptBundle({
        projectPath: args.projectPath,
        artifacts: args.initialArtifacts,
        allowAdult: args.initialArtifacts['allow_adult'] === true,
        tavernSovereignty: args.tavernSovereignty,
        chapterOrdinal: typeof matchedEp?.index === 'number' ? matchedEp.index : undefined,
        chapterBrief: args.leaderBrief,
        storyPlan: chapterNodes,
        episodeOutline: matchedEp,
      }).deliverySummary;
  const deliveryReceipt = buildContextDeliveryReceipt({
    episodeId: args.episodeId,
    effectiveEpisodeIds,
    chapterNodes,
    spatialAndWorldSimContext,
    writingRulesAndContractContext,
    climaxDirectiveContext,
    activeDecisions,
    mutedClosureSlots,
    ...(styleExemplarDelivery ? { styleExemplarDelivery } : {}),
    initialArtifacts: args.initialArtifacts,
  });
  return {
    effectiveEpisodeIds,
    chapterNodes,
    spatialAndWorldSimContext,
    writingRulesAndContractContext,
    climaxDirectiveContext,
    activeDecisions,
    ...(mutedClosureSlots ? { mutedClosureSlots } : {}),
    deliveryReceipt,
  };
}
export const CANONICAL_CHAPTER_STAGE_IDS = [
  'context-compile',
  'brief-plan',
  'draft',
  'static-lint',
  'adjudicate-polish',
  'persist',
  'async-refresh',
] as const;
export type CanonicalChapterStageId = (typeof CANONICAL_CHAPTER_STAGE_IDS)[number];
export interface CanonicalChapterStageDescriptor {
  readonly stageIndex: 1 | 2 | 3 | 4 | 5 | 6 | 7;
  readonly stageId: CanonicalChapterStageId;
  readonly label: string;
  readonly nodeIds: readonly string[];
}
export const CANONICAL_SEVEN_STAGE_PIPELINE: readonly CanonicalChapterStageDescriptor[] = [
  {
    stageIndex: 1,
    stageId: 'context-compile',
    label: '1. Context Compile',
    nodeIds: ['prepare-chapter-session', 'story-context-compiler', 'director-agent'],
  },
  {
    stageIndex: 2,
    stageId: 'brief-plan',
    label: '2. Brief/Plan',
    nodeIds: ['brief-plan', 'brief-compiler-node', 'brief-reviewer-node'],
  },
  {
    stageIndex: 3,
    stageId: 'draft',
    label: '3. Draft',
    nodeIds: ['draft-write', 'revision-optimizer-node', 'draft-writer-agent'],
  },
  {
    stageIndex: 4,
    stageId: 'static-lint',
    label: '4. Static L1-L4 Lint',
    nodeIds: ['revision-guard', 'deterministic-lint', 'revision-guard-agent', 'lint-node'],
  },
  {
    stageIndex: 5,
    stageId: 'adjudicate-polish',
    label: '5. Single Adjudicate/Polish',
    nodeIds: [
      'quality-review',
      'route-decide',
      'multi-review-agent',
      'completeness-verify-node',
      'route-agent',
      'adjudicator-agent',
    ],
  },
  {
    stageIndex: 6,
    stageId: 'persist',
    label: '6. Persist',
    nodeIds: ['post-write-settle', 'story-sync-agent', 'feedback-ledger-node'],
  },
  {
    stageIndex: 7,
    stageId: 'async-refresh',
    label: '7. Async SDK-NWM Refresh',
    nodeIds: [
      'post-write-extract',
      'world-extractor-physical',
      'world-extractor-cognitive',
      'world-extractor-emotional',
      'world-extractor-relational',
      'world-extractor-factional',
      'world-merge-node',
      'emotion-verify-node',
      'promise-emergence-node',
      'arc-emergence-node',
      'chapter-summary-node',
      'storytime-drift-node',
      'mention-ledger-node',
    ],
  },
] as const;

export function mapNodeToCanonicalChapterStage(nodeId: string): CanonicalChapterStageId | null {
  return CANONICAL_SEVEN_STAGE_PIPELINE.find((s) => s.nodeIds.includes(nodeId))?.stageId ?? null;
}
