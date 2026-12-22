import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import {
  patchTavernBindingForTrack,
  resolveTavernBindingForTrack,
  type EnhancedPolicyTrack,
  type TavernAssetSummary,
  type TavernOverlapAssessment,
  type TavernPluginTier,
  type TavernTrackConfig,
} from '@closure/shared-contracts';
import { tavernMutateAsset } from '../../shared/api/tavernCompatApi';
import {
  Badge,
  Button,
  DangerButton,
  FluentIcon,
  InfoLabel,
  Switch,
  Tooltip,
} from '../../shared/components/fluent';
import { InlineNotice, StatusIndicator } from '../../shared/components/feedback';
import { EmptyState, requestConfirm, showAppToast } from '../../shared/components/shells';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useTavernCompatStore } from '../../shared/store/tavernCompatStore';
import { createDefaultTavernBinding, TAVERN_DISCLAIMER_VERSION } from './tavernCompatConstants';
import { sanitizeProjectBindingForR18Policy } from './tavernBindingOverrides';
import { getTavernErrorMessage, getTavernPluginTierLabel } from './tavernCompatI18n';
import { arrayMove, useTavernListDragReorder } from './useTavernListDragReorder';
import { TavernDisclaimerDialog } from './TavernDisclaimerDialog';
import { TavernOverlapWarningDialog } from './TavernOverlapWarningDialog';
import { TavernAllowlistSection } from './TavernAllowlistSection';
import { TavernRegexSection } from './TavernRegexSection';

export interface TavernScriptsAndRegexTabProps {
  scope?: 'global' | 'project';
  projectPath: string | null;
  track?: EnhancedPolicyTrack;
  isSandboxShowcase: boolean;
  activePresetId: string | null;
  onOpenSandboxPanel: (scriptId: string) => void;
  onDirtyChange?: (dirty: boolean) => void;
}

interface PendingScriptImport {
  rawJson: string;
  originalFilename: string;
  assessment: TavernOverlapAssessment | null;
  step: 'overlap' | 'disclaimer';
}

function tierBadgeProps(tier: TavernPluginTier): {
  appearance: 'tint' | 'outline';
  color: 'success' | 'brand' | 'subtle' | 'warning';
} {
  switch (tier) {
    case 'class1_transport':
      return { appearance: 'tint', color: 'success' };
    case 'class2_prompt_rewrite':
      return { appearance: 'tint', color: 'brand' };
    case 'class4_native_overlap':
      return { appearance: 'outline', color: 'warning' };
    default:
      return { appearance: 'tint', color: 'subtle' };
  }
}

