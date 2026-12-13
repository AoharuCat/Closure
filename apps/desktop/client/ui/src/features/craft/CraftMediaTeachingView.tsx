import { useEffect, useId, useState } from 'react';
import {
  CRAFT_TEACHING_RANKS,
  type CraftMediaEvidence,
  type CraftMediaTeaching,
  type CraftTeachingRank,
} from '@closure/shared-contracts';
import { Button, FluentIcon, Tooltip } from '../../shared/components/fluent';
import { SpringCollapse } from '../../shared/components/motion';
import { sha256Hex } from '../../shared/api/chatImages';
import { readFileBinary } from '../../shared/api/filesystem';
import { useAppStore } from '../../shared/store/appStore';
import { normalizePath } from '../../shared/utils/paths';
import { craftRankLabelKey } from './craftView';

export const CRAFT_MEDIA_ORIGIN_TIER_BADGE: Record<
  NonNullable<CraftMediaTeaching['originTier']>,
  { cls: string; labelKey: string }
> = {
  original: { cls: 'materials-badge--muted', labelKey: 'craft.card.tierOriginal' },
  community: { cls: 'materials-badge--info', labelKey: 'craft.card.tierCommunity' },
  criticism: { cls: 'materials-badge--amber', labelKey: 'craft.card.tierCriticism' },
};

function formatAnchorMs(ms: number): string {
  const safe = Math.max(0, Math.floor(ms));
  const hours = Math.floor(safe / 3_600_000);
  const minutes = Math.floor((safe % 3_600_000) / 60_000);
  const seconds = Math.floor((safe % 60_000) / 1000);
  const millis = safe % 1000;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  const mmm = String(millis).padStart(3, '0');
  return hours > 0 ? `${String(hours).padStart(2, '0')}:${mm}:${ss}.${mmm}` : `${mm}:${ss}.${mmm}`;
}

function resolveArtifactFullPath(
  projectPath: string | undefined,
  artifactPath: string,
): string | null {
  const trimmed = artifactPath.trim();
  if (!trimmed) return null;
  if (/^(?:[a-zA-Z]:[\\/]|\/)/.test(trimmed)) return normalizePath(trimmed);
  if (!projectPath) return null;
  return normalizePath(`${projectPath}/${trimmed.replace(/^[\\/]+/, '')}`);
}

