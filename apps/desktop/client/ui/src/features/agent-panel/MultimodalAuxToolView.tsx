import './agent-multimodal.css';
import { z } from 'zod';
import { Button } from '../../shared/components/fluent';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { formatMediaTimestampMs } from './multimodalEvidence';
import { InlineNotice } from '../../shared/components/feedback';

const trackRefSchema = z.object({
  transcriptRevisionId: z.string().min(1),
  sourceByteHash: z.string().min(1),
  transcriptHash: z.string().min(1),
});

const subtitleCueItemSchema = z.object({
  cueId: z.string().min(1),
  startMs: z.number().nonnegative(),
  endMs: z.number().nonnegative(),
  text: z.string(),
  track: z.number().int().optional(),
});

const loadedTrackSchema = z.object({
  revision: z.object({
    format: z.enum(['srt', 'ass', 'vtt']),
    sourceKind: z.enum(['explicit', 'embedded']),
    sourcePath: z.string().optional(),
    trackId: z.string().nullable(),
    language: z.string().nullable(),
    offsetMs: z.number(),
    calibrated: z.boolean(),
    notes: z.array(z.string()).default([]),
  }),
  cues: z.array(subtitleCueItemSchema),
  truncated: z.boolean(),
  bytesRead: z.number().nonnegative().optional(),
});

const mediaSubtitlesSelectionRequiredSchema = z.object({
  materialId: z.string().min(1),
  requested: z.object({ startMs: z.number().nonnegative(), endMs: z.number().nonnegative() }),
  selectionRequired: z.literal(true),
  reason: z.string().min(1),
  availableTracks: z.array(trackRefSchema),
  tracks: z.array(loadedTrackSchema).default([]),
  limitations: z.array(z.string()).default([]),
});

const mediaSubtitlesSelectedSchema = z.object({
  materialId: z.string().min(1),
  requested: z.object({ startMs: z.number().nonnegative(), endMs: z.number().nonnegative() }),
  selectionRequired: z.literal(false),
  selectedTranscriptRevisionId: z.string().min(1),
  availableTracks: z.array(trackRefSchema).default([]),
  unselectedTracks: z.array(trackRefSchema).default([]),
  tracks: z.array(loadedTrackSchema).min(1),
  truncated: z.boolean().default(false),
  limitations: z.array(z.string()).default([]),
});

const candidateClassificationRequiredSchema = z.object({
  status: z.literal('classification-required'),
  observationToken: z.string().min(1),
  terms: z.array(
    z.object({
      termId: z.string().min(1),
      name: z.string().min(1),
      category: z.string().min(1),
    }),
  ),
  limitations: z.array(z.string()).default([]),
});

const candidatePendingReviewSchema = z.object({
  status: z.literal('pending_review'),
  ok: z.literal(true),
  createdCardIds: z.array(z.string()),
  skippedTeachingIds: z.array(z.string()),
  artifactPath: z.string().min(1),
  artifactHash: z.string().min(1),
});

export type MultimodalAuxExtract =
  | { kind: 'none' }
  | {
      kind: 'subtitles-selection-required';
      data: z.infer<typeof mediaSubtitlesSelectionRequiredSchema>;
    }
  | { kind: 'subtitles-selected'; data: z.infer<typeof mediaSubtitlesSelectedSchema> }
  | {
      kind: 'candidate-classification';
      data: z.infer<typeof candidateClassificationRequiredSchema>;
    }
  | { kind: 'candidate-pending-review'; data: z.infer<typeof candidatePendingReviewSchema> };

