import { useEffect, useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  WORLD_SANDBOX_DEFAULT_ROUNDS,
  WORLD_SANDBOX_RECOMMENDED_ACTORS,
  resolveGenrePresetBundle,
  type CoverageMapAuditReport,
  type DeepInquiryWorkspaceMode,
  type InquiryGenrePreset,
  type InquiryScalePreset,
  type MaterialSummary,
  type WorldSandboxSetupInput,
  type WorldbuildingCoverageScores,
} from '@closure/shared-contracts';
import type { SessionTrackScope } from '@closure/shared-contracts/renderer';
import { isDualTrackHybridProject } from '../../agent-panel/SessionTrackControls';
import { DeepCreativeTrackField } from './DeepCreativeTrackField';
import {
  SANDBOX_ROUND_CHOICES,
  SCALE_PRESETS,
  SCENARIO_CARDS,
  SPATIAL_ELIGIBLE_SCENARIOS,
  SPATIAL_TEMPLATES,
  collectSandboxActorOptions,
  type ScenarioId,
  type SpatialTemplateId,
} from './scenarioLauncherPresets';
import { SemanticCoverageAuditView } from './SemanticCoverageAuditView';
import { DeepReadParserBadge } from './DeepReadParserBadge';
import { useAppStore } from '../../../shared/store/appStore';
import { useDeepInquiryStore } from '../../../shared/store/deepInquiryStore';
import { useMaterialsStore } from '../../../shared/store/materialsStore';
import { useAtlasEcosystemStore } from '../../../shared/store/atlasEcosystemStore';
import { useWorldStateStore } from '../../../shared/store/worldStateStore';
import { useI18n } from '../../../shared/i18n/useI18n';
import {
  Badge,
  Button,
  Checkbox,
  Field,
  FluentIcon,
  Input,
  MessageBar,
  MessageBarBody,
  Select,
  SpinButton,
  Textarea,
  ToggleButton,
} from '../../../shared/components/fluent';
import { Collapsible } from '../../../shared/components/Collapsible';
import { SegmentedControl } from '../../../shared/components/SegmentedControl';
import { isShowcaseSandboxProjectLike } from '../../../shared/store/deepInquiryRunActions';
import { listMaterials } from '../../../shared/api/materials';
import { listNovelTextModelRefs } from '../../../shared/model/novelModel';
import { formatTokenCount } from '../../../shared/utils/numberFormat';
import { sameProjectPath } from '../../../shared/store/projectRunBusy';

export interface ScenarioLauncherSectionProps {
  latestWorldbuildingCoverage?: WorldbuildingCoverageScores;
  latestCoverageAudit?: CoverageMapAuditReport | null;
  onRunCreated?: (runId: string) => void;
  onSwitchToDeepRead?: (selectedDocIds: string[], focusPrompt: string) => void;
}

