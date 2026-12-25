/** 新建拆解向导（Fluent Dialog 模态覆盖层：选材 → 范围/维度 → 模型与预算 → 预估启动）。 */
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  DECON_DEFAULT_CONCURRENCY,
  DECON_STYLE_EXEMPLARS_DIM,
  DEFAULT_DECON_SCOPE,
  type DeconScopeConfig,
  type DeconTier,
  type MaterialSummary,
  type ModelRef,
} from '@closure/shared-contracts';
import {
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  FluentIcon,
  useId,
} from '../../shared/components/fluent';
import { useDialogMotion } from '../../shared/components/settings/useDialogMotion';
import { useModalStackRegistration } from '../../shared/store/modalStackStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useDeconStore } from '../../shared/store/deconStore';
import { useToastStore } from '../../shared/store/toastStore';
import { listMaterials } from '../../shared/api/materials';
import {
  deconDimensionSelectionIsValid,
  deconDeepPrefilledDimensions,
  deconEligibleMaterials,
  deconEstimateRows,
  parseDeconBudgetInput,
} from './deconView';
import type { DeconWizardMode } from './DeconModeSelector';
import { estimateDeconScopeHit } from './DeconScopeSelector';
import { DeconWizardEstimateStep, DeconWizardFormSteps } from './DeconWizardSteps';

