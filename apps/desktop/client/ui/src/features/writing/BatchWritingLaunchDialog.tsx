import { useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { AppDialog } from '../../shared/components/shells';
import { Badge, Button, Field, FluentIcon, Input, Textarea } from '../../shared/components/fluent';
import { InlineNotice } from '../../shared/components/feedback';
import { SegmentedControl } from '../../shared/components/SegmentedControl';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useChapterReviewStore } from '../../shared/store/chapterReviewStore';
import type { NovelChapterMeta } from '../../shared/store/novelChapterSlice';
import { extractProjectPostWriteDepth } from '@closure/shared-contracts';
import { isSandboxShowcaseMeta } from '../tour/sandboxGuard';
import { isBatchWritingBlocked, resolveBatchWritingTrackState } from './batchWritingGuard';
import { openWritingRunView } from './writingRunNavigation';

const BATCH_SCENE_CAP = 8;

type BatchPostWriteMode = 'standard' | 'compact';

function computeDefaultStartChapter(chapters: readonly NovelChapterMeta[]): number {
  const mainline = chapters.filter(
    (ch) => ch.chapterKind !== 'interlude_bonus' && ch.chapterKind !== 'side_story',
  );
  const pool = mainline.length > 0 ? mainline : chapters;
  if (pool.length === 0) return 1;
  let maxOrdinal = 0;
  for (const ch of pool) {
    const parsedDisplay = ch.displayNumber ? Number.parseInt(ch.displayNumber, 10) : NaN;
    const ord = Number.isFinite(parsedDisplay)
      ? parsedDisplay
      : Number.isFinite(ch.sortOrder)
        ? ch.sortOrder + 1
        : 0;
    if (ord > maxOrdinal) maxOrdinal = ord;
  }
  const hasDraftChapter = pool.find((ch) => {
    const totalWords = (ch.sections ?? []).reduce((acc, sec) => acc + (sec.wordCount ?? 0), 0);
    return totalWords === 0 && ch.status === 'draft';
  });
  if (hasDraftChapter) {
    const parsedDisplay = hasDraftChapter.displayNumber
      ? Number.parseInt(hasDraftChapter.displayNumber, 10)
      : NaN;
    if (Number.isFinite(parsedDisplay) && parsedDisplay > 0) return parsedDisplay;
    if (Number.isFinite(hasDraftChapter.sortOrder))
      return Math.max(1, hasDraftChapter.sortOrder + 1);
  }
  return Math.max(1, maxOrdinal + 1);
}

/**
 * Clean, dual-track-safe launcher modal for the native `start_batch` -> `write_chapter` ->
 * `advance_batch` workflow. Dispatches a natural prompt into the active track's Workbench
 * session without creating a parallel state machine.
 */
