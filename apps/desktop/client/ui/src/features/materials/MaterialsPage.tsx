/** Materials management page (project & global library lanes, batch import, provenance & preview). */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  LOCAL_VIDEO_MAX_FILE_BYTES,
  type CraftDistillSkipReason,
  type MaterialSummary,
} from '@closure/shared-contracts';
import {
  Badge,
  Button,
  FluentIcon,
  Input,
  Tab,
  TabList,
  Tooltip,
  useRestoreFocusTarget,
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
import { AnimatedMetric, ContentTransition, StaggerGroup } from '../../shared/components/motion';
import { DEFAULT_VIRTUAL_THRESHOLD, VirtualList } from '../../shared/components/VirtualList';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useConfirmStore } from '../../shared/store/confirmStore';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import { useToastStore } from '../../shared/store/toastStore';
import { stripFrontmatter } from '../../shared/utils/frontmatter';
import { renderMarkdown } from '../../shared/utils/markdown';
import { normalizePath } from '../../shared/utils/paths';
import { dispatchDeepCreativeHandoff } from '../../shared/utils/deepCreativeEntryBridge';
import { readFile } from '../../shared/api/filesystem';
import { presetHubApi } from '../../shared/api/presetHubApi';
import {
  MATERIALS_DOC_IMPORT_ACCEPT,
  MATERIALS_PROJECT_IMPORT_ACCEPT,
  copyMaterialPath,
  getMaterialDetail,
  hasPickImportFilesBridge,
  isLocalVideoFileName,
  pickMaterialImportFiles,
  readMaterialImportBuffers,
  revealInFolder,
} from '../../shared/api/materials';
import type { MaterialsImportBatchInput } from '../../shared/store/materialsSlice';
import { MaterialRow, mediumLabel } from './MaterialRow';
import { MaterialParserPanel } from './MaterialParserPanel';
import { useGlobalMaterialLibrary } from './useGlobalMaterialLibrary';
import { ImportSourcePicker } from './ImportSourcePicker';
import { OnlineImportDialog } from './OnlineImportDialog';
import { ProvenanceForm } from './ProvenanceForm';
import {
  MaterialMediaEvidenceSection,
  isMultimodalMaterialCandidate,
} from './MaterialMediaEvidenceSection';
import { materialDistillBadge } from '../craft/craftView';

const LOCAL_VIDEO_MAX_MB = Math.round(LOCAL_VIDEO_MAX_FILE_BYTES / (1024 * 1024));
const GLOBAL_PREVIEW_CHUNK_CHARS = 24_000;

interface GlobalPreviewState {
  materialId: string;
  name: string;
  absPath: string | null;
  content: string;
  totalChars: number;
  truncated: boolean;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
}

export const materialsDetailPaneStore = createDetailPaneStore({
  tabs: ['detail'] as const,
  defaultTab: 'detail',
  width: { default: 440, min: 320, max: 680 },
});

