import {
  resolveSceneEpisodeIds,
  resolveSceneLocationIds,
} from '@closure/shared-contracts/renderer';
import { useEffect, useMemo, useState } from 'react';
import {
  VISUAL_ASSET_CLASSES,
  VISUAL_CADENCE_PRESETS,
  VISUAL_DIRECTOR_POLICIES,
  type VisualAssetClass,
  type VisualCadencePreset,
  type VisualDirectorPolicy,
  type VisualOpportunityCandidate,
} from '@closure/shared-contracts';
import { Badge, Button, Field, Select } from '../../../../shared/components/fluent';
import { visualStudioApi } from '../../../../shared/api/visualStudioApi';
import { useAppStore } from '../../../../shared/store/appStore';
import { useVisualStudioStore } from '../../../../shared/store/visualStudioStore';
import { isSandboxShowcaseMeta } from '../../../tour/sandboxGuard';
import { buildDirectorCandidatePrompt, estimateVisualBatchAnlas } from './visualStudioWave6Helpers';
import { formatVisualDirectorCandidateRationale } from './visualDirectorI18n';
import type { LoadIntoComposerTabPayload } from './visualStudioDraftStore';
import { AlertBanner } from '../../../../shared/components/feedback';

export interface VisualDirectorBoardProps {
  projectId: string;
  onEnqueuedProposal?: () => void;
  onLoadIntoComposerTab?: (payload: LoadIntoComposerTabPayload) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

const POLICY_LABEL_KEY: Record<VisualDirectorPolicy, string> = {
  auto_propose: 'imageStudio.workbench.director.policyAutoPropose',
  milestone_only: 'imageStudio.workbench.director.policyMilestoneOnly',
  manual_only: 'imageStudio.workbench.director.policyManualOnly',
};

const CADENCE_LABEL_KEY: Record<VisualCadencePreset, string> = {
  balanced_webnovel: 'imageStudio.workbench.director.cadenceBalanced',
  illustrated_light_novel: 'imageStudio.workbench.director.cadenceLightNovel',
  milestone_cg_only: 'imageStudio.workbench.director.cadenceMilestone',
  minimal_cover_avatars: 'imageStudio.workbench.director.cadenceMinimal',
};

function mapAssetClassToOperationKind(assetClass: VisualAssetClass) {
  if (assetClass === 'book_cover' || assetClass === 'volume_cover') return 'cover_render' as const;
  if (assetClass === 'lighting_variant') return 'img2img' as const;
  return 'generate' as const;
}

const EMPTY_ASSET_CARDS: Record<string, unknown>[] = [];
const EMPTY_RECORD: Record<string, unknown> = {};

function resolveCardCharacterTier(
  card: Record<string, unknown>,
): 'S' | 'A' | 'B' | 'C' | undefined {
  const direct = card.characterTier;
  if (direct === 'S' || direct === 'A' || direct === 'B' || direct === 'C') return direct;
  const nested = (card.fields as Record<string, unknown> | undefined)?.characterTier;
  if (nested === 'S' || nested === 'A' || nested === 'B' || nested === 'C') return nested;
  const legacy = card.tier;
  if (legacy === 'S' || legacy === 'A' || legacy === 'B' || legacy === 'C') return legacy;
  if (legacy === 'core') return 'A';
  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function mapSubjectKind(
  subjectKind: VisualOpportunityCandidate['subjectKind'],
):
  | 'project'
  | 'volume'
  | 'character'
  | 'location'
  | 'item'
  | 'organization'
  | 'scene'
  | 'chapter'
  | 'atlas_map' {
  return subjectKind;
}

/** Smart Visual Director Production Board. */
export function VisualDirectorBoard({
  projectId,
  onEnqueuedProposal,
  onLoadIntoComposerTab,
  t,
}: VisualDirectorBoardProps) {
  const policy = useVisualStudioStore((s) => s.visualDirectorPolicy);
  const cadence = useVisualStudioStore((s) => s.visualDirectorCadence);
  const plan = useVisualStudioStore((s) => s.visualDirectorPlan);
  const loading = useVisualStudioStore((s) => s.visualDirectorLoading);
  const error = useVisualStudioStore((s) => s.visualDirectorError);
  const stylePacks = useVisualStudioStore((s) => s.visualStylePacks);
  const visualAssets = useVisualStudioStore((s) => s.visualAssets);
  const currentProject = useAppStore((s) => s.currentProject);
  const isReadOnly = isSandboxShowcaseMeta(currentProject);
  const novelChapters = useAppStore((s) => s.novelChapters);
  const creativeFields = useAppStore((s) => {
    const raw = s.creativeFields;
    return raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : EMPTY_RECORD;
  });
  const sceneGraphCommitted = useAppStore((s) => s.sceneGraphCommitted);
  const assetCards = useAppStore((s) => {
    const raw = s as { creativeFields?: { asset_cards?: unknown }; assetCards?: unknown };
    if (Array.isArray(raw.assetCards)) return raw.assetCards as Record<string, unknown>[];
    if (Array.isArray(raw.creativeFields?.asset_cards)) {
      return raw.creativeFields.asset_cards as Record<string, unknown>[];
    }
    return EMPTY_ASSET_CARDS;
  });

  const refreshVisualDirectorPlan = useVisualStudioStore((s) => s.refreshVisualDirectorPlan);
  const runVisualDirectorAssessment = useVisualStudioStore((s) => s.runVisualDirectorAssessment);
  const updateVisualDirectorPolicy = useVisualStudioStore((s) => s.updateVisualDirectorPolicy);
  const updateVisualDirectorCadence = useVisualStudioStore((s) => s.updateVisualDirectorCadence);
  const dismissVisualDirectorCandidate = useVisualStudioStore(
    (s) => s.dismissVisualDirectorCandidate,
  );
  const refreshVisualOperationQueue = useVisualStudioStore((s) => s.refreshVisualOperationQueue);

  const [classFilter, setClassFilter] = useState<'all' | VisualAssetClass>('all');
  const [tierFilter, setTierFilter] = useState<'all' | 'S' | 'A' | 'B' | 'C'>('all');
  const [enqueuedIds, setEnqueuedIds] = useState<Record<string, boolean>>({});
  const [statusMessage, setStatusMessage] = useState('');

  useEffect(() => {
    if (!projectId) return;
    if (!plan && typeof refreshVisualDirectorPlan === 'function') {
      void refreshVisualDirectorPlan(projectId);
    }
  }, [projectId, plan, refreshVisualDirectorPlan]);

  const handleAssess = async () => {
    setStatusMessage('');

    const activeVisualAssets = visualAssets.filter((a) => !a.deletedAt);
    const assetMatchesSubject = (
      asset: (typeof activeVisualAssets)[number],
      id: string,
    ): boolean => {
      const needle = id.toLowerCase();
      return (
        asset.assetId.toLowerCase().includes(needle) ||
        asset.relativePath.toLowerCase().includes(needle)
      );
    };

    // 1. Relationship graph degree per character card
    const relGraph = asRecord(creativeFields.relationship_graph);
    const relEdges = Array.isArray(relGraph?.edges) ? relGraph.edges : [];
    const graphDegreeByCard = new Map<string, number>();
    for (const edgeRaw of relEdges) {
      const edge = asRecord(edgeRaw);
      if (!edge) continue;
      for (const endpoint of [edge.from, edge.to, edge.source, edge.target]) {
        if (typeof endpoint === 'string' && endpoint.trim()) {
          const normalized = endpoint.replace(/^rel-/, '');
          graphDegreeByCard.set(normalized, (graphDegreeByCard.get(normalized) ?? 0) + 1);
        }
      }
    }

    // 2. Scene graph nodes -> per-character episode counts, per-location scene counts, per-episode summaries
    const rawSceneGraph = asRecord(sceneGraphCommitted?.graph ?? creativeFields.scene_graph);
    const sceneNodes = Array.isArray(rawSceneGraph?.nodes)
      ? rawSceneGraph.nodes.map(asRecord).filter((n): n is Record<string, unknown> => Boolean(n))
      : [];

    const charEpisodesByCard = new Map<string, Set<string>>();
    const locationSceneCount = new Map<string, number>();
    const scenesByEpisode = new Map<string, Record<string, unknown>[]>();

    const knownLocationCardIds = new Set(
      assetCards
        .filter((c) => c.type === 'location' && typeof c.id === 'string')
        .map((c) => c.id as string),
    );
    for (const node of sceneNodes) {
      const epKey = resolveSceneEpisodeIds(node)[0] ?? String(node.chapterId ?? node.id ?? '');
      if (epKey) {
        const list = scenesByEpisode.get(epKey) ?? [];
        list.push(node);
        scenesByEpisode.set(epKey, list);
      }
      for (const locRef of resolveSceneLocationIds(node, { locationCardIds: knownLocationCardIds }))
        locationSceneCount.set(locRef, (locationSceneCount.get(locRef) ?? 0) + 1);
      const refs = Array.isArray(node.assetRefs) ? node.assetRefs : [];
      for (const ref of refs) {
        if (typeof ref !== 'string' || !ref.trim()) continue;
        const episodes = charEpisodesByCard.get(ref) ?? new Set<string>();
        episodes.add(epKey || String(node.id ?? 'scene'));
        charEpisodesByCard.set(ref, episodes);
      }
    }

    // 3. Outline phases -> volumes & hub locations
    const outlineDoc = asRecord(creativeFields.outline);
    const rawPhases = Array.isArray(outlineDoc?.phases)
      ? outlineDoc.phases.map(asRecord).filter((p): p is Record<string, unknown> => Boolean(p))
      : [];
    const hubLocationIds = new Set<string>();
    const laterVolumeLocationIds = new Set<string>();

    const volumes = rawPhases.map((phase, idx) => {
      const volumeId = String(phase.id ?? `vol-${idx + 1}`);
      const locRefs = Array.isArray(phase.map_location_refs)
        ? phase.map_location_refs.filter(
            (r): r is string => typeof r === 'string' && r.trim().length > 0,
          )
        : [];
      for (const locId of locRefs) {
        hubLocationIds.add(locId);
        if (idx > 0) laterVolumeLocationIds.add(locId);
      }
      const hasVolumeCover = activeVisualAssets.some(
        (a) =>
          assetMatchesSubject(a, volumeId) &&
          (a.assetId.toLowerCase().includes('cover') ||
            a.relativePath.toLowerCase().includes('cover')),
      );
      return {
        volumeId,
        index: idx + 1,
        title: String(
          phase.title ?? t('imageStudio.workbench.director.defaultVolumeTitle', { index: idx + 1 }),
        ),
        hasVolumeCover,
        isNewMapArc: idx > 0 || Boolean(phase.map_transition_trigger),
        ...(typeof phase.protagonist_tier_identity === 'string'
          ? { protagonistTierIdentity: phase.protagonist_tier_identity }
          : {}),
        ...(locRefs.length > 0 ? { mapLocationRefs: locRefs } : {}),
      };
    });

    // 4. Episode outlines + novel chapters -> enriched DirectorChapterInput[]
    const rawEpisodes = Array.isArray(creativeFields.episode_outlines)
      ? creativeFields.episode_outlines
          .map(asRecord)
          .filter((ep): ep is Record<string, unknown> => Boolean(ep))
      : [];

    const tierByCardId = new Map<string, 'S' | 'A' | 'B' | 'C'>();
    const locationCardIds = new Set(
      assetCards
        .filter((c) => c.type === 'location')
        .map((c) => String(c.id ?? ''))
        .filter(Boolean),
    );
    for (const c of assetCards) {
      if (c.type !== 'character') continue;
      const cid = String(c.id ?? c.name ?? '');
      const resolved = resolveCardCharacterTier(c);
      if (cid && resolved) tierByCardId.set(cid, resolved);
    }

    const chaptersSource =
      rawEpisodes.length > 0
        ? rawEpisodes.map((ep, idx) => {
            const epId = String(ep.id ?? `ep-${idx + 1}`);
            const ordinal =
              typeof ep.index === 'number' && Number.isFinite(ep.index) ? ep.index + 1 : idx + 1;
            const epScenes = scenesByEpisode.get(epId) ?? [];
            const presentIds = Array.from(
              new Set(
                epScenes.flatMap((sn) =>
                  Array.isArray(sn.assetRefs)
                    ? sn.assetRefs.filter((r): r is string => typeof r === 'string')
                    : [],
                ),
              ),
            );
            const presentChars = presentIds.filter((id) => !locationCardIds.has(id));
            const primaryLocationId = presentIds.find((id) => locationCardIds.has(id));
            const combinedSummary = [
              typeof ep.title === 'string' ? ep.title : '',
              typeof ep.summary === 'string' ? ep.summary : '',
              typeof ep.core_event === 'string' ? ep.core_event : '',
              ...epScenes.map((sn) => `${String(sn.title ?? '')} ${String(sn.summary ?? '')}`),
            ]
              .filter(Boolean)
              .join(' ');
            const isClimax =
              ep.unit_phase === 'climax' ||
              ep.selling_point_beat === true ||
              epScenes.some((sn) => sn.pacingRole === '高潮' || sn.role === 'climax');
            return {
              chapterId: epId,
              ...(typeof ep.phase_ref === 'string' ? { volumeId: ep.phase_ref } : {}),
              ordinal,
              title: String(
                ep.title ??
                  t('imageStudio.workbench.director.defaultChapterTitle', { index: ordinal }),
              ),
              isOpeningHookChapter: ordinal <= 3,
              isStoryUnitClimax: isClimax,
              isVolumeClimax: ep.unit_phase === 'climax' && ordinal >= 6,
              hasMajorTwist: /反转|背刺|撕面|揭晓|真相|伪装|twist|betrayal|reveal/i.test(
                combinedSummary,
              ),
              summaryText: combinedSummary,
              presentCharacterIds: presentChars,
              presentCharacterTiers: presentChars
                .map((id) => tierByCardId.get(id))
                .filter((tier): tier is 'S' | 'A' | 'B' | 'C' => Boolean(tier)),
              ...(primaryLocationId ? { primaryLocationId } : {}),
            };
          })
        : (novelChapters ?? []).map((ch, idx) => ({
            chapterId: ch.id,
            ordinal: idx + 1,
            title:
              ch.title ||
              t('imageStudio.workbench.director.defaultChapterTitle', { index: idx + 1 }),
            isOpeningHookChapter: idx < 3,
          }));

    const currentStoryOrdinal = Math.max(1, Math.min(3, chaptersSource.length || 1));

    // 5. Characters with validated characterTier + evolutionStages + masqueradeIdentities + existing asset bindings
    const characters = assetCards
      .filter((c) => c.type === 'character')
      .map((c) => {
        const cardId = String(c.id ?? c.name ?? 'char');
        const resolvedTier = resolveCardCharacterTier(c);
        const sceneEpCount = charEpisodesByCard.get(cardId)?.size ?? 0;
        const appearanceChapterCount =
          typeof c.appearanceChapterCount === 'number'
            ? c.appearanceChapterCount
            : sceneEpCount > 0
              ? sceneEpCount
              : resolvedTier === 'S'
                ? Math.max(10, chaptersSource.length)
                : resolvedTier === 'A'
                  ? 6
                  : resolvedTier === 'B'
                    ? 4
                    : 1;
        const graphDegree =
          typeof c.graphDegree === 'number'
            ? c.graphDegree
            : (graphDegreeByCard.get(cardId) ??
              (Array.isArray(c.relationships) ? c.relationships.length : 0));

        const charAssets = activeVisualAssets.filter(
          (a) =>
            assetMatchesSubject(a, cardId) &&
            a.blurOverride !== 'force_blur' &&
            a.rail !== 'adult_only',
        );
        const hasCharacterSheet = charAssets.some(
          (a) =>
            a.assetId.toLowerCase().includes('sheet') ||
            a.relativePath.toLowerCase().includes('sheet'),
        );
        const hasPortrait = charAssets.some(
          (a) =>
            a.assetId.toLowerCase().includes('portrait') ||
            a.relativePath.toLowerCase().includes('portrait'),
        );
        const hasAvatar = charAssets.some(
          (a) =>
            a.assetId.toLowerCase().includes('avatar') ||
            a.relativePath.toLowerCase().includes('avatar'),
        );

        const evolutionStages = Array.isArray(c.evolutionStages)
          ? c.evolutionStages
              .map(asRecord)
              .filter((st): st is Record<string, unknown> =>
                Boolean(st && typeof st.stageId === 'string'),
              )
              .map((st) => ({
                stageId: String(st.stageId),
                label: String(st.label ?? st.stageId),
                activeAtCurrentOrdinal: st.status === 'active',
                isFutureSpoiler: st.status === 'planned' || st.visibility === 'author_only',
                hasVisualVariant: activeVisualAssets.some((a) =>
                  assetMatchesSubject(a, String(st.stageId)),
                ),
              }))
          : undefined;

        const masqueradeIdentities = Array.isArray(c.masqueradeIdentities)
          ? c.masqueradeIdentities
              .map(asRecord)
              .filter((m): m is Record<string, unknown> =>
                Boolean(m && typeof m.personaId === 'string'),
              )
              .map((m) => {
                const revealMatch =
                  typeof m.plannedRevealEpisodeRef === 'string'
                    ? m.plannedRevealEpisodeRef.match(/(\d+)/)
                    : null;
                const revealedAtOrdinal = revealMatch ? Number(revealMatch[1]) : undefined;
                const personaId = String(m.personaId);
                return {
                  personaId,
                  publicLabel: String(m.codename ?? m.publicMask ?? personaId),
                  ...(revealedAtOrdinal !== undefined ? { revealedAtOrdinal } : {}),
                  currentOrdinal: currentStoryOrdinal,
                  hasPublicMaskPortrait: activeVisualAssets.some((a) =>
                    assetMatchesSubject(a, personaId),
                  ),
                  hasTrueFormPortrait: false,
                };
              })
          : undefined;

        return {
          cardId,
          name: String(c.name ?? t('imageStudio.workbench.director.unnamedCharacter')),
          ...(resolvedTier ? { tier: resolvedTier } : {}),
          appearanceChapterCount,
          graphDegree,
          hasCharacterSheet,
          hasPortrait,
          hasAvatar,
          ...(evolutionStages && evolutionStages.length > 0 ? { evolutionStages } : {}),
          ...(masqueradeIdentities && masqueradeIdentities.length > 0
            ? { masqueradeIdentities }
            : {}),
        };
      });

    // 6. Locations with real scene counts + existing master background + lighting variant hints
    const locations = assetCards
      .filter((c) => c.type === 'location')
      .map((c) => {
        const cardId = String(c.id ?? c.name ?? 'loc');
        const countedScenes = locationSceneCount.get(cardId) ?? 0;
        const isHub = hubLocationIds.has(cardId);
        const sceneCount =
          typeof c.sceneCount === 'number'
            ? c.sceneCount
            : countedScenes > 0
              ? countedScenes
              : isHub
                ? 4
                : 1;
        const masterBgAsset = activeVisualAssets.find(
          (a) =>
            assetMatchesSubject(a, cardId) &&
            (a.assetId.toLowerCase().includes('master') ||
              a.assetId.toLowerCase().includes('bg') ||
              a.relativePath.toLowerCase().includes('master') ||
              a.relativePath.toLowerCase().includes('backdrop')),
        );
        const requestedLightingConditions = masterBgAsset
          ? [
              {
                conditionId: 'rain-night',
                labelZh: t('imageStudio.workbench.director.defaultLightingLabel'),
                weatherOrTime: 'rainstorm night',
                alreadyGenerated: activeVisualAssets.some(
                  (a) =>
                    assetMatchesSubject(a, cardId) &&
                    (a.derivationKind === 'lighting_variant' ||
                      a.assetId.toLowerCase().includes('night')),
                ),
              },
            ]
          : undefined;
        return {
          cardId,
          name: String(c.name ?? t('imageStudio.workbench.director.unnamedLocation')),
          sceneCount,
          isCoreStoryUnitStage: isHub || sceneCount >= 3,
          isNewVolumeMap: laterVolumeLocationIds.has(cardId),
          hasMasterBackground: Boolean(masterBgAsset),
          ...(masterBgAsset ? { masterBackgroundAssetId: masterBgAsset.assetId } : {}),
          ...(requestedLightingConditions ? { requestedLightingConditions } : {}),
        };
      });

    const hasExistingCover = Boolean(
      currentProject?.coverImage ||
        activeVisualAssets.some(
          (a) =>
            a.assetId.toLowerCase().includes('cover') ||
            a.relativePath.toLowerCase().includes('cover'),
        ),
    );
    const hasUpscaledFormalCover = activeVisualAssets.some(
      (a) =>
        (a.assetId.toLowerCase().includes('cover') ||
          a.relativePath.toLowerCase().includes('cover')) &&
        a.derivationKind === 'upscale',
    );
    const bookStyleKitLocked =
      stylePacks.some((pack) => pack.lockedForBook) ||
      activeVisualAssets.some((a) => Boolean(a.stylePackId));

    await runVisualDirectorAssessment?.({
      projectId,
      policy,
      cadencePreset: cadence,
      bookStyleKitLocked,
      bookMeta: {
        title: currentProject?.name ?? t('imageStudio.workbench.publish.untitledBook'),
        ...(currentProject?.genre ? { genre: currentProject.genre } : {}),
        ...(currentProject?.logline ? { coreSellingPoint: currentProject.logline } : {}),
        ...(currentProject?.tone ? { tone: currentProject.tone } : {}),
        hasConceptCover: hasExistingCover,
        hasFormalCover: hasUpscaledFormalCover,
        completedOpeningChaptersCount: chaptersSource.length,
      },
      ...(volumes.length > 0 ? { volumes } : {}),
      characters,
      locations,
      chapters: chaptersSource,
    });
  };

  const handleEnqueueDraft = async (candidate: VisualOpportunityCandidate) => {
    const promptSpec = buildDirectorCandidatePrompt({
      candidate,
      assetCards,
      stylePacks: stylePacks ?? [],
    });
    const cost = estimateVisualBatchAnlas({
      engine: 'novelai_v5_full',
      width: candidate.recommendedWidth,
      height: candidate.recommendedHeight,
      steps: 28,
      sampleCount: 1,
    });
    const res = await visualStudioApi.operationPropose({
      projectId,
      operationKind: mapAssetClassToOperationKind(candidate.assetClass),
      engine: 'novelai_v5_full',
      sourceOrigin: 'visual_director',
      title: `${candidate.subjectLabel} · ${t(`imageStudio.workbench.director.classLabel.${candidate.assetClass}`)}`,
      rationaleZh: candidate.rationaleZh, // i18n-guard-allow: IPC DTO payload pass-through
      targetSubjectKind: mapSubjectKind(candidate.subjectKind),
      targetSubjectId: candidate.subjectId,
      targetSlot: candidate.assetClass,
      sampleCount: 1,
      maxImages: 2,
      estimatedAnlas: candidate.estimatedAnlas > 0 ? candidate.estimatedAnlas : cost.estimatedAnlas,
      stopAnlas: 200,
      opusFreeEligible: candidate.opusZeroAnlasEligible,
      width: candidate.recommendedWidth,
      height: candidate.recommendedHeight,
      steps: 28,
      cfgScale: 5.5,
      sampler: 'k_euler_ancestral',
      compiledPrompt: promptSpec.compiledPrompt,
      negativePrompt: promptSpec.negativePrompt,
    });
    setEnqueuedIds((prev) => ({ ...prev, [candidate.candidateId]: true }));
    if (res.ok) {
      await refreshVisualOperationQueue?.(projectId);
    }
    setStatusMessage(t('imageStudio.workbench.director.enqueuedNotice'));
    onEnqueuedProposal?.();
  };

  const handleLoadCandidateToTab = (candidate: VisualOpportunityCandidate) => {
    if (!onLoadIntoComposerTab) return;
    const promptSpec = buildDirectorCandidatePrompt({
      candidate,
      assetCards,
      stylePacks: stylePacks ?? [],
    });
    const lockedPack = (stylePacks ?? []).find((p) => p.lockedForBook) ?? null;
    onLoadIntoComposerTab({
      title: candidate.subjectLabel,
      prompt: promptSpec.compiledPrompt,
      negativePrompt: promptSpec.negativePrompt,
      sizeKey: `${candidate.recommendedWidth}x${candidate.recommendedHeight}`,
      steps: 28,
      engine: 'novelai_v5_full',
      stylePackId: lockedPack?.packId ?? null,
      openNewTab: true,
    });
  };

  const candidatesById = useMemo(() => {
    const map = new Map<string, VisualOpportunityCandidate>();
    for (const c of plan?.candidates ?? []) {
      map.set(c.candidateId, c);
    }
    return map;
  }, [plan]);

  const filteredCandidates = useMemo(() => {
    return (plan?.candidates ?? []).filter((candidate) => {
      if (classFilter !== 'all' && candidate.assetClass !== classFilter) return false;
      if (tierFilter !== 'all' && candidate.characterTier !== tierFilter) return false;
      return true;
    });
  }, [plan, classFilter, tierFilter]);

  return (
    <div className="vs-surface-card vs-director-board-card" data-testid="visual-director-board">
      <div className="vs-section-head">
        <div className="vs-director-head-main">
          <h2 className="vs-section-title">{t('imageStudio.workbench.director.boardTitle')}</h2>
          {plan && plan.totalEstimatedAnlas > 0 && (
            <span className="vs-pill">
              {t('imageStudio.workbench.compose.estimatedAnlas', {
                count: plan.totalEstimatedAnlas,
              })}
            </span>
          )}
        </div>
        <Button
          appearance={isReadOnly ? 'secondary' : 'primary'}
          size="small"
          disabled={loading || isReadOnly}
          disabledFocusable={isReadOnly}
          data-testid="vs-director-assess-btn"
          onClick={() => void handleAssess()}
        >
          {t('imageStudio.workbench.director.rescanButton')}
        </Button>
      </div>

      <div className="vs-two-col vs-director-selects">
        <Field label={t('imageStudio.workbench.director.policyLabel')}>
          <Select
            value={policy}
            aria-label={t('imageStudio.workbench.director.policyLabel')}
            data-testid="vs-director-policy-select"
            onChange={(event) => {
              const next = event.target.value as VisualDirectorPolicy;
              if (VISUAL_DIRECTOR_POLICIES.includes(next)) {
                void updateVisualDirectorPolicy?.(projectId, next);
              }
            }}
          >
            {VISUAL_DIRECTOR_POLICIES.map((item) => (
              <option key={item} value={item}>
                {t(POLICY_LABEL_KEY[item])}
              </option>
            ))}
          </Select>
        </Field>

        <Field label={t('imageStudio.workbench.director.cadenceLabel')}>
          <Select
            value={cadence}
            aria-label={t('imageStudio.workbench.director.cadenceLabel')}
            data-testid="vs-director-cadence-select"
            onChange={(event) => {
              const next = event.target.value as VisualCadencePreset;
              if (VISUAL_CADENCE_PRESETS.includes(next)) {
                void updateVisualDirectorCadence?.(projectId, next);
              }
            }}
          >
            {VISUAL_CADENCE_PRESETS.map((item) => (
              <option key={item} value={item}>
                {t(CADENCE_LABEL_KEY[item])}
              </option>
            ))}
          </Select>
        </Field>
      </div>

      {/* 6 Asset Class + Tier S/A/B/C Filter Bar (unified active state across both rows) */}
      <div className="vs-director-filters">
        <div
          className="vs-filter-row"
          role="group"
          aria-label={t('imageStudio.workbench.director.filterAll')}
        >
          <Button
            size="small"
            appearance={classFilter === 'all' ? 'primary' : 'subtle'}
            aria-pressed={classFilter === 'all'}
            data-class-filter="all"
            onClick={() => setClassFilter('all')}
          >
            {t('imageStudio.workbench.director.filterAll')}
          </Button>
          {VISUAL_ASSET_CLASSES.map((cls) => (
            <Button
              key={cls}
              size="small"
              appearance={classFilter === cls ? 'primary' : 'subtle'}
              aria-pressed={classFilter === cls}
              data-class-filter={cls}
              onClick={() => setClassFilter(cls)}
            >
              {t(`imageStudio.workbench.director.classLabel.${cls}`)}
            </Button>
          ))}
        </div>

        <div
          className="vs-filter-row"
          role="group"
          aria-label={t('imageStudio.workbench.director.filterTierAll')}
        >
          {(['all', 'S', 'A', 'B', 'C'] as const).map((tier) => (
            <Button
              key={tier}
              size="small"
              appearance={tierFilter === tier ? 'primary' : 'subtle'}
              aria-pressed={tierFilter === tier}
              data-tier-filter={tier}
              onClick={() => setTierFilter(tier)}
            >
              {tier === 'all'
                ? t('imageStudio.workbench.director.filterTierAll')
                : t(`imageStudio.workbench.director.tier.${tier}`)}
            </Button>
          ))}
        </div>
      </div>

      {error && <AlertBanner intent="error">{error}</AlertBanner>}

      {statusMessage && <AlertBanner intent="success">{statusMessage}</AlertBanner>}

      {/* Topological DAG Execution Order */}
      {plan && plan.executionOrder.length > 0 && (
        <div className="vs-surface-subtle" data-testid="vs-director-dag">
          <strong className="vs-capsule-label">
            {t('imageStudio.workbench.director.dagTitle')}
          </strong>
          <div className="vs-director-dag">
            {plan.executionOrder.map((cid, index) => {
              const node = candidatesById.get(cid);
              if (!node) return null;
              return (
                <div key={cid} className="vs-dag-node">
                  <strong>{`${index + 1}.`}</strong>
                  <span>{node.subjectLabel}</span>
                  <Badge size="small" appearance="tint" color="informative">
                    {`${node.score}`}
                  </Badge>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* 0–100 Scored Visual Opportunity Cards */}
      {filteredCandidates.length === 0 ? (
        <p className="vs-muted">{t('imageStudio.workbench.director.emptyPlan')}</p>
      ) : (
        <div className="vs-three-col" data-testid="vs-director-cards">
          {filteredCandidates.map((candidate) => (
            <article
              key={candidate.candidateId}
              className="vs-surface-subtle vs-director-card"
              data-director-candidate={candidate.candidateId}
            >
              <div className="vs-row-between">
                <div className="vs-row">
                  <span
                    className="vs-score-meter"
                    aria-label={t('imageStudio.workbench.director.scoreLabel')}
                  >
                    {`${candidate.score}/100`}
                  </span>
                  {candidate.characterTier && (
                    <Badge size="small" appearance="filled" color="brand">
                      {t(`imageStudio.workbench.director.tier.${candidate.characterTier}`)}
                    </Badge>
                  )}
                </div>
                {candidate.estimatedAnlas > 0 && (
                  <span className="vs-pill">
                    {t('imageStudio.workbench.director.estimatedPointsShort', {
                      count: candidate.estimatedAnlas,
                    })}
                  </span>
                )}
              </div>

              <strong>{candidate.subjectLabel}</strong>
              <span className="vs-muted">
                {`${t(`imageStudio.workbench.director.classLabel.${candidate.assetClass}`)} · ${candidate.recommendedWidth}×${candidate.recommendedHeight}`}
              </span>
              <p className="vs-muted">{formatVisualDirectorCandidateRationale(candidate, t)}</p>

              {candidate.dependsOnCandidateIds.length > 0 && (
                <p className="vs-muted">
                  {`${t('imageStudio.workbench.director.dependsOn')}: ${candidate.dependsOnCandidateIds
                    .map((depId) => candidatesById.get(depId)?.subjectLabel ?? depId)
                    .join(t('imageStudio.workbench.director.listSeparator'))}`}
                </p>
              )}

              <div className="vs-row vs-director-card__actions">
                <Button
                  size="small"
                  appearance="secondary"
                  disabled={Boolean(enqueuedIds[candidate.candidateId]) || isReadOnly}
                  disabledFocusable={isReadOnly}
                  data-testid={`vs-enqueue-draft-${candidate.candidateId}`}
                  onClick={() => void handleEnqueueDraft(candidate)}
                >
                  {enqueuedIds[candidate.candidateId]
                    ? t('imageStudio.workbench.director.enqueuedNotice')
                    : t('imageStudio.workbench.director.enqueueDraft')}
                </Button>
                {onLoadIntoComposerTab && (
                  <Button
                    size="small"
                    appearance="secondary"
                    data-testid={`vs-director-load-tab-${candidate.candidateId}`}
                    onClick={() => handleLoadCandidateToTab(candidate)}
                  >
                    {t('imageStudio.workbench.director.loadToTabBtn')}
                  </Button>
                )}
                <Button
                  size="small"
                  appearance="subtle"
                  onClick={() =>
                    void dismissVisualDirectorCandidate?.(projectId, candidate.candidateId)
                  }
                >
                  {t('imageStudio.workbench.director.dismiss')}
                </Button>
              </div>
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
