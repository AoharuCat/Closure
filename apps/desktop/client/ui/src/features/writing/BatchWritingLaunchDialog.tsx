import { useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { AppDialog } from '../../shared/components/shells';
import {
  Badge,
  Button,
  Checkbox,
  Field,
  FluentIcon,
  Input,
  Textarea,
} from '../../shared/components/fluent';
import { InlineNotice } from '../../shared/components/feedback';
import { SegmentedControl } from '../../shared/components/SegmentedControl';
import { setAgentSessionParticipationGear } from '../../shared/api/agent';
import { hasDesktopMethod } from '../../shared/api/callDesktop';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useChapterReviewStore } from '../../shared/store/chapterReviewStore';
import type { NovelChapterMeta } from '../../shared/store/novelChapterSlice';
import {
  BALANCED_ASK_CATEGORIES_DEFAULT,
  extractProjectPostWriteDepth,
  PARTICIPATION_GEAR_DEFAULT,
  type BalancedAskCategory,
  type ParticipationGear,
} from '@closure/shared-contracts';
import { isSandboxShowcaseMeta } from '../tour/sandboxGuard';
import { isBatchWritingBlocked, resolveBatchWritingTrackState } from './batchWritingGuard';
import { openWritingRunView } from './writingRunNavigation';

const BATCH_SCENE_CAP = 8;

const PARTICIPATION_GEAR_OPTIONS: readonly ParticipationGear[] = [
  'smart',
  'steer',
  'balanced',
  'hands_off',
];

const BALANCED_ASK_CATEGORY_OPTIONS: readonly BalancedAskCategory[] = [
  'protagonist_safety',
  'information_gap',
  'direction_turn',
];

type BatchPostWriteMode = 'standard' | 'compact';

function computeDefaultStartChapter(chapters: readonly NovelChapterMeta[]): number {
  const mainline = chapters.filter(
    (ch) => ch.chapterKind !== 'interlude_bonus' && ch.chapterKind !== 'side_story',
  );
  const pool = mainline.length > 0 ? mainline : chapters;
  if (pool.length === 0) return 1;
  const maxOrdinal = pool.reduce((max, ch) => {
    const parsed = ch.displayNumber ? Number.parseInt(ch.displayNumber, 10) : NaN;
    const ord = Number.isFinite(parsed)
      ? parsed
      : Number.isFinite(ch.sortOrder)
        ? ch.sortOrder + 1
        : 0;
    return Math.max(max, ord);
  }, 0);
  const draft = pool.find(
    (ch) =>
      ch.status === 'draft' &&
      (ch.sections ?? []).reduce((acc, sec) => acc + (sec.wordCount ?? 0), 0) === 0,
  );
  if (draft) {
    const parsed = draft.displayNumber ? Number.parseInt(draft.displayNumber, 10) : NaN;
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
    if (Number.isFinite(draft.sortOrder)) return Math.max(1, draft.sortOrder + 1);
  }
  return Math.max(1, maxOrdinal + 1);
}