export function ScenarioLauncherSection({
  latestCoverageAudit,
  onRunCreated,
  onSwitchToDeepRead,
}: ScenarioLauncherSectionProps) {
  const {
    resolvedLocale,
    currentProject,
    projectWritingRulesByPath,
    projectId,
    projectPath,
    isSandboxShowcaseFlag,
    modelConfig,
    agentSessionId,
    atlasHostTarget,
    clearAtlasHostTarget,
    rawAssetCards,
    rawGrowthCurve,
    rawCreativeBrief,
  } = useAppStore(
    useShallow((s) => ({
      resolvedLocale: s.resolvedLocale,
      currentProject: s.currentProject,
      projectWritingRulesByPath: s.projectWritingRulesByPath,
      projectId: s.currentProject?.projectId ?? null,
      projectPath: s.currentProject?.path ?? null,
      isSandboxShowcaseFlag: Boolean(
        (s.currentProject as { isSandboxShowcase?: boolean } | null)?.isSandboxShowcase,
      ),
      modelConfig: s.modelConfig,
      agentSessionId: s.agentSessionId,
      atlasHostTarget: s.atlasHostTarget,
      clearAtlasHostTarget: s.clearAtlasHostTarget,
      rawAssetCards: s.creativeFields.asset_cards,
      rawGrowthCurve: s.creativeFields.growth_curve,
      rawCreativeBrief: s.creativeFields.creative_brief as { genre_tags?: unknown } | undefined,
    })),
  );
  const storeMaterialsList = useMaterialsStore((s) => s.materialsList);
  const diCreateRun = useDeepInquiryStore((s) => s.diCreateRun);
  const { atlasSnapshot, atlasSnapshotProjectPath, refreshAtlasSnapshot } = useAtlasEcosystemStore(
    useShallow((s) => ({
      atlasSnapshot: s.atlasSnapshot,
      atlasSnapshotProjectPath: s.atlasSnapshotProjectPath,
      refreshAtlasSnapshot: s.refreshAtlasSnapshot,
    })),
  );
  const { worldCustomTables, worldSimDashboard } = useWorldStateStore(
    useShallow((s) => ({
      worldCustomTables: s.worldCustomTables,
      worldSimDashboard: s.worldSimDashboard,
    })),
  );
  const { t } = useI18n(resolvedLocale);
  const isDualTrack = isDualTrackHybridProject(currentProject, projectWritingRulesByPath);
  const [requestedTrack, setRequestedTrack] = useState<SessionTrackScope>('public');
  useEffect(() => {
    setRequestedTrack('public');
  }, [projectPath]);

  const projectGenreTags = useMemo(
    () =>
      Array.isArray(rawCreativeBrief?.genre_tags)
        ? rawCreativeBrief.genre_tags.filter(
            (tag): tag is string => typeof tag === 'string' && tag.trim().length > 0,
          )
        : [],
    [rawCreativeBrief?.genre_tags],
  );
  const recommendedGenrePreset = useMemo<InquiryGenrePreset>(
    () =>
      projectGenreTags.length === 0
        ? 'worldbuilding-progressive'
        : resolveGenrePresetBundle(projectGenreTags).deepInquiryFormation,
    [projectGenreTags],
  );
  // Keep material picking scope local to avoid sharing MaterialsPage global lane state.
  const [localMaterialsScope, setLocalMaterialsScope] = useState<'project' | 'global'>('project');
  const [fetchedMaterials, setFetchedMaterials] = useState<MaterialSummary[] | null>(null);

  const [scenarioId, setScenarioId] = useState<ScenarioId>('worldbuilding');
  const [workspaceMode, setWorkspaceMode] = useState<DeepInquiryWorkspaceMode>('branch_workspace');
  const [genrePreset, setGenrePreset] = useState<InquiryGenrePreset>(() => recommendedGenrePreset);
  const [scalePreset, setScalePreset] = useState<InquiryScalePreset>('standard');
  const [title, setTitle] = useState('');
  const [rootQuestion, setRootQuestion] = useState('');
  const [selectedDocIds, setSelectedDocIds] = useState<string[]>([]);

  // Scenario-specific fields
  const [characterA, setCharacterA] = useState('');
  const [characterB, setCharacterB] = useState('');
  const [branchA, setBranchA] = useState('');
  const [branchB, setBranchB] = useState('');
  const [continuityScoped, setContinuityScoped] = useState(false);
  const [asOfEpisodeId, setAsOfEpisodeId] = useState('');
  const [povCharacterId, setPovCharacterId] = useState('');

  // World Sandbox Multi-Faction Wargame state
  const [sandboxActorIds, setSandboxActorIds] = useState<string[]>([]);
  const [sandboxIncludeBTier, setSandboxIncludeBTier] = useState(false);
  const [sandboxRounds, setSandboxRounds] = useState<number>(WORLD_SANDBOX_DEFAULT_ROUNDS);
  const [sandboxCognitiveIsolation, setSandboxCognitiveIsolation] = useState(true);
  const [sandboxAttachAtlas, setSandboxAttachAtlas] = useState(true);
  const [sandboxAttachTables, setSandboxAttachTables] = useState(true);
  const [sandboxTableIds, setSandboxTableIds] = useState<string[]>([]);
  const [spatialPanelOpen, setSpatialPanelOpen] = useState(false);
  const [spatialAttachEnabled, setSpatialAttachEnabled] = useState(false);
  const [spatialMapId, setSpatialMapId] = useState('');
  const [spatialFromObjectId, setSpatialFromObjectId] = useState('');
  const [spatialToObjectId, setSpatialToObjectId] = useState('');
  const [spatialFocusObjectIds, setSpatialFocusObjectIds] = useState<string[]>([]);
  const [spatialTemplate, setSpatialTemplate] = useState<SpatialTemplateId | null>(null);
  const [spatialHandoffActive, setSpatialHandoffActive] = useState(false);
  const [depth, setDepth] = useState(2);
  const [sisterParallel, setSisterParallel] = useState(4);
  const [planApproval, setPlanApproval] = useState(false);
  const [unlimitedCeiling, setUnlimitedCeiling] = useState(true);
  const [softCeilingTokens, setSoftCeilingTokens] = useState(320_000);
  const [coordinatorModelKey, setCoordinatorModelKey] = useState('');
  const [researchModelKey, setResearchModelKey] = useState('');
  const [synthesisModelKey, setSynthesisModelKey] = useState('');
  const [reviewModelKey, setReviewModelKey] = useState('');
  const [allyCliProtocol, setAllyCliProtocol] = useState<
    '' | 'claude-code-cli' | 'antigravity-cli'
  >('');

  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const isShowcaseSandbox = isShowcaseSandboxProjectLike(
    projectPath || projectId || isSandboxShowcaseFlag
      ? {
          path: projectPath ?? '',
          projectId: projectId ?? undefined,
          isSandboxShowcase: isSandboxShowcaseFlag,
        }
      : null,
  );
  const workspaceModeLockedReadonly = isShowcaseSandbox || scenarioId === 'world-sandbox';
  const effectiveWorkspaceMode: DeepInquiryWorkspaceMode = workspaceModeLockedReadonly
    ? 'readonly_research'
    : workspaceMode;

  const modelOptions = useMemo(() => {
    if (!modelConfig?.keys) return [];
    return listNovelTextModelRefs(modelConfig.keys, { includeCli: true }).map((opt) => ({
      value: `${opt.ref.keyId}::${opt.ref.modelId}`,
      label: opt.label,
    }));
  }, [modelConfig]);

  useEffect(() => {
    let cancelled = false;
    if (localMaterialsScope === 'project' && !projectId) {
      setFetchedMaterials(null);
      return () => {
        cancelled = true;
      };
    }
    const query =
      localMaterialsScope === 'global'
        ? { scope: 'global' as const }
        : { scope: 'project' as const, projectId: projectId! };
    void (async () => {
      try {
        const rows = await listMaterials(query);
        if (!cancelled) setFetchedMaterials(rows);
      } catch {
        if (!cancelled) setFetchedMaterials(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [projectId, localMaterialsScope]);

  const materials = useMemo<MaterialSummary[]>(() => {
    if (fetchedMaterials !== null) return fetchedMaterials;
    // Bridge unavailable fallback (e.g. isolated unit tests): strictly filter by explicit local scope!
    return (storeMaterialsList ?? []).filter((item) => {
      const itemScope = (item as { scope?: string }).scope;
      if (!itemScope) return localMaterialsScope === 'project';
      return itemScope === localMaterialsScope;
    });
  }, [fetchedMaterials, storeMaterialsList, localMaterialsScope]);

  useEffect(() => {
    if (!projectPath || typeof refreshAtlasSnapshot !== 'function') return;
    if (atlasSnapshot && sameProjectPath(atlasSnapshotProjectPath, projectPath)) return;
    void refreshAtlasSnapshot(projectPath).catch(() => {});
  }, [projectPath, atlasSnapshot, atlasSnapshotProjectPath, refreshAtlasSnapshot]);

  // Consume reverse navigation from World Atlas -> DeepInquiry
  useEffect(() => {
    if (!atlasHostTarget || atlasHostTarget.target.host !== 'deepInquiry') return;
    if (projectPath && !sameProjectPath(atlasHostTarget.projectPath, projectPath)) return;
    const target = atlasHostTarget.target;
    const mappedScenario: ScenarioId =
      target.scenarioId === 'continuity' ||
      target.scenarioId === 'worldbuilding' ||
      target.scenarioId === 'plot-fork'
        ? target.scenarioId
        : 'plot-fork';
    const matchingCard = SCENARIO_CARDS.find((c) => c.id === mappedScenario);
    setScenarioId(mappedScenario);
    if (matchingCard) setGenrePreset(matchingCard.defaultGenre);
    setSpatialAttachEnabled(true);
    setSpatialPanelOpen(true);
    setSpatialHandoffActive(true);
    setSpatialMapId(target.mapId ?? atlasHostTarget.sourceMapId ?? '');
    const fromId = target.fromObjectId ?? target.objectIds?.[0] ?? '';
    const toId =
      target.toObjectId ??
      (target.objectIds && target.objectIds.length > 1
        ? target.objectIds[target.objectIds.length - 1]
        : '');
    setSpatialFromObjectId(fromId);
    setSpatialToObjectId(toId);
    setSpatialFocusObjectIds(target.objectIds ? [...target.objectIds] : []);
    if (target.scenarioId === 'spatial-tactics') {
      setSpatialTemplate('siege');
    }
    if (target.asOfChapterOrdinal !== undefined) {
      setAsOfEpisodeId(`ep-${target.asOfChapterOrdinal}`);
      if (mappedScenario === 'continuity') {
        setContinuityScoped(true);
      }
    }
    clearAtlasHostTarget?.(atlasHostTarget.requestId);
  }, [atlasHostTarget, projectPath, clearAtlasHostTarget]);

  const activeAtlasSnapshot =
    atlasSnapshot &&
    (!projectPath ||
      !atlasSnapshotProjectPath ||
      sameProjectPath(atlasSnapshotProjectPath, projectPath))
      ? atlasSnapshot
      : null;

  const hasAtlas = Boolean(
    activeAtlasSnapshot?.hasAtlas &&
      (activeAtlasSnapshot.maps.length > 0 || activeAtlasSnapshot.locationBindings.length > 0),
  );

  const spatialLocations = useMemo(() => {
    const bindings = activeAtlasSnapshot?.locationBindings ?? [];
    if (!spatialMapId) return bindings;
    return bindings.filter((b) => !b.mapId || b.mapId === spatialMapId);
  }, [activeAtlasSnapshot, spatialMapId]);

  const locationTitleById = useMemo(() => {
    const map = new Map<string, string>();
    for (const loc of activeAtlasSnapshot?.locationBindings ?? []) {
      map.set(loc.objectId, loc.title);
      if (loc.locationId) map.set(loc.locationId, loc.title);
    }
    return map;
  }, [activeAtlasSnapshot]);

  const showSpatialContext =
    SPATIAL_ELIGIBLE_SCENARIOS.has(scenarioId) && (hasAtlas || spatialHandoffActive);

  const allSandboxActorOptions = useMemo(
    () => collectSandboxActorOptions(rawAssetCards, rawGrowthCurve),
    [rawAssetCards, rawGrowthCurve],
  );
  const activeTierActors = useMemo(
    () => allSandboxActorOptions.filter((a) => a.tier === 'S' || a.tier === 'A'),
    [allSandboxActorOptions],
  );
  const visibleSandboxActors = useMemo(
    () =>
      sandboxIncludeBTier
        ? allSandboxActorOptions.filter((a) => a.tier === 'S' || a.tier === 'A' || a.tier === 'B')
        : activeTierActors,
    [allSandboxActorOptions, activeTierActors, sandboxIncludeBTier],
  );

  const handleToggleSandboxActor = (actorId: string) => {
    setSandboxActorIds((prev) => {
      if (prev.includes(actorId)) {
        return prev.filter((id) => id !== actorId);
      }
      if (prev.length >= WORLD_SANDBOX_RECOMMENDED_ACTORS.max) {
        return prev;
      }
      return [...prev, actorId];
    });
    setFormError(null);
  };

  const handleQuickPickActiveActors = () => {
    const picked = activeTierActors.slice(0, WORLD_SANDBOX_RECOMMENDED_ACTORS.max).map((a) => a.id);
    setSandboxActorIds(picked);
    setFormError(null);
  };

  const handleToggleSandboxTable = (tableId: string) => {
    setSandboxTableIds((prev) =>
      prev.includes(tableId) ? prev.filter((id) => id !== tableId) : [...prev, tableId],
    );
  };

  const handleSelectScenario = (card: (typeof SCENARIO_CARDS)[number]) => {
    setScenarioId(card.id);
    setGenrePreset(card.defaultGenre);
    setFormError(null);
    if (
      card.id === 'world-sandbox' &&
      sandboxActorIds.length === 0 &&
      activeTierActors.length > 0
    ) {
      setSandboxActorIds(
        activeTierActors.slice(0, WORLD_SANDBOX_RECOMMENDED_ACTORS.max).map((a) => a.id),
      );
    }
  };

  const handleSelectScale = (preset: (typeof SCALE_PRESETS)[number]) => {
    setScalePreset(preset.id);
    setDepth(preset.depth);
    setSisterParallel(preset.sisterParallel);
  };

  const toggleDocId = (docId: string) => {
    setSelectedDocIds((prev) =>
      prev.includes(docId) ? prev.filter((id) => id !== docId) : [...prev, docId],
    );
  };

  const handleSubmit = async () => {
    if (submitting) return;
    if (scenarioId === 'deep-read' && onSwitchToDeepRead) {
      onSwitchToDeepRead(selectedDocIds, rootQuestion.trim());
      return;
    }
    if (!rootQuestion.trim()) {
      setFormError(t('deepCreative.v2.launcher.needQuestionError'));
      return;
    }
    if (
      scenarioId === 'world-sandbox' &&
      (sandboxActorIds.length < WORLD_SANDBOX_RECOMMENDED_ACTORS.min ||
        sandboxActorIds.length > WORLD_SANDBOX_RECOMMENDED_ACTORS.max)
    ) {
      setFormError(t('deepCreative.v2.sandbox.needThreeActorsError'));
      return;
    }
    setSubmitting(true);
    setFormError(null);
    try {
      let composedQuestion = rootQuestion.trim();
      if (showSpatialContext && spatialAttachEnabled) {
        const spatialLines: string[] = [t('deepCreative.v2.spatial.contextBlockTitle')];
        if (spatialTemplate) {
          const tplMeta = SPATIAL_TEMPLATES.find((item) => item.id === spatialTemplate);
          if (tplMeta) {
            spatialLines.push(
              `- ${t('deepCreative.v2.spatial.contextTemplateLine', { template: t(tplMeta.labelKey) })}`,
            );
          }
        }
        if (spatialMapId) {
          const mapName =
            activeAtlasSnapshot?.maps.find((m) => m.mapId === spatialMapId)?.title ?? spatialMapId;
          spatialLines.push(`- ${t('deepCreative.v2.spatial.contextMapLine', { mapName })}`);
        }
        if (spatialFromObjectId || spatialToObjectId) {
          const fromLabel = spatialFromObjectId
            ? (locationTitleById.get(spatialFromObjectId) ?? spatialFromObjectId)
            : t('deepCreative.v2.spatial.locationNone');
          const toLabel = spatialToObjectId
            ? (locationTitleById.get(spatialToObjectId) ?? spatialToObjectId)
            : t('deepCreative.v2.spatial.locationNone');
          spatialLines.push(
            `- ${t('deepCreative.v2.spatial.contextRouteLine', { from: fromLabel, to: toLabel })}`,
          );
        }
        const focusIds = Array.from(
          new Set([
            ...spatialFocusObjectIds,
            ...(spatialFromObjectId ? [spatialFromObjectId] : []),
            ...(spatialToObjectId ? [spatialToObjectId] : []),
          ]),
        );
        if (focusIds.length > 0) {
          const names = focusIds.map((id) => locationTitleById.get(id) ?? id).join(' → ');
          spatialLines.push(`- ${t('deepCreative.v2.spatial.contextNodesLine', { names })}`);
        }
        if (spatialLines.length > 1 || hasAtlas) {
          composedQuestion = `${composedQuestion}\n\n${spatialLines.join('\n')}`;
        }
      }

      let worldSandboxPayload: WorldSandboxSetupInput | undefined;
      if (scenarioId === 'world-sandbox') {
        const activeFactionIds = (worldSimDashboard?.factionClocks ?? [])
          .filter((fc) => fc.status === 'active' || fc.status === 'triggered')
          .map((fc) => fc.clockId);
        const attachedAtlasNodeIds = sandboxAttachAtlas
          ? (activeAtlasSnapshot?.locationBindings ?? [])
              .map((loc) => loc.objectId)
              .filter(Boolean)
              .slice(0, 24)
          : [];
        const attachedTableIds = sandboxAttachTables
          ? sandboxTableIds.length > 0
            ? sandboxTableIds
            : worldCustomTables.map((tbl) => tbl.tableId).filter(Boolean)
          : [];
        worldSandboxPayload = {
          actorIds: [...sandboxActorIds],
          rounds: sandboxRounds,
          ...(activeFactionIds.length > 0 ? { factionClockIds: activeFactionIds } : {}),
          ...(attachedAtlasNodeIds.length > 0 ? { atlasNodeIds: attachedAtlasNodeIds } : {}),
          ...(attachedTableIds.length > 0 ? { customTableIds: attachedTableIds } : {}),
          whatIfPremise: composedQuestion,
          sandboxPreset: 'multi-actor-sandbox',
        };
      }

      const res = await diCreateRun({
        title: title.trim() || undefined,
        rootQuestion: composedQuestion,
        scenarioId,
        genrePreset,
        scalePreset,
        depth,
        sisterParallel,
        materialDocIds: selectedDocIds.length > 0 ? selectedDocIds : undefined,
        asOfEpisodeId:
          scenarioId === 'continuity' && continuityScoped && asOfEpisodeId.trim()
            ? asOfEpisodeId.trim()
            : undefined,
        povCharacterId:
          scenarioId === 'continuity' && continuityScoped && povCharacterId.trim()
            ? povCharacterId.trim()
            : undefined,
        characterPair:
          scenarioId === 'psychology' && (characterA.trim() || characterB.trim())
            ? {
                characterA: characterA.trim() || undefined,
                characterB: characterB.trim() || undefined,
              }
            : undefined,
        plotBranches:
          scenarioId === 'plot-fork' && (branchA.trim() || branchB.trim())
            ? {
                branchA: branchA.trim() || undefined,
                branchB: branchB.trim() || undefined,
              }
            : undefined,
        ...(worldSandboxPayload ? { worldSandbox: worldSandboxPayload } : {}),
        budget: {
          unlimitedCeiling,
          softCeilingTokens: unlimitedCeiling ? undefined : softCeilingTokens,
          planApproval,
        },
        roleModels:
          coordinatorModelKey ||
          researchModelKey ||
          synthesisModelKey ||
          reviewModelKey ||
          allyCliProtocol
            ? {
                coordinatorModelKey: coordinatorModelKey || undefined,
                researchModelKey: researchModelKey || undefined,
                synthesisModelKey: synthesisModelKey || undefined,
                reviewModelKey: reviewModelKey || undefined,
                allyCliProtocol: allyCliProtocol || undefined,
              }
            : undefined,
        sourceSessionId: agentSessionId ?? undefined,
        workspaceMode: effectiveWorkspaceMode,
        ...(isDualTrack ? { requestedTrack } : {}),
      });
      if (!res || !res.ok || !res.run) {
        setFormError(res?.error ?? t('deepCreative.view.loadFailed'));
        return;
      }
      setTitle('');
      setRootQuestion('');
      onRunCreated?.(res.run.runId);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section className="di-launcher" data-testid="di-scenario-launcher">
      <header className="di-launcher__header">
        <h3 className="di-launcher__title">{t('deepCreative.v2.scenarios.sectionTitle')}</h3>
        <p className="di-launcher__subtitle">{t('deepCreative.v2.scenarios.sectionSubtitle')}</p>
      </header>

      <div
        className="di-scenario-grid"
        role="group"
        aria-label={t('deepCreative.v2.scenarios.sectionTitle')}
      >
        {SCENARIO_CARDS.map((card) => {
          const active = scenarioId === card.id;
          return (
            <ToggleButton
              key={card.id}
              appearance={active ? 'primary' : 'subtle'}
              checked={active}
              className={`di-scenario-card${active ? ' is-active' : ''}`}
              data-scenario-id={card.id}
              onClick={() => handleSelectScenario(card)}
            >
              <div className="di-scenario-card__head">
                <span className="di-scenario-card__icon">
                  <FluentIcon name={card.icon} filled={active} />
                </span>
                <span className="di-scenario-card__title">{t(card.titleKey)}</span>
              </div>
              <p className="di-scenario-card__desc">{t(card.descKey)}</p>
            </ToggleButton>
          );
        })}
      </div>

      {/* Scenario-adaptive context panel */}
      <div className="di-scenario-context">
        {scenarioId === 'worldbuilding' && (
          <div className="di-radar-card" data-testid="di-worldbuilding-radar">
            {latestCoverageAudit ? (
              <SemanticCoverageAuditView audit={latestCoverageAudit} compact />
            ) : (
              <>
                <div className="di-radar-card__title">
                  {t('deepInquiryPanorama.coverage.title')}
                </div>
                <p className="di-muted-hint">
                  {t('deepInquiryPanorama.coverage.launcherPendingDesc')}
                </p>
              </>
            )}
          </div>
        )}

        {scenarioId === 'psychology' && (
          <div className="di-inline-pair" data-testid="di-psychology-pair">
            <Field label={t('deepCreative.v2.scenarios.charALabel')}>
              <Input
                value={characterA}
                onChange={(_, d) => setCharacterA(d.value)}
                placeholder={t('deepCreative.v2.scenarios.charAPlaceholder')}
              />
            </Field>
            <Field label={t('deepCreative.v2.scenarios.charBLabel')}>
              <Input
                value={characterB}
                onChange={(_, d) => setCharacterB(d.value)}
                placeholder={t('deepCreative.v2.scenarios.charBPlaceholder')}
              />
            </Field>
          </div>
        )}

        {scenarioId === 'niche-lore' && (
          <div className="di-keyless-banner" data-testid="di-niche-lore-chip">
            <Badge appearance="tint" shape="rounded">
              {t('deepCreative.v2.scenarios.nicheLoreKeylessChip')}
            </Badge>
          </div>
        )}

        {scenarioId === 'plot-fork' && (
          <div className="di-inline-pair" data-testid="di-plot-fork-pair">
            <Field label={t('deepCreative.v2.scenarios.branchALabel')}>
              <Input
                value={branchA}
                onChange={(_, d) => setBranchA(d.value)}
                placeholder={t('deepCreative.v2.scenarios.branchAPlaceholder')}
              />
            </Field>
            <Field label={t('deepCreative.v2.scenarios.branchBLabel')}>
              <Input
                value={branchB}
                onChange={(_, d) => setBranchB(d.value)}
                placeholder={t('deepCreative.v2.scenarios.branchBPlaceholder')}
              />
            </Field>
          </div>
        )}

        {scenarioId === 'deep-read' && (
          <div className="di-keyless-banner" data-testid="di-deep-read-hint">
            <DeepReadParserBadge t={t} />
            <span className="di-muted-hint">
              {t('deepCreative.v2.scenarios.deepReadPickerHint')}
            </span>
          </div>
        )}

        {scenarioId === 'continuity' && (
          <div className="di-continuity-box" data-testid="di-continuity-scope">
            <div className="di-pill-row">
              <ToggleButton
                size="small"
                appearance={!continuityScoped ? 'primary' : 'subtle'}
                checked={!continuityScoped}
                className={`di-pill-btn${!continuityScoped ? ' is-active' : ''}`}
                onClick={() => setContinuityScoped(false)}
              >
                {t('deepCreative.v2.scenarios.continuityWholeBook')}
              </ToggleButton>
              <ToggleButton
                size="small"
                appearance={continuityScoped ? 'primary' : 'subtle'}
                checked={continuityScoped}
                className={`di-pill-btn${continuityScoped ? ' is-active' : ''}`}
                onClick={() => setContinuityScoped(true)}
              >
                {t('deepCreative.v2.scenarios.continuityScoped')}
              </ToggleButton>
            </div>
            {continuityScoped && (
              <div className="di-inline-pair">
                <Field label={t('deepCreative.v2.scenarios.asOfEpisodeLabel')}>
                  <Input
                    value={asOfEpisodeId}
                    onChange={(_, d) => setAsOfEpisodeId(d.value)}
                    placeholder={t('deepCreative.v2.scenarios.asOfEpisodePlaceholder')}
                  />
                </Field>
                <Field label={t('deepCreative.v2.scenarios.povCharacterLabel')}>
                  <Input
                    value={povCharacterId}
                    onChange={(_, d) => setPovCharacterId(d.value)}
                    placeholder={t('deepCreative.v2.scenarios.povCharacterPlaceholder')}
                  />
                </Field>
              </div>
            )}
          </div>
        )}

        {scenarioId === 'world-sandbox' && (
          <div className="di-world-sandbox-panel" data-testid="di-world-sandbox-panel">
            <div className="di-world-sandbox-panel__head">
              <h4 className="di-world-sandbox-panel__title">
                <FluentIcon name="shield" width={14} height={14} />{' '}
                {t('deepCreative.v2.sandbox.sectionTitle')}
              </h4>
              {activeTierActors.length > 0 && (
                <Button
                  size="small"
                  appearance="subtle"
                  data-testid="di-sandbox-quick-pick-btn"
                  onClick={handleQuickPickActiveActors}
                >
                  {t('deepCreative.v2.sandbox.quickPickBtn')}
                </Button>
              )}
            </div>

            <div className="di-world-sandbox-panel__section">
              <span className="di-world-sandbox-panel__label">
                {t('deepCreative.v2.sandbox.actorPickerLabel', { count: sandboxActorIds.length })}
              </span>
              <Checkbox
                checked={sandboxIncludeBTier}
                onChange={(_, d) => setSandboxIncludeBTier(Boolean(d.checked))}
                label={t('deepCreative.v2.sandbox.includeBTierToggle')}
                data-testid="di-sandbox-include-b-tier"
              />
              {visibleSandboxActors.length === 0 ? (
                <p className="di-world-sandbox-panel__hint">
                  {t('deepCreative.v2.sandbox.noActorsHint')}
                </p>
              ) : (
                <div
                  className="di-world-sandbox-actor-grid"
                  role="group"
                  aria-label={t('deepCreative.v2.sandbox.actorPickerLabel', {
                    count: sandboxActorIds.length,
                  })}
                >
                  {visibleSandboxActors.map((actor) => {
                    const selected = sandboxActorIds.includes(actor.id);
                    const disabled =
                      !selected && sandboxActorIds.length >= WORLD_SANDBOX_RECOMMENDED_ACTORS.max;
                    return (
                      <ToggleButton
                        key={actor.id}
                        size="small"
                        appearance={selected ? 'primary' : 'subtle'}
                        checked={selected}
                        disabled={disabled}
                        className={`di-world-sandbox-actor-chip${selected ? ' is-selected' : ''}`}
                        data-sandbox-actor-id={actor.id}
                        onClick={() => handleToggleSandboxActor(actor.id)}
                      >
                        <span className="di-world-sandbox-actor-chip__tier">{actor.tier}</span>
                        <span>{actor.name}</span>
                      </ToggleButton>
                    );
                  })}
                </div>
              )}
              {sandboxActorIds.length < WORLD_SANDBOX_RECOMMENDED_ACTORS.min && (
                <p className="di-world-sandbox-panel__hint">
                  {t('deepCreative.v2.sandbox.needMoreActorsHint')}
                </p>
              )}
            </div>

            <div className="di-world-sandbox-panel__section">
              <span className="di-world-sandbox-panel__label">
                {t('deepCreative.v2.sandbox.constraintsLabel')}
              </span>
              <div className="di-world-sandbox-constraints">
                <Checkbox
                  checked={sandboxCognitiveIsolation}
                  onChange={(_, d) => setSandboxCognitiveIsolation(Boolean(d.checked))}
                  label={t('deepCreative.v2.sandbox.cognitiveIsolationToggle')}
                  data-testid="di-sandbox-cognitive-isolation"
                />
                <Checkbox
                  checked={sandboxAttachAtlas}
                  onChange={(_, d) => setSandboxAttachAtlas(Boolean(d.checked))}
                  label={t('deepCreative.v2.sandbox.atlasTopologyToggle')}
                  data-testid="di-sandbox-attach-atlas"
                />
                <Checkbox
                  checked={sandboxAttachTables}
                  onChange={(_, d) => setSandboxAttachTables(Boolean(d.checked))}
                  label={t('deepCreative.v2.sandbox.customTablesToggle')}
                  data-testid="di-sandbox-attach-tables"
                />
              </div>
              {sandboxAttachTables &&
                (worldCustomTables.length === 0 ? (
                  <p className="di-world-sandbox-panel__hint">
                    {t('deepCreative.v2.sandbox.customTablesEmptyHint')}
                  </p>
                ) : (
                  <div className="di-world-sandbox-panel__section">
                    <span className="di-world-sandbox-panel__hint">
                      {t('deepCreative.v2.sandbox.customTablesPickerLabel')}
                    </span>
                    <div className="di-world-sandbox-actor-grid">
                      {worldCustomTables.map((tbl) => {
                        const picked = sandboxTableIds.includes(tbl.tableId);
                        return (
                          <ToggleButton
                            key={tbl.tableId}
                            size="small"
                            appearance={picked ? 'primary' : 'subtle'}
                            checked={picked}
                            className={`di-world-sandbox-actor-chip${picked ? ' is-selected' : ''}`}
                            data-sandbox-table-id={tbl.tableId}
                            onClick={() => handleToggleSandboxTable(tbl.tableId)}
                          >
                            {tbl.def?.name || tbl.tableId}
                          </ToggleButton>
                        );
                      })}
                    </div>
                  </div>
                ))}
            </div>

            <div className="di-world-sandbox-panel__section">
              <span className="di-world-sandbox-panel__label">
                {t('deepCreative.v2.sandbox.roundsLabel')}
              </span>
              <div
                className="di-world-sandbox-rounds"
                role="group"
                aria-label={t('deepCreative.v2.sandbox.roundsLabel')}
              >
                {SANDBOX_ROUND_CHOICES.map((rounds) => {
                  const active = sandboxRounds === rounds;
                  return (
                    <ToggleButton
                      key={rounds}
                      size="small"
                      appearance={active ? 'primary' : 'subtle'}
                      checked={active}
                      className={`di-world-sandbox-round-btn${active ? ' is-active' : ''}`}
                      data-sandbox-rounds={rounds}
                      onClick={() => setSandboxRounds(rounds)}
                    >
                      {rounds === WORLD_SANDBOX_DEFAULT_ROUNDS
                        ? t('deepCreative.v2.sandbox.roundOptionDefault', { rounds })
                        : t('deepCreative.v2.sandbox.roundOption', { rounds })}
                    </ToggleButton>
                  );
                })}
              </div>
            </div>
          </div>
        )}

        {showSpatialContext && (
          <Collapsible
            open={spatialPanelOpen}
            onToggle={setSpatialPanelOpen}
            className="di-spatial-collapsible"
            headerClassName="di-spatial-collapsible__header"
            bodyClassName="di-spatial-collapsible__body"
            header={
              <span data-testid="di-spatial-collapsible-header">
                <FluentIcon name="globe" width={14} height={14} />{' '}
                {t('deepCreative.v2.spatial.header')}
              </span>
            }
          >
            <div data-testid="di-spatial-context-panel">
              {spatialHandoffActive && (
                <MessageBar intent="info" data-testid="di-spatial-handoff-banner">
                  <MessageBarBody>{t('deepCreative.v2.spatial.handoffBanner')}</MessageBarBody>
                </MessageBar>
              )}
              <Checkbox
                checked={spatialAttachEnabled}
                onChange={(_, d) => setSpatialAttachEnabled(Boolean(d.checked))}
                label={t('deepCreative.v2.spatial.attachToggle')}
                data-testid="di-spatial-attach-checkbox"
              />
              <div className="di-inline-pair">
                {(activeAtlasSnapshot?.maps.length ?? 0) > 0 && (
                  <Field label={t('deepCreative.v2.spatial.mapLabel')}>
                    <Select
                      value={spatialMapId}
                      onChange={(_, d) => {
                        setSpatialMapId(d.value);
                        setSpatialAttachEnabled(true);
                      }}
                      data-testid="di-spatial-map-select"
                    >
                      <option value="">{t('deepCreative.v2.spatial.mapAll')}</option>
                      {(activeAtlasSnapshot?.maps ?? []).map((m) => (
                        <option key={m.mapId} value={m.mapId}>
                          {m.title}
                        </option>
                      ))}
                    </Select>
                  </Field>
                )}
                <Field label={t('deepCreative.v2.spatial.fromLabel')}>
                  <Select
                    value={spatialFromObjectId}
                    onChange={(_, d) => {
                      setSpatialFromObjectId(d.value);
                      if (d.value) setSpatialAttachEnabled(true);
                    }}
                    data-testid="di-spatial-from-select"
                  >
                    <option value="">{t('deepCreative.v2.spatial.locationNone')}</option>
                    {spatialLocations.map((loc) => (
                      <option key={loc.objectId} value={loc.objectId}>
                        {loc.title}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label={t('deepCreative.v2.spatial.toLabel')}>
                  <Select
                    value={spatialToObjectId}
                    onChange={(_, d) => {
                      setSpatialToObjectId(d.value);
                      if (d.value) setSpatialAttachEnabled(true);
                    }}
                    data-testid="di-spatial-to-select"
                  >
                    <option value="">{t('deepCreative.v2.spatial.locationNone')}</option>
                    {spatialLocations.map((loc) => (
                      <option key={loc.objectId} value={loc.objectId}>
                        {loc.title}
                      </option>
                    ))}
                  </Select>
                </Field>
              </div>
              <div className="di-spatial-templates">
                <span className="di-field-label">
                  {t('deepCreative.v2.spatial.templatesLabel')}
                </span>
                <div
                  className="di-pill-row"
                  role="group"
                  aria-label={t('deepCreative.v2.spatial.templatesLabel')}
                >
                  {SPATIAL_TEMPLATES.map((tpl) => {
                    const active = spatialTemplate === tpl.id;
                    return (
                      <ToggleButton
                        key={tpl.id}
                        size="small"
                        appearance={active ? 'primary' : 'subtle'}
                        checked={active}
                        icon={<FluentIcon name={tpl.icon} width={14} height={14} />}
                        className={`di-pill-btn${active ? ' is-active' : ''}`}
                        data-testid={`di-spatial-template-${tpl.id}`}
                        onClick={() => {
                          const next = active ? null : tpl.id;
                          setSpatialTemplate(next);
                          if (next) setSpatialAttachEnabled(true);
                        }}
                      >
                        {t(tpl.labelKey)}
                      </ToggleButton>
                    );
                  })}
                </div>
              </div>
              {spatialFocusObjectIds.length > 0 && (
                <p className="di-spatial-summary" data-testid="di-spatial-focus-summary">
                  {t('deepCreative.v2.spatial.selectedNodesSummary', {
                    names: spatialFocusObjectIds
                      .map((id) => locationTitleById.get(id) ?? id)
                      .join(' → '),
                  })}
                </p>
              )}
            </div>
          </Collapsible>
        )}
      </div>

      <div className="di-launcher__form">
        {scenarioId !== 'deep-read' && (
          <Field label={t('deepCreative.v2.launcher.titleLabel')}>
            <Input
              value={title}
              onChange={(_, d) => setTitle(d.value)}
              placeholder={t('deepCreative.v2.launcher.titlePlaceholder')}
            />
          </Field>
        )}

        <Field label={t('deepCreative.v2.launcher.questionLabel')}>
          <Textarea
            rows={3}
            value={rootQuestion}
            onChange={(_, d) => setRootQuestion(d.value)}
            placeholder={
              scenarioId === 'world-sandbox'
                ? t('deepCreative.v2.sandbox.questionPlaceholder')
                : t('deepCreative.v2.launcher.questionPlaceholder')
            }
          />
        </Field>

        <div className="di-materials-picker">
          <div className="di-pill-row">
            <span className="di-field-label">{t('deepCreative.v2.launcher.materialsLabel')}</span>
            <ToggleButton
              size="small"
              appearance={localMaterialsScope === 'project' ? 'primary' : 'subtle'}
              checked={localMaterialsScope === 'project'}
              data-testid="di-materials-scope-project"
              onClick={() => setLocalMaterialsScope('project')}
            >
              {t('deepCreative.v2.launcher.materialsScopeProject')}
            </ToggleButton>
            <ToggleButton
              size="small"
              appearance={localMaterialsScope === 'global' ? 'primary' : 'subtle'}
              checked={localMaterialsScope === 'global'}
              data-testid="di-materials-scope-global"
              onClick={() => setLocalMaterialsScope('global')}
            >
              {t('deepCreative.v2.launcher.materialsScopeGlobal')}
            </ToggleButton>
          </div>
          {materials.length === 0 ? (
            <p className="di-muted-hint">{t('deepCreative.v2.launcher.materialsEmptyHint')}</p>
          ) : (
            <div className="di-pill-row" data-testid="di-materials-list">
              {materials.map((mat) => {
                const picked = selectedDocIds.includes(mat.materialId);
                return (
                  <ToggleButton
                    key={mat.materialId}
                    size="small"
                    appearance={picked ? 'primary' : 'subtle'}
                    checked={picked}
                    className={`di-pill-btn${picked ? ' is-active' : ''}`}
                    icon={<FluentIcon name="document" />}
                    data-material-id={mat.materialId}
                    onClick={() => toggleDocId(mat.materialId)}
                  >
                    {mat.name}
                  </ToggleButton>
                );
              })}
            </div>
          )}
        </div>

        {scenarioId !== 'deep-read' && (
          <>
            <div className="di-workspace-mode-group" data-testid="di-workspace-mode-section">
              <span className="di-field-label">
                {t('deepInquiryPanorama.branchMerge.workspaceModeLabel')}
              </span>
              <SegmentedControl<DeepInquiryWorkspaceMode>
                size="sm"
                variant="compact"
                aria-label={t('deepInquiryPanorama.branchMerge.workspaceModeLabel')}
                value={effectiveWorkspaceMode}
                disabled={workspaceModeLockedReadonly}
                onChange={(next) => {
                  if (!workspaceModeLockedReadonly) setWorkspaceMode(next);
                }}
                options={[
                  {
                    value: 'branch_workspace',
                    label: t('deepInquiryPanorama.branchMerge.modeBranchWorkspace'),
                    icon: <FluentIcon name="branch" />,
                    testId: 'di-workspace-mode-branch',
                  },
                  {
                    value: 'readonly_research',
                    label: t('deepInquiryPanorama.branchMerge.modeReadonlyResearch'),
                    icon: <FluentIcon name="search" />,
                    testId: 'di-workspace-mode-readonly',
                  },
                ]}
              />
              {workspaceModeLockedReadonly && (
                <p className="di-muted-hint" data-testid="di-workspace-mode-locked-hint">
                  {t(
                    isShowcaseSandbox
                      ? 'deepInquiryPanorama.branchMerge.sandboxReadonlyModeHint'
                      : 'deepInquiryPanorama.branchMerge.worldSandboxReadonlyModeHint',
                  )}
                </p>
              )}
            </div>

            <div className="di-scale-group">
              <span className="di-field-label">{t('deepCreative.v2.launcher.scaleLabel')}</span>
              <div className="di-scale-row">
                {SCALE_PRESETS.map((preset) => {
                  const active = scalePreset === preset.id;
                  return (
                    <ToggleButton
                      key={preset.id}
                      size="small"
                      appearance={active ? 'primary' : 'subtle'}
                      checked={active}
                      className={`di-scale-capsule${active ? ' is-active' : ''}`}
                      data-scale-preset={preset.id}
                      onClick={() => handleSelectScale(preset)}
                    >
                      <span className="di-scale-capsule__title">{t(preset.labelKey)}</span>
                      <span className="di-scale-capsule__desc">{t(preset.descKey)}</span>
                    </ToggleButton>
                  );
                })}
              </div>
            </div>

            <Collapsible
              className="di-advanced-drawer"
              headerClassName="di-advanced-drawer__header"
              bodyClassName="di-advanced-drawer__body"
              header={<span>{t('deepCreative.v2.launcher.advancedTitle')}</span>}
            >
              <div className="di-inline-pair">
                <Field label={t('deepCreative.v2.launcher.depthLabel')}>
                  <SpinButton
                    min={1}
                    max={3}
                    value={depth}
                    onChange={(_, d) => {
                      if (typeof d.value === 'number' && Number.isFinite(d.value)) {
                        setDepth(Math.max(1, Math.min(3, Math.round(d.value))));
                      }
                    }}
                  />
                </Field>
                <Field label={t('deepCreative.v2.launcher.sisterParallelLabel')}>
                  <SpinButton
                    min={1}
                    max={6}
                    value={sisterParallel}
                    onChange={(_, d) => {
                      if (typeof d.value === 'number' && Number.isFinite(d.value)) {
                        setSisterParallel(Math.max(1, Math.min(6, Math.round(d.value))));
                      }
                    }}
                  />
                </Field>
              </div>

              <Checkbox
                checked={planApproval}
                onChange={(_, d) => setPlanApproval(Boolean(d.checked))}
                label={t('deepCreative.v2.launcher.planApprovalLabel')}
              />

              <div className="di-lease-config">
                <Checkbox
                  checked={unlimitedCeiling}
                  onChange={(_, d) => setUnlimitedCeiling(Boolean(d.checked))}
                  label={t('deepCreative.v2.launcher.unlimitedLeaseLabel')}
                />
                <p className="di-muted-hint">{t('deepCreative.v2.launcher.unlimitedLeaseHint')}</p>
                {!unlimitedCeiling && (
                  <Field
                    label={`${t('deepCreative.v2.launcher.softCeilingTokensLabel')} (${formatTokenCount(softCeilingTokens)})`}
                  >
                    <SpinButton
                      min={20_000}
                      step={50_000}
                      value={softCeilingTokens}
                      onChange={(_, d) => {
                        if (
                          typeof d.value === 'number' &&
                          Number.isFinite(d.value) &&
                          d.value > 0
                        ) {
                          setSoftCeilingTokens(Math.round(d.value));
                        }
                      }}
                    />
                  </Field>
                )}
              </div>

              <div className="di-role-models">
                <span className="di-field-label">
                  {t('deepCreative.v2.launcher.roleModelsTitle')}
                </span>
                <div className="di-inline-pair">
                  <Field label={t('deepCreative.v2.launcher.roleCoordinator')}>
                    <Select
                      value={coordinatorModelKey}
                      onChange={(_, d) => setCoordinatorModelKey(d.value)}
                    >
                      <option value="">{t('agent.inquiryProposalPreset_auto')}</option>
                      {modelOptions.map((m) => (
                        <option key={m.value} value={m.value}>
                          {m.label}
                        </option>
                      ))}
                    </Select>
                  </Field>
                  <Field label={t('deepCreative.v2.launcher.roleResearch')}>
                    <Select
                      value={researchModelKey}
                      onChange={(_, d) => setResearchModelKey(d.value)}
                    >
                      <option value="">{t('agent.inquiryProposalPreset_auto')}</option>
                      {modelOptions.map((m) => (
                        <option key={m.value} value={m.value}>
                          {m.label}
                        </option>
                      ))}
                    </Select>
                  </Field>
                  <Field label={t('deepCreative.v2.launcher.roleSynthesis')}>
                    <Select
                      value={synthesisModelKey}
                      onChange={(_, d) => setSynthesisModelKey(d.value)}
                    >
                      <option value="">{t('agent.inquiryProposalPreset_auto')}</option>
                      {modelOptions.map((m) => (
                        <option key={m.value} value={m.value}>
                          {m.label}
                        </option>
                      ))}
                    </Select>
                  </Field>
                  <Field label={t('deepCreative.v2.launcher.roleReview')}>
                    <Select value={reviewModelKey} onChange={(_, d) => setReviewModelKey(d.value)}>
                      <option value="">{t('agent.inquiryProposalPreset_auto')}</option>
                      {modelOptions.map((m) => (
                        <option key={m.value} value={m.value}>
                          {m.label}
                        </option>
                      ))}
                    </Select>
                  </Field>
                </div>
                <Field label={t('deepCreative.v2.launcher.allyCliLabel')}>
                  <Select
                    value={allyCliProtocol}
                    onChange={(_, d) => setAllyCliProtocol(d.value as typeof allyCliProtocol)}
                  >
                    <option value="">{t('deepCreative.v2.launcher.allyCliNone')}</option>
                    <option value="claude-code-cli">Claude Code CLI</option>
                    <option value="antigravity-cli">Antigravity CLI</option>
                  </Select>
                </Field>
              </div>
            </Collapsible>
          </>
        )}

        <DeepCreativeTrackField
          visible={isDualTrack && scenarioId !== 'deep-read'}
          value={requestedTrack}
          onChange={setRequestedTrack}
          testIdPrefix="di-launcher-track"
          t={t}
        />

        {formError && (
          <MessageBar intent="error">
            <MessageBarBody>{formError}</MessageBarBody>
          </MessageBar>
        )}

        <div className="di-launcher__actions">
          <Button
            appearance="primary"
            icon={<FluentIcon name="play" />}
            disabled={submitting}
            data-testid="di-start-run-btn"
            onClick={() => void handleSubmit()}
          >
            {scenarioId === 'deep-read'
              ? t('deepCreative.v2.readWorkspace.startReadingBtn')
              : submitting
                ? t('deepCreative.v2.launcher.startingBtn')
                : scenarioId === 'world-sandbox'
                  ? t('deepCreative.v2.sandbox.startBtn')
                  : t('deepCreative.v2.launcher.startBtn')}
          </Button>
        </div>
      </div>
    </section>
  );
}
