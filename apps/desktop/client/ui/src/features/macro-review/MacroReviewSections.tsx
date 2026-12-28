import type {
  MacroConflictItem,
  MacroHighlightCandidate,
  MacroReviewReport,
} from '@closure/shared-contracts';
import {
  Badge,
  Button,
  Checkbox,
  Divider,
  Field,
  FluentIcon,
  Textarea,
} from '../../shared/components/fluent';
import { InlineNotice } from '../../shared/components/feedback';
import { formatMacroIssueText } from './MacroReviewPulseCard';
import { parseMacroAutoFactForDisplay, type TranslateFn } from './macroAutoFactParser';

export { parseMacroAutoFactForDisplay, type TranslateFn } from './macroAutoFactParser';

export type OutlinePhaseLite = {
  id?: string;
  title?: string;
  estimated_chapters?: number;
  story_units?: Array<{ id?: string; estimated_episodes?: number }>;
};
export type EpisodeOutlineLite = {
  id?: string;
  index?: number;
  phase_ref?: string | null;
  unit_ref?: string | null;
};
export type ChapterLite = { id: string; episodeRefs?: ReadonlyArray<string> };

const FALLBACK_VOLUME_CHAPTER_WINDOW = 30;
const severityTone = (s: 'info' | 'warning' | 'blocker') =>
  s === 'blocker' ? 'danger' : s === 'warning' ? 'warning' : 'informative';

function resolvePhaseEstimatedCount(phase: OutlinePhaseLite | undefined): number {
  if (!phase) return 0;
  if (typeof phase.estimated_chapters === 'number' && phase.estimated_chapters > 0)
    return phase.estimated_chapters;
  if (!Array.isArray(phase.story_units)) return 0;
  return phase.story_units.reduce(
    (sum, u) =>
      sum +
      (typeof u.estimated_episodes === 'number' && u.estimated_episodes > 0
        ? u.estimated_episodes
        : 0),
    0,
  );
}

export function resolveVolumeSliceForPhase(
  phase: OutlinePhaseLite | undefined,
  phaseIdx: number,
  phases: readonly OutlinePhaseLite[],
  episodes: readonly EpisodeOutlineLite[],
  chapters: readonly ChapterLite[],
): string[] {
  const allIds = chapters.map((c) => c.id);
  if (phase?.id && episodes.length > 0) {
    const unitIds = new Set(
      (phase.story_units ?? []).map((u) => u.id).filter((id): id is string => Boolean(id)),
    );
    const matchedEps = episodes.filter(
      (ep) =>
        ep.phase_ref === phase.id || (!ep.phase_ref && ep.unit_ref && unitIds.has(ep.unit_ref)),
    );
    if (matchedEps.length > 0) {
      const epIds = new Set(
        matchedEps.map((ep) => ep.id).filter((id): id is string => Boolean(id)),
      );
      const epIndices = new Set(
        matchedEps
          .map((ep) => ep.index)
          .filter((i): i is number => typeof i === 'number' && Number.isInteger(i)),
      );
      const sliced = chapters
        .filter(
          (ch, idx) =>
            epIds.has(ch.id) || ch.episodeRefs?.some((ref) => epIds.has(ref)) || epIndices.has(idx),
        )
        .map((ch) => ch.id);
      if (sliced.length > 0) return sliced;
    }
  }
  if (phaseIdx >= 0 && phaseIdx < phases.length) {
    const count = resolvePhaseEstimatedCount(phases[phaseIdx]);
    if (count > 0) {
      const start = phases
        .slice(0, phaseIdx)
        .reduce((sum, p) => sum + resolvePhaseEstimatedCount(p), 0);
      if (start < allIds.length) return allIds.slice(start, start + count);
    }
  }
  return allIds.slice(-FALLBACK_VOLUME_CHAPTER_WINDOW);
}