/** Dual-track-safe launcher modal for sequential multi-chapter batch drafting. */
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
    agentParticipationGear,
    agentBalancedAskCategories,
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
      agentParticipationGear: s.agentParticipationGear ?? PARTICIPATION_GEAR_DEFAULT,
      agentBalancedAskCategories: s.agentBalancedAskCategories ?? BALANCED_ASK_CATEGORIES_DEFAULT,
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
  const [participationGear, setParticipationGear] =
    useState<ParticipationGear>(agentParticipationGear);
  const [askCategories, setAskCategories] = useState<BalancedAskCategory[]>(() => [
    ...agentBalancedAskCategories,
  ]);
  const [directionNote, setDirectionNote] = useState<string>('');
  const [gearSyncError, setGearSyncError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const prevOpenRef = useRef(false);
  useEffect(() => {
    const justOpened = open && !prevOpenRef.current;
    prevOpenRef.current = open;
    if (!justOpened) return;
    setStartChapter(String(defaultStart));
    setChapterCount('3');
    setPostWriteMode(inheritedBatchMode);
    setParticipationGear(agentParticipationGear);
    setAskCategories(
      agentBalancedAskCategories.length > 0
        ? [...agentBalancedAskCategories]
        : [...BALANCED_ASK_CATEGORIES_DEFAULT],
    );
    setDirectionNote('');
    setGearSyncError(null);
    setSubmitting(false);
  }, [open, defaultStart, inheritedBatchMode, agentParticipationGear, agentBalancedAskCategories]);

  const toggleAskCategory = (cat: BalancedAskCategory, checked: boolean) => {
    setAskCategories((prev) => {
      if (checked) return prev.includes(cat) ? prev : [...prev, cat];
      return prev.filter((item) => item !== cat);
    });
  };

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
      const liveSessionId = live.agentSessionId;
      const effectiveCategories: BalancedAskCategory[] =
        participationGear === 'balanced' && askCategories.length > 0
          ? askCategories
          : [...BALANCED_ASK_CATEGORIES_DEFAULT];
      setGearSyncError(null);
      if (liveSessionId && hasDesktopMethod('agent', 'setAgentSessionParticipationGear')) {
        let gearRes: Awaited<ReturnType<typeof setAgentSessionParticipationGear>>;
        try {
          gearRes = await setAgentSessionParticipationGear(
            liveSessionId,
            live.currentProject?.path,
            participationGear,
            participationGear === 'balanced'
              ? { balancedAskCategories: effectiveCategories }
              : undefined,
          );
        } catch (err) {
          const msg = err instanceof Error && err.message ? err.message : '';
          setGearSyncError(
            msg
              ? `${t('writingPage.batchLaunch.gearSyncError')} (${msg})`
              : t('writingPage.batchLaunch.gearSyncError'),
          );
          return;
        }
        if (!gearRes?.ok) {
          setGearSyncError(t('writingPage.batchLaunch.gearSyncError'));
          return;
        }
        useAppStore.setState({
          agentParticipationGear: participationGear,
          ...(participationGear === 'balanced'
            ? { agentBalancedAskCategories: effectiveCategories }
            : {}),
        });
      }

      const modeText =
        effectiveMode === 'compact'
          ? t('writing.batchLaunch.modeCompact')
          : t('writing.batchLaunch.modeStandard');
      const gearLabel = t(`writing.batchLaunch.gear.${participationGear}`);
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
        t('writing.batchLaunch.promptGear', { gear: gearLabel }),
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

        {gearSyncError && (
          <InlineNotice
            intent="warning"
            role="alert"
            compact
            animated={false}
            data-testid="batch-writing-gear-error"
          >
            {gearSyncError}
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
          label={t('writing.batchLaunch.gearLabel')}
          hint={t(`writing.batchLaunch.gearHint.${participationGear}`)}
        >
          <SegmentedControl
            variant="compact"
            aria-label={t('writing.batchLaunch.gearLabel')}
            value={participationGear}
            disabled={blocked || submitting}
            onChange={(val) => setParticipationGear(val as ParticipationGear)}
            options={PARTICIPATION_GEAR_OPTIONS.map((gear) => ({
              value: gear,
              label: t(`writing.batchLaunch.gear.${gear}`),
              testId: `batch-writing-gear-${gear}`,
            }))}
          />
        </Field>

        {participationGear === 'balanced' && (
          <Field label={t('writing.batchLaunch.askCategoriesLabel')}>
            <div
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                gap: 'var(--space-xs)',
              }}
              data-testid="batch-writing-balanced-categories"
            >
              {BALANCED_ASK_CATEGORY_OPTIONS.map((cat) => (
                <Checkbox
                  key={cat}
                  label={t(`writing.batchLaunch.askCategories.${cat}`)}
                  checked={askCategories.includes(cat)}
                  disabled={blocked || submitting}
                  data-testid={`batch-writing-ask-${cat}`}
                  onChange={(_, data) => toggleAskCategory(cat, Boolean(data.checked))}
                />
              ))}
            </div>
          </Field>
        )}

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
