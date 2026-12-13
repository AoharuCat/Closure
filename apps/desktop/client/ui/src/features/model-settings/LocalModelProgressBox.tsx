import { ProgressBar } from '../../shared/components/fluent';

export type LocalModelProgressBoxProps = {
  t: (key: string, vars?: Record<string, string | number>) => string;
  /** Accessible label passed verbatim to Fluent ProgressBar. */
  ariaLabel: string;
  /** Optional landmark label applied when rendered as a region. */
  regionLabel?: string;
  /** Readable phase text shown when determinate percent is unavailable. */
  phaseLabel: string;
  /** Determinate progress ratio in [0, 1]; omit or pass undefined for indeterminate. */
  ratio?: number;
  /** Optional explicit integer percentage (0..100); derived from ratio when omitted. */
  percent?: number | null;
  /** Observed received bytes so far. */
  receivedBytes?: number | null;
  /** Expected total bytes; <= 0 or nullish means unknown. */
  totalBytes?: number | null;
  /** Verified file count for multi-file manifests. */
  verifiedFiles?: number | null;
  /** Total file count for multi-file manifests. */
  totalFiles?: number | null;
  /** Live transfer speed in bytes/sec. */
  speedBytesPerSec?: number | null;
  className?: string;
};

export function formatTransferBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatTransferSpeed(bytesPerSec: number | null | undefined): string | null {
  if (
    bytesPerSec === null ||
    bytesPerSec === undefined ||
    !Number.isFinite(bytesPerSec) ||
    bytesPerSec <= 0
  ) {
    return null;
  }
  return `${formatTransferBytes(bytesPerSec)}/s`;
}

export function LocalModelProgressBox({
  t,
  ariaLabel,
  regionLabel,
  phaseLabel,
  ratio,
  percent,
  receivedBytes,
  totalBytes,
  verifiedFiles,
  totalFiles,
  speedBytesPerSec,
  className,
}: LocalModelProgressBoxProps) {
  const normalizedRatio =
    typeof ratio === 'number' && Number.isFinite(ratio)
      ? Math.min(1, Math.max(0, ratio))
      : typeof percent === 'number' && Number.isFinite(percent)
        ? Math.min(1, Math.max(0, percent / 100))
        : undefined;

  const displayPercent =
    typeof percent === 'number' && Number.isFinite(percent)
      ? Math.min(100, Math.max(0, Math.round(percent)))
      : normalizedRatio !== undefined
        ? Math.min(100, Math.max(0, Math.round(normalizedRatio * 100)))
        : null;

  const hasValidReceived =
    typeof receivedBytes === 'number' && Number.isFinite(receivedBytes) && receivedBytes >= 0;
  const hasValidTotal =
    typeof totalBytes === 'number' && Number.isFinite(totalBytes) && totalBytes > 0;

  const bytesText =
    hasValidTotal && hasValidReceived
      ? `${formatTransferBytes(receivedBytes)} / ${formatTransferBytes(totalBytes)}`
      : hasValidReceived && receivedBytes > 0
        ? formatTransferBytes(receivedBytes)
        : null;

  const verifiedText =
    typeof verifiedFiles === 'number' &&
    Number.isFinite(verifiedFiles) &&
    typeof totalFiles === 'number' &&
    Number.isFinite(totalFiles) &&
    totalFiles > 0
      ? t('localModelProgress.verifiedFiles', { received: verifiedFiles, total: totalFiles })
      : null;

  const speedText = formatTransferSpeed(speedBytesPerSec);

  return (
    <div
      className={['local-model-progress', className].filter(Boolean).join(' ')}
      role={regionLabel ? 'region' : undefined}
      aria-label={regionLabel}
    >
      <ProgressBar thickness="large" value={normalizedRatio} aria-label={ariaLabel} />
      <div className="local-model-progress__meta">
        <span>
          {displayPercent !== null
            ? t('localModelProgress.percent', { percent: displayPercent })
            : phaseLabel}
        </span>
        {bytesText ? <span className="local-model-progress__bytes">{bytesText}</span> : null}
        {verifiedText ? <span>{verifiedText}</span> : null}
        {speedText ? <span className="local-model-progress__speed">{speedText}</span> : null}
      </div>
    </div>
  );
}
