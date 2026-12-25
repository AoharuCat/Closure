import { useEffect, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type {
  DeepInquiryExecutionMode,
  DeepInquiryRuntimeLimits,
  InquiryConsultationView,
  InquiryNodeView,
  InquirySisterCardView,
  LivingGapTreeNodeProjection,
} from '@closure/shared-contracts';
import { useAppStore } from '../../../shared/store/appStore';
import { useDeepInquiryStore } from '../../../shared/store/deepInquiryStore';
import { useI18n } from '../../../shared/i18n/useI18n';
import {
  Button,
  Checkbox,
  Divider,
  Field,
  FluentIcon,
  Input,
  Select,
  Textarea,
} from '../../../shared/components/fluent';
import { FieldError, InlineNotice } from '../../../shared/components/feedback';
import { AppDrawer } from '../../../shared/components/shells/AppDrawer';
import { renderAgentMessageMarkdown } from '../../../shared/utils/markdown';

export type HotPlanOpKind = 'add_card' | 'cancel_card' | 'prune_branch' | 'consult';

export interface HotLimitsAndPlanDrawerProps {
  open: boolean;
  onClose: () => void;
  runId: string;
  currentLimits?: DeepInquiryRuntimeLimits | null;
  currentInstructions?: readonly string[];
  treeNodes?: readonly LivingGapTreeNodeProjection[];
  detailNodes?: readonly InquiryNodeView[];
  cards?: readonly InquirySisterCardView[];
  initialOp?: HotPlanOpKind;
  initialNodeId?: string | null;
  initialCardId?: string | null;
}

function clampLimit(raw: string, fallback: number, min: number, max: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

export function HotLimitsAndPlanDrawer({
  open,
  onClose,
  runId,
  currentLimits,
  currentInstructions,
  treeNodes,
  detailNodes,
  cards,
  initialOp,
  initialNodeId,
  initialCardId,
}: HotLimitsAndPlanDrawerProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { diUpdateLimits, diPlanChange } = useDeepInquiryStore(
    useShallow((s) => ({
      diUpdateLimits: s.diUpdateLimits,
      diPlanChange: s.diPlanChange,
    })),
  );
  const { t } = useI18n(resolvedLocale);

  // Section A: Hot Limits
  const [maxDepth, setMaxDepth] = useState(String(currentLimits?.maxDepth ?? 5));
  const [maxNodes, setMaxNodes] = useState(String(currentLimits?.maxNodes ?? 60));
  const [cardsPerNode, setCardsPerNode] = useState(String(currentLimits?.cardsPerNode ?? 4));
  const [executionMode, setExecutionMode] = useState<DeepInquiryExecutionMode>(
    currentLimits?.executionMode ?? 'guided_per_level',
  );
  const [instructionsText, setInstructionsText] = useState((currentInstructions ?? []).join('\n'));
  const [limitsBusy, setLimitsBusy] = useState(false);
  const [limitsNotice, setLimitsNotice] = useState<string | null>(null);
  const [limitsError, setLimitsError] = useState<string | null>(null);

  // Section B: Live Plan Change & Consult
  const nodeOptions: Array<{ id: string; label: string }> =
    treeNodes && treeNodes.length > 0
      ? treeNodes.map((n) => ({
          id: n.nodeId,
          label: `${t('deepInquiryPanorama.tree.depthGroupTitle', { depth: n.realDepth })} · ${n.title}`,
        }))
      : (detailNodes ?? []).map((n) => ({
          id: n.nodeId,
          label: `${t('deepInquiryPanorama.tree.depthGroupTitle', { depth: n.realDepth ?? n.depth })} · ${n.title}`,
        }));

  const cardOptions: Array<{ id: string; label: string }> = (cards ?? []).map((c) => ({
    id: c.cardId,
    label: `${c.sisterPersona} — ${c.question.slice(0, 40)}`,
  }));

  const [opKind, setOpKind] = useState<HotPlanOpKind>(initialOp ?? 'add_card');
  const [targetNodeId, setTargetNodeId] = useState<string>(
    initialNodeId ?? nodeOptions[0]?.id ?? '',
  );
  const [targetCardId, setTargetCardId] = useState<string>(
    initialCardId ?? cardOptions[0]?.id ?? '',
  );
  const [cardTitle, setCardTitle] = useState('');
  const [sisterPersona, setSisterPersona] = useState('');
  const [question, setQuestion] = useState('');
  const [reason, setReason] = useState('');
  const [recordAsRejected, setRecordAsRejected] = useState(true);
  const [authorConstraint, setAuthorConstraint] = useState('');
  const [promoteConsult, setPromoteConsult] = useState(false);
  const [planBusy, setPlanBusy] = useState(false);
  const [planNotice, setPlanNotice] = useState<string | null>(null);
  const [planError, setPlanError] = useState<string | null>(null);
  const [lastConsultation, setLastConsultation] = useState<InquiryConsultationView | null>(null);

  const mountedRef = useRef(true);
  const activeRunIdRef = useRef(runId);
  const limitsSeqRef = useRef(0);
  const planSeqRef = useRef(0);
  activeRunIdRef.current = runId;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      limitsSeqRef.current += 1;
      planSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    limitsSeqRef.current += 1;
    planSeqRef.current += 1;
    setLastConsultation(null);
    setLimitsBusy(false);
    setPlanBusy(false);
    setLimitsNotice(null);
    setLimitsError(null);
    setPlanNotice(null);
    setPlanError(null);
  }, [runId]);

  useEffect(() => {
    if (!open) return;
    setMaxDepth(String(currentLimits?.maxDepth ?? 5));
    setMaxNodes(String(currentLimits?.maxNodes ?? 60));
    setCardsPerNode(String(currentLimits?.cardsPerNode ?? 4));
    setExecutionMode(currentLimits?.executionMode ?? 'guided_per_level');
    setInstructionsText((currentInstructions ?? []).join('\n'));
    setLimitsNotice(null);
    setLimitsError(null);
    setPlanNotice(null);
    setPlanError(null);
    if (initialOp) setOpKind(initialOp);
    if (initialNodeId) setTargetNodeId(initialNodeId);
    else if (!targetNodeId && nodeOptions[0]?.id) setTargetNodeId(nodeOptions[0].id);
    if (initialCardId) setTargetCardId(initialCardId);
    else if (!targetCardId && cardOptions[0]?.id) setTargetCardId(cardOptions[0].id);
  }, [open, runId, currentLimits, currentInstructions, initialOp, initialNodeId, initialCardId]);

  const handleApplyLimits = async () => {
    if (limitsBusy) return;
    const reqRunId = runId;
    const reqSeq = ++limitsSeqRef.current;
    setLimitsBusy(true);
    setLimitsNotice(null);
    setLimitsError(null);
    try {
      const parsedInstructions = instructionsText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      const res = await diUpdateLimits({
        runId: reqRunId,
        limitsPatch: {
          maxDepth: clampLimit(maxDepth, 5, 1, 12),
          maxNodes: clampLimit(maxNodes, 60, 1, 500),
          cardsPerNode: clampLimit(cardsPerNode, 4, 1, 12),
          executionMode,
        },
        ...(parsedInstructions.length > 0 ? { userInstructions: parsedInstructions } : {}),
      });
      if (
        !mountedRef.current ||
        activeRunIdRef.current !== reqRunId ||
        limitsSeqRef.current !== reqSeq
      ) {
        return;
      }
      if (res?.ok) {
        setLimitsNotice(t('deepInquiryPanorama.hotControls.limitsSavedNotice'));
      } else {
        setLimitsError(res?.error ?? t('deepCreative.view.loadFailed'));
      }
    } finally {
      if (
        mountedRef.current &&
        activeRunIdRef.current === reqRunId &&
        limitsSeqRef.current === reqSeq
      ) {
        setLimitsBusy(false);
      }
    }
  };

  const resolvedNodeId = targetNodeId || nodeOptions[0]?.id || '';
  const resolvedCardId = targetCardId || cardOptions[0]?.id || '';

  const needsNode = opKind === 'add_card' || opKind === 'prune_branch';
  const needsCard = opKind === 'cancel_card' || opKind === 'consult';
  const needsQuestion = opKind === 'add_card' || opKind === 'consult';
  const hasValidTarget = needsNode ? Boolean(resolvedNodeId) : Boolean(resolvedCardId);
  const canExecutePlan = hasValidTarget && (!needsQuestion || question.trim().length > 0);

  const handleApplyPlanChange = async () => {
    if (planBusy || !canExecutePlan) return;
    const reqRunId = runId;
    const reqSeq = ++planSeqRef.current;
    setPlanBusy(true);
    setPlanNotice(null);
    setPlanError(null);
    try {
      let res;
      if (opKind === 'add_card') {
        res = await diPlanChange({
          runId: reqRunId,
          op: {
            op: 'add_card',
            nodeId: resolvedNodeId,
            question: question.trim(),
            ...(cardTitle.trim() ? { title: cardTitle.trim() } : {}),
            ...(sisterPersona.trim() ? { sisterPersona: sisterPersona.trim() } : {}),
          },
        });
      } else if (opKind === 'cancel_card') {
        res = await diPlanChange({
          runId: reqRunId,
          op: {
            op: 'cancel_card',
            cardId: resolvedCardId,
            ...(reason.trim() ? { reason: reason.trim() } : {}),
          },
        });
      } else if (opKind === 'prune_branch') {
        res = await diPlanChange({
          runId: reqRunId,
          op: {
            op: 'prune_branch',
            nodeId: resolvedNodeId,
            ...(reason.trim() ? { reason: reason.trim() } : {}),
            recordAsRejected,
            ...(authorConstraint.trim() ? { authorConstraint: authorConstraint.trim() } : {}),
          },
        });
      } else {
        res = await diPlanChange({
          runId: reqRunId,
          op: {
            op: 'consult',
            cardId: resolvedCardId,
            question: question.trim(),
            promote: promoteConsult,
          },
        });
      }

      if (
        !mountedRef.current ||
        activeRunIdRef.current !== reqRunId ||
        planSeqRef.current !== reqSeq
      ) {
        return;
      }
      if (res?.ok) {
        setPlanNotice(t('deepInquiryPanorama.hotControls.planAppliedNotice'));
        if (res.consultation) {
          setLastConsultation(res.consultation);
        }
        setQuestion('');
        setCardTitle('');
        setReason('');
        setAuthorConstraint('');
      } else {
        setPlanError(res?.error ?? t('deepCreative.view.loadFailed'));
      }
    } finally {
      if (
        mountedRef.current &&
        activeRunIdRef.current === reqRunId &&
        planSeqRef.current === reqSeq
      ) {
        setPlanBusy(false);
      }
    }
  };

  return (
    <AppDrawer
      modalId={`di-hot-controls-${runId}`}
      open={open}
      onClose={onClose}
      title={t('deepInquiryPanorama.hotControls.drawerTitle')}
      subtitle={t('deepInquiryPanorama.hotControls.drawerSubtitle')}
      iconName="settings"
      side="right"
      size="md"
      data-testid="di-hot-controls-drawer"
    >
      <div className="di-hot-controls-body">
        <section className="di-hot-controls-section" data-testid="di-hot-limits-section">
          <h4 className="di-section-title">
            {t('deepInquiryPanorama.hotControls.limitsSectionTitle')}
          </h4>

          <div className="di-hot-limits-grid">
            <Field label={t('deepInquiryPanorama.hotControls.maxDepthLabel')}>
              <Input
                className="di-hot-grid-control"
                type="number"
                min={1}
                max={12}
                value={maxDepth}
                onChange={(_, d) => setMaxDepth(d.value)}
                data-testid="di-limit-max-depth-input"
              />
            </Field>
            <Field label={t('deepInquiryPanorama.hotControls.maxNodesLabel')}>
              <Input
                className="di-hot-grid-control"
                type="number"
                min={1}
                max={500}
                value={maxNodes}
                onChange={(_, d) => setMaxNodes(d.value)}
                data-testid="di-limit-max-nodes-input"
              />
            </Field>
            <Field label={t('deepInquiryPanorama.hotControls.cardsPerNodeLabel')}>
              <Input
                className="di-hot-grid-control"
                type="number"
                min={1}
                max={12}
                value={cardsPerNode}
                onChange={(_, d) => setCardsPerNode(d.value)}
                data-testid="di-limit-cards-per-node-input"
              />
            </Field>
            <Field label={t('deepInquiryPanorama.hotControls.executionModeLabel')}>
              <Select
                className="di-hot-grid-control"
                value={executionMode}
                onChange={(_, d) => setExecutionMode(d.value as DeepInquiryExecutionMode)}
                data-testid="di-limit-execution-mode-select"
              >
                <option value="autonomous">{t('deepInquiryPanorama.modes.autonomous')}</option>
                <option value="guided_per_level">
                  {t('deepInquiryPanorama.modes.guided_per_level')}
                </option>
                <option value="step_approval">
                  {t('deepInquiryPanorama.modes.step_approval')}
                </option>
              </Select>
            </Field>
          </div>

          <Field label={t('deepInquiryPanorama.hotControls.instructionsLabel')}>
            <Textarea
              rows={2}
              value={instructionsText}
              onChange={(_, d) => setInstructionsText(d.value)}
              placeholder={t('deepInquiryPanorama.hotControls.instructionsPlaceholder')}
              data-testid="di-limit-instructions-input"
            />
          </Field>

          {limitsError && <FieldError>{limitsError}</FieldError>}
          {limitsNotice && <InlineNotice intent="success">{limitsNotice}</InlineNotice>}

          <div className="di-hot-controls-actions">
            <Button
              size="small"
              appearance="primary"
              icon={<FluentIcon name="save" />}
              disabled={limitsBusy}
              data-testid="di-apply-limits-btn"
              onClick={() => void handleApplyLimits()}
            >
              {t('deepInquiryPanorama.hotControls.applyLimitsBtn')}
            </Button>
          </div>
        </section>

        <Divider />

        <section className="di-hot-controls-section" data-testid="di-plan-change-section">
          <h4 className="di-section-title">
            {t('deepInquiryPanorama.hotControls.planSectionTitle')}
          </h4>

          <Field label={t('deepInquiryPanorama.hotControls.opLabel')}>
            <Select
              value={opKind}
              onChange={(_, d) => setOpKind(d.value as HotPlanOpKind)}
              data-testid="di-plan-op-select"
            >
              <option value="add_card">{t('deepInquiryPanorama.hotControls.op_add_card')}</option>
              <option value="cancel_card">
                {t('deepInquiryPanorama.hotControls.op_cancel_card')}
              </option>
              <option value="prune_branch">
                {t('deepInquiryPanorama.hotControls.op_prune_branch')}
              </option>
              <option value="consult">{t('deepInquiryPanorama.hotControls.op_consult')}</option>
            </Select>
          </Field>

          {needsNode &&
            (nodeOptions.length > 0 ? (
              <Field label={t('deepInquiryPanorama.hotControls.targetNodeLabel')}>
                <Select
                  value={resolvedNodeId}
                  onChange={(_, d) => setTargetNodeId(d.value)}
                  data-testid="di-plan-node-select"
                >
                  {nodeOptions.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </Select>
              </Field>
            ) : (
              <InlineNotice intent="neutral">
                {t('deepInquiryPanorama.hotControls.noSelectableTarget')}
              </InlineNotice>
            ))}

          {needsCard &&
            (cardOptions.length > 0 ? (
              <Field label={t('deepInquiryPanorama.hotControls.targetCardLabel')}>
                <Select
                  value={resolvedCardId}
                  onChange={(_, d) => setTargetCardId(d.value)}
                  data-testid="di-plan-card-select"
                >
                  {cardOptions.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </Select>
              </Field>
            ) : (
              <InlineNotice intent="neutral">
                {t('deepInquiryPanorama.hotControls.noSelectableTarget')}
              </InlineNotice>
            ))}

          {opKind === 'add_card' && (
            <div className="di-hot-limits-grid">
              <Field label={t('deepInquiryPanorama.hotControls.cardTitleLabel')}>
                <Input
                  className="di-hot-grid-control"
                  value={cardTitle}
                  onChange={(_, d) => setCardTitle(d.value)}
                  placeholder={t('deepInquiryPanorama.hotControls.cardTitlePlaceholder')}
                />
              </Field>
              <Field label={t('deepInquiryPanorama.hotControls.personaLabel')}>
                <Input
                  className="di-hot-grid-control"
                  value={sisterPersona}
                  onChange={(_, d) => setSisterPersona(d.value)}
                  placeholder={t('deepInquiryPanorama.hotControls.personaPlaceholder')}
                />
              </Field>
            </div>
          )}

          {needsQuestion && (
            <Field label={t('deepInquiryPanorama.hotControls.questionLabel')}>
              <Textarea
                rows={3}
                value={question}
                onChange={(_, d) => setQuestion(d.value)}
                placeholder={t('deepInquiryPanorama.hotControls.questionPlaceholder')}
                data-testid="di-plan-question-input"
              />
            </Field>
          )}

          {(opKind === 'cancel_card' || opKind === 'prune_branch') && (
            <Field label={t('deepInquiryPanorama.hotControls.reasonLabel')}>
              <Input
                value={reason}
                onChange={(_, d) => setReason(d.value)}
                placeholder={t('deepInquiryPanorama.hotControls.reasonPlaceholder')}
                data-testid="di-plan-reason-input"
              />
            </Field>
          )}

          {opKind === 'prune_branch' && (
            <>
              <Checkbox
                checked={recordAsRejected}
                onChange={(_, d) => setRecordAsRejected(Boolean(d.checked))}
                label={t('deepInquiryPanorama.hotControls.recordRejectedLabel')}
              />
              {recordAsRejected && (
                <Input
                  value={authorConstraint}
                  onChange={(_, d) => setAuthorConstraint(d.value)}
                  placeholder={t('deepInquiryPanorama.ruling.constraintPlaceholder')}
                />
              )}
            </>
          )}

          {opKind === 'consult' && (
            <Checkbox
              checked={promoteConsult}
              onChange={(_, d) => setPromoteConsult(Boolean(d.checked))}
              label={t('deepInquiryPanorama.hotControls.promoteConsultLabel')}
            />
          )}

          {planError && <FieldError>{planError}</FieldError>}
          {planNotice && <InlineNotice intent="success">{planNotice}</InlineNotice>}

          <div className="di-hot-controls-actions">
            <Button
              size="small"
              appearance="primary"
              icon={<FluentIcon name="flash" />}
              disabled={planBusy || !canExecutePlan}
              data-testid="di-apply-plan-btn"
              onClick={() => void handleApplyPlanChange()}
            >
              {t('deepInquiryPanorama.hotControls.applyPlanBtn')}
            </Button>
          </div>

          {lastConsultation && (
            <div className="di-hot-consult-result" data-testid="di-hot-consult-result">
              <div className="di-consult-title">
                {t('deepInquiryPanorama.hotControls.consultResultTitle')}
              </div>
              <div
                className="agent-msg-md"
                dangerouslySetInnerHTML={{
                  __html: renderAgentMessageMarkdown(lastConsultation.answerMarkdown),
                }}
              />
            </div>
          )}
        </section>
      </div>
    </AppDrawer>
  );
}