function parseJsonRecord(raw: unknown): Record<string, unknown> | null {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function shortDigest(digest: string): string {
  const clean = digest.replace(/^sha256:/, '');
  return clean.length > 12 ? `sha256:${clean.slice(0, 12)}…` : digest;
}

export function extractMultimodalAuxTool(result: {
  toolId?: string;
  toolName?: string;
  output?: unknown;
  metadata?: unknown;
}): MultimodalAuxExtract {
  const toolId = result.toolName ?? result.toolId ?? '';
  if (typeof result.output === 'string' && /^\s*error\b/i.test(result.output)) {
    return { kind: 'none' };
  }
  if (toolId === 'media_subtitles') {
    const record = parseJsonRecord(result.output);
    if (!record) return { kind: 'none' };
    if (record.selectionRequired === true) {
      const parsed = mediaSubtitlesSelectionRequiredSchema.safeParse(record);
      return parsed.success
        ? { kind: 'subtitles-selection-required', data: parsed.data }
        : { kind: 'none' };
    }
    if (record.selectionRequired === false) {
      const parsed = mediaSubtitlesSelectedSchema.safeParse(record);
      return parsed.success ? { kind: 'subtitles-selected', data: parsed.data } : { kind: 'none' };
    }
    return { kind: 'none' };
  }
  if (toolId === 'research_media_candidate') {
    const record = parseJsonRecord(result.output);
    if (!record) return { kind: 'none' };
    if (record.status === 'classification-required') {
      const parsed = candidateClassificationRequiredSchema.safeParse(record);
      return parsed.success
        ? { kind: 'candidate-classification', data: parsed.data }
        : { kind: 'none' };
    }
    if (record.status === 'pending_review') {
      const parsed = candidatePendingReviewSchema.safeParse(record);
      return parsed.success
        ? { kind: 'candidate-pending-review', data: parsed.data }
        : { kind: 'none' };
    }
    return { kind: 'none' };
  }
  return { kind: 'none' };
}

export function summarizeMultimodalAuxTool(
  aux: MultimodalAuxExtract,
  t?: (key: string, vars?: Record<string, string | number>) => string,
): string | undefined {
  if (aux.kind === 'subtitles-selection-required') {
    const range = `${formatMediaTimestampMs(aux.data.requested.startMs)}–${formatMediaTimestampMs(aux.data.requested.endMs)}`;
    const note = t ? t('agent.multimodal.subtitlesSelectionRequiredBadge') : '需选择字幕轨';
    return `${aux.data.materialId} · ${range} · ${note}`;
  }
  if (aux.kind === 'subtitles-selected') {
    const range = `${formatMediaTimestampMs(aux.data.requested.startMs)}–${formatMediaTimestampMs(aux.data.requested.endMs)}`;
    const cueCount = aux.data.tracks.reduce((acc, tr) => acc + tr.cues.length, 0);
    const cueLabel = t
      ? t('agent.multimodal.subtitlesCueCountBadge', { count: cueCount })
      : `${cueCount} 条字幕`;
    return `${aux.data.materialId} · ${range} · ${cueLabel}`;
  }
  if (aux.kind === 'candidate-classification') {
    return t
      ? t('agent.multimodal.candidateTermsBadge', { count: aux.data.terms.length })
      : `可用词目 ${aux.data.terms.length} 项`;
  }
  if (aux.kind === 'candidate-pending-review') {
    return t
      ? t('agent.multimodal.candidateStagedSummary', {
          created: aux.data.createdCardIds.length,
          skipped: aux.data.skippedTeachingIds.length,
        })
      : `新建待审 ${aux.data.createdCardIds.length} · 幂等跳过 ${aux.data.skippedTeachingIds.length}`;
  }
  return undefined;
}

export function MultimodalAuxHeaderBadges({ aux }: { aux: MultimodalAuxExtract }) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);

  if (aux.kind === 'none') return null;

  if (aux.kind === 'subtitles-selection-required') {
    return (
      <span className="agent-mm-header-badges" data-testid="agent-mm-aux-badges">
        <span className="agent-mm-pill agent-mm-pill--warn">
          {t('agent.multimodal.subtitlesSelectionRequiredBadge')}
        </span>
        <span className="agent-mm-pill agent-mm-pill--neutral">
          {t('agent.multimodal.subtitlesTrackCountBadge', {
            count: aux.data.availableTracks.length,
          })}
        </span>
      </span>
    );
  }

  if (aux.kind === 'subtitles-selected') {
    const primary = aux.data.tracks[0];
    const cueCount = aux.data.tracks.reduce((acc, tr) => acc + tr.cues.length, 0);
    return (
      <span className="agent-mm-header-badges" data-testid="agent-mm-aux-badges">
        <span className="agent-mm-pill agent-mm-pill--accent">
          {t('agent.multimodal.subtitlesCueCountBadge', { count: cueCount })}
        </span>
        {primary && (
          <span
            className={`agent-mm-pill ${
              primary.revision.calibrated ? 'agent-mm-pill--accent' : 'agent-mm-pill--warn'
            }`}
          >
            {t(
              primary.revision.calibrated
                ? 'agent.multimodal.subtitlesCalibratedBadge'
                : 'agent.multimodal.subtitlesApproximateBadge',
            )}
          </span>
        )}
        {aux.data.unselectedTracks.length > 0 && (
          <span className="agent-mm-pill agent-mm-pill--neutral">
            {t('agent.multimodal.subtitlesUnselectedCountBadge', {
              count: aux.data.unselectedTracks.length,
            })}
          </span>
        )}
      </span>
    );
  }

  if (aux.kind === 'candidate-classification') {
    return (
      <span className="agent-mm-header-badges" data-testid="agent-mm-aux-badges">
        <span className="agent-mm-pill agent-mm-pill--neutral">
          {t('agent.multimodal.candidateTermsBadge', { count: aux.data.terms.length })}
        </span>
      </span>
    );
  }

  return (
    <span className="agent-mm-header-badges" data-testid="agent-mm-aux-badges">
      <span className="agent-mm-pill agent-mm-pill--warn">
        {t('agent.multimodal.candidatePendingReviewBadge')}
      </span>
      <span className="agent-mm-pill agent-mm-pill--accent">
        {t('agent.multimodal.candidateStagedCountBadge', {
          created: aux.data.createdCardIds.length,
          skipped: aux.data.skippedTeachingIds.length,
        })}
      </span>
    </span>
  );
}

