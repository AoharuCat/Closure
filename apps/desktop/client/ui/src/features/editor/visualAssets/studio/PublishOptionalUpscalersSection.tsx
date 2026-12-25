import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { OptionalLocalVisualToolId } from '@closure/shared-contracts';
import {
  Badge,
  Button,
  FluentIcon,
  makeStyles,
  MessageBar,
  MessageBarBody,
  MessageBarTitle,
  shorthands,
} from '../../../../shared/components/fluent';
import {
  formatRedactedExecutablePath,
  isOptionalVisualToolVulkanBlocked,
  resolveVulkanPrecheckReasonKey,
  supportsCustomLocalVisualToolExecutable,
} from '../../../../shared/api/optionalVisualToolHelpers';
import type { OptionalLocalVisualToolStatusWithMeta } from '../../../../shared/api/visualStudioApi';
import { useAppStore } from '../../../../shared/store/appStore';

import { useVisualStudioStore } from '../../../../shared/store/visualStudioStore';
const usePublishToolStyles = makeStyles({
  toolStack: {
    display: 'flex',
    flexDirection: 'column',
    rowGap: 'var(--space-xs)',
  },
  vulkanBanner: {
    marginTop: 'var(--space-3xs)',
  },
  customToolRow: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    columnGap: 'var(--space-sm)',
    rowGap: 'var(--space-xs)',
    paddingTop: 'var(--space-xs)',
    paddingBottom: 'var(--space-xs)',
    paddingLeft: 'var(--space-sm)',
    paddingRight: 'var(--space-sm)',
    borderRadius: 'var(--radius-sm)',
    ...shorthands.border('1px', 'solid', 'var(--border-subtle)'),
    backgroundColor: 'var(--surface-container-low)',
  },
  customToolInfo: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: 'var(--space-xs)',
    rowGap: 'var(--space-3xs)',
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '180px',
  },
  customToolName: {
    fontSize: 'var(--text-xs)',
    fontWeight: 600,
    color: 'var(--on-surface)',
  },
  customToolPath: {
    fontFamily: 'var(--font-mono)',
    fontSize: 'var(--text-xs)',
    color: 'var(--on-surface-variant)',
    wordBreak: 'break-all',
  },
  customToolActions: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: 'var(--space-xs)',
    rowGap: 'var(--space-3xs)',
  },
});