export function MaterialsPage() {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);
  const currentProject = useAppStore((s) => s.currentProject);
  const materialsScope = useAppStore((s) => s.materialsScope);
  const setMaterialsScope = useAppStore((s) => s.setMaterialsScope);
  const materialsList = useAppStore((s) => s.materialsList);
  const materialsListLoading = useAppStore((s) => s.materialsListLoading);
  const materialsListError = useAppStore((s) => s.materialsListError);
  const loadMaterialsList = useAppStore((s) => s.loadMaterialsList);
  const deleteMaterialById = useAppStore((s) => s.deleteMaterialById);
  const reingestMaterialById = useAppStore((s) => s.reingestMaterialById);
  const importMaterialFiles = useAppStore((s) => s.importMaterialFiles);
  const materialsImporting = useAppStore((s) => s.materialsImporting);
  const materialsImportProgress = useAppStore((s) => s.materialsImportProgress);
  const materialsImportFeedback = useAppStore((s) => s.materialsImportFeedback);
  const materialDetailId = useAppStore((s) => s.materialDetailId);
  const materialDetail = useAppStore((s) => s.materialDetail);
  const loadMaterialDetail = useAppStore((s) => s.loadMaterialDetail);
  const clearMaterialDetail = useAppStore((s) => s.clearMaterialDetail);
  const openFile = useAppStore((s) => s.openFile);
  // E10.2b W5 蒸馏联动：台账/进度（徽章源）+ 入队 + N 卡跳转（手艺页该材料过滤）。
  const craftDistillLedgers = useAppStore((s) => s.craftDistillLedgers);
  const craftDistillProgress = useAppStore((s) => s.craftDistillProgress);
  const loadCraftDistillLedgers = useAppStore((s) => s.loadCraftDistillLedgers);
  const runCraftDistill = useAppStore((s) => s.runCraftDistill);
  const openCraftForMaterial = useAppStore((s) => s.openCraftForMaterial);
  const requestDeconMaterialPrefill = useAppStore((s) => s.requestDeconMaterialPrefill);
  const setActivePage = useAppStore((s) => s.setActivePage);
  const openSettingsSection = useAppStore((s) => s.openSettingsSection);

  // The existing dialog can target the global library even from the project lane.
  const [onlineImportOpen, setOnlineImportOpen] = useState(false);
  const library = useGlobalMaterialLibrary(t, onlineImportOpen);
  const globalWritesBlocked = materialsScope === 'global' && !library.ready;
  const refreshMaterials = () => {
    void loadMaterialsList(true);
    void library.refresh();
  };
  const showToast = useToastStore((s) => s.showToast);
  const [dragOver, setDragOver] = useState(false);
  const [actionBusyId, setActionBusyId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [globalPreview, setGlobalPreview] = useState<GlobalPreviewState | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const listBodyRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(false);
  const deletingRef = useRef(false);
  const pickingRef = useRef(false);
  const previewRequestRef = useRef(0);
  const globalWritesBlockedRef = useRef(globalWritesBlocked);
  globalWritesBlockedRef.current = globalWritesBlocked;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    previewRequestRef.current += 1;
    setGlobalPreview(null);
  }, [materialsScope, currentProject?.path]);

  // 初装/项目切换装载（去重归 slice loadedFor；打开 force 补偿归 App visibility 接线）。
  useEffect(() => {
    void loadMaterialsList(false);
    // E10.2b：蒸馏台账装载（徽章源——craft 侧事件/打开补偿刷新，此处只管首装）。
    void loadCraftDistillLedgers(false);
  }, [loadMaterialsList, loadCraftDistillLedgers, currentProject?.path, currentProject?.projectId]);

  const importTargetUnchanged = (
    expectedScope: 'project' | 'global',
    expectedProjectId: string | null,
  ) => {
    const latest = useAppStore.getState();
    return (
      mountedRef.current &&
      !globalWritesBlockedRef.current &&
      latest.materialsScope === expectedScope &&
      (expectedScope !== 'project' ||
        (latest.currentProject?.projectId ?? null) === expectedProjectId)
    );
  };

  /** 批量导入（原生 TransientFileGrant / 拖拽 buffers 共用）：失败 throw 或 ok:false 均 toast。 */
  const runImport = async (batch: MaterialsImportBatchInput, rawCount: number) => {
    if (globalWritesBlockedRef.current) return;
    const size = Array.isArray(batch)
      ? batch.length
      : (batch.absolutePaths?.length ?? 0) + (batch.buffers?.length ?? 0);
    if (size === 0) {
      if (rawCount > 0) showToast(t('materials.toast.pathUnavailable'), 'warning');
      return;
    }
    try {
      const result = await importMaterialFiles(batch);
      if (!result.ok)
        showToast(
          t('materials.import.failedTitle', { message: result.message ?? result.error }),
          'error',
        );
    } catch (err) {
      showToast(
        t('materials.import.failedTitle', {
          message: err instanceof Error ? err.message : String(err),
        }),
        'error',
      );
    }
  };

  const runBufferImport = async (files: readonly File[]) => {
    if (globalWritesBlockedRef.current || files.length === 0) return;
    const expectedScope = materialsScope;
    const expectedProjectId = currentProject?.projectId ?? null;
    const { buffers, unreadableCount } = await readMaterialImportBuffers(files, expectedScope);
    if (!importTargetUnchanged(expectedScope, expectedProjectId)) return;
    if (unreadableCount > 0) showToast(t('materials.toast.pathUnavailable'), 'warning');
    if (buffers.length > 0) await runImport({ buffers }, buffers.length);
  };

  const handleBrowseImport = async () => {
    if (globalWritesBlockedRef.current || pickingRef.current) return;
    if (!hasPickImportFilesBridge()) {
      fileInputRef.current?.click();
      return;
    }
    const expectedScope = materialsScope;
    const expectedProjectId = currentProject?.projectId ?? null;
    pickingRef.current = true;
    try {
      const picked = await pickMaterialImportFiles(expectedScope);
      if (!importTargetUnchanged(expectedScope, expectedProjectId) || picked.length === 0) return;
      const grantIds = picked
        .map((item) => item.grantId || item.filePath)
        .filter((id) => id.length > 0);
      await runImport({ absolutePaths: grantIds }, picked.length);
    } catch (err) {
      if (mountedRef.current)
        showToast(
          t('materials.import.failedTitle', {
            message: err instanceof Error ? err.message : String(err),
          }),
          'error',
        );
    } finally {
      pickingRef.current = false;
    }
  };

  /** D8 删除：全局确认框（本层确认，IPC 层不二次确认）→ 四清 → toast。 */
  const handleDelete = async (row: MaterialSummary) => {
    if (deletingRef.current) return;
    deletingRef.current = true;
    setActionBusyId(row.materialId);
    const original = useAppStore.getState();
    let invalidated = false;
    let dispatched = false;
    const unchanged = (state: ReturnType<typeof useAppStore.getState>) => {
      if (
        state.currentProject?.path !== original.currentProject?.path ||
        state.currentProject?.projectId !== original.currentProject?.projectId ||
        state.materialsScope !== original.materialsScope
      )
        return false;
      // Before admission, even an A→B→A change invalidates the displayed confirmation.
      // After admission, removal of this row is the expected successful store update.
      if (dispatched) return true;
      const current = state.materialsList.find((item) => item.materialId === row.materialId);
      return (
        current?.scope === row.scope &&
        current.projectId === row.projectId &&
        current.sourcePath === row.sourcePath &&
        current.status === row.status &&
        current.name === row.name
      );
    };
    const unsubscribe = useAppStore.subscribe((state) => {
      if (!unchanged(state)) invalidated = true;
    });
    const current = () => mountedRef.current && !invalidated && unchanged(useAppStore.getState());
    try {
      if (!current()) return;
      const pending = row.status === 'delete-pending';
      const confirmed = await useConfirmStore.getState().requestConfirm({
        title: t(
          pending ? 'materials.action.deleteAgainTitle' : 'materials.action.deleteConfirmTitle',
        ),
        message: t(
          pending ? 'materials.action.deleteAgainMessage' : 'materials.action.deleteConfirmMessage',
          { name: row.name, path: row.sourcePath },
        ),
        confirmLabel: t(
          pending ? 'materials.action.deleteAgain' : 'materials.action.deleteConfirmLabel',
        ),
        variant: 'danger',
        preserveLineBreaks: pending,
      });
      if (!confirmed || !current()) return;
      // A new explicit confirmation admits a fresh request; automatic compensation
      // continues to use the original captured proof in the existing main process.
      dispatched = true;
      const result = await deleteMaterialById(row.materialId);
      if (!current()) return;
      if (result.ok) {
        if (result.removedSourceFile === true && result.removedDerivedFile === true) {
          showToast(t('materials.toast.deleted', { name: row.name }), 'success');
        } else {
          showToast(t('materials.toast.deletePending', { name: row.name }), 'warning');
        }
      } else {
        showToast(
          t('materials.toast.deleteFailed', { message: result.message ?? result.error }),
          'error',
        );
      }
    } catch (err) {
      if (current())
        showToast(
          t('materials.toast.deleteFailed', {
            message: err instanceof Error ? err.message : String(err),
          }),
          'error',
        );
    } finally {
      unsubscribe();
      deletingRef.current = false;
      if (mountedRef.current)
        setActionBusyId((previous) => (previous === row.materialId ? null : previous));
    }
  };

  const handleReingest = async (row: MaterialSummary) => {
    setActionBusyId(row.materialId);
    try {
      const result = await reingestMaterialById(row.materialId);
      if (result.ok) {
        showToast(t('materials.toast.reingested', { name: row.name }), 'success');
      } else {
        showToast(
          t('materials.toast.reingestFailed', { message: result.message ?? result.error }),
          'error',
        );
      }
    } catch (err) {
      showToast(
        t('materials.toast.reingestFailed', {
          message: err instanceof Error ? err.message : String(err),
        }),
        'error',
      );
    } finally {
      setActionBusyId(null);
    }
  };

  /** 打开全局派生 .md 应用内只读预览（右栏 DetailPane）。 */
  const openGlobalPreview = async (row: MaterialSummary) => {
    clearMaterialDetail();
    const reqId = ++previewRequestRef.current;
    setGlobalPreview({
      materialId: row.materialId,
      name: row.name,
      absPath: null,
      content: '',
      totalChars: 0,
      truncated: false,
      loading: true,
      loadingMore: false,
      error: null,
    });
    const [previewRes, detailRes] = await Promise.all([
      presetHubApi.readGlobalMaterialPreview({
        materialId: row.materialId,
        maxChars: GLOBAL_PREVIEW_CHUNK_CHARS,
        offsetChars: 0,
      }),
      getMaterialDetail(row.materialId).catch(() => null),
    ]);
    if (!mountedRef.current || previewRequestRef.current !== reqId) return;
    const absPath = detailRes?.derivedAbsPath ?? null;
    if (!previewRes.found) {
      setGlobalPreview({
        materialId: row.materialId,
        name: row.name,
        absPath,
        content: '',
        totalChars: 0,
        truncated: false,
        loading: false,
        loadingMore: false,
        error: previewRes.error ?? t('materials.toast.openDerivedFailed'),
      });
      return;
    }
    const initialContent = previewRes.content ?? '';
    setGlobalPreview({
      materialId: row.materialId,
      name: previewRes.name || row.name,
      absPath,
      content: initialContent,
      totalChars: previewRes.totalChars ?? initialContent.length,
      truncated: Boolean(previewRes.truncated),
      loading: false,
      loadingMore: false,
      error: null,
    });
  };

  const loadMoreGlobalPreview = async () => {
    if (!globalPreview || globalPreview.loadingMore || !globalPreview.truncated) return;
    const targetId = globalPreview.materialId;
    const nextOffset = globalPreview.content.length;
    const reqId = previewRequestRef.current;
    setGlobalPreview((prev) =>
      prev && prev.materialId === targetId ? { ...prev, loadingMore: true } : prev,
    );
    const res = await presetHubApi.readGlobalMaterialPreview({
      materialId: targetId,
      maxChars: GLOBAL_PREVIEW_CHUNK_CHARS,
      offsetChars: nextOffset,
    });
    if (!mountedRef.current || previewRequestRef.current !== reqId) return;
    if (!res.found) {
      showToast(t('materials.preview.loadMoreFailed', { message: res.error ?? '' }), 'error');
      setGlobalPreview((prev) =>
        prev && prev.materialId === targetId ? { ...prev, loadingMore: false } : prev,
      );
      return;
    }
    const chunk = res.content ?? '';
    setGlobalPreview((prev) => {
      if (!prev || prev.materialId !== targetId) return prev;
      const merged = prev.content + chunk;
      return {
        ...prev,
        content: merged,
        totalChars: res.totalChars ?? merged.length,
        truncated: Boolean(res.truncated),
        loadingMore: false,
      };
    });
  };

  /** 打开派生 .md（校对入口）：项目车道进应用内 tab；全局车道优先应用内只读 Markdown 预览，缺桥时回退复制路径。 */
  const handleOpenDerived = async (row: MaterialSummary) => {
    if (
      (materialsScope === 'global' || row.scope === 'global') &&
      presetHubApi.isGlobalMaterialPreviewAvailable()
    ) {
      await openGlobalPreview(row);
      return;
    }
    const originProjectPath = currentProject?.path ?? null;
    const isCurrentContext = () =>
      mountedRef.current &&
      sameProjectPath(useAppStore.getState().currentProject?.path ?? null, originProjectPath);
    let detail;
    try {
      detail = await getMaterialDetail(row.materialId);
    } catch {
      detail = null;
    }
    if (!isCurrentContext()) return;
    const abs = detail?.derivedAbsPath ?? null;
    if (abs === null) {
      showToast(t('materials.toast.derivedMissing'), 'warning');
      return;
    }
    if (materialsScope === 'project' && currentProject !== null) {
      try {
        const content = await readFile(abs);
        if (!isCurrentContext()) return;
        // 读失败不开空 tab（mirror SettingDocsList CR P13——空内容一保存即截断有内容 md）。
        if (content === null) {
          showToast(t('materials.toast.derivedMissing'), 'warning');
          return;
        }
        const normalized = normalizePath(abs);
        openFile(normalized, normalized.split('/').pop() ?? `${row.name}.md`, content);
      } catch {
        if (isCurrentContext()) showToast(t('materials.toast.openDerivedFailed'), 'error');
      }
      return;
    }
    const copied = await copyMaterialPath(abs);
    if (!isCurrentContext()) return;
    if (copied) {
      showToast(t('materials.toast.pathCopied', { path: abs }), 'info');
    } else {
      showToast(t('materials.toast.openDerivedFailed'), 'error');
    }
  };

  /** reveal：项目车道 showItemInFolder；全局车道（路径闸外）clipboard 兜底。 */
  const handleReveal = async (row: MaterialSummary) => {
    let detail;
    try {
      detail = await getMaterialDetail(row.materialId);
    } catch {
      detail = null;
    }
    const abs = detail?.sourceAbsPath ?? detail?.derivedAbsPath ?? null;
    if (abs === null) {
      showToast(t('materials.toast.derivedMissing'), 'warning');
      return;
    }
    if (materialsScope === 'project' && currentProject !== null) {
      revealInFolder(abs);
      return;
    }
    const copied = await copyMaterialPath(abs);
    if (copied) showToast(t('materials.toast.pathCopied', { path: abs }), 'info');
  };

  const handleToggleProvenance = (row: MaterialSummary) => {
    if (materialDetailId === row.materialId) {
      clearMaterialDetail();
    } else {
      previewRequestRef.current += 1;
      setGlobalPreview(null);
      void loadMaterialDetail(row.materialId, false);
    }
  };

  /** E10.2b：蒸馏入队（单材料——批量走手艺页/后续入口；跳过原因逐份 toast，模式 A 分文案）。 */
  const handleDistill = async (row: MaterialSummary) => {
    try {
      const result = await runCraftDistill([row.materialId]);
      if (!result.ok) {
        showToast(
          t('craft.distill.failedToast', { message: result.message ?? result.error }),
          'error',
        );
        return;
      }
      if (result.queued.includes(row.materialId)) {
        showToast(t('craft.distill.queuedToast'), 'success');
        return;
      }
      const skipped = result.skipped.find((s) => s.materialId === row.materialId);
      if (skipped !== undefined) {
        showToast(t(`craft.distill.skip.${skipped.reason as CraftDistillSkipReason}`), 'warning');
      }
    } catch (err) {
      showToast(
        t('craft.distill.failedToast', {
          message: err instanceof Error ? err.message : String(err),
        }),
        'error',
      );
    }
  };

  /** E10.2b：N 卡跳转——手艺页该材料过滤（队列 tab + materialFilter，craftSlice.openCraftForMaterial）。 */
  const handleOpenCraft = (row: MaterialSummary) => {
    openCraftForMaterial(row.materialId);
    setActivePage('craft');
  };

  /**
   * F8：材料 → 拆书 预填（deconSlice.requestDeconMaterialPrefill——transient 意图 + 开向导），
   * 页内切换到拆书页。普通「新建拆解」无意图起步归 setDeconWizardOpen 清意图语义。
   */
  const handleDecon = (row: MaterialSummary) => {
    requestDeconMaterialPrefill({
      materialId: row.materialId,
      scope: row.scope,
      projectId: row.scope === 'project' ? row.projectId : (currentProject?.projectId ?? null),
    });
    setActivePage('decon');
  };

  const handleDeepRead = (row: MaterialSummary) => {
    dispatchDeepCreativeHandoff({
      target: 'deep_read_dag',
      materialId: row.materialId,
      materialTitle: row.name,
      sourceLabel: t('materials.title'),
    });
  };

  const hasProject = currentProject !== null;
  const projectLaneDead = materialsScope === 'project' && !hasProject;
  // F8：在线导入是外部受控 Fluent Dialog——触发钮常驻（焦点返还目标），useRestoreFocusTarget 展开。
  const restoreFocusTargetProps = useRestoreFocusTarget();
  const detailPane = materialsDetailPaneStore.useState();
  const normalizedSearch = searchQuery.trim().toLowerCase();
  const filteredMaterials = useMemo(() => {
    if (!normalizedSearch) return materialsList;
    return materialsList.filter((row) => {
      const haystack = [
        row.name,
        row.format,
        row.medium,
        mediumLabel(row.medium, t),
        row.tier,
        row.author ?? '',
        row.sourcePath,
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(normalizedSearch);
    });
  }, [materialsList, normalizedSearch, t]);
  const globalPreviewHtml = useMemo(
    () => (globalPreview?.content ? renderMarkdown(stripFrontmatter(globalPreview.content)) : ''),
    [globalPreview?.content],
  );
  const selectedMaterial = useMemo(
    () =>
      materialDetailId !== null
        ? (materialsList.find((m) => m.materialId === materialDetailId) ?? null)
        : null,
    [materialDetailId, materialsList],
  );
  const detailMatchesActive =
    materialDetail?.material.materialId === materialDetailId ? materialDetail.material : null;
  const activeDetailScope = selectedMaterial?.scope ?? detailMatchesActive?.scope ?? materialsScope;
  const activeDetailFormat = selectedMaterial?.format ?? detailMatchesActive?.format ?? null;
  const activeDetailName = selectedMaterial?.name ?? detailMatchesActive?.name ?? '';
  const activeDetailStatus = selectedMaterial?.status ?? detailMatchesActive?.status ?? 'ready';

  const renderMetricText = (key: string, metrics: Record<string, number>) => {
    const tokens: Record<string, string> = {};
    for (const k of Object.keys(metrics)) tokens[k] = `__M_${k}__`;
    const raw = t(key, tokens);
    const parts: Array<string | ReactNode> = [raw];
    for (const [k, val] of Object.entries(metrics)) {
      const marker = tokens[k];
      for (let i = 0; i < parts.length; i += 1) {
        const segment = parts[i];
        if (typeof segment !== 'string') continue;
        const idx = segment.indexOf(marker);
        if (idx < 0) continue;
        parts.splice(
          i,
          1,
          segment.slice(0, idx),
          <AnimatedMetric key={`${k}-${i}`} value={val} format={{ useGrouping: false }} />,
          segment.slice(idx + marker.length),
        );
        break;
      }
    }
    return parts;
  };

  const renderMaterialItem = (row: MaterialSummary) => (
    <div role="listitem" key={row.materialId}>
      <MaterialRow
        row={row}
        expanded={
          materialDetailId === row.materialId || globalPreview?.materialId === row.materialId
        }
        busy={actionBusyId === row.materialId}
        writesDisabled={globalWritesBlocked}
        onToggleProvenance={() => handleToggleProvenance(row)}
        onReingest={() => {
          void handleReingest(row);
        }}
        onDelete={() => {
          void handleDelete(row);
        }}
        onOpenDerived={() => {
          void handleOpenDerived(row);
        }}
        onReveal={() => {
          void handleReveal(row);
        }}
        distill={materialDistillBadge(row.materialId, craftDistillLedgers, craftDistillProgress)}
        onDistill={() => {
          void handleDistill(row);
        }}
        onOpenCraft={() => handleOpenCraft(row)}
        onDecon={() => handleDecon(row)}
        onDeepRead={() => handleDeepRead(row)}
      />
    </div>
  );

  const listStateKey = projectLaneDead
    ? 'no-project'
    : materialsListLoading && materialsList.length === 0
      ? 'loading'
      : materialsListError !== null && materialsList.length === 0
        ? 'error'
        : materialsList.length === 0
          ? 'empty'
          : filteredMaterials.length === 0
            ? 'filtered'
            : 'ready';

  return (
    <div className="materials-page-host closure-detail-host" data-materials-scope={materialsScope}>
      <PanelShell as="div" surface="chrome" className="materials-page materials-page--shell">
        <PanelHeader
          className="materials-header"
          title={t('materials.title')}
          count={projectLaneDead ? undefined : materialsList.length}
          extra={
            <>
              <Tooltip label={t('materials.action.importHint')} placement="bottom">
                <Button
                  type="button"
                  appearance={materialsList.length === 0 ? 'secondary' : 'primary'}
                  size="small"
                  icon={<FluentIcon name="upload" />}
                  aria-label={t('materials.action.import')}
                  disabled={globalWritesBlocked}
                  data-materials-import-btn="true"
                  onClick={() => {
                    void handleBrowseImport();
                  }}
                >
                  {t('materials.action.import')}
                </Button>
              </Tooltip>
              <Button
                type="button"
                appearance="subtle"
                size="small"
                aria-label={t('materials.parser.settings')}
                onClick={() => openSettingsSection('research', 'doc-parser')}
              >
                {t('materials.parser.settings')}
              </Button>
              <Tooltip label={t('materials.action.refresh')} placement="bottom">
                <Button
                  type="button"
                  appearance="subtle"
                  size="small"
                  icon={<FluentIcon name="refresh" />}
                  className="materials-iconbtn"
                  aria-label={t('materials.action.refresh')}
                  data-materials-refresh="true"
                  disabled={library.busy}
                  onClick={refreshMaterials}
                />
              </Tooltip>
            </>
          }
        />

        <PanelToolbar className="materials-toolbar materials-toolbar--bar">
          <TabList
            size="small"
            className="materials-scopetabs"
            selectedValue={materialsScope}
            onTabSelect={(_, data) => setMaterialsScope(data.value as 'project' | 'global')}
          >
            <Tab
              value="project"
              className={`materials-scopetab${materialsScope === 'project' ? ' is-active' : ''}`}
              disabled={!hasProject}
              data-materials-scope-tab="project"
            >
              {t('materials.scope.project')}
            </Tab>
            <Tab
              value="global"
              className={`materials-scopetab${materialsScope === 'global' ? ' is-active' : ''}`}
              data-materials-scope-tab="global"
            >
              {t('materials.scope.global')}
            </Tab>
          </TabList>
          <span className="materials-toolbar-spacer" />
          <Input
            size="small"
            className="materials-search-input"
            contentBefore={<FluentIcon name="search" />}
            placeholder={t('materials.list.searchPlaceholder')}
            aria-label={t('materials.list.searchPlaceholder')}
            value={searchQuery}
            onChange={(_e, data) => setSearchQuery(data.value)}
            data-materials-search="true"
          />
          {searchQuery.trim().length > 0 && (
            <Button
              type="button"
              size="small"
              appearance="subtle"
              onClick={() => setSearchQuery('')}
              data-materials-search-clear="true"
            >
              {t('materials.list.clearSearch')}
            </Button>
          )}
        </PanelToolbar>

        <div className="materials-master-detail">
          <div className="materials-main-col">
            {/* E10.4 W4：在线导入弹窗（URL 直贴 / 关键词搜索；导入后经既有 material:changed
                事件面刷新 + 弹窗内终局 belt 重拉）。 */}
            {onlineImportOpen && (
              <OnlineImportDialog
                globalWritesDisabled={!library.ready}
                onClose={() => setOnlineImportOpen(false)}
              />
            )}

            {materialsScope === 'global' && (
              <ContentTransition transitionKey="global-banner">
                <section
                  className="materials-state"
                  ref={library.regionRef}
                  tabIndex={-1}
                  aria-label={t('materials.library.title')}
                  aria-busy={library.busy}
                >
                  {library.loading && (
                    <PanelLoading rows={1} label={t('materials.library.loading')} />
                  )}
                  {library.error !== null && (
                    <PanelError title={t('materials.library.failed', { message: library.error })} />
                  )}
                  {library.status?.state === 'recovery-required' && (
                    <PanelError
                      title={t('materials.library.recovery', { message: library.status.message })}
                    />
                  )}
                  {(library.status?.state === 'initializable' || library.busy) && (
                    <>
                      <p>{t('materials.library.unavailable')}</p>
                      <Button
                        appearance="primary"
                        disabled={library.busy || library.loading}
                        disabledFocusable={library.busy}
                        onClick={() => {
                          void library.initialize();
                        }}
                      >
                        {t(library.busy ? 'materials.library.busy' : 'materials.library.enable')}
                      </Button>
                    </>
                  )}
                  {library.ready && <p role="status">{t('materials.library.ready')}</p>}
                </section>
              </ContentTransition>
            )}

            <div
              className={`materials-dropzone${dragOver ? ' is-active' : ''}`}
              data-materials-dropzone="true"
              onDragOver={(e) => {
                e.preventDefault();
                setDragOver(true);
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragOver(false);
                void runBufferImport(Array.from(e.dataTransfer.files));
              }}
              aria-disabled={globalWritesBlocked}
              onClick={() => {
                void handleBrowseImport();
              }}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  void handleBrowseImport();
                }
              }}
            >
              <FluentIcon name="upload" className="materials-dropzone-icon" />
              <span className="materials-dropzone-label">
                {dragOver
                  ? t('materials.import.dropzoneActive')
                  : materialsScope === 'global'
                    ? t('materials.import.dropzoneGlobal')
                    : t('materials.import.dropzone', { videoMaxMb: LOCAL_VIDEO_MAX_MB })}
              </span>
              {/* F8：组内按钮键盘事件不冒泡进 dropzone，避免双开文件选择。 */}
              <span
                className="materials-dropzone-actions"
                onKeyDown={(e) => {
                  e.stopPropagation();
                }}
              >
                <Button
                  type="button"
                  appearance="secondary"
                  size="small"
                  className="materials-browsebtn"
                  disabled={globalWritesBlocked}
                  onClick={(e) => {
                    e.stopPropagation();
                    void handleBrowseImport();
                  }}
                >
                  {t('materials.import.browse')}
                </Button>
                <Button
                  type="button"
                  appearance="secondary"
                  size="small"
                  icon={<FluentIcon name="cloud" />}
                  {...restoreFocusTargetProps}
                  data-materials-online-import="true"
                  disabled={globalWritesBlocked}
                  onClick={(e) => {
                    e.stopPropagation();
                    setOnlineImportOpen(true);
                  }}
                >
                  {t('materials.online.open')}
                </Button>
              </span>
              <input
                ref={fileInputRef}
                type="file"
                disabled={globalWritesBlocked}
                multiple
                accept={
                  materialsScope === 'global'
                    ? MATERIALS_DOC_IMPORT_ACCEPT
                    : MATERIALS_PROJECT_IMPORT_ACCEPT
                }
                className="materials-fileinput"
                aria-hidden="true"
                tabIndex={-1}
                onChange={(e) => {
                  const files = Array.from(e.target.files ?? []);
                  e.target.value = '';
                  void runBufferImport(files);
                }}
              />
            </div>

            {/* 导入进度 + 三档拒收回报（反馈区呈现最近一次成功导入）+ 来源引导（C9——导入刚
                完成就地选来源可跳过，落库走 update-provenance；ImportSourcePicker 内自判空）。 */}
            {(materialsImporting || materialsImportFeedback !== null) && (
              <div className="materials-importfeedback" data-materials-import-feedback="true">
                {materialsImporting && materialsImportProgress !== null && (
                  <div
                    className="materials-importprogress"
                    data-import-progress={`${materialsImportProgress.done}/${materialsImportProgress.total}`}
                  >
                    <div
                      className="materials-importprogress-bar"
                      style={{
                        width: `${materialsImportProgress.total === 0 ? 0 : Math.round((materialsImportProgress.done / materialsImportProgress.total) * 100)}%`,
                      }}
                    />
                    <span className="materials-importprogress-text">
                      {renderMetricText('materials.import.progress', {
                        done: materialsImportProgress.done,
                        total: materialsImportProgress.total,
                      })}
                    </span>
                  </div>
                )}
                {materialsImportFeedback !== null && (
                  <div className="materials-importsummary">
                    <span className="materials-importsummary-item">
                      {renderMetricText('materials.import.summary', {
                        count: materialsImportFeedback.imported.length,
                      })}
                    </span>
                    {materialsImportFeedback.rejected.length > 0 && (
                      <span className="materials-importsummary-item materials-importsummary-item--warn">
                        {renderMetricText('materials.import.rejectedSummary', {
                          count: materialsImportFeedback.rejected.length,
                        })}
                      </span>
                    )}
                    {materialsImportFeedback.failed.length > 0 && (
                      <span className="materials-importsummary-item materials-importsummary-item--warn">
                        {renderMetricText('materials.import.failedSummary', {
                          count: materialsImportFeedback.failed.length,
                        })}
                      </span>
                    )}
                    {materialsImportFeedback.rejected.length > 0 && (
                      <ul className="materials-importlist" data-rejected-list="true">
                        {materialsImportFeedback.rejected.map((r, idx) => {
                          const isVideo = isLocalVideoFileName(r.name);
                          const reasonText =
                            r.kind === 'too-large' && isVideo && materialsScope === 'project'
                              ? t('materials.import.rejectedKind.too-large-video', {
                                  maxMb: LOCAL_VIDEO_MAX_MB,
                                })
                              : r.kind === 'unsupported-format' &&
                                  isVideo &&
                                  materialsScope === 'global'
                                ? t('materials.import.rejectedKind.video-project-only')
                                : t(`materials.import.rejectedKind.${r.kind}`);
                          return (
                            // CR-027：key 加 idx——同名同类拒收项 React key 冲突。
                            <li key={`rej-${idx}-${r.name}-${r.kind}`}>
                              {r.name}
                              {t('materials.import.entrySeparator')}
                              {reasonText}
                            </li>
                          );
                        })}
                      </ul>
                    )}
                    {materialsImportFeedback.failed.length > 0 && (
                      <ul className="materials-importlist" data-failed-list="true">
                        {materialsImportFeedback.failed.map((f, idx) => (
                          <li key={`fail-${idx}-${f.name}-${f.relPath}`}>
                            {f.name}
                            {t('materials.import.entrySeparator')}
                            {f.reason}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
                {materialsImportFeedback !== null && (
                  <ImportSourcePicker items={materialsImportFeedback.imported} />
                )}
              </div>
            )}

            <PanelBody
              ref={listBodyRef}
              flush
              fadeEdges={false}
              className="materials-listwrap"
              stateKey={`${materialsScope}:${listStateKey}`}
            >
              {/* W7b：三态改用共享 PanelEmpty / PanelLoading / PanelError（data-materials-empty 锚保留）。
                  星芒只给「真正的空库」；未开项目是提示态，不加装饰。 */}
              {materialsListError !== null && !projectLaneDead && (
                <PanelError
                  className="materials-state"
                  data-materials-empty="error"
                  title={t('materials.list.error', { message: materialsListError })}
                  onRetry={refreshMaterials}
                  retryLabel={t('materials.list.retry')}
                />
              )}
              {projectLaneDead ? (
                <PanelEmpty
                  className="materials-state"
                  data-materials-empty="no-project"
                  iconName="folder"
                  decorated={false}
                  title={t('materials.scope.projectDisabledHint')}
                />
              ) : materialsListLoading && materialsList.length === 0 ? (
                <PanelLoading
                  className="materials-state"
                  data-materials-empty="loading"
                  rows={4}
                  label={t('materials.list.loading')}
                />
              ) : materialsListError !== null &&
                materialsList.length === 0 ? null : materialsList.length === 0 ? (
                <PanelEmpty
                  className="materials-state"
                  data-materials-empty="empty"
                  size="default"
                  iconName="library"
                  title={t('materials.list.empty')}
                  description={t('materials.list.emptyGuide')}
                  primaryAction={{
                    label: t('materials.list.emptyBrowse'),
                    icon: <FluentIcon name="upload" />,
                    disabled: globalWritesBlocked,
                    onClick: () => {
                      void handleBrowseImport();
                    },
                  }}
                  secondaryAction={{
                    label: t('materials.online.open'),
                    icon: <FluentIcon name="cloud" />,
                    disabled: globalWritesBlocked,
                    onClick: () => {
                      if (!globalWritesBlocked) setOnlineImportOpen(true);
                    },
                  }}
                />
              ) : filteredMaterials.length === 0 ? (
                <PanelEmpty
                  className="materials-state"
                  data-materials-empty="filtered"
                  iconName="search"
                  decorated={false}
                  title={t('materials.list.searchEmpty')}
                />
              ) : (
                <div className="materials-list" role="list">
                  <div className="materials-row materials-row--head" aria-hidden="true">
                    <div className="materials-cell materials-cell--name">
                      {t('materials.list.name')}
                    </div>
                    <div className="materials-cell materials-cell--medium">
                      {t('materials.list.medium')}
                    </div>
                    <div className="materials-cell materials-cell--quality">
                      {t('materials.list.quality')}
                    </div>
                    <div className="materials-cell materials-cell--chapters">
                      {t('materials.list.chapters')}
                    </div>
                    <div className="materials-cell materials-cell--chars">
                      {t('materials.list.chars')}
                    </div>
                    <div className="materials-cell materials-cell--time">
                      {t('materials.list.time')}
                    </div>
                    <div className="materials-cell materials-cell--actions" />
                  </div>
                  {filteredMaterials.length >= DEFAULT_VIRTUAL_THRESHOLD ? (
                    <VirtualList
                      as="none"
                      items={filteredMaterials}
                      scrollElementRef={listBodyRef}
                      estimateSize={52}
                      overscan={8}
                      threshold={DEFAULT_VIRTUAL_THRESHOLD}
                      getItemKey={(row) => row.materialId}
                      renderItem={(row) => renderMaterialItem(row)}
                    />
                  ) : (
                    <StaggerGroup distance={4}>
                      {filteredMaterials.map(renderMaterialItem)}
                    </StaggerGroup>
                  )}
                </div>
              )}
            </PanelBody>
          </div>
        </div>
      </PanelShell>

      {materialDetailId !== null ? (
        <DetailPane
          open
          onClose={clearMaterialDetail}
          label={t('materials.detail.label')}
          closeLabel={t('materials.detail.close')}
          resizeLabel={t('materials.detail.resize')}
          width={detailPane.width}
          onResize={materialsDetailPaneStore.resizeBy}
          title={t('materials.provenance.title')}
          data-materials-detail-pane={materialDetailId}
        >
          <ProvenanceForm
            key={materialDetailId}
            materialId={materialDetailId}
            writesDisabled={activeDetailScope === 'global' && !library.ready}
          />
          {materialDetail?.material.materialId === materialDetailId &&
            selectedMaterial !== null &&
            isMultimodalMaterialCandidate(selectedMaterial, materialDetail) && (
              <MaterialMediaEvidenceSection
                key={`media:${materialDetailId}`}
                detail={materialDetail}
                reingestDisabled={
                  globalWritesBlocked ||
                  actionBusyId === materialDetailId ||
                  activeDetailStatus === 'delete-pending'
                }
                onRevealSource={() => {
                  void handleReveal(selectedMaterial);
                }}
                onOpenDerived={() => {
                  void handleOpenDerived(selectedMaterial);
                }}
                onReingest={() => {
                  void handleReingest(selectedMaterial);
                }}
                t={t}
              />
            )}
          {activeDetailFormat === 'pdf' &&
            (activeDetailScope === 'global' || currentProject !== null) && (
              <MaterialParserPanel
                key={`parser:${activeDetailScope}:${currentProject?.path ?? ''}:${materialDetailId}`}
                target={
                  activeDetailScope === 'global'
                    ? { scope: 'global', materialId: materialDetailId }
                    : {
                        scope: 'project',
                        projectPath: currentProject!.path,
                        materialId: materialDetailId,
                      }
                }
                materialName={activeDetailName}
                writesDisabled={globalWritesBlocked || activeDetailStatus === 'delete-pending'}
                onOpenSettings={() => openSettingsSection('research', 'doc-parser')}
                t={t}
              />
            )}
        </DetailPane>
      ) : globalPreview !== null ? (
        <DetailPane
          open
          onClose={() => {
            previewRequestRef.current += 1;
            setGlobalPreview(null);
          }}
          label={t('materials.preview.paneLabel')}
          closeLabel={t('materials.detail.close')}
          resizeLabel={t('materials.detail.resize')}
          width={detailPane.width}
          onResize={materialsDetailPaneStore.resizeBy}
          title={globalPreview.name}
          data-materials-global-preview={globalPreview.materialId}
        >
          <div className="materials-preview-pane">
            <div className="materials-preview-head">
              <Badge appearance="tint" color="informative">
                {t('materials.preview.readOnlyBadge')}
              </Badge>
              {!globalPreview.loading && globalPreview.error === null && (
                <span className="materials-preview-meta">
                  {t('materials.preview.charsInfo', {
                    shown: globalPreview.content.length,
                    total: globalPreview.totalChars,
                  })}
                </span>
              )}
              <span className="materials-toolbar-spacer" />
              {globalPreview.absPath !== null && (
                <Button
                  type="button"
                  size="small"
                  appearance="subtle"
                  onClick={() => {
                    void copyMaterialPath(globalPreview.absPath!).then((copied) => {
                      if (copied) {
                        showToast(
                          t('materials.toast.pathCopied', { path: globalPreview.absPath! }),
                          'info',
                        );
                      }
                    });
                  }}
                  data-materials-preview-copy="true"
                >
                  {t('materials.preview.copyPath')}
                </Button>
              )}
            </div>
            {globalPreview.loading ? (
              <PanelLoading rows={4} label={t('materials.preview.loading')} />
            ) : globalPreview.error !== null ? (
              <PanelError
                title={t('materials.preview.error', { message: globalPreview.error })}
                onRetry={() => {
                  const target = materialsList.find(
                    (m) => m.materialId === globalPreview.materialId,
                  );
                  if (target) void openGlobalPreview(target);
                }}
                retryLabel={t('materials.list.retry')}
              />
            ) : (
              <>
                <div
                  className="materials-preview-md agent-msg-md"
                  data-materials-preview-content="true"
                  dangerouslySetInnerHTML={{ __html: globalPreviewHtml }}
                />
                {globalPreview.truncated && (
                  <div className="materials-preview-foot">
                    <span className="materials-preview-meta">
                      {t('materials.preview.truncatedHint', {
                        shown: globalPreview.content.length,
                        total: globalPreview.totalChars,
                      })}
                    </span>
                    <Button
                      type="button"
                      size="small"
                      appearance="secondary"
                      disabled={globalPreview.loadingMore}
                      onClick={() => {
                        void loadMoreGlobalPreview();
                      }}
                      data-materials-preview-more="true"
                    >
                      {t(
                        globalPreview.loadingMore
                          ? 'materials.preview.loadingMore'
                          : 'materials.preview.loadMore',
                      )}
                    </Button>
                  </div>
                )}
              </>
            )}
          </div>
        </DetailPane>
      ) : null}
    </div>
  );
}
