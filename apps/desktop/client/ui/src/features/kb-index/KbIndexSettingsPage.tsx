import { DatabaseRegular } from '@fluentui/react-icons';
import {
  Button,
  FluentIcon,
  Badge,
  MessageBar,
  MessageBarBody,
} from '../../shared/components/fluent';
import {
  SettingsCard,
  SettingsGroup,
  SettingsPageHeader,
} from '../../shared/components/settings/SettingsCard';
import { useCallback, useEffect, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useAppStore } from '../../shared/store/appStore';
import { useKbIndexStore } from '../../shared/store/kbIndexStore';
import { useLocalEmbeddingStore } from '../../shared/store/localEmbeddingStore';
import type { EmbeddingSettingsStatus, IndexStatus } from '@closure/shared-contracts';
import { presetHubApi } from '../../shared/api/presetHubApi';
import { requestCraftHubTab, resolveUiAllowAdult } from '../craft/craftHubNavigation';
import { formatEmbeddingErrorCode } from '../model-settings/EmbeddingSettingsSection';
import { GlobalMaterialBudgetCard } from '../model-settings/GlobalMaterialBudgetCard';
import { SdkNwmSettingsSection } from './SdkNwmSettingsSection';
import {
  formatEmbeddingModelDisplayName,
  resolveStoryVectorModelDisplay,
} from './sdkNwmController';

type Props = {
  t: (key: string, vars?: Record<string, string | number>) => string;
  onOpenModels?: () => void;
};

interface KnowledgeOverviewStats {
  bundledGuides: number | null;
  researchDocs: number | null;
  personalOverlays: number | null;
  presetPacks: number | null;
}

const EMPTY_KNOWLEDGE_OVERVIEW: KnowledgeOverviewStats = {
  bundledGuides: null,
  researchDocs: null,
  personalOverlays: null,
  presetPacks: null,
};

function ModelCell({
  t,
  model,
  pending,
}: {
  t: Props['t'];
  model: string | null | undefined;
  pending?: number;
}) {
  if (model === undefined)
    return <span className="kb-index-meta-empty">{t('embeddingSettings.indexUnknown')}</span>;
  if (!model) {
    return (
      <span className="kb-index-meta-empty">
        {pending && pending > 0
          ? t('kbIndex.modelPending', { n: pending })
          : t('kbIndex.modelNone')}
      </span>
    );
  }
  return (
    <span className="kb-index-meta-value" title={model}>
      {formatEmbeddingModelDisplayName(model)}
    </span>
  );
}

function StoryModelCell({
  t,
  model,
  pending,
  configuredModelId,
  embeddingStatus,
}: {
  t: Props['t'];
  model: string | null | undefined;
  pending?: number;
  configuredModelId: string | null | undefined;
  embeddingStatus: EmbeddingSettingsStatus | null | undefined;
}) {
  if (model === undefined) {
    return <span className="kb-index-meta-empty">{t('embeddingSettings.indexUnknown')}</span>;
  }
  const resolved = resolveStoryVectorModelDisplay({
    t,
    storedModel: model,
    pending,
    configuredModelId,
    embeddingStatus,
  });
  return (
    <span
      className={resolved.tone === 'ready' ? 'kb-index-meta-value' : 'kb-index-meta-empty'}
      title={resolved.title ?? model ?? configuredModelId ?? undefined}
    >
      {resolved.text}
    </span>
  );
}

function CountTile({
  t,
  labelKey,
  value,
  pending,
}: {
  t: Props['t'];
  labelKey: string;
  value: number | undefined;
  pending?: number;
}) {
  return (
    <div className="kb-index-tile">
      <span className="kb-index-tile-value">{value ?? t('embeddingSettings.unknown')}</span>
      <span className="kb-index-tile-label">{t(labelKey)}</span>
      {pending !== undefined && pending > 0 ? (
        <span className="kb-index-tile-pending">{t('kbIndex.pendingHint', { n: pending })}</span>
      ) : null}
    </div>
  );
}

