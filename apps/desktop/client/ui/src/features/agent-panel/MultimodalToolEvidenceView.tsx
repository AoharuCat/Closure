import './agent-multimodal.css';
import { useEffect, useState } from 'react';
import type {
  BrowserSessionView,
  WebSnapshotRevision,
} from '@closure/shared-contracts/contracts/browser-research';
import type { BrowserResearchControlRequest } from '@closure/shared-contracts/contracts/browser-research-ui';
import { Button } from '../../shared/components/fluent';
import { Collapsible } from '../../shared/components/Collapsible';
import { readFileBinary } from '../../shared/api/filesystem';
import { sha256Hex } from '../../shared/api/chatImages';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { normalizePath } from '../../shared/utils/paths';
import { AgentFluentIcon } from './fluentAgentIcons';
import {
  controlBrowserResearchSession,
  subscribeBrowserResearchUpdates,
} from './browserResearchClient';
import {
  activeBrowserUrl,
  compactUrl,
  describeBrowserAction,
  formatMediaTimestampMs,
  type MultimodalToolExtract,
} from './multimodalEvidence';
import { FieldError, InlineNotice } from '../../shared/components/feedback';

function resolveProjectArtifactPath(
  projectPath: string | undefined,
  artifactPath: string,
): string | null {
  const trimmed = artifactPath.trim();
  if (!trimmed) return null;
  if (/^(?:[a-zA-Z]:[\\/]|\/)/.test(trimmed)) {
    return normalizePath(trimmed);
  }
  if (!projectPath) return null;
  return normalizePath(`${projectPath}/${trimmed.replace(/^[\\/]+/, '')}`);
}

export function ArtifactImagePreview({
  artifactPath,
  imageHash,
  alt,
  caption,
  badge,
  dimensions,
}: {
  artifactPath: string;
  imageHash: string;
  alt: string;
  caption?: string;
  badge?: string;
  dimensions?: string;
}) {
  const projectPath = useAppStore((s) => s.currentProject?.path);
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);
  const imageKey = `${projectPath ?? ''}\0${artifactPath}\0${imageHash}`;
  const [loadedImage, setLoadedImage] = useState<{ key: string; url: string } | null>(null);
  const dataUrl = loadedImage?.key === imageKey ? loadedImage.url : null;
  const [failed, setFailed] = useState(false);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    setLoadedImage(null);
    setFailed(false);
    const fullPath = resolveProjectArtifactPath(projectPath, artifactPath);
    if (!fullPath) {
      setFailed(true);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const payload = await readFileBinary(fullPath);
        if (cancelled) return;
        if (
          !payload?.base64 ||
          !['image/png', 'image/jpeg', 'image/webp'].includes(payload.mimeType) ||
          !/^(?:sha256:)?[0-9a-f]{64}$/.test(imageHash)
        ) {
          setFailed(true);
          return;
        }
        const bytes = Uint8Array.from(atob(payload.base64), (char) => char.charCodeAt(0));
        const actualHash = await sha256Hex(bytes);
        if (cancelled) return;
        if (actualHash !== imageHash.replace(/^sha256:/, '')) {
          setFailed(true);
          return;
        }
        setLoadedImage({ key: imageKey, url: `data:${payload.mimeType};base64,${payload.base64}` });
      } catch {
        if (!cancelled) setFailed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [projectPath, artifactPath, imageHash, imageKey]);

  return (
    <figure
      className={`agent-mm-shot${expanded ? ' is-expanded' : ''}`}
      data-mm-artifact={artifactPath}
    >
      <div className="agent-mm-shot__meta">
        {badge && <span className="agent-mm-pill agent-mm-pill--accent">{badge}</span>}
        {dimensions && <span className="agent-mm-shot__dim">{dimensions}</span>}
        <span className="agent-mm-shot__path" title={artifactPath}>
          {artifactPath}
        </span>
        {dataUrl && (
          <button
            type="button"
            className="agent-mm-shot__zoom"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            {t(expanded ? 'agent.multimodal.collapseShot' : 'agent.multimodal.expandShot')}
          </button>
        )}
      </div>
      {dataUrl ? (
        <button
          type="button"
          className="agent-mm-shot__imgbtn"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          title={t(expanded ? 'agent.multimodal.collapseShot' : 'agent.multimodal.expandShot')}
        >
          <img
            src={dataUrl}
            alt={alt}
            className="agent-mm-shot__img closure-disclosure__zoom-img"
            onError={() => {
              setLoadedImage(null);
              setFailed(true);
            }}
          />
        </button>
      ) : failed ? (
        <div className="agent-mm-shot__fallback">
          <AgentFluentIcon name="broken_image" />
          <span>{t('agent.multimodal.shotUnavailable', { path: artifactPath })}</span>
        </div>
      ) : (
        <div className="agent-mm-shot__loading">
          <AgentFluentIcon
            name="progress_activity"
            className="agent-upload-spin closure-agent-spin"
          />
          <span>{t('agent.multimodal.shotLoading')}</span>
        </div>
      )}
      {caption && <figcaption className="agent-mm-shot__caption">{caption}</figcaption>}
    </figure>
  );
}