function CraftAnchorImagePreview({
  artifactPath,
  imageHash,
  alt,
  t,
}: {
  artifactPath: string;
  imageHash: string;
  alt: string;
  t: (key: string, vars?: Record<string, string | number>) => string;
}) {
  const projectPath = useAppStore((s) => s.currentProject?.path);
  const imageKey = `${projectPath ?? ''}\0${artifactPath}\0${imageHash}`;
  const [loadedImage, setLoadedImage] = useState<{ key: string; url: string } | null>(null);
  const dataUrl = loadedImage?.key === imageKey ? loadedImage.url : null;
  const [failed, setFailed] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const imgId = useId();

  useEffect(() => {
    setLoadedImage(null);
    setFailed(false);
    const fullPath = resolveArtifactFullPath(projectPath, artifactPath);
    if (!fullPath) {
      setFailed(true);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const res = await readFileBinary(fullPath);
        if (cancelled) return;
        if (
          !res?.base64 ||
          !['image/png', 'image/jpeg', 'image/webp'].includes(res.mimeType) ||
          !/^(?:sha256:)?[0-9a-f]{64}$/.test(imageHash)
        ) {
          setFailed(true);
          return;
        }
        const bytes = Uint8Array.from(atob(res.base64), (char) => char.charCodeAt(0));
        const actualHash = await sha256Hex(bytes);
        if (cancelled) return;
        if (actualHash !== imageHash.replace(/^sha256:/, '')) {
          setFailed(true);
          return;
        }
        setLoadedImage({ key: imageKey, url: `data:${res.mimeType};base64,${res.base64}` });
      } catch {
        if (!cancelled) setFailed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [projectPath, artifactPath, imageHash, imageKey]);

  if (dataUrl) {
    return (
      <div className={`craft-media-preview${expanded ? ' is-expanded' : ''}`}>
        {!expanded && (
          <Button
            type="button"
            size="small"
            appearance="subtle"
            className="craft-media-preview__btn"
            aria-expanded={expanded}
            aria-controls={imgId}
            onClick={() => setExpanded(true)}
          >
            <img
              src={dataUrl}
              alt={alt}
              className="craft-media-preview__img"
              onError={() => {
                setLoadedImage(null);
                setFailed(true);
              }}
            />
          </Button>
        )}
        <SpringCollapse open={expanded} id={imgId}>
          <Button
            type="button"
            size="small"
            appearance="subtle"
            className="craft-media-preview__btn"
            aria-expanded={expanded}
            aria-controls={imgId}
            onClick={() => setExpanded(false)}
          >
            <img
              src={dataUrl}
              alt={alt}
              className="craft-media-preview__img"
              onError={() => {
                setLoadedImage(null);
                setFailed(true);
              }}
            />
          </Button>
        </SpringCollapse>
        <div className="craft-media-preview__foot">
          <code className="craft-media-code">{artifactPath}</code>
          <Button
            type="button"
            size="small"
            appearance="secondary"
            className="materials-browsebtn"
            icon={
              <FluentIcon
                name="chevronDown"
                className={`craft-media-preview__chevron${expanded ? ' is-open' : ''}`}
              />
            }
            iconPosition="after"
            aria-expanded={expanded}
            aria-controls={imgId}
            onClick={() => setExpanded((v) => !v)}
          >
            {t(expanded ? 'craft.card.mediaCollapseImage' : 'craft.card.mediaExpandImage')}
          </Button>
        </div>
      </div>
    );
  }

  if (failed) {
    return (
      <div className="craft-media-preview-missing">
        <FluentIcon name="image" />
        <span>{t('craft.card.mediaPreviewUnavailable', { path: artifactPath })}</span>
      </div>
    );
  }

  return (
    <div className="craft-media-preview-missing">
      <span>{t('craft.card.mediaPreviewLoading')}</span>
    </div>
  );
}

export function CraftMediaEvidenceBody({
  observation,
  mediaEvidence,
  t,
}: {
  observation: string;
  mediaEvidence: CraftMediaEvidence;
  t: (key: string, vars?: Record<string, string | number>) => string;
}) {
  return (
    <>
      {/* Researcher's visual/media observation — intentionally NEVER rendered as <blockquote>. */}
      <div className="craft-media-observation" data-testid="craft-media-observation">
        <div className="craft-media-observation__head">
          <span className="craft-media-observation__label">{t('craft.card.observationLabel')}</span>
          <span className="craft-media-observation__notice">
            {t('craft.card.observationNotQuote')}
          </span>
        </div>
        <p className="craft-media-observation__text">{observation}</p>
      </div>

      <div className="craft-media-modalities" data-testid="craft-media-modalities">
        <span className="materials-form-label">{t('craft.card.consumedModalitiesLabel')}</span>
        {mediaEvidence.analysis.actualModalities.map((mod) => (
          <span key={mod} className="materials-chip" data-craft-modality={mod}>
            {t(`craft.card.modality_${mod}`)}
          </span>
        ))}
        <span className="materials-chip" data-craft-modality="no-audio">
          {t('craft.card.modalityNoAudio')}
        </span>
      </div>

      <div className="craft-media-anchors" data-testid="craft-media-anchors">
        {mediaEvidence.anchors.map((anchor, idx) => {
          if (anchor.kind === 'web_screenshot') {
            return (
              <div key={`ws-${anchor.observationId}-${idx}`} className="craft-media-anchor-item">
                <div className="craft-media-anchor-head">
                  <span className="materials-badge materials-badge--info craft-media-pill craft-media-pill--info">
                    {t('craft.card.anchorWebScreenshot', { id: anchor.observationId })}
                  </span>
                </div>
                <CraftAnchorImagePreview
                  artifactPath={anchor.artifactPath}
                  imageHash={anchor.imageHash}
                  alt={t('craft.card.anchorWebScreenshot', { id: anchor.observationId })}
                  t={t}
                />
              </div>
            );
          }
          if (anchor.kind === 'video_frame') {
            return (
              <div key={`vf-${anchor.frameId}-${idx}`} className="craft-media-anchor-item">
                <div className="craft-media-anchor-head">
                  <span className="materials-badge materials-badge--ok craft-media-pill craft-media-pill--exact">
                    {t('craft.card.anchorVideoFrame', {
                      time: formatAnchorMs(anchor.actualMs),
                      pts: anchor.decodedPtsSeconds.toFixed(3),
                    })}
                  </span>
                  <span className="materials-chip">{t('craft.card.anchorBasisExact')}</span>
                </div>
                <CraftAnchorImagePreview
                  artifactPath={anchor.artifactPath}
                  imageHash={anchor.imageHash}
                  alt={`${anchor.frameId} @ ${formatAnchorMs(anchor.actualMs)}`}
                  t={t}
                />
              </div>
            );
          }
          return (
            <div
              key={`sc-${anchor.transcriptRevisionId}-${idx}`}
              className="craft-media-anchor-item"
            >
              <div className="craft-media-anchor-head">
                <span className="materials-badge materials-badge--muted craft-media-pill craft-media-pill--neutral">
                  {t('craft.card.anchorSubtitleCues', {
                    range: `${formatAnchorMs(anchor.startMs)}–${formatAnchorMs(anchor.endMs)}`,
                    count: anchor.cueIds.length,
                  })}
                </span>
                <span
                  className={`materials-badge craft-media-pill ${anchor.calibrated ? 'materials-badge--ok craft-media-pill--exact' : 'materials-badge--amber craft-media-pill--warn'}`}
                >
                  {anchor.calibrated
                    ? t('craft.card.anchorCueCalibrated')
                    : t('craft.card.anchorCueApproximate', { offset: anchor.offsetMs })}
                </span>
              </div>
              <div className="craft-media-cue-meta">
                <code className="craft-media-code">
                  {anchor.cueIds.slice(0, 6).join(', ')}
                  {anchor.cueIds.length > 6 ? '…' : ''}
                </code>
                <code className="craft-media-code">{anchor.artifactPath}</code>
              </div>
            </div>
          );
        })}
      </div>

      {mediaEvidence.analysis.limitations.length > 0 && (
        <div className="craft-media-limitations">
          <span className="materials-form-label">{t('craft.card.mediaLimitationsLabel')}</span>
          <ul className="craft-media-limitations__list">
            {mediaEvidence.analysis.limitations.map((lim, idx) => (
              <li key={`clim-${idx}`}>{lim}</li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}

export function CraftMediaTeachingView({
  teaching,
  rejected,
  onJumpMediaSource,
  onChangeRank,
  t,
}: {
  teaching: CraftMediaTeaching;
  rejected: boolean;
  onJumpMediaSource: (teaching: CraftMediaTeaching) => void;
  onChangeRank: (rank: CraftTeachingRank) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}) {
  const { mediaEvidence } = teaching;
  const isWebSnapshot = mediaEvidence.source.kind === 'web_snapshot';

  return (
    <div
      className="craft-teaching craft-teaching--media"
      data-craft-teaching={teaching.teachingId}
      data-craft-evidence-kind="media"
    >
      <div className="materials-cell">
        <span className="materials-chip materials-chip--tier">
          {teaching.author ?? t('craft.card.unknownAuthor')}
        </span>
        <span
          className="materials-badge materials-badge--info"
          data-craft-origin="media_analysis"
          data-craft-media-source={mediaEvidence.source.kind}
        >
          {t(isWebSnapshot ? 'craft.card.originMediaWeb' : 'craft.card.originMediaVideo')}
        </span>
        {teaching.originTier !== undefined && (
          <span
            className={`materials-badge ${CRAFT_MEDIA_ORIGIN_TIER_BADGE[teaching.originTier].cls}`}
            data-craft-origin-tier={teaching.originTier}
          >
            {t(CRAFT_MEDIA_ORIGIN_TIER_BADGE[teaching.originTier].labelKey)}
          </span>
        )}
        {teaching.stale && (
          <Tooltip label={t('craft.card.mediaStaleHint')} placement="top">
            <span
              className="materials-badge materials-badge--amber craft-media-pill craft-media-pill--warn"
              data-craft-stale="true"
            >
              {t('craft.card.mediaStaleBadge')}
            </span>
          </Tooltip>
        )}
        <span className="craft-teaching-spacer" />
        <Tooltip
          label={t('craft.card.mediaSourceJumpHint', { sourceId: mediaEvidence.source.sourceId })}
          placement="top"
        >
          <Button
            type="button"
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="openFolder" />}
            className="materials-iconbtn"
            aria-label={t('craft.card.mediaSourceJump')}
            onClick={() => onJumpMediaSource(teaching)}
            data-craft-action="media-source-jump"
          />
        </Tooltip>
      </div>

      <CraftMediaEvidenceBody
        observation={teaching.observation}
        mediaEvidence={mediaEvidence}
        t={t}
      />

      {teaching.note !== null && <div className="materials-form-loading">{teaching.note}</div>}

      <div className="materials-cell">
        {CRAFT_TEACHING_RANKS.map((rank) => (
          <Button
            key={rank}
            type="button"
            size="small"
            appearance="subtle"
            className={`craft-rankbtn craft-rankbtn--${rank}${teaching.rank === rank ? ' is-active' : ''}`}
            disabled={rejected}
            onClick={() => {
              if (teaching.rank !== rank) onChangeRank(rank);
            }}
            data-craft-rank={`${teaching.teachingId}:${rank}`}
          >
            {t(craftRankLabelKey(rank))}
          </Button>
        ))}
      </div>
    </div>
  );
}