function OverviewTile({
  t,
  labelKey,
  value,
  testId,
}: {
  t: Props['t'];
  labelKey: string;
  value: number | null;
  testId: string;
}) {
  return (
    <div className="kb-index-tile" data-kb-overview={testId}>
      <span className="kb-index-tile-value">{value === null ? '—' : value}</span>
      <span className="kb-index-tile-label">{t(labelKey)}</span>
    </div>
  );
}

function DegradedBanner({
  t,
  pending,
  storedModels,
  configuredModelId,
}: {
  t: Props['t'];
  pending: number;
  storedModels: string[] | undefined;
  configuredModelId: string | null | undefined;
}) {
  const models = storedModels ?? [];
  const others = configuredModelId ? models.filter((m) => m !== configuredModelId) : [];
  const mixed = models.length > 1 && others.length > 0;
  return (
    <div className="kb-index-degraded" role="status">
      <FluentIcon name="warning" />
      <div className="kb-index-degraded-body">
        <span className="kb-index-degraded-title">{t('kbIndex.degradedTitle')}</span>
        {mixed ? (
          <span className="kb-index-degraded-line">
            {t('kbIndex.degradedMixed', { n: models.length })}
          </span>
        ) : others.length === 1 ? (
          <span className="kb-index-degraded-line">
            {t('kbIndex.degradedModel', { stored: others[0], configured: configuredModelId ?? '' })}
          </span>
        ) : null}
        {pending > 0 ? (
          <span className="kb-index-degraded-line">
            {t('kbIndex.degradedPending', { n: pending })}
          </span>
        ) : null}
        <span className="kb-index-degraded-line">{t('kbIndex.degradedAction')}</span>
      </div>
    </div>
  );
}

function CraftSection({
  t,
  status,
  overview,
  configuredModelId,
  rebuilding,
  onRebuild,
  onOpenPresetHub,
}: {
  t: Props['t'];
  status: IndexStatus['craft'] | undefined;
  overview: KnowledgeOverviewStats;
  configuredModelId: string | null | undefined;
  rebuilding: boolean;
  onRebuild: () => void;
  onOpenPresetHub: () => void;
}) {
  return (
    <SettingsGroup
      className="kb-index-section"
      title={t('kbIndex.craftTitle')}
      description={t('kbIndex.craftSubtitle')}
      actions={
        <>
          <Button
            type="button"
            appearance="primary"
            icon={<FluentIcon name="library" />}
            onClick={onOpenPresetHub}
            data-kb-action="open-preset-hub"
          >
            {t('kbIndex.openPresetHub')}
          </Button>
          <Button
            type="button"
            appearance="secondary"
            icon={<FluentIcon name="refresh" />}
            onClick={onRebuild}
            disabled={rebuilding}
          >
            {rebuilding ? t('kbIndex.rebuilding') : t('kbIndex.rebuildCraft')}
          </Button>
        </>
      }
    >
      <SettingsCard className="kb-index-stats" data-kb-overview-card="true">
        {status?.degraded && !rebuilding ? (
          <DegradedBanner
            t={t}
            pending={status.pending}
            storedModels={status.storedModels}
            configuredModelId={configuredModelId}
          />
        ) : null}
        <div className="kb-index-meta-grid kb-index-meta-grid--five">
          <OverviewTile
            t={t}
            labelKey="kbIndex.overviewBundled"
            value={overview.bundledGuides}
            testId="bundled"
          />
          <OverviewTile
            t={t}
            labelKey="kbIndex.overviewResearch"
            value={overview.researchDocs}
            testId="research"
          />
          <OverviewTile
            t={t}
            labelKey="kbIndex.overviewOverlays"
            value={overview.personalOverlays}
            testId="overlays"
          />
          <OverviewTile
            t={t}
            labelKey="kbIndex.overviewPacks"
            value={overview.presetPacks}
            testId="packs"
          />
          <CountTile
            t={t}
            labelKey="kbIndex.count"
            value={status?.count}
            pending={status?.pending}
          />
        </div>
      </SettingsCard>
      <SettingsCard
        className="kb-index-model-card"
        icon={<DatabaseRegular />}
        header={t('kbIndex.model')}
        action={<ModelCell t={t} model={status?.model} pending={status?.pending} />}
      />
    </SettingsGroup>
  );
}