export function MultimodalHeaderBadges({ extracted }: { extracted: MultimodalToolExtract }) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const projectPath = useAppStore((s) => s.currentProject?.path);
  const { t } = useI18n(resolvedLocale);
  const [liveSession, setLiveSession] = useState<BrowserSessionView | undefined>(
    extracted.kind === 'browser' ? extracted.session : undefined,
  );

  useEffect(() => {
    setLiveSession(extracted.kind === 'browser' ? extracted.session : undefined);
  }, [extracted]);

  useEffect(() => {
    if (extracted.kind !== 'browser' || !extracted.session?.sessionId) return;
    const targetId = extracted.session.sessionId;
    return subscribeBrowserResearchUpdates((detail) => {
      if (sameProjectPath(detail.projectPath, projectPath) && detail.sessionId === targetId) {
        setLiveSession(detail.result.session);
      }
    });
  }, [extracted, projectPath]);

  if (extracted.kind === 'browser') {
    if (!liveSession) return null;
    const state = liveSession.state;
    const toneClass =
      state === 'waiting_user'
        ? 'agent-mm-pill--warn'
        : state === 'failed'
          ? 'agent-mm-pill--error'
          : state === 'running'
            ? 'agent-mm-pill--accent'
            : 'agent-mm-pill--neutral';
    return (
      <span className="agent-mm-header-badges" data-testid="agent-mm-header-badges">
        <span className={`agent-mm-pill ${toneClass}`}>
          {t(`agent.multimodal.sessionState_${state}`)}
        </span>
        {liveSession.memoryState === 'lost' && (
          <span className="agent-mm-pill agent-mm-pill--warn">
            {t('agent.multimodal.memoryLostBadge')}
          </span>
        )}
      </span>
    );
  }

  if (extracted.kind === 'media') {
    const { sourceStatus, frames } = extracted.observation;
    return (
      <span className="agent-mm-header-badges" data-testid="agent-mm-header-badges">
        <span className="agent-mm-pill agent-mm-pill--accent">
          {t('agent.multimodal.mediaViewingBadge', { count: frames.length })}
        </span>
        {sourceStatus !== 'current' && (
          <span className="agent-mm-pill agent-mm-pill--warn">
            {t(`agent.multimodal.mediaSource_${sourceStatus}`)}
          </span>
        )}
      </span>
    );
  }

  return null;
}

