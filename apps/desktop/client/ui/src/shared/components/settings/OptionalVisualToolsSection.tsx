import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  OptionalLocalVisualToolDescriptor,
  OptionalLocalVisualToolId,
} from '@closure/shared-contracts';
import {
  Badge,
  Button,
  Checkbox,
  Field,
  FluentIcon,
  Input,
  makeStyles,
  MessageBar,
  MessageBarBody,
  MessageBarTitle,
  ProgressBar,
  shorthands,
} from '../fluent';
import { SettingsCard, SettingsGroup } from './SettingsCard';
import {
  formatRedactedExecutablePath,
  isOptionalVisualToolVulkanBlocked,
  resolveVulkanPrecheckReasonKey,
  supportsCustomLocalVisualToolExecutable,
} from '../../api/optionalVisualToolHelpers';
import {
  visualStudioApi,
  type AutoMosaicsExternalHookConfig,
  type OptionalLocalToolDownloadProgressEvent,
  type OptionalLocalVisualToolStatusWithMeta,
} from '../../api/visualStudioApi';
import { openExternalLink } from '../../api/usagePanel';
import { showItemInFolder } from '../../api/assets';
import { useAppStore } from '../../store/appStore';

import { useVisualStudioStore } from '../../store/visualStudioStore';
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

const DEFAULT_TOOL_DOWNLOAD_DRAFTS: Record<
  OptionalLocalVisualToolId,
  {
    version: string;
    downloadUrl: string;
    approxSizeBytes: number;
    supportedScales?: Array<2 | 3 | 4>;
  }
> = {
  realesrgan_ncnn_vulkan: {
    version: 'v0.2.5.0',
    downloadUrl:
      'https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesrgan-ncnn-vulkan-20220424-windows.zip',
    approxSizeBytes: 38 * 1024 * 1024,
    supportedScales: [2, 3, 4],
  },
  waifu2x_caffe: {
    version: '1.2.0.4',
    downloadUrl:
      'https://github.com/lltcggie/waifu2x-caffe/releases/download/1.2.0.4/waifu2x-caffe.zip',
    approxSizeBytes: 64 * 1024 * 1024,
    supportedScales: [2, 4],
  },
  camie_tagger_v2: {
    version: 'v2.0',
    downloadUrl:
      'https://huggingface.co/Camais03/camie-tagger-v2/resolve/main/camie-tagger-v2.onnx',
    approxSizeBytes: 245 * 1024 * 1024,
  },
  joytag: {
    version: 'v1.0',
    downloadUrl: 'https://huggingface.co/fancyfeast/joytag/resolve/main/model.onnx',
    approxSizeBytes: 320 * 1024 * 1024,
  },
  wd14_tagger: {
    version: 'v3.0',
    downloadUrl:
      'https://huggingface.co/SmilingWolf/wd-eva02-large-tagger-v3/resolve/main/model.onnx',
    approxSizeBytes: 360 * 1024 * 1024,
  },
  florence_2: {
    version: 'base-ft',
    downloadUrl:
      'https://huggingface.co/microsoft/Florence-2-base-ft/resolve/main/onnx/encoder_model.onnx',
    approxSizeBytes: 290 * 1024 * 1024,
  },
};

function toolStateBadgeColor(
  state: OptionalLocalVisualToolStatusWithMeta['state'],
): 'success' | 'brand' | 'warning' | 'danger' | 'subtle' {
  if (state === 'ready') return 'success';
  if (state === 'downloading' || state === 'verifying') return 'brand';
  if (state === 'error') return 'danger';
  return 'subtle';
}

type ToolConfirmDraft = {
  toolId: OptionalLocalVisualToolId;
  downloadUrl: string;
  version: string;
  sha256: string;
  confirmed: boolean;
};

const useLocalToolStyles = makeStyles({
  banner: {
    marginTop: 'var(--space-xs)',
  },
  customPathBox: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    columnGap: 'var(--space-sm)',
    rowGap: 'var(--space-xs)',
    marginTop: 'var(--space-xs)',
    paddingTop: 'var(--space-xs)',
    paddingBottom: 'var(--space-xs)',
    paddingLeft: 'var(--space-sm)',
    paddingRight: 'var(--space-sm)',
    borderRadius: 'var(--radius-sm)',
    ...shorthands.border('1px', 'solid', 'var(--border-subtle)'),
    backgroundColor: 'var(--surface-container-low)',
  },
  customPathMeta: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: 'var(--space-xs)',
    rowGap: 'var(--space-3xs)',
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '220px',
  },
  customPathLabel: {
    display: 'inline-flex',
    alignItems: 'center',
    columnGap: 'var(--space-3xs)',
    fontSize: 'var(--text-xs)',
    fontWeight: 600,
    color: 'var(--on-surface-variant)',
  },
  customPathCode: {
    fontFamily: 'var(--font-mono)',
    fontSize: 'var(--text-xs)',
    color: 'var(--on-surface)',
    wordBreak: 'break-all',
  },
  customHint: {
    marginTop: 'var(--space-2xs)',
    marginBottom: 0,
    fontSize: 'var(--text-xs)',
    color: 'var(--on-surface-variant)',
  },
});

