/**
 * 「设定」页：asset_cards 设定卡与 settings/*.md 设定文档的 master-detail 读写面。
 * 数据读自 useAppStore(creativeFields.asset_cards)（元素级守卫 + adultOnly 分轨过滤），
 * 写经 updateField('asset_cards') / locationCardActions CAS 通道；交互态持久化于 settingSlice。
 */
import { useDeferredValue, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  BUILTIN_CARD_PRESET_PACKS,
  applyCardSchemaActions,
  buildCascadeCleanupForCard,
  createEmptyCardSchemaSpec,
  normalizeCardCategoryId,
  scanDeleteImpactForCard,
  type AssetCard,
  type CardSchemaSpec,
} from '@closure/shared-contracts';
import { randomUUID } from '../../shared/util/id';
import {
  applyCascadeCleanupFields,
  buildDeleteImpactSnapshotFromStore,
  formatDeleteImpactSummary,
  partitionAssetCardsCleanupForLocationCas,
} from '../../shared/utils/deleteImpactCleanup';
import { emptyLocationCards } from '../../shared/store/locationCardActions';
import { atlasWorkspaceApi } from '../../shared/api/atlasWorkspace';
import { cardSchemaApi, hasCardSchemaBridge } from '../../shared/api/cardSchema';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { refreshProjectDocument } from '../../shared/store/projectSubscription';
import { useConfirmStore } from '../../shared/store/confirmStore';
import {
  Button,
  FluentIcon,
  Input,
  MessageBar,
  MessageBarActions,
  MessageBarBody,
  Tab,
  TabList,
  Tooltip,
  Select,
  controlSize,
} from '../../shared/components/fluent';
import { SettingCocreationRenameSlot } from '../cocreation/SettingCocreationRenameSlot';
import { PanelEmpty, PanelShell } from '../../shared/components/panel';
import { AnimatedMetric, ContentTransition } from '../../shared/components/motion';
import {
  acceptAiSupplementsInRaw,
  coerceAssetCards,
  countByGroupKey,
  countPendingAiSupplements,
  effectiveTypeFilter,
  groupCards,
  isKnownCardType,
  cardStatus,
  revertOrRemoveAiSupplementInRaw,
} from './cardList';
import { SettingCardList } from './SettingCardList';
import { CardSummary } from './CardSummary';
import { SettingEmptyState } from './SettingEmptyState';
import { CardForm } from './CardForm';
import { CardSchemaDrawer } from './CardSchemaDrawer';
import { NewCardMenu } from './NewCardMenu';
import { SettingDocsList, useSettingDocs, type SettingDocEntry } from './SettingDocsList';
import { removeCardById, replaceCardById } from './formCardOps';
import { projectCardRelationshipView } from './relationshipProjection';
import { useCardRelationsController } from './cardRelationsController';
import { EmbeddedFileEditor } from '../editor/EmbeddedFileEditor';
import { ensureSafeDeletePortalMounted, useSafeDeleteStore } from '../safe-delete';
import { normalizeProjectPathForCompare, sameProjectPath } from '../../shared/store/projectRunBusy';
import { SettingFieldStatus } from './SettingFieldStatus';
import { SettingTablesTabHost } from './SettingTablesTabHost';
import type { SettingPageTab } from '../../shared/store/settingSlice';
import { dispatchDeepCreativeHandoff } from '../../shared/utils/deepCreativeEntryBridge';

export function collectAdultCardCategoryIds(
  customCategories: readonly { id: string; adultOnly?: boolean }[] = [],
): Set<string> {
  const ids = new Set<string>();
  for (const cat of customCategories) {
    if (cat.adultOnly) ids.add(normalizeCardCategoryId(cat.id));
  }
  for (const pack of BUILTIN_CARD_PRESET_PACKS) {
    for (const cat of pack.customCategories) {
      if (pack.adultOnly || cat.adultOnly) ids.add(normalizeCardCategoryId(cat.id));
    }
  }
  return ids;
}

export function isAdultRestrictedAssetCardRaw(
  raw: Record<string, unknown>,
  adultCategoryIds: ReadonlySet<string>,
): boolean {
  if (
    raw.adultOnly === true ||
    raw.ratingScope === 'adult_only' ||
    raw.rating_scope === 'adult_only'
  ) {
    return true;
  }
  return (
    typeof raw.customCategory === 'string' &&
    adultCategoryIds.has(normalizeCardCategoryId(raw.customCategory))
  );
}

const isAdultModeFlag = (v: unknown): boolean =>
  v === 'adult_native_r18' || v === 'dual_track_hybrid' || v === 'r18';

export function resolveSettingAdultUnlocked(input: {
  project: unknown;
  writingRulesProfile?: string | null;
}): boolean {
  const profile =
    typeof input.writingRulesProfile === 'string'
      ? input.writingRulesProfile.trim().toLowerCase()
      : '';
  if (isAdultModeFlag(profile)) return true;
  const proj = input.project as
    | {
        projectContentMode?: unknown;
        contentMode?: unknown;
        contentRating?: { mode?: unknown; r18?: unknown };
        ratingMode?: unknown;
      }
    | null
    | undefined;
  if (!proj || typeof proj !== 'object') return false;
  return (
    isAdultModeFlag(proj.projectContentMode) ||
    isAdultModeFlag(proj.contentMode) ||
    Boolean(proj.contentRating?.r18) ||
    isAdultModeFlag(proj.contentRating?.mode ?? proj.ratingMode)
  );
}

function hasSafeDeleteBridge(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.closureDesktop?.fs?.previewDeleteImpact === 'function' &&
    typeof window.closureDesktop?.fs?.executeSafeDelete === 'function'
  );
}

