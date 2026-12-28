import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  MacroConflictItem,
  MacroHighlightCandidate,
  MacroReviewScopeLevel,
} from '@closure/shared-contracts';
import { FluentIcon } from '../../shared/components/fluent';
import { AlertBanner } from '../../shared/components/feedback';
import { PanelBody, PanelHeader, PanelShell } from '../../shared/components/panel';
import { AppDrawer, EmptyState, LoadingState, showAppToast } from '../../shared/components/shells';
import {
  hasMacroReviewBridge,
  type RunMacroReviewPulseIpcInput,
} from '../../shared/api/cocreationKernel';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useMacroReviewStore } from '../../shared/store/macroReviewStore';
import { MacroReviewActionBar } from './MacroReviewActionBar';
import { MacroDepictionDriftStrip } from './MacroDepictionDriftStrip';
import { MacroReviewPulseCard, MacroReviewTelemetrySection } from './MacroReviewPulseCard';
import {
  MacroReviewFindingsColumn,
  MacroReviewHandoffColumn,
  MacroReviewReaderColumn,
  resolveVolumeSliceForPhase,
  type EpisodeOutlineLite,
  type OutlinePhaseLite,
} from './MacroReviewSections';
import './macroReview.css';

export interface MacroReviewCenterProps {
  projectPath?: string;
  projectId?: string;
  currentChapterId?: string | null;
  readOnly?: boolean;
  embedded?: boolean;
  onNavigateChapter?: (chapterId: string) => void;
  onClose?: () => void;
}

type PulseTarget = Omit<RunMacroReviewPulseIpcInput, 'projectPath' | 'projectId'>;

const toLines = (text: string) =>
  text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