export function MacroReviewFindingsColumn({
  report,
  chLabel,
  onJumpChapter,
  t,
}: {
  report: MacroReviewReport;
  chLabel: (chId: string) => string;
  onJumpChapter: (chapterId: string) => void;
  t: TranslateFn;
}) {
  return (
    <section className="mr-col" data-testid="macro-col-findings">
      <h3 className="mr-col__title">
        <FluentIcon name="warning" />
        {t('cocreation.macroReview.col1.title')}
      </h3>
      {report.layer1.findings.length === 0 ? (
        <p className="mr-muted">{t('cocreation.macroReview.col1.empty')}</p>
      ) : (
        report.layer1.findings.map((finding) => {
          const firstCh = finding.chapterIds[0];
          return (
            <article key={finding.id} className={`mr-item mr-item--${finding.severity}`}>
              <div className="mr-row mr-row--wrap mr-row--between">
                <span className="mr-text">{formatMacroIssueText(finding, t)}</span>
                <Badge size="small" appearance="tint" color={severityTone(finding.severity)}>
                  {t(`cocreation.macroReview.severity.${finding.severity}`)}
                </Badge>
              </div>
              {finding.chapterIds.length > 0 && (
                <div className="mr-chips">
                  {finding.chapterIds.slice(0, 6).map((chId) => (
                    <Badge key={chId} size="small" appearance="tint" color="informative">
                      {chLabel(chId)}
                    </Badge>
                  ))}
                </div>
              )}
              {finding.evidenceExcerpts?.[0] && (
                <blockquote className="mr-excerpt">{finding.evidenceExcerpts[0]}</blockquote>
              )}
              <div className="mr-row mr-row--wrap mr-row--between">
                {finding.retconBridgeRecommended ? (
                  <Badge size="small" appearance="tint" color="warning">
                    {t('cocreation.macroReview.col1.retconBridge')}
                  </Badge>
                ) : (
                  firstCh && (
                    <Button
                      size="small"
                      appearance="subtle"
                      icon={<FluentIcon name="openInNew" />}
                      data-testid={`macro-jump-${finding.id}`}
                      onClick={() => onJumpChapter(firstCh)}
                    >
                      {t('cocreation.macroReview.col1.jumpToFix')}
                    </Button>
                  )
                )}
              </div>
            </article>
          );
        })
      )}
    </section>
  );
}

export function MacroReviewHandoffColumn({
  report,
  notesDraft,
  effectiveReadOnly,
  savingDecisions,
  phaseTitlesById,
  isMandateApproved,
  onToggleMandate,
  onNotesChange,
  onSaveNotes,
  t,
}: {
  report: MacroReviewReport;
  notesDraft: string;
  effectiveReadOnly: boolean;
  savingDecisions: boolean;
  phaseTitlesById?: Readonly<Record<string, string>>;
  isMandateApproved: (m: { id: string; proposal: string; approvalState: string }) => boolean;
  onToggleMandate: (mandateId: string, approved: boolean) => void;
  onNotesChange: (next: string) => void;
  onSaveNotes: () => void;
  t: TranslateFn;
}) {
  return (
    <section className="mr-col" data-testid="macro-col-handoff">
      <h3 className="mr-col__title">
        <FluentIcon name="documentText" />
        {t('cocreation.macroReview.col2.title')}
      </h3>
      <div className="mr-stack mr-stack--tight">
        <h4 className="mr-subhead">{t('cocreation.macroReview.col2.autoFactsTitle')}</h4>
        {report.handoff.autoFacts.length === 0 ? (
          <p className="mr-muted">{t('cocreation.macroReview.col2.autoFactsEmpty')}</p>
        ) : (
          report.handoff.autoFacts.map((fact) => {
            const parsed = parseMacroAutoFactForDisplay(fact, t, phaseTitlesById);
            return (
              <div key={fact.id} className="mr-item">
                {parsed.header && <div className="mr-text">{parsed.header}</div>}
                {parsed.metrics && <p className="mr-muted">{parsed.metrics}</p>}
                {parsed.sections.map((section, idx) => (
                  <div
                    key={`${fact.id}-${section.title ?? idx}`}
                    className="mr-stack mr-stack--tight"
                  >
                    {section.title && <span className="mr-muted">{section.title}</span>}
                    {section.items.map((item, itemIdx) => (
                      <span key={`${fact.id}-${idx}-${itemIdx}`} className="mr-text">
                        {item}
                      </span>
                    ))}
                  </div>
                ))}
              </div>
            );
          })
        )}
      </div>
      <Divider />
      <div className="mr-stack mr-stack--tight">
        <h4 className="mr-subhead">{t('cocreation.macroReview.col2.mandatesTitle')}</h4>
        {report.handoff.proposedMandates.length === 0 ? (
          <p className="mr-muted">{t('cocreation.macroReview.col2.mandatesEmpty')}</p>
        ) : (
          report.handoff.proposedMandates.map((m) => (
            <article key={m.id} className="mr-item">
              <Checkbox
                checked={isMandateApproved(m)}
                disabled={effectiveReadOnly || savingDecisions}
                label={m.proposal}
                data-testid={`macro-mandate-${m.id}`}
                onChange={(_, data) => onToggleMandate(m.id, data.checked === true)}
              />
              <p className="mr-muted">{m.rationale}</p>
            </article>
          ))
        )}
      </div>
      <Divider />
      <div className="mr-stack mr-stack--tight">
        <Field label={t('cocreation.macroReview.col2.notesLabel')}>
          <Textarea
            rows={3}
            readOnly={effectiveReadOnly}
            value={notesDraft}
            placeholder={t('cocreation.macroReview.col2.notesPlaceholder')}
            data-testid="macro-notes-input"
            onChange={(_, data) => onNotesChange(data.value)}
          />
        </Field>
        {!effectiveReadOnly && (
          <Button
            size="small"
            appearance="secondary"
            icon={<FluentIcon name="save" />}
            disabled={savingDecisions}
            data-testid="macro-save-notes-btn"
            onClick={onSaveNotes}
          >
            {t('cocreation.common.save')}
          </Button>
        )}
      </div>
    </section>
  );
}

