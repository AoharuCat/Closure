import { useEffect, useMemo, useState } from 'react';
import {
  LOCAL_VIDEO_FORMATS,
  derivedTranscriptMappingSchema,
  transcriptRevisionSchema,
  type Material,
  type MaterialDetail,
  type TranscribeMediaIpcResult,
} from '@closure/shared-contracts';
import { Button, FluentIcon } from '../../shared/components/fluent';
import { readFile } from '../../shared/api/filesystem';
import type { MaterialDetailWithTranscriptMapping } from '../../shared/api/materials';
import { useAppStore } from '../../shared/store/appStore';
import { useMaterialsStore } from '../../shared/store/materialsStore';
import { useToastStore } from '../../shared/store/toastStore';
import { normalizePath } from '../../shared/utils/paths';
import {
  MaterialTranscribeControl,
  isTranscribableMediaMaterial,
  type TranscribeTranslateOr,
} from './MaterialTranscribeControl';

export type MaterialTimeAnchorStatus = 'exact' | 'approximate' | 'unanchored';

const SUBTITLE_FORMATS = new Set<string>(['srt', 'ass', 'vtt']);
const VIDEO_FORMATS = new Set<string>(LOCAL_VIDEO_FORMATS);

export function isMultimodalMaterialCandidate(
  row: { format: string; medium: string; name?: string; sourcePath?: string },
  detail: MaterialDetail | null,
): boolean {
  if (
    VIDEO_FORMATS.has(row.format) ||
    SUBTITLE_FORMATS.has(row.format) ||
    isTranscribableMediaMaterial(row)
  ) {
    return true;
  }
  const q = detail?.material.quality;
  return Boolean(q?.mediaEvidence || q?.transcriptEvidence);
}

export function deriveMaterialTimeAnchorStatus(
  material: Material,
  mappedStatuses?: readonly MaterialTimeAnchorStatus[],
): MaterialTimeAnchorStatus {
  if (mappedStatuses && mappedStatuses.length > 0) {
    if (mappedStatuses.includes('unanchored')) return 'unanchored';
    if (mappedStatuses.includes('approximate')) return 'approximate';
    return 'exact';
  }
  const { transcriptEvidence } = material.quality;
  // A probe manifest records the source, not an observed decoded frame.
  if (transcriptEvidence && !transcriptEvidence.mappingArtifact) {
    return 'approximate';
  }
  return 'unanchored';
}

export function deriveMappedStatusesFromTranscriptMappingData(
  rawData: Record<string, unknown>,
  transcriptEvidence: NonNullable<Material['quality']['transcriptEvidence']>,
): MaterialTimeAnchorStatus[] | null {
  const parsed = derivedTranscriptMappingSchema.safeParse(rawData);
  if (
    !parsed.success ||
    parsed.data.transcriptRevisionId !== transcriptEvidence.transcriptRevisionId ||
    parsed.data.derivedHash !== transcriptEvidence.derivedHash
  ) {
    return null;
  }
  const rawCueIds = rawData.cueIds;
  if (!Array.isArray(rawCueIds) || !rawCueIds.every((id): id is string => typeof id === 'string')) {
    return null;
  }
  const cueIdSet = new Set(rawCueIds);
  const calibrated = rawData.calibrated === true;
  return parsed.data.mappings.map((m) => {
    if (m.cueIds.length === 0 || m.cueIds.some((id) => !cueIdSet.has(id)) || m.scope === 'none') {
      return 'unanchored';
    }
    if (m.status === 'exact' && (!calibrated || m.scope !== 'span')) {
      return 'approximate';
    }
    return m.status;
  });
}

function shortDigest(hash: string): string {
  return hash.length > 19 ? `${hash.slice(0, 19)}…` : hash;
}

function resolveMaterialArtifactPath(
  projectPath: string | undefined,
  relOrAbs: string,
): string | null {
  const trimmed = relOrAbs.trim();
  const rel = normalizePath(trimmed);
  if (
    !projectPath ||
    !rel ||
    /^(?:[a-zA-Z]:|\/)/.test(rel) ||
    rel.split('/').some((part) => part === '..' || part === '.')
  )
    return null;
  return normalizePath(`${projectPath}/materials/${rel}`);
}

