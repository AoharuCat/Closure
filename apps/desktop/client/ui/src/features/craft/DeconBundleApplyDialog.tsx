import { useEffect, useMemo, useState } from 'react';
import type { PresetHubPackRecord } from '@closure/shared-contracts';
import { Button, Checkbox } from '../../shared/components/fluent';
import { InlineNotice } from '../../shared/components/feedback';
import { AppDialog } from '../../shared/components/shells';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { isShowcaseSandboxProjectLike } from '../../shared/store/deepInquiryRunActions';
import { useToastStore } from '../../shared/store/toastStore';
import { resolveUiAllowAdult } from './craftHubNavigation';
import {
  BUNDLE_APPLY_I18N_PREFIX as K,
  type BundleStepOutcome,
  readDeconBundleJobId,
  readEmbeddedBundleRuler,
  readEmbeddedBundleStyle,
  runBundleRulerStep,
  runBundleStyleStep,
} from './deconBundleApplyHelpers';

export { readDeconBundleJobId };

export interface DeconBundleApplyDialogProps {
  open: boolean;
  onClose: () => void;
  pack: PresetHubPackRecord;
}

export function DeconBundleApplyDialog({ open, onClose, pack }: DeconBundleApplyDialogProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const currentProject = useAppStore((s) => s.currentProject);
  const projectWritingRulesByPath = useAppStore((s) => s.projectWritingRulesByPath);
  const setActivePage = useAppStore((s) => s.setActivePage);
  const showToast = useToastStore((s) => s.showToast);
  const { t } = useI18n(resolvedLocale);

  const deconJobId = useMemo(() => readDeconBundleJobId(pack), [pack]);
  const embeddedStyle = useMemo(() => readEmbeddedBundleStyle(pack), [pack]);
  const embeddedRuler = useMemo(() => readEmbeddedBundleRuler(pack), [pack]);
  const allowAdult = resolveUiAllowAdult(currentProject, projectWritingRulesByPath);
  const isSandbox = isShowcaseSandboxProjectLike(currentProject);
  const blockedByTrack = pack.ratingScope === 'adult_only' && !allowAdult;
  const hasStyleOption = Boolean(deconJobId || embeddedStyle);
  const hasRulerOption = Boolean(deconJobId || embeddedRuler);

  const [applyStyle, setApplyStyle] = useState(hasStyleOption);
  const [applyRuler, setApplyRuler] = useState(hasRulerOption);
  const [applying, setApplying] = useState(false);
  const [results, setResults] = useState<BundleStepOutcome[] | null>(null);

  useEffect(() => {
    if (!open) return;
    setApplyStyle(hasStyleOption);
    setApplyRuler(hasRulerOption);
    setResults(null);
  }, [open, pack.packId, hasStyleOption, hasRulerOption]);

  const handleApply = async () => {
    const projectId = currentProject?.projectId;
    if (
      !currentProject ||
      !projectId ||
      isSandbox ||
      blockedByTrack ||
      applying ||
      (!applyStyle && !applyRuler)
    )
      return;
    setApplying(true);
    try {
      const next: BundleStepOutcome[] = [];
      if (applyStyle) {
        next.push(
          await runBundleStyleStep({
            deconJobId,
            embeddedStyle,
            packName: pack.name,
            projectPath: currentProject.path,
            projectId,
            t,
          }),
        );
      }
      if (applyRuler) {
        next.push(
          await runBundleRulerStep({
            deconJobId,
            embeddedRuler,
            projectPath: currentProject.path,
            projectId,
            t,
          }),
        );
      }
      setResults(next);
      const anyApplied = next.some((item) => item.applied);
      const anyFailed = next.some((item) => item.failed);
      const allSuccess =
        next.length > 0 && next.every((item) => item.applied && item.intent === 'success');
      if (allSuccess) {
        showToast(t(`${K}.doneToast`), 'success');
      } else if (anyApplied) {
        showToast(t(`${K}.partialToast`), 'warning');
      } else if (anyFailed) {
        showToast(t(`${K}.failedToast`), 'error');
      } else {
        showToast(t(`${K}.skippedToast`), 'warning');
      }
    } finally {
      setApplying(false);
    }
  };

  const canApply =
    Boolean(currentProject?.projectId) &&
    !isSandbox &&
    !blockedByTrack &&
    !applying &&
    (applyStyle || applyRuler);

  return (
    <AppDialog
      modalId="decon-bundle-apply-dialog"
      open={open}
      onClose={() => !applying && onClose()}
      size="md"
      iconName="book"
      title={t(`${K}.dialogTitle`)}
      subtitle={t(`${K}.dialogSubtitle`, { project: currentProject?.name ?? '' })}
      data-testid="decon-bundle-apply-dialog"
      footer={
        results ? (
          <>
            <Button
              appearance="secondary"
              onClick={() => {
                setActivePage('writing_rules');
                onClose();
              }}
            >
              {t(`${K}.openWritingRules`)}
            </Button>
            <Button
              appearance="secondary"
              onClick={() => {
                setActivePage('overview');
                onClose();
              }}
            >
              {t(`${K}.openOverview`)}
            </Button>
            <Button appearance="primary" onClick={onClose}>
              {t(`${K}.close`)}
            </Button>
          </>
        ) : (
          <>
            <Button appearance="secondary" disabled={applying} onClick={onClose}>
              {t(`${K}.cancel`)}
            </Button>
            <Button
              appearance="primary"
              disabled={!canApply}
              data-testid="decon-bundle-confirm-btn"
              onClick={() => void handleApply()}
            >
              {t(`${K}.${applying ? 'applying' : 'confirm'}`)}
            </Button>
          </>
        )
      }
    >
      <div className="craft-bundle-apply-body">
        {blockedByTrack && <InlineNotice intent="warning">{t(`${K}.adultBlocked`)}</InlineNotice>}
        {!blockedByTrack && !deconJobId && (
          <InlineNotice intent="warning" compact>
            {t(`${K}.jobUnavailableNotice`)}
          </InlineNotice>
        )}
        {!hasStyleOption && !hasRulerOption && (
          <InlineNotice intent="neutral" compact>
            {t(`${K}.noEmbeddedDataNotice`)}
          </InlineNotice>
        )}
        {!results ? (
          <div className="craft-bundle-apply-options">
            <div className="craft-bundle-apply-option">
              <Checkbox
                checked={applyStyle}
                disabled={!hasStyleOption || blockedByTrack || applying}
                label={t(`${K}.optionStyle`)}
                onChange={(_, data) => setApplyStyle(data.checked === true)}
              />
              <span className="craft-bundle-apply-hint">{t(`${K}.optionStyleHint`)}</span>
            </div>
            <div className="craft-bundle-apply-option">
              <Checkbox
                checked={applyRuler}
                disabled={!hasRulerOption || blockedByTrack || applying}
                label={t(`${K}.optionPlotRuler`)}
                onChange={(_, data) => setApplyRuler(data.checked === true)}
              />
              <span className="craft-bundle-apply-hint">{t(`${K}.optionPlotRulerHint`)}</span>
            </div>
          </div>
        ) : (
          <div className="craft-bundle-apply-results" data-testid="decon-bundle-apply-results">
            {results.map((item) => (
              <InlineNotice key={item.key} intent={item.intent} compact>
                {item.text}
              </InlineNotice>
            ))}
          </div>
        )}
      </div>
    </AppDialog>
  );
}