export function MultimodalAuxToolDetail({ aux }: { aux: MultimodalAuxExtract }) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const setActivePage = useAppStore((s) => s.setActivePage);
  const { t } = useI18n(resolvedLocale);

  if (aux.kind === 'none') return null;

  if (aux.kind === 'subtitles-selection-required') {
    const { data } = aux;
    const range = `${formatMediaTimestampMs(data.requested.startMs)}–${formatMediaTimestampMs(data.requested.endMs)}`;
    const reasonText =
      data.reason === 'transcript-revision-not-available'
        ? t('agent.multimodal.subtitlesReasonUnavailable')
        : t('agent.multimodal.subtitlesReasonMultiple');

    return (
      <div className="agent-mm-detail" data-testid="agent-mm-subtitles-selection">
        <div className="agent-mm-provenance">
          <span className="agent-mm-pill agent-mm-pill--warn">
            {t('agent.multimodal.subtitlesSelectionRequiredBadge')}
          </span>
          <span className="agent-mm-url">{data.materialId}</span>
          <span className="agent-mm-pill agent-mm-pill--neutral">{range}</span>
        </div>

        <InlineNotice
          intent="neutral"
          compact
          animated={false}
          className="agent-mm-warning-note"
          role="status"
        >
          <strong>{reasonText}</strong>
          <div>{t('agent.multimodal.subtitlesNoConcatNote')}</div>
        </InlineNotice>

        <div className="agent-mm-section">
          <div className="agent-mm-section__head">
            <strong>
              {t('agent.multimodal.subtitlesAvailableTracksTitle', {
                count: data.availableTracks.length,
              })}
            </strong>
          </div>
          <ul className="agent-mm-list">
            {data.availableTracks.map((track) => (
              <li key={track.transcriptRevisionId}>
                <code>{shortDigest(track.transcriptRevisionId)}</code>
                {' · '}
                <span className="agent-mm-el-bounds">
                  {t('agent.multimodal.subtitlesTrackDigest', {
                    hash: shortDigest(track.transcriptHash),
                  })}
                </span>
              </li>
            ))}
          </ul>
        </div>

        {data.limitations.length > 0 && (
          <div className="agent-mm-limitations">
            <strong>{t('agent.multimodal.limitationsTitle')}</strong>
            <ul className="agent-mm-list">
              {data.limitations.map((lim, idx) => (
                <li key={`sub-sel-lim-${idx}`}>{lim}</li>
              ))}
            </ul>
          </div>
        )}
      </div>
    );
  }

  if (aux.kind === 'subtitles-selected') {
    const { data } = aux;
    const primary = data.tracks[0]!;
    const range = `${formatMediaTimestampMs(data.requested.startMs)}–${formatMediaTimestampMs(data.requested.endMs)}`;
    const previewCues = primary.cues.slice(0, 10);
    const omittedCueCount = Math.max(0, primary.cues.length - previewCues.length);
    const allNotes = [...primary.revision.notes, ...data.limitations];

    return (
      <div className="agent-mm-detail" data-testid="agent-mm-subtitles-detail">
        <div className="agent-mm-provenance">
          <span className="agent-mm-pill agent-mm-pill--accent">
            {primary.revision.format.toUpperCase()}
          </span>
          <span className="agent-mm-pill agent-mm-pill--neutral">
            {t(
              primary.revision.sourceKind === 'embedded'
                ? 'agent.multimodal.subtitlesSourceEmbedded'
                : 'agent.multimodal.subtitlesSourceExplicit',
            )}
          </span>
          {primary.revision.language && (
            <span className="agent-mm-pill agent-mm-pill--neutral">
              {primary.revision.language}
            </span>
          )}
          {primary.revision.trackId && (
            <span className="agent-mm-pill agent-mm-pill--neutral">
              #{primary.revision.trackId}
            </span>
          )}
          <span className="agent-mm-pill agent-mm-pill--neutral">{range}</span>
        </div>

        <p className="agent-mm-boundary-note">{t('agent.multimodal.subtitlesBoundaryNote')}</p>

        {data.unselectedTracks.length > 0 && (
          <div className="agent-mm-warning-note" data-testid="agent-mm-subtitles-unselected">
            <strong>
              {t('agent.multimodal.subtitlesUnselectedTitle', {
                selected: shortDigest(data.selectedTranscriptRevisionId),
                count: data.unselectedTracks.length,
              })}
            </strong>
            <div>
              {data.unselectedTracks.map((tr) => shortDigest(tr.transcriptRevisionId)).join(' · ')}
            </div>
          </div>
        )}

        <div className="agent-mm-section">
          <div className="agent-mm-section__head">
            <strong>
              {t('agent.multimodal.subtitlesCueSectionTitle', { count: primary.cues.length })}
            </strong>
            <span
              className={`agent-mm-pill ${
                primary.revision.calibrated ? 'agent-mm-pill--accent' : 'agent-mm-pill--warn'
              }`}
            >
              {primary.revision.calibrated
                ? t('agent.multimodal.subtitlesCalibratedBadge')
                : t('agent.multimodal.subtitlesOffsetBadge', { offset: primary.revision.offsetMs })}
            </span>
          </div>
          {previewCues.length === 0 ? (
            <p className="agent-mm-empty-note">{t('agent.multimodal.subtitlesNoCuesInRange')}</p>
          ) : (
            <ul className="agent-mm-list">
              {previewCues.map((cue) => (
                <li key={cue.cueId}>
                  <span className="agent-mm-el-bounds">
                    [{formatMediaTimestampMs(cue.startMs)}–{formatMediaTimestampMs(cue.endMs)}]
                  </span>{' '}
                  <span>{cue.text}</span>
                </li>
              ))}
            </ul>
          )}
          {(omittedCueCount > 0 || data.truncated || primary.truncated) && (
            <p className="agent-mm-empty-note">
              {omittedCueCount > 0
                ? t('agent.multimodal.subtitlesMoreCuesOmitted', { count: omittedCueCount })
                : t('agent.multimodal.subtitlesTruncatedNote')}
            </p>
          )}
        </div>

        {allNotes.length > 0 && (
          <div className="agent-mm-limitations">
            <strong>{t('agent.multimodal.limitationsTitle')}</strong>
            <ul className="agent-mm-list">
              {allNotes.map((lim, idx) => (
                <li key={`sub-lim-${idx}`}>{lim}</li>
              ))}
            </ul>
          </div>
        )}
        <p className="agent-mm-footnote">{t('agent.multimodal.audioUnanalyzedBadge')}</p>
      </div>
    );
  }

  if (aux.kind === 'candidate-classification') {
    const { data } = aux;
    return (
      <div className="agent-mm-detail" data-testid="agent-mm-candidate-classification">
        <div className="agent-mm-provenance">
          <span className="agent-mm-pill agent-mm-pill--neutral">
            {t('agent.multimodal.candidateTermsBadge', { count: data.terms.length })}
          </span>
          <span className="agent-mm-url">{shortDigest(`sha256:${data.observationToken}`)}</span>
        </div>
        <p className="agent-mm-boundary-note">
          {t('agent.multimodal.candidateClassificationHint')}
        </p>
        {data.limitations.length > 0 && (
          <div className="agent-mm-limitations">
            <strong>{t('agent.multimodal.limitationsTitle')}</strong>
            <ul className="agent-mm-list">
              {data.limitations.map((lim, idx) => (
                <li key={`cand-cls-lim-${idx}`}>{lim}</li>
              ))}
            </ul>
          </div>
        )}
      </div>
    );
  }

  const { data } = aux;
  return (
    <div className="agent-mm-detail" data-testid="agent-mm-candidate-staged">
      <div className="agent-mm-provenance">
        <span className="agent-mm-pill agent-mm-pill--warn">
          {t('agent.multimodal.candidatePendingReviewBadge')}
        </span>
        <span className="agent-mm-pill agent-mm-pill--accent">
          {t('agent.multimodal.candidateCreatedBadge', { count: data.createdCardIds.length })}
        </span>
        {data.skippedTeachingIds.length > 0 && (
          <span className="agent-mm-pill agent-mm-pill--neutral">
            {t('agent.multimodal.candidateSkippedBadge', { count: data.skippedTeachingIds.length })}
          </span>
        )}
      </div>

      <p className="agent-mm-boundary-note">{t('agent.multimodal.candidateStagingHonestyNote')}</p>

      <div className="agent-mm-section">
        <div className="agent-mm-section__head">
          <strong>{t('agent.multimodal.candidateArtifactTitle')}</strong>
          <Button
            appearance="secondary"
            size="small"
            onClick={() => setActivePage('craft')}
            data-testid="agent-mm-open-craft"
          >
            {t('agent.multimodal.openCraftQueueBtn')}
          </Button>
        </div>
        <div className="agent-mm-artifacts-row">
          <span>{data.artifactPath}</span>
          <span>{shortDigest(data.artifactHash)}</span>
        </div>
        {data.createdCardIds.length > 0 && (
          <div className="agent-mm-artifacts-row">
            <span>
              {t('agent.multimodal.candidateCreatedIds', {
                ids: data.createdCardIds.join(', '),
              })}
            </span>
          </div>
        )}
        {data.skippedTeachingIds.length > 0 && (
          <div className="agent-mm-artifacts-row">
            <span>
              {t('agent.multimodal.candidateSkippedIds', {
                ids: data.skippedTeachingIds.join(', '),
              })}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
