/**
 * 新建拆解向导（E10.3b W6，design §8 ①②——共享 Fluent Dialog 模态覆盖层）。
 *
 * 流程：材料选择（materials 读侧——F-12 过滤：low-confidence 分章/零章排除 + 提示先重摄取
 * 或校对）→ 档位三卡（粗拆/细拆/深度）→ 维度选择器（DECON_DIMENSIONS 目录渲染；**粗拆档
 * 只显示风格维**〔拍板②〕/ 细拆手艺维 1-3 + style 不计 / 深度预填全 12）→ 人审闸门开关
 * （默认开——拍板①）→ 预算可选 → create 回执**成本预估卡**（byPass 明细 + P1 复用打折
 * 标记——F-07）→ 启动。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { DECON_DIMENSIONS, type DeconTier, type MaterialSummary } from '@closure/shared-contracts';
import {
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  FluentIcon,
  Input,
  Select,
  useId,
} from '../../shared/components/fluent';
import { useDialogMotion } from '../../shared/components/settings/useDialogMotion';
import { useModalStackRegistration } from '../../shared/store/modalStackStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useToastStore } from '../../shared/store/toastStore';
import { listMaterials } from '../../shared/api/materials';
import {
  deconDimensionGranularityKey,
  deconDimensionLabelKey,
  deconDimensionSelectionIsValid,
  deconDimensionsForTier,
  deconDeepPrefilledDimensions,
  deconEligibleMaterials,
  deconEstimateNoteKey,
  deconEstimateRows,
  deconPassLabel,
  parseDeconBudgetInput,
} from './deconView';

const DECON_TIERS: ReadonlyArray<DeconTier> = ['coarse', 'fine', 'deep'];

export function DeconNewJobWizard({ onClose }: { onClose: () => void }) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);
  const currentProject = useAppStore((s) => s.currentProject);
  const createDeconJob = useAppStore((s) => s.createDeconJob);
  const startDeconJob = useAppStore((s) => s.startDeconJob);
  const materialIntent = useAppStore((s) => s.deconMaterialIntent);
  const consumeDeconMaterialIntent = useAppStore((s) => s.consumeDeconMaterialIntent);
  const clearDeconMaterialIntent = useAppStore((s) => s.clearDeconMaterialIntent);
  const showToast = useToastStore((s) => s.showToast);
  const titleId = useId('decon-wizard-title');
  const motion = useDialogMotion(true);

  // ── 表单态 ──
  const [materialId, setMaterialId] = useState('');
  const [tier, setTier] = useState<DeconTier>('coarse');
  const [dims, setDims] = useState<string[]>([]);
  const [reviewGates, setReviewGates] = useState(true);
  const [budgetInput, setBudgetInput] = useState('');
  const [busy, setBusy] = useState(false);
  useModalStackRegistration('decon-new-job-wizard', true, 'dialog', () => {
    if (!busy) onClose();
  });
  const [dimPreviewOpen, setDimPreviewOpen] = useState(false);
  const [created, setCreated] = useState<{
    jobId: string;
    totalTokens: number;
    rows: ReturnType<typeof deconEstimateRows>;
  } | null>(null);

  // ── 材料池（两车道合并 by id——F-12 过滤归 deconView 纯函数）──
  const [pool, setPool] = useState<MaterialSummary[] | null>(null);
  const projectId = currentProject?.projectId ?? null;
  useEffect(() => {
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
  }, [projectId]);

  const { eligible, excluded } = useMemo(() => deconEligibleMaterials(pool ?? []), [pool]);

  // ── F8 预填意图消费（一次性）──
  useEffect(() => {
    if (pool === null || materialIntent === null) return;
    const projectMatches =
      materialIntent.scope !== 'project' ||
      (projectId !== null && materialIntent.projectId === projectId);
    const target = projectMatches
      ? eligible.find((m) => m.materialId === materialIntent.materialId)
      : undefined;
    if (target !== undefined) setMaterialId(target.materialId);
    consumeDeconMaterialIntent();
  }, [pool, materialIntent, projectId, eligible, consumeDeconMaterialIntent]);

  // ── F8 项目切换 belt：作废向导本地已选材料 + 清未消费意图 ──
  const prevProjectIdRef = useRef(projectId);
  useEffect(() => {
    if (prevProjectIdRef.current === projectId) return;
    prevProjectIdRef.current = projectId;
    setMaterialId('');
    clearDeconMaterialIntent();
  }, [projectId, clearDeconMaterialIntent]);

  const switchTier = (next: DeconTier) => {
    if (next === tier) return;
    setTier(next);
    setDims(next === 'deep' ? deconDeepPrefilledDimensions() : []);
  };

  const visibleDims = deconDimensionsForTier(tier);
  const dimsValid = deconDimensionSelectionIsValid(tier, dims);
  const craftCount = dims.filter((d) => d !== 'style').length;
  const craftDimCatalog = useMemo(() => DECON_DIMENSIONS.filter((d) => d.id !== 'style'), []);

  const toggleDim = (id: string) => {
    setDims((current) =>
      current.includes(id) ? current.filter((d) => d !== id) : [...current, id],
    );
  };

  const canCreate = !busy && materialId !== '' && dimsValid && created === null;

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
        tier,
        dimensions: dims,
        reviewCheckpoints: reviewGates,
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
    }
  };

  return (
    <Dialog
      open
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
              <>
                {/* ── 第 1 步：选择材料 ── */}
                <section className="decon-wizard-section">
                  <div className="decon-stephead" data-decon-step="material">
                    <span className="decon-step-badge">1</span>
                    <span>{t('decon.wizard.stepMaterial')}</span>
                  </div>
                  <label className="materials-form-field">
                    <span className="materials-form-label">{t('decon.wizard.material')}</span>
                    <Select
                      className="materials-form-select"
                      value={materialId}
                      onChange={(e) => setMaterialId(e.target.value)}
                      data-decon-field="material"
                    >
                      <option value="">
                        {pool === null
                          ? t('decon.list.loading')
                          : t('decon.wizard.materialPlaceholder')}
                      </option>
                      {eligible.map((m) => (
                        <option key={m.materialId} value={m.materialId}>
                          {t('decon.wizard.materialOption', {
                            name: m.name,
                            chapters: m.chapterCount,
                          })}
                        </option>
                      ))}
                    </Select>
                  </label>
                  {pool !== null && eligible.length === 0 && (
                    <div
                      className="materials-empty decon-wizard-note"
                      data-decon-material-empty="true"
                    >
                      {t('decon.wizard.materialEmpty')}
                    </div>
                  )}
                  {excluded.length > 0 && (
                    <div
                      className="materials-form-loading decon-wizard-note"
                      data-decon-material-excluded={excluded.length}
                    >
                      {t('decon.wizard.materialExcludedHint', { count: excluded.length })}
                    </div>
                  )}
                </section>

                {/* ── 第 2 步：目标与维度 ── */}
                <section className="decon-wizard-section">
                  <div className="decon-stephead" data-decon-step="goal">
                    <span className="decon-step-badge">2</span>
                    <span>{t('decon.wizard.stepGoal')}</span>
                  </div>
                  <span className="materials-form-label">{t('decon.wizard.tier')}</span>
                  <div className="decon-tiercards">
                    {DECON_TIERS.map((id) => (
                      <button
                        key={id}
                        type="button"
                        aria-pressed={tier === id}
                        className={`decon-tiercard${tier === id ? ' is-active' : ''}`}
                        onClick={() => switchTier(id)}
                        data-decon-tier={id}
                      >
                        <span className="decon-tiercard-name">{t(`decon.tier.${id}`)}</span>
                        <span className="decon-tiercard-hint">{t(`decon.tier.${id}Hint`)}</span>
                      </button>
                    ))}
                  </div>

                  <span className="materials-form-label decon-wizard-sublabel">
                    {t('decon.wizard.dimensions')}
                  </span>
                  <div className="decon-dimgrid" data-decon-dim-tier={tier}>
                    {visibleDims.map((dim) => (
                      <button
                        key={dim.id}
                        type="button"
                        aria-pressed={dims.includes(dim.id)}
                        className={`materials-crafttag decon-dimchip${dims.includes(dim.id) ? ' is-active' : ''}`}
                        onClick={() => toggleDim(dim.id)}
                        title={t(deconDimensionGranularityKey(dim.id))}
                        data-decon-dim={dim.id}
                      >
                        {t(deconDimensionLabelKey(dim.id))}
                      </button>
                    ))}
                  </div>
                  <div
                    className="materials-form-loading decon-wizard-note"
                    data-decon-dim-hint={tier}
                  >
                    {tier === 'coarse'
                      ? t('decon.wizard.dimCoarseHint')
                      : tier === 'deep'
                        ? t('decon.wizard.dimDeepHint')
                        : t('decon.wizard.dimFineCount', { count: craftCount })}
                  </div>
                  {tier === 'coarse' && (
                    <div
                      className="decon-dimpreview"
                      data-decon-dim-preview={dimPreviewOpen ? 'open' : 'closed'}
                    >
                      <div className="decon-dimpreview-bar">
                        <span className="decon-dimpreview-hint">
                          {t('decon.wizard.dimCoarseMore', { count: craftDimCatalog.length })}
                        </span>
                        <Button
                          size="small"
                          appearance="subtle"
                          icon={<FluentIcon name={dimPreviewOpen ? 'chevronUp' : 'chevronDown'} />}
                          onClick={() => setDimPreviewOpen((v) => !v)}
                          data-decon-action="dim-preview"
                        >
                          {t(
                            dimPreviewOpen
                              ? 'decon.wizard.dimPreviewHide'
                              : 'decon.wizard.dimPreviewShow',
                          )}
                        </Button>
                      </div>
                      {dimPreviewOpen && (
                        <div className="decon-dimpreview-list">
                          {craftDimCatalog.map((dim) => (
                            <div
                              key={dim.id}
                              className="decon-dimpreview-row"
                              data-decon-dim-preview-item={dim.id}
                            >
                              <span className="decon-dimpreview-name">
                                {t(deconDimensionLabelKey(dim.id))}
                              </span>
                              <span className="decon-dimpreview-gran">
                                {t(deconDimensionGranularityKey(dim.id))}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                  {!dimsValid && (
                    <div className="materials-form-error" data-decon-dim-invalid="true">
                      {t('decon.wizard.invalidDims')}
                    </div>
                  )}
                </section>

                {/* ── 第 3 步：预算与确认 ── */}
                <section className="decon-wizard-section">
                  <div className="decon-stephead" data-decon-step="budget">
                    <span className="decon-step-badge">3</span>
                    <span>{t('decon.wizard.stepBudget')}</span>
                  </div>
                  <div
                    className="materials-form-loading decon-wizard-note"
                    data-decon-model-note="true"
                  >
                    {t('decon.wizard.modelNote')}
                  </div>
                  <div className="materials-form-field">
                    <span className="materials-form-label">{t('decon.wizard.reviewGates')}</span>
                    <div>
                      <button
                        type="button"
                        aria-pressed={reviewGates}
                        className={`materials-crafttag decon-dimchip${reviewGates ? ' is-active' : ''}`}
                        onClick={() => setReviewGates((v) => !v)}
                        data-decon-field="review-gates"
                        data-decon-review-gates={reviewGates ? 'on' : 'off'}
                      >
                        {reviewGates ? t('decon.wizard.gatesOn') : t('decon.wizard.gatesOff')}
                      </button>
                    </div>
                  </div>

                  <label className="materials-form-field">
                    <span className="materials-form-label">{t('decon.wizard.budget')}</span>
                    <Input
                      type="number"
                      className="decon-budget-input"
                      placeholder={t('decon.wizard.budgetPlaceholder')}
                      value={budgetInput}
                      onChange={(_e, data) => setBudgetInput(data.value)}
                      input={{ 'data-decon-field': 'budget' } as Record<string, string>}
                    />
                  </label>
                </section>
              </>
            ) : (
              <section className="decon-wizard-section">
                <div className="craft-grouphead">
                  <FluentIcon name="dataUsage" className="craft-grouphead-icon" />
                  <span className="craft-grouphead-name">{t('decon.wizard.estimateTitle')}</span>
                </div>
                <div className="decon-estimate" data-decon-estimate="true">
                  <div className="decon-estimate-note" data-decon-estimate-basis="true">
                    {t('decon.wizard.estimateBasis')}
                  </div>
                  {created.rows.map((row) => {
                    const label = deconPassLabel(row.pass);
                    const passText = [t(label.stemKey), ...label.suffixKeys.map((k) => t(k))].join(
                      '·',
                    );
                    return (
                      <div
                        key={row.pass}
                        className="decon-estimate-row"
                        data-decon-estimate-pass={row.pass}
                      >
                        <div className="decon-estimate-line">
                          <span className="decon-estimate-pass">{passText}</span>
                          <span className="decon-estimate-tokens">
                            {row.tokens.toLocaleString()}
                          </span>
                          {row.inherited && (
                            <span className="materials-badge decon-status-badge decon-status-badge--done materials-badge--ok">
                              {t('decon.wizard.estimateInherited')}
                            </span>
                          )}
                        </div>
                        <div className="decon-estimate-note" data-decon-estimate-note={row.pass}>
                          {t(deconEstimateNoteKey(row.pass))}
                        </div>
                      </div>
                    );
                  })}
                  <div
                    className="decon-estimate-row decon-estimate-row--total"
                    data-decon-estimate-total={created.totalTokens}
                  >
                    <span className="decon-estimate-pass">
                      {t('decon.wizard.estimateTotal', {
                        tokens: created.totalTokens.toLocaleString(),
                      })}
                    </span>
                  </div>
                </div>
              </section>
            )}
          </DialogContent>

          <DialogActions className="decon-wizard-actions">
            <Button appearance="secondary" onClick={onClose}>
              {t('decon.wizard.cancel')}
            </Button>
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
