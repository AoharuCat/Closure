import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  TavernNovelizationMode,
  TavernNovelizePromptPreviewResult,
  TavernPresetPromptEntry,
  TavernPromptContentOverride,
  TavernStyleSovereignty,
} from '@closure/shared-contracts';
import { tavernPreviewNovelizePrompt } from '../../shared/api/tavernCompatApi';
import { Button, Checkbox, Field, FluentIcon, Textarea } from '../../shared/components/fluent';
import { FieldError, InlineNotice, StatusIndicator } from '../../shared/components/feedback';
import { SegmentedControl } from '../../shared/components/SegmentedControl';
import { useRetainedItem } from '../../shared/components/detail-pane';
import { AppDrawer } from '../../shared/components/shells';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { TAVERN_MODAL_IDS, TAVERN_NOVELIZATION_MODES } from './tavernCompatConstants';
import { getTavernErrorMessage, getTavernStyleSovereigntyLabel } from './tavernCompatI18n';
import {
  countNovelizerBuckets,
  getTavernNovelizationModeDesc,
  getTavernNovelizationModeLabel,
  getTavernOverrideSourceLabel,
} from './tavernNovelizerHelpers';
import { TavernNovelizeResultSection } from './TavernNovelizeResultSection';

export interface TavernNovelizePromptDrawerProps {
  open: boolean;
  projectPath: string | null;
  presetId: string | null;
  prompt: TavernPresetPromptEntry | null;
  existingOverride: TavernPromptContentOverride | null;
  currentStyleSovereignty: TavernStyleSovereignty;
  decisionModelAvailable: boolean | null;
  isSandboxShowcase: boolean;
  onJumpToLocalModel: () => void;
  onApplyOverride: (
    promptId: string,
    override: TavernPromptContentOverride,
    nextStyleSovereignty?: TavernStyleSovereignty,
  ) => Promise<boolean> | boolean;
  onRevertOverride: (promptId: string) => Promise<boolean> | boolean;
  onClose: () => void;
}

