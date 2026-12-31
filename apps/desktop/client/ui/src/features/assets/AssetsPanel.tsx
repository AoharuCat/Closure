/**
 * Wave 9B Batch 9B.3 · Unified Visual Assets Center (`AssetsPanel.tsx`).
 *
 * Refactored from the legacy directory-only grid into the unified visual asset hub:
 * - Virtualized grid & list rendering via `@tanstack/react-virtual` (60fps on large libraries).
 * - Unified SQLite `closure_visual_assets` registry via `visualStudioApi.assetsList` + graceful
 *   merge/fallback with legacy `<project>/assets/images` directory scan & cross-book global style kits.
 * - Asynchronous chunked 5-mode weighted Jaccard similarity clustering (70%–95% slider, non-blocking).
 * - ZIP batch import (with SHA-256 deduplication) & ZIP batch export (with manifest.json).
 * - Right-hand docked `<DetailPane>` (sibling to `<PanelShell>`, zero nested `<PanelShell>`)
 *   displaying SHA-256 deduplication status, derivation lineage tree, and reverse Backlinks with
 *   one-click navigation and SafeDelete handoff.
 * - Zero direct hard-deletes: all deletions route through SafeDelete 7th bucket (`visual_assets`).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useFirstOpenMount } from '../../shared/hooks/useDialogExitLifecycle';
import type { AssetRecord, VisualAssetRecord, VisualStylePack } from '@closure/shared-contracts';
import {
  Badge,
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Dropdown,
  Field,
  FluentIcon,
  Input,
  Option,
  Select,
  Slider,
  Spinner,
  Tab,
  TabList,
  Tooltip,
} from '../../shared/components/fluent';
import { SegmentedControl } from '../../shared/components/SegmentedControl';
import {
  PanelBody,
  PanelEmpty,
  PanelError,
  PanelHeader,
  PanelLoading,
  PanelShell,
  PanelToolbar,
} from '../../shared/components/panel';
import { useDialogMotion } from '../../shared/components/settings/useDialogMotion';
import { AnimatedMetric, ContentTransition } from '../../shared/components/motion';
import { useModalStackRegistration } from '../../shared/store/modalStackStore';
import { useAppStore } from '../../shared/store/appStore';
import { useVisualStudioStore } from '../../shared/store/visualStudioStore';
import { useAtlasEcosystemStore } from '../../shared/store/atlasEcosystemStore';
import { useConfirmStore } from '../../shared/store/confirmStore';
import { useToastStore } from '../../shared/store/toastStore';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import {
  normalizeRelativePathForCompare,
  stripPathPrefix,
} from '../../shared/store/canonicalProjectPath';
import { resolveProjectCoverUrl } from '../../shared/utils/projectCoverUrl';
import { isMacPlatform } from '../../shared/platform/macosShortcuts';
import { useI18n } from '../../shared/i18n/useI18n';
import {
  importAssets,
  listAssets,
  pathExists,
  readAssetsDirectory,
  saveBase64Image,
  showItemInFolder,
  updateAsset,
} from '../../shared/api/assets';
import { adoptAssetAsBaseImage } from '../../shared/api/atlasEcosystem';
import {
  visualStudioApi,
  type VisualAssetDetailResult,
  type VisualAssetUseRecord,
  type VisualExtractedMetadataResult,
} from '../../shared/api/visualStudioApi';
import { useSafeDeleteStore } from '../safe-delete/safeDeleteStore';
import { isSandboxShowcaseMeta, notifySandboxReadonly } from '../tour/sandboxGuard';
import {
  clusterAssetsAsync,
  JACCARD_SIMILARITY_DEFAULT,
  JACCARD_SIMILARITY_MAX,
  JACCARD_SIMILARITY_MIN,
  type AssetClusterGroup,
  type AssetGroupingMode,
  type UnifiedVisualAsset,
} from './assetClustering';
import {
  base64ToUint8,
  buildZipArchive,
  extractImagesFromZipBuffer,
  readImageDimensionsFromBytes,
  sha256HexBrowser,
} from './assetZipTransfer';
import { SafeVisualImage } from '../editor/visualAssets/studio/SafeVisualImage';
import {
  invokeVisualAssetUnbindBacklink,
  resolveProjectAllowedRail,
} from '../editor/visualAssets/studio/visualStudioWave6Helpers';
import { AssetsDetailPane } from './AssetsDetailPane';
import './assets.css';
import { getDesktopNamespace } from '../../shared/api/callDesktop';
import { AlertBanner } from '../../shared/components/feedback';

type SortMode = 'name' | 'time' | 'backlinks';
type ViewMode = 'grid' | 'list';
type AssetsScope = 'project' | 'global';
type OriginFilter = 'all' | VisualAssetRecord['originKind'];

type VirtualRow =
  | { readonly kind: 'group-header'; readonly key: string; readonly group: AssetClusterGroup }
  | {
      readonly kind: 'grid-row';
      readonly key: string;
      readonly items: readonly UnifiedVisualAsset[];
    }
  | { readonly kind: 'list-row'; readonly key: string; readonly asset: UnifiedVisualAsset };
const IMAGE_FILE_PATTERN = /\.(png|jpe?g|webp|gif|svg)$/i;
const ATLAS_LANDMARK_REF_RE = /\[atlas-landmark:([^|\]]+)\|([^\]]*)\]/;

export function parseAtlasLandmarkRef(
  summary: string | undefined,
): { id: string; label: string } | null {
  if (!summary) return null;
  const match = ATLAS_LANDMARK_REF_RE.exec(summary);
  if (!match) return null;
  return { id: match[1], label: match[2] || match[1] };
}

export function upsertAtlasLandmarkRef(
  existingSummary: string | undefined,
  targetId: string,
  label: string,
): string {
  const token = `[atlas-landmark:${targetId}|${label}]`;
  const trimmed = (existingSummary ?? '').trim();
  if (!trimmed) return token;
  if (ATLAS_LANDMARK_REF_RE.test(trimmed)) {
    return trimmed.replace(ATLAS_LANDMARK_REF_RE, token);
  }
  return `${trimmed}\n${token}`;
}

function normalizeRelPath(p: string): string {
  return p
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+/, '')
    .replace(/\/{2,}/g, '/');
}

function normalizeRelKey(p: string, basePath?: string): string {
  return normalizeRelativePathForCompare(p, { basePath });
}

function originLabelKey(origin: string): string {
  switch (origin) {
    case 'generated':
      return 'assets.originGenerated';
    case 'imported':
      return 'assets.originImported';
    case 'inpaint':
      return 'assets.originInpaint';
    case 'outpaint':
      return 'assets.originOutpaint';
    case 'director_op':
      return 'assets.originDirectorOp';
    case 'upscaled':
      return 'assets.originUpscaled';
    case 'sketch_to_map':
      return 'assets.originSketchToMap';
    case 'poster_export':
      return 'assets.originPosterExport';
    default:
      return 'assets.originImported';
  }
}

export function AssetsPanel() {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const projectPath = useAppStore((s) => s.currentProject?.path);
  const projectId = useAppStore((s) => s.currentProject?.projectId);
  const isSandboxShowcase = useAppStore((s) => isSandboxShowcaseMeta(s.currentProject));
  const atlasSnapshot = useAtlasEcosystemStore((s) => s.atlasSnapshot);
  const atlasSnapshotProjectPath = useAtlasEcosystemStore((s) => s.atlasSnapshotProjectPath);
  const refreshAtlasSnapshot = useAtlasEcosystemStore((s) => s.refreshAtlasSnapshot);
  const focusWorldMap = useAppStore((s) => s.focusWorldMap);
  const navigateFromAtlas = useAppStore((s) => s.navigateFromAtlas);
  const setActivePage = useAppStore((s) => s.setActivePage);
  const novelChapters = useAppStore((s) => s.novelChapters);
  const creativeFields = useAppStore((s) => s.creativeFields);
  const blurShieldEnabled = useVisualStudioStore((s) => s.visualSafeBlurShieldEnabled);
  const assetCards = useAppStore((s) => (s as { assetCards?: unknown }).assetCards);
  const requestConfirm = useConfirmStore((s) => s.requestConfirm);
  const showToast = useToastStore((s) => s.showToast);
  const openSafeDelete = useSafeDeleteStore((s) => s.openSafeDelete);
  const { t } = useI18n(resolvedLocale);

  // `null` = initial load in flight; `[]` = genuinely empty library.
  const [assets, setAssets] = useState<UnifiedVisualAsset[] | null>(null);
  const [shaCountMap, setShaCountMap] = useState<ReadonlyMap<string, number>>(() => new Map());
  const [registrySynced, setRegistrySynced] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [scope, setScope] = useState<AssetsScope>('project');
  const [globalPacks, setGlobalPacks] = useState<VisualStylePack[]>([]);
  const [globalPacksLoading, setGlobalPacksLoading] = useState(false);

  // Selection & Right-hand DetailPane state
  const [selected, setSelected] = useState<UnifiedVisualAsset | null>(null);
  const [selectedDetail, setSelectedDetail] = useState<VisualAssetDetailResult | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [extractedMeta, setExtractedMeta] = useState<VisualExtractedMetadataResult | null>(null);
  const [extractMetaBusy, setExtractMetaBusy] = useState(false);
  const [editName, setEditName] = useState('');
  const [editGroup, setEditGroup] = useState('');
  const [editSummary, setEditSummary] = useState('');
  const [detailError, setDetailError] = useState<string | null>(null);

  // Atlas adoption dialogs
  const [atlasActionBusy, setAtlasActionBusy] = useState(false);
  const [atlasMapPickerOpen, setAtlasMapPickerOpen] = useState(false);
  const [selectedAtlasMapId, setSelectedAtlasMapId] = useState('');
  const [atlasLandmarkPickerOpen, setAtlasLandmarkPickerOpen] = useState(false);
  const [selectedLandmarkId, setSelectedLandmarkId] = useState('');
  const mapDialogMotion = useDialogMotion(atlasMapPickerOpen);
  const landmarkDialogMotion = useDialogMotion(atlasLandmarkPickerOpen);
  const mapDialogMounted = useFirstOpenMount(atlasMapPickerOpen && Boolean(selected));
  const landmarkDialogMounted = useFirstOpenMount(atlasLandmarkPickerOpen && Boolean(selected));
  useModalStackRegistration('assets-atlas-map-picker-dialog', atlasMapPickerOpen, 'dialog', () => {
    if (!atlasActionBusy) setAtlasMapPickerOpen(false);
  });
  useModalStackRegistration(
    'assets-atlas-landmark-picker-dialog',
    atlasLandmarkPickerOpen,
    'dialog',
    () => {
      if (!atlasActionBusy) setAtlasLandmarkPickerOpen(false);
    },
  );

  // Search, filters, async Jaccard clustering, view mode & ZIP busy state
  const [search, setSearch] = useState('');
  const [activeGroups, setActiveGroups] = useState<Set<string>>(new Set());
  const [originFilter, setOriginFilter] = useState<OriginFilter>('all');
  const [groupingMode, setGroupingMode] = useState<AssetGroupingMode>('folder');
  const [similarityThreshold, setSimilarityThreshold] = useState<number>(
    JACCARD_SIMILARITY_DEFAULT,
  );
  const [clusters, setClusters] = useState<AssetClusterGroup[]>([]);
  const [clusteringBusy, setClusteringBusy] = useState(false);
  const [sortMode, setSortMode] = useState<SortMode>('name');
  const [viewMode, setViewMode] = useState<ViewMode>('grid');
  const [zipBusy, setZipBusy] = useState(false);
  const [failedThumbs, setFailedThumbs] = useState<Set<string>>(new Set());
  const [thumbRetry, setThumbRetry] = useState<Record<string, number>>({});
  const [dragging, setDragging] = useState(false);
  const [gridColumns, setGridColumns] = useState(4);
  const dropRef = useRef<HTMLDivElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const zipInputRef = useRef<HTMLInputElement>(null);
  const loadSeq = useRef(0);
  const detailSeq = useRef(0);

  const assetsDir = projectPath ? `${projectPath}/assets/images` : '';

  const loadAssets = useCallback(async () => {
    if (!assetsDir || !projectPath) return;
    const seq = ++loadSeq.current;
    try {
      const st = useAppStore.getState();
      const allowedRail = resolveProjectAllowedRail(
        st.projectWritingRulesByPath,
        projectPath,
        useVisualStudioStore.getState().visualAuthoritativeAllowAdult,
      );
      const [registryRes, dbRecords] = await Promise.all([
        projectId
          ? visualStudioApi.assetsList({
              projectId,
              projectPath,
              migrateLegacy: !isSandboxShowcase,
              includeUnregisteredDisk: true,
              allowedRail,
              limit: 2000,
            })
          : Promise.resolve({ ok: false as const, error: 'no-project-id', unavailable: true }),
        projectId
          ? listAssets(projectId).catch(() => [] as AssetRecord[])
          : Promise.resolve([] as AssetRecord[]),
      ]);

      if (seq !== loadSeq.current) return;

      const dbMap = new Map(
        dbRecords.map((r) => [normalizeRelKey(r.relativePath, projectPath), r]),
      );
      const nextShaCounts = new Map<string, number>();
      const seenRelKeys = new Set<string>();
      const seenAssetIds = new Set<string>();
      const seenShas = new Set<string>();
      const merged: UnifiedVisualAsset[] = [];

      const enrichWithRegistry = (
        base: AssetRecord & { absolutePath: string },
        reg?: VisualAssetRecord,
      ): UnifiedVisualAsset => {
        if (!reg) return base;
        return {
          ...base,
          assetId: reg.assetId || base.assetId,
          registryRecord: reg,
          sha256: reg.sha256,
          mimeType: reg.mimeType,
          byteLength: reg.byteLength,
          width: reg.width,
          height: reg.height,
          originKind: reg.originKind,
          parentAssetId: reg.parentAssetId,
          derivationKind: reg.derivationKind,
          recipeId: reg.recipeId,
          stylePackId: reg.stylePackId,
          promptFingerprint: reg.promptFingerprint,
          rail: reg.rail,
          blurOverride: reg.blurOverride,
          metadataSource: reg.metadataSource,
          seed: reg.seed,
          updatedAt: reg.updatedAt || base.updatedAt,
        };
      };

      if (registryRes.ok) {
        // P0-5: Strictly rely on Main's authoritative filtered list (including main-side unregistered disk scan).
        // Never perform client-side blind directory scanning that resurrects soft-deleted or downgrades adult_only rows.
        const activeRegistryRecords = registryRes.data.assets.filter((r) => !r.deletedAt);
        for (const reg of activeRegistryRecords) {
          if (reg.sha256) {
            const shaKey = reg.sha256.trim().toLowerCase();
            nextShaCounts.set(shaKey, (nextShaCounts.get(shaKey) ?? 0) + 1);
          }
        }
        for (const reg of activeRegistryRecords) {
          const normRel = normalizeRelPath(reg.relativePath);
          const relKey = normalizeRelKey(normRel, projectPath);
          const shaKey = reg.sha256 ? reg.sha256.trim().toLowerCase() : null;
          if (seenRelKeys.has(relKey) || seenAssetIds.has(reg.assetId)) continue;
          if (shaKey && seenShas.has(shaKey)) {
            seenRelKeys.add(relKey);
            continue;
          }
          seenRelKeys.add(relKey);
          seenAssetIds.add(reg.assetId);
          if (shaKey) seenShas.add(shaKey);
          const fileName = normRel.split('/').pop() ?? reg.assetId;
          const existing = dbMap.get(relKey);
          const absolutePath = `${projectPath}/${normRel}`.replace(/\\/g, '/');
          const base: AssetRecord & { absolutePath: string } = existing
            ? { ...existing, relativePath: normRel, absolutePath }
            : {
                assetId: reg.assetId,
                projectId: reg.projectId,
                assetType: 'image',
                assetName: fileName.replace(/\.[^.]+$/, ''),
                assetGroup: '',
                assetStatus: 'active',
                relativePath: normRel,
                version: 1,
                updatedAt: reg.updatedAt,
                absolutePath,
              };
          merged.push(enrichWithRegistry(base, reg));
        }
      } else if (registryRes.unavailable) {
        // Legacy fallback ONLY when visualStudio bridge is completely absent (e.g. isolated jsdom tests).
        const entries = await readAssetsDirectory(assetsDir);
        if (seq !== loadSeq.current) return;
        const flat: Array<{ name: string; rel: string }> = [];
        const walk = (
          items: Array<{ name: string; isDir: boolean; path?: string; children?: unknown[] }>,
        ) => {
          for (const e of items) {
            if (e.isDir) {
              if (Array.isArray(e.children))
                walk(
                  e.children as Array<{
                    name: string;
                    isDir: boolean;
                    path?: string;
                    children?: unknown[];
                  }>,
                );
              continue;
            }
            if (!IMAGE_FILE_PATTERN.test(e.name)) continue;
            const rawCandidate = e.path ?? e.name;
            let rawSub = normalizeRelPath(
              stripPathPrefix(rawCandidate, projectPath) ?? rawCandidate,
            );
            const rawSubCmp = normalizeRelativePathForCompare(rawSub, { basePath: projectPath });
            if (rawSubCmp.startsWith('assets/images/'))
              rawSub = rawSub.slice('assets/images/'.length);
            flat.push({ name: e.name, rel: rawSub });
          }
        };
        walk(
          entries as Array<{ name: string; isDir: boolean; path?: string; children?: unknown[] }>,
        );
        for (const { name, rel } of flat) {
          const relCmp = normalizeRelativePathForCompare(rel, { basePath: projectPath });
          const relativePath = normalizeRelPath(
            relCmp.startsWith('assets/') ? rel : `assets/images/${rel}`,
          );
          const relKey = normalizeRelKey(relativePath, projectPath);
          if (seenRelKeys.has(relKey)) continue;
          seenRelKeys.add(relKey);
          const existing = dbMap.get(relKey);
          const absolutePath = `${projectPath}/${relativePath}`.replace(/\\/g, '/');
          if (existing) {
            if (seenAssetIds.has(existing.assetId)) continue;
            seenAssetIds.add(existing.assetId);
            merged.push({ ...existing, relativePath, absolutePath });
          } else {
            const newRecord: AssetRecord & { absolutePath: string } = {
              assetId: crypto.randomUUID(),
              projectId: projectId ?? '',
              assetType: 'image',
              assetName: name.replace(/\.[^.]+$/, ''),
              assetGroup: '',
              assetStatus: 'active',
              relativePath,
              version: 1,
              updatedAt: new Date().toISOString(),
              absolutePath,
            };
            seenAssetIds.add(newRecord.assetId);
            merged.push(newRecord);
          }
        }
      } else {
        throw new Error(registryRes.error);
      }

      if (seq !== loadSeq.current) return;
      const allBackedByRegistry =
        registryRes.ok &&
        (merged.length === 0 || merged.every((item) => Boolean(item.registryRecord)));
      setRegistrySynced(allBackedByRegistry);
      setShaCountMap(nextShaCounts);
      setAssets(merged);
      setLoadError(null);
      setFailedThumbs(new Set());
    } catch (err) {
      if (seq !== loadSeq.current) return;
      setLoadError(err instanceof Error ? err.message : String(err));
      setAssets([]);
    }
  }, [assetsDir, isSandboxShowcase, projectId, projectPath]);

  const loadGlobalStylePacks = useCallback(async () => {
    setGlobalPacksLoading(true);
    try {
      const res = await visualStudioApi.stylePackList(
        projectPath ? { projectDir: projectPath } : undefined,
      );
      if (res.ok) {
        setGlobalPacks(res.data.globalPacks.length > 0 ? res.data.globalPacks : res.data.allPacks);
      } else {
        setGlobalPacks([]);
      }
    } finally {
      setGlobalPacksLoading(false);
    }
  }, [projectPath]);

  useEffect(() => {
    void loadAssets();
  }, [loadAssets]);

  useEffect(() => {
    if (scope === 'global') {
      void loadGlobalStylePacks();
    }
  }, [scope, loadGlobalStylePacks]);

  // Project switch reset
  useEffect(() => {
    setSelected(null);
    setSelectedDetail(null);
    setExtractedMeta(null);
    setLoadError(null);
    setFailedThumbs(new Set());
    setDetailError(null);
    setAssets(null);
    setSearch('');
    setActiveGroups(new Set());
    setOriginFilter('all');
    setAtlasMapPickerOpen(false);
    setAtlasLandmarkPickerOpen(false);
  }, [projectPath, projectId]);

  useEffect(() => {
    if (!projectPath || typeof refreshAtlasSnapshot !== 'function') return;
    if (atlasSnapshot && sameProjectPath(atlasSnapshotProjectPath, projectPath)) return;
    void refreshAtlasSnapshot(projectPath).catch(() => {});
  }, [projectPath, atlasSnapshot, atlasSnapshotProjectPath, refreshAtlasSnapshot]);

  // Refresh on tool events and visual registry push events
  useEffect(() => {
    const handler = (e: Event) => {
      const { type } = (e as CustomEvent).detail ?? {};
      if (type === 'image:created' || type === 'file:changed') void loadAssets();
    };
    window.addEventListener('closure:tool-event', handler);
    const unsubRegistry = visualStudioApi.onAssetsChanged((evt) => {
      if (!projectId || evt.projectId === projectId) {
        void loadAssets();
      }
    });
    return () => {
      window.removeEventListener('closure:tool-event', handler);
      unsubRegistry();
    };
  }, [loadAssets, projectId]);

  // Responsive column count observer for virtualized grid rows
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const updateCols = (width: number) => {
      if (width <= 0) return;
      const nextCols = Math.max(2, Math.min(6, Math.floor((width + 12) / 164)));
      setGridColumns(nextCols);
    };
    updateCols(el.clientWidth);
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect) updateCols(rect.width);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [selected !== null]);

  // Filter + search + sort
  const filtered = useMemo(() => {
    let result = assets ?? [];
    if (search.trim()) {
      const q = search.trim().toLowerCase();
      result = result.filter(
        (a) =>
          a.assetName.toLowerCase().includes(q) ||
          a.assetGroup.toLowerCase().includes(q) ||
          (a.summary ?? '').toLowerCase().includes(q) ||
          (a.sha256 ?? '').toLowerCase().includes(q) ||
          (a.promptFingerprint ?? '').toLowerCase().includes(q) ||
          (a.stylePackId ?? '').toLowerCase().includes(q),
      );
    }
    if (activeGroups.size > 0) {
      result = result.filter((a) => activeGroups.has(a.assetGroup || ''));
    }
    if (originFilter !== 'all') {
      result = result.filter((a) => (a.originKind ?? 'imported') === originFilter);
    }
    if (sortMode === 'time') {
      result = [...result].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    } else if (sortMode === 'backlinks') {
      result = [...result].sort((a, b) => (b.backlinkCount ?? 0) - (a.backlinkCount ?? 0));
    } else {
      result = [...result].sort((a, b) => a.assetName.localeCompare(b.assetName));
    }
    return result;
  }, [assets, search, activeGroups, originFilter, sortMode]);

  // Asynchronous chunked weighted Jaccard clustering (non-blocking)
  useEffect(() => {
    const ac = new AbortController();
    setClusteringBusy(groupingMode === 'similar' && filtered.length > 0);

    void clusterAssetsAsync(filtered, {
      mode: groupingMode,
      thresholdPercent: similarityThreshold,
      chunkSize: 120,
      signal: ac.signal,
      labels: {
        ungrouped: t('assets.ungrouped'),
        flatAll: t('assets.groupingFlat'),
        similarPrefix: (index) => t('assets.clusterSimilarPrefix', { index }),
        originLabel: (origin) => t(originLabelKey(origin)),
        styleFallback: t('assets.ungrouped'),
      },
    }).then((result) => {
      if (ac.signal.aborted) return;
      setClusters(result);
      setClusteringBusy(false);
    });

    return () => {
      ac.abort();
    };
  }, [filtered, groupingMode, similarityThreshold, t]);

  const virtualRows = useMemo<VirtualRow[]>(() => {
    const rows: VirtualRow[] = [];
    const avgPerGroup = clusters.length > 0 ? filtered.length / clusters.length : 0;
    const sparseFlat = groupingMode === 'folder' && (filtered.length <= 12 || avgPerGroup <= 1.5);
    const activeGroups = sparseFlat
      ? filtered.length > 0
        ? [{ key: 'flat', title: '', items: filtered }]
        : []
      : clusters;
    for (const group of activeGroups) {
      if (!sparseFlat) rows.push({ kind: 'group-header', key: `hdr:${group.key}`, group });
      if (viewMode === 'grid') {
        for (let i = 0; i < group.items.length; i += gridColumns) {
          rows.push({
            kind: 'grid-row',
            key: `grid:${group.key}:${i}`,
            items: group.items.slice(i, i + gridColumns),
          });
        }
      } else {
        for (const asset of group.items) {
          rows.push({ kind: 'list-row', key: `list:${group.key}:${asset.assetId}`, asset });
        }
      }
    }
    return rows;
  }, [clusters, filtered, groupingMode, viewMode, gridColumns]);

  const rowVirtualizer = useVirtualizer({
    count: virtualRows.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: (index) => {
      const row = virtualRows[index];
      if (!row) return 60;
      if (row.kind === 'group-header') return 42;
      if (row.kind === 'grid-row') return 212;
      return 64;
    },
    overscan: 6,
    initialRect: { width: 960, height: 640 },
    observeElementRect: (instance, cb) => {
      const el = instance.scrollElement;
      if (!el) return;
      const emit = () => {
        const rect = el.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          cb({ width: rect.width, height: rect.height });
        } else {
          cb({ width: 960, height: 640 });
        }
      };
      emit();
      if (typeof ResizeObserver === 'undefined') return;
      const ro = new ResizeObserver(emit);
      ro.observe(el);
      return () => ro.disconnect();
    },
  });

  const detailDirty =
    selected != null &&
    (editName !== selected.assetName ||
      editGroup !== selected.assetGroup ||
      editSummary !== (selected.summary ?? ''));

  const groupOptions = useMemo(() => {
    const defaults = [t('assets.groupCharacter'), t('assets.groupScene'), t('assets.groupProp')];
    const names = new Set([
      ...defaults,
      ...(assets ?? []).map((a) => a.assetGroup).filter(Boolean),
    ]);
    return [...names].sort();
  }, [assets, t]);

  const loadSelectedAssetDetail = useCallback(
    async (asset: UnifiedVisualAsset) => {
      if (!projectId) {
        setSelectedDetail(null);
        setDetailLoading(false);
        return;
      }
      const seq = ++detailSeq.current;
      setDetailLoading(true);
      try {
        const res = await visualStudioApi.assetDetail({
          projectId,
          assetId: asset.assetId,
        });
        if (seq !== detailSeq.current) return;
        if (res.ok) {
          setSelectedDetail(res.data);
          const count = res.data.backlinks.length;
          setAssets((prev) =>
            prev
              ? prev.map((item) =>
                  item.assetId === asset.assetId ? { ...item, backlinkCount: count } : item,
                )
              : prev,
          );
        } else {
          setSelectedDetail(null);
        }
      } finally {
        if (seq === detailSeq.current) setDetailLoading(false);
      }
    },
    [projectId],
  );

  const handleSelect = useCallback(
    (asset: UnifiedVisualAsset) => {
      setSelected(asset);
      setEditName(asset.assetName);
      setEditGroup(asset.assetGroup);
      setEditSummary(asset.summary ?? '');
      setDetailError(null);
      setExtractedMeta(null);
      void loadSelectedAssetDetail(asset);
    },
    [loadSelectedAssetDetail],
  );

  const handleSelectRelatedAsset = useCallback(
    (relatedAssetId: string) => {
      const found = (assets ?? []).find((a) => a.assetId === relatedAssetId);
      if (found) {
        handleSelect(found);
      }
    },
    [assets, handleSelect],
  );

  const handleShowInFolder = () => {
    if (selected) showItemInFolder(selected.absolutePath);
  };

  const activeAtlasSnapshot =
    atlasSnapshot &&
    (!projectPath ||
      !atlasSnapshotProjectPath ||
      sameProjectPath(atlasSnapshotProjectPath, projectPath))
      ? atlasSnapshot
      : null;

  const atlasMapOptions = useMemo(
    () => (activeAtlasSnapshot?.maps ?? []).map((m) => ({ mapId: m.mapId, title: m.title })),
    [activeAtlasSnapshot],
  );

  const atlasLandmarkOptions = useMemo(() => {
    const out: Array<{ id: string; label: string }> = [];
    const seen = new Set<string>();
    for (const loc of activeAtlasSnapshot?.locationBindings ?? []) {
      if (seen.has(loc.objectId)) continue;
      seen.add(loc.objectId);
      out.push({ id: loc.objectId, label: loc.title });
    }
    const cardList = Array.isArray(assetCards)
      ? assetCards
      : Array.isArray(creativeFields.asset_cards)
        ? creativeFields.asset_cards
        : [];
    for (const card of cardList) {
      if (!card || typeof card !== 'object') continue;
      const rec = card as Record<string, unknown>;
      if (rec.type !== 'location' || typeof rec.id !== 'string' || typeof rec.name !== 'string') {
        continue;
      }
      if (seen.has(rec.id)) continue;
      seen.add(rec.id);
      out.push({ id: rec.id, label: rec.name });
    }
    return out;
  }, [activeAtlasSnapshot, assetCards, creativeFields.asset_cards]);

  const linkedLandmark = useMemo(() => parseAtlasLandmarkRef(editSummary), [editSummary]);

  const resolveSubjectLabel = useCallback(
    (use: VisualAssetUseRecord): string => {
      const cards = Array.isArray(assetCards)
        ? (assetCards as Array<{ id?: string; name?: string; title?: string }>)
        : Array.isArray(creativeFields.asset_cards)
          ? (creativeFields.asset_cards as Array<{ id?: string; name?: string; title?: string }>)
          : [];
      const cardHit = cards.find((c) => c.id === use.subjectId);
      if (cardHit?.name) return cardHit.name;
      if (cardHit?.title) return cardHit.title;

      const chapterHit = novelChapters.find((c) => c.id === use.subjectId);
      if (chapterHit?.title) return chapterHit.title;

      const mapHit = activeAtlasSnapshot?.maps.find((m) => m.mapId === use.subjectId);
      if (mapHit?.title) return mapHit.title;

      const locHit = activeAtlasSnapshot?.locationBindings.find(
        (l) => l.objectId === use.subjectId,
      );
      if (locHit?.title) return locHit.title;

      return use.subjectId;
    },
    [assetCards, creativeFields.asset_cards, novelChapters, activeAtlasSnapshot],
  );

  const handleJumpBacklink = useCallback(
    (use: VisualAssetUseRecord) => {
      const label = resolveSubjectLabel(use);
      if (use.targetKind === 'project-cover' || use.targetKind === 'volume-cover') {
        setActivePage('overview');
      } else if (
        use.targetKind === 'atlas-base-image' ||
        use.targetKind === 'atlas-landmark-visual'
      ) {
        if (projectPath && focusWorldMap) {
          focusWorldMap(
            projectPath,
            use.targetKind === 'atlas-base-image'
              ? {
                  kind: 'base-image-align',
                  assetRelativePath: selected?.relativePath ?? '',
                  mapId: use.subjectId,
                }
              : { kind: 'object', objectId: use.subjectId },
            { returnOrigin: { page: 'assets', label: t('assets.centerTitle') } },
          );
        } else {
          setActivePage('world_map');
        }
      } else if (
        use.targetKind === 'character-avatar' ||
        use.targetKind === 'character-identity-sheet' ||
        use.targetKind === 'character-portrait' ||
        use.targetKind === 'character-stage-portrait' ||
        use.targetKind === 'character-disguise-portrait' ||
        use.targetKind === 'card-visual'
      ) {
        if (projectPath && navigateFromAtlas) {
          navigateFromAtlas(projectPath, { host: 'setting', assetCardId: use.subjectId });
        } else {
          setActivePage('setting');
        }
      } else if (use.targetKind === 'scene-illustration') {
        if (projectPath && navigateFromAtlas) {
          navigateFromAtlas(projectPath, { host: 'structure', sceneId: use.subjectId });
        } else {
          setActivePage('structure');
        }
      } else if (use.targetKind === 'chapter-passage-illustration') {
        if (projectPath && navigateFromAtlas) {
          navigateFromAtlas(projectPath, { host: 'writing', chapterId: use.subjectId });
        } else {
          setActivePage('writing');
        }
      } else if (use.targetKind === 'world-sim-event') {
        setActivePage('world_map');
      }
      showToast(t('assets.backlinkJumpedToast', { target: label }), 'info');
    },
    [
      resolveSubjectLabel,
      setActivePage,
      projectPath,
      focusWorldMap,
      selected?.relativePath,
      navigateFromAtlas,
      showToast,
      t,
    ],
  );

  // SafeDelete 7th bucket flow — never directly hard-delete an image!
  const handleRequestSafeDelete = useCallback(
    (asset: UnifiedVisualAsset, reason?: string) => {
      if (isSandboxShowcase) {
        notifySandboxReadonly(resolvedLocale);
        return;
      }
      if (!projectPath) {
        showToast(t('assets.safeDeleteUnavailable'), 'warning');
        return;
      }
      openSafeDelete({
        projectPath,
        target: {
          kind: 'visual_asset',
          id: asset.assetId,
          label: asset.assetName,
        },
        reason,
        onCompleted: () => {
          setSelected((prev) => (prev?.assetId === asset.assetId ? null : prev));
          setSelectedDetail(null);
          void loadAssets();
        },
      });
    },
    [isSandboxShowcase, resolvedLocale, projectPath, openSafeDelete, showToast, t, loadAssets],
  );

  const handleUnbindBacklink = useCallback(
    async (use: VisualAssetUseRecord) => {
      if (isSandboxShowcase) {
        notifySandboxReadonly(resolvedLocale);
        return;
      }
      if (!selected || !projectId) return;
      const res = await invokeVisualAssetUnbindBacklink({ projectId, useId: use.useId });
      if (!res.ok || !res.data.ok) {
        const reason = !res.ok ? res.error : res.data.error || t('assets.deleteFailed');
        showToast(reason, 'error');
        return;
      }
      showToast(t('assets.backlinkUnbindBtn'), 'success');
      const detailRes = await visualStudioApi.assetDetail({ projectId, assetId: selected.assetId });
      if (detailRes.ok) setSelectedDetail(detailRes.data);
      void loadAssets();
    },
    [isSandboxShowcase, resolvedLocale, selected, projectId, showToast, t, loadAssets],
  );

  const handleExtractMetadata = useCallback(async () => {
    if (!selected) return;
    setExtractMetaBusy(true);
    try {
      const res = await visualStudioApi.assetExtractMetadata({
        filePath: selected.absolutePath,
        projectDir: projectPath,
      });
      if (!res.ok) {
        showToast(t('assets.dedupExtractFailed', { reason: res.error }), 'error');
        return;
      }
      setExtractedMeta(res.data);
      const hasAny =
        Boolean(res.data.normalized) ||
        Object.keys(res.data.fields).length > 0 ||
        res.data.stealth.found;
      showToast(t(hasAny ? 'assets.dedupExtractDone' : 'assets.dedupExtractNone'), 'info');
    } finally {
      setExtractMetaBusy(false);
    }
  }, [selected, projectPath, showToast, t]);

  const handleCopySha = useCallback(
    async (sha: string): Promise<boolean> => {
      try {
        if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText)
          throw new Error('clipboard-unavailable');
        await navigator.clipboard.writeText(sha);
        showToast(t('assets.dedupShaCopied'), 'success');
        return true;
      } catch (err) {
        console.warn('AssetsPanel: clipboard write failed', err);
        return false;
      }
    },
    [showToast, t],
  );

  const executeAdoptAtlasBase = async (mapId: string) => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    if (!projectPath || !selected) return;
    setAtlasActionBusy(true);
    setDetailError(null);
    try {
      const result = await adoptAssetAsBaseImage(projectPath, {
        mapId,
        relativePath: selected.relativePath,
      });
      if (!result.ok) {
        const msg = t('assets.atlasBaseFailed', {
          reason: result.message || t('assets.loadFailed'),
        });
        setDetailError(msg);
        showToast(msg, 'error');
        return;
      }
      setAtlasMapPickerOpen(false);
      showToast(t('assets.atlasBaseAdopted'), 'success');
      if (!detailDirty) setSelected(null);
      focusWorldMap?.(
        projectPath,
        {
          kind: 'base-image-align',
          assetRelativePath: selected.relativePath,
          mapId: result.mapId || mapId,
        },
        { returnOrigin: { page: 'assets', label: t('assets.centerTitle') } },
      );
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      const msg = t('assets.atlasBaseFailed', { reason });
      setDetailError(msg);
      showToast(msg, 'error');
    } finally {
      setAtlasActionBusy(false);
    }
  };

  const handleSetAsAtlasBase = () => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    if (!projectPath || !selected) return;
    if (atlasMapOptions.length === 0) {
      showToast(t('assets.atlasNoMap'), 'warning');
      return;
    }
    if (atlasMapOptions.length === 1) {
      void executeAdoptAtlasBase(atlasMapOptions[0]!.mapId);
      return;
    }
    setSelectedAtlasMapId(atlasMapOptions[0]!.mapId);
    setAtlasMapPickerOpen(true);
  };

  const handleOpenBindLandmark = () => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    if (!selected) return;
    if (atlasLandmarkOptions.length === 0) {
      showToast(t('assets.atlasNoLocation'), 'warning');
      return;
    }
    const existing = parseAtlasLandmarkRef(editSummary);
    const defaultId =
      existing && atlasLandmarkOptions.some((o) => o.id === existing.id)
        ? existing.id
        : atlasLandmarkOptions[0]!.id;
    setSelectedLandmarkId(defaultId);
    setAtlasLandmarkPickerOpen(true);
  };

  const handleConfirmBindLandmark = async () => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      setAtlasLandmarkPickerOpen(false);
      return;
    }
    if (!selected || !selectedLandmarkId) return;
    const option = atlasLandmarkOptions.find((o) => o.id === selectedLandmarkId);
    if (!option) return;
    if (!projectId) {
      setDetailError(t('assets.noProjectRecord'));
      setAtlasLandmarkPickerOpen(false);
      return;
    }
    setAtlasActionBusy(true);
    setDetailError(null);
    try {
      const nextSummary = upsertAtlasLandmarkRef(editSummary, option.id, option.label);
      const nextName = editName || selected.assetName;
      await updateAsset(projectId, selected.assetId, {
        assetName: nextName,
        assetGroup: editGroup,
        summary: nextSummary,
      });
      setEditSummary(nextSummary);
      setSelected((prev) =>
        prev ? { ...prev, assetName: nextName, assetGroup: editGroup, summary: nextSummary } : null,
      );
      setAtlasLandmarkPickerOpen(false);
      if (typeof window !== 'undefined' && projectPath) {
        window.dispatchEvent(
          new CustomEvent('closure:atlas-landmark-bound', {
            detail: {
              projectPath,
              assetId: selected.assetId,
              relativePath: selected.relativePath,
              targetId: option.id,
              label: option.label,
            },
          }),
        );
      }
      showToast(t('assets.atlasLandmarkBound', { name: option.label }), 'success');
      void loadAssets();
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      const msg = t('assets.atlasLandmarkBindFailed', { reason });
      setDetailError(msg);
      showToast(msg, 'error');
    } finally {
      setAtlasActionBusy(false);
    }
  };

  const handleSave = async () => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    if (!selected) return;
    if (!projectId) {
      setDetailError(t('assets.noProjectRecord'));
      return;
    }
    try {
      await updateAsset(projectId, selected.assetId, {
        assetName: editName,
        assetGroup: editGroup,
        summary: editSummary,
      });
      setSelected((prev) =>
        prev ? { ...prev, assetName: editName, assetGroup: editGroup, summary: editSummary } : null,
      );
      setDetailError(null);
      void loadAssets();
    } catch (err) {
      setDetailError(err instanceof Error ? err.message : String(err));
      showToast(t('assets.saveFailed'), 'error');
    }
  };

  const closeDetail = async () => {
    if (detailDirty) {
      const confirmed = await requestConfirm({
        title: t('assets.discardTitle'),
        message: t('assets.discardBody'),
        variant: 'danger',
        confirmLabel: t('assets.discardConfirm'),
      });
      if (!confirmed) return;
    }
    setSelected(null);
    setSelectedDetail(null);
  };

  const toggleGroupFilter = (group: string) => {
    setActiveGroups((prev) => {
      if (prev.has(group)) return new Set();
      return new Set([group]);
    });
  };

  const clearFilters = () => {
    setSearch('');
    setActiveGroups(new Set());
    setOriginFilter('all');
  };

  const markThumbFailed = (assetId: string) => {
    setFailedThumbs((prev) => new Set(prev).add(assetId));
  };

  const retryThumb = (assetId: string) => {
    setFailedThumbs((prev) => {
      const next = new Set(prev);
      next.delete(assetId);
      return next;
    });
    setThumbRetry((prev) => ({ ...prev, [assetId]: (prev[assetId] ?? 0) + 1 }));
  };

  const handleDrop = useCallback(
    async (e: React.DragEvent) => {
      e.preventDefault();
      setDragging(false);
      if (isSandboxShowcase) {
        notifySandboxReadonly(resolvedLocale);
        return;
      }
      if (!assetsDir || !projectPath) return;
      const files = Array.from(e.dataTransfer.files).filter((f) => IMAGE_FILE_PATTERN.test(f.name));
      let failed = 0;
      let duplicates = 0;
      let aborted = false;
      for (const file of files) {
        if (useAppStore.getState().currentProject?.path !== projectPath) {
          aborted = true;
          break;
        }
        try {
          const destPath = `${assetsDir}/${file.name}`;
          const exists = await pathExists(destPath);
          if (exists) {
            duplicates += 1;
            continue;
          }
          const base64 = await new Promise<string | null>((resolve) => {
            const reader = new FileReader();
            reader.onload = () => resolve((reader.result as string).split(',')[1] ?? null);
            reader.onerror = () => resolve(null);
            reader.readAsDataURL(file);
          });
          if (!base64) {
            failed += 1;
            continue;
          }
          const ext = file.name.split('.').pop()?.toLowerCase() ?? 'png';
          const mimeMap: Record<string, string> = {
            png: 'image/png',
            jpg: 'image/jpeg',
            jpeg: 'image/jpeg',
            webp: 'image/webp',
            gif: 'image/gif',
            svg: 'image/svg+xml',
          };
          await saveBase64Image(projectPath, {
            b64Json: base64,
            mimeType: mimeMap[ext] || 'image/png',
            directory: 'assets/images',
            fileName: file.name,
          });
        } catch {
          failed += 1;
        }
      }
      if (aborted) showToast(t('assets.dropAborted'), 'warning');
      if (duplicates > 0) showToast(t('assets.dropDuplicates', { count: duplicates }), 'warning');
      if (failed > 0) showToast(t('assets.dropSaveFailed'), 'error');
      if (files.length > failed) void loadAssets();
    },
    [assetsDir, isSandboxShowcase, projectPath, resolvedLocale, loadAssets, showToast, t],
  );

  const handleImport = useCallback(async () => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    if (!projectPath) return;
    try {
      const imported = await importAssets(projectPath, projectId ?? '');
      if (imported.length > 0) void loadAssets();
    } catch {
      showToast(t('assets.importFailed'), 'error');
    }
  }, [isSandboxShowcase, resolvedLocale, projectPath, projectId, loadAssets, showToast, t]);

  const handleZipImportFile = useCallback(
    async (file: File | undefined) => {
      if (isSandboxShowcase) {
        notifySandboxReadonly(resolvedLocale);
        if (zipInputRef.current) zipInputRef.current.value = '';
        return;
      }
      if (!file || !projectPath || !assetsDir) return;
      setZipBusy(true);
      try {
        const buffer = await file.arrayBuffer();
        const { images, skipped } = await extractImagesFromZipBuffer(buffer);
        if (images.length === 0) {
          showToast(t('assets.zipImportEmpty'), 'warning');
          return;
        }
        let importedCount = 0;
        let skippedCount = skipped;
        for (const img of images) {
          if (useAppStore.getState().currentProject?.path !== projectPath) break;
          const destPath = `${assetsDir}/${img.fileName}`;
          const exists = await pathExists(destPath).catch(() => false);
          if (exists) {
            skippedCount += 1;
            continue;
          }
          const saved = await saveBase64Image(projectPath, {
            b64Json: img.base64,
            mimeType: img.mimeType,
            directory: 'assets/images',
            fileName: img.fileName,
          });
          if (projectId && img.mimeType !== 'image/gif') {
            const sha256 = await sha256HexBrowser(img.bytes);
            const parsedDims =
              img.width && img.height
                ? { width: img.width, height: img.height }
                : readImageDimensionsFromBytes(img.bytes, img.mimeType);
            const actualRelativePath =
              saved && typeof saved.relativePath === 'string' && saved.relativePath.trim()
                ? saved.relativePath.trim().replace(/\\/g, '/')
                : `assets/images/${img.fileName}`;
            await visualStudioApi.assetImport({
              projectId,
              sha256,
              relativePath: actualRelativePath,
              mimeType: img.mimeType,
              byteLength: img.bytes.byteLength,
              width: parsedDims?.width ?? 1024,
              height: parsedDims?.height ?? 1024,
              originKind: 'imported',
              deduplicateBySha256: true,
            });
          }
          importedCount += 1;
        }
        showToast(
          t('assets.zipImportSuccess', { count: importedCount, skipped: skippedCount }),
          'success',
        );
        void loadAssets();
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        showToast(t('assets.zipImportFailed', { reason }), 'error');
      } finally {
        setZipBusy(false);
        if (zipInputRef.current) zipInputRef.current.value = '';
      }
    },
    [
      isSandboxShowcase,
      resolvedLocale,
      projectPath,
      assetsDir,
      projectId,
      showToast,
      t,
      loadAssets,
    ],
  );

  const handleZipExport = useCallback(async () => {
    if (filtered.length === 0) {
      showToast(t('assets.zipExportEmpty'), 'warning');
      return;
    }
    setZipBusy(true);
    try {
      const entries: Array<{ fileName: string; bytes: Uint8Array }> = [];
      const readBinary = getDesktopNamespace('fs')?.readFileBinary;

      for (const asset of filtered) {
        if (typeof readBinary === 'function') {
          const payload = await readBinary(asset.absolutePath).catch(() => null);
          if (payload?.base64) {
            const safeRel = normalizeRelPath(asset.relativePath).replace(/^assets\/images\//, '');
            entries.push({
              fileName: `images/${safeRel || `${asset.assetName}.png`}`,
              bytes: base64ToUint8(payload.base64),
            });
          }
        }
      }

      const manifestBytes = new TextEncoder().encode(
        JSON.stringify(
          {
            exportedAt: new Date().toISOString(),
            projectId: projectId ?? null,
            count: filtered.length,
            assets: filtered.map((a) => ({
              assetId: a.assetId,
              assetName: a.assetName,
              assetGroup: a.assetGroup,
              relativePath: a.relativePath,
              sha256: a.sha256 ?? null,
              originKind: a.originKind ?? 'imported',
              derivationKind: a.derivationKind ?? 'root',
              stylePackId: a.stylePackId ?? null,
              updatedAt: a.updatedAt,
            })),
          },
          null,
          2,
        ),
      );
      entries.push({ fileName: 'manifest.json', bytes: manifestBytes });

      const zipBytes = buildZipArchive(entries);
      const copy = new Uint8Array(zipBytes.byteLength);
      copy.set(zipBytes);
      const blob = new Blob([copy.buffer], { type: 'application/zip' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `closure-visual-assets-${new Date().toISOString().slice(0, 10)}.zip`;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);

      showToast(t('assets.zipExportSuccess', { count: filtered.length }), 'success');
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      showToast(t('assets.zipExportFailed', { reason }), 'error');
    } finally {
      setZipBusy(false);
    }
  }, [filtered, projectId, showToast, t]);

  const thumbFailedActions = (asset: UnifiedVisualAsset, includeDetails: boolean) => (
    <div className="asset-thumb-failed-actions">
      {includeDetails ? (
        <Tooltip label={t('assets.detailsTooltip')}>
          <Button
            type="button"
            size="small"
            icon={<FluentIcon name="info" />}
            onClick={() => handleSelect(asset)}
          >
            {t('assets.details')}
          </Button>
        </Tooltip>
      ) : null}
      <Tooltip label={t('assets.retryTooltip')}>
        <Button
          type="button"
          size="small"
          icon={<FluentIcon name="refresh" />}
          onClick={() => retryThumb(asset.assetId)}
        >
          {t('assets.retry')}
        </Button>
      </Tooltip>
      <Tooltip
        label={t(isMacPlatform() ? 'assets.showInFinderTooltip' : 'assets.showInFolderTooltip')}
      >
        <Button
          type="button"
          size="small"
          appearance="subtle"
          icon={<FluentIcon name="openFolder" />}
          onClick={() => showItemInFolder(asset.absolutePath)}
        >
          {t(isMacPlatform() ? 'assets.showInFinder' : 'assets.showInFolder')}
        </Button>
      </Tooltip>
    </div>
  );

  const renderThumb = (
    asset: UnifiedVisualAsset,
    className: string,
    withActions = true,
    withDetails = false,
  ) => {
    const isShielded =
      asset.blurOverride === 'force_blur' ||
      (asset.blurOverride !== 'force_clear' && blurShieldEnabled && asset.rail === 'adult_only');
    const src =
      resolveProjectCoverUrl(projectPath, asset.absolutePath || asset.relativePath) ?? undefined;
    if (isShielded && className !== 'asset-detail-img') {
      return (
        <div className={`${className} asset-thumb-shielded`} data-asset-shielded="true">
          <FluentIcon name="eye" />
          <span className="asset-thumb-failed-label">{t('assets.blurShieldNotice')}</span>
        </div>
      );
    }
    if (isShielded && className === 'asset-detail-img') {
      return (
        <SafeVisualImage
          src={src}
          alt={asset.assetName}
          rail={asset.rail ?? 'adult_only'}
          blurOverride={asset.blurOverride ?? 'auto'}
          scopeKey={`asset-detail-${asset.assetId}`}
          className={className}
          imgClassName={className}
          t={t}
          testId="asset-detail-safe-visual"
        />
      );
    }
    if (failedThumbs.has(asset.assetId)) {
      return (
        <div className={`${className} asset-thumb-failed`} data-asset-thumb-failed="true">
          <FluentIcon name="warning" />
          <span className="asset-thumb-failed-name">{asset.assetName}</span>
          <span className="asset-thumb-failed-label">{t('assets.thumbnailFailed')}</span>
          {withActions ? thumbFailedActions(asset, withDetails) : null}
        </div>
      );
    }
    return (
      <img
        key={`${asset.assetId}-${thumbRetry[asset.assetId] ?? 0}`}
        className={className}
        src={src}
        alt={asset.assetName}
        loading="lazy"
        onError={() => markThumbFailed(asset.assetId)}
      />
    );
  };

  return (
    <div className="asset-panel-host closure-detail-host">
      {/* Main Pane: single top-level PanelShell (sibling to DetailPane — zero nested PanelShell) */}
      <PanelShell
        as="div"
        surface="chrome"
        className={`asset-panel${dragging ? ' asset-panel--dragging' : ''}`}
        ref={dropRef}
        onDragOver={(e) => {
          e.preventDefault();
          if (!isSandboxShowcase) setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => void handleDrop(e)}
      >
        <PanelHeader
          className="asset-panel-header"
          title={t('assets.centerTitle')}
          count={assets ? assets.length : undefined}
          extra={
            <div className="asset-panel-header-actions">
              {projectPath && !registrySynced && assets !== null && assets.length > 0 && (
                <Badge
                  appearance="tint"
                  color="subtle"
                  size="small"
                  data-testid="assets-registry-sync-badge"
                >
                  {t('assets.legacyFallbackBadge')}
                </Badge>
              )}
              <Tooltip label={t('assets.importTooltip')}>
                <Button
                  type="button"
                  size="small"
                  appearance={isSandboxShowcase ? 'secondary' : 'primary'}
                  icon={<FluentIcon name="upload" />}
                  disabled={!projectPath || isSandboxShowcase}
                  disabledFocusable={isSandboxShowcase}
                  onClick={() => void handleImport()}
                >
                  {t('assets.import')}
                </Button>
              </Tooltip>
              <input
                ref={zipInputRef}
                type="file"
                accept=".zip"
                className="asset-hidden-file-input"
                aria-label={t('assets.zipImport')}
                data-testid="assets-zip-import-input"
                onChange={(e) => void handleZipImportFile(e.target.files?.[0])}
              />
              <Tooltip label={t('assets.zipImportTooltip')}>
                <Button
                  type="button"
                  size="small"
                  appearance="secondary"
                  icon={<FluentIcon name="archive" />}
                  disabled={!projectPath || zipBusy}
                  aria-disabled={isSandboxShowcase || undefined}
                  data-testid="assets-zip-import-btn"
                  onClick={() => {
                    if (isSandboxShowcase) {
                      notifySandboxReadonly(resolvedLocale);
                      return;
                    }
                    zipInputRef.current?.click();
                  }}
                >
                  {t('assets.zipImport')}
                </Button>
              </Tooltip>
              <Tooltip label={t('assets.zipExportTooltip')}>
                <Button
                  type="button"
                  size="small"
                  appearance="secondary"
                  icon={<FluentIcon name="download" />}
                  disabled={!projectPath || zipBusy || filtered.length === 0}
                  data-testid="assets-zip-export-btn"
                  onClick={() => void handleZipExport()}
                >
                  {t('assets.zipExport')}
                </Button>
              </Tooltip>
              <Tooltip label={t('assets.refreshTooltip')}>
                <Button
                  type="button"
                  size="small"
                  appearance="subtle"
                  icon={<FluentIcon name="refresh" />}
                  aria-label={t('assets.refresh')}
                  disabled={!projectPath}
                  onClick={() => void loadAssets()}
                >
                  {t('assets.refresh')}
                </Button>
              </Tooltip>
            </div>
          }
        />

        {/* Scope switcher: current project assets vs cross-book global style kits */}
        <div className="asset-scope-bar">
          <TabList
            size="small"
            selectedValue={scope}
            aria-label={t('assets.scopeSwitchLabel')}
            onTabSelect={(_, data) => setScope(data.value as AssetsScope)}
          >
            <Tab value="project" data-testid="assets-scope-project">
              {t('assets.scopeProject')}
            </Tab>
            <Tab value="global" data-testid="assets-scope-global">
              {t('assets.scopeGlobal')}
            </Tab>
          </TabList>
        </div>

        {isSandboxShowcase && (
          <AlertBanner intent="info" data-testid="assets-sandbox-readonly-banner">
            {t('assets.sandboxReadonlyBanner')}
          </AlertBanner>
        )}

        <ContentTransition transitionKey={scope} className="asset-scope-stage">
          {scope === 'global' ? (
            <PanelBody
              flush
              className="asset-panel-groups"
              data-testid="assets-global-scope-view"
              stateKey={
                globalPacksLoading ? 'loading' : globalPacks.length === 0 ? 'empty' : 'ready'
              }
            >
              {globalPacksLoading ? (
                <PanelLoading label={t('assets.loading')} rows={4} twoLine />
              ) : globalPacks.length === 0 ? (
                <PanelEmpty
                  size="default"
                  iconName="library"
                  title={t('assets.globalPacksEmpty')}
                />
              ) : (
                <div className="asset-global-pack-grid">
                  {globalPacks.map((pack) => (
                    <article key={pack.packId} className="asset-global-pack-card closure-card">
                      <div className="asset-global-pack-card__head">
                        <span className="asset-global-pack-card__title">{pack.name}</span>
                        {pack.lockedForBook && (
                          <Badge appearance="tint" color="success" size="small">
                            {t('assets.globalPackLocked')}
                          </Badge>
                        )}
                      </div>
                      <div className="asset-global-pack-card__meta">
                        <Badge appearance="outline" size="small">
                          {t('assets.globalPackEngine', { engine: pack.targetPrimaryEngine })}
                        </Badge>
                        <Badge appearance="tint" color="informative" size="small">
                          {t('assets.globalPackArtists', {
                            count: pack.novelAiConfig?.artistWeights?.length ?? 0,
                          })}
                        </Badge>
                      </div>
                    </article>
                  ))}
                </div>
              )}
            </PanelBody>
          ) : (
            <>
              <PanelToolbar className="asset-toolbar">
                <Input
                  className="asset-search"
                  type="search"
                  contentBefore={<FluentIcon name="search" />}
                  placeholder={t('assets.search')}
                  aria-label={t('assets.search')}
                  value={search}
                  onChange={(_e, data) => setSearch(data.value)}
                  data-asset-search="true"
                />

                <Field label={t('assets.groupingModeLabel')} className="asset-control-field">
                  <Select
                    aria-label={t('assets.groupingModeLabel')}
                    value={groupingMode}
                    data-testid="assets-grouping-select"
                    onChange={(e) => setGroupingMode(e.target.value as AssetGroupingMode)}
                  >
                    <option value="folder">{t('assets.groupingFolder')}</option>
                    <option value="similar">{t('assets.groupingSimilar')}</option>
                    <option value="origin">{t('assets.groupingOrigin')}</option>
                    <option value="style">{t('assets.groupingStyle')}</option>
                    <option value="flat">{t('assets.groupingFlat')}</option>
                  </Select>
                </Field>

                <Field label={t('assets.originFilterLabel')} className="asset-control-field">
                  <Select
                    aria-label={t('assets.originFilterLabel')}
                    value={originFilter}
                    data-testid="assets-origin-filter-select"
                    onChange={(e) => setOriginFilter(e.target.value as OriginFilter)}
                  >
                    <option value="all">{t('assets.originAll')}</option>
                    <option value="generated">{t('assets.originGenerated')}</option>
                    <option value="imported">{t('assets.originImported')}</option>
                    <option value="inpaint">{t('assets.originInpaint')}</option>
                    <option value="outpaint">{t('assets.originOutpaint')}</option>
                    <option value="director_op">{t('assets.originDirectorOp')}</option>
                    <option value="upscaled">{t('assets.originUpscaled')}</option>
                    <option value="sketch_to_map">{t('assets.originSketchToMap')}</option>
                    <option value="poster_export">{t('assets.originPosterExport')}</option>
                  </Select>
                </Field>

                <Field label={t('assets.sortBy')} className="asset-sort-field">
                  <Dropdown
                    className="asset-sort-dropdown"
                    value={
                      sortMode === 'time'
                        ? t('assets.sortTime')
                        : sortMode === 'backlinks'
                          ? t('assets.sortBacklinks')
                          : t('assets.sortName')
                    }
                    selectedOptions={[sortMode]}
                    onOptionSelect={(_e, data) => setSortMode(String(data.optionValue) as SortMode)}
                    aria-label={t('assets.sortBy')}
                  >
                    <Option key="name" value="name" text={t('assets.sortName')}>
                      {t('assets.sortName')}
                    </Option>
                    <Option key="time" value="time" text={t('assets.sortTime')}>
                      {t('assets.sortTime')}
                    </Option>
                    <Option key="backlinks" value="backlinks" text={t('assets.sortBacklinks')}>
                      {t('assets.sortBacklinks')}
                    </Option>
                  </Dropdown>
                </Field>

                <SegmentedControl<ViewMode>
                  size="sm"
                  variant="compact"
                  className="asset-view-toggle"
                  aria-label={t('assets.viewMode')}
                  value={viewMode}
                  onChange={setViewMode}
                  options={[
                    {
                      value: 'grid',
                      label: t('assets.gridView'),
                      icon: <FluentIcon name="table" />,
                    },
                    {
                      value: 'list',
                      label: t('assets.listView'),
                      icon: <FluentIcon name="bulletList" />,
                    },
                  ]}
                />
              </PanelToolbar>

              {/* Jaccard similarity threshold bar (70%–95%, visible in similar clustering mode) */}
              {groupingMode === 'similar' && (
                <div className="asset-similarity-bar" data-testid="assets-jaccard-bar">
                  <span className="asset-similarity-bar__label">{t('assets.similarityLabel')}</span>
                  <Slider
                    min={JACCARD_SIMILARITY_MIN}
                    max={JACCARD_SIMILARITY_MAX}
                    step={1}
                    value={similarityThreshold}
                    aria-label={t('assets.similarityLabel')}
                    data-testid="assets-jaccard-slider"
                    onChange={(_e, data) => setSimilarityThreshold(data.value)}
                  />
                  <Badge
                    appearance="tint"
                    color="brand"
                    size="small"
                    data-testid="assets-jaccard-value"
                  >
                    {t('assets.similarityValue', { percent: similarityThreshold })}
                  </Badge>
                  {clusteringBusy && (
                    <span className="asset-similarity-bar__busy" role="status">
                      <Spinner size="extra-tiny" />
                      <span>{t('assets.clusteringComputing')}</span>
                    </span>
                  )}
                </div>
              )}

              {groupOptions.length > 0 && (
                <div
                  className="asset-filter-chips"
                  role="group"
                  aria-label={t('assets.filterByGroup')}
                >
                  {groupOptions.map((g) => (
                    <Tooltip key={g} label={g}>
                      <Button
                        type="button"
                        size="small"
                        shape="circular"
                        appearance={activeGroups.has(g) ? 'primary' : 'outline'}
                        className="asset-chip"
                        aria-pressed={activeGroups.has(g)}
                        onClick={() => toggleGroupFilter(g)}
                      >
                        {g}
                      </Button>
                    </Tooltip>
                  ))}
                  {(activeGroups.size > 0 || search.length > 0 || originFilter !== 'all') && (
                    <Tooltip label={t('assets.clearFilters')}>
                      <Button
                        type="button"
                        size="small"
                        appearance="subtle"
                        icon={<FluentIcon name="close" />}
                        aria-label={t('assets.clearFilters')}
                        onClick={clearFilters}
                      />
                    </Tooltip>
                  )}
                </div>
              )}

              {!projectPath ? (
                <PanelEmpty
                  size="default"
                  className="asset-panel-empty"
                  data-asset-state="no-project"
                  iconName="folder"
                  title={t('assets.noProject')}
                />
              ) : loadError ? (
                <PanelError
                  className="asset-panel-error"
                  data-asset-state="load-error"
                  title={t('assets.loadFailed')}
                  message={loadError}
                  onRetry={() => void loadAssets()}
                  retryLabel={t('assets.retry')}
                />
              ) : assets === null ? (
                <PanelLoading
                  className="asset-panel-loading"
                  data-asset-state="loading"
                  label={t('assets.loading')}
                  rows={6}
                  twoLine
                />
              ) : assets.length === 0 ? (
                <PanelEmpty
                  size="default"
                  className="asset-panel-empty"
                  data-asset-state="empty"
                  iconName="library"
                  title={t('assets.empty')}
                  description={t('assets.dropHint')}
                  primaryAction={{
                    label: t('assets.import'),
                    icon: <FluentIcon name="upload" />,
                    onClick: () => {
                      void handleImport();
                    },
                  }}
                />
              ) : filtered.length === 0 ? (
                <PanelEmpty
                  size="default"
                  className="asset-panel-empty"
                  data-asset-state="filtered-empty"
                  iconName="search"
                  decorated={false}
                  title={t('assets.noMatchTitle')}
                  description={t('assets.noMatchBody')}
                  secondaryAction={{ label: t('assets.clearFilters'), onClick: clearFilters }}
                />
              ) : (
                <PanelBody
                  flush
                  className="asset-panel-groups"
                  data-asset-view={viewMode}
                  data-testid="assets-virtual-scroll-container"
                  ref={scrollContainerRef}
                >
                  <div
                    className="asset-virtual-canvas"
                    style={{ height: `${rowVirtualizer.getTotalSize()}px` }}
                  >
                    {rowVirtualizer.getVirtualItems().map((vRow) => {
                      const row = virtualRows[vRow.index];
                      if (!row) return null;

                      return (
                        <div
                          key={row.key}
                          data-index={vRow.index}
                          ref={rowVirtualizer.measureElement}
                          className="asset-virtual-row"
                          style={{ transform: `translateY(${vRow.start}px)` }}
                        >
                          {row.kind === 'group-header' ? (
                            <div
                              className="asset-group-title"
                              data-testid={`asset-cluster-header-${row.group.key}`}
                            >
                              <span>{row.group.title}</span>
                              <span className="asset-group-count">
                                <AnimatedMetric
                                  value={row.group.items.length}
                                  format={{ useGrouping: false }}
                                />
                              </span>
                              {row.group.avgSimilarityPercent !== undefined && (
                                <Badge appearance="tint" color="informative" size="small">
                                  {t('assets.clusterAvgSimilarity', {
                                    percent: row.group.avgSimilarityPercent,
                                  })}
                                </Badge>
                              )}
                            </div>
                          ) : row.kind === 'grid-row' ? (
                            <div className="asset-panel-grid">
                              {row.items.map((asset) =>
                                failedThumbs.has(asset.assetId) ? (
                                  <article
                                    key={asset.assetId}
                                    className={`asset-card asset-card--failed closure-card${selected?.assetId === asset.assetId ? ' is-selected' : ''}`}
                                    data-asset-card-failed="true"
                                  >
                                    {renderThumb(asset, 'asset-card-img', true, true)}
                                    <span className="asset-panel-card-name">{asset.assetName}</span>
                                  </article>
                                ) : (
                                  <Button
                                    appearance="transparent"
                                    size="small"
                                    key={asset.assetId}
                                    type="button"
                                    className={`asset-panel-card closure-card${selected?.assetId === asset.assetId ? ' is-selected' : ''}`}
                                    data-testid={`asset-card-${asset.assetId}`}
                                    onClick={() => handleSelect(asset)}
                                  >
                                    {renderThumb(asset, 'asset-card-img')}
                                    <span className="asset-panel-card-name">{asset.assetName}</span>
                                    <span className="asset-card-meta-badges">
                                      {asset.originKind && (
                                        <Badge appearance="tint" color="subtle" size="small">
                                          {t(originLabelKey(asset.originKind))}
                                        </Badge>
                                      )}
                                      {asset.backlinkCount !== undefined &&
                                        asset.backlinkCount > 0 && (
                                          <Badge appearance="tint" color="important" size="small">
                                            {t('assets.backlinksCountBadge', {
                                              count: asset.backlinkCount,
                                            })}
                                          </Badge>
                                        )}
                                    </span>
                                  </Button>
                                ),
                              )}
                            </div>
                          ) : failedThumbs.has(row.asset.assetId) ? (
                            <article
                              className={`asset-panel-row asset-panel-row--failed closure-card${selected?.assetId === row.asset.assetId ? ' is-selected' : ''}`}
                              data-asset-row-failed="true"
                            >
                              {renderThumb(row.asset, 'asset-row-img', false)}
                              <span className="asset-panel-row-name">{row.asset.assetName}</span>
                              <span className="asset-panel-row-group">
                                {row.asset.assetGroup || t('assets.ungrouped')}
                              </span>
                              <span className="asset-panel-row-date">
                                {new Date(row.asset.updatedAt).toLocaleDateString(resolvedLocale)}
                              </span>
                              {thumbFailedActions(row.asset, true)}
                            </article>
                          ) : (
                            <Button
                              appearance="transparent"
                              size="small"
                              type="button"
                              className={`asset-panel-row closure-card${selected?.assetId === row.asset.assetId ? ' is-selected' : ''}`}
                              data-testid={`asset-row-${row.asset.assetId}`}
                              onClick={() => handleSelect(row.asset)}
                            >
                              {renderThumb(row.asset, 'asset-row-img', false)}
                              <span className="asset-panel-row-name">{row.asset.assetName}</span>
                              <span className="asset-panel-row-group">
                                {row.asset.assetGroup || t('assets.ungrouped')}
                              </span>
                              <span className="asset-panel-row-date">
                                {new Date(row.asset.updatedAt).toLocaleDateString(resolvedLocale)}
                              </span>
                            </Button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </PanelBody>
              )}
            </>
          )}
        </ContentTransition>
      </PanelShell>

      {/* Right-hand docked DetailPane (sibling to PanelShell, never nested) */}
      {selected && (
        <AssetsDetailPane
          asset={selected}
          allAssets={assets ?? []}
          shaDuplicateCount={
            (selectedDetail?.asset?.sha256 ?? selected.sha256)
              ? shaCountMap.get(
                  (selectedDetail?.asset?.sha256 ?? selected.sha256)!.trim().toLowerCase(),
                )
              : undefined
          }
          detail={selectedDetail}
          detailLoading={detailLoading}
          detailError={detailError}
          editName={editName}
          editGroup={editGroup}
          editSummary={editSummary}
          groupOptions={groupOptions}
          linkedLandmark={linkedLandmark}
          atlasActionBusy={atlasActionBusy}
          hasProjectPath={Boolean(projectPath)}
          blurShieldActive={blurShieldEnabled}
          extractedMeta={extractedMeta}
          extractMetaBusy={extractMetaBusy}
          t={t}
          resolveSubjectLabel={resolveSubjectLabel}
          renderThumb={(a, cls) => renderThumb(a, cls, true, false)}
          onChangeName={(val) => {
            if (isSandboxShowcase) {
              notifySandboxReadonly(resolvedLocale);
              return;
            }
            setEditName(val);
          }}
          onChangeGroup={(val) => {
            if (isSandboxShowcase) {
              notifySandboxReadonly(resolvedLocale);
              return;
            }
            setEditGroup(val);
          }}
          onChangeSummary={(val) => {
            if (isSandboxShowcase) {
              notifySandboxReadonly(resolvedLocale);
              return;
            }
            setEditSummary(val);
          }}
          onClose={() => void closeDetail()}
          onSave={() => void handleSave()}
          onShowInFolder={handleShowInFolder}
          onRequestSafeDelete={(a) => handleRequestSafeDelete(a)}
          onSetAsAtlasBase={handleSetAsAtlasBase}
          onOpenBindLandmark={handleOpenBindLandmark}
          onExtractMetadata={() => void handleExtractMetadata()}
          onCopySha={handleCopySha}
          onSelectRelatedAsset={handleSelectRelatedAsset}
          onJumpBacklink={handleJumpBacklink}
          onUnbindBacklink={handleUnbindBacklink}
        />
      )}

      {/* World Atlas Map Picker Dialog */}
      {mapDialogMounted && selected && (
        <Dialog
          open={atlasMapPickerOpen}
          modalType="modal"
          {...mapDialogMotion.dialog}
          onOpenChange={(_e, data) => {
            if (!data.open && !atlasActionBusy) setAtlasMapPickerOpen(false);
          }}
        >
          <DialogSurface {...mapDialogMotion.surface} data-testid="asset-select-atlas-map-dialog">
            <DialogBody>
              <DialogTitle>{t('assets.atlasSelectMapTitle')}</DialogTitle>
              <DialogContent className="asset-atlas-dialog-body">
                <Field label={t('assets.atlasSelectMapLabel')}>
                  <Select
                    value={selectedAtlasMapId}
                    disabled={atlasActionBusy}
                    data-testid="asset-atlas-map-select"
                    onChange={(e) => setSelectedAtlasMapId(e.target.value)}
                  >
                    {atlasMapOptions.map((m) => (
                      <option key={m.mapId} value={m.mapId}>
                        {m.title}
                      </option>
                    ))}
                  </Select>
                </Field>
              </DialogContent>
              <DialogActions>
                <Button
                  type="button"
                  appearance="secondary"
                  disabled={atlasActionBusy}
                  onClick={() => setAtlasMapPickerOpen(false)}
                >
                  {t('assets.atlasCancel')}
                </Button>
                <Button
                  type="button"
                  appearance={isSandboxShowcase ? 'secondary' : 'primary'}
                  disabled={atlasActionBusy || !selectedAtlasMapId || isSandboxShowcase}
                  disabledFocusable={isSandboxShowcase}
                  data-testid="asset-atlas-map-confirm-btn"
                  onClick={() => void executeAdoptAtlasBase(selectedAtlasMapId)}
                >
                  {t('assets.atlasSelectMapConfirm')}
                </Button>
              </DialogActions>
            </DialogBody>
          </DialogSurface>
        </Dialog>
      )}

      {/* World Atlas Landmark Picker Dialog */}
      {landmarkDialogMounted && selected && (
        <Dialog
          open={atlasLandmarkPickerOpen}
          modalType="modal"
          {...landmarkDialogMotion.dialog}
          onOpenChange={(_e, data) => {
            if (!data.open && !atlasActionBusy) setAtlasLandmarkPickerOpen(false);
          }}
        >
          <DialogSurface {...landmarkDialogMotion.surface} data-testid="asset-bind-landmark-dialog">
            <DialogBody>
              <DialogTitle>{t('assets.atlasBindLandmarkTitle')}</DialogTitle>
              <DialogContent className="asset-atlas-dialog-body">
                <Field label={t('assets.atlasBindLandmarkLabel')}>
                  <Select
                    value={selectedLandmarkId}
                    disabled={atlasActionBusy}
                    data-testid="asset-atlas-landmark-select"
                    onChange={(e) => setSelectedLandmarkId(e.target.value)}
                  >
                    <option value="">{t('assets.atlasBindLandmarkPlaceholder')}</option>
                    {atlasLandmarkOptions.map((opt) => (
                      <option key={opt.id} value={opt.id}>
                        {opt.label}
                      </option>
                    ))}
                  </Select>
                </Field>
              </DialogContent>
              <DialogActions>
                <Button
                  type="button"
                  appearance="secondary"
                  disabled={atlasActionBusy}
                  onClick={() => setAtlasLandmarkPickerOpen(false)}
                >
                  {t('assets.atlasCancel')}
                </Button>
                <Button
                  type="button"
                  appearance={isSandboxShowcase ? 'secondary' : 'primary'}
                  disabled={atlasActionBusy || !selectedLandmarkId || isSandboxShowcase}
                  disabledFocusable={isSandboxShowcase}
                  data-testid="asset-atlas-landmark-confirm-btn"
                  onClick={() => void handleConfirmBindLandmark()}
                >
                  {t('assets.atlasBindLandmarkConfirm')}
                </Button>
              </DialogActions>
            </DialogBody>
          </DialogSurface>
        </Dialog>
      )}
    </div>
  );
}