export function MaterialMediaEvidenceSection({
  detail,
  reingestDisabled = false,
  onRevealSource,
  onOpenDerived,
  onReingest,
  onTranscribed,
  onNotify,
  t,
  tOr,
}: {
  detail: MaterialDetailWithTranscriptMapping;
  reingestDisabled?: boolean;
  onRevealSource: () => void;
  onOpenDerived: () => void;
  onReingest: () => void;
  onTranscribed?: (result: TranscribeMediaIpcResult) => void;
  onNotify?: (message: string, level: 'success' | 'warning' | 'error' | 'info') => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
  tOr?: TranscribeTranslateOr;
}) {
  const resolveOr: TranscribeTranslateOr =
    tOr ??
    ((key, fallback, vars) => {
      const value = t(key, vars);
      return value === key
        ? fallback.replace(/\{(\w+)\}/g, (_, k) => String(vars?.[k] ?? ''))
        : value;
    });
  const canTranscribe = isTranscribableMediaMaterial({
    format: detail.material.format,
    medium: detail.material.provenance.medium,
    name: detail.material.name,
    sourcePath: detail.material.provenance.sourcePath,
  });
  const projectPath = useAppStore((s) => s.currentProject?.path);
  const showToast = useToastStore((s) => s.showToast);
  const loadMaterialsList = useMaterialsStore((s) => s.loadMaterialsList);
  const { material } = detail;
  const { mediaEvidence, transcriptEvidence, parseNotes } = material.quality;
  const preloadedMapping =
    detail.transcriptMappingData !== undefined
      ? detail.transcriptMappingData
      : (material as Material & { transcriptMappingData?: Record<string, unknown> | null })
          .transcriptMappingData;
  const hasMainDecision = preloadedMapping !== undefined;
  const preloadedStatuses = useMemo(
    () =>
      preloadedMapping !== null && preloadedMapping !== undefined && transcriptEvidence
        ? deriveMappedStatusesFromTranscriptMappingData(preloadedMapping, transcriptEvidence)
        : null,
    [preloadedMapping, transcriptEvidence],
  );
  const mappingKey = JSON.stringify([
    material.materialId,
    material.contentHash,
    projectPath,
    transcriptEvidence,
  ]);
  const [mappingState, setMappingState] = useState<{
    key: string;
    statuses: MaterialTimeAnchorStatus[];
  } | null>(null);

  useEffect(() => {
    setMappingState(null);
    if (hasMainDecision) return;
    const mappingPath = transcriptEvidence?.mappingArtifact;
    if (!mappingPath || material.scope !== 'project' || !projectPath) return;
    const absPath = resolveMaterialArtifactPath(projectPath, mappingPath);
    const rawPath = resolveMaterialArtifactPath(projectPath, transcriptEvidence.rawArtifact);
    if (!absPath || !rawPath) return;
    let cancelled = false;
    void (async () => {
      try {
        const [mappingJson, transcriptJson] = await Promise.all([
          readFile(absPath),
          readFile(rawPath),
        ]);
        if (cancelled || !mappingJson || !transcriptJson) return;
        const parsed = derivedTranscriptMappingSchema.safeParse(JSON.parse(mappingJson));
        const transcript = transcriptRevisionSchema.safeParse(JSON.parse(transcriptJson));
        if (
          !parsed.success ||
          !transcript.success ||
          parsed.data.transcriptRevisionId !== transcriptEvidence.transcriptRevisionId ||
          parsed.data.derivedHash !== transcriptEvidence.derivedHash ||
          transcript.data.revisionId !== transcriptEvidence.transcriptRevisionId ||
          transcript.data.sourceByteHash !== transcriptEvidence.sourceByteHash ||
          transcript.data.transcriptHash !== transcriptEvidence.transcriptHash
        )
          return;
        const cueIds = new Set(transcript.data.cues.map((cue) => cue.cueId));
        setMappingState({
          key: mappingKey,
          statuses: parsed.data.mappings.map((m) => {
            if (
              m.cueIds.length === 0 ||
              m.cueIds.some((id) => !cueIds.has(id)) ||
              m.scope === 'none'
            )
              return 'unanchored';
            if (m.status === 'exact' && (!transcript.data.calibrated || m.scope !== 'span'))
              return 'approximate';
            return m.status;
          }),
        });
      } catch {
        // Missing or invalid evidence leaves the time anchor unavailable.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [hasMainDecision, material.scope, projectPath, mappingKey]);

  const effectiveMappedStatuses = hasMainDecision
    ? (preloadedStatuses ?? undefined)
    : mappingState?.key === mappingKey
      ? mappingState.statuses
      : undefined;
  const anchorStatus = deriveMaterialTimeAnchorStatus(material, effectiveMappedStatuses);
  const statusBadgeClass =
    anchorStatus === 'exact'
      ? 'materials-badge--ok materials-media-badge materials-media-badge--exact'
      : anchorStatus === 'approximate'
        ? 'materials-badge--amber materials-media-badge materials-media-badge--approximate'
        : 'materials-badge--muted materials-media-badge materials-media-badge--unanchored';

  const isVideoFormat = VIDEO_FORMATS.has(material.format);
  const isSubtitleFormat = SUBTITLE_FORMATS.has(material.format);

  return (
    <section
      className="materials-form materials-media-section"
      data-materials-media-evidence={material.materialId}
      data-materials-anchor-status={anchorStatus}
      aria-label={t('materials.media.sectionTitle')}
    >
      <div className="materials-media-head">
        <span className="materials-media-title">{t('materials.media.sectionTitle')}</span>
        <span
          className={`materials-badge ${statusBadgeClass}`}
          data-testid="materials-anchor-status-badge"
        >
          {t(`materials.media.anchorStatus_${anchorStatus}`)}
        </span>
        {isVideoFormat && (
          <span className="materials-chip">{t('materials.media.kindLocalVideo')}</span>
        )}
        {isSubtitleFormat && (
          <span className="materials-chip">{t('materials.media.kindSubtitle')}</span>
        )}
        <span className="materials-chip">{t('materials.media.audioUnanalyzedBadge')}</span>
        <span className="materials-media-spacer" />
        <Button
          type="button"
          size="small"
          appearance="secondary"
          icon={<FluentIcon name="openFolder" />}
          onClick={onRevealSource}
          data-materials-media-action="reveal-source"
        >
          {t('materials.media.revealSource')}
        </Button>
        {detail.derivedAbsPath !== null && (
          <Button
            type="button"
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="document" />}
            onClick={onOpenDerived}
            data-materials-media-action="open-derived"
          >
            {t('materials.media.openDerivedText')}
          </Button>
        )}
        {anchorStatus === 'unanchored' && (
          <Button
            type="button"
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="refresh" />}
            disabled={reingestDisabled}
            onClick={onReingest}
            data-materials-media-action="reingest-anchor"
          >
            {t('materials.media.reingestForAnchor')}
          </Button>
        )}
      </div>

      <p className="materials-media-status-desc" data-testid="materials-anchor-status-desc">
        {t(`materials.media.anchorDesc_${anchorStatus}`)}
      </p>

      <div className="materials-media-grid">
        <div className="materials-media-item">
          <span className="materials-form-label">{t('materials.media.sourcePathLabel')}</span>
          <code className="materials-media-code">{material.provenance.sourcePath}</code>
        </div>

        {mediaEvidence && (
          <div className="materials-media-item" data-testid="materials-video-evidence-card">
            <span className="materials-form-label">{t('materials.media.videoEvidenceLabel')}</span>
            <div className="materials-media-kv">
              <span>
                {t('materials.media.manifestPath', { path: mediaEvidence.manifestArtifact })}
              </span>
              <span>{t('materials.media.viewPath', { path: mediaEvidence.viewArtifact })}</span>
              <span>
                {t('materials.media.sourceDigest', {
                  hash: shortDigest(mediaEvidence.sourceByteHash),
                })}
              </span>
            </div>
          </div>
        )}

        {transcriptEvidence && (
          <div className="materials-media-item" data-testid="materials-transcript-evidence-card">
            <span className="materials-form-label">
              {t('materials.media.transcriptEvidenceLabel')}
            </span>
            <div className="materials-media-kv">
              <span>
                {t('materials.media.rawCuesPath', { path: transcriptEvidence.rawArtifact })}
              </span>
              <span>
                {transcriptEvidence.mappingArtifact
                  ? t('materials.media.mappingPath', { path: transcriptEvidence.mappingArtifact })
                  : t('materials.media.mappingAbsent')}
              </span>
              <span>
                {t('materials.media.transcriptDigest', {
                  hash: shortDigest(transcriptEvidence.transcriptHash),
                })}
              </span>
            </div>
          </div>
        )}
      </div>

      {canTranscribe && (
        <MaterialTranscribeControl
          materialId={material.materialId}
          projectPath={projectPath}
          disabled={reingestDisabled}
          onTranscribed={(res) => {
            onTranscribed?.(res);
            void loadMaterialsList(true);
          }}
          onNotify={onNotify ?? showToast}
          tOr={resolveOr}
        />
      )}

      {parseNotes.length > 0 && (
        <ul className="materials-media-notes">
          {parseNotes.map((note, idx) => (
            <li key={`mn-${idx}`}>{note}</li>
          ))}
        </ul>
      )}

      <p className="materials-media-boundary">{t('materials.media.modalityBoundaryNote')}</p>
    </section>
  );
}