export interface OptionalVisualToolsSectionProps {
  optionalTools: OptionalLocalVisualToolStatusWithMeta[];
  setOptionalTools: React.Dispatch<React.SetStateAction<OptionalLocalVisualToolStatusWithMeta[]>>;
  autoMosaicsHook: AutoMosaicsExternalHookConfig;
  toolProgress: Partial<Record<OptionalLocalVisualToolId, OptionalLocalToolDownloadProgressEvent>>;
  onReload: () => Promise<void>;
  onNotice: (
    notice: { intent: 'success' | 'warning' | 'error' | 'info'; text: string } | null,
  ) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

export function OptionalVisualToolsSection({
  optionalTools,
  setOptionalTools,
  autoMosaicsHook,
  toolProgress,
  onReload,
  onNotice,
  t,
}: OptionalVisualToolsSectionProps) {
  const localToolStyles = useLocalToolStyles();
  const [toolConfirmDraft, setToolConfirmDraft] = useState<ToolConfirmDraft | null>(null);
  const [downloadingToolIds, setDownloadingToolIds] = useState<Set<OptionalLocalVisualToolId>>(
    () => new Set(),
  );
  const [pickingToolIds, setPickingToolIds] = useState<Set<OptionalLocalVisualToolId>>(
    () => new Set(),
  );
  const mountedRef = useRef(true);
  const toolPickSeqRef = useRef<Map<OptionalLocalVisualToolId, number>>(new Map());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      toolPickSeqRef.current.clear();
    };
  }, []);

  const visibleOptionalTools = useMemo(
    () => optionalTools.filter((tool) => tool.platformSupported !== false),
    [optionalTools],
  );

  const handleOpenToolConfirm = (tool: OptionalLocalVisualToolStatusWithMeta) => {
    if (tool.downloadAvailable === false || tool.calibrationStatus === 'pending_sha256_calibration')
      return;
    const preset = DEFAULT_TOOL_DOWNLOAD_DRAFTS[tool.toolId];
    setToolConfirmDraft({
      toolId: tool.toolId,
      downloadUrl: preset.downloadUrl,
      version: preset.version,
      sha256: tool.verifiedSha256 ?? '',
      confirmed: false,
    });
  };

  const handleConfirmToolDownload = async (tool: OptionalLocalVisualToolStatusWithMeta) => {
    if (!toolConfirmDraft || toolConfirmDraft.toolId !== tool.toolId) return;
    const shaNormalized = toolConfirmDraft.sha256.trim().toLowerCase();
    if (!toolConfirmDraft.confirmed || !SHA256_HEX_RE.test(shaNormalized)) {
      onNotice({ intent: 'warning', text: t('visualSettings.toolsShaInvalidNotice') });
      return;
    }

    const preset = DEFAULT_TOOL_DOWNLOAD_DRAFTS[tool.toolId];
    const descriptor: OptionalLocalVisualToolDescriptor = {
      toolId: tool.toolId,
      name: tool.meta.name,
      category: tool.meta.category,
      bundledByDefault: false,
      requiresExplicitUserConfirmation: true,
      license: tool.meta.license,
      upstreamAuthor: tool.meta.upstreamAuthor,
      upstreamUrl: tool.meta.upstreamUrl,
      version: toolConfirmDraft.version.trim() || preset.version,
      downloadUrl: toolConfirmDraft.downloadUrl.trim() || preset.downloadUrl,
      sha256: shaNormalized,
      approxSizeBytes: preset.approxSizeBytes,
      supportedPlatforms: ['win32-x64', 'darwin-arm64', 'darwin-x64', 'linux-x64'],
      ...(preset.supportedScales ? { supportedScales: preset.supportedScales } : {}),
      supportsRatingRailSplit: tool.meta.supportsRatingRailSplit,
      models: [],
    };

    setDownloadingToolIds((prev) => new Set(prev).add(tool.toolId));
    onNotice(null);
    try {
      const res = await visualStudioApi.publishToolDownload({
        descriptor,
        explicitUserConfirmed: true,
      });
      if (!mountedRef.current) return;
      if (res.ok) {
        setToolConfirmDraft(null);
        onNotice({
          intent: 'success',
          text: t('visualSettings.toolsDownloadSuccess', { name: tool.meta.name }),
        });
        await onReload();
      } else {
        onNotice({
          intent: 'error',
          text: t('visualSettings.toolsDownloadFailed', {
            name: tool.meta.name,
            reason: res.error,
          }),
        });
      }
    } finally {
      if (mountedRef.current) {
        setDownloadingToolIds((prev) => {
          const next = new Set(prev);
          next.delete(tool.toolId);
          return next;
        });
      }
    }
  };

  const handleCancelToolDownload = async (tool: OptionalLocalVisualToolStatusWithMeta) => {
    const res = await visualStudioApi.publishToolCancel(tool.toolId);
    if (!mountedRef.current) return;
    if (res.ok) {
      onNotice({
        intent: 'info',
        text: t('visualSettings.toolsDownloadCancelled', { name: tool.meta.name }),
      });
      await onReload();
    }
  };

  const handleUpdateLocalToolPath = async (
    tool: OptionalLocalVisualToolStatusWithMeta,
    clear?: boolean,
  ) => {
    const seq = (toolPickSeqRef.current.get(tool.toolId) ?? 0) + 1;
    toolPickSeqRef.current.set(tool.toolId, seq);
    setPickingToolIds((prev) => new Set(prev).add(tool.toolId));
    onNotice(null);
    try {
      const storePick = useVisualStudioStore.getState().pickVisualOptionalToolPath;
      const input = clear ? { toolId: tool.toolId, clear: true as const } : { toolId: tool.toolId };
      let pickedResult: Awaited<ReturnType<typeof storePick>> = null;
      let errMessage: string | null = null;
      if (typeof storePick === 'function') {
        pickedResult = await storePick(input);
        if (!pickedResult) errMessage = useVisualStudioStore.getState().visualProfileError;
      } else {
        const res = await visualStudioApi.pickPublishToolPath(input);
        if (res.ok) pickedResult = res.data;
        else errMessage = res.error;
      }
      if (!mountedRef.current || toolPickSeqRef.current.get(tool.toolId) !== seq) return;
      if (!pickedResult) {
        if (errMessage) {
          onNotice({
            intent: 'error',
            text: t(
              clear
                ? 'imageStudio.workbench.publish.toolClearFailed'
                : 'imageStudio.workbench.publish.toolPickFailed',
              { name: tool.meta.name, reason: errMessage },
            ),
          });
        }
        return;
      }
      setOptionalTools((prev) =>
        prev.map((item) =>
          item.toolId === tool.toolId ? { ...pickedResult.status, meta: item.meta } : item,
        ),
      );
      if (pickedResult.canceled) return;
      if (pickedResult.cleared || clear) {
        onNotice({
          intent: 'success',
          text: t('imageStudio.workbench.publish.toolClearSuccess', { name: tool.meta.name }),
        });
      } else {
        onNotice({
          intent: 'success',
          text: t('imageStudio.workbench.publish.toolPickSuccess', {
            name: tool.meta.name,
            path: formatRedactedExecutablePath(pickedResult.customExecutablePath),
          }),
        });
      }
    } finally {
      if (mountedRef.current && toolPickSeqRef.current.get(tool.toolId) === seq) {
        setPickingToolIds((prev) => {
          const next = new Set(prev);
          next.delete(tool.toolId);
          return next;
        });
      }
    }
  };

  return (
    <>
      <SettingsGroup
        title={t('visualSettings.toolsGroupTitle')}
        description={t('visualSettings.toolsGroupDesc')}
      >
        <MessageBar intent="info" data-testid="local-tools-not-bundled-banner">
          <MessageBarBody>{t('visualSettings.toolsNotBundledBanner')}</MessageBarBody>
        </MessageBar>

        {visibleOptionalTools.map((tool) => {
          const liveProg = toolProgress[tool.toolId];
          const effectiveState = liveProg?.state ?? tool.state;
          const isBusy =
            downloadingToolIds.has(tool.toolId) ||
            effectiveState === 'downloading' ||
            effectiveState === 'verifying';
          const isPicking = pickingToolIds.has(tool.toolId);
          const isPendingCalibration =
            tool.downloadAvailable === false ||
            tool.calibrationStatus === 'pending_sha256_calibration';
          const isExecutableMissing = tool.installed && tool.executableReady === false;
          const isReadyInstalled = tool.installed && tool.executableReady !== false;
          const supportsCustomPick = supportsCustomLocalVisualToolExecutable(tool.toolId);
          const hasCustomPath = Boolean(
            tool.customExecutablePath && tool.customExecutablePath.trim(),
          );
          const isCustomPathInvalid =
            hasCustomPath && !tool.installed && effectiveState === 'error';
          const isVulkanBlocked = isOptionalVisualToolVulkanBlocked(tool);
          const statusBadgeColor = isVulkanBlocked
            ? 'warning'
            : isCustomPathInvalid
              ? 'danger'
              : isExecutableMissing || (!tool.installed && !isBusy && isPendingCalibration)
                ? 'warning'
                : toolStateBadgeColor(effectiveState);
          const statusBadgeLabel = isVulkanBlocked
            ? t('imageStudio.workbench.publish.toolVulkanUnavailable')
            : isCustomPathInvalid
              ? t('imageStudio.workbench.publish.toolCustomPathInvalid')
              : isExecutableMissing
                ? t('visualSettings.toolsState_reinstall_required')
                : !tool.installed && !isBusy && isPendingCalibration
                  ? t('visualSettings.toolsState_pending_calibration')
                  : t(`visualSettings.toolsState_${effectiveState}`);
          const isConfirmOpen = !isPendingCalibration && toolConfirmDraft?.toolId === tool.toolId;

          return (
            <SettingsCard
              key={tool.toolId}
              icon={<FluentIcon name={tool.meta.category === 'upscaler' ? 'sparkle' : 'search'} />}
              header={tool.meta.name}
              description={t('visualSettings.communityAuthorLicense', {
                author: tool.meta.upstreamAuthor,
                license: tool.meta.license,
              })}
              data-testid={`local-tool-card-${tool.toolId}`}
              action={
                <div className="visual-dict-action-row">
                  <Badge
                    appearance="tint"
                    color={statusBadgeColor}
                    size="small"
                    data-testid={`local-tool-state-${tool.toolId}`}
                  >
                    {statusBadgeLabel}
                  </Badge>
                  {isBusy ? (
                    <Button
                      type="button"
                      size="small"
                      appearance="secondary"
                      icon={<FluentIcon name="close" />}
                      data-testid={`local-tool-cancel-btn-${tool.toolId}`}
                      onClick={() => void handleCancelToolDownload(tool)}
                    >
                      {t('visualSettings.toolsCancelDownloadBtn')}
                    </Button>
                  ) : (
                    <>
                      <Button
                        type="button"
                        size="small"
                        appearance={
                          tool.installed || isPendingCalibration ? 'secondary' : 'primary'
                        }
                        icon={<FluentIcon name="download" />}
                        disabled={isPendingCalibration}
                        data-testid={`local-tool-download-btn-${tool.toolId}`}
                        onClick={() => handleOpenToolConfirm(tool)}
                      >
                        {isPendingCalibration
                          ? t('visualSettings.toolsPendingCalibrationBtn')
                          : t('visualSettings.toolsDownloadActionBtn')}
                      </Button>
                      {supportsCustomPick && (
                        <Button
                          type="button"
                          size="small"
                          appearance={
                            !isReadyInstalled && isPendingCalibration && !isVulkanBlocked
                              ? 'primary'
                              : 'secondary'
                          }
                          icon={<FluentIcon name="openFolder" />}
                          disabled={isPicking}
                          data-testid={`local-tool-pick-btn-${tool.toolId}`}
                          onClick={() => void handleUpdateLocalToolPath(tool, false)}
                        >
                          {hasCustomPath
                            ? t('imageStudio.workbench.publish.toolChangeLocalBtn')
                            : t('imageStudio.workbench.publish.toolPickLocalBtn')}
                        </Button>
                      )}
                      {tool.installed && tool.installDir && (
                        <Button
                          type="button"
                          size="small"
                          appearance="subtle"
                          icon={<FluentIcon name="openFolder" />}
                          onClick={() => showItemInFolder(tool.installDir!)}
                        >
                          {t('visualSettings.toolsOpenDirBtn')}
                        </Button>
                      )}
                    </>
                  )}
                </div>
              }
            >
              <div className="visual-dict-badge-row">
                <Badge appearance="outline" size="small">
                  {t(
                    tool.meta.category === 'upscaler'
                      ? 'visualSettings.toolsCatUpscaler'
                      : 'visualSettings.toolsCatTagger',
                  )}
                </Badge>
                {isReadyInstalled && hasCustomPath ? (
                  <Badge
                    appearance="tint"
                    color="success"
                    size="small"
                    data-testid={`local-tool-custom-badge-${tool.toolId}`}
                  >
                    {t('imageStudio.workbench.publish.toolCustomBoundBadge')}
                  </Badge>
                ) : isReadyInstalled && tool.installedVersion ? (
                  <Badge
                    appearance="tint"
                    color="success"
                    size="small"
                    data-testid={`local-tool-version-${tool.toolId}`}
                  >
                    {t('visualSettings.toolsInstalledVersionBadge', {
                      version: tool.installedVersion,
                    })}
                  </Badge>
                ) : null}
                {supportsCustomPick && isPendingCalibration && !hasCustomPath && (
                  <Badge
                    appearance="tint"
                    color="informative"
                    size="small"
                    data-testid={`local-tool-custom-available-badge-${tool.toolId}`}
                  >
                    {t('imageStudio.workbench.publish.toolCustomAvailableBadge')}
                  </Badge>
                )}
                {tool.meta.supportsRatingRailSplit && (
                  <Badge appearance="tint" color="success" size="small">
                    {t('visualSettings.toolsRatingSplitBadge')}
                  </Badge>
                )}
                <Button
                  type="button"
                  size="small"
                  appearance="transparent"
                  icon={<FluentIcon name="openInNew" />}
                  onClick={() => void openExternalLink(tool.meta.upstreamUrl)}
                >
                  {tool.meta.upstreamUrl}
                </Button>
              </div>

              {isVulkanBlocked && (
                <MessageBar
                  intent="warning"
                  layout="multiline"
                  className={localToolStyles.banner}
                  data-testid={`local-tool-vulkan-warning-${tool.toolId}`}
                >
                  <MessageBarBody>
                    <MessageBarTitle>
                      {t('imageStudio.workbench.publish.vulkanPrecheckTitle', {
                        name: tool.meta.name,
                      })}
                    </MessageBarTitle>
                    {t(resolveVulkanPrecheckReasonKey(tool.vulkanPrecheck?.reasonCode))}
                  </MessageBarBody>
                </MessageBar>
              )}

              {supportsCustomPick && hasCustomPath && (
                <div
                  className={localToolStyles.customPathBox}
                  data-testid={`local-tool-custom-path-row-${tool.toolId}`}
                >
                  <div className={localToolStyles.customPathMeta}>
                    <span className={localToolStyles.customPathLabel}>
                      <FluentIcon name="link" />
                      {t('imageStudio.workbench.publish.toolCustomPathLabel')}
                    </span>
                    <code
                      className={localToolStyles.customPathCode}
                      data-testid={`local-tool-custom-path-${tool.toolId}`}
                    >
                      {formatRedactedExecutablePath(tool.customExecutablePath)}
                    </code>
                  </div>
                  <Button
                    type="button"
                    size="small"
                    appearance="subtle"
                    icon={<FluentIcon name="delete" />}
                    disabled={isPicking}
                    data-testid={`local-tool-clear-btn-${tool.toolId}`}
                    onClick={() => void handleUpdateLocalToolPath(tool, true)}
                  >
                    {t('imageStudio.workbench.publish.toolClearLocalBtn')}
                  </Button>
                </div>
              )}

              {isCustomPathInvalid && (
                <MessageBar
                  intent="error"
                  layout="multiline"
                  className={localToolStyles.banner}
                  data-testid={`local-tool-custom-invalid-${tool.toolId}`}
                >
                  <MessageBarBody>
                    {t('imageStudio.workbench.publish.toolCustomPathInvalidNotice')}
                  </MessageBarBody>
                </MessageBar>
              )}

              {isPendingCalibration && (
                <p
                  className="visual-dict-empty-note"
                  data-testid={`local-tool-calibration-note-${tool.toolId}`}
                >
                  {t('visualSettings.toolsPendingCalibrationNotice')}
                </p>
              )}
              {supportsCustomPick && isPendingCalibration && !hasCustomPath && (
                <p
                  className={localToolStyles.customHint}
                  data-testid={`local-tool-custom-hint-${tool.toolId}`}
                >
                  {t('imageStudio.workbench.publish.toolPendingCalibrationWithCustomHint')}
                </p>
              )}
              {isExecutableMissing && (
                <p
                  className="visual-dict-empty-note"
                  data-testid={`local-tool-reinstall-note-${tool.toolId}`}
                >
                  {t('visualSettings.toolsReinstallRequiredNotice')}
                </p>
              )}

              {tool.verifiedSha256 && (
                <span className="visual-tool-sha-code">
                  {t('visualSettings.toolsVerifiedShaPrefix', { sha: tool.verifiedSha256 })}
                </span>
              )}

              {isBusy && (
                <div
                  className="visual-dict-progress-box"
                  data-testid={`local-tool-progress-${tool.toolId}`}
                >
                  <ProgressBar value={liveProg?.progressRatio ?? tool.progressRatio} />
                  <span className="visual-dict-progress-label">
                    {t(`visualSettings.toolsState_${effectiveState}`)}
                  </span>
                </div>
              )}

              {isConfirmOpen && toolConfirmDraft && (
                <div
                  className="visual-tool-confirm-panel"
                  data-testid={`local-tool-confirm-panel-${tool.toolId}`}
                >
                  <span className="visual-tool-confirm-title">
                    {t('visualSettings.toolsConfirmPanelTitle', { name: tool.meta.name })}
                  </span>
                  <div className="visual-dict-two-col">
                    <Field label={t('visualSettings.toolsConfirmUrlLabel')}>
                      <Input
                        value={toolConfirmDraft.downloadUrl}
                        onChange={(_, data) =>
                          setToolConfirmDraft((prev) =>
                            prev ? { ...prev, downloadUrl: data.value } : null,
                          )
                        }
                      />
                    </Field>
                    <Field label={t('visualSettings.toolsConfirmVersionLabel')}>
                      <Input
                        value={toolConfirmDraft.version}
                        onChange={(_, data) =>
                          setToolConfirmDraft((prev) =>
                            prev ? { ...prev, version: data.value } : null,
                          )
                        }
                      />
                    </Field>
                  </div>
                  <Field label={t('visualSettings.toolsConfirmShaLabel')}>
                    <Input
                      placeholder={t('visualSettings.toolsConfirmShaPlaceholder')}
                      data-testid={`local-tool-sha-input-${tool.toolId}`}
                      value={toolConfirmDraft.sha256}
                      onChange={(_, data) =>
                        setToolConfirmDraft((prev) =>
                          prev ? { ...prev, sha256: data.value } : null,
                        )
                      }
                    />
                  </Field>
                  <Checkbox
                    checked={toolConfirmDraft.confirmed}
                    label={t('visualSettings.toolsConfirmCheckLabel')}
                    data-testid={`local-tool-confirm-checkbox-${tool.toolId}`}
                    onChange={(_, data) =>
                      setToolConfirmDraft((prev) =>
                        prev ? { ...prev, confirmed: Boolean(data.checked) } : null,
                      )
                    }
                  />
                  <div className="visual-dict-action-row">
                    <Button
                      type="button"
                      size="small"
                      appearance="primary"
                      icon={<FluentIcon name="check" />}
                      disabled={
                        !toolConfirmDraft.confirmed ||
                        !SHA256_HEX_RE.test(toolConfirmDraft.sha256.trim().toLowerCase())
                      }
                      data-testid={`local-tool-confirm-submit-${tool.toolId}`}
                      onClick={() => void handleConfirmToolDownload(tool)}
                    >
                      {t('visualSettings.toolsConfirmSubmitBtn')}
                    </Button>
                    <Button
                      type="button"
                      size="small"
                      appearance="secondary"
                      onClick={() => setToolConfirmDraft(null)}
                    >
                      {t('visualSettings.toolsConfirmCancelBtn')}
                    </Button>
                  </div>
                </div>
              )}
            </SettingsCard>
          );
        })}
      </SettingsGroup>

      <SettingsGroup
        title={t('visualSettings.autoMosaicsGroupTitle')}
        description={t('visualSettings.autoMosaicsGroupDesc')}
      >
        <SettingsCard
          className="visual-auto-mosaics-card"
          icon={<FluentIcon name="code" />}
          header={t('visualSettings.autoMosaicsPathLabel')}
          description={autoMosaicsHook.executablePath || t('visualSettings.autoMosaicsPathEmpty')}
          data-testid="local-tool-auto-mosaics-card"
          action={
            autoMosaicsHook.enabled ? (
              <Badge appearance="tint" color="informative" size="small">
                {t('visualSettings.autoMosaicsStatusEnabled')}
              </Badge>
            ) : undefined
          }
        />
      </SettingsGroup>
    </>
  );
}