function StorySection({
  t,
  status,
  configuredModelId,
  embeddingStatus,
  hasProject,
  rebuilding,
  onRebuild,
}: {
  t: Props['t'];
  status: IndexStatus['story'] | undefined;
  configuredModelId: string | null | undefined;
  embeddingStatus: EmbeddingSettingsStatus | null | undefined;
  hasProject: boolean;
  rebuilding: boolean;
  onRebuild: () => void;
}) {
  const rebuildButton = (
    <Button
      type="button"
      appearance="secondary"
      icon={<FluentIcon name="refresh" />}
      onClick={onRebuild}
      disabled={rebuilding || !hasProject}
    >
      {rebuilding ? t('kbIndex.rebuilding') : t('kbIndex.rebuildStory')}
    </Button>
  );
  return (
    <SettingsGroup
      className="kb-index-section"
      title={t('kbIndex.storyTitle')}
      description={t('kbIndex.storySubtitle')}
      actions={rebuildButton}
    >
      {!hasProject ? (
        <SettingsCard className="kb-index-stats">
          <p className="kb-index-empty-hint">{t('kbIndex.noProjectHint')}</p>
        </SettingsCard>
      ) : (
        <>
          <SettingsCard className="kb-index-stats">
            {status?.degraded && !rebuilding ? (
              <DegradedBanner
                t={t}
                pending={status.pending}
                storedModels={status.storedModels}
                configuredModelId={configuredModelId}
              />
            ) : null}
            <div className="kb-index-meta-grid">
              <CountTile t={t} labelKey="kbIndex.projectAssets" value={status?.projectAssets} />
              <CountTile t={t} labelKey="kbIndex.assetCards" value={status?.assetCards} />
              <CountTile t={t} labelKey="kbIndex.settingMd" value={status?.settingMd} />
              <CountTile t={t} labelKey="kbIndex.chapterChunks" value={status?.chapterChunks} />
              <CountTile
                t={t}
                labelKey="kbIndex.chapterSummaries"
                value={status?.chapterSummaries}
              />
              <CountTile t={t} labelKey="kbIndex.pending" value={status?.pending} />
            </div>
          </SettingsCard>
          <SettingsCard
            className="kb-index-model-card"
            icon={<DatabaseRegular />}
            header={t('kbIndex.model')}
            action={
              <StoryModelCell
                t={t}
                model={status?.model}
                pending={status?.pending}
                configuredModelId={configuredModelId}
                embeddingStatus={embeddingStatus}
              />
            }
          />
        </>
      )}
    </SettingsGroup>
  );
}