export function TavernNovelizePromptDrawer({
  open,
  projectPath,
  presetId,
  prompt,
  existingOverride,
  currentStyleSovereignty,
  decisionModelAvailable,
  isSandboxShowcase,
  onJumpToLocalModel,
  onApplyOverride,
  onRevertOverride,
  onClose,
}: TavernNovelizePromptDrawerProps) {
  const locale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const { t } = useI18n(locale);
  const { display: retainedPrompt } = useRetainedItem<TavernPresetPromptEntry>(
    open ? prompt : null,
  );

  const [mode, setMode] = useState<TavernNovelizationMode>('deep_fusion');
  const [result, setResult] = useState<TavernNovelizePromptPreviewResult | null>(null);
  const [totalAttempts, setTotalAttempts] = useState(0);
  const [draftContent, setDraftContent] = useState('');
  const [draftSource, setDraftSource] = useState<TavernPromptContentOverride['source']>('manual');
  const [syncStyleSovereignty, setSyncStyleSovereignty] = useState(true);
  const [dismissedDecisionBar, setDismissedDecisionBar] = useState(false);
  const [running, setRunning] = useState(false);
  const [saving, setSaving] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const runSeqRef = useRef(0);

  const activePromptId = prompt?.identifier ?? null;
  const originalContent = retainedPrompt?.content ?? '';
  const promptDisplayName = retainedPrompt?.name || retainedPrompt?.identifier || '';

  useEffect(() => {
    if (!open) return;
    runSeqRef.current += 1;
    setMode(existingOverride?.mode ?? 'deep_fusion');
    setResult(null);
    setTotalAttempts(0);
    setDraftContent(existingOverride?.content ?? prompt?.content ?? '');
    setDraftSource(existingOverride?.source ?? 'manual');
    setSyncStyleSovereignty(true);
    setDismissedDecisionBar(false);
    setRunning(false);
    setErrorMessage(null);
  }, [activePromptId, existingOverride, open, prompt?.content]);

  const modeOptions = useMemo(
    () =>
      TAVERN_NOVELIZATION_MODES.map((m) => ({
        value: m,
        label: getTavernNovelizationModeLabel(t, m),
        title: getTavernNovelizationModeDesc(t, m),
        testId: `tavern-novelizer-mode-${m}`,
      })),
    [t],
  );

  const canRun = Boolean(projectPath && presetId && activePromptId && !isSandboxShowcase);

  const handleModeChange = useCallback(
    (nextMode: TavernNovelizationMode) => {
      if (nextMode === mode) return;
      runSeqRef.current += 1;
      setMode(nextMode);
      setResult(null);
      setTotalAttempts(0);
      setDismissedDecisionBar(false);
      setErrorMessage(null);
      setRunning(false);
      if (existingOverride && existingOverride.mode === nextMode) {
        setDraftContent(existingOverride.content);
        setDraftSource(existingOverride.source);
      } else {
        setDraftContent(originalContent);
        setDraftSource('manual');
      }
    },
    [existingOverride, mode, originalContent],
  );

  const handleRunPreview = useCallback(
    async (opts: {
      preferLocalOnly: boolean;
      maxAttempts?: number;
      previousJudgeIssues?: readonly string[];
      accumulateAttempts?: boolean;
    }) => {
      if (!canRun || !projectPath || !presetId || !activePromptId) return;
      const reqSeq = ++runSeqRef.current;
      setRunning(true);
      setErrorMessage(null);
      try {
        const res = await tavernPreviewNovelizePrompt({
          projectPath,
          presetId,
          promptId: activePromptId,
          mode,
          preferLocalOnly: opts.preferLocalOnly,
          ...(typeof opts.maxAttempts === 'number' ? { maxAttempts: opts.maxAttempts } : {}),
          ...(opts.previousJudgeIssues && opts.previousJudgeIssues.length > 0
            ? { previousJudgeIssues: [...opts.previousJudgeIssues] }
            : {}),
        });
        if (reqSeq !== runSeqRef.current) return;
        if (!res.ok) {
          setErrorMessage(getTavernErrorMessage(t, res.code, res.error));
          return;
        }
        if (!res.novelizePreview) {
          setErrorMessage(t('tavernCompat.novelizer.previewUnavailableError'));
          return;
        }
        const preview = res.novelizePreview;
        setResult(preview);
        setTotalAttempts((prev) =>
          opts.accumulateAttempts ? prev + preview.judgeAttempts : preview.judgeAttempts,
        );
        setDraftContent(preview.novelizedContent);
        setDraftSource(preview.source);
        setDismissedDecisionBar(false);
        setSyncStyleSovereignty(true);
      } catch (err) {
        if (reqSeq !== runSeqRef.current) return;
        setErrorMessage(
          getTavernErrorMessage(t, null, err instanceof Error ? err.message : String(err)),
        );
      } finally {
        if (reqSeq === runSeqRef.current) setRunning(false);
      }
    },
    [activePromptId, canRun, mode, presetId, projectPath, t],
  );

  const handleRetryTwoMore = useCallback(() => {
    if (!result) return;
    void handleRunPreview({
      preferLocalOnly: false,
      maxAttempts: 2,
      previousJudgeIssues: result.judgeIssues,
      accumulateAttempts: true,
    });
  }, [handleRunPreview, result]);

  const handleAdoptLocalFallback = useCallback(() => {
    if (!result) return;
    setDraftContent(result.localFallbackContent);
    setDraftSource('local_rp_strip');
    setDismissedDecisionBar(true);
  }, [result]);

  const handleLoadRejectedCandidate = useCallback(() => {
    if (!result?.lastRejectedCandidate) return;
    setDraftContent(result.lastRejectedCandidate);
    setDraftSource('manual');
    setDismissedDecisionBar(true);
  }, [result]);

  const bucketStats = useMemo(() => (result ? countNovelizerBuckets(result) : null), [result]);
  const showDecisionModelMissing =
    decisionModelAvailable === false || result?.decisionModelAvailable === false;
  const showStyleSyncCheckbox = Boolean(
    result && result.recommendedStyleSovereignty !== currentStyleSovereignty,
  );
  const hasApplicableDraft = Boolean(
    result || existingOverride || draftContent !== originalContent,
  );

  const handleApply = useCallback(async () => {
    if (!activePromptId || isSandboxShowcase || !projectPath || saving || running) return;
    setSaving(true);
    try {
      const override: TavernPromptContentOverride = {
        content: draftContent,
        mode,
        source: draftSource,
        frozenAnchorCount: bucketStats?.frozen ?? existingOverride?.frozenAnchorCount ?? 0,
        strippedRpCount: bucketStats?.rpStripped ?? existingOverride?.strippedRpCount ?? 0,
        updatedAt: new Date().toISOString(),
      };
      const nextSovereignty =
        showStyleSyncCheckbox && syncStyleSovereignty && result
          ? result.recommendedStyleSovereignty
          : undefined;
      const ok = await onApplyOverride(activePromptId, override, nextSovereignty);
      if (ok) onClose();
    } finally {
      setSaving(false);
    }
  }, [
    activePromptId,
    bucketStats,
    draftContent,
    draftSource,
    existingOverride,
    isSandboxShowcase,
    mode,
    onApplyOverride,
    onClose,
    projectPath,
    result,
    running,
    saving,
    showStyleSyncCheckbox,
    syncStyleSovereignty,
  ]);

  const handleRevert = useCallback(async () => {
    if (!activePromptId || isSandboxShowcase || saving || running) return;
    setSaving(true);
    try {
      const ok = await onRevertOverride(activePromptId);
      if (ok) onClose();
    } finally {
      setSaving(false);
    }
  }, [activePromptId, isSandboxShowcase, onClose, onRevertOverride, running, saving]);

  return (
    <AppDrawer
      modalId={TAVERN_MODAL_IDS.novelizePromptDrawer}
      open={open}
      onClose={onClose}
      title={t('tavernCompat.novelizer.drawerTitle', { name: promptDisplayName })}
      subtitle={t('tavernCompat.novelizer.drawerSubtitle')}
      iconName="sparkle"
      side="right"
      size="xl"
      priority="dialog"
      className="tavern-novelize-drawer"
      data-testid="tavern-novelize-prompt-drawer"
      footer={
        <>
          {existingOverride ? (
            <Button
              appearance="secondary"
              icon={<FluentIcon name="undo" />}
              disabled={isSandboxShowcase || saving || running}
              onClick={() => void handleRevert()}
              data-testid="tavern-novelizer-revert-btn"
            >
              {t('tavernCompat.novelizer.revertBtn')}
            </Button>
          ) : null}
          <Button
            appearance="secondary"
            onClick={onClose}
            disabled={saving}
            data-testid="tavern-novelizer-close-btn"
          >
            {t('tavernCompat.novelizer.closeBtn')}
          </Button>
          <Button
            appearance="primary"
            icon={<FluentIcon name="check" />}
            disabled={isSandboxShowcase || !projectPath || saving || running || !hasApplicableDraft}
            onClick={() => void handleApply()}
            data-testid="tavern-novelizer-apply-btn"
          >
            {t('tavernCompat.novelizer.applyBtn')}
          </Button>
        </>
      }
    >
      <div className="tavern-drawer-form">
        {isSandboxShowcase ? (
          <InlineNotice
            intent="warning"
            compact
            animated={false}
            data-testid="tavern-novelizer-sandbox-notice"
          >
            {t('tavernCompat.novelizer.sandboxReadOnlyNotice')}
          </InlineNotice>
        ) : null}

        {showDecisionModelMissing ? (
          <InlineNotice
            intent="info"
            compact
            animated={false}
            data-testid="tavern-novelizer-decision-missing-notice"
            action={{
              label: t('tavernCompat.matrix.configureDecisionModelAction'),
              onClick: onJumpToLocalModel,
              'data-testid': 'tavern-novelizer-jump-local-model-btn',
            }}
          >
            {t('tavernCompat.matrix.decisionModelMissingNotice')}
          </InlineNotice>
        ) : null}

        <div className="tavern-novelizer-mode-block">
          <SegmentedControl
            variant="pill"
            size="md"
            aria-label={t('tavernCompat.novelizer.modeLabel')}
            options={modeOptions}
            value={mode}
            disabled={running}
            onChange={handleModeChange}
          />
          <p className="tavern-novelizer-mode-desc" data-testid="tavern-novelizer-mode-desc">
            {getTavernNovelizationModeDesc(t, mode)}
          </p>
          <InlineNotice
            intent="neutral"
            iconName="shield"
            compact
            animated={false}
            data-testid="tavern-novelizer-minimal-principle-note"
          >
            {t('tavernCompat.novelizer.minimalPrincipleNotice')}
          </InlineNotice>
        </div>

        <div className="tavern-toolbar">
          <div className="tavern-toolbar__group">
            <Button
              appearance="primary"
              size="small"
              icon={<FluentIcon name="sparkle" />}
              disabled={!canRun || running}
              onClick={() => void handleRunPreview({ preferLocalOnly: false })}
              data-testid="tavern-novelizer-run-ai-btn"
            >
              {t('tavernCompat.novelizer.runAiBtn')}
            </Button>
            <Button
              appearance="secondary"
              size="small"
              icon={<FluentIcon name="cut" />}
              disabled={!canRun || running}
              onClick={() => void handleRunPreview({ preferLocalOnly: true })}
              data-testid="tavern-novelizer-run-local-btn"
            >
              {t('tavernCompat.novelizer.runLocalBtn')}
            </Button>
            {running ? (
              <StatusIndicator status="running" label={t('tavernCompat.novelizer.runningLabel')} />
            ) : null}
          </div>
        </div>

        <FieldError>{errorMessage}</FieldError>

        {result && bucketStats ? (
          <TavernNovelizeResultSection
            t={t}
            result={result}
            bucketStats={bucketStats}
            totalAttempts={totalAttempts}
            running={running}
            isSandboxShowcase={isSandboxShowcase}
            dismissedDecisionBar={dismissedDecisionBar}
            onRetryTwoMore={handleRetryTwoMore}
            onAdoptLocalFallback={handleAdoptLocalFallback}
            onLoadRejectedCandidate={handleLoadRejectedCandidate}
          />
        ) : null}

        <div className="tavern-novelizer-diff-grid">
          <Field
            label={t('tavernCompat.novelizer.originalLabel')}
            hint={t('tavernCompat.novelizer.charsCount', { count: originalContent.length })}
          >
            <Textarea
              readOnly
              disableTypingReveal
              resize="vertical"
              rows={12}
              className="tavern-mono-textarea"
              value={originalContent}
              data-testid="tavern-novelizer-original-textarea"
            />
          </Field>

          <Field
            label={t('tavernCompat.novelizer.draftLabel')}
            hint={`${t('tavernCompat.novelizer.charsCount', { count: draftContent.length })} · ${getTavernOverrideSourceLabel(t, draftSource)}`}
          >
            <Textarea
              disableTypingReveal
              resize="vertical"
              rows={12}
              className="tavern-mono-textarea"
              value={draftContent}
              disabled={isSandboxShowcase || running}
              onChange={(_, data) => {
                setDraftContent(data.value);
                setDraftSource('manual');
              }}
              data-testid="tavern-novelizer-draft-textarea"
            />
          </Field>
        </div>

        {showStyleSyncCheckbox && result ? (
          <Checkbox
            checked={syncStyleSovereignty}
            disabled={isSandboxShowcase || running}
            onChange={(_, data) => setSyncStyleSovereignty(Boolean(data.checked))}
            label={t('tavernCompat.novelizer.syncSovereigntyCheckbox', {
              label: getTavernStyleSovereigntyLabel(t, result.recommendedStyleSovereignty),
            })}
            data-testid="tavern-novelizer-sync-sovereignty-checkbox"
          />
        ) : null}
      </div>
    </AppDrawer>
  );
}