export function MacroReviewCenter({
  projectPath: explicitProjectPath,
  projectId: explicitProjectId,
  currentChapterId,
  readOnly = false,
  embedded = false,
  onNavigateChapter,
  onClose,
}: MacroReviewCenterProps) {
  const locale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const storeProjectPath = useAppStore((s) => s.currentProject?.path ?? '');
  const storeProjectId = useAppStore((s) => s.currentProject?.projectId ?? undefined);
  const novelChapters = useAppStore((s) => s.novelChapters);
  const selectChapter = useAppStore((s) => s.selectChapter);
  const rawOutline = useAppStore((s) => s.creativeFields.outline) as
    | { phases?: OutlinePhaseLite[] }
    | undefined;
  const rawEpisodes = useAppStore((s) => s.creativeFields.episode_outlines) as
    | EpisodeOutlineLite[]
    | undefined;
  const { t } = useI18n(locale);

  const projectPath = explicitProjectPath ?? storeProjectPath;
  const projectId = explicitProjectId ?? storeProjectId;
  const bridgeReady = hasMacroReviewBridge();
  const loadList = useMacroReviewStore((st) => st.loadList);
  const s = useMacroReviewStore();
  const [lastTarget, setLastTarget] = useState<PulseTarget | null>(null);
  const [notesDraft, setNotesDraft] = useState('');
  const [promotedIds, setPromotedIds] = useState<Record<string, boolean>>({});
  const [telemetryOpen, setTelemetryOpen] = useState(false);

  useEffect(() => {
    if (projectPath && bridgeReady) void loadList(projectPath, projectId);
  }, [bridgeReady, loadList, projectId, projectPath]);

  const activeItem = useMemo(
    () => s.items.find((it) => it.reviewId === s.selectedReviewId) ?? s.items[0] ?? null,
    [s.items, s.selectedReviewId],
  );
  const activeReport =
    s.pulsePreview && (!activeItem || s.pulsePreview.report.reviewId === activeItem.reviewId)
      ? s.pulsePreview.report
      : (activeItem?.report ?? s.pulsePreview?.report ?? null);

  useEffect(() => {
    setNotesDraft((activeItem?.authorHighlights ?? []).join('\n'));
  }, [activeItem?.reviewId, activeItem?.authorHighlights]);

  const effectiveReadOnly = readOnly || Boolean(s.pulsePreview?.sandboxReadonly);
  const chapterIds = useMemo(() => novelChapters.map((c) => c.id), [novelChapters]);
  const chapterOrderById = useMemo(
    () => new Map(novelChapters.map((c, idx) => [c.id, idx + 1])),
    [novelChapters],
  );
  const phaseTitlesById = useMemo(() => {
    const map: Record<string, string> = {};
    const phases = Array.isArray(rawOutline?.phases) ? rawOutline.phases : [];
    for (const p of phases) {
      const id = p?.id?.trim();
      const title = p?.title?.trim();
      if (id && title) map[id] = title;
    }
    return map;
  }, [rawOutline?.phases]);
  const chLabel = (chId: string) =>
    chapterOrderById.has(chId)
      ? t('cocreation.common.chapterNumber', { order: chapterOrderById.get(chId)! })
      : chId;

  const buildTarget = useCallback(
    (scopeLevel: MacroReviewScopeLevel, milestone: boolean): PulseTarget => {
      const phases = Array.isArray(rawOutline?.phases) ? rawOutline.phases : [];
      const episodes = Array.isArray(rawEpisodes) ? rawEpisodes : [];
      if (milestone) {
        return {
          scopeLevel: 'volume',
          targetId: 'milestone-full-book',
          targetTitle: t('cocreation.macroReview.scope.milestone'),
          milestoneIncluded: true,
          chapterIds,
        };
      }
      if (scopeLevel === 'volume') {
        let phaseIdx = -1;
        if (currentChapterId && phases.length > 0) {
          phaseIdx = phases.findIndex((p, i) =>
            resolveVolumeSliceForPhase(p, i, phases, episodes, novelChapters).includes(
              currentChapterId,
            ),
          );
        }
        if (
          phaseIdx < 0 &&
          activeReport?.scopeLevel === 'volume' &&
          !activeReport.milestoneIncluded &&
          phases.length > 0
        ) {
          phaseIdx = phases.findIndex((p) => p.id === activeReport.targetId);
        }
        if (phaseIdx < 0) phaseIdx = Math.max(0, phases.length - 1);
        const phase = phases[phaseIdx];
        const volNum = phaseIdx + 1;
        const volumeChapterIds = resolveVolumeSliceForPhase(
          phase,
          phaseIdx,
          phases,
          episodes,
          novelChapters,
        );
        return {
          scopeLevel: 'volume',
          targetId: phase?.id?.trim() || `vol-${volNum}`,
          targetTitle: phase?.title?.trim() || undefined,
          volumeIndex: volNum,
          milestoneIncluded: volNum % 2 === 0,
          chapterIds: volumeChapterIds,
        };
      }
      const tail = chapterIds.slice(-8);
      return {
        scopeLevel: 'unit',
        targetId: `unit-${Math.max(1, chapterIds.length - tail.length + 1)}-${Math.max(1, chapterIds.length)}`,
        chapterIds: tail.length > 0 ? tail : chapterIds,
      };
    },
    [
      activeReport?.milestoneIncluded,
      activeReport?.scopeLevel,
      activeReport?.targetId,
      chapterIds,
      currentChapterId,
      novelChapters,
      rawEpisodes,
      rawOutline?.phases,
      t,
    ],
  );

  const triggerPulse = async (scopeLevel: MacroReviewScopeLevel, milestone = false) => {
    if (!projectPath) return;
    const target = buildTarget(scopeLevel, milestone);
    setLastTarget(target);
    await s.runPulse({ projectPath, projectId, ...target });
  };

  const handleStartLayer2 = async () => {
    if (!projectPath || effectiveReadOnly) return;
    const baseTarget: PulseTarget =
      lastTarget ??
      (activeReport
        ? {
            scopeLevel: activeReport.scopeLevel,
            targetId: activeReport.targetId,
            milestoneIncluded: activeReport.milestoneIncluded,
          }
        : buildTarget('unit', false));
    const report = await s.runLayer2({
      projectPath,
      projectId,
      ...baseTarget,
      explicitTrigger: true,
    });
    if (report)
      showAppToast({ level: 'success', message: t('cocreation.macroReview.toast.layer2Done') });
  };

  const handleCancelLayer2 = async () => {
    if (!projectPath || effectiveReadOnly) return;
    const ok = await s.cancelActive(projectPath, projectId);
    if (ok) showAppToast({ level: 'info', message: t('cocreation.macroReview.toast.cancelled') });
  };

  const handleJumpChapter = (chapterId: string) => {
    if (!chapterId) return;
    if (onNavigateChapter) onNavigateChapter(chapterId);
    else selectChapter(chapterId);
    showAppToast({
      level: 'info',
      message: t('cocreation.macroReview.toast.jumped', {
        order: chapterOrderById.get(chapterId) ?? chapterId,
      }),
    });
    onClose?.();
  };

  const savedApprovedMandates = useMemo(
    () => new Set(activeItem?.approvedMandates ?? []),
    [activeItem?.approvedMandates],
  );
  const isMandateApproved = (m: { id: string; proposal: string; approvalState: string }) =>
    m.approvalState !== 'rejected' &&
    (m.approvalState === 'approved' ||
      savedApprovedMandates.has(m.proposal) ||
      savedApprovedMandates.has(m.id));

  const handleToggleMandate = async (mandateId: string, approved: boolean) => {
    if (!projectPath || !activeReport || effectiveReadOnly) return;
    const mandateStates: Record<string, 'pending_author_approval' | 'approved' | 'rejected'> = {};
    const approvedMandates: string[] = [];
    for (const m of activeReport.handoff.proposedMandates) {
      const state =
        m.id === mandateId
          ? approved
            ? 'approved'
            : 'pending_author_approval'
          : isMandateApproved(m)
            ? 'approved'
            : m.approvalState;
      mandateStates[m.id] = state;
      if (state === 'approved') {
        const proposal = m.proposal.trim();
        if (proposal) approvedMandates.push(proposal);
      }
    }
    await s.updateDecisions(projectPath, projectId, {
      reviewId: activeReport.reviewId,
      mandateStates,
      approvedMandates,
    });
  };

  const handleSaveNotes = async () => {
    if (!projectPath || !activeReport || effectiveReadOnly) return;
    const res = await s.updateDecisions(projectPath, projectId, {
      reviewId: activeReport.reviewId,
      authorHighlights: toLines(notesDraft),
    });
    if (res)
      showAppToast({ level: 'success', message: t('cocreation.macroReview.toast.notesSaved') });
  };

  const handleResolveConflict = async (
    conflict: MacroConflictItem,
    resolution: 'follow_layer1' | 'follow_layer2',
  ) => {
    if (!projectPath || !activeReport || effectiveReadOnly) return;
    await s.updateDecisions(projectPath, projectId, {
      reviewId: activeReport.reviewId,
      conflictResolutions: { [conflict.id]: resolution },
    });
  };

  const handlePromoteHighlight = async (h: MacroHighlightCandidate) => {
    if (!projectPath || !activeReport || effectiveReadOnly) return;
    const res = await s.updateDecisions(projectPath, projectId, {
      reviewId: activeReport.reviewId,
      promoteHighlightsToExemplars: [h],
      retainHighlightsToHindsight: [h],
    });
    if (res) {
      setPromotedIds((prev) => ({ ...prev, [h.id]: true }));
      showAppToast({
        level: 'success',
        message: t('cocreation.macroReview.toast.highlightPromoted'),
      });
    }
  };

  const handleToggleTelemetry = (nextOpen: boolean) => {
    setTelemetryOpen(nextOpen);
    if (nextOpen && projectPath && !s.loadingTelemetry)
      void s.loadTelemetry(projectPath, activeReport?.reviewId);
  };

  const showPulseCard = Boolean(
    activeReport &&
      (s.pulsePreview ||
        ['layer1_ready', 'running_l2', 'cancelled', 'failed'].includes(activeReport.status)),
  );
  const pulseCostEstimate =
    s.pulsePreview && activeReport && s.pulsePreview.report.reviewId === activeReport.reviewId
      ? s.pulsePreview.costEstimate
      : (activeItem?.costEstimate ?? null);

  return (
    <PanelShell
      surface={embedded ? 'chrome' : 'layer'}
      fill={false}
      className={embedded ? 'mr-panel mr-panel--embedded' : 'mr-panel'}
      data-testid="macro-review-center"
    >
      {!embedded && (
        <PanelHeader
          icon={<FluentIcon name="review" />}
          title={t('cocreation.macroReview.title')}
          subtitle={t('cocreation.macroReview.subtitle')}
        />
      )}
      <PanelBody>
        <div className="mr-stack">
          {s.error && (
            <AlertBanner intent="error" onDismiss={s.clearError}>
              {s.error}
            </AlertBanner>
          )}
          {!bridgeReady || !projectPath ? (
            <EmptyState
              iconName="review"
              decorated={false}
              title={t('cocreation.common.bridgeUnavailableTitle')}
              description={t('cocreation.common.bridgeUnavailableDesc')}
            />
          ) : (
            <>
              <MacroReviewActionBar
                items={s.items}
                selectedReviewId={activeItem?.reviewId ?? null}
                phaseTitlesById={phaseTitlesById}
                activeStale={Boolean(activeReport?.stale)}
                runningPulse={s.runningPulse}
                runningLayer2={s.runningLayer2}
                cancelling={s.cancelling}
                readOnly={effectiveReadOnly}
                onSelectReview={s.selectReview}
                onRunUnit={() => void triggerPulse('unit', false)}
                onRunVolume={() => void triggerPulse('volume', false)}
                onRunMilestone={() => void triggerPulse('volume', true)}
                onCancelLayer2={() => void handleCancelLayer2()}
                t={t}
              />

              <MacroDepictionDriftStrip projectPath={projectPath} onAfterJump={onClose} />

              {showPulseCard && activeReport && (
                <MacroReviewPulseCard
                  report={activeReport}
                  costEstimate={pulseCostEstimate}
                  chunks={activeItem?.chunks}
                  fromCache={s.pulsePreview?.fromCache}
                  sandboxReadonly={s.pulsePreview?.sandboxReadonly}
                  readOnly={readOnly}
                  runningLayer2={s.runningLayer2}
                  onStartLayer2={() => void handleStartLayer2()}
                  t={t}
                />
              )}

              {s.loadingList && !activeReport && (
                <LoadingState variant="skeleton" rows={3} label={t('cocreation.common.loading')} />
              )}
              {!s.loadingList && !activeReport && (
                <EmptyState
                  iconName="review"
                  decorated={false}
                  title={t('cocreation.macroReview.empty.title')}
                  description={t('cocreation.macroReview.empty.desc')}
                />
              )}

              {activeReport && (
                <div className="mr-columns" data-testid="macro-columns">
                  <MacroReviewFindingsColumn
                    report={activeReport}
                    chLabel={chLabel}
                    onJumpChapter={handleJumpChapter}
                    t={t}
                  />
                  <MacroReviewHandoffColumn
                    report={activeReport}
                    notesDraft={notesDraft}
                    effectiveReadOnly={effectiveReadOnly}
                    savingDecisions={s.savingDecisions}
                    phaseTitlesById={phaseTitlesById}
                    isMandateApproved={isMandateApproved}
                    onToggleMandate={(id, approved) => void handleToggleMandate(id, approved)}
                    onNotesChange={setNotesDraft}
                    onSaveNotes={() => void handleSaveNotes()}
                    t={t}
                  />
                  <MacroReviewReaderColumn
                    report={activeReport}
                    effectiveReadOnly={effectiveReadOnly}
                    savingDecisions={s.savingDecisions}
                    promotedIds={promotedIds}
                    chLabel={chLabel}
                    onResolveConflict={(c, r) => void handleResolveConflict(c, r)}
                    onPromoteHighlight={(h) => void handlePromoteHighlight(h)}
                    t={t}
                  />
                </div>
              )}

              <MacroReviewTelemetrySection
                open={telemetryOpen}
                loading={s.loadingTelemetry}
                telemetry={s.telemetry}
                backfillProgress={s.backfillProgress}
                onToggle={handleToggleTelemetry}
                t={t}
              />
            </>
          )}
        </div>
      </PanelBody>
    </PanelShell>
  );
}

export interface MacroReviewDrawerProps extends MacroReviewCenterProps {
  open: boolean;
  onClose: () => void;
}

export function MacroReviewDrawer({ open, onClose, ...panelProps }: MacroReviewDrawerProps) {
  const locale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const { t } = useI18n(locale);
  return (
    <AppDrawer
      modalId="macro-review-center-drawer"
      open={open}
      onClose={onClose}
      size="xl"
      iconName="review"
      title={t('cocreation.macroReview.title')}
      subtitle={t('cocreation.macroReview.subtitle')}
      data-testid="macro-review-center-drawer"
    >
      <MacroReviewCenter {...panelProps} embedded onClose={onClose} />
    </AppDrawer>
  );
}

export default MacroReviewDrawer;