export function DeconNewJobWizard({
  open = true,
  onClose,
}: {
  open?: boolean;
  onClose: () => void;
}) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);
  const currentProject = useAppStore((s) => s.currentProject);
  const createDeconJob = useDeconStore((s) => s.createDeconJob);
  const startDeconJob = useDeconStore((s) => s.startDeconJob);
  const openSettingsSection = useAppStore((s) => s.openSettingsSection);
  const navigateToGlobalOrWorkspacePage = useAppStore((s) => s.navigateToGlobalOrWorkspacePage);
  const materialIntent = useDeconStore((s) => s.deconMaterialIntent);
  const consumeDeconMaterialIntent = useDeconStore((s) => s.consumeDeconMaterialIntent);
  const clearDeconMaterialIntent = useDeconStore((s) => s.clearDeconMaterialIntent);
  const showToast = useToastStore((s) => s.showToast);
  const titleId = useId('decon-wizard-title');
  const motion = useDialogMotion(open);

  const [materialId, setMaterialId] = useState('');
  const [wizardMode, setWizardMode] = useState<DeconWizardMode>('style_only');
  const [tier, setTier] = useState<DeconTier>('coarse');
  const [dims, setDims] = useState<string[]>([]);
  const [scope, setScope] = useState<DeconScopeConfig>(DEFAULT_DECON_SCOPE);
  const [concurrency, setConcurrency] = useState<number>(DECON_DEFAULT_CONCURRENCY);
  const [extractionOverride, setExtractionOverride] = useState<ModelRef | undefined>(undefined);
  const [reviewGates, setReviewGates] = useState(true);
  const [budgetInput, setBudgetInput] = useState('');
  const [busy, setBusy] = useState(false);
  useModalStackRegistration('decon-new-job-wizard', open, 'dialog', () => {
    if (!busy) onClose();
  });
  const [dimPreviewOpen, setDimPreviewOpen] = useState(false);
  const [created, setCreated] = useState<{
    jobId: string;
    totalTokens: number;
    rows: ReturnType<typeof deconEstimateRows>;
  } | null>(null);

  const [pool, setPool] = useState<MaterialSummary[] | null>(null);
  const projectId = currentProject?.projectId ?? null;
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setPool(null);
    (async () => {
      try {
        const merged = [...(await listMaterials({ scope: 'global' }))];
        if (projectId !== null) {
          merged.push(...(await listMaterials({ scope: 'project', projectId })));
        }
        const byId = new Map<string, MaterialSummary>();
        for (const m of merged) byId.set(m.materialId, m);
        if (!cancelled) setPool([...byId.values()]);
      } catch {
        if (!cancelled) setPool([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, projectId]);

  const { eligible, excluded } = useMemo(() => deconEligibleMaterials(pool ?? []), [pool]);
  const selectedMaterial = eligible.find((m) => m.materialId === materialId);

  useEffect(() => {
    if (!open || pool === null || materialIntent === null) return;
    const projectMatches =
      materialIntent.scope !== 'project' ||
      (projectId !== null && materialIntent.projectId === projectId);
    const target = projectMatches
      ? eligible.find((m) => m.materialId === materialIntent.materialId)
      : undefined;
    if (target !== undefined) setMaterialId(target.materialId);
    consumeDeconMaterialIntent();
  }, [open, pool, materialIntent, projectId, eligible, consumeDeconMaterialIntent]);

  const prevProjectIdRef = useRef(projectId);
  useEffect(() => {
    if (prevProjectIdRef.current === projectId) return;
    prevProjectIdRef.current = projectId;
    setMaterialId('');
    setScope(DEFAULT_DECON_SCOPE);
    if (open) clearDeconMaterialIntent();
  }, [open, projectId, clearDeconMaterialIntent]);

  const prevOpenRef = useRef(open);
  useEffect(() => {
    const justOpened = open && !prevOpenRef.current;
    prevOpenRef.current = open;
    if (!justOpened) return;
    setMaterialId('');
    setWizardMode('style_only');
    setTier('coarse');
    setDims([]);
    setScope(DEFAULT_DECON_SCOPE);
    setConcurrency(DECON_DEFAULT_CONCURRENCY);
    setExtractionOverride(undefined);
    setReviewGates(true);
    setBudgetInput('');
    setDimPreviewOpen(false);
    setCreated(null);
    setBusy(false);
  }, [open]);

  const switchTier = (next: DeconTier) => {
    if (next === tier) return;
    setTier(next);
    setDims(next === 'deep' ? deconDeepPrefilledDimensions() : []);
  };

  const toggleDim = (id: string) => {
    setDims((current) =>
      current.includes(id) ? current.filter((d) => d !== id) : [...current, id],
    );
  };

  const isStyleOnly = wizardMode === 'style_only';
  const dimsValid = isStyleOnly ? true : deconDimensionSelectionIsValid(tier, dims);
  const scopeError = estimateDeconScopeHit(
    scope,
    selectedMaterial?.chapterCount ?? 0,
    selectedMaterial?.charCount ?? 0,
  ).errorKey;
  const canCreate =
    !busy && materialId !== '' && dimsValid && scopeError === null && created === null;

  const handleOpenModelSettings = () => {
    onClose();
    openSettingsSection('model');
  };

  const handleCreate = async () => {
    if (!canCreate) return;
    const parsedBudget = parseDeconBudgetInput(budgetInput);
    if (!parsedBudget.ok) {
      showToast(
        t(parsedBudget.reason === 'nan' ? 'decon.wizard.budgetNaN' : 'decon.wizard.budgetInvalid'),
        'warning',
      );
      return;
    }
    const budget = parsedBudget.budget;
    setBusy(true);
    try {
      const result = await createDeconJob({
        materialId,
        tier: isStyleOnly ? 'coarse' : tier,
        dimensions: isStyleOnly ? [DECON_STYLE_EXEMPLARS_DIM] : dims,
        reviewCheckpoints: isStyleOnly ? false : reviewGates,
        scope,
        concurrency,
        ...(extractionOverride !== undefined
          ? { modelOverrides: { extraction: extractionOverride } }
          : {}),
        ...(budget !== null ? { budget: { totalTokens: Math.round(budget) } } : {}),
      });
      if (!result.ok) {
        showToast(t('decon.wizard.createFailed', { message: result.message }), 'error');
        return;
      }
      setCreated({
        jobId: result.job.jobId,
        totalTokens: result.estimate.totalTokens,
        rows: deconEstimateRows(result.estimate, result.inheritedP1),
      });
    } catch (err) {
      showToast(
        t('decon.wizard.createFailed', {
          message: err instanceof Error ? err.message : String(err),
        }),
        'error',
      );
    } finally {
      setBusy(false);
    }
  };

  const handleStart = async () => {
    if (created === null || busy) return;
    setBusy(true);
    onClose();
    try {
      const result = await startDeconJob(created.jobId);
      if (result.ok) {
        showToast(result.noop ? t('decon.toast.startNoop') : t('decon.toast.started'), 'success');
      } else {
        showToast(t('decon.toast.startFailed', { message: result.message }), 'error');
      }
    } catch (err) {
      showToast(
        t('decon.toast.startFailed', { message: err instanceof Error ? err.message : String(err) }),
        'error',
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      modalType="modal"
      {...motion.dialog}
      onOpenChange={(_event, data) => {
        if (!data.open) onClose();
      }}
    >
      <DialogSurface
        {...motion.surface}
        className="closure-global-dialog closure-global-dialog--lg decon-modal-body materials-form"
        aria-labelledby={titleId}
        data-decon-wizard="true"
      >
        <DialogBody className="decon-wizard-body">
          <div className="decon-wizard-header">
            <DialogTitle className="materials-form-title decon-wizard-title" id={titleId}>
              {t('decon.wizard.title')}
            </DialogTitle>
            <Button
              size="small"
              appearance="subtle"
              icon={<FluentIcon name="close" />}
              aria-label={t('decon.wizard.cancel')}
              onClick={onClose}
              data-decon-action="wizard-close"
            />
          </div>

          <DialogContent className="decon-wizard-content">
            {created === null ? (
              <DeconWizardFormSteps
                pool={pool}
                eligible={eligible}
                excluded={excluded}
                materialId={materialId}
                selectedMaterial={selectedMaterial}
                onSelectMaterial={setMaterialId}
                wizardMode={wizardMode}
                onWizardModeChange={setWizardMode}
                tier={tier}
                onSwitchTier={switchTier}
                dims={dims}
                onToggleDim={toggleDim}
                dimsValid={dimsValid}
                dimPreviewOpen={dimPreviewOpen}
                onToggleDimPreview={() => setDimPreviewOpen((v) => !v)}
                scope={scope}
                onScopeChange={setScope}
                concurrency={concurrency}
                onConcurrencyChange={setConcurrency}
                extractionOverride={extractionOverride}
                onExtractionOverrideChange={setExtractionOverride}
                onOpenModelSettings={handleOpenModelSettings}
                reviewGates={reviewGates}
                onToggleReviewGates={() => setReviewGates((v) => !v)}
                budgetInput={budgetInput}
                onBudgetInputChange={setBudgetInput}
                t={t}
              />
            ) : (
              <DeconWizardEstimateStep
                rows={created.rows}
                totalTokens={created.totalTokens}
                t={t}
              />
            )}
          </DialogContent>

          <DialogActions className="decon-wizard-actions">
            <Button appearance="secondary" onClick={onClose}>
              {t('decon.wizard.cancel')}
            </Button>
            {created === null && pool !== null && eligible.length === 0 && (
              <Button
                appearance="secondary"
                icon={<FluentIcon name="library" />}
                onClick={() => {
                  onClose();
                  navigateToGlobalOrWorkspacePage('materials');
                }}
                data-decon-action="wizard-open-materials"
              >
                {t('decon.emptyState.goMaterialsBtn')}
              </Button>
            )}
            {created === null ? (
              <Button
                appearance="primary"
                disabled={!canCreate}
                onClick={() => {
                  void handleCreate();
                }}
                data-decon-action="create"
              >
                {t('decon.wizard.create')}
              </Button>
            ) : (
              <Button
                appearance="primary"
                icon={<FluentIcon name="play" />}
                disabled={busy}
                onClick={() => {
                  void handleStart();
                }}
                data-decon-action="start"
              >
                {t('decon.wizard.start')}
              </Button>
            )}
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
