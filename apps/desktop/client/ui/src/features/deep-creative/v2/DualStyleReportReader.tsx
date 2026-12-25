import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type {
  DeepInquiryDetailResult,
  DocVerifyStatus,
  InquirySourceCitationView,
} from '@closure/shared-contracts';
import type { AtlasSnapshotLocationBinding } from '../../../shared/api/atlasEcosystem';
import { useAppStore } from '../../../shared/store/appStore';
import { useWorldStateStore } from '../../../shared/store/worldStateStore';
import { useAtlasEcosystemStore } from '../../../shared/store/atlasEcosystemStore';
import { useDeepInquiryStore } from '../../../shared/store/deepInquiryStore';
import { useToastStore } from '../../../shared/store/toastStore';
import { sameProjectPath } from '../../../shared/store/projectRunBusy';
import { useI18n } from '../../../shared/i18n/useI18n';
import {
  Badge,
  Button,
  FluentIcon,
  MessageBar,
  MessageBarActions,
  MessageBarBody,
  Popover,
  PopoverSurface,
  PopoverTrigger,
} from '../../../shared/components/fluent';
import { CollapseMotion } from '../../../shared/components/motion';
import { renderAgentMessageMarkdown } from '../../../shared/utils/markdown';
import {
  adoptSandboxToUndercurrent,
  hasAuthorApplicationBridge,
} from '../../../shared/api/deepInquiryApi';
import { AuthorApplicationSection } from '../AuthorApplicationSection';

export interface SandboxBranchPlanView {
  branchId: string;
  candidateId: string;
  title: string;
  summary: string;
  pros: string[];
  cons: string[];
  recommended: boolean;
  affectedChaptersHint?: string;
  asOfEpisodeId?: string;
  actorPlanCount: number;
  factionClockCount: number;
  rippleCount: number;
}

export function extractSandboxBranchPlans(
  detail: DeepInquiryDetailResult,
): SandboxBranchPlanView[] {
  const candidates = Array.isArray(detail.applyPlanCandidates)
    ? detail.applyPlanCandidates.filter((c) => c.targetKind === 'world-undercurrent-plan')
    : [];
  const out: SandboxBranchPlanView[] = [];
  const trimStr = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
  const strList = (v: unknown): string[] =>
    Array.isArray(v)
      ? v.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
      : [];
  for (const cand of candidates) {
    const payload =
      cand.structuredPayload &&
      typeof cand.structuredPayload === 'object' &&
      !Array.isArray(cand.structuredPayload)
        ? (cand.structuredPayload as Record<string, unknown>)
        : {};
    const affectedChaptersHint = trimStr(payload.affectedChaptersHint);
    const asOfEpisodeId = trimStr(payload.asOfEpisodeId);
    out.push({
      branchId: trimStr(payload.branchId) || cand.candidateId,
      candidateId: cand.candidateId,
      title: trimStr(payload.title) || cand.title,
      summary: trimStr(payload.summary) || cand.summary,
      pros: strList(payload.pros),
      cons: strList(payload.cons),
      recommended: payload.recommended === true,
      ...(affectedChaptersHint ? { affectedChaptersHint } : {}),
      ...(asOfEpisodeId ? { asOfEpisodeId } : {}),
      actorPlanCount: Array.isArray(payload.actorAgendaPlans) ? payload.actorAgendaPlans.length : 0,
      factionClockCount: Array.isArray(payload.factionClocks) ? payload.factionClocks.length : 0,
      rippleCount: Array.isArray(payload.causalRipples) ? payload.causalRipples.length : 0,
    });
  }
  return out;
}

export interface DualStyleReportReaderProps {
  detail: DeepInquiryDetailResult;
  onJumpToReadingDoc?: (docId: string, physicalPage?: number) => void;
}

const VERIFY_BADGE_META: Record<
  DocVerifyStatus,
  { labelKey: string; color: 'success' | 'warning' | 'danger' | 'subtle'; icon?: 'check' | 'error' }
> = {
  on_page: { labelKey: 'deepCreative.v2.report.verifyOnPage', color: 'success', icon: 'check' },
  elsewhere: { labelKey: 'deepCreative.v2.report.verifyElsewhere', color: 'warning' },
  not_found: { labelKey: 'deepCreative.v2.report.verifyNotFound', color: 'danger', icon: 'error' },
  no_document: { labelKey: 'deepCreative.v2.report.verifyNoDoc', color: 'subtle' },
};

