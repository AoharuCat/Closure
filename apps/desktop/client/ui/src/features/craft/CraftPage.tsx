/** 全局知识与预设中心 / 手艺页：左侧 `<PanelShell>` 与右侧 `<DetailPane>` 同级。 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  resolveGenrePresetBundle,
  type CraftDistillSkipReason,
  type CraftKbDocSummary,
  type CraftKbSkillSummary,
  type MaterialSummary,
  type PresetHubPackRecord,
} from '@closure/shared-contracts';
import type { ExpertProfileCatalogItem } from '@closure/shared-contracts/renderer';
import {
  Badge,
  Button,
  FluentIcon,
  Input,
  Tab,
  TabList,
  Tooltip,
} from '../../shared/components/fluent';
import { DetailPane, createDetailPaneStore } from '../../shared/components/detail-pane';
import {
  PanelBody,
  PanelEmpty,
  PanelError,
  PanelHeader,
  PanelLoading,
  PanelShell,
  PanelToolbar,
} from '../../shared/components/panel';
import { AnimatedMetric, ContentTransition } from '../../shared/components/motion';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useCraftStore } from '../../shared/store/craftStore';
import { useToastStore } from '../../shared/store/toastStore';
import { listMaterials } from '../../shared/api/materials';
import { presetHubApi } from '../../shared/api/presetHubApi';
import type { CraftTab } from '../../shared/store/craftStore';
import { craftPhaseLabelKey, craftStats, filterCraftCards, formatElapsedMs } from './craftView';
import {
  consumeCraftHubTab,
  extractPinnedCraftGuideIds,
  MAX_PINNED_CRAFT_GUIDES,
  migrateLegacyPinnedCraftGuides,
  normalizeProjectKey,
  readLegacyPinnedCraftGuides,
  resolveUiAllowAdult,
  subscribeCraftHubTab,
  togglePinnedCraftGuide,
  type CraftHubExtraTab,
} from './craftHubNavigation';
import { CraftQueueView } from './CraftQueueView';
import { CraftCardRow } from './CraftCardRow';
import { CraftCardDetail } from './CraftCardDetail';
import { CraftMergeReviewView } from './CraftMergeReviewView';
import { CraftTermsView } from './CraftTermsView';
import { CraftGuidesView, craftDocTypeLabel } from './CraftGuidesView';
import { CraftGuideDetail } from './CraftGuideDetail';
import { CraftSkillsView } from './CraftSkillsView';
import { CraftSkillDetail } from './CraftSkillDetail';
import { CraftPacksView } from './CraftPacksView';
import { CraftPackDetail } from './CraftPackDetail';
import { NewCraftCardDialog } from './NewCraftCardDialog';
import { LearnSkillDialog } from './LearnSkillDialog';
import { isSandboxShowcaseMeta, notifySandboxReadonly } from '../tour/sandboxGuard';
import { getDesktopNamespace } from '../../shared/api/callDesktop';

type AnyCraftPageTab = CraftTab | CraftHubExtraTab;
const CRAFT_ALL_TABS: ReadonlyArray<{ id: AnyCraftPageTab; labelKey: string }> = [
  { id: 'guides', labelKey: 'craft.tabs.guides' },
  { id: 'skills', labelKey: 'craft.tabs.skills' },
  { id: 'packs', labelKey: 'craft.tabs.packs' },
  { id: 'queue', labelKey: 'craft.tabs.queue' },
  { id: 'all', labelKey: 'craft.tabs.all' },
  { id: 'rejected', labelKey: 'craft.tabs.rejected' },
  { id: 'terms', labelKey: 'craft.tabs.terms' },
];
function isHubExtraTab(tab: string): tab is CraftHubExtraTab {
  return tab === 'guides' || tab === 'skills' || tab === 'packs';
}

export const craftDetailPaneStore = createDetailPaneStore({
  tabs: ['detail'] as const,
  defaultTab: 'detail',
  width: { default: 500, min: 360, max: 760 },
});

export function CraftPage() {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);
  const craftTab = useCraftStore((s) => s.craftTab);
  const setCraftTab = useCraftStore((s) => s.setCraftTab);
  const toggleCraftTagFilter = useCraftStore((s) => s.toggleCraftTagFilter);
  const clearCraftFilters = useCraftStore((s) => s.clearCraftFilters);
  const tagFilter = useCraftStore((s) => s.craftTagFilter);
  const materialFilter = useCraftStore((s) => s.craftMaterialFilter);
  const cards = useCraftStore((s) => s.craftCards);
  const cardsLoading = useCraftStore((s) => s.craftCardsLoading);
  const cardsError = useCraftStore((s) => s.craftCardsError);
  const cardsLoaded = useCraftStore((s) => s.craftCardsLoaded);
  const terms = useCraftStore((s) => s.craftTerms);
  const mergeReviews = useCraftStore((s) => s.craftMergeReviews);
  const materialNames = useCraftStore((s) => s.craftMaterialNames);
  const progress = useCraftStore((s) => s.craftDistillProgress);
  const ledgers = useCraftStore((s) => s.craftDistillLedgers);
  const ledgersLoaded = useCraftStore((s) => s.craftDistillLedgersLoaded);
  const cardDetailId = useCraftStore((s) => s.craftCardDetailId);
  const activeReviewId = useCraftStore((s) => s.craftActiveReviewId);
  const loadCraftCard = useCraftStore((s) => s.loadCraftCard);
  const clearCraftCard = useCraftStore((s) => s.clearCraftCard);
  const openCraftMergeReview = useCraftStore((s) => s.openCraftMergeReview);
  const closeCraftMergeReview = useCraftStore((s) => s.closeCraftMergeReview);
  const loadCraftCards = useCraftStore((s) => s.loadCraftCards);
  const loadCraftTerms = useCraftStore((s) => s.loadCraftTerms);
  const loadCraftMergeReviews = useCraftStore((s) => s.loadCraftMergeReviews);
  const loadCraftDistillLedgers = useCraftStore((s) => s.loadCraftDistillLedgers);
  const loadCraftMaterialNames = useCraftStore((s) => s.loadCraftMaterialNames);
  const runCraftDistill = useCraftStore((s) => s.runCraftDistill);
  const currentProject = useAppStore((s) => s.currentProject);
  const creativeFields = useAppStore((s) => s.creativeFields);
  const updateField = useAppStore((s) => s.updateField);
  const projectDocumentHydrated = useAppStore((s) => s.projectDocumentHydrated);
  const projectWritingRulesByPath = useAppStore((s) => s.projectWritingRulesByPath);
  const loadProjectWritingRulesConfig = useAppStore((s) => s.loadProjectWritingRulesConfig);
  const showToast = useToastStore((s) => s.showToast);
  const detailPane = craftDetailPaneStore.useState();
  const [hubTab, setHubTab] = useState<CraftHubExtraTab | null>(() => consumeCraftHubTab());
  const autoLandedGuidesRef = useRef(false);
  const [cardSearchQuery, setCardSearchQuery] = useState('');
  const [newCardDialogOpen, setNewCardDialogOpen] = useState(false);
  const [learnDialogOpen, setLearnDialogOpen] = useState(false);
  const isSandboxShowcase = isSandboxShowcaseMeta(currentProject);
  // ── Hub 资产本地状态（guides / skills / experts / packs）──
  const [guides, setGuides] = useState<CraftKbDocSummary[]>([]);
  const [guidesLoading, setGuidesLoading] = useState(false);
  const [guidesError, setGuidesError] = useState<string | null>(null);
  const [selectedGuideId, setSelectedGuideId] = useState<string | null>(null);
  const [skills, setSkills] = useState<CraftKbSkillSummary[]>([]);
  const [skillsLoading, setSkillsLoading] = useState(false);
  const [skillsError, setSkillsError] = useState<string | null>(null);
  const [selectedSkillId, setSelectedSkillId] = useState<string | null>(null);
  const [expertProfiles, setExpertProfiles] = useState<ExpertProfileCatalogItem[]>([]);
  const [expertsLoading, setExpertsLoading] = useState(false);
  const [expertsError, setExpertsError] = useState<string | null>(null);
  const [packs, setPacks] = useState<PresetHubPackRecord[]>([]);
  const [packsLoading, setPacksLoading] = useState(false);
  const [packsError, setPacksError] = useState<string | null>(null);
  const [selectedPackId, setSelectedPackId] = useState<string | null>(null);
  const [pinRevision, setPinRevision] = useState(0);
  const migratedPinProjectRef = useRef<string | null>(null);
  useEffect(() => {
    const requested = consumeCraftHubTab();
    if (requested !== null) {
      autoLandedGuidesRef.current = true;
      setHubTab(requested);
    }
    return subscribeCraftHubTab((nextTab) => {
      autoLandedGuidesRef.current = true;
      setHubTab(consumeCraftHubTab() ?? nextTab);
    });
  }, []);
  const prevCraftTabRef = useRef(craftTab);
  const prevMaterialFilterRef = useRef(materialFilter);
  useEffect(() => {
    if (
      prevCraftTabRef.current !== craftTab ||
      (materialFilter !== null && prevMaterialFilterRef.current !== materialFilter)
    ) {
      autoLandedGuidesRef.current = true;
      setHubTab(null);
    }
    prevCraftTabRef.current = craftTab;
    prevMaterialFilterRef.current = materialFilter;
  }, [craftTab, materialFilter]);
  const projectPath = currentProject?.path ?? null;
  const pinnedDocIds = useMemo(() => {
    void pinRevision;
    if (!projectPath) return [];
    const persisted = extractPinnedCraftGuideIds(creativeFields);
    return persisted ?? readLegacyPinnedCraftGuides(projectPath);
  }, [creativeFields, pinRevision, projectPath]);
  useEffect(() => {
    if (projectPath && typeof loadProjectWritingRulesConfig === 'function') {
      void loadProjectWritingRulesConfig(projectPath);
    }
  }, [projectPath, loadProjectWritingRulesConfig]);
  // Wave 19C: one-time migration of legacy localStorage pins into creative_preferences.pinnedCraftGuideIds.
  useEffect(() => {
    if (!projectPath || !projectDocumentHydrated || isSandboxShowcase) return;
    const normKey = normalizeProjectKey(projectPath);
    if (!normKey || migratedPinProjectRef.current === normKey) return;
    migratedPinProjectRef.current = normKey;
    const migrated = migrateLegacyPinnedCraftGuides(projectPath, {
      creativeFields,
      updateField,
    });
    if (migrated !== null) setPinRevision((n) => n + 1);
  }, [creativeFields, isSandboxShowcase, projectDocumentHydrated, projectPath, updateField]);
  const allowAdult = useMemo(
    () => resolveUiAllowAdult(currentProject, projectWritingRulesByPath),
    [currentProject, projectWritingRulesByPath],
  );
  const projectGenreTags = useMemo<string[]>(() => {
    const brief = creativeFields?.creative_brief as { genre_tags?: unknown } | undefined;
    if (!Array.isArray(brief?.genre_tags)) return [];
    return brief.genre_tags.filter(
      (g): g is string => typeof g === 'string' && g.trim().length > 0,
    );
  }, [creativeFields]);
  const recommendedDocIds = useMemo(() => {
    if (projectGenreTags.length === 0) return new Set<string>();
    try {
      const bundle = resolveGenrePresetBundle(projectGenreTags, allowAdult);
      return bundle.isFallback || bundle.matchedTaxonomyValues.length === 0
        ? new Set<string>()
        : new Set<string>(bundle.playbookIds);
    } catch {
      return new Set<string>();
    }
  }, [projectGenreTags, allowAdult]);
  const mountedRef = useRef(true);
  const guidesReqSeqRef = useRef(0);
  const skillsReqSeqRef = useRef(0);
  const expertsReqSeqRef = useRef(0);
  const packsReqSeqRef = useRef(0);
  const batchPoolReqSeqRef = useRef(0);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      guidesReqSeqRef.current += 1;
      skillsReqSeqRef.current += 1;
      expertsReqSeqRef.current += 1;
      packsReqSeqRef.current += 1;
      batchPoolReqSeqRef.current += 1;
    };
  }, []);
  const loadGuides = useCallback(async () => {
    const reqSeq = ++guidesReqSeqRef.current;
    setGuidesLoading(true);
    setGuidesError(null);
    try {
      const res = await presetHubApi.listDocs({ allowAdult, locale: resolvedLocale });
      if (!mountedRef.current || guidesReqSeqRef.current !== reqSeq) return;
      // 客户端双轨防御兜底：全龄模式下绝不展示 adult_only 文档
      const safeDocs = allowAdult
        ? res.docs
        : res.docs.filter((doc) => doc.ratingScope === 'general');
      setGuides(safeDocs);
    } catch (err) {
      if (!mountedRef.current || guidesReqSeqRef.current !== reqSeq) return;
      setGuidesError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current && guidesReqSeqRef.current === reqSeq) {
        setGuidesLoading(false);
      }
    }
  }, [allowAdult, resolvedLocale]);
  const loadSkills = useCallback(async () => {
    const reqSeq = ++skillsReqSeqRef.current;
    setSkillsLoading(true);
    setSkillsError(null);
    try {
      const res = await presetHubApi.listSkills();
      if (!mountedRef.current || skillsReqSeqRef.current !== reqSeq) return;
      setSkills(res.skills);
    } catch (err) {
      if (!mountedRef.current || skillsReqSeqRef.current !== reqSeq) return;
      setSkillsError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current && skillsReqSeqRef.current === reqSeq) {
        setSkillsLoading(false);
      }
    }
  }, []);
  const loadExpertProfiles = useCallback(async () => {
    const reqSeq = ++expertsReqSeqRef.current;
    const listFn = getDesktopNamespace('deepInquiry')?.listExpertProfiles;
    if (typeof listFn !== 'function') {
      setExpertProfiles([]);
      setExpertsError(null);
      setExpertsLoading(false);
      return;
    }
    setExpertsLoading(true);
    setExpertsError(null);
    try {
      const res = await listFn({
        ...(projectPath ? { projectPath } : {}),
        includeBlocked: true,
      });
      if (!mountedRef.current || expertsReqSeqRef.current !== reqSeq) return;
      if (res?.ok === false) {
        setExpertProfiles([]);
        setExpertsError(res.error ?? 'list-expert-profiles-failed');
      } else {
        setExpertProfiles(Array.isArray(res?.profiles) ? res.profiles : []);
      }
    } catch (err) {
      if (!mountedRef.current || expertsReqSeqRef.current !== reqSeq) return;
      setExpertsError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current && expertsReqSeqRef.current === reqSeq) {
        setExpertsLoading(false);
      }
    }
  }, [projectPath]);
  const loadPacks = useCallback(async () => {
    const reqSeq = ++packsReqSeqRef.current;
    setPacksLoading(true);
    setPacksError(null);
    try {
      const res = await presetHubApi.listPacks({ allowAdult });
      if (!mountedRef.current || packsReqSeqRef.current !== reqSeq) return;
      const safePacks = allowAdult
        ? res.packs
        : res.packs.filter((p) => p.ratingScope === 'general');
      setPacks(safePacks);
    } catch (err) {
      if (!mountedRef.current || packsReqSeqRef.current !== reqSeq) return;
      setPacksError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current && packsReqSeqRef.current === reqSeq) {
        setPacksLoading(false);
      }
    }
  }, [allowAdult]);
  // 初装装载 E10.2b 清单与全局知识库资产（切项目时按 projectId 刷新项目材料名缓存）。
  useEffect(() => {
    const craft = useCraftStore.getState();
    craft.subscribeCraftEvents();
    craft.onCraftSurfacesVisibility(true);
    return () => {
      useCraftStore.getState().onCraftSurfacesVisibility(false);
    };
  }, []);

  useEffect(() => {
    void loadCraftCards(false);
    void loadCraftTerms(false);
    void loadCraftMergeReviews(false);
    void loadCraftDistillLedgers(false);
    void loadCraftMaterialNames(false);
  }, [
    loadCraftCards,
    loadCraftTerms,
    loadCraftMergeReviews,
    loadCraftDistillLedgers,
    loadCraftMaterialNames,
    currentProject?.projectId,
  ]);
  useEffect(() => {
    void loadGuides();
    void loadSkills();
    void loadExpertProfiles();
    void loadPacks();
  }, [loadGuides, loadSkills, loadExpertProfiles, loadPacks]);

  // 切回全龄项目时清理可能指向 adult_only 指南的选中详情。
  useEffect(() => {
    if (!allowAdult && selectedGuideId !== null) {
      const hit = guides.find((g) => g.id === selectedGuideId);
      if (hit && hit.ratingScope !== 'general') {
        setSelectedGuideId(null);
      }
    }
  }, [allowAdult, guides, selectedGuideId]);

  // 批量蒸馏材料池（保留原有 CR-2b-20 / F8 CR-6 行为）。
  const [batchPool, setBatchPool] = useState<MaterialSummary[] | null>(null);
  const [batchPoolKnown, setBatchPoolKnown] = useState(false);
  const [batchBusy, setBatchBusy] = useState(false);
  const projectId = currentProject?.projectId ?? null;
  const loadBatchPool = useCallback(async () => {
    const reqSeq = ++batchPoolReqSeqRef.current;
    setBatchPoolKnown(false);
    try {
      const rows = await listMaterials({ scope: 'global' });
      if (!mountedRef.current || batchPoolReqSeqRef.current !== reqSeq) return;
      const merged = [...rows];
      if (projectId !== null) {
        const projectRows = await listMaterials({ scope: 'project', projectId });
        if (!mountedRef.current || batchPoolReqSeqRef.current !== reqSeq) return;
        merged.push(...projectRows);
      }
      const byId = new Map<string, MaterialSummary>();
      for (const m of merged) byId.set(m.materialId, m);
      setBatchPool(
        [...byId.values()].filter((m) => m.status === 'ready' || m.status === 'low-confidence'),
      );
      setBatchPoolKnown(true);
    } catch {
      if (!mountedRef.current || batchPoolReqSeqRef.current !== reqSeq) return;
      setBatchPool([]);
      setBatchPoolKnown(false);
    }
  }, [projectId]);
  useEffect(() => {
    void loadBatchPool();
  }, [loadBatchPool]);

  const batchTargets = (batchPool ?? []).flatMap((m) => {
    const ledger = ledgers.find((l) => l.materialId === m.materialId);
    return ledger === undefined || ledger.status === 'failed' ? [m.materialId] : [];
  });
  const batchKnown = batchPoolKnown && cardsLoaded && ledgersLoaded;

  const handleBatchDistill = async () => {
    if (batchBusy || batchTargets.length === 0) return;
    setBatchBusy(true);
    try {
      const result = await runCraftDistill(batchTargets);
      if (result.ok) {
        if (result.queued.length > 0) {
          showToast(
            t('craft.distill.batchQueuedToast', { count: result.queued.length }),
            'success',
          );
        }
        for (const skip of result.skipped) {
          showToast(t(`craft.distill.skip.${skip.reason as CraftDistillSkipReason}`), 'warning');
        }
      } else {
        showToast(
          t('craft.distill.failedToast', { message: result.message ?? result.error }),
          'error',
        );
      }
    } catch (err) {
      showToast(
        t('craft.distill.failedToast', {
          message: err instanceof Error ? err.message : String(err),
        }),
        'error',
      );
    } finally {
      setBatchBusy(false);
    }
  };

  const userManualCards = useMemo(
    () => guides.filter((g) => g.source === 'user_overlay'),
    [guides],
  );

  const stats = craftStats(cards, terms);
  useEffect(() => {
    if (
      autoLandedGuidesRef.current ||
      hubTab !== null ||
      materialFilter !== null ||
      craftTab !== 'queue' ||
      !cardsLoaded
    )
      return;
    if (
      stats.pending === 0 &&
      stats.dispute === 0 &&
      stats.pendingTerms === 0 &&
      mergeReviews.length === 0
    ) {
      autoLandedGuidesRef.current = true;
      setHubTab('guides');
    }
  }, [
    cardsLoaded,
    craftTab,
    hubTab,
    materialFilter,
    mergeReviews.length,
    stats.dispute,
    stats.pending,
    stats.pendingTerms,
  ]);
  const actionableStats = [
    stats.pending > 0
      ? {
          key: 'pending',
          color: 'warning' as const,
          labelKey: 'craft.stats.pending',
          count: stats.pending,
        }
      : null,
    stats.pendingTerms > 0
      ? {
          key: 'pendingTerms',
          color: 'informative' as const,
          labelKey: 'craft.stats.pendingTerms',
          count: stats.pendingTerms,
        }
      : null,
    stats.dispute > 0
      ? {
          key: 'dispute',
          color: 'danger' as const,
          labelKey: 'craft.stats.dispute',
          count: stats.dispute,
        }
      : null,
  ].filter((item): item is NonNullable<typeof item> => item !== null);
  const renderStatLabel = (labelKey: string, count: number) => {
    const marker = '__METRIC__';
    const raw = t(labelKey, { count: marker });
    const idx = raw.indexOf(marker);
    if (idx < 0) return t(labelKey, { count });
    return (
      <>
        {raw.slice(0, idx)}
        <AnimatedMetric value={count} format={{ useGrouping: false }} />
        {raw.slice(idx + marker.length)}
      </>
    );
  };
  const activeTab: AnyCraftPageTab = hubTab ?? craftTab;
  const filter = {
    tags: tagFilter,
    materialId: materialFilter ?? undefined,
    query: cardSearchQuery,
  };
  const runningEntries = Object.values(progress).filter(
    (e) => e.status === 'running' || e.status === 'pending',
  );
  for (const ledger of ledgers) {
    if (
      (ledger.status === 'running' || ledger.status === 'pending') &&
      progress[ledger.materialId] === undefined &&
      !runningEntries.some((e) => e.materialId === ledger.materialId)
    ) {
      runningEntries.push({
        materialId: ledger.materialId,
        status: ledger.status,
        phase: ledger.phase,
        elapsedMs: 0,
      });
    }
  }

  const clearHubSelections = useCallback(() => {
    setSelectedGuideId(null);
    setSelectedSkillId(null);
    setSelectedPackId(null);
  }, []);

  const handleSelectTab = (next: AnyCraftPageTab) => {
    if (isHubExtraTab(next)) {
      setHubTab(next);
      clearCraftCard();
      closeCraftMergeReview();
      if (next !== 'guides') setSelectedGuideId(null);
      if (next !== 'skills') setSelectedSkillId(null);
      if (next !== 'packs') setSelectedPackId(null);
    } else {
      setHubTab(null);
      clearHubSelections();
      setCraftTab(next);
    }
  };

  const openCard = (cardId: string) => {
    clearHubSelections();
    void loadCraftCard(cardId, false);
  };

  const openMergeReview = (reviewId: string) => {
    clearHubSelections();
    openCraftMergeReview(reviewId);
  };

  const handleSelectGuide = (docId: string) => {
    clearCraftCard();
    closeCraftMergeReview();
    setSelectedSkillId(null);
    setSelectedPackId(null);
    setSelectedGuideId(docId);
  };

  const handleSelectSkill = (skillId: string) => {
    clearCraftCard();
    closeCraftMergeReview();
    setSelectedGuideId(null);
    setSelectedPackId(null);
    setSelectedSkillId(skillId);
  };

  const handleSelectPack = (packId: string) => {
    clearCraftCard();
    closeCraftMergeReview();
    setSelectedGuideId(null);
    setSelectedSkillId(null);
    setSelectedPackId(packId);
  };

  const handleTogglePinGuide = (docId: string) => {
    if (!currentProject?.path) {
      showToast(t('craft.hub.guides.pinNeedsProject'), 'warning');
      return;
    }
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    const { pinned, limitReached } = togglePinnedCraftGuide(currentProject.path, docId, {
      creativeFields,
      updateField,
    });
    if (limitReached) {
      showToast(t('craft.hub.guides.pinLimitReached', { max: MAX_PINNED_CRAFT_GUIDES }), 'warning');
      return;
    }
    setPinRevision((n) => n + 1);
    showToast(
      pinned
        ? t('craft.hub.guides.pinnedToast', { project: currentProject.name })
        : t('craft.hub.guides.unpinnedToast', { project: currentProject.name }),
      'success',
    );
  };

  const selectedGuide = useMemo(
    () =>
      selectedGuideId !== null ? (guides.find((g) => g.id === selectedGuideId) ?? null) : null,
    [guides, selectedGuideId],
  );
  const selectedSkill = useMemo(
    () =>
      selectedSkillId !== null ? (skills.find((s) => s.skillId === selectedSkillId) ?? null) : null,
    [skills, selectedSkillId],
  );
  const selectedPack = useMemo(
    () =>
      selectedPackId !== null ? (packs.find((p) => p.packId === selectedPackId) ?? null) : null,
    [packs, selectedPackId],
  );

  const closeActiveDetail = () => {
    if (cardDetailId !== null) clearCraftCard();
    else if (activeReviewId !== null) closeCraftMergeReview();
    else clearHubSelections();
  };

  const detailMeta = (() => {
    if (cardDetailId !== null) {
      return {
        open: true,
        label: t('craft.detail.label'),
        title: t('craft.detail.label'),
        anchor: `card:${cardDetailId}`,
      };
    }
    if (activeReviewId !== null) {
      return {
        open: true,
        label: t('craft.merge.title'),
        title: t('craft.merge.title'),
        anchor: `merge:${activeReviewId}`,
      };
    }
    if (selectedGuideId !== null) {
      return {
        open: true,
        label: t('craft.hub.guides.detailLabel'),
        title: selectedGuide?.title ?? t('craft.hub.guides.detailLabel'),
        anchor: `guide:${selectedGuideId}`,
      };
    }
    if (selectedSkillId !== null) {
      return {
        open: true,
        label: t('craft.hub.skills.detailLabel'),
        title: selectedSkill?.name ?? t('craft.hub.skills.detailLabel'),
        anchor: `skill:${selectedSkillId}`,
      };
    }
    if (selectedPack !== null) {
      return {
        open: true,
        label: t('craft.hub.packs.detailLabel'),
        title: selectedPack.name,
        anchor: `pack:${selectedPack.packId}`,
      };
    }
    return { open: false, label: '', title: '', anchor: '' };
  })();

  const isLegacyCardTab = !isHubExtraTab(activeTab);

  const renderTab = () => {
    switch (activeTab) {
      case 'guides':
        return (
          <CraftGuidesView
            docs={guides}
            loading={guidesLoading}
            error={guidesError}
            selectedDocId={selectedGuideId}
            pinnedDocIds={pinnedDocIds}
            recommendedDocIds={recommendedDocIds}
            hasProject={currentProject !== null}
            onSelectDoc={handleSelectGuide}
            onTogglePin={handleTogglePinGuide}
            onRetry={() => {
              void loadGuides();
            }}
          />
        );
      case 'skills':
        return (
          <CraftSkillsView
            skills={skills}
            loading={skillsLoading}
            error={skillsError}
            selectedSkillId={selectedSkillId}
            onSelectSkill={handleSelectSkill}
            onRetry={() => {
              void loadSkills();
            }}
            expertProfiles={expertProfiles}
            expertsLoading={expertsLoading}
            expertsError={expertsError}
            onRetryExperts={() => {
              void loadExpertProfiles();
            }}
            onOpenLearnDialog={() => setLearnDialogOpen(true)}
          />
        );
      case 'packs':
        return (
          <CraftPacksView
            packs={packs}
            loading={packsLoading}
            error={packsError}
            selectedPackId={selectedPackId}
            onSelectPack={handleSelectPack}
            onRetry={() => {
              void loadPacks();
            }}
          />
        );
      case 'queue':
        return (
          <CraftQueueView
            cards={cards}
            mergeReviews={mergeReviews}
            terms={terms}
            materialNames={materialNames}
            progress={progress}
            tagFilter={tagFilter}
            materialFilter={materialFilter}
            searchQuery={cardSearchQuery}
            selectedCardId={cardDetailId}
            selectedReviewId={activeReviewId}
            onOpenCard={openCard}
            onOpenReview={openMergeReview}
            onToggleTag={toggleCraftTagFilter}
            batchTargets={batchTargets}
            batchPoolKnown={batchPoolKnown}
            batchListsKnown={cardsLoaded && ledgersLoaded}
            distillRunningCount={runningEntries.length}
          />
        );
      case 'all':
      case 'rejected': {
        const status = activeTab === 'rejected' ? ('rejected' as const) : undefined;
        const rows = filterCraftCards(cards, {
          ...filter,
          ...(status !== undefined ? { status } : {}),
        });
        const q = cardSearchQuery.trim().toLowerCase();
        // BUG-W9B-P2-05：手动新建的手艺卡保存到全局 user_overlay，同步在「全部卡」中展示并计入总数，
        // 避免点击「新建手艺卡」保存后「全部卡」仍显 0 让作者误以为保存失败。
        const manualRows =
          activeTab === 'all' && materialFilter === null
            ? userManualCards.filter((doc) => {
                if (tagFilter.length > 0 && !tagFilter.every((tg) => doc.tags.includes(tg))) {
                  return false;
                }
                if (!q) return true;
                return (
                  doc.title.toLowerCase().includes(q) ||
                  (doc.summary?.toLowerCase().includes(q) ?? false) ||
                  doc.tags.some((tg) => tg.toLowerCase().includes(q))
                );
              })
            : [];
        const totalVisibleRows = rows.length + manualRows.length;
        const listStateKey =
          cardsError !== null
            ? 'error'
            : cardsLoading && totalVisibleRows === 0
              ? 'loading'
              : totalVisibleRows === 0
                ? 'empty'
                : 'ready';
        return (
          <PanelBody flush fadeEdges={false} className="materials-listwrap" stateKey={listStateKey}>
            {cardsError !== null && (
              <PanelError
                className="materials-state"
                data-craft-empty="error"
                title={t('craft.list.error', { message: cardsError })}
              />
            )}
            {cardsLoading && totalVisibleRows === 0 && (
              <PanelLoading
                className="materials-state"
                rows={4}
                twoLine
                label={t('craft.list.loading')}
              />
            )}
            {!cardsLoading && cardsError === null && totalVisibleRows === 0 && (
              <PanelEmpty
                className="materials-state"
                data-craft-empty={activeTab}
                iconName={activeTab === 'rejected' ? 'delete' : 'library'}
                decorated={
                  activeTab === 'all' &&
                  cards.length === 0 &&
                  userManualCards.length === 0 &&
                  cardSearchQuery.trim() === ''
                }
                title={
                  cardSearchQuery.trim().length > 0
                    ? t('craft.list.searchEmpty')
                    : t(activeTab === 'rejected' ? 'craft.rejected.empty' : 'craft.list.empty')
                }
                actions={
                  activeTab === 'all' && cardSearchQuery.trim() === '' ? (
                    <Button
                      type="button"
                      size="small"
                      appearance="primary"
                      icon={<FluentIcon name="add" />}
                      onClick={() => setNewCardDialogOpen(true)}
                    >
                      {t('craft.action.newCard')}
                    </Button>
                  ) : undefined
                }
              />
            )}
            {totalVisibleRows > 0 && (
              <div className="materials-list">
                {manualRows.map((doc) => (
                  <div
                    key={`manual:${doc.id}`}
                    role="button"
                    tabIndex={0}
                    className={`materials-row craft-row${selectedGuideId === doc.id ? ' is-selected' : ''}`}
                    data-craft-manual-card={doc.id}
                    onClick={() => handleSelectGuide(doc.id)}
                    onKeyDown={(e) => {
                      if (e.target !== e.currentTarget) return;
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        handleSelectGuide(doc.id);
                      }
                    }}
                  >
                    <div className="materials-cell materials-cell--title">
                      <span className="materials-name">{doc.title}</span>
                      {doc.summary && <span className="materials-preview">{doc.summary}</span>}
                    </div>
                    <div className="materials-cell">
                      <span className="materials-badge materials-badge--ok">
                        {t('craft.hub.source.user_overlay')}
                      </span>
                    </div>
                    <div className="materials-cell">
                      <span className="materials-badge">{craftDocTypeLabel(doc.craftType, t)}</span>
                    </div>
                    <div className="materials-cell materials-cell--tags">
                      {doc.tags.map((tg) => (
                        <Button
                          key={tg}
                          type="button"
                          size="small"
                          appearance="subtle"
                          className={`materials-chip materials-crafttag${tagFilter.includes(tg) ? ' is-active' : ''}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleCraftTagFilter(tg);
                          }}
                        >
                          #{tg}
                        </Button>
                      ))}
                    </div>
                  </div>
                ))}
                {rows.map((card) => (
                  <CraftCardRow
                    key={card.cardId}
                    card={card}
                    terms={terms}
                    tagFilter={tagFilter}
                    selected={cardDetailId === card.cardId}
                    onOpen={() => openCard(card.cardId)}
                    onToggleTag={toggleCraftTagFilter}
                  />
                ))}
              </div>
            )}
          </PanelBody>
        );
      }
      case 'terms':
        return <CraftTermsView searchQuery={cardSearchQuery} />;
    }
  };

  const headerCount = (() => {
    if (activeTab === 'guides') return guides.length;
    if (activeTab === 'skills') {
      return skills.filter((s) => !/^(?:search-boost-|internal-|debug-)/i.test(s.skillId)).length;
    }
    if (activeTab === 'packs') return packs.length;
    if (activeTab === 'all') {
      return cardsLoaded || userManualCards.length > 0
        ? cards.length + userManualCards.length
        : undefined;
    }
    return cardsLoaded ? cards.length : undefined;
  })();

  return (
    <div className="materials-page-host closure-detail-host" data-craft-page="true">
      <PanelShell
        as="div"
        surface="chrome"
        className="materials-page materials-page--shell craft-page"
      >
        <PanelHeader
          className="materials-header craft-header"
          title={t('craft.title')}
          count={isLegacyCardTab ? headerCount : undefined}
          extra={
            <>
              <Button
                type="button"
                appearance="secondary"
                size="small"
                icon={<FluentIcon name="add" />}
                onClick={() => setNewCardDialogOpen(true)}
                data-craft-action="new-card"
              >
                {t('craft.action.newCard')}
              </Button>
              {isLegacyCardTab && (
                <Tooltip
                  label={
                    !batchKnown
                      ? t('craft.distill.batchPoolUnknown')
                      : batchTargets.length === 0
                        ? t('craft.distill.batchEmpty')
                        : t('craft.distill.batchRunHint', { count: batchTargets.length })
                  }
                  placement="top"
                >
                  <Button
                    type="button"
                    appearance="primary"
                    size="small"
                    icon={<FluentIcon name="dataUsage" />}
                    disabled={batchBusy || !batchKnown || batchTargets.length === 0}
                    onClick={() => {
                      void handleBatchDistill();
                    }}
                    data-craft-action="batch-distill"
                  >
                    {t('craft.distill.batchRun')}
                  </Button>
                </Tooltip>
              )}
              <Tooltip label={t('craft.action.refresh')} placement="top">
                <Button
                  type="button"
                  appearance="subtle"
                  size="small"
                  icon={<FluentIcon name="refresh" />}
                  className="materials-iconbtn"
                  aria-label={t('craft.action.refresh')}
                  onClick={() => {
                    void loadCraftCards(true);
                    void loadCraftTerms(true);
                    void loadCraftMergeReviews(true);
                    void loadCraftDistillLedgers(true);
                    void loadBatchPool();
                    void loadGuides();
                    void loadSkills();
                    void loadExpertProfiles();
                    void loadPacks();
                  }}
                />
              </Tooltip>
            </>
          }
        />

        <PanelToolbar className="materials-toolbar materials-toolbar--bar craft-toolbar">
          <TabList
            key={resolvedLocale}
            size="small"
            className="craft-hub-tabs"
            selectedValue={activeTab}
            onTabSelect={(_, data) => handleSelectTab(data.value as AnyCraftPageTab)}
          >
            {CRAFT_ALL_TABS.map((tab) => (
              <Tab
                key={tab.id}
                value={tab.id}
                className={`craft-hub-tab${activeTab === tab.id ? ' is-active' : ''}`}
                data-craft-tab={tab.id}
              >
                {t(tab.labelKey)}
              </Tab>
            ))}
          </TabList>
          {isLegacyCardTab && actionableStats.length > 0 && (
            <div className="craft-stats" data-craft-stats="true">
              {actionableStats.map((item) => (
                <Badge
                  key={item.key}
                  size="small"
                  appearance="tint"
                  color={item.color}
                  className="craft-stats-badge"
                  data-craft-stat={item.key}
                >
                  {renderStatLabel(item.labelKey, item.count)}
                </Badge>
              ))}
            </div>
          )}
        </PanelToolbar>

        <div className="materials-main-col craft-main-col">
          {/* 实时搜索框（保留给原有四手艺卡/词表视图；guides/skills/packs 各自自带搜索与筛选栏）。 */}
          {isLegacyCardTab && (
            <div className="craft-hub-filterbar">
              <Input
                size="small"
                className="craft-hub-search"
                contentBefore={<FluentIcon name="search" />}
                placeholder={t('craft.list.searchPlaceholder')}
                value={cardSearchQuery}
                onChange={(_e, data) => setCardSearchQuery(data.value)}
                data-craft-search="true"
              />
              {cardSearchQuery.trim().length > 0 && (
                <Button
                  type="button"
                  size="small"
                  appearance="subtle"
                  onClick={() => setCardSearchQuery('')}
                >
                  {t('craft.list.clearSearch')}
                </Button>
              )}
            </div>
          )}

          {/* 运行中材料条（运行阶段可见性硬要求——相位 + 耗时；台账兜底覆盖事件丢失）。 */}
          {isLegacyCardTab && runningEntries.length > 0 && (
            <div className="materials-cell" data-craft-running={runningEntries.length}>
              {runningEntries.map((entry) => (
                <Tooltip
                  key={entry.materialId}
                  label={materialNames[entry.materialId] ?? entry.materialId}
                  placement="top"
                >
                  <span className="materials-badge materials-badge--amber">
                    {materialNames[entry.materialId] ?? `${entry.materialId.slice(0, 8)}…`}·
                    {entry.status === 'pending'
                      ? t('craft.distill.pendingBadge')
                      : `${t(craftPhaseLabelKey(entry.phase ?? 'extracting'))}·${formatElapsedMs(entry.elapsedMs)}`}
                  </span>
                </Tooltip>
              ))}
            </div>
          )}

          {/* 过滤 chips（材料页 N 卡跳转 + R10 标签过滤的可见态/清除面）。 */}
          {isLegacyCardTab && (materialFilter !== null || tagFilter.length > 0) && (
            <div className="materials-cell" data-craft-filters="true">
              {materialFilter !== null && (
                <Button
                  type="button"
                  size="small"
                  appearance="subtle"
                  className="materials-chip materials-crafttag is-active"
                  onClick={clearCraftFilters}
                  data-craft-filter-material={materialFilter}
                >
                  {materialNames[materialFilter] ?? `${materialFilter.slice(0, 8)}…`} ×
                </Button>
              )}
              {tagFilter.map((tag) => (
                <Button
                  key={tag}
                  type="button"
                  size="small"
                  appearance="subtle"
                  className="materials-chip materials-crafttag is-active"
                  onClick={() => toggleCraftTagFilter(tag)}
                  data-craft-filter-tag={tag}
                >
                  #{tag} ×
                </Button>
              ))}
            </div>
          )}

          <ContentTransition transitionKey={activeTab} className="craft-tab-stage">
            {renderTab()}
          </ContentTransition>
        </div>
      </PanelShell>

      {/* 右侧独立 DetailPane：与 PanelShell 严格同级，零嵌套 PanelShell。 */}
      {detailMeta.open && (
        <DetailPane
          open
          onClose={closeActiveDetail}
          label={detailMeta.label}
          closeLabel={t('craft.detail.close')}
          resizeLabel={t('craft.detail.resize')}
          width={detailPane.width}
          onResize={craftDetailPaneStore.resizeBy}
          title={<span className="materials-detail-heading">{detailMeta.title}</span>}
          data-craft-detail-pane={detailMeta.anchor}
        >
          {cardDetailId !== null ? (
            <CraftCardDetail key={cardDetailId} cardId={cardDetailId} />
          ) : activeReviewId !== null ? (
            <CraftMergeReviewView key={activeReviewId} reviewId={activeReviewId} />
          ) : selectedGuideId !== null ? (
            <CraftGuideDetail
              key={selectedGuideId}
              docId={selectedGuideId}
              allowAdult={allowAdult}
              isPinned={pinnedDocIds.includes(selectedGuideId)}
              hasProject={currentProject !== null}
              onTogglePin={handleTogglePinGuide}
              onDocMutated={(removed) => {
                if (removed) setSelectedGuideId(null);
                void loadGuides();
              }}
            />
          ) : selectedSkillId !== null ? (
            <CraftSkillDetail key={selectedSkillId} skillId={selectedSkillId} />
          ) : selectedPack !== null ? (
            <CraftPackDetail
              key={selectedPack.packId}
              pack={selectedPack}
              onDeleted={() => {
                setSelectedPackId(null);
                void loadPacks();
              }}
            />
          ) : null}
        </DetailPane>
      )}

      <NewCraftCardDialog
        open={newCardDialogOpen}
        allowAdult={allowAdult}
        onClose={() => setNewCardDialogOpen(false)}
        onCreated={(doc, id) => {
          if (doc) {
            setGuides((prev) => [doc, ...prev.filter((g) => g.id !== doc.id)]);
          }
          void loadGuides();
          if (activeTab !== 'all') {
            setHubTab('guides');
          }
          handleSelectGuide(id);
        }}
      />

      <LearnSkillDialog
        open={learnDialogOpen}
        projectPath={projectPath}
        isSandboxShowcase={isSandboxShowcase}
        onClose={() => setLearnDialogOpen(false)}
        onCrystallized={() => {
          void loadSkills();
          void loadExpertProfiles();
          void useAppStore.getState().loadAgentSkills?.();
        }}
      />
    </div>
  );
}