function BrowserSessionControls({
  session,
  projectPath,
  onUpdated,
  t,
}: {
  session: BrowserSessionView;
  projectPath: string | undefined;
  onUpdated: (next: { session: BrowserSessionView; snapshot?: WebSnapshotRevision }) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}) {
  const [busyCmd, setBusyCmd] = useState<BrowserResearchControlRequest['command'] | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (session.state === 'closed') return null;

  const runCommand = async (command: BrowserResearchControlRequest['command']) => {
    if (!projectPath) {
      setError(t('agent.multimodal.controlNeedProject'));
      return;
    }
    setBusyCmd(command);
    setError(null);
    try {
      const updated = await controlBrowserResearchSession({
        projectPath,
        sessionId: session.sessionId,
        command,
      });
      if (sameProjectPath(projectPath, useAppStore.getState().currentProject?.path))
        onUpdated(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyCmd(null);
    }
  };

  const isWaiting = session.state === 'waiting_user';
  const canResume = isWaiting || session.state === 'paused';

  return (
    <div
      className={`agent-mm-control${isWaiting ? ' is-waiting' : ''}`}
      data-testid="browser-session-controls"
    >
      {isWaiting && (
        <div className="agent-mm-handoff">
          <AgentFluentIcon name="warning" className="agent-mm-handoff__icon" />
          <div className="agent-mm-handoff__copy">
            <strong className="agent-mm-handoff__title">
              {t('agent.multimodal.handoffTitle')}
            </strong>
            <p className="agent-mm-handoff__reason">
              {session.handoffReason || t('agent.multimodal.handoffDefaultReason')}
            </p>
            <p className="agent-mm-handoff__hint">{t('agent.multimodal.handoffHint')}</p>
          </div>
        </div>
      )}
      <div className="agent-mm-control__actions">
        <span className="agent-mm-control__meta">
          {t('agent.multimodal.backendLabel', { backend: session.backend.toUpperCase() })}
          {' · '}
          {t(`agent.multimodal.sessionState_${session.state}`)}
        </span>
        <span className="agent-mm-control__spacer" />
        <div className="agent-mm-control__btns">
          <Button
            size="small"
            appearance={isWaiting ? 'primary' : 'secondary'}
            disabled={busyCmd !== null}
            data-browser-command="takeover"
            onClick={() => {
              void runCommand('takeover');
            }}
          >
            {busyCmd === 'takeover'
              ? t('agent.multimodal.commandBusy')
              : t('agent.multimodal.takeoverBtn')}
          </Button>
          {canResume && (
            <Button
              size="small"
              appearance="secondary"
              disabled={busyCmd !== null}
              data-browser-command="resume"
              onClick={() => {
                void runCommand('resume');
              }}
            >
              {busyCmd === 'resume'
                ? t('agent.multimodal.commandBusy')
                : t('agent.multimodal.resumeBtn')}
            </Button>
          )}
          <Button
            size="small"
            appearance="subtle"
            disabled={busyCmd !== null}
            data-browser-command="close"
            onClick={() => {
              void runCommand('close');
            }}
          >
            {busyCmd === 'close'
              ? t('agent.multimodal.commandBusy')
              : t('agent.multimodal.closeBtn')}
          </Button>
        </div>
      </div>
      {error && (
        <FieldError className="agent-mm-error" role="alert" data-testid="browser-control-error">
          {t('agent.multimodal.controlFailed', { message: error })}
        </FieldError>
      )}
    </div>
  );
}

export function MultimodalToolEvidenceDetail({
  extracted,
}: {
  extracted: Exclude<MultimodalToolExtract, { kind: 'none' }>;
}) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const projectPath = useAppStore((s) => s.currentProject?.path);
  const { t } = useI18n(resolvedLocale);

  const [liveSession, setLiveSession] = useState<BrowserSessionView | undefined>(
    extracted.kind === 'browser' ? extracted.session : undefined,
  );
  const snapshot = extracted.kind === 'browser' ? extracted.snapshot : undefined;
  const [liveSessions, setLiveSessions] = useState(
    extracted.kind === 'browser' ? extracted.sessions : undefined,
  );
  const [structureOpen, setStructureOpen] = useState(false);

  useEffect(() => {
    if (extracted.kind === 'browser') {
      setLiveSession(extracted.session);
      setLiveSessions(extracted.sessions);
    }
  }, [extracted]);

  useEffect(() => {
    if (extracted.kind !== 'browser') return;
    return subscribeBrowserResearchUpdates((detail) => {
      if (!sameProjectPath(detail.projectPath, projectPath)) return;
      setLiveSession((prev) =>
        prev?.sessionId === detail.sessionId ? detail.result.session : prev,
      );
      setLiveSessions((prev) =>
        prev?.map((entry) =>
          entry.session.sessionId === detail.sessionId
            ? { ...entry, session: detail.result.session }
            : entry,
        ),
      );
    });
  }, [extracted, projectPath]);

  if (extracted.kind === 'media') {
    const { observation, visualAnalysis } = extracted;
    const hasSubtitles = observation.modalities.includes('subtitles');
    const hasFrames = observation.modalities.includes('frames');
    return (
      <div className="agent-mm-detail" data-testid="agent-mm-media-detail">
        <div className="agent-mm-provenance">
          <span className="agent-mm-pill agent-mm-pill--neutral">
            {observation.source.sourcePath}
          </span>
          {observation.requested && (
            <span className="agent-mm-pill agent-mm-pill--accent">
              {`${formatMediaTimestampMs(observation.requested.startMs)} – ${formatMediaTimestampMs(observation.requested.endMs)}`}
            </span>
          )}
          {hasFrames && (
            <span className="agent-mm-pill agent-mm-pill--accent">
              {t('agent.multimodal.modalityFrames')}
            </span>
          )}
          {hasSubtitles && (
            <span className="agent-mm-pill agent-mm-pill--neutral">
              {t('agent.multimodal.modalitySubtitles')}
            </span>
          )}
        </div>

        <p className="agent-mm-boundary-note">{t('agent.multimodal.mediaBoundaryNote')}</p>

        {visualAnalysis && (
          <div className="agent-mm-section agent-mm-section--visual">
            <div className="agent-mm-section__head">
              <strong>{t('agent.multimodal.visualObservationTitle')}</strong>
            </div>
            <p className="agent-mm-analysis-text">{visualAnalysis}</p>
          </div>
        )}

        {observation.overview && (
          <div className="agent-mm-section">
            <div className="agent-mm-section__head">
              <strong>{t('agent.multimodal.storyboardOverviewTitle')}</strong>
              <span className="agent-mm-pill agent-mm-pill--warn">
                {t('agent.multimodal.approximateBasisBadge')}
              </span>
            </div>
            <ArtifactImagePreview
              artifactPath={observation.overview.imagePath}
              imageHash={observation.overview.imageHash}
              alt={t('agent.multimodal.storyboardOverviewTitle')}
              caption={t('agent.multimodal.storyboardOverviewHint')}
            />
          </div>
        )}

        <div className="agent-mm-section agent-mm-section--visual">
          <div className="agent-mm-section__head">
            <strong>{t('agent.multimodal.clipFramesTitle')}</strong>
            <span className="agent-mm-pill agent-mm-pill--neutral">
              {t('agent.multimodal.frameCountBadge', { count: observation.frames.length })}
            </span>
          </div>
          {observation.frames.length > 0 ? (
            <div className="agent-mm-shots-grid">
              {observation.frames.map((frame) => (
                <ArtifactImagePreview
                  key={frame.frameId}
                  artifactPath={frame.imagePath}
                  imageHash={frame.imageHash}
                  alt={`${frame.frameId} @ ${formatMediaTimestampMs(frame.actualMs)}`}
                  badge={`${formatMediaTimestampMs(frame.actualMs)} · ${t('agent.multimodal.decodedPtsBadge')}`}
                  dimensions={
                    frame.width > 0 && frame.height > 0
                      ? `${frame.width}×${frame.height}`
                      : undefined
                  }
                  caption={`PTS ${frame.decodedPtsSeconds.toFixed(3)}s${frame.crop ? ` · crop (${frame.crop.x},${frame.crop.y} ${frame.crop.width}×${frame.crop.height})` : ''}`}
                />
              ))}
            </div>
          ) : (
            <p className="agent-mm-empty-note">{t('agent.multimodal.noClipFrames')}</p>
          )}
        </div>

        {observation.transcripts.length > 0 && (
          <div className="agent-mm-section">
            <div className="agent-mm-section__head">
              <strong>{t('agent.multimodal.transcriptRefsTitle')}</strong>
            </div>
            <ul className="agent-mm-list">
              {observation.transcripts.map((tr) => (
                <li key={tr.transcriptRevisionId}>
                  <code>{tr.rawArtifact}</code>
                  {' · '}
                  <span>
                    {tr.mappingArtifact
                      ? t('agent.multimodal.transcriptMapped', { path: tr.mappingArtifact })
                      : t('agent.multimodal.transcriptRawOnly')}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {observation.limitations.length > 0 && (
          <div className="agent-mm-limitations">
            <strong>{t('agent.multimodal.limitationsTitle')}</strong>
            <ul className="agent-mm-list">
              {observation.limitations.map((item, idx) => (
                <li key={`med-lim-${idx}`}>{item}</li>
              ))}
            </ul>
          </div>
        )}
        <p className="agent-mm-footnote">{t('agent.multimodal.audioUnanalyzedBadge')}</p>
      </div>
    );
  }

  // Browser evidence branch
  const currentUrl = activeBrowserUrl(extracted.session, snapshot);
  const allLimitations = [
    ...(extracted.session?.limitations ?? []),
    ...(snapshot?.limitations ?? []),
  ].filter((item, idx, arr) => item && arr.indexOf(item) === idx);

  return (
    <div className="agent-mm-detail" data-testid="agent-mm-browser-detail">
      {liveSession && (
        <BrowserSessionControls
          session={liveSession}
          projectPath={projectPath}
          onUpdated={(next) => {
            setLiveSession(next.session);
          }}
          t={t}
        />
      )}

      {liveSession?.memoryState === 'lost' && (
        <InlineNotice
          intent="neutral"
          compact
          animated={false}
          className="agent-mm-warning-note"
          role="status"
        >
          {t('agent.multimodal.memoryLostNotice')}
        </InlineNotice>
      )}

      {liveSessions && liveSessions.length > 0 && !liveSession && (
        <div className="agent-mm-section">
          <div className="agent-mm-section__head">
            <strong>
              {t('agent.multimodal.sessionListTitle', { count: liveSessions.length })}
            </strong>
          </div>
          <div className="agent-mm-session-list">
            {liveSessions.map((entry) => {
              const url = activeBrowserUrl(entry.session, entry.snapshot);
              return (
                <div key={entry.session.sessionId} className="agent-mm-session-item">
                  <div className="agent-mm-provenance">
                    <span className="agent-mm-pill agent-mm-pill--neutral">
                      {entry.session.backend.toUpperCase()}
                    </span>
                    <span className="agent-mm-pill agent-mm-pill--accent">
                      {t(`agent.multimodal.sessionState_${entry.session.state}`)}
                    </span>
                    {url && (
                      <span className="agent-mm-url" title={url}>
                        {compactUrl(url)}
                      </span>
                    )}
                  </div>
                  <BrowserSessionControls
                    session={entry.session}
                    projectPath={projectPath}
                    onUpdated={(next) => {
                      setLiveSessions((prev) =>
                        prev?.map((item) =>
                          item.session.sessionId === entry.session.sessionId
                            ? { ...item, session: next.session }
                            : item,
                        ),
                      );
                    }}
                    t={t}
                  />
                </div>
              );
            })}
          </div>
        </div>
      )}

      {(currentUrl || snapshot) && (
        <div className="agent-mm-provenance">
          {currentUrl && (
            <span className="agent-mm-url" title={currentUrl}>
              {currentUrl}
            </span>
          )}
          {snapshot && (
            <>
              <span className="agent-mm-pill agent-mm-pill--neutral">
                {`#${snapshot.observationId}`}
              </span>
              <span className="agent-mm-pill agent-mm-pill--neutral">
                {`${snapshot.viewport.width}×${snapshot.viewport.height} · scroll (${Math.round(snapshot.scroll.x)}, ${Math.round(snapshot.scroll.y)})`}
              </span>
            </>
          )}
        </div>
      )}

      {snapshot?.actionBefore && (
        <div className="agent-mm-step">
          <span className="agent-mm-step__label">{t('agent.multimodal.stepActionLabel')}</span>
          <span className="agent-mm-step__value">
            {describeBrowserAction(snapshot.actionBefore.action, t)}
          </span>
          {snapshot.actionBefore.beforeObservationId && (
            <span className="agent-mm-step__prev">
              {t('agent.multimodal.beforeObservationRef', {
                id: snapshot.actionBefore.beforeObservationId,
              })}
            </span>
          )}
        </div>
      )}

      {snapshot && (
        <div
          className="agent-mm-section agent-mm-section--visual"
          data-testid="agent-mm-visual-section"
        >
          <div className="agent-mm-section__head">
            <strong>{t('agent.multimodal.visualObservationTitle')}</strong>
            <span className="agent-mm-pill agent-mm-pill--accent">
              {t('agent.multimodal.screenshotCountBadge', { count: snapshot.screenshots.length })}
            </span>
          </div>
          {snapshot.screenshots.length > 0 ? (
            <div className="agent-mm-shots-grid">
              {snapshot.screenshots.map((shot, idx) => (
                <ArtifactImagePreview
                  key={`${shot.path}-${idx}`}
                  artifactPath={shot.path}
                  imageHash={shot.sha256}
                  alt={t('agent.multimodal.screenshotAlt', {
                    index: idx + 1,
                    url: compactUrl(snapshot.url),
                  })}
                  badge={
                    shot.clip
                      ? t('agent.multimodal.clipBadge', {
                          w: shot.clip.width,
                          h: shot.clip.height,
                        })
                      : t('agent.multimodal.viewportShotBadge')
                  }
                  dimensions={`${shot.width}×${shot.height}`}
                />
              ))}
            </div>
          ) : (
            <p className="agent-mm-empty-note">{t('agent.multimodal.noScreenshotsCaptured')}</p>
          )}
          {extracted.visualAnalysis && (
            <div className="agent-mm-analysis-box">
              <span className="agent-mm-analysis-box__label">
                {t('agent.multimodal.visualAnalysisLabel')}
              </span>
              <p className="agent-mm-analysis-text">{extracted.visualAnalysis}</p>
            </div>
          )}
        </div>
      )}

      {snapshot && (
        <div data-testid="agent-mm-structure-section" data-open={structureOpen ? 'true' : 'false'}>
          <Collapsible
            open={structureOpen}
            onToggle={setStructureOpen}
            className="agent-mm-details closure-disclosure"
            headerClassName="agent-mm-details__summary closure-disclosure__trigger closure-disclosure__trigger--full"
            bodyClassName="agent-mm-details__body"
            chevron="end"
            chevronIcons={{ open: 'expand_less', closed: 'expand_more' }}
            header={
              <span className="closure-disclosure__label">
                <span>
                  {t('agent.multimodal.structureHintsTitle', {
                    elements: snapshot.elements.length,
                    frames: snapshot.frames.length,
                  })}
                </span>
              </span>
            }
          >
            <p className="agent-mm-boundary-note">{t('agent.multimodal.structureBoundaryNote')}</p>
            <div className="agent-mm-artifacts-row">
              <span>
                {t('agent.multimodal.artifactRenderedText', { path: snapshot.renderedText.path })}
              </span>
              <span>
                {t('agent.multimodal.artifactStructure', { path: snapshot.structure.path })}
              </span>
            </div>
            {snapshot.elements.length > 0 && (
              <ul className="agent-mm-element-list">
                {snapshot.elements.slice(0, 12).map((el) => (
                  <li key={el.ref}>
                    <code>[{el.ref}]</code> <span>{`<${el.tag}>`}</span>{' '}
                    {el.role && <span className="agent-mm-el-role">{el.role}</span>}{' '}
                    {el.name && <strong>{el.name}</strong>}{' '}
                    <span className="agent-mm-el-bounds">
                      {`(${Math.round(el.bounds.x)}, ${Math.round(el.bounds.y)}, ${Math.round(el.bounds.width)}×${Math.round(el.bounds.height)})`}
                    </span>
                  </li>
                ))}
                {snapshot.elements.length > 12 && (
                  <li className="agent-mm-el-more">
                    {t('agent.multimodal.moreElements', { count: snapshot.elements.length - 12 })}
                  </li>
                )}
              </ul>
            )}
            {snapshot.networkIssues.length > 0 && (
              <div className="agent-mm-limitations">
                <strong>
                  {t('agent.multimodal.networkIssuesTitle', {
                    count: snapshot.networkIssues.length,
                  })}
                </strong>
                <ul className="agent-mm-list">
                  {snapshot.networkIssues.slice(0, 8).map((issue, idx) => (
                    <li key={`net-${idx}`}>
                      <code>{compactUrl(issue.url)}</code> — {issue.reason}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <p className="agent-mm-footnote">{t('agent.multimodal.structureUnverifiedBadge')}</p>
          </Collapsible>
        </div>
      )}

      {allLimitations.length > 0 && (
        <div className="agent-mm-limitations">
          <strong>{t('agent.multimodal.limitationsTitle')}</strong>
          <ul className="agent-mm-list">
            {allLimitations.map((lim, idx) => (
              <li key={`lim-${idx}`}>{lim}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