export function TavernScriptsAndRegexTab({
  scope,
  projectPath,
  track = 'all_ages',
  isSandboxShowcase,
  activePresetId,
  onOpenSandboxPanel,
  onDirtyChange,
}: TavernScriptsAndRegexTabProps) {
  const locale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const { t } = useI18n(locale);

  const scripts = useTavernCompatStore((s) => s.scripts);
  const globalBinding = useTavernCompatStore((s) => s.globalBinding);
  const projectBinding = useTavernCompatStore((s) => s.projectBinding);
  const allowlistEntries = useTavernCompatStore((s) => s.allowlistEntries);
  const faultByScriptId = useTavernCompatStore((s) => s.faultByScriptId);
  const loadOverview = useTavernCompatStore((s) => s.loadOverview);
  const loadAllowlist = useTavernCompatStore((s) => s.loadAllowlist);
  const saveGlobalBinding = useTavernCompatStore((s) => s.saveGlobalBinding);
  const saveProjectBinding = useTavernCompatStore((s) => s.saveProjectBinding);

  const [pendingImport, setPendingImport] = useState<PendingScriptImport | null>(null);
  const [busy, setBusy] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const effectiveScope: 'global' | 'project' = projectPath ? (scope ?? 'project') : 'global';
  const activeRawBinding = effectiveScope === 'global' ? globalBinding : projectBinding;
  const effectiveBinding = useMemo(
    () => resolveTavernBindingForTrack(activeRawBinding, track),
    [activeRawBinding, track],
  );

  useEffect(() => {
    void loadAllowlist(projectPath);
  }, [loadAllowlist, projectPath]);

  const orderedScripts = useMemo<TavernAssetSummary[]>(() => {
    const orderIndex = new Map(effectiveBinding.enabledScriptIds.map((id, idx) => [id, idx]));
    return [...scripts].sort((a, b) => {
      const idxA = orderIndex.get(a.id);
      const idxB = orderIndex.get(b.id);
      if (idxA !== undefined && idxB !== undefined) return idxA - idxB;
      if (idxA !== undefined) return -1;
      if (idxB !== undefined) return 1;
      return a.name.localeCompare(b.name);
    });
  }, [effectiveBinding.enabledScriptIds, scripts]);

  const scriptNameById = useMemo(() => new Map(scripts.map((s) => [s.id, s.name])), [scripts]);

  const updateBinding = useCallback(
    async (patch: Partial<TavernTrackConfig>) => {
      if (isSandboxShowcase) return false;
      const store = useTavernCompatStore.getState();
      const latestRaw =
        (effectiveScope === 'global' ? store.globalBinding : store.projectBinding) ??
        createDefaultTavernBinding();
      const nextBinding = patchTavernBindingForTrack(latestRaw, track, patch);
      const res =
        effectiveScope === 'global' || !projectPath
          ? await saveGlobalBinding(nextBinding)
          : await saveProjectBinding(
              projectPath,
              sanitizeProjectBindingForR18Policy(projectPath, nextBinding),
            );
      if (!res.ok) {
        showAppToast({
          level: 'error',
          message: getTavernErrorMessage(t, res.code, res.error),
        });
        return false;
      }
      return true;
    },
    [
      effectiveScope,
      isSandboxShowcase,
      projectPath,
      saveGlobalBinding,
      saveProjectBinding,
      t,
      track,
    ],
  );

  const handleReorderScripts = useCallback(
    (fromIndex: number, toIndex: number) => {
      if (isSandboxShowcase) return;
      const moved = arrayMove(orderedScripts, fromIndex, toIndex);
      const enabledSet = new Set(effectiveBinding.enabledScriptIds);
      const nextEnabledIds = moved.map((item) => item.id).filter((id) => enabledSet.has(id));
      void updateBinding({ enabledScriptIds: nextEnabledIds });
    },
    [effectiveBinding.enabledScriptIds, isSandboxShowcase, orderedScripts, updateBinding],
  );

  const drag = useTavernListDragReorder({
    itemCount: orderedScripts.length,
    disabled: isSandboxShowcase || busy,
    onReorder: handleReorderScripts,
  });

  const handleToggleScriptEnabled = useCallback(
    (scriptId: string, enabled: boolean) => {
      const nextEnabled = enabled
        ? [...effectiveBinding.enabledScriptIds.filter((id) => id !== scriptId), scriptId]
        : effectiveBinding.enabledScriptIds.filter((id) => id !== scriptId);
      const nextIsolated = enabled
        ? effectiveBinding.isolatedScriptIds
        : effectiveBinding.isolatedScriptIds.filter((id) => id !== scriptId);
      void updateBinding({
        enabledScriptIds: nextEnabled,
        isolatedScriptIds: nextIsolated,
      });
    },
    [effectiveBinding.enabledScriptIds, effectiveBinding.isolatedScriptIds, updateBinding],
  );

  const handleToggleIsolatedLane = useCallback(
    (scriptId: string, isolated: boolean) => {
      const nextIsolated = isolated
        ? [...effectiveBinding.isolatedScriptIds.filter((id) => id !== scriptId), scriptId]
        : effectiveBinding.isolatedScriptIds.filter((id) => id !== scriptId);
      void updateBinding({ isolatedScriptIds: nextIsolated });
    },
    [effectiveBinding.isolatedScriptIds, updateBinding],
  );

  const commitScriptImport = useCallback(
    async (rawJson: string, originalFilename: string, disclaimerAccepted: boolean) => {
      setBusy(true);
      try {
        const res = await tavernMutateAsset({
          action: 'import_script',
          rawJson,
          originalFilename,
          disclaimerAccepted,
          disclaimerVersion: TAVERN_DISCLAIMER_VERSION,
        });
        if (!res.ok) {
          if (res.code === 'DISCLAIMER_REQUIRED' && !disclaimerAccepted) {
            const assessment = res.overlapAssessment ?? null;
            setPendingImport({
              rawJson,
              originalFilename,
              assessment,
              step: assessment?.recommendDiscourage ? 'overlap' : 'disclaimer',
            });
            return;
          }
          showAppToast({
            level: 'error',
            message: getTavernErrorMessage(t, res.code, res.error),
          });
          return;
        }
        await loadOverview(projectPath);
        showAppToast({
          level: 'success',
          message: t('tavernCompat.scripts.importSuccessToast', {
            name: res.script?.name ?? originalFilename,
          }),
        });
      } finally {
        setBusy(false);
      }
    },
    [loadOverview, projectPath, t],
  );

  const handleImportFileChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      event.target.value = '';
      if (!file) return;
      void file.text().then((rawJson) => commitScriptImport(rawJson, file.name, false));
    },
    [commitScriptImport],
  );

  const handleDeleteScript = useCallback(
    async (script: TavernAssetSummary) => {
      if (isSandboxShowcase) return;
      const confirmed = await requestConfirm({
        title: t('tavernCompat.scripts.deleteScriptConfirmTitle'),
        message: t('tavernCompat.scripts.deleteScriptConfirmDesc', { name: script.name }),
        confirmLabel: t('tavernCompat.scripts.deleteScriptBtn'),
        cancelLabel: t('tavernCompat.presets.cancel'),
        variant: 'danger',
      });
      if (!confirmed) return;
      const res = await tavernMutateAsset({ action: 'delete_script', scriptId: script.id });
      if (!res.ok) {
        showAppToast({ level: 'error', message: getTavernErrorMessage(t, res.code, res.error) });
        return;
      }
      if (projectPath && effectiveBinding.enabledScriptIds.includes(script.id)) {
        await updateBinding({
          enabledScriptIds: effectiveBinding.enabledScriptIds.filter((id) => id !== script.id),
          isolatedScriptIds: effectiveBinding.isolatedScriptIds.filter((id) => id !== script.id),
        });
      }
      await loadOverview(projectPath);
    },
    [
      effectiveBinding.enabledScriptIds,
      effectiveBinding.isolatedScriptIds,
      isSandboxShowcase,
      loadOverview,
      projectPath,
      t,
      updateBinding,
    ],
  );

  return (
    <div className="tavern-tab-pane" data-testid="tavern-scripts-and-regex-tab">
      <input
        ref={fileInputRef}
        type="file"
        accept=".json"
        className="tavern-hidden-file-input"
        onChange={handleImportFileChange}
      />

      <div className="tavern-tab-scroll">
        <InlineNotice
          intent="info"
          iconName="info"
          animated={false}
          data-testid="tavern-minimal-import-notice"
        >
          {t('tavernCompat.scripts.minimalImportBanner')}
        </InlineNotice>

        <section className="closure-stack">
          <div className="closure-section-header">
            <div className="closure-stack--tight">
              <h4 className="closure-section-title">{t('tavernCompat.scripts.sectionTitle')}</h4>
              <p className="closure-section-subtitle">{t('tavernCompat.scripts.onionOrderHint')}</p>
            </div>
            <Button
              appearance="primary"
              size="small"
              icon={<FluentIcon name="upload" />}
              disabled={isSandboxShowcase || busy}
              onClick={() => fileInputRef.current?.click()}
              data-testid="tavern-import-script-btn"
            >
              {t('tavernCompat.scripts.importScriptBtn')}
            </Button>
          </div>

          {orderedScripts.length === 0 ? (
            <EmptyState
              decorated={false}
              size="compact"
              iconName="code"
              title={t('tavernCompat.scripts.emptyTitle')}
              description={t('tavernCompat.scripts.emptyDesc')}
            />
          ) : (
            <div className="closure-stack--tight">
              {orderedScripts.map((script, idx) => {
                const isEnabled = effectiveBinding.enabledScriptIds.includes(script.id);
                const isIsolated = effectiveBinding.isolatedScriptIds.includes(script.id);
                const faultReason = faultByScriptId[script.id];
                const tier = script.overlapAssessment?.tier ?? 'class3_complementary';
                const badgeStyle = tierBadgeProps(tier);

                return (
                  <div
                    key={script.id}
                    className="closure-surface tavern-script-card tavern-reorder-item"
                    tabIndex={0}
                    data-testid={`tavern-script-card-${script.id}`}
                    {...drag.getRowProps(idx)}
                  >
                    <div className="tavern-script-card__head">
                      <div className="closure-row--tight closure-flex-1">
                        <Tooltip label={t('tavernCompat.scripts.dragHandleTooltip')}>
                          <span className="tavern-drag-handle" {...drag.getHandleProps(idx)}>
                            <FluentIcon name="grid" />
                          </span>
                        </Tooltip>
                        <Switch
                          checked={isEnabled}
                          disabled={isSandboxShowcase || busy}
                          aria-label={script.name}
                          onChange={(_, data) => handleToggleScriptEnabled(script.id, data.checked)}
                          data-testid={`tavern-script-toggle-${script.id}`}
                        />
                        <span className="closure-section-title closure-truncate">
                          {script.name}
                        </span>
                        <span className="closure-chip">
                          {script.sourceKind === 'preset-embedded'
                            ? t('tavernCompat.scripts.sourceEmbedded')
                            : t('tavernCompat.scripts.sourceStandalone')}
                        </span>
                        <Badge
                          appearance={badgeStyle.appearance}
                          color={badgeStyle.color}
                          size="small"
                        >
                          {getTavernPluginTierLabel(t, tier)}
                        </Badge>
                      </div>
                      {faultReason ? (
                        <StatusIndicator
                          status="error"
                          label={t('tavernCompat.scripts.laneFaultLabel', { reason: faultReason })}
                        />
                      ) : null}
                    </div>

                    <div className="tavern-script-card__actions">
                      <div className="closure-row--tight">
                        <Switch
                          checked={isIsolated}
                          disabled={isSandboxShowcase || !isEnabled || busy}
                          aria-label={t('tavernCompat.scripts.isolatedLaneLabel')}
                          onChange={(_, data) => handleToggleIsolatedLane(script.id, data.checked)}
                          data-testid={`tavern-script-isolated-${script.id}`}
                        />
                        <InfoLabel info={t('tavernCompat.scripts.isolatedLaneTooltip')}>
                          {t('tavernCompat.scripts.isolatedLaneLabel')}
                        </InfoLabel>
                      </div>
                      <div className="closure-row--tight">
                        <Button
                          appearance="secondary"
                          size="small"
                          icon={<FluentIcon name="settings" />}
                          disabled={!projectPath || isSandboxShowcase || !isEnabled}
                          onClick={() => onOpenSandboxPanel(script.id)}
                          data-testid={`tavern-open-sandbox-panel-${script.id}`}
                        >
                          {t('tavernCompat.scripts.openSandboxPanelBtn')}
                        </Button>
                        <DangerButton
                          appearance="subtle"
                          size="small"
                          icon={<FluentIcon name="delete" />}
                          disabled={isSandboxShowcase}
                          onClick={() => void handleDeleteScript(script)}
                        >
                          {t('tavernCompat.scripts.deleteScriptBtn')}
                        </DangerButton>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <TavernRegexSection
          projectPath={projectPath}
          track={track}
          isSandboxShowcase={isSandboxShowcase}
          activePresetId={activePresetId}
          onDirtyChange={onDirtyChange}
        />

        <TavernAllowlistSection
          projectPath={projectPath}
          isSandboxShowcase={isSandboxShowcase}
          allowlistEntries={allowlistEntries}
          scriptNameById={scriptNameById}
          onReloadAllowlist={loadAllowlist}
        />
      </div>

      <TavernOverlapWarningDialog
        open={pendingImport?.step === 'overlap'}
        scriptName={pendingImport?.originalFilename ?? ''}
        assessment={pendingImport?.assessment ?? null}
        onAbandon={() => setPendingImport(null)}
        onProceedAnyway={() =>
          setPendingImport((prev) => (prev ? { ...prev, step: 'disclaimer' } : null))
        }
      />
      <TavernDisclaimerDialog
        open={pendingImport?.step === 'disclaimer'}
        scope="script_import"
        filename={pendingImport?.originalFilename}
        overlapAssessment={pendingImport?.assessment}
        persistReceipt={false}
        onCancel={() => setPendingImport(null)}
        onAccepted={() => {
          const item = pendingImport;
          setPendingImport(null);
          if (item) void commitScriptImport(item.rawJson, item.originalFilename, true);
        }}
      />
    </div>
  );
}
