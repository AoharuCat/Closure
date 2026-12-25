/**
 * Wave 10 Batch 10.2 · 跨书个人预设包右侧详情面板内容。
 * 支持查看详情、复用指引、复制/导出 JSON 与带确认删除。
 */
import { useMemo, useState } from 'react';
import type { PresetHubPackRecord } from '@closure/shared-contracts';
import {
  Badge,
  Button,
  DangerButton,
  FluentIcon,
  MessageBar,
  MessageBarBody,
  Tooltip,
} from '../../shared/components/fluent';
import { InlineNotice } from '../../shared/components/feedback';
import { CopyIconButton } from '../../shared/components/motion';
import { presetHubApi } from '../../shared/api/presetHubApi';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useDeconStore } from '../../shared/store/deconStore';
import { useConfirmStore } from '../../shared/store/confirmStore';
import { isShowcaseSandboxProjectLike } from '../../shared/store/deepInquiryRunActions';
import { useToastStore } from '../../shared/store/toastStore';
import { resolveUiAllowAdult } from './craftHubNavigation';
import { CraftPackBundleSummary } from './CraftPackBundleSummary';
import { DeconBundleApplyDialog, readDeconBundleJobId } from './DeconBundleApplyDialog';
import { isDeconBundlePack, packKindLabel } from './CraftPacksView';

export interface CraftPackDetailProps {
  pack: PresetHubPackRecord;
  onDeleted: () => void;
}

