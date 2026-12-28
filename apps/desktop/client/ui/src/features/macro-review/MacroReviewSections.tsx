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

export type TranslateFn = (key: string, params?: Record<string, string | number>) => string;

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
                    <Badge key={chId} size="small" appearance="outline" color="subtle">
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

type ParsedAutoFactSection = { title: string | null; items: string[] };

const HANDOFF_TAG_RE =
  /\[\/?(?:volume_retrospective_handoff|carry_over_foreshadows|carry_over_info_gaps|volume_character_growth|author_highlights|next_volume_mandates)\b/i;

export function parseMacroAutoFactForDisplay(
  fact: { code?: string; summary: string },
  t: TranslateFn,
): { header: string | null; metrics: string | null; sections: ParsedAutoFactSection[] } {
  const raw = fact.summary.trim();
  if (fact.code !== 'volume_retrospective_handoff' && !HANDOFF_TAG_RE.test(raw)) {
    return { header: null, metrics: null, sections: raw ? [{ title: null, items: [raw] }] : [] };
  }
  const labels: Record<string, string> = {
    carry_over_foreshadows: t('cocreation.macroReview.col2.handoffForeshadows'),
    carry_over_info_gaps: t('cocreation.macroReview.col2.handoffInfoGaps'),
    volume_character_growth: t('cocreation.macroReview.col2.handoffGrowth'),
    author_highlights: t('cocreation.macroReview.col2.handoffHighlights'),
    next_volume_mandates: t('cocreation.macroReview.col2.handoffMandates'),
  };
  let header: string | null = null;
  let metrics: string | null = null;
  const sections: ParsedAutoFactSection[] = [];
  let cur: ParsedAutoFactSection = { title: null, items: [] };
  const flush = () => (cur.title !== null || cur.items.length > 0 ? sections.push(cur) : 0);
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^\[\/[a-z_][a-z0-9_]*\]$/i.test(line)) continue;
    const open = line.match(/^\[volume_retrospective_handoff\b([^\]]*)\]$/i);
    if (open) {
      const a = open[1] ?? '';
      header = t('cocreation.macroReview.col2.handoffHeader', {
        index: a.match(/\bindex=(\d+)/i)?.[1] ?? '1',
        volume: a.match(/\bvolume="([^"]*)"/i)?.[1]?.trim() || '-',
        chapters: a.match(/\bchapters=([\d-]+)/i)?.[1] ?? '-',
      });
      continue;
    }
    const sec = line.match(/^\[([a-z_][a-z0-9_]*)\]$/i);
    if (sec) {
      flush();
      cur = { title: labels[sec[1]!.toLowerCase()] ?? null, items: [] };
      continue;
    }
    if (/^fulfillment=/i.test(line) && /\bpacing=/i.test(line)) {
      metrics = t('cocreation.macroReview.col2.handoffMetrics', {
        fulfillment: line.match(/fulfillment=([^|]+)/i)?.[1]?.trim() ?? '-',
        overdue: line.match(/overdue=(\d+)/i)?.[1] ?? '0',
        avgWords: line.match(/avgWords=(\d+)/i)?.[1] ?? '0',
        unresolvedThreads: line.match(/unresolvedThreads=(\d+)/i)?.[1] ?? '0',
      });
      continue;
    }
    const item = line
      .replace(/^-\s*/, '')
      .replace(/\[\/?volume_retrospective_handoff(?:\s+[^\]]*)?\]/gi, '')
      .replace(/^\[\/?[a-z_][a-z0-9_]*(?:\s+[^\]]*)?\]\s*/gi, '')
      .replace(/^\((?:foreshadow|info_gap|promise|thread)\/[^)]*\)\s*/i, '')
      .trim();
    if (item) cur.items.push(item);
  }
  flush();
  return { header, metrics, sections };
}

export function MacroReviewHandoffColumn({
  report,
  notesDraft,
  effectiveReadOnly,
  savingDecisions,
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
            const parsed = parseMacroAutoFactForDisplay(fact, t);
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