export interface PublishOptionalUpscalersSectionProps {
  upscalers: OptionalLocalVisualToolStatusWithMeta[];
  readyUpscalers: OptionalLocalVisualToolStatusWithMeta[];
  busy: boolean;
  onResultNotice: (msg: string) => void;
  onErrorNotice: (msg: string) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

export function PublishOptionalUpscalersSection({
  upscalers,
  readyUpscalers,
  busy,
  onResultNotice,
  onErrorNotice,
  t,
}: PublishOptionalUpscalersSectionProps) {
  const publishStyles = usePublishToolStyles();
  const pickVisualOptionalToolPath = useVisualStudioStore((s) => s.pickVisualOptionalToolPath);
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

  const vulkanBlockedUpscalers = useMemo(
    () => upscalers.filter((tool) => isOptionalVisualToolVulkanBlocked(tool)),
    [upscalers],
  );
  const pickableUpscalers = useMemo(
    () => upscalers.filter((tool) => supportsCustomLocalVisualToolExecutable(tool.toolId)),
    [upscalers],
  );

  const handleUpdateUpscalerPath = useCallback(
    async (tool: OptionalLocalVisualToolStatusWithMeta, clear?: boolean) => {
      const seq = (toolPickSeqRef.current.get(tool.toolId) ?? 0) + 1;
      toolPickSeqRef.current.set(tool.toolId, seq);
      setPickingToolIds((prev) => new Set(prev).add(tool.toolId));
      onResultNotice('');
      onErrorNotice('');
      try {
        const input = clear
          ? { toolId: tool.toolId, clear: true as const }
          : { toolId: tool.toolId };
        const picked = await pickVisualOptionalToolPath?.(input);
        if (!mountedRef.current || toolPickSeqRef.current.get(tool.toolId) !== seq) return;
        if (!picked) {
          const reason = useVisualStudioStore.getState().visualProfileError;
          if (reason) {
            onErrorNotice(
              t(
                clear
                  ? 'imageStudio.workbench.publish.toolClearFailed'
                  : 'imageStudio.workbench.publish.toolPickFailed',
                { name: tool.meta.name, reason },
              ),
            );
          }
          return;
        }
        if (picked.canceled) return;
        if (picked.cleared || clear) {
          onResultNotice(
            t('imageStudio.workbench.publish.toolClearSuccess', { name: tool.meta.name }),
          );
        } else {
          onResultNotice(
            t('imageStudio.workbench.publish.toolPickSuccess', {
              name: tool.meta.name,
              path: formatRedactedExecutablePath(picked.customExecutablePath),
            }),
          );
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
    },
    [onErrorNotice, onResultNotice, pickVisualOptionalToolPath, t],
  );

  if (upscalers.length === 0) return null;

  return (
    <>
      <div className={publishStyles.toolStack}>
        <div className="vs-row">
          {upscalers.map((tool) => {
            const vulkanBlocked = isOptionalVisualToolVulkanBlocked(tool);
            const hasCustom = Boolean(
              tool.customExecutablePath && tool.customExecutablePath.trim(),
            );
            const customInvalid = hasCustom && !tool.installed && tool.state === 'error';
            const ready = tool.installed && tool.executableReady !== false && !vulkanBlocked;
            const reinstall = tool.installed && tool.executableReady === false;
            const pending =
              tool.downloadAvailable === false ||
              tool.calibrationStatus === 'pending_sha256_calibration';
            const color = vulkanBlocked
              ? 'warning'
              : customInvalid
                ? 'danger'
                : ready
                  ? 'success'
                  : reinstall || pending
                    ? 'warning'
                    : 'subtle';
            const label = vulkanBlocked
              ? t('imageStudio.workbench.publish.toolVulkanUnavailable')
              : customInvalid
                ? t('imageStudio.workbench.publish.toolCustomPathInvalid')
                : ready
                  ? hasCustom
                    ? t('imageStudio.workbench.publish.toolReadyCustom')
                    : t('imageStudio.workbench.publish.toolReady')
                  : reinstall
                    ? t('imageStudio.workbench.publish.toolReinstallRequired')
                    : pending
                      ? t('imageStudio.workbench.publish.toolPendingCalibration')
                      : t('imageStudio.workbench.publish.toolDownloadable');
            return (
              <Badge
                key={tool.toolId}
                size="small"
                appearance="tint"
                color={color}
                data-testid={`vs-publish-tool-badge-${tool.toolId}`}
              >
                {`${tool.meta.name}: ${label}`}
              </Badge>
            );
          })}
        </div>

        {vulkanBlockedUpscalers.map((tool) => (
          <MessageBar
            key={`vulkan-${tool.toolId}`}
            intent="warning"
            layout="multiline"
            className={publishStyles.vulkanBanner}
            data-testid={`vs-publish-vulkan-warning-${tool.toolId}`}
          >
            <MessageBarBody>
              <MessageBarTitle>
                {t('imageStudio.workbench.publish.vulkanPrecheckTitle', { name: tool.meta.name })}
              </MessageBarTitle>
              {t(resolveVulkanPrecheckReasonKey(tool.vulkanPrecheck?.reasonCode))}
            </MessageBarBody>
          </MessageBar>
        ))}

        {pickableUpscalers.map((tool) => {
          const hasCustom = Boolean(tool.customExecutablePath && tool.customExecutablePath.trim());
          const customInvalid = hasCustom && !tool.installed && tool.state === 'error';
          const isPicking = pickingToolIds.has(tool.toolId);
          return (
            <div
              key={`picker-${tool.toolId}`}
              className={publishStyles.customToolRow}
              data-testid={`vs-publish-tool-picker-${tool.toolId}`}
            >
              <div className={publishStyles.customToolInfo}>
                <span className={publishStyles.customToolName}>{tool.meta.name}</span>
                {hasCustom ? (
                  <code
                    className={publishStyles.customToolPath}
                    data-testid={`vs-publish-tool-custom-path-${tool.toolId}`}
                  >
                    {formatRedactedExecutablePath(tool.customExecutablePath)}
                  </code>
                ) : (
                  <span className="vs-muted">
                    {t('imageStudio.workbench.publish.toolCustomAvailableBadge')}
                  </span>
                )}
              </div>
              <div className={publishStyles.customToolActions}>
                <Button
                  type="button"
                  size="small"
                  appearance="secondary"
                  icon={<FluentIcon name="openFolder" />}
                  disabled={busy || isPicking}
                  data-testid={`vs-publish-tool-pick-btn-${tool.toolId}`}
                  onClick={() => void handleUpdateUpscalerPath(tool, false)}
                >
                  {hasCustom
                    ? t('imageStudio.workbench.publish.toolChangeLocalBtn')
                    : t('imageStudio.workbench.publish.toolPickLocalBtn')}
                </Button>
                {hasCustom && (
                  <Button
                    type="button"
                    size="small"
                    appearance="subtle"
                    icon={<FluentIcon name="delete" />}
                    disabled={busy || isPicking}
                    data-testid={`vs-publish-tool-clear-btn-${tool.toolId}`}
                    onClick={() => void handleUpdateUpscalerPath(tool, true)}
                  >
                    {t('imageStudio.workbench.publish.toolClearLocalBtn')}
                  </Button>
                )}
              </div>
              {customInvalid && (
                <MessageBar
                  intent="error"
                  layout="multiline"
                  data-testid={`vs-publish-tool-custom-invalid-${tool.toolId}`}
                >
                  <MessageBarBody>
                    {t('imageStudio.workbench.publish.toolCustomPathInvalidNotice')}
                  </MessageBarBody>
                </MessageBar>
              )}
            </div>
          );
        })}
      </div>

      {readyUpscalers.length === 0 && (
        <p className="vs-muted" data-testid="vs-publish-upscaler-guidance">
          {t(
            upscalers.some((tool) => tool.installed && tool.executableReady === false)
              ? 'imageStudio.workbench.publish.upscalerReinstallGuidance'
              : vulkanBlockedUpscalers.length === upscalers.length
                ? 'imageStudio.workbench.publish.upscalerVulkanBlockedGuidance'
                : upscalers.every(
                      (tool) =>
                        tool.downloadAvailable === false ||
                        tool.calibrationStatus === 'pending_sha256_calibration',
                    )
                  ? 'imageStudio.workbench.publish.upscalerPendingCalibrationGuidance'
                  : 'imageStudio.workbench.publish.upscalerInstallGuidance',
          )}
        </p>
      )}
    </>
  );
}