export function MacroReviewReaderColumn({
  report,
  effectiveReadOnly,
  savingDecisions,
  promotedIds,
  chLabel,
  onResolveConflict,
  onPromoteHighlight,
  t,
}: {
  report: MacroReviewReport;
  effectiveReadOnly: boolean;
  savingDecisions: boolean;
  promotedIds: Record<string, boolean>;
  chLabel: (chId: string) => string;
  onResolveConflict: (
    conflict: MacroConflictItem,
    resolution: 'follow_layer1' | 'follow_layer2',
  ) => void;
  onPromoteHighlight: (h: MacroHighlightCandidate) => void;
  t: TranslateFn;
}) {
  return (
    <section className="mr-col" data-testid="macro-col-reader">
      <h3 className="mr-col__title">
        <FluentIcon name="sparkle" />
        {t('cocreation.macroReview.col3.title')}
      </h3>
      {report.layer2 ? (
        <div className="mr-stack mr-stack--tight">
          {report.layer2.refusalDegraded && (
            <InlineNotice intent="warning" compact>
              {t('cocreation.macroReview.col3.refusalDegraded')}
            </InlineNotice>
          )}
          <div className="mr-item">
            <h4 className="mr-subhead">{t('cocreation.macroReview.col3.pullTitle')}</h4>
            <p className="mr-text">{report.layer2.readingPullSummary}</p>
            {report.layer2.pivotSuggestion && (
              <p className="mr-muted">{report.layer2.pivotSuggestion}</p>
            )}
          </div>
          {report.layer2.chapterPulses.length > 0 && (
            <div className="mr-pulse-bars" data-testid="macro-pulse-trajectory">
              {report.layer2.chapterPulses.map((p) => (
                <div key={p.chapterId} className="mr-pulse-bar-item">
                  <div
                    className={p.pullScore <= 2 ? 'mr-pulse-bar mr-pulse-bar--low' : 'mr-pulse-bar'}
                    style={{ height: `${Math.max(8, Math.round(p.pullScore * 8))}px` }}
                    title={
                      p.note
                        ? `Ch.${p.order}: ${p.pullScore}/5 · ${p.note}`
                        : `Ch.${p.order}: ${p.pullScore}/5`
                    }
                  />
                  <span className="mr-pulse-bar-label">{p.order}</span>
                </div>
              ))}
            </div>
          )}
          <div className="mr-item">
            <h4 className="mr-subhead">{t('cocreation.macroReview.col3.tasteTitle')}</h4>
            <p className="mr-text">{report.layer2.coreTasteFulfillment}</p>
          </div>
          <div className="mr-item">
            <h4 className="mr-subhead">{t('cocreation.macroReview.col3.livingTitle')}</h4>
            <p className="mr-text">{report.layer2.livingHumanVsCraftAssessment}</p>
          </div>
          <div className="mr-item">
            <h4 className="mr-subhead">{t('cocreation.macroReview.col3.emotionFlowTitle')}</h4>
            <p className="mr-text">{report.layer2.dualEmotionFlowAssessment}</p>
          </div>
        </div>
      ) : (
        <p className="mr-muted">{t('cocreation.macroReview.col3.layer2Pending')}</p>
      )}

      {report.conflicts.length > 0 && (
        <div className="mr-stack mr-stack--tight" data-testid="macro-conflicts">
          <Divider />
          <h4 className="mr-subhead">{t('cocreation.macroReview.col3.conflictsTitle')}</h4>
          {report.conflicts.map((conflict) => (
            <article key={conflict.id} className="mr-item">
              <span className="mr-text">{conflict.topic}</span>
              <div className="mr-conflict-grid">
                <div
                  className={
                    conflict.resolution === 'follow_layer1'
                      ? 'mr-conflict-side mr-conflict-side--chosen'
                      : 'mr-conflict-side'
                  }
                >
                  <span className="mr-subhead">{t('cocreation.macroReview.col3.layer1Label')}</span>
                  <p className="mr-muted">{conflict.layer1Position}</p>
                  <Button
                    size="small"
                    appearance={conflict.resolution === 'follow_layer1' ? 'primary' : 'subtle'}
                    disabled={effectiveReadOnly || savingDecisions}
                    data-testid={`macro-conflict-l1-${conflict.id}`}
                    onClick={() => onResolveConflict(conflict, 'follow_layer1')}
                  >
                    {t('cocreation.macroReview.col3.pickLayer1')}
                  </Button>
                </div>
                <div
                  className={
                    conflict.resolution === 'follow_layer2'
                      ? 'mr-conflict-side mr-conflict-side--chosen'
                      : 'mr-conflict-side'
                  }
                >
                  <span className="mr-subhead">{t('cocreation.macroReview.col3.layer2Label')}</span>
                  <p className="mr-muted">{conflict.layer2Position}</p>
                  <Button
                    size="small"
                    appearance={conflict.resolution === 'follow_layer2' ? 'primary' : 'subtle'}
                    disabled={effectiveReadOnly || savingDecisions}
                    data-testid={`macro-conflict-l2-${conflict.id}`}
                    onClick={() => onResolveConflict(conflict, 'follow_layer2')}
                  >
                    {t('cocreation.macroReview.col3.pickLayer2')}
                  </Button>
                </div>
              </div>
            </article>
          ))}
        </div>
      )}

      {(report.layer2?.highlights?.length ?? 0) > 0 && (
        <div className="mr-stack mr-stack--tight" data-testid="macro-highlights">
          <Divider />
          <h4 className="mr-subhead">{t('cocreation.macroReview.col3.highlightsTitle')}</h4>
          {report.layer2!.highlights.map((h) => (
            <article key={h.id} className="mr-item">
              <blockquote className="mr-excerpt">{h.excerpt}</blockquote>
              <p className="mr-muted">{h.reason}</p>
              <div className="mr-row mr-row--between">
                <span className="mr-muted">{chLabel(h.chapterId)}</span>
                <Button
                  size="small"
                  appearance={promotedIds[h.id] ? 'subtle' : 'secondary'}
                  icon={<FluentIcon name={promotedIds[h.id] ? 'check' : 'library'} />}
                  disabled={effectiveReadOnly || savingDecisions || Boolean(promotedIds[h.id])}
                  data-testid={`macro-promote-${h.id}`}
                  onClick={() => onPromoteHighlight(h)}
                >
                  {promotedIds[h.id]
                    ? t('cocreation.macroReview.col3.promoted')
                    : t('cocreation.macroReview.col3.promoteBtn')}
                </Button>
              </div>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