export function KbIndexSettingsPage({ t, onOpenModels }: Props) {
  const {
    indexStatus,
    indexLoading,
    indexError,
    indexRebuilding,
    fetchIndexStatus,
    rebuildCraftIndex,
    rebuildStoryIndex,
  } = useKbIndexStore(
    useShallow((s) => ({
      indexStatus: s.indexStatus,
      indexLoading: s.indexLoading,
      indexError: s.indexError,
      indexRebuilding: s.indexRebuilding,
      fetchIndexStatus: s.fetchIndexStatus,
      rebuildCraftIndex: s.rebuildCraftIndex,
      rebuildStoryIndex: s.rebuildStoryIndex,
    })),
  );
  const { embeddingStatus, watchEmbedding } = useLocalEmbeddingStore(
    useShallow((s) => ({
      embeddingStatus: s.localEmbeddingStatus,
      watchEmbedding: s.watchLocalEmbedding,
    })),
  );
  const {
    projectId,
    projectPath,
    currentProject,
    projectWritingRulesByPath,
    setActivePage,
    setSettingsDialogOpen,
    hasProject,
    resolvedLocale,
  } = useAppStore(
    useShallow((s) => ({
      projectId: s.currentProject?.projectId ?? s.currentProject?.path ?? null,
      projectPath: s.currentProject?.path,
      currentProject: s.currentProject,
      projectWritingRulesByPath: s.projectWritingRulesByPath,
      setActivePage: s.setActivePage,
      setSettingsDialogOpen: s.setSettingsDialogOpen,
      hasProject: !!s.currentProject,
      resolvedLocale: s.resolvedLocale,
    })),
  );

  const allowAdult = resolveUiAllowAdult(currentProject, projectWritingRulesByPath);
  const [overview, setOverview] = useState<KnowledgeOverviewStats>(EMPTY_KNOWLEDGE_OVERVIEW);

  const loadOverview = useCallback(async () => {
    const hasCraftKb = presetHubApi.isCraftKbAvailable();
    const hasPresetHub = presetHubApi.isPresetHubAvailable();
    if (!hasCraftKb && !hasPresetHub) {
      setOverview(EMPTY_KNOWLEDGE_OVERVIEW);
      return;
    }
    const [docsRes, packsRes] = await Promise.all([
      hasCraftKb
        ? presetHubApi.listDocs({ allowAdult, locale: resolvedLocale })
        : Promise.resolve(null),
      hasPresetHub ? presetHubApi.listPacks({ allowAdult }) : Promise.resolve(null),
    ]);
    setOverview({
      bundledGuides: docsRes ? docsRes.docs.filter((d) => d.source === 'bundled').length : null,
      researchDocs: docsRes
        ? docsRes.docs.filter((d) => d.source === 'user_research').length
        : null,
      personalOverlays: docsRes ? docsRes.overlayCount : null,
      presetPacks: packsRes ? packsRes.packs.length : null,
    });
  }, [allowAdult, resolvedLocale]);

  const handleOpenPresetHub = useCallback(() => {
    requestCraftHubTab('guides');
    setSettingsDialogOpen(false);
    setActivePage('craft');
  }, [setActivePage, setSettingsDialogOpen]);

  useEffect(() => watchEmbedding(), [watchEmbedding]);

  useEffect(() => {
    void fetchIndexStatus();
  }, [
    fetchIndexStatus,
    projectPath,
    embeddingStatus?.activeSelectionRevision,
    embeddingStatus?.activation.phase,
    embeddingStatus?.vectorAdmission,
  ]);

  useEffect(() => {
    let active = true;
    void (async () => {
      const hasCraftKb = presetHubApi.isCraftKbAvailable();
      const hasPresetHub = presetHubApi.isPresetHubAvailable();
      if (!hasCraftKb && !hasPresetHub) {
        if (active) setOverview(EMPTY_KNOWLEDGE_OVERVIEW);
        return;
      }
      const [docsRes, packsRes] = await Promise.all([
        hasCraftKb
          ? presetHubApi.listDocs({ allowAdult, locale: resolvedLocale })
          : Promise.resolve(null),
        hasPresetHub ? presetHubApi.listPacks({ allowAdult }) : Promise.resolve(null),
      ]);
      if (!active) return;
      setOverview({
        bundledGuides: docsRes ? docsRes.docs.filter((d) => d.source === 'bundled').length : null,
        researchDocs: docsRes
          ? docsRes.docs.filter((d) => d.source === 'user_research').length
          : null,
        personalOverlays: docsRes ? docsRes.overlayCount : null,
        presetPacks: packsRes ? packsRes.packs.length : null,
      });
    })();
    return () => {
      active = false;
    };
  }, [allowAdult, resolvedLocale]);

  const sweepInflight = indexStatus?.sweepInflight === true;
  const rebuilding = indexRebuilding !== null || sweepInflight;
  const totalPending = (indexStatus?.craft.pending ?? 0) + (indexStatus?.story.pending ?? 0);
  useEffect(() => {
    if (!rebuilding) return;
    let disposed = false;
    let pollInFlight = false;
    const timer = setInterval(() => {
      if (disposed || pollInFlight) return;
      pollInFlight = true;
      void Promise.resolve(fetchIndexStatus()).finally(() => {
        pollInFlight = false;
      });
    }, 2000);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
  }, [rebuilding, fetchIndexStatus]);

  return (
    <div className="settings-page kb-index-page">
      <SettingsPageHeader
        title={t('settings.kbIndex')}
        description={t('kbIndex.pageSubtitle')}
        actions={
          <>
            <Button
              icon={<FluentIcon name="refresh" />}
              onClick={() => {
                void fetchIndexStatus();
                void loadOverview();
              }}
              disabled={indexLoading}
            >
              {t('embeddingSettings.refreshIndex')}
            </Button>
            {onOpenModels ? (
              <Button onClick={onOpenModels}>{t('embeddingSettings.openModels')}</Button>
            ) : null}
          </>
        }
      />
      <MessageBar intent="info">
        <MessageBarBody>{t('embeddingSettings.indexSeparate')}</MessageBarBody>
      </MessageBar>
      {sweepInflight ? (
        <MessageBar intent="info" data-kb-rebuilding-banner="true">
          <MessageBarBody>
            {totalPending > 0
              ? `${t('kbIndex.errorSweepInProgress')} (${t('kbIndex.pendingHint', { n: totalPending })})`
              : t('kbIndex.errorSweepInProgress')}
          </MessageBarBody>
        </MessageBar>
      ) : null}
      {indexError ? (
        <MessageBar intent="error">
          <MessageBarBody>{t('kbIndex.statusLoadFailed', { reason: indexError })}</MessageBarBody>
        </MessageBar>
      ) : null}

      {indexLoading && !indexStatus ? (
        <p className="kb-index-empty-hint">{t('kbIndex.loading')}</p>
      ) : null}

      <SettingsCard
        header={t('embeddingSettings.targetActivation')}
        description={
          embeddingStatus?.activation.phase === 'provider-active'
            ? `${t('embeddingSettings.activeSummary', { backend: embeddingStatus?.activeBackend ? t(`embeddingSettings.${embeddingStatus.activeBackend}`) : t('embeddingSettings.noActiveBackend') })} · ${t('embeddingSettings.providerActiveHint')}`
            : t('embeddingSettings.activeSummary', {
                backend: embeddingStatus?.activeBackend
                  ? t(`embeddingSettings.${embeddingStatus.activeBackend}`)
                  : t('embeddingSettings.noActiveBackend'),
              })
        }
        action={
          <Badge
            appearance="tint"
            title={
              embeddingStatus?.activeSelectionRevision
                ? t('embeddingSettings.activeSelection', {
                    revision: embeddingStatus.activeSelectionRevision,
                  })
                : undefined
            }
          >
            {t(
              `embeddingSettings.activationPhase.${embeddingStatus?.activation.phase ?? 'unknown'}`,
            )}
          </Badge>
        }
      >
        {embeddingStatus?.activation.phase === 'retiring' ? (
          <MessageBar intent="info">
            <MessageBarBody>{t('embeddingSettings.retiringHint')}</MessageBarBody>
          </MessageBar>
        ) : null}
        {embeddingStatus?.activation.phase === 'cleanup-failed' ? (
          <MessageBar intent="error">
            <MessageBarBody>
              {t('embeddingSettings.cleanupFailedHint', {
                reason: formatEmbeddingErrorCode(t, embeddingStatus.activation.errorCode),
              })}
            </MessageBarBody>
          </MessageBar>
        ) : embeddingStatus?.activation.errorCode ? (
          <MessageBar intent="error">
            <MessageBarBody>
              {t('embeddingSettings.activationError', {
                reason: formatEmbeddingErrorCode(t, embeddingStatus.activation.errorCode),
              })}
            </MessageBarBody>
          </MessageBar>
        ) : null}
      </SettingsCard>

      <CraftSection
        t={t}
        status={indexStatus?.craft}
        overview={overview}
        configuredModelId={indexStatus?.embeddingConfiguredModelId}
        rebuilding={indexRebuilding === 'craft' || sweepInflight}
        onRebuild={() => void rebuildCraftIndex()}
        onOpenPresetHub={handleOpenPresetHub}
      />

      <StorySection
        t={t}
        status={indexStatus?.story}
        configuredModelId={indexStatus?.embeddingConfiguredModelId}
        embeddingStatus={embeddingStatus}
        hasProject={hasProject}
        rebuilding={indexRebuilding === 'story' || sweepInflight}
        onRebuild={() => void rebuildStoryIndex()}
      />

      <SdkNwmSettingsSection projectId={projectId} t={t} />

      <SettingsGroup
        className="kb-index-maintenance-group"
        title={t('kbIndex.maintenanceTitle')}
        description={t('kbIndex.maintenanceSubtitle')}
      >
        <GlobalMaterialBudgetCard t={t} />
      </SettingsGroup>
    </div>
  );
}