export function SettingPage({ initialTab }: { initialTab?: SettingPageTab } = {}) {
  const tablesIdBase = useId();
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);
  const rawCards = useAppStore((s) => s.creativeFields.asset_cards);
  const rawRelationshipGraph = useAppStore((s) => s.creativeFields.relationship_graph);
  const rawGrowthCurve = useAppStore((s) => s.creativeFields.growth_curve);
  const rawEpisodeOutlines = useAppStore((s) => s.creativeFields.episode_outlines);
  const rawOutline = useAppStore((s) => s.creativeFields.outline);
  const novelChapters = useAppStore((s) => s.novelChapters);
  const locationCards = useAppStore(
    (s) => s.locationCardsByProject[s.currentProject?.path ?? ''] ?? emptyLocationCards,
  );
  const [mergeTarget, setMergeTarget] = useState<string | null>(null);
  const toggleFieldLock = useAppStore((s) => s.toggleFieldLock);
  const projectId = useAppStore((s) => s.currentProject?.projectId);
  const projectPath = useAppStore((s) => s.currentProject?.path);
  const projectName = useAppStore((s) => s.currentProject?.name);
  const rawCreativeBrief = useAppStore(
    (s) => s.creativeFields.creative_brief as { genre_tags?: unknown } | undefined,
  );
  const projectGenreTags = useMemo(
    () =>
      Array.isArray(rawCreativeBrief?.genre_tags)
        ? rawCreativeBrief.genre_tags.filter(
            (tag): tag is string => typeof tag === 'string' && tag.trim().length > 0,
          )
        : [],
    [rawCreativeBrief?.genre_tags],
  );
  const inferredAdultFromProject = useAppStore((s) => {
    const normKey = s.currentProject?.path
      ? normalizeProjectPathForCompare(s.currentProject.path)
      : '';
    const rulesProfile = normKey
      ? s.projectWritingRulesByPath?.[normKey]?.bookDistributionProfile
      : undefined;
    return resolveSettingAdultUnlocked({
      project: s.currentProject,
      writingRulesProfile: rulesProfile,
    });
  });
  const isSandboxShowcase = useAppStore((s) =>
    Boolean((s.currentProject as { isSandboxShowcase?: boolean } | null)?.isSandboxShowcase),
  );
  const locked = useAppStore((s) => s.fieldMetadata.asset_cards?.locked === true);
  const growthCurveLocked = useAppStore((s) => s.fieldMetadata.growth_curve?.locked === true);
  const cardRelations = useCardRelationsController(projectId);
  const settingView = useAppStore((s) => s.settingView);
  const worldCustomTablesCount = useAppStore((s) => s.worldCustomTables?.length ?? 0);
  const selectSettingCard = useAppStore((s) => s.selectSettingCard);
  const setSettingTab = useAppStore((s) => s.setSettingTab);
  const setSettingTypeFilter = useAppStore((s) => s.setSettingTypeFilter);
  const hydrateSettingViewState = useAppStore((s) => s.hydrateSettingViewState);

  // Wave 7 M4 + Wave 10.2：项目级自定义卡片分类与 8 控件模板状态（优先从 cardSchemaApi 装入，纯单测无桥时本地回落）
  const [cardSchema, setCardSchema] = useState<CardSchemaSpec>(() => createEmptyCardSchemaSpec());
  const [adultUnlocked, setAdultUnlocked] = useState<boolean>(inferredAdultFromProject);
  const [schemaDrawerOpen, setSchemaDrawerOpen] = useState(false);
  const [schemaBusy, setSchemaBusy] = useState(false);
  const [schemaError, setSchemaError] = useState<string | null>(null);
  const [schemaStatus, setSchemaStatus] = useState<string | null>(null);

  useEffect(() => {
    setSchemaDrawerOpen(false);
    setSchemaBusy(false);
    setSchemaError(null);
    setSchemaStatus(null);
    setCardSchema(createEmptyCardSchemaSpec());
    setAdultUnlocked(inferredAdultFromProject);

    if (!projectPath || !hasCardSchemaBridge()) return;
    let cancelled = false;
    void cardSchemaApi
      .getCardSchema({ projectPath })
      .then((res) => {
        if (cancelled) return;
        setCardSchema(res.schema);
        setAdultUnlocked(res.adultUnlocked);
      })
      .catch(() => {
        // 静默回落默认空规格
      });
    return () => {
      cancelled = true;
    };
  }, [projectPath, inferredAdultFromProject]);

  const handleSaveCardSchema = async (nextSchema: CardSchemaSpec) => {
    setSchemaError(null);
    setSchemaStatus(null);
    if (projectPath && hasCardSchemaBridge()) {
      setSchemaBusy(true);
      try {
        const res = await cardSchemaApi.saveCardSchema({ projectPath, schema: nextSchema });
        if (useAppStore.getState().currentProject?.path !== projectPath) return;
        setCardSchema(res.schema);
      } catch (err) {
        setSchemaError(err instanceof Error ? err.message : String(err));
      } finally {
        setSchemaBusy(false);
      }
      return;
    }
    setCardSchema(nextSchema);
  };

  const handleApplyCardPreset = async (presetId: string) => {
    setSchemaError(null);
    setSchemaStatus(null);
    if (projectPath && hasCardSchemaBridge()) {
      setSchemaBusy(true);
      try {
        const res = await cardSchemaApi.applyCardPreset({ projectPath, presetId });
        if (useAppStore.getState().currentProject?.path !== projectPath) return;
        if (!res.ok) {
          setSchemaError(res.message);
          return;
        }
        setCardSchema(res.schema);
        const packName =
          res.preset?.name ??
          BUILTIN_CARD_PRESET_PACKS.find((p) => p.id === presetId)?.name ??
          presetId;
        setSchemaStatus(
          t('settingPage.schemaDrawer.presets.appliedSuccess', {
            name: packName,
          }),
        );
      } catch (err) {
        setSchemaError(err instanceof Error ? err.message : String(err));
      } finally {
        setSchemaBusy(false);
      }
      return;
    }
    try {
      const next = applyCardSchemaActions(cardSchema, [{ op: 'apply_preset', presetId }], {
        allowAdult: adultUnlocked,
      });
      setCardSchema(next);
      const pack = BUILTIN_CARD_PRESET_PACKS.find((p) => p.id === presetId);
      if (pack) {
        setSchemaStatus(t('settingPage.schemaDrawer.presets.appliedSuccess', { name: pack.name }));
      }
    } catch (err) {
      setSchemaError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleToggleCustomFieldCoreLock = (fieldKey: string, nextCoreLock: boolean) => {
    if (locked || isSandboxShowcase) return;
    try {
      const next = applyCardSchemaActions(
        cardSchema,
        [
          {
            op: 'update_field',
            key: fieldKey,
            patch: { lockPolicy: nextCoreLock ? 'core_identity' : 'unlocked' },
          },
        ],
        { allowAdult: adultUnlocked },
      );
      void handleSaveCardSchema(next);
    } catch (err) {
      setSchemaError(err instanceof Error ? err.message : String(err));
    }
  };

  // 视图态水合（幂等/每项目一次）：持久化的选中卡/tab/过滤刷新存活（#86）。deps 含
  // projectPath（CR P12）：项目切换时页面不重挂（activePage 跨项目存活）——reset 清了
  // 水合标记但挂载 effect 不再跑，新项目持久化视图态会落默认；水合幂等，加路径依赖
  // 不改变「每项目一次」语义。
  useEffect(() => {
    hydrateSettingViewState();
  }, [hydrateSettingViewState, projectPath]);
  useEffect(() => {
    if (initialTab) setSettingTab(initialTab);
  }, [initialTab, setSettingTab]);

  // 搜索词与「只看 AI 补充」筛选：纯渲染 affordance，组件局部（刷新不保）。
  const [search, setSearch] = useState('');
  const [aiFilterOnly, setAiFilterOnly] = useState(false);

  // 窄窗单面态（[D-11]）：CSS 容器查询只负责几何（≤720px 单列），左右面显隐由本态
  // 驱动（类挂 .setting-layout）。选中卡→翻详情面；返回钮→回列表面；选中清空（删除
  // 流）→ 回列表面。宽屏该态无害（两面板恒显）。
  const [detailOpenNarrow, setDetailOpenNarrow] = useState(false);

  // W11a（design §16.2，PRD R13.7）：设定文档页内打开——当前在右侧详情区编辑的文档
  // （文档已以 activate:false 进 openFiles）。组件局部态：只在 docs tab 下显示，切回
  // cards tab / 选卡即回到卡片表单，回 docs tab 仍是这篇。切项目清空（页面跨项目不重挂）。
  const [openDoc, setOpenDoc] = useState<{ path: string; label: string } | null>(null);
  useEffect(() => {
    setOpenDoc(null);
    setMergeTarget(null);
    setAiFilterOnly(false);
    setSearch('');
  }, [projectPath]);
  const openDocLoaded = useAppStore(
    (s) => openDoc !== null && s.openFiles.some((f) => f.path === openDoc.path),
  );

  const adultCategoryIds = useMemo(
    () => collectAdultCardCategoryIds(cardSchema.customCategories),
    [cardSchema.customCategories],
  );
  const allRows = useMemo(() => coerceAssetCards(rawCards), [rawCards]);
  const rows = useMemo(
    () =>
      adultUnlocked
        ? allRows
        : allRows.filter((row) => !isAdultRestrictedAssetCardRaw(row.raw, adultCategoryIds)),
    [allRows, adultUnlocked, adultCategoryIds],
  );
  const hiddenAdultCardCount = adultUnlocked ? 0 : allRows.length - rows.length;
  useEffect(() => {
    if (adultUnlocked || !settingView.selectedCardId) return;
    const match = allRows.find((c) => c.id === settingView.selectedCardId);
    if (match && isAdultRestrictedAssetCardRaw(match.raw, adultCategoryIds))
      selectSettingCard(null);
  }, [adultUnlocked, settingView.selectedCardId, allRows, adultCategoryIds, selectSettingCard]);
  const sandboxSeededPathRef = useRef<string | null>(null);
  useEffect(() => {
    if (!isSandboxShowcase || !projectPath || rows.length === 0) return;
    if (sandboxSeededPathRef.current === projectPath) return;
    if (settingView.selectedCardId !== null) {
      sandboxSeededPathRef.current = projectPath;
      return;
    }
    const preferred =
      rows.find((c) => c.type === 'character' && /米浴|Rice\s*Shower/i.test(c.name)) ??
      rows.find((c) => c.type === 'character') ??
      rows[0];
    if (preferred) {
      sandboxSeededPathRef.current = projectPath;
      selectSettingCard(preferred.id);
    }
  }, [isSandboxShowcase, projectPath, rows, settingView.selectedCardId, selectSettingCard]);

  // 设定文档（B7）：settings/*.md 列表 + 空目录 tab 显隐/死态派生（CR-004 裁决 4，见头注）。
  const docs = useSettingDocs(projectPath);

  // ── 写路（B 波集成）──

  /**
   * CardForm onSave 落盘（契约：formCardOps CRUD 投影）：raw 直改保垃圾元素；目标 id
   * 已不在数组（表单滞留编辑时卡被删）→ replaceCardById 原样返回不 append（CR P19 防
   * 复活已删卡）。拒绝回传实况：updateField void 返回（fire-and-forget），其内部 syncField
   * 已带 .catch → creative.field.syncFailed 错误 toast（所有字段编辑器同一通道）——零新机制。
   */
  const handleSave = (next: AssetCard) => {
    const state = useAppStore.getState();
    if (!sameProjectPath(state.currentProject?.path, projectPath)) return;
    if (
      !adultUnlocked &&
      isAdultRestrictedAssetCardRaw(next as unknown as Record<string, unknown>, adultCategoryIds)
    ) {
      return;
    }
    const existingRaw = coerceAssetCards(state.creativeFields.asset_cards).find(
      (c) => c.id === next.id,
    )?.raw;
    if (
      !adultUnlocked &&
      existingRaw &&
      isAdultRestrictedAssetCardRaw(existingRaw, adultCategoryIds)
    ) {
      return;
    }
    if (next.type === 'location') {
      const before = formCard?.id === next.id ? formCard : (existingRaw as AssetCard | undefined);
      state.saveLocationCard(next, before);
    } else {
      state.updateField('asset_cards', replaceCardById(state.creativeFields.asset_cards, next));
    }
  };

  /** CardForm 删除请求 → 桌面桥可用时统一走 Wave 7 SafeDeleteModal（含作者锁拦截/影响分析/回收站）；无桥纯单测回落全局确认框。 */
  const handleDeleteRequest = async () => {
    const current = useAppStore.getState();
    const id = current.settingView.selectedCardId;
    const capturedPath = current.currentProject?.path;
    const target = coerceAssetCards(current.creativeFields.asset_cards).find((c) => c.id === id);
    if (!id || !target || !capturedPath) return;
    if (!adultUnlocked && isAdultRestrictedAssetCardRaw(target.raw, adultCategoryIds)) return;
    const name = target.name;

    if (hasSafeDeleteBridge()) {
      ensureSafeDeletePortalMounted();
      useSafeDeleteStore.getState().openSafeDelete({
        projectPath: capturedPath,
        target: {
          kind: 'setting_card',
          id,
          label: name,
        },
        onCompleted: () => {
          const fresh = useAppStore.getState();
          if (fresh.currentProject?.path !== capturedPath) return;
          if (coerceAssetCards(fresh.creativeFields.asset_cards).some((c) => c.id === id)) {
            useAppStore.setState((s) => ({
              creativeFields: {
                ...s.creativeFields,
                asset_cards: removeCardById(s.creativeFields.asset_cards, id),
              },
            }));
          }
          if (fresh.settingView.selectedCardId === id) {
            fresh.selectSettingCard(null);
          }
          void refreshProjectDocument(useAppStore, capturedPath, {
            hydrate: false,
            forceFullReload: true,
          });
        },
      });
      return;
    }

    let referenceNotice = '';
    if (target.type === 'location') {
      try {
        const source = await atlasWorkspaceApi.locationCardSource({
          projectPath: capturedPath,
          requestId: randomUUID(),
        });
        const page = await atlasWorkspaceApi.locationReferences({
          projectPath: capturedPath,
          requestId: randomUUID(),
          sessionId: source.session.sessionId,
        });
        if (useAppStore.getState().currentProject?.path !== capturedPath) return;
        const refs = page.references.find((item) => item.locationId === id);
        referenceNotice =
          ' ' +
          t('locationCards.references', {
            objects: refs?.objectIds.length ?? 0,
            bindings: refs?.bindingIds.length ?? 0,
          });
      } catch (error) {
        useAppStore.setState((s) => ({
          locationCardsByProject: {
            ...s.locationCardsByProject,
            [capturedPath]: {
              ...(s.locationCardsByProject[capturedPath] ?? emptyLocationCards),
              error: error instanceof Error ? error.message : String(error),
            },
          },
        }));
        return;
      }
    }
    const impact = scanDeleteImpactForCard(
      buildDeleteImpactSnapshotFromStore(useAppStore.getState()),
      id,
    );
    const impactNotice = formatDeleteImpactSummary(impact, t);
    const baseConfirmMsg = t('settingPage.action.deleteConfirm', { name }) + referenceNotice;
    const confirmed = await useConfirmStore.getState().requestConfirm({
      title: t('settingPage.action.delete'),
      message: impactNotice ? `${baseConfirmMsg}\n\n${impactNotice}` : baseConfirmMsg,
      preserveLineBreaks: impact.totalCount > 0,
      confirmLabel: t('common.delete'),
      variant: 'danger',
    });
    if (!confirmed) return;
    // 竞态守卫：确认框期间项目可能切换/数据可能翻新——项目变了只清选中不动新项目数据；
    // 卡已不存在则同样只清选中。
    const fresh = useAppStore.getState();
    const stillThere =
      fresh.currentProject?.path === capturedPath &&
      coerceAssetCards(fresh.creativeFields.asset_cards).some((c) => c.id === id);
    if (stillThere) {
      if (target.type === 'location') {
        const deleted = await fresh.authorLocationCard({ kind: 'delete', locationId: id });
        if (!deleted || useAppStore.getState().currentProject?.path !== capturedPath) return;
        const afterDelete = useAppStore.getState();
        const postCleanup = buildCascadeCleanupForCard(
          buildDeleteImpactSnapshotFromStore(afterDelete),
          id,
        );
        applyCascadeCleanupFields(postCleanup.changedFields, afterDelete.updateField, {
          skipFields: ['asset_cards'],
        });
        const partitioned = partitionAssetCardsCleanupForLocationCas(
          afterDelete.creativeFields.asset_cards,
          postCleanup.changedFields.asset_cards,
        );
        if (partitioned.hasNonLocationChanges) {
          afterDelete.updateField('asset_cards', partitioned.nonLocationAssetCards);
        }
        for (const locPatch of partitioned.locationCardsToReplace) {
          if (useAppStore.getState().currentProject?.path !== capturedPath) return;
          await useAppStore.getState().authorLocationCard({
            kind: 'replace-card',
            locationId: locPatch.locationId,
            card: locPatch.card,
          });
        }
      } else {
        const cleanup = buildCascadeCleanupForCard(buildDeleteImpactSnapshotFromStore(fresh), id);
        applyCascadeCleanupFields(cleanup.changedFields, fresh.updateField, {
          skipFields: ['asset_cards'],
        });
        const partitioned = partitionAssetCardsCleanupForLocationCas(
          fresh.creativeFields.asset_cards,
          cleanup.changedFields.asset_cards,
          id,
        );
        if (partitioned.hasNonLocationChanges) {
          fresh.updateField('asset_cards', partitioned.nonLocationAssetCards);
        } else {
          fresh.updateField('asset_cards', removeCardById(fresh.creativeFields.asset_cards, id));
        }
        for (const locPatch of partitioned.locationCardsToReplace) {
          if (useAppStore.getState().currentProject?.path !== capturedPath) return;
          await useAppStore.getState().authorLocationCard({
            kind: 'replace-card',
            locationId: locPatch.locationId,
            card: locPatch.card,
          });
        }
      }
    }
    fresh.selectSettingCard(null); // 显式清写（null=右列空态；CR-2 后失效 id 本就视同 null，删除流仍显式清写保持语义直白）
  };

  const handleCopyLocation = async () => {
    const state = useAppStore.getState();
    const id = state.settingView.selectedCardId;
    const path = state.currentProject?.path;
    if (!id || !path) return;
    const newLocationId = randomUUID();
    if (
      (await state.authorLocationCard({
        kind: 'copy-card',
        sourceLocationId: id,
        newLocationId,
      })) &&
      useAppStore.getState().currentProject?.path === path
    ) {
      useAppStore.getState().selectSettingCard(newLocationId);
    }
  };
  const handleMergeLocation = async () => {
    const state = useAppStore.getState();
    const oldId = state.settingView.selectedCardId,
      path = state.currentProject?.path;
    if (!oldId || !mergeTarget || !path) return;
    const survivorId = mergeTarget;
    const confirmed = await useConfirmStore.getState().requestConfirm({
      title: t('locationCards.merge'),
      message: t('locationCards.mergeConfirm'),
      confirmLabel: t('locationCards.merge'),
      variant: 'danger',
    });
    if (!confirmed || useAppStore.getState().currentProject?.path !== path) return;
    if (
      (await useAppStore.getState().authorLocationCard({ kind: 'merge', oldId, survivorId })) &&
      useAppStore.getState().currentProject?.path === path
    ) {
      useAppStore.getState().selectSettingCard(survivorId);
      setMergeTarget(null);
    }
  };

  const selected =
    settingView.selectedCardId === null
      ? null
      : (rows.find((c) => c.id === settingView.selectedCardId) ?? null);
  const selectedId = selected?.id ?? null;

  const detailScrollRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = detailScrollRef.current;
    if (!el) return;
    el.scrollTop = 0;
    el.scrollTo?.({ top: 0 });
  }, [selectedId, projectPath]);

  const detailOpenPending = useAppStore((s) => s.settingDetailOpenPending);
  const consumeSettingDetailOpenRequest = useAppStore((s) => s.consumeSettingDetailOpenRequest);
  useEffect(() => {
    if (!detailOpenPending) return;
    consumeSettingDetailOpenRequest();
    setDetailOpenNarrow(true);
  }, [detailOpenPending, consumeSettingDetailOpenRequest]);

  const formCard: AssetCard | null =
    selected !== null && isKnownCardType(selected.type)
      ? ({ ...selected.raw, status: cardStatus(selected) } as AssetCard)
      : null;

  const filter = effectiveTypeFilter(settingView.typeFilter, rows);
  const deferredSearch = useDeferredValue(search);
  const counts = useMemo(() => countByGroupKey(rows), [rows]);
  const pendingAiCount = useMemo(() => countPendingAiSupplements(rows), [rows]);
  const groups = useMemo(
    () => groupCards(rows, filter, deferredSearch, { aiSupplementOnly: aiFilterOnly }),
    [rows, filter, deferredSearch, aiFilterOnly],
  );

  const characterOptions = useMemo(
    () => rows.filter((r) => r.type === 'character').map((r) => ({ id: r.id, name: r.name })),
    [rows],
  );
  const allCardSummaries = useMemo(
    () =>
      rows.map((r) => ({
        id: r.id,
        name: r.name,
        type: r.type,
        customCategory:
          typeof (r.raw as { customCategory?: unknown }).customCategory === 'string'
            ? (r.raw as { customCategory: string }).customCategory
            : undefined,
      })),
    [rows],
  );
  const visibleCustomCategories = useMemo(
    () => cardSchema.customCategories.filter((cat) => adultUnlocked || !cat.adultOnly),
    [cardSchema.customCategories, adultUnlocked],
  );
  const customSchemaTotalCount =
    visibleCustomCategories.length +
    cardSchema.customFields.filter((f) => adultUnlocked || !f.adultOnly).length;

  const handleAcceptAiCard = (cardId: string) => {
    if (locked) return;
    const state = useAppStore.getState();
    const beforeRow = coerceAssetCards(state.creativeFields.asset_cards).find(
      (c) => c.id === cardId,
    );
    if (
      !beforeRow ||
      (!adultUnlocked && isAdultRestrictedAssetCardRaw(beforeRow.raw, adultCategoryIds))
    )
      return;
    const nextRaw = acceptAiSupplementsInRaw(state.creativeFields.asset_cards, new Set([cardId]));
    const targetRow = coerceAssetCards(nextRaw).find((c) => c.id === cardId);
    if (targetRow?.type === 'location') {
      state.saveLocationCard(
        { ...targetRow.raw, status: cardStatus(targetRow) } as AssetCard,
        beforeRow.raw as AssetCard | undefined,
      );
      return;
    }
    state.updateField('asset_cards', nextRaw);
  };

  const handleAcceptGroupAiCards = async (cardIds: string[]) => {
    if (locked || cardIds.length === 0) return;
    const state = useAppStore.getState();
    const capturedPath = state.currentProject?.path;
    if (!capturedPath) return;
    const currentRows = coerceAssetCards(state.creativeFields.asset_cards);
    const locationIds: string[] = [];
    const nonLocationIds: string[] = [];
    for (const id of cardIds) {
      const row = currentRows.find((c) => c.id === id);
      if (!row || (!adultUnlocked && isAdultRestrictedAssetCardRaw(row.raw, adultCategoryIds)))
        continue;
      if (row.type === 'location') locationIds.push(id);
      else nonLocationIds.push(id);
    }
    for (const id of locationIds) {
      const latest = useAppStore.getState();
      if (!sameProjectPath(latest.currentProject?.path, capturedPath)) return;
      const acceptedRaw = acceptAiSupplementsInRaw(
        latest.creativeFields.asset_cards,
        new Set([id]),
      );
      const afterRow = coerceAssetCards(acceptedRaw).find((c) => c.id === id);
      if (!afterRow || afterRow.type !== 'location') continue;
      const ok = await latest.authorLocationCard({
        kind: 'replace-card',
        locationId: id,
        card: { ...afterRow.raw, status: cardStatus(afterRow) } as AssetCard,
      });
      if (!ok) return;
    }
    if (nonLocationIds.length > 0) {
      const fresh = useAppStore.getState();
      if (!sameProjectPath(fresh.currentProject?.path, capturedPath)) return;
      fresh.updateField(
        'asset_cards',
        acceptAiSupplementsInRaw(fresh.creativeFields.asset_cards, new Set(nonLocationIds)),
      );
    }
  };

  const handleRejectAiCard = (cardId: string) => {
    if (locked) return;
    const state = useAppStore.getState();
    const capturedPath = state.currentProject?.path;
    const beforeRow = coerceAssetCards(state.creativeFields.asset_cards).find(
      (c) => c.id === cardId,
    );
    if (
      !beforeRow ||
      (!adultUnlocked && isAdultRestrictedAssetCardRaw(beforeRow.raw, adultCategoryIds))
    )
      return;
    const res = revertOrRemoveAiSupplementInRaw(state.creativeFields.asset_cards, cardId);
    if (res.outcome === 'noop') return;
    if (res.outcome === 'removed') {
      if (beforeRow?.type === 'location') {
        void (async () => {
          const deleted = await state.authorLocationCard({ kind: 'delete', locationId: cardId });
          if (!deleted || useAppStore.getState().currentProject?.path !== capturedPath) return;
          if (useAppStore.getState().settingView.selectedCardId === cardId) {
            useAppStore.getState().selectSettingCard(null);
          }
        })();
        return;
      }
      state.updateField('asset_cards', res.nextRawCards);
      if (state.settingView.selectedCardId === cardId) {
        state.selectSettingCard(null);
      }
      return;
    }
    if (res.revertedCard?.type === 'location') {
      state.saveLocationCard(res.revertedCard, beforeRow?.raw as AssetCard | undefined);
      return;
    }
    state.updateField('asset_cards', res.nextRawCards);
  };

  // docs tab 生效位（CR-004 裁决 4，见文件头注）：
  // - loading 期（含初装）：按持久化 tab 直渲——tab=docs 时 docs 钮可见 + 内容区骨架，
  //   不先闪 cards 再翻回；
  // - 初装落定即空（本挂载从未有文档，hadEntries=false）→ 死态：隐藏 docs 钮 + tab=docs
  //   回落 cards（持久化死 tab 不落死胡同，照旧）；
  // - 装载后被清空（hadEntries=true）而用户正停 docs tab → 非死：tab 内显空态不强切；
  //   用户在 cards tab 时目录再空 → 照 AC6 隐藏 docs 钮（再有文档时重新出现）。
  const docsDead = docs.loaded && !docs.loading && docs.entries.length === 0 && !docs.hadEntries;
  const onDocsTab = settingView.tab === 'docs';
  const showDocsTab = onDocsTab ? !docsDead : docs.entries.length > 0;
  const effectiveTab: SettingPageTab = onDocsTab && docsDead ? 'cards' : settingView.tab;
  const onTablesTab = effectiveTab === 'tables';
  const showDocDetail = effectiveTab === 'docs';
  const hasDetail =
    effectiveTab === 'docs' ? openDoc !== null : effectiveTab === 'cards' && selectedId !== null;
  useEffect(() => {
    if (!hasDetail) setDetailOpenNarrow(false);
  }, [hasDetail]);
  const detailOpen = detailOpenNarrow && hasDetail;
  const handleSelectCard = (id: string) => {
    selectSettingCard(id);
    setDetailOpenNarrow(true); // 窄窗翻详情面；宽窗无害
  };

  // W11b：新建卡（工具栏 / 空态双入口）落定后——回到卡片标签（停在文档标签时新卡不可见）
  // + 窄窗翻到详情面（此前新建后停在列表面，inventory S10）。
  const handleCardCreated = () => {
    if (settingView.tab !== 'cards') setSettingTab('cards');
    setDetailOpenNarrow(true);
  };

  // W11a：文档已以 activate:false 放进 openFiles → 详情区显示（窄窗翻详情面）。
  const handleDocOpened = (fullPath: string, entry: SettingDocEntry) => {
    setOpenDoc({ path: fullPath, label: entry.label });
    setDetailOpenNarrow(true);
  };

  // 无匹配恢复动作（§9 [D-16]）：清搜索词（组件态）+ 清 AI 筛选 + 类型过滤归 'all'（store）。
  const handleClearFilters = () => {
    setSearch('');
    setAiFilterOnly(false);
    setSettingTypeFilter('all');
  };

  // W11b：卡内关系的目标卡名解析（id → 卡名；不在库返回 null，表单回落显示 id 且不可点）。
  const resolveCardName = (id: string): string | null =>
    rows.find((c) => c.id === id)?.name ?? null;
  const activeFormCard: AssetCard | null =
    formCard === null
      ? null
      : formCard.type === 'location'
        ? (locationCards.drafts[formCard.id] ?? formCard)
        : formCard;

  // S5：优先从 `desktop.readCardRelations` 快照（回退唯一权威 `creativeFields.relationship_graph`）
  // 按 cardId ↔ nodeId 投影当前卡关系读面，经独立 relationshipView prop 传入 CardForm，
  // 绝不把派生关系塞回待保存 card。
  const effectiveRelationshipGraph =
    cardRelations.snapshot?.status === 'ready'
      ? cardRelations.snapshot.graph
      : rawRelationshipGraph;
  const relationshipView = useMemo(
    () =>
      activeFormCard !== null
        ? projectCardRelationshipView(activeFormCard, effectiveRelationshipGraph, resolveCardName)
        : undefined,
    [activeFormCard, effectiveRelationshipGraph, rows],
  );
  const handleDeepInquirySelectedCard = () => {
    if (!selected) return;
    const rawCustomCategory =
      typeof (selected.raw as { customCategory?: unknown }).customCategory === 'string'
        ? (selected.raw as { customCategory: string }).customCategory.trim()
        : '';
    const customCategoryMeta = rawCustomCategory
      ? cardSchema.customCategories.find(
          (cat) => normalizeCardCategoryId(cat.id) === normalizeCardCategoryId(rawCustomCategory),
        )
      : undefined;
    const categoryLabel =
      customCategoryMeta?.label ||
      rawCustomCategory ||
      t(`settingPage.type.${isKnownCardType(selected.type) ? selected.type : 'other'}`);
    dispatchDeepCreativeHandoff({
      target: 'leader_chat',
      sourceLabel: `${categoryLabel} · ${selected.name}`,
      prompt: t('settingPage.toolbar.deepInquiryPrompt', {
        category: categoryLabel,
        name: selected.name,
      }),
    });
  };
  return (
    <div className={`setting-page${isSandboxShowcase ? ' setting-page--sandbox-readonly' : ''}`}>
      {/* W11b 页头一行：标题 + ⓘ（来源说明进提示）+ 右侧命令区（字段状态 / 搜索 / 新建）。
          .setting-toolbar 旧类保留作测试锚。 */}
      <div className="setting-toolbar">
        <div className="setting-title-block">
          <h1 className="setting-title">{t('settingPage.title')}</h1>
          {/* 来源标注（§7.10 [D-12]）：本页 = 本书设定；出处/原作字段指外部参考资料。
              W11b：说明段落退役，改标题旁 ⓘ 悬停 / 聚焦提示（Tooltip relationship=description）。 */}
          <Tooltip label={t('settingPage.scopeHint')} placement="bottom" multiline>
            <Button
              size="small"
              appearance="subtle"
              className="setting-scope-info"
              icon={<FluentIcon name="info" />}
              aria-label={t('settingPage.scopeHintLabel')}
              data-setting-scope-info
            />
          </Tooltip>
        </div>
        <div className="setting-commands">
          {!isSandboxShowcase && <SettingFieldStatus />}
          {!onTablesTab && (
            <Input
              size="small"
              className="setting-search"
              type="search"
              contentBefore={<FluentIcon name="search" />}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={
                onDocsTab ? t('settingPage.tab.docs') : t('settingPage.toolbar.searchPlaceholder')
              }
              aria-label={
                onDocsTab ? t('settingPage.tab.docs') : t('settingPage.toolbar.searchPlaceholder')
              }
            />
          )}
          {!isSandboxShowcase && (
            <Button
              size={controlSize.compact}
              appearance="secondary"
              className="setting-schema-btn"
              disabled={locked}
              icon={<FluentIcon name="table" />}
              data-setting-open-card-schema
              onClick={() => {
                setSchemaError(null);
                setSchemaStatus(null);
                setSchemaDrawerOpen(true);
              }}
            >
              {customSchemaTotalCount > 0
                ? t('settingPage.toolbar.customSchemaCount', { count: customSchemaTotalCount })
                : t('settingPage.toolbar.customSchema')}
            </Button>
          )}
          {selected !== null && !showDocDetail && (
            <Tooltip label={t('settingPage.toolbar.deepInquiryHint', { name: selected.name })}>
              <Button
                size={controlSize.compact}
                appearance="subtle"
                icon={<FluentIcon name="sparkle" />}
                data-testid="setting-deep-inquiry-gap-btn"
                onClick={handleDeepInquirySelectedCard}
              >
                {t('settingPage.toolbar.deepInquiryGap')}
              </Button>
            </Tooltip>
          )}
          {!isSandboxShowcase && (
            <SettingCocreationRenameSlot
              activeCard={activeFormCard}
              readOnly={locked || isSandboxShowcase}
            />
          )}
          {!isSandboxShowcase && (
            <NewCardMenu customCategories={visibleCustomCategories} onCreated={handleCardCreated} />
          )}
        </div>
      </div>
      {hiddenAdultCardCount > 0 && (
        <MessageBar
          intent="info"
          layout="multiline"
          className="setting-lockbar"
          style={{ margin: '0 var(--space-2xs) var(--space-2xs)' }}
          role="status"
          data-testid="setting-adult-hidden-banner"
        >
          <MessageBarBody>
            {t('settingPage.adultHidden.banner', { count: hiddenAdultCardCount })}
          </MessageBarBody>
        </MessageBar>
      )}
      <div
        className={`setting-layout${detailOpen ? ' is-detail-open' : ''}${onTablesTab ? ' setting-layout--tables' : ''}`}
        data-detail-open={detailOpen ? 'true' : undefined}
        data-tour-target="tour-setting-workspace"
      >
        <PanelShell as="div" surface="layer" fill={false} className="setting-left">
          <TabList
            size="small"
            className="setting-tabs"
            selectedValue={effectiveTab}
            onTabSelect={(_, data) => {
              setSettingTab(data.value as SettingPageTab);
            }}
          >
            <Tab value="cards" className="setting-tab" data-setting-tab="cards">
              {t('settingPage.tab.cards')}
              <AnimatedMetric value={rows.length} className="setting-tab-count" />
            </Tab>
            {/* docs tab：显隐/死态派生见上方 docsDead 注释（CR-004 裁决 4）。 */}
            {showDocsTab && (
              <Tab value="docs" className="setting-tab" data-setting-tab="docs">
                {t('settingPage.tab.docs')}
                <AnimatedMetric value={docs.entries.length} className="setting-tab-count" />
              </Tab>
            )}
            <Tab
              id={`${tablesIdBase}-tab-tables`}
              value="tables"
              className="setting-tab"
              data-setting-tab="tables"
            >
              {t('settingPage.tab.tables')}
              <AnimatedMetric value={worldCustomTablesCount} className="setting-tab-count" />
            </Tab>
          </TabList>
          <ContentTransition transitionKey={effectiveTab} className="setting-left-transition">
            {effectiveTab === 'tables' ? (
              <SettingTablesTabHost
                panelId={`${tablesIdBase}-tables-panel`}
                labelledBy={`${tablesIdBase}-tab-tables`}
                isSandboxShowcase={isSandboxShowcase}
                resolvedLocale={resolvedLocale}
                t={t}
              />
            ) : effectiveTab === 'cards' ? (
              // 零卡空态仅占卡区（CR P1）：工具栏/双 tab 照常渲染，docs tab 不被吞掉。
              rows.length === 0 ? (
                <SettingEmptyState onCreated={handleCardCreated} />
              ) : (
                <SettingCardList
                  rows={rows}
                  filter={filter}
                  groups={groups}
                  counts={counts}
                  selectedId={selectedId}
                  search={search}
                  pendingAiCount={pendingAiCount}
                  aiFilterOnly={aiFilterOnly}
                  readOnly={locked || isSandboxShowcase}
                  cardSchema={cardSchema}
                  onSelect={handleSelectCard}
                  onFilter={setSettingTypeFilter}
                  onToggleAiFilter={() => {
                    setAiFilterOnly((prev) => !prev);
                  }}
                  onAcceptAiCard={handleAcceptAiCard}
                  onRejectAiCard={handleRejectAiCard}
                  onAcceptGroupAiCards={handleAcceptGroupAiCards}
                  onClearFilters={handleClearFilters}
                  t={t}
                />
              )
            ) : (
              <SettingDocsList
                state={docs}
                selectedPath={openDoc?.path ?? null}
                onOpened={handleDocOpened}
              />
            )}
          </ContentTransition>
        </PanelShell>
        {!onTablesTab && (
          <div className="setting-detail" data-setting-detail={showDocDetail ? 'doc' : 'card'}>
            {locked && !showDocDetail && (
              <MessageBar
                intent="warning"
                className="setting-lockbar"
                role="status"
                data-setting-locked
              >
                <MessageBarBody>{t('settingPage.locked.banner')}</MessageBarBody>
                <MessageBarActions>
                  <Button
                    size="small"
                    onClick={() => {
                      toggleFieldLock('asset_cards');
                    }}
                  >
                    {t('settingPage.locked.unlock')}
                  </Button>
                </MessageBarActions>
              </MessageBar>
            )}
            {/* 窄窗返回列表（AC3 [D-11]）：宽屏 display:none（cssLock 锁；W11a 起双类压过 Griffel），
              选中/过滤不动。 */}
            <Button
              size="small"
              className="setting-back"
              icon={<FluentIcon name="back" />}
              data-setting-back
              onClick={() => setDetailOpenNarrow(false)}
            >
              {t('settingPage.detail.back')}
            </Button>
            {showDocDetail ? (
              // W11a：设定文档页内编辑（与卡片表单同位；稿件读盘落定前 / 标签被关闭后给提示）。
              openDoc !== null && openDocLoaded ? (
                <EmbeddedFileEditor
                  key={openDoc.path}
                  path={openDoc.path}
                  className="setting-doc-editor"
                  title={openDoc.label}
                />
              ) : (
                <div className="setting-right">
                  <PanelEmpty
                    className="setting-summary setting-summary--none setting-selecthint"
                    iconName="document"
                    decorated={false}
                    title={t('settingPage.docs.selectHint')}
                  />
                </div>
              )
            ) : (
              <div className="setting-right" ref={detailScrollRef}>
                {(locationCards.busy || locationCards.error || locationCards.notice) && (
                  <MessageBar
                    intent={locationCards.error ? 'warning' : 'info'}
                    role="status"
                    data-location-card-status
                  >
                    <MessageBarBody>
                      {t(
                        'locationCards.' +
                          (locationCards.busy ? 'saving' : (locationCards.notice ?? 'failed')),
                      )}
                      {locationCards.error && <span> {locationCards.error}</span>}
                    </MessageBarBody>
                    <MessageBarActions>
                      {locationCards.pending && (
                        <Button
                          disabled={locationCards.busy}
                          onClick={() => {
                            void useAppStore.getState().reconcileLocationCard();
                          }}
                        >
                          {t('locationCards.reconcile')}
                        </Button>
                      )}
                      {locationCards.pending?.delivery?.status === 'settled' &&
                        locationCards.notice === 'changed' && (
                          <Button
                            disabled={locationCards.busy}
                            onClick={() => {
                              void useAppStore.getState().reconcileLocationCard(true);
                            }}
                          >
                            {t('locationCards.useCurrent')}
                          </Button>
                        )}
                      {locationCards.pending?.delivery?.status === 'pending_external' && (
                        <Button
                          disabled={locationCards.busy}
                          onClick={() => {
                            void useAppStore.getState().resumeLocationCard();
                          }}
                        >
                          {t('locationCards.resume')}
                        </Button>
                      )}
                      {!locationCards.pending && Object.keys(locationCards.drafts).length > 0 && (
                        <Button
                          disabled={locationCards.busy}
                          onClick={() => {
                            void useAppStore.getState().retryLocationDrafts();
                          }}
                        >
                          {t('locationCards.saveDraft')}
                        </Button>
                      )}
                      {!locationCards.pending && Object.keys(locationCards.drafts).length > 0 && (
                        <Button
                          disabled={locationCards.busy}
                          onClick={() => {
                            useAppStore.getState().discardLocationDrafts();
                          }}
                        >
                          {t('locationCards.discardDraft')}
                        </Button>
                      )}
                    </MessageBarActions>
                  </MessageBar>
                )}
                {mergeTarget !== null && formCard?.type === 'location' && (
                  <div className="card-form-meta" data-location-card-merge>
                    <Select
                      aria-label={t('locationCards.survivor')}
                      value={mergeTarget}
                      disabled={locked || isSandboxShowcase || locationCards.busy}
                      onChange={(_event, data) => {
                        setMergeTarget(data.value);
                      }}
                    >
                      <option value="">{t('locationCards.chooseSurvivor')}</option>
                      {rows
                        .filter(
                          (row) =>
                            row.type === 'location' &&
                            row.id !== formCard.id &&
                            cardStatus(row) !== 'deprecated',
                        )
                        .map((row) => (
                          <option key={row.id} value={row.id}>
                            {t('locationCards.cardLabel', { name: row.name, id: row.id })}
                          </option>
                        ))}
                    </Select>
                    <Button
                      disabled={locked || isSandboxShowcase || locationCards.busy || !mergeTarget}
                      onClick={() => {
                        void handleMergeLocation();
                      }}
                    >
                      {t('locationCards.merge')}
                    </Button>
                    <Button
                      onClick={() => {
                        setMergeTarget(null);
                      }}
                    >
                      {t('common.cancel')}
                    </Button>
                  </div>
                )}
                <ContentTransition
                  transitionKey={
                    activeFormCard !== null
                      ? `card:${projectPath ?? ''}:${activeFormCard.id}`
                      : selected !== null
                        ? `summary:${selected.id}`
                        : 'none'
                  }
                >
                  {activeFormCard !== null ? (
                    <CardForm
                      key={(projectPath ?? '') + ':' + activeFormCard.id}
                      card={activeFormCard}
                      onSave={handleSave}
                      readOnly={locked || isSandboxShowcase}
                      onDeleteRequest={handleDeleteRequest}
                      onDiscardAiNewCard={() => {
                        handleRejectAiCard(activeFormCard.id);
                      }}
                      onCopyRequest={
                        activeFormCard.type === 'location'
                          ? () => {
                              void handleCopyLocation();
                            }
                          : undefined
                      }
                      onMergeRequest={
                        activeFormCard.type === 'location'
                          ? () => {
                              setMergeTarget('');
                            }
                          : undefined
                      }
                      resolveCardName={resolveCardName}
                      onOpenCard={handleSelectCard}
                      relationshipView={relationshipView}
                      cardRelations={cardRelations}
                      allCharacterCards={characterOptions}
                      growthCurveRaw={rawGrowthCurve}
                      episodeOutlinesRaw={rawEpisodeOutlines}
                      outlineRaw={rawOutline}
                      chapters={novelChapters}
                      projectId={projectId}
                      projectPath={projectPath}
                      cardSchema={cardSchema}
                      adultUnlocked={adultUnlocked}
                      allCards={allCardSummaries}
                      onSaveGrowthCurve={(nextCurves) => {
                        if (growthCurveLocked || isSandboxShowcase) return;
                        useAppStore.getState().updateField('growth_curve', nextCurves);
                      }}
                      onToggleCustomFieldCoreLock={handleToggleCustomFieldCoreLock}
                      onOpenSchemaDrawer={() => {
                        setSchemaError(null);
                        setSchemaStatus(null);
                        setSchemaDrawerOpen(true);
                      }}
                    />
                  ) : selected !== null ? (
                    <CardSummary card={selected} t={t} />
                  ) : (
                    // W7a：未选卡 = 提示性空态（共享 PanelEmpty，不加星芒）；旧类名保留作测试锚。
                    <PanelEmpty
                      className="setting-summary setting-summary--none setting-selecthint"
                      iconName="document"
                      decorated={false}
                      title={t('settingPage.selectHint')}
                    />
                  )}
                </ContentTransition>
              </div>
            )}
          </div>
        )}
      </div>
      {!isSandboxShowcase && (
        <CardSchemaDrawer
          open={schemaDrawerOpen}
          onClose={() => setSchemaDrawerOpen(false)}
          cardSchema={cardSchema}
          adultUnlocked={adultUnlocked}
          genreTags={projectGenreTags}
          projectName={projectName}
          busy={schemaBusy}
          errorMessage={schemaError}
          statusMessage={schemaStatus}
          onApplyPreset={handleApplyCardPreset}
          onSaveSchema={handleSaveCardSchema}
          t={t}
        />
      )}
    </div>
  );
}