export function CraftPackDetail({ pack, onDeleted }: CraftPackDetailProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const currentProject = useAppStore((s) => s.currentProject);
  const projectWritingRulesByPath = useAppStore((s) => s.projectWritingRulesByPath);
  const { t } = useI18n(resolvedLocale);
  const showToast = useToastStore((s) => s.showToast);
  const [deleting, setDeleting] = useState(false);
  const [applyOpen, setApplyOpen] = useState(false);

  const isBundle = isDeconBundlePack(pack);
  const deconJobId = useMemo(
    () => (isBundle ? readDeconBundleJobId(pack) : null),
    [isBundle, pack],
  );
  const allowAdult = resolveUiAllowAdult(currentProject, projectWritingRulesByPath);
  const isSandbox = isShowcaseSandboxProjectLike(currentProject);
  const blockedByTrack = isBundle && pack.ratingScope === 'adult_only' && !allowAdult;
  const applyDisabled = !currentProject || isSandbox || blockedByTrack;
  const applyDisabledHint = !currentProject
    ? t('craft.hub.packs.applyBundle.noProjectHint')
    : isSandbox
      ? t('craft.hub.packs.applyBundle.sandboxHint')
      : blockedByTrack
        ? t('craft.hub.packs.applyBundle.adultBlocked')
        : undefined;

  const formattedJson = useMemo(() => JSON.stringify(pack, null, 2), [pack]);
  const reuseHintKey = isBundle
    ? 'craft.hub.packs.reuseHint.decon_bundle'
    : `craft.hub.packs.reuseHint.${pack.kind}`;

  const handleCopyJson = async (): Promise<boolean> => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error('clipboard-unavailable');
      await navigator.clipboard.writeText(formattedJson);
      showToast(t('craft.hub.packs.copiedToast'), 'success');
      return true;
    } catch (err) {
      console.warn('CraftPackDetail: clipboard write failed', err);
      showToast(t('craft.hub.packs.copyFailedToast'), 'error');
      return false;
    }
  };

  const handleExportFile = () => {
    try {
      const blob = new Blob([formattedJson], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `${pack.packId}.json`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
      showToast(t('craft.hub.packs.exportedToast', { name: pack.name }), 'success');
    } catch {
      void handleCopyJson();
    }
  };

  const handleDelete = async () => {
    if (deleting) return;
    const confirmed = await useConfirmStore.getState().requestConfirm({
      title: t('craft.hub.packs.deleteConfirmTitle'),
      message: t('craft.hub.packs.deleteConfirmMessage', { name: pack.name }),
      confirmLabel: t('craft.hub.packs.deleteAction'),
      variant: 'danger',
    });
    if (!confirmed) return;
    setDeleting(true);
    try {
      const res = await presetHubApi.deletePack({ packId: pack.packId });
      if (res.ok) {
        showToast(t('craft.hub.packs.deletedToast', { name: pack.name }), 'success');
        onDeleted();
      } else {
        showToast(t('craft.hub.packs.deleteFailedToast', { message: res.error ?? '' }), 'error');
      }
    } finally {
      setDeleting(false);
    }
  };

  const updatedLabel = (() => {
    try {
      return new Date(pack.updatedAt).toLocaleString(resolvedLocale || undefined);
    } catch {
      return pack.updatedAt;
    }
  })();

  return (
    <div className="craft-detail-content craft-hub-detail" data-craft-pack-detail={pack.packId}>
      <div className="craft-hub-detail-toolbar">
        <div className="craft-hub-detail-badges">
          <Badge size="small" appearance="tint" color="brand">
            {packKindLabel(pack, t)}
          </Badge>
          {pack.sourceProjectName && (
            <Badge size="small" appearance="tint" color="subtle">
              {t('craft.hub.packs.fromProject', { project: pack.sourceProjectName })}
            </Badge>
          )}
          <Badge size="small" appearance="tint" color="subtle">
            {updatedLabel}
          </Badge>
        </div>
        <div className="craft-hub-detail-actions craft-pack-detail-actions">
          {isBundle && (currentProject !== null || deconJobId) && (
            <div className="craft-pack-detail-actions-row">
              {currentProject !== null && (
                <Tooltip
                  label={applyDisabledHint ?? t('craft.hub.packs.applyBundle.trigger')}
                  placement="bottom"
                >
                  <Button
                    type="button"
                    size="small"
                    appearance="primary"
                    icon={<FluentIcon name="send" />}
                    disabled={applyDisabled}
                    onClick={() => setApplyOpen(true)}
                    data-craft-pack-action="apply-bundle"
                  >
                    {t('craft.hub.packs.applyBundle.trigger')}
                  </Button>
                </Tooltip>
              )}
              {deconJobId && (
                <Button
                  type="button"
                  size="small"
                  appearance="secondary"
                  icon={<FluentIcon name="openInNew" />}
                  onClick={() => {
                    useDeconStore.getState().openDeconJob(deconJobId);
                  }}
                  data-craft-pack-action="locate-decon-job"
                >
                  {t('craft.hub.packs.applyBundle.locateSession')}
                </Button>
              )}
            </div>
          )}
          <div className="craft-pack-detail-actions-row">
            <CopyIconButton
              iconOnly={false}
              tooltip={false}
              size="small"
              appearance="secondary"
              label={t('craft.hub.packs.copyAction')}
              copiedLabel={t('craft.hub.packs.copiedToast')}
              onCopy={handleCopyJson}
              data-craft-pack-action="copy"
            />
            <Button
              type="button"
              size="small"
              appearance="secondary"
              icon={<FluentIcon name="download" />}
              onClick={handleExportFile}
              data-craft-pack-action="export"
            >
              {t('craft.hub.packs.exportAction')}
            </Button>
            <DangerButton
              type="button"
              size="small"
              icon={<FluentIcon name="delete" />}
              disabled={deleting}
              onClick={() => {
                void handleDelete();
              }}
              data-craft-pack-action="delete"
            >
              {t('craft.hub.packs.deleteAction')}
            </DangerButton>
          </div>
        </div>
      </div>

      {pack.description && <p className="craft-hub-detail-summary">{pack.description}</p>}

      {pack.genreTags.length > 0 && (
        <div className="craft-hub-row-tags">
          {pack.genreTags.map((tag) => (
            <span key={tag} className="materials-chip materials-chip--tier">
              {tag}
            </span>
          ))}
        </div>
      )}

      {blockedByTrack && (
        <InlineNotice intent="warning" data-testid="decon-bundle-adult-blocked">
          {t('craft.hub.packs.applyBundle.adultBlocked')}
        </InlineNotice>
      )}

      <MessageBar intent="info">
        <MessageBarBody>{t(reuseHintKey)}</MessageBarBody>
      </MessageBar>

      {isBundle ? (
        <CraftPackBundleSummary pack={pack} t={t} />
      ) : (
        <div className="craft-pack-payload-box">
          <span className="materials-form-label">{t('craft.hub.packs.payloadLabel')}</span>
          <pre className="craft-pack-payload" data-craft-pack-payload="true">
            {JSON.stringify(pack.payload, null, 2)}
          </pre>
        </div>
      )}
      {isBundle && (
        <DeconBundleApplyDialog open={applyOpen} onClose={() => setApplyOpen(false)} pack={pack} />
      )}
    </div>
  );
}
