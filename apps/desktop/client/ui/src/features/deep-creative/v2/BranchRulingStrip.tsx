import { useEffect, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type {
  DeepInquiryBranchRulingAction,
  InquiryPendingAuthorPrompt,
} from '@closure/shared-contracts';
import { useAppStore } from '../../../shared/store/appStore';
import { useDeepInquiryStore } from '../../../shared/store/deepInquiryStore';
import { useI18n } from '../../../shared/i18n/useI18n';
import {
  Badge,
  Button,
  Checkbox,
  FluentIcon,
  Input,
  Textarea,
} from '../../../shared/components/fluent';
import { FieldError, StatusIndicator } from '../../../shared/components/feedback';
import { dispatchDeepCreativeHandoff, resolveRunHandoffTrackMeta } from './deepCreativeHandoff';

export interface AwaitingBranchItem {
  nodeId: string;
  title: string;
  realDepth: number;
  prompt: InquiryPendingAuthorPrompt;
}

export interface BranchRulingStripProps {
  runId: string;
  runTitle: string;
  awaitingPrompts: readonly AwaitingBranchItem[];
}

type RulingDraftMode = 'none' | 'reject' | 'reframe' | 'defer';

export function BranchRulingStrip({ runId, runTitle, awaitingPrompts }: BranchRulingStripProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const diSubmitBranchRuling = useDeepInquiryStore((s) => s.diSubmitBranchRuling);
  const { t } = useI18n(resolvedLocale);

  const [activeIndex, setActiveIndex] = useState(0);
  const [selectedOptionIds, setSelectedOptionIds] = useState<string[]>([]);
  const [draftMode, setDraftMode] = useState<RulingDraftMode>('none');
  const [reason, setReason] = useState('');
  const [constraint, setConstraint] = useState('');
  const [proposedQuestion, setProposedQuestion] = useState('');
  const [busyByRunId, setBusyByRunId] = useState<Record<string, boolean>>({});
  const busy = Boolean(busyByRunId[runId]);
  const [errorText, setErrorText] = useState<string | null>(null);
  const activeRunIdRef = useRef(runId);
  activeRunIdRef.current = runId;

  const safeIndex =
    awaitingPrompts.length > 0 ? Math.min(activeIndex, awaitingPrompts.length - 1) : 0;
  const activeItem = awaitingPrompts[safeIndex] ?? null;

  useEffect(() => {
    setSelectedOptionIds([]);
    setDraftMode('none');
    setReason('');
    setConstraint('');
    setProposedQuestion('');
    setErrorText(null);
  }, [runId, activeItem?.nodeId]);

  if (!activeItem) return null;

  const { prompt } = activeItem;
  const options = Array.isArray(prompt.options) ? prompt.options : [];
  const lockedFields = Array.isArray(prompt.lockedFieldKeys) ? prompt.lockedFieldKeys : [];

  const toggleOption = (optionId: string) => {
    setSelectedOptionIds((prev) =>
      prev.includes(optionId) ? prev.filter((id) => id !== optionId) : [...prev, optionId],
    );
  };

  const executeRuling = async (action: DeepInquiryBranchRulingAction) => {
    if (busy) return;
    const targetRunId = runId;
    setBusyByRunId((prev) => ({ ...prev, [targetRunId]: true }));
    setErrorText(null);
    try {
      const trimmedReason = reason.trim();
      const trimmedConstraint = constraint.trim();
      const trimmedQuestion = proposedQuestion.trim();
      const res = await diSubmitBranchRuling({
        runId: targetRunId,
        nodeId: activeItem.nodeId,
        action,
        ...(trimmedReason ? { reason: trimmedReason } : {}),
        ...(trimmedConstraint
          ? { authorConstraint: trimmedConstraint, authorConstraints: [trimmedConstraint] }
          : {}),
        ...(action === 'reframe' && trimmedQuestion ? { proposedQuestion: trimmedQuestion } : {}),
        ...(selectedOptionIds.length > 0 ? { selectedOptionIds } : {}),
      });
      if (activeRunIdRef.current !== targetRunId) return;
      if (res?.ok) {
        setDraftMode('none');
        setReason('');
        setConstraint('');
        setProposedQuestion('');
        setSelectedOptionIds([]);
      } else {
        setErrorText(res?.error ?? t('deepCreative.view.loadFailed'));
      }
    } finally {
      setBusyByRunId((prev) => ({ ...prev, [targetRunId]: false }));
    }
  };

  const handlePullToChat = () => {
    const di = useDeepInquiryStore.getState();
    const matchedRun =
      di.diCurrentDetail?.run?.runId === runId
        ? di.diCurrentDetail.run
        : di.diRuns.find((r) => r.runId === runId);
    dispatchDeepCreativeHandoff({
      target: 'leader_chat',
      runId,
      ...resolveRunHandoffTrackMeta(matchedRun),
      sourceLabel: activeItem.title,
      prompt: t('deepInquiryPanorama.ruling.pullPrompt', {
        runTitle,
        nodeTitle: activeItem.title,
        summary: prompt.summary,
      }),
    });
  };

  return (
    <section
      className="di-branch-ruling-strip"
      data-testid="di-branch-ruling-strip"
      data-awaiting-node-id={activeItem.nodeId}
    >
      <header className="di-branch-ruling-strip__head">
        <div className="di-branch-ruling-strip__title-group">
          <StatusIndicator status="warning" />
          <strong className="di-branch-ruling-strip__eyebrow">
            {t('deepInquiryPanorama.ruling.stripTitle')}
          </strong>
          <Badge appearance="tint" color="warning" size="small" shape="rounded">
            {t(`deepInquiryPanorama.ruling.kind_${prompt.kind}`)}
          </Badge>
          <Badge appearance="outline" size="small" shape="rounded">
            {t('deepInquiryPanorama.tree.depthGroupTitle', { depth: activeItem.realDepth })}
          </Badge>
        </div>

        <div className="di-branch-ruling-strip__nav">
          {awaitingPrompts.length > 1 && (
            <>
              <Button
                size="small"
                appearance="subtle"
                icon={<FluentIcon name="chevronLeft" />}
                disabled={safeIndex <= 0}
                onClick={() => setActiveIndex((idx) => Math.max(0, idx - 1))}
              />
              <span className="di-muted-hint">{`${safeIndex + 1}/${awaitingPrompts.length}`}</span>
              <Button
                size="small"
                appearance="subtle"
                icon={<FluentIcon name="chevronRight" />}
                disabled={safeIndex >= awaitingPrompts.length - 1}
                onClick={() =>
                  setActiveIndex((idx) => Math.min(awaitingPrompts.length - 1, idx + 1))
                }
              />
            </>
          )}
          <Button
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="chat" />}
            data-testid="di-ruling-pull-chat-btn"
            onClick={handlePullToChat}
          >
            {t('deepInquiryPanorama.header.pullToChatBtn')}
          </Button>
        </div>
      </header>

      <div className="di-branch-ruling-strip__body">
        <div className="di-branch-ruling-strip__node-title">{activeItem.title}</div>
        <p className="di-branch-ruling-strip__summary">{prompt.summary}</p>
        {prompt.candidateImpact && (
          <div className="di-branch-ruling-strip__meta">
            <strong>{t('deepInquiryPanorama.ruling.impactLabel')}:</strong>{' '}
            <span>{prompt.candidateImpact}</span>
          </div>
        )}
        {lockedFields.length > 0 && (
          <div className="di-branch-ruling-strip__meta">
            <strong>{t('deepInquiryPanorama.ruling.lockedFieldsLabel')}:</strong>{' '}
            <span>{lockedFields.join(', ')}</span>
          </div>
        )}

        {options.length > 0 && (
          <div className="di-branch-ruling-strip__options">
            {options.map((opt) => {
              const checked = selectedOptionIds.includes(opt.optionId);
              return (
                <div key={opt.optionId} className="di-branch-ruling-strip__option">
                  <Checkbox
                    checked={checked}
                    onChange={() => toggleOption(opt.optionId)}
                    label={opt.label}
                  />
                  {opt.summary && <span className="di-muted-hint">{opt.summary}</span>}
                  {opt.tradeOff && <span className="di-muted-hint">{opt.tradeOff}</span>}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {draftMode !== 'none' && (
        <div className="di-branch-ruling-strip__draft" data-testid={`di-ruling-draft-${draftMode}`}>
          {draftMode === 'reframe' ? (
            <Textarea
              rows={2}
              value={proposedQuestion}
              onChange={(_, d) => setProposedQuestion(d.value)}
              placeholder={t('deepInquiryPanorama.ruling.reframePlaceholder')}
              data-testid="di-ruling-reframe-input"
            />
          ) : (
            <>
              <Textarea
                rows={2}
                value={reason}
                onChange={(_, d) => setReason(d.value)}
                placeholder={t('deepInquiryPanorama.ruling.reasonPlaceholder')}
                data-testid="di-ruling-reason-input"
              />
              {draftMode === 'reject' && (
                <Input
                  value={constraint}
                  onChange={(_, d) => setConstraint(d.value)}
                  placeholder={t('deepInquiryPanorama.ruling.constraintPlaceholder')}
                  data-testid="di-ruling-constraint-input"
                />
              )}
            </>
          )}
          <div className="di-branch-ruling-strip__draft-actions">
            <Button
              size="small"
              appearance="primary"
              disabled={busy || (draftMode === 'reframe' && !proposedQuestion.trim())}
              data-testid="di-ruling-confirm-btn"
              onClick={() => void executeRuling(draftMode)}
            >
              {busy
                ? t('deepInquiryPanorama.ruling.submitting')
                : t('deepInquiryPanorama.ruling.confirmActionBtn')}
            </Button>
            <Button
              size="small"
              appearance="subtle"
              disabled={busy}
              onClick={() => setDraftMode('none')}
            >
              {t('deepInquiryPanorama.ruling.cancelActionBtn')}
            </Button>
          </div>
        </div>
      )}

      {errorText && <FieldError>{errorText}</FieldError>}

      <footer className="di-branch-ruling-strip__actions">
        <Button
          size="small"
          appearance="primary"
          icon={<FluentIcon name="check" />}
          disabled={busy}
          data-testid="di-ruling-approve-btn"
          onClick={() => void executeRuling('approve')}
        >
          {t('deepInquiryPanorama.ruling.approveBtn')}
        </Button>
        <Button
          size="small"
          appearance="secondary"
          disabled={busy}
          data-testid="di-ruling-reject-btn"
          onClick={() => setDraftMode(draftMode === 'reject' ? 'none' : 'reject')}
        >
          {t('deepInquiryPanorama.ruling.rejectBtn')}
        </Button>
        <Button
          size="small"
          appearance="secondary"
          disabled={busy}
          data-testid="di-ruling-reframe-btn"
          onClick={() => setDraftMode(draftMode === 'reframe' ? 'none' : 'reframe')}
        >
          {t('deepInquiryPanorama.ruling.reframeBtn')}
        </Button>
        <Button
          size="small"
          appearance="subtle"
          disabled={busy}
          data-testid="di-ruling-defer-btn"
          onClick={() => setDraftMode(draftMode === 'defer' ? 'none' : 'defer')}
        >
          {t('deepInquiryPanorama.ruling.deferBtn')}
        </Button>
      </footer>
    </section>
  );
}
