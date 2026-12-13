import { useEffect, useId, useState } from 'react';
import {
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Field,
  Input,
  Textarea,
  controlSize,
} from '../../shared/components/fluent';
import { useDialogMotion } from '../../shared/components/settings/useDialogMotion';
import { SegmentedControl } from '../../shared/components/SegmentedControl';
import { useModalStackRegistration } from '../../shared/store/modalStackStore';
import { useAppStore } from '../../shared/store/appStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { useForeshadowStructureBridge } from '../foreshadow/ForeshadowAuthorPanel';
import { isSandboxShowcaseMeta, notifySandboxReadonly } from '../tour/sandboxGuard';
import { jumpToOutlineFromStructure } from './outlineJumpBridge';
import {
  applyForwardPlantToRegistry,
  type PriorPlantWindow,
  type TwistFairnessAudit,
} from './twistFairnessModel';

type ForwardForeshadowDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  audit: TwistFairnessAudit;
};

/**
 * Fluent Dialog (`useDialogMotion`) for `[+ 1 键向前补埋伏笔]`.
 * Lists ranked optimal prior chapter/scene windows, writes a linked `plant`
 * promise entry + arrangement + beat, and optionally jumps to that prior
 * chapter/unit in the Outline page.
 */
export function ForwardForeshadowDialog({
  open,
  onOpenChange,
  audit,
}: ForwardForeshadowDialogProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const currentProject = useAppStore((s) => s.currentProject);
  const rawPromiseRegistry = useAppStore((s) => s.creativeFields.promise_registry);
  const updateField = useAppStore((s) => s.updateField);
  const foreshadowBridge = useForeshadowStructureBridge();
  const { t } = useI18n(resolvedLocale);
  const isSandboxShowcase = isSandboxShowcaseMeta(currentProject);
  const titleId = useId();
  const motion = useDialogMotion(open);
  useModalStackRegistration('forward-foreshadow-dialog', open, 'dialog', () => onOpenChange(false));

  const [selectedWindowId, setSelectedWindowId] = useState<string>('');
  const [title, setTitle] = useState('');
  const [summary, setSummary] = useState('');

  useEffect(() => {
    if (!open) return;
    setSelectedWindowId(audit.priorWindows[0]?.id ?? '');
    setTitle(t('sceneDetail.twistFairness.defaultPlantTitle', { label: audit.twistLabel }));
    setSummary(
      audit.disguisers.length > 0
        ? t('sceneDetail.twistFairness.defaultPlantSummaryDisguiser', {
            name: audit.disguisers[0]!.name,
            label: audit.twistLabel,
          })
        : t('sceneDetail.twistFairness.defaultPlantSummary', { label: audit.twistLabel }),
    );
  }, [open, audit, t]);

  const selectedWindow: PriorPlantWindow | undefined =
    audit.priorWindows.find((w) => w.id === selectedWindowId) ?? audit.priorWindows[0];

  const handlePlant = (andJumpToOutline: boolean) => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    if (!selectedWindow || !title.trim()) return;

    const effectiveRegistry = foreshadowBridge?.liveRegistry ?? rawPromiseRegistry;
    const { nextRegistry } = applyForwardPlantToRegistry({
      rawRegistry: effectiveRegistry,
      title: title.trim(),
      summary: summary.trim() || title.trim(),
      window: selectedWindow,
      twistNodeId: audit.twistNodeId,
      twistEpisodeId: audit.twistEpisodeId,
      disguiserIds: audit.disguisers.map((d) => d.id),
    });

    updateField('promise_registry', nextRegistry);
    foreshadowBridge?.syncExternalRegistryMutation?.();
    onOpenChange(false);

    if (andJumpToOutline) {
      jumpToOutlineFromStructure({
        section: 'episode',
        phaseId: selectedWindow.phaseId,
        episodeId: selectedWindow.episodeId,
        episodeIndex: selectedWindow.chapterIndex,
      });
    }
  };

  return (
    <Dialog open={open} onOpenChange={(_, data) => onOpenChange(data.open)} {...motion.dialog}>
      <DialogSurface
        aria-labelledby={titleId}
        className="closure-global-dialog structure-forward-plant-dialog"
        data-dialog="forward-foreshadow-plant"
        {...motion.surface}
      >
        <DialogBody>
          <DialogTitle id={titleId}>{t('sceneDetail.twistFairness.dialogTitle')}</DialogTitle>
          <DialogContent className="structure-forward-plant-dialog__content">
            <p className="structure-forward-plant-dialog__desc">
              {t('sceneDetail.twistFairness.dialogDesc', {
                label: audit.twistLabel,
                count: audit.priorCount,
                required: audit.minRequired,
              })}
            </p>

            <SegmentedControl
              variant="unstyled"
              orientation="vertical"
              className="structure-forward-plant-dialog__windows"
              optionClassName="structure-forward-plant-window"
              activeOptionClassName="structure-forward-plant-window--selected"
              aria-label={t('sceneDetail.twistFairness.windowListLabel')}
              value={selectedWindow?.id}
              onChange={setSelectedWindowId}
              emptyState={
                <p className="structure-forward-plant-dialog__empty">
                  {t('sceneDetail.twistFairness.noPriorWindow')}
                </p>
              }
              options={audit.priorWindows.map((win) => ({
                value: win.id,
                buttonProps: {
                  'data-plant-window-id': win.id,
                  'data-plant-chapter': win.chapterIndex,
                },
                label: (
                  <>
                    <span className="structure-forward-plant-window__main">
                      <strong>
                        {t('structure.workbench.chapterColumn', { n: win.chapterIndex + 1 })}
                      </strong>
                      <span>
                        {win.sceneTitle
                          ? `${win.episodeTitle} · ${win.sceneTitle}`
                          : win.episodeTitle}
                      </span>
                    </span>
                    <span className="structure-forward-plant-window__reason">
                      {t(`sceneDetail.twistFairness.windowReason.${win.reasonTag}`)}
                    </span>
                  </>
                ),
              }))}
            />

            <Field label={t('sceneDetail.twistFairness.plantTitleLabel')} required>
              <Input
                size="small"
                data-field="forward-plant-title"
                value={title}
                onChange={(_, data) => setTitle(data.value)}
              />
            </Field>

            <Field label={t('sceneDetail.twistFairness.plantSummaryLabel')}>
              <Textarea
                size="small"
                rows={3}
                data-field="forward-plant-summary"
                value={summary}
                onChange={(_, data) => setSummary(data.value)}
              />
            </Field>
          </DialogContent>
          <DialogActions>
            <Button
              size={controlSize.compact}
              appearance="secondary"
              onClick={() => onOpenChange(false)}
            >
              {t('structure.ctx.deleteCancel')}
            </Button>
            <Button
              size={controlSize.compact}
              appearance="secondary"
              disabled={!selectedWindow || !title.trim()}
              data-action="confirm-forward-plant-and-jump"
              onClick={() => handlePlant(true)}
            >
              {t('sceneDetail.twistFairness.confirmAndJump')}
            </Button>
            <Button
              size={controlSize.compact}
              appearance="primary"
              disabled={!selectedWindow || !title.trim()}
              data-action="confirm-forward-plant"
              onClick={() => handlePlant(false)}
            >
              {t('sceneDetail.twistFairness.confirmPlant')}
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