export function BatchWritingLaunchDialog() {
  const {
    open,
    setOpen,
    resolvedLocale,
    currentProject,
    novelChapters,
    agentViewReadonly,
    agentMode,
    agentSessionId,
    agentSessions,
    agentSessionTrackScope,
    projectWritingRulesByPath,
    defaultPostWriteMode,
    creativePreferences,
    activeSessionRunning,
    setAgentPanelOpen,
    sendAgentMessage,
  } = useAppStore(
    useShallow((s) => ({
      open: s.batchWritingDialogOpen,
      setOpen: s.setBatchWritingDialogOpen,
      resolvedLocale: s.resolvedLocale,
      currentProject: s.currentProject,
      novelChapters: s.novelChapters,
      agentViewReadonly: Boolean(s.agentViewReadonly),
      agentMode: s.agentMode,
      agentSessionId: s.agentSessionId,
      agentSessions: s.agentSessions,
      agentSessionTrackScope: s.agentSessionTrackScope,
      projectWritingRulesByPath: s.projectWritingRulesByPath,
      defaultPostWriteMode: s.defaultPostWriteMode ?? 'full_5axis',
      creativePreferences: s.creativeFields?.creative_preferences,
      activeSessionRunning: s.activeSessionRunning,
      setAgentPanelOpen: s.setAgentPanelOpen,
      sendAgentMessage: s.sendAgentMessage,
    })),
  );
  const overridePostWriteMode = useChapterReviewStore((s) => s.postWriteModeOverride);
  const { t } = useI18n(resolvedLocale);
  const isProjectLockedFull = extractProjectPostWriteDepth(creativePreferences) === 'full';
  const inheritedBatchMode: BatchPostWriteMode = isProjectLockedFull
    ? 'standard'
    : (overridePostWriteMode ?? defaultPostWriteMode) === 'compact_budgeted'
      ? 'compact'
      : 'standard';
  const isSandbox = isSandboxShowcaseMeta(currentProject);
  const gateState = {
    currentProject,
    agentViewReadonly,
    agentMode,
    agentSessionId,
    agentSessions,
    agentSessionTrackScope,
    projectWritingRulesByPath,
  };
  const trackState = resolveBatchWritingTrackState(gateState);
  const isDualTrack = trackState.isDualTrack;
  const isAdultTrack = trackState.allowAdult && !trackState.trackMismatch;
  const blocked = isBatchWritingBlocked(gateState) || trackState.trackMismatch;

  const defaultStart = useMemo(() => computeDefaultStartChapter(novelChapters), [novelChapters]);
  const [startChapter, setStartChapter] = useState<string>(String(defaultStart));
  const [chapterCount, setChapterCount] = useState<string>('3');
  const [postWriteMode, setPostWriteMode] = useState<BatchPostWriteMode>('standard');
  const [directionNote, setDirectionNote] = useState<string>('');
  const [submitting, setSubmitting] = useState(false);

  const prevOpenRef = useRef(false);
  useEffect(() => {
    const justOpened = open && !prevOpenRef.current;
    prevOpenRef.current = open;
    if (!justOpened) return;
    setStartChapter(String(defaultStart));
    setChapterCount('3');
    setPostWriteMode(inheritedBatchMode);
    setDirectionNote('');
    setSubmitting(false);
  }, [open, defaultStart, inheritedBatchMode]);

  const parsedStart = Number.parseInt(startChapter, 10);
  const parsedCount = Math.min(5, Math.max(2, Number.parseInt(chapterCount, 10) || 3));
  const validStart = Number.isFinite(parsedStart) && parsedStart >= 1;
  const canSubmit = !blocked && !activeSessionRunning && !submitting && validStart;

  const trackLabel = isAdultTrack
    ? t(isDualTrack ? 'agent.sessionTrackAdultBadge' : 'writing.batchLaunch.trackAdultOnly')
    : t('agent.sessionTrackPublicBadge');

  const handleSubmit = async () => {
    if (!canSubmit) return;
    const live = useAppStore.getState();
    const liveTrack = resolveBatchWritingTrackState(live);
    if (isBatchWritingBlocked(live) || liveTrack.trackMismatch || live.activeSessionRunning) {
      return;
    }
    const liveAdult = liveTrack.allowAdult;
    setSubmitting(true);
    try {
      const endChapter = parsedStart + parsedCount - 1;
      const effectiveMode: BatchPostWriteMode = isProjectLockedFull ? 'standard' : postWriteMode;
      if (!isProjectLockedFull) {
        const desired = effectiveMode === 'compact' ? 'compact_budgeted' : 'full_5axis';
        const globalDefault = live.defaultPostWriteMode ?? 'full_5axis';
        useChapterReviewStore
          .getState()
          .setPostWriteModeOverride(desired === globalDefault ? null : desired);
      }
      const modeText =
        effectiveMode === 'compact'
          ? t('writing.batchLaunch.modeCompact')
          : t('writing.batchLaunch.modeStandard');
      const scopeHint = liveAdult
        ? t('writing.batchLaunch.promptTrackAdult')
        : t('writing.batchLaunch.promptTrackPublic');
      const note = directionNote.trim();
      const prompt = [
        t('writing.batchLaunch.promptHeader', {
          start: parsedStart,
          end: endChapter,
          count: parsedCount,
          cap: BATCH_SCENE_CAP,
        }),
        t('writing.batchLaunch.promptSyncMode', { mode: modeText }),
        scopeHint,
        ...(note ? [t('writing.batchLaunch.promptNote', { note })] : []),
        t('writing.batchLaunch.promptFlow'),
      ].join('\n');

      setAgentPanelOpen(true);
      const sent = await sendAgentMessage(prompt);
      if (sent) {
        setOpen(false);
        const sid = useAppStore.getState().agentSessionId;
        if (sid) openWritingRunView(sid);
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <AppDialog
      modalId="writing-batch-launch-dialog"
      open={open}
      onClose={() => setOpen(false)}
      size="md"
      iconName="library"
      title={t('writing.batchLaunch.title')}
      subtitle={t('writing.batchLaunch.subtitle', { cap: BATCH_SCENE_CAP })}
      data-testid="batch-writing-launch-dialog"
      footer={
        <>
          <Button appearance="subtle" onClick={() => setOpen(false)} disabled={submitting}>
            {t('agent.cancel')}
          </Button>
          <Button
            appearance="primary"
            icon={<FluentIcon name="sparkle" />}
            disabled={!canSubmit}
            data-testid="batch-writing-launch-submit"
            onClick={() => void handleSubmit()}
          >
            {t('writing.batchLaunch.submit')}
          </Button>
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-sm)' }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 'var(--space-xs)',
            flexWrap: 'wrap',
          }}
        >
          <span style={{ fontSize: 'var(--fontSizeBase200)', color: 'var(--on-surface-variant)' }}>
            {t('writing.batchLaunch.activeTrackLabel')}
          </span>
          <Badge
            appearance="tint"
            color={isAdultTrack ? 'warning' : 'brand'}
            size="small"
            shape="rounded"
            data-testid="batch-writing-track-badge"
            data-track-scope={isAdultTrack ? 'adult' : 'public'}
          >
            {trackLabel}
          </Badge>
        </div>

        {isAdultTrack && (
          <InlineNotice
            intent="warning"
            compact
            animated={false}
            data-testid="batch-writing-adult-warning"
          >
            {t('writing.batchLaunch.adultTrackWarning')}
          </InlineNotice>
        )}

        {blocked && (
          <InlineNotice
            intent="warning"
            compact
            animated={false}
            data-testid={trackState.trackMismatch ? 'batch-writing-track-mismatch' : undefined}
          >
            {t(
              isSandbox
                ? 'statusBar.demoReadonly'
                : trackState.trackMismatch
                  ? 'agent.handoffBlockedAdultToPublic'
                  : 'agent.childViewReadonlyBanner',
            )}
          </InlineNotice>
        )}

        {!blocked && activeSessionRunning && (
          <InlineNotice intent="info" compact animated={false}>
            {t('agent.chainRunBusy')}
          </InlineNotice>
        )}

        <Field label={t('writing.batchLaunch.startChapterLabel')}>
          <Input
            type="number"
            min={1}
            step={1}
            value={startChapter}
            disabled={blocked || submitting}
            data-testid="batch-writing-start-input"
            onChange={(_, data) => setStartChapter(data.value)}
          />
        </Field>

        <Field
          label={t('writing.batchLaunch.chapterCountLabel')}
          hint={t('writing.batchLaunch.sceneCapHint', { cap: BATCH_SCENE_CAP })}
        >
          <SegmentedControl
            variant="compact"
            aria-label={t('writing.batchLaunch.chapterCountLabel')}
            value={chapterCount}
            disabled={blocked || submitting}
            onChange={(val) => setChapterCount(val)}
            options={['2', '3', '4', '5'].map((n) => ({
              value: n,
              label: t('writing.batchLaunch.chapterCountOption', { n }),
            }))}
          />
        </Field>

        <Field
          label={t('writing.batchLaunch.syncModeLabel')}
          hint={isProjectLockedFull ? t('writing.postWriteMode.projectLockedFull') : undefined}
        >
          <SegmentedControl
            variant="compact"
            aria-label={t('writing.batchLaunch.syncModeLabel')}
            value={isProjectLockedFull ? 'standard' : postWriteMode}
            disabled={blocked || submitting}
            onChange={(val) => {
              if (isProjectLockedFull && val === 'compact') return;
              setPostWriteMode(val as BatchPostWriteMode);
            }}
            options={[
              {
                value: 'standard',
                label: t('writing.batchLaunch.modeStandard'),
                testId: 'batch-writing-mode-standard',
              },
              {
                value: 'compact',
                label: t('writing.batchLaunch.modeCompact'),
                disabled: isProjectLockedFull,
                testId: 'batch-writing-mode-compact',
              },
            ]}
          />
        </Field>

        <Field label={t('writing.batchLaunch.noteLabel')}>
          <Textarea
            value={directionNote}
            disabled={blocked || submitting}
            placeholder={t('writing.batchLaunch.notePlaceholder')}
            rows={3}
            data-testid="batch-writing-note-input"
            onChange={(_, data) => setDirectionNote(data.value)}
          />
        </Field>
      </div>
    </AppDialog>
  );
}