function CitationVerifyRow({
  cit,
  t,
  onJumpToReadingDoc,
}: {
  cit: InquirySourceCitationView;
  t: (key: string, params?: Record<string, string | number>) => string;
  onJumpToReadingDoc?: (docId: string, physicalPage?: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const [triggerEl, setTriggerEl] = useState<HTMLElement | null>(null);
  const meta = VERIFY_BADGE_META[cit.verifyStatus];

  return (
    <div className="di-source-row" data-verify-status={cit.verifyStatus}>
      <div className="di-source-row__main">
        <strong className="di-source-row__doc">{cit.docTitle}</strong>
        <blockquote className="di-source-row__quote">{cit.quoteExcerpt}</blockquote>
      </div>

      <Popover
        open={open}
        positioning={{
          position: 'above',
          align: 'end',
          target: triggerEl ?? undefined,
          fallbackPositions: ['below-end'],
        }}
        onOpenChange={(_, d) => setOpen(d.open)}
      >
        <PopoverTrigger disableButtonEnhancement>
          <Button
            ref={setTriggerEl}
            size="small"
            appearance="subtle"
            data-testid={`di-verify-badge-${cit.citationId}`}
          >
            <Badge appearance="tint" color={meta.color} shape="rounded">
              {meta.icon && <FluentIcon name={meta.icon} width={11} height={11} />}{' '}
              {t(meta.labelKey, {
                phys: cit.physicalPage ?? cit.claimedPage ?? '?',
                printed: cit.printedPage ?? '-',
              })}
            </Badge>
          </Button>
        </PopoverTrigger>
        <PopoverSurface className="di-citation-popover">
          <div className="di-citation-popover__title">{cit.docTitle}</div>
          {(cit.physicalPage || cit.printedPage) && (
            <div className="di-citation-popover__meta">
              {t('deepCreative.v2.report.dualPageMeta', {
                phys: cit.physicalPage ?? cit.claimedPage ?? '-',
                printed: cit.printedPage ?? '-',
              })}
            </div>
          )}
          {cit.verifyStatus === 'not_found' && (
            <p className="di-citation-popover__warn">
              {t('deepCreative.v2.report.notFoundWarning')}
            </p>
          )}
          {cit.verifyStatus === 'no_document' && (
            <p className="di-muted-hint">{t('deepCreative.v2.report.noDocHint')}</p>
          )}
          {cit.docId && onJumpToReadingDoc && cit.verifyStatus !== 'no_document' && (
            <Button
              size="small"
              appearance="primary"
              onClick={() => {
                setOpen(false);
                onJumpToReadingDoc(cit.docId, cit.physicalPage ?? cit.claimedPage);
              }}
            >
              {t('deepCreative.v2.report.openSourcePage')}
            </Button>
          )}
        </PopoverSurface>
      </Popover>
    </div>
  );
}

interface StageOutcomeAppliedItem {
  kind: string;
  target: string;
  ok: boolean;
  error?: string;
}

interface StageOutcomeStagedItem {
  label: string;
  status?: string;
}

export interface StageApplyFeedbackView {
  ok: boolean;
  stagedCount: number;
  applicationId?: string;
  error?: string;
  applied: StageOutcomeAppliedItem[];
  staged: StageOutcomeStagedItem[];
  errors: string[];
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

export function normalizeStageApplyFeedback(
  raw: unknown,
  fallbackError: string,
): StageApplyFeedbackView {
  const rec = asRecord(raw);
  if (!rec) {
    return {
      ok: false,
      stagedCount: 0,
      error: fallbackError,
      applied: [],
      staged: [],
      errors: [fallbackError],
    };
  }
  const applied: StageOutcomeAppliedItem[] = Array.isArray(rec.applied)
    ? rec.applied
        .map((item) => asRecord(item))
        .filter((item): item is Record<string, unknown> => item !== null)
        .map((item) => ({
          kind: typeof item.kind === 'string' ? item.kind : 'target',
          target:
            typeof item.target === 'string'
              ? item.target
              : typeof item.targetId === 'string'
                ? item.targetId
                : 'unknown',
          ok: typeof item.ok === 'boolean' ? item.ok : true,
          ...(typeof item.error === 'string' ? { error: item.error } : {}),
        }))
    : [];

  const staged: StageOutcomeStagedItem[] = Array.isArray(rec.staged)
    ? rec.staged
        .map((item) => asRecord(item))
        .filter((item): item is Record<string, unknown> => item !== null)
        .map((item) => {
          const targetKind = typeof item.targetKind === 'string' ? item.targetKind : '';
          const targetId = typeof item.targetId === 'string' ? item.targetId : '';
          const candidateKey =
            typeof item.candidateKey === 'string'
              ? item.candidateKey
              : typeof item.candidateId === 'string'
                ? item.candidateId
                : '';
          const proposalId = typeof item.proposalId === 'string' ? item.proposalId : '';
          const targetPart =
            targetKind && targetId
              ? `${targetKind}:${targetId}`
              : targetId || candidateKey || proposalId || 'staged';
          return {
            label:
              candidateKey && targetKind && targetId
                ? `${candidateKey} → ${targetKind}:${targetId}`
                : targetPart,
            ...(typeof item.status === 'string' ? { status: item.status } : {}),
          };
        })
    : [];

  const errors: string[] = Array.isArray(rec.errors)
    ? rec.errors.filter((e): e is string => typeof e === 'string' && e.trim().length > 0)
    : [];
  const topError =
    typeof rec.error === 'string' && rec.error.trim().length > 0 ? rec.error.trim() : undefined;
  if (topError && !errors.includes(topError)) {
    errors.unshift(topError);
  }
  const ok = rec.ok === true && errors.length === 0;
  const stagedCount =
    typeof rec.stagedCount === 'number' && Number.isFinite(rec.stagedCount)
      ? rec.stagedCount
      : staged.length;

  return {
    ok,
    stagedCount,
    ...(typeof rec.applicationId === 'string' ? { applicationId: rec.applicationId } : {}),
    ...(topError ? { error: topError } : {}),
    applied,
    staged,
    errors,
  };
}

export interface DetectedAtlasRoutePreview {
  objectIds: string[];
  titles: string[];
  label: string;
}

/**
 * Pure detector that extracts Atlas route or landmark references mentioned in
 * DeepInquiry markdown reports, prioritizing explicit arrow-delimited chains
 * (e.g. `黑松岭 → 断魂桥 → 寒霜城`) before falling back to ordered location hits.
 */
export function extractAtlasRouteFromReport(
  markdown: string,
  locations: readonly Pick<AtlasSnapshotLocationBinding, 'objectId' | 'locationId' | 'title'>[],
  fallbackLabel?: string,
): DetectedAtlasRoutePreview | null {
  if (!markdown.trim() || locations.length === 0) return null;

  const sortedByLen = [...locations]
    .filter((loc) => loc.title.trim().length >= 2)
    .sort((a, b) => b.title.length - a.title.length);

  const matchSegment = (segment: string) => {
    const trimmed = segment.trim();
    if (!trimmed) return null;
    for (const loc of sortedByLen) {
      if (
        trimmed.includes(loc.title) ||
        trimmed.includes(loc.objectId) ||
        (loc.locationId && trimmed.includes(loc.locationId))
      ) {
        return loc;
      }
    }
    return null;
  };

  // Pass 1: explicit arrow-delimited route chains in lines
  const lines = markdown.split(/\r?\n/);
  for (const line of lines) {
    if (!/(?:→|->|⟶|=>)/.test(line)) continue;
    const segments = line.split(/(?:→|->|⟶|=>)/);
    const matchedIds: string[] = [];
    const matchedTitles: string[] = [];
    const seen = new Set<string>();
    for (const seg of segments) {
      const hit = matchSegment(seg);
      if (hit && !seen.has(hit.objectId)) {
        seen.add(hit.objectId);
        matchedIds.push(hit.objectId);
        matchedTitles.push(hit.title);
      }
    }
    if (matchedIds.length >= 2) {
      return {
        objectIds: matchedIds,
        titles: matchedTitles,
        label: matchedTitles.join(' → '),
      };
    }
  }

  // Pass 2: ordered mention scan across the report
  const hits: Array<{ index: number; objectId: string; title: string }> = [];
  const seenIds = new Set<string>();
  for (const loc of sortedByLen) {
    if (seenIds.has(loc.objectId)) continue;
    let idx = markdown.indexOf(loc.title);
    if (idx === -1) idx = markdown.indexOf(loc.objectId);
    if (idx === -1 && loc.locationId) idx = markdown.indexOf(loc.locationId);
    if (idx >= 0) {
      seenIds.add(loc.objectId);
      hits.push({ index: idx, objectId: loc.objectId, title: loc.title });
    }
  }
  hits.sort((a, b) => a.index - b.index);
  if (hits.length >= 2) {
    const sliced = hits.slice(0, 8);
    return {
      objectIds: sliced.map((h) => h.objectId),
      titles: sliced.map((h) => h.title),
      label: fallbackLabel?.trim() || sliced.map((h) => h.title).join(' → '),
    };
  }
  if (
    hits.length === 1 &&
    /(?:地图|路线|咽喉|沙盘|通道|撤退|合围|atlas|route|chokepoint)/i.test(markdown)
  ) {
    return {
      objectIds: [hits[0].objectId],
      titles: [hits[0].title],
      label: fallbackLabel?.trim() || hits[0].title,
    };
  }
  return null;
}

export function DualStyleReportReader({ detail, onJumpToReadingDoc }: DualStyleReportReaderProps) {
  const {
    resolvedLocale,
    projectPath,
    activePage,
    focusWorldMap,
    atlasHostTarget,
    setProjectTreeOpen,
    setActiveSidebarPanel,
  } = useAppStore(
    useShallow((s) => ({
      resolvedLocale: s.resolvedLocale,
      projectPath: s.currentProject?.path ?? null,
      activePage: s.activePage,
      focusWorldMap: s.focusWorldMap,
      atlasHostTarget: s.atlasHostTarget,
      setProjectTreeOpen: s.setProjectTreeOpen,
      setActiveSidebarPanel: s.setActiveSidebarPanel,
    })),
  );
  const { diMarkRunSeen, diStageApplyPlan, diCloseRun } = useDeepInquiryStore(
    useShallow((s) => ({
      diMarkRunSeen: s.diMarkRunSeen,
      diStageApplyPlan: s.diStageApplyPlan,
      diCloseRun: s.diCloseRun,
    })),
  );
  const { atlasSnapshot, atlasSnapshotProjectPath, refreshAtlasSnapshot } = useAtlasEcosystemStore(
    useShallow((s) => ({
      atlasSnapshot: s.atlasSnapshot,
      atlasSnapshotProjectPath: s.atlasSnapshotProjectPath,
      refreshAtlasSnapshot: s.refreshAtlasSnapshot,
    })),
  );
  const { applyWorldSimDashboard, loadWorldSimDashboard, setWorldActiveTab } = useWorldStateStore(
    useShallow((s) => ({
      applyWorldSimDashboard: s.applyWorldSimDashboard,
      loadWorldSimDashboard: s.loadWorldSimDashboard,
      setWorldActiveTab: s.setWorldActiveTab,
    })),
  );
  const { t } = useI18n(resolvedLocale);
  const showToast = useToastStore((s) => s.showToast);

  const [styleMode, setStyleMode] = useState<'story' | 'audit'>('story');
  const [staging, setStaging] = useState(false);
  const [stageFeedback, setStageFeedback] = useState<StageApplyFeedbackView | null>(null);
  const [landingReportExpanded, setLandingReportExpanded] = useState(false);
  const landingReportId = useId();
  const [adoptingBranchId, setAdoptingBranchId] = useState<string | null>(null);
  const [adoptedBranchIds, setAdoptedBranchIds] = useState<Record<string, true>>({});

  const run = detail.run;
  const landingReport = detail.landingExecutionReport ?? run?.landingExecutionReport;
  const activeRunIdRef = useRef<string | undefined>(run?.runId);
  activeRunIdRef.current = run?.runId;

  useEffect(() => {
    setLandingReportExpanded(false);
    setStageFeedback(null);
    setStaging(false);
    setAdoptingBranchId(null);
    setAdoptedBranchIds({});
  }, [run?.runId]);

  const sandboxBranches = useMemo(() => extractSandboxBranchPlans(detail), [detail]);

  const handleOpenUndercurrentClock = () => {
    setProjectTreeOpen(true);
    setActiveSidebarPanel('world');
    setWorldActiveTab('undercurrent');
    void loadWorldSimDashboard();
  };

  const handleAdoptSandboxBranch = async (branch: SandboxBranchPlanView) => {
    if (!run || !projectPath || adoptingBranchId !== null) return;
    setAdoptingBranchId(branch.branchId);
    try {
      const res = await adoptSandboxToUndercurrent({
        projectPath,
        runId: run.runId,
        branchId: branch.branchId,
        ...(branch.asOfEpisodeId ? { asOfEpisodeId: branch.asOfEpisodeId } : {}),
        confirmedByAuthor: true,
      });
      if (activeRunIdRef.current !== run.runId) return;
      if (res.ok) {
        setAdoptedBranchIds((prev) => ({ ...prev, [branch.branchId]: true }));
        if (res.dashboard) {
          applyWorldSimDashboard(res.dashboard, projectPath);
        } else {
          void loadWorldSimDashboard(true);
        }
        showToast(
          t('deepCreative.v2.sandbox.adoptedToast', { title: branch.title }),
          'success',
          3600,
        );
      } else {
        showToast(
          t('deepCreative.v2.sandbox.adoptFailedToast', {
            reason: res.error ?? t('deepCreative.v2.report.stageUnknownFailure'),
          }),
          'error',
          4000,
        );
      }
    } finally {
      if (activeRunIdRef.current === run.runId) {
        setAdoptingBranchId(null);
      }
    }
  };

  useEffect(() => {
    if (run && run.unreadResults > 0) {
      void diMarkRunSeen(run.runId);
    }
  }, [run, diMarkRunSeen]);

  useEffect(() => {
    if (!projectPath || typeof refreshAtlasSnapshot !== 'function') return;
    if (atlasSnapshot && sameProjectPath(atlasSnapshotProjectPath, projectPath)) return;
    void refreshAtlasSnapshot(projectPath).catch(() => {});
  }, [projectPath, atlasSnapshot, atlasSnapshotProjectPath, refreshAtlasSnapshot]);

  const activeMarkdown =
    styleMode === 'story'
      ? detail.narrativeReportMarkdown || detail.auditReportMarkdown || ''
      : detail.auditReportMarkdown || detail.narrativeReportMarkdown || '';

  const reportHtml = useMemo(
    () => (activeMarkdown ? renderAgentMessageMarkdown(activeMarkdown) : ''),
    [activeMarkdown],
  );

  const activeAtlasSnapshot =
    atlasSnapshot &&
    (!projectPath ||
      !atlasSnapshotProjectPath ||
      sameProjectPath(atlasSnapshotProjectPath, projectPath))
      ? atlasSnapshot
      : null;

  const detectedRoute = useMemo(() => {
    if (!activeAtlasSnapshot?.hasAtlas || activeAtlasSnapshot.locationBindings.length === 0) {
      return null;
    }
    const sourceText = [activeMarkdown, run?.rootQuestion ?? ''].filter(Boolean).join('\n');
    return extractAtlasRouteFromReport(
      sourceText,
      activeAtlasSnapshot.locationBindings,
      run?.title,
    );
  }, [activeAtlasSnapshot, activeMarkdown, run?.rootQuestion, run?.title]);

  const hasIncomingAtlasHandoff = Boolean(
    atlasHostTarget &&
      atlasHostTarget.target.host === 'deepInquiry' &&
      (!projectPath || sameProjectPath(atlasHostTarget.projectPath, projectPath)),
  );

  const handlePreviewRouteOnAtlas = () => {
    if (!projectPath || !detectedRoute || typeof focusWorldMap !== 'function') return;
    const returnPage = activePage === 'world_map' ? 'overview' : activePage;
    focusWorldMap(
      projectPath,
      {
        kind: 'inquiry-route-preview',
        objectIds: detectedRoute.objectIds,
        label: detectedRoute.label,
      },
      {
        returnOrigin: {
          page: returnPage,
          label: t('deepCreative.v2.modeInquiry'),
          contextId: 'deepInquiry',
        },
      },
    );
  };

  const handleStageApply = async () => {
    if (!run || staging) return;
    const targetRunId = run.runId;
    setStaging(true);
    try {
      const res = await diStageApplyPlan({ runId: targetRunId });
      if (activeRunIdRef.current !== targetRunId) return;
      const feedback = normalizeStageApplyFeedback(
        res,
        t('deepCreative.v2.report.stageUnknownFailure'),
      );
      setStageFeedback(feedback);
      const laneUnavailable = feedback.error === 'author-application-lane-unavailable';
      const hasSuccessItems =
        !laneUnavailable &&
        (feedback.applied.some((a) => a.ok) ||
          feedback.stagedCount > 0 ||
          feedback.staged.length > 0);
      if (feedback.ok) {
        if (!hasSuccessItems) {
          showToast(t('deepCreative.v2.report.stageEmptyOutcome'), 'warning', 3200);
        } else if (feedback.applied.length > 0) {
          showToast(
            t('deepCreative.v2.report.stageOutcomeSuccess', {
              applied: feedback.applied.filter((a) => a.ok).length,
              staged: feedback.stagedCount || feedback.staged.length,
            }),
            'success',
            3200,
          );
        } else {
          showToast(
            t('deepCreative.v2.report.stagedSuccessToast', { count: feedback.stagedCount }),
            'success',
            2800,
          );
        }
      } else {
        const msg =
          feedback.error || feedback.errors[0] || t('deepCreative.v2.report.stageOutcomeFailed');
        showToast(msg, hasSuccessItems ? 'warning' : 'error', 4000);
      }
    } catch (err) {
      if (activeRunIdRef.current !== targetRunId) return;
      const msg =
        err instanceof Error ? err.message : t('deepCreative.v2.report.stageUnknownFailure');
      setStageFeedback({
        ok: false,
        stagedCount: 0,
        error: msg,
        applied: [],
        staged: [],
        errors: [msg],
      });
      showToast(msg, 'error', 4000);
    } finally {
      if (activeRunIdRef.current === targetRunId) {
        setStaging(false);
      }
    }
  };

  return (
    <section className="di-report-section" data-testid="di-dual-style-report">
      <div className="di-report-toolbar">
        <div className="di-pill-row" role="group" aria-label={t('deepCreative.v2.tabs.report')}>
          <button
            type="button"
            className={`di-pill-btn${styleMode === 'story' ? ' is-active' : ''}`}
            aria-pressed={styleMode === 'story'}
            data-testid="di-report-style-story"
            onClick={() => setStyleMode('story')}
          >
            {t('deepCreative.v2.report.styleStoryBible')}
          </button>
          <button
            type="button"
            className={`di-pill-btn${styleMode === 'audit' ? ' is-active' : ''}`}
            aria-pressed={styleMode === 'audit'}
            data-testid="di-report-style-audit"
            onClick={() => setStyleMode('audit')}
          >
            {t('deepCreative.v2.report.styleAuditDossier')}
          </button>
        </div>

        {landingReport && (
          <div className="di-landing-report-actions">
            <Badge appearance="tint" color="success" data-testid="di-approved-applied-badge">
              {t('deepCreative.v2.report.approvedAppliedBadge')}
            </Badge>
            <Button
              size="small"
              appearance="subtle"
              aria-expanded={landingReportExpanded}
              aria-controls={landingReportExpanded ? landingReportId : undefined}
              data-testid="di-landing-report-toggle"
              onClick={() => setLandingReportExpanded((prev) => !prev)}
            >
              {landingReportExpanded
                ? t('deepCreative.v2.report.landingReportToggleHide')
                : t('deepCreative.v2.report.landingReportToggleShow')}
            </Button>
          </div>
        )}

        {run && (
          <Button
            size="small"
            appearance="primary"
            disabled={staging}
            data-testid="di-stage-apply-btn"
            onClick={() => void handleStageApply()}
          >
            {staging
              ? t('deepCreative.v2.report.stagingApplyBtn')
              : t('deepCreative.v2.report.stageApplyBtn', {
                  count: detail.applyPlanCandidateCount ?? 0,
                })}
          </Button>
        )}
      </div>

      {landingReport && (
        <CollapseMotion visible={landingReportExpanded}>
          <div id={landingReportId} className="deep-creative-collapse-host">
            <div className="di-landing-report-panel" data-testid="di-landing-execution-report">
              <div className="di-landing-report-panel__meta">
                <span className="di-landing-report-panel__meta-item">
                  <span className="di-landing-report-panel__meta-label">
                    {t('deepCreative.v2.report.landingReportSnapshotLabel')}:
                  </span>
                  <code className="di-landing-report-panel__code">{landingReport.snapshotId}</code>
                </span>
                <span className="di-landing-report-panel__meta-item">
                  <span className="di-landing-report-panel__meta-label">
                    {t('deepCreative.v2.report.landingReportAppliedAtLabel')}:
                  </span>
                  <span className="di-landing-report-panel__meta-value">
                    {new Date(landingReport.appliedAtMs).toLocaleString(
                      resolvedLocale || undefined,
                    )}
                  </span>
                </span>
                <span className="di-landing-report-panel__meta-item">
                  <span className="di-landing-report-panel__meta-label">
                    {t('deepCreative.v2.report.landingReportLockPolicyLabel')}:
                  </span>
                  <code className="di-landing-report-panel__code">{landingReport.lockPolicy}</code>
                </span>
                <span className="di-landing-report-panel__meta-item">
                  <span className="di-landing-report-panel__meta-label">
                    {t('deepCreative.v2.report.landingReportFilePathLabel')}:
                  </span>
                  <code className="di-landing-report-panel__code">
                    {landingReport.reportFilePath}
                  </code>
                </span>
                {landingReport.storyDecisionId && (
                  <span className="di-landing-report-panel__meta-item">
                    <span className="di-landing-report-panel__meta-label">
                      {t('deepCreative.v2.report.landingReportDecisionIdLabel')}:
                    </span>
                    <code className="di-landing-report-panel__code">
                      {landingReport.storyDecisionId}
                    </code>
                  </span>
                )}
              </div>

              {landingReport.appliedDomains.length > 0 && (
                <div className="di-landing-report-panel__section">
                  <div className="di-landing-report-panel__heading">
                    {t('deepCreative.v2.report.landingReportDomainsHeading', {
                      count: landingReport.appliedDomains.length,
                    })}
                  </div>
                  <ul className="di-landing-report-panel__list">
                    {landingReport.appliedDomains.map((dom) => (
                      <li key={dom.domain} className="di-landing-report-panel__list-item">
                        <strong>{dom.domain}</strong> ({dom.itemCount}): {dom.summary}
                        {dom.affectedIds.length > 0 ? ` [${dom.affectedIds.join(', ')}]` : ''}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {landingReport.diffSummaryMarkdown && (
                <div className="di-landing-report-panel__section">
                  <div className="di-landing-report-panel__heading">
                    {t('deepCreative.v2.report.landingReportDiffHeading')}
                  </div>
                  <div
                    className="di-landing-report-panel__diff agent-msg-md"
                    dangerouslySetInnerHTML={{
                      __html: renderAgentMessageMarkdown(landingReport.diffSummaryMarkdown),
                    }}
                  />
                </div>
              )}

              {landingReport.skippedLockedItems.length > 0 && (
                <div className="di-landing-report-panel__section is-warning">
                  <div className="di-landing-report-panel__heading">
                    {t('deepCreative.v2.report.landingReportSkippedHeading', {
                      count: landingReport.skippedLockedItems.length,
                    })}
                  </div>
                  <ul className="di-landing-report-panel__list">
                    {landingReport.skippedLockedItems.map((item) => (
                      <li
                        key={`${item.domain}:${item.itemId}`}
                        className="di-landing-report-panel__list-item"
                      >
                        [{item.domain}]{' '}
                        <code className="di-landing-report-panel__code">{item.itemId}</code> (
                        {item.reason}){item.label ? ` — ${item.label}` : ''}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {landingReport.errors.length > 0 && (
                <div className="di-landing-report-panel__section is-error">
                  <div className="di-landing-report-panel__heading">
                    {t('deepCreative.v2.report.landingReportErrorsHeading', {
                      count: landingReport.errors.length,
                    })}
                  </div>
                  <ul className="di-landing-report-panel__list">
                    {landingReport.errors.map((errMsg, idx) => (
                      <li key={`err-${idx}`} className="di-landing-report-panel__list-item">
                        {errMsg}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          </div>
        </CollapseMotion>
      )}

      {sandboxBranches.length > 0 && (
        <section className="di-sandbox-outcome-section" data-testid="di-sandbox-outcome-section">
          <div className="di-sandbox-outcome-section__head">
            <div>
              <h4 className="di-sandbox-outcome-section__title">
                <FluentIcon name="shield" width={14} height={14} />{' '}
                {t('deepCreative.v2.sandbox.reportTitle')}
              </h4>
              <p className="di-sandbox-outcome-section__subtitle">
                {t('deepCreative.v2.sandbox.reportSubtitle')}
              </p>
            </div>
            <Button
              size="small"
              appearance="subtle"
              data-testid="di-sandbox-open-clock-btn"
              onClick={handleOpenUndercurrentClock}
            >
              {t('deepCreative.v2.sandbox.openUndercurrentBtn')}
            </Button>
          </div>

          <div className="di-sandbox-outcome-grid">
            {sandboxBranches.map((branch) => {
              const isAdopted = Boolean(adoptedBranchIds[branch.branchId]);
              const isAdopting = adoptingBranchId === branch.branchId;
              return (
                <article
                  key={branch.branchId}
                  className={`di-sandbox-outcome-card${branch.recommended ? ' is-recommended' : ''}`}
                  data-testid={`di-sandbox-branch-${branch.branchId}`}
                >
                  <div className="di-sandbox-outcome-card__head">
                    <h5 className="di-sandbox-outcome-card__title">{branch.title}</h5>
                    {branch.recommended && (
                      <span className="di-sandbox-outcome-card__rec">
                        {t('deepCreative.v2.sandbox.recommendedBadge')}
                      </span>
                    )}
                  </div>
                  <p className="di-sandbox-outcome-card__summary">{branch.summary}</p>
                  {(branch.actorPlanCount > 0 ||
                    branch.factionClockCount > 0 ||
                    branch.rippleCount > 0) && (
                    <p className="di-sandbox-outcome-card__meta">
                      {t('deepCreative.v2.sandbox.branchStats', {
                        actors: branch.actorPlanCount,
                        factions: branch.factionClockCount,
                        ripples: branch.rippleCount,
                      })}
                    </p>
                  )}
                  {branch.affectedChaptersHint && (
                    <p className="di-sandbox-outcome-card__meta">
                      {t('deepCreative.v2.sandbox.branchScopeHint', {
                        scope: branch.affectedChaptersHint,
                      })}
                    </p>
                  )}
                  {(branch.pros.length > 0 || branch.cons.length > 0) && (
                    <div className="di-sandbox-outcome-card__lists">
                      {branch.pros.length > 0 && (
                        <div>
                          <strong>{t('deepCreative.v2.sandbox.branchProsLabel')}</strong>
                          <ul>
                            {branch.pros.map((item, idx) => (
                              <li key={`pro-${idx}`}>{item}</li>
                            ))}
                          </ul>
                        </div>
                      )}
                      {branch.cons.length > 0 && (
                        <div>
                          <strong>{t('deepCreative.v2.sandbox.branchConsLabel')}</strong>
                          <ul>
                            {branch.cons.map((item, idx) => (
                              <li key={`con-${idx}`}>{item}</li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </div>
                  )}
                  <div className="di-sandbox-outcome-card__foot">
                    {isAdopted ? (
                      <span
                        className="di-sandbox-outcome-card__adopted"
                        data-testid={`di-sandbox-adopted-${branch.branchId}`}
                      >
                        {t('deepCreative.v2.sandbox.adoptedBadge')}
                      </span>
                    ) : (
                      <Button
                        size="small"
                        appearance="primary"
                        disabled={!run || !projectPath || adoptingBranchId !== null}
                        data-testid={`di-adopt-sandbox-${branch.branchId}`}
                        onClick={() => {
                          void handleAdoptSandboxBranch(branch);
                        }}
                      >
                        {isAdopting
                          ? t('deepCreative.v2.sandbox.adoptingBtn')
                          : t('deepCreative.v2.sandbox.adoptBtn')}
                      </Button>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      )}

      <div className="di-report-paper">
        {hasIncomingAtlasHandoff && (
          <MessageBar intent="info" data-testid="di-report-atlas-handoff-bar">
            <MessageBarBody>{t('deepCreative.v2.spatial.reportIncomingHandoff')}</MessageBarBody>
            <MessageBarActions>
              <Button
                size="small"
                appearance="primary"
                data-testid="di-report-return-launcher-btn"
                onClick={() => diCloseRun?.()}
              >
                {t('deepCreative.v2.spatial.reportReturnToLauncher')}
              </Button>
            </MessageBarActions>
          </MessageBar>
        )}
        {detectedRoute && projectPath && (
          <div className="di-report-atlas-bar" data-testid="di-atlas-route-preview-bar">
            <div className="di-report-atlas-bar__info">
              <span className="di-report-atlas-bar__label">
                {t('deepCreative.v2.spatial.reportRouteLabel', {
                  route: detectedRoute.titles.join(' → '),
                })}
              </span>
            </div>
            <Button
              size="small"
              appearance="secondary"
              icon={<FluentIcon name="globe" width={14} height={14} />}
              data-testid="di-preview-route-on-atlas-btn"
              onClick={handlePreviewRouteOnAtlas}
            >
              {t('deepCreative.v2.spatial.reportPreviewBtn')}
            </Button>
          </div>
        )}
        {reportHtml ? (
          <div
            className="di-report-paper__body agent-msg-md"
            dangerouslySetInnerHTML={{ __html: reportHtml }}
          />
        ) : (
          <p className="di-empty-hint">{t('deepCreative.v2.report.emptyReport')}</p>
        )}
      </div>

      {detail.sources.length > 0 && (
        <div className="di-sources-ledger" data-testid="di-sources-ledger">
          <h4 className="di-section-title">{t('deepCreative.v2.report.sourcesTableTitle')}</h4>
          <div className="di-sources-list">
            {detail.sources.map((cit) => (
              <CitationVerifyRow
                key={cit.citationId}
                cit={cit}
                t={t}
                onJumpToReadingDoc={onJumpToReadingDoc}
              />
            ))}
          </div>
        </div>
      )}

      <div className="di-application-bridge">
        <div className="di-application-bridge__head">
          <h4 className="di-section-title">{t('deepCreative.v2.report.applicationBridgeTitle')}</h4>
          <p className="di-muted-hint">{t('deepCreative.v2.report.casSafeHint')}</p>
        </div>
        {stageFeedback && (
          <div className="di-stage-outcome" data-testid="di-stage-apply-feedback">
            <MessageBar
              intent={
                !stageFeedback.ok || stageFeedback.errors.length > 0
                  ? stageFeedback.error !== 'author-application-lane-unavailable' &&
                    (stageFeedback.applied.some((a) => a.ok) || stageFeedback.stagedCount > 0)
                    ? 'warning'
                    : 'error'
                  : stageFeedback.applied.length === 0 && stageFeedback.stagedCount === 0
                    ? 'warning'
                    : 'success'
              }
              layout="multiline"
            >
              <MessageBarBody>
                {stageFeedback.ok && stageFeedback.errors.length === 0
                  ? stageFeedback.applied.length === 0 &&
                    stageFeedback.stagedCount === 0 &&
                    stageFeedback.staged.length === 0
                    ? t('deepCreative.v2.report.stageEmptyOutcome')
                    : t('deepCreative.v2.report.stageOutcomeSuccess', {
                        applied: stageFeedback.applied.filter((a) => a.ok).length,
                        staged: stageFeedback.stagedCount || stageFeedback.staged.length,
                      })
                  : stageFeedback.error !== 'author-application-lane-unavailable' &&
                      (stageFeedback.applied.some((a) => a.ok) || stageFeedback.stagedCount > 0)
                    ? t('deepCreative.v2.report.stageOutcomePartial', {
                        errorCount: stageFeedback.errors.length,
                        applied: stageFeedback.applied.filter((a) => a.ok).length,
                        staged: stageFeedback.stagedCount || stageFeedback.staged.length,
                      })
                    : t('deepCreative.v2.report.stageOutcomeFailed')}
              </MessageBarBody>
            </MessageBar>

            {stageFeedback.applied.length > 0 && (
              <div className="di-stage-outcome__group">
                <div className="di-stage-outcome__title">
                  {t('deepCreative.v2.report.stageAppliedHeading', {
                    count: stageFeedback.applied.length,
                  })}
                </div>
                <ul className="di-stage-outcome__list">
                  {stageFeedback.applied.map((item, idx) => (
                    <li
                      key={`${item.kind}-${item.target}-${idx}`}
                      className={`di-stage-outcome__item${item.ok ? '' : ' is-error'}`}
                    >
                      <span>{`${item.kind}: ${item.target}`}</span>
                      {item.error && <span className="di-stage-outcome__err">{item.error}</span>}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {stageFeedback.staged.length > 0 && (
              <div className="di-stage-outcome__group">
                <div className="di-stage-outcome__title">
                  {t('deepCreative.v2.report.stageStagedHeading', {
                    count: stageFeedback.staged.length,
                  })}
                </div>
                <ul className="di-stage-outcome__list">
                  {stageFeedback.staged.map((item, idx) => (
                    <li key={`${item.label}-${idx}`} className="di-stage-outcome__item">
                      <span>{item.label}</span>
                      {item.status && (
                        <Badge appearance="outline" size="small">
                          {item.status}
                        </Badge>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {stageFeedback.errors.length > 0 && (
              <div className="di-stage-outcome__group is-error">
                <div className="di-stage-outcome__title">
                  {t('deepCreative.v2.report.stageErrorsHeading', {
                    count: stageFeedback.errors.length,
                  })}
                </div>
                <ul className="di-stage-outcome__list">
                  {stageFeedback.errors.map((errMsg, idx) => (
                    <li key={`${errMsg}-${idx}`} className="di-stage-outcome__item is-error">
                      {errMsg}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
        {run && hasAuthorApplicationBridge() && <AuthorApplicationSection activityId={run.runId} />}
      </div>
    </section>
  );
}
