import {
  WORKBENCH_SOURCE_UPDATE_STAGES,
  type SourceUpdateCatalogRow,
  type SourceUpdateReadView,
} from '@closure/shared-contracts';
import {
  getCatalogStageState,
  isNotApplicableStageState,
  isStageSettled,
} from '../../shared/store/sourceUpdatesStore';
import type { SourceUpdatePendingResume } from '../../shared/store/sourceUpdatesHelpers';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import type { Translate } from '../world-state/worldLabels';

const SOURCE_UPDATE_SHA_ID_RE = /^source-update:([0-9a-f]{64})(?::(.+))?$/i;
const UUID_LIKE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{8,12}$/i;
const TRUNCATED_UUID_LIKE_RE = /^[0-9a-f]{8}-[0-9a-f-]{12,}$/i;
const LONG_HEX_RE = /^[0-9a-f]{24,}$/i;
const BARE_STRUCTURED_CODE_RE = /^[a-z0-9_]+(?:[:.-][a-z0-9_]+)+$/i;

/**
 * Formats an internal request or action identifier for user-facing display.
 * Long `source-update:<sha256>:<tag>`, UUIDs, and long hex hashes are shortened
 * to a compact `#xxxxxxxx` reference; short human tokens (e.g. `original`) stay intact.
 */
export function formatCompactRequestId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return raw;

  const shaMatch = SOURCE_UPDATE_SHA_ID_RE.exec(trimmed);
  if (shaMatch?.[1]) {
    return `#${shaMatch[1].slice(0, 8)}`;
  }
  if (UUID_LIKE_RE.test(trimmed) || TRUNCATED_UUID_LIKE_RE.test(trimmed)) {
    return `#${trimmed.slice(0, 8)}`;
  }
  if (LONG_HEX_RE.test(trimmed)) {
    return `#${trimmed.slice(0, 8)}`;
  }
  if (trimmed.length > 32) {
    return `${trimmed.slice(0, 12)}…${trimmed.slice(-6)}`;
  }
  return trimmed;
}

export function isRequestIdCompacted(raw: string): boolean {
  return formatCompactRequestId(raw) !== raw.trim();
}

export interface StageDetailRule {
  readonly match: RegExp;
  readonly key: string;
}

// Ordered from most-specific codes to broader families so plain localized guidance
// replaces raw backend identifiers without swallowing normal human prose.
const STAGE_DETAIL_RULES: ReadonlyArray<StageDetailRule> = [
  {
    match:
      /(?:^|[\s:(])(?:(?:native-(?:source-update-|chapter-source-|source-)?)?(?:(?:source|chapter|project|project-document|style|world|setting-source|profile-source|prior-chapter|prior-file-identity)-drift|source-qualification-changed)|source-annotation-(?:registration-)?source-changed)(?=$|[\s:),;.])/i,
    key: 'sourceUpdates.detailCodes.sourceDrift',
  },
  {
    match: /(?:^|[\s:(])axis-outcomes-incomplete(?=$|[\s:),;.])/i,
    key: 'sourceUpdates.detailCodes.axisOutcomesIncomplete',
  },
  {
    match: /latest\s+attempt\s+\d+\s+is\s+failed\s+and\s+no\s+published\s+generation\s+exists/i,
    key: 'sourceUpdates.detailCodes.noPublishedGeneration',
  },
  {
    match:
      /latest\s+attempt\s+\d+\s+is\s+failed;\s*current\s+derived\s+fact\s+remains\s+published\s+generation\s+\d+/i,
    key: 'sourceUpdates.detailCodes.stalePublishedGeneration',
  },
  {
    match:
      /(?:^|[\s:(])(?:native-enhanced-chapter:)?(?:native-enhanced-)?material-bytes-changed(?=$|[\s:),;.])/i,
    key: 'sourceUpdates.detailCodes.materialBytesChanged',
  },
  {
    match:
      /(?:^|[\s:(])(?:native-enhanced-chapter:)?(?:material-stale|source-changed|source-not-current|cli-native-physical-source-changed)(?=$|[\s:),;.])/i,
    key: 'sourceUpdates.detailCodes.materialStale',
  },
  {
    match:
      /(?:^|[\s:(])(?:native-enhanced-chapter:)?(?:material-(?:missing|unavailable|unverified|domain-unsupported)|full-text-unavailable|source-(?:missing|unavailable|unverified))(?=$|[\s:),;.])/i,
    key: 'sourceUpdates.detailCodes.materialUnavailable',
  },
  {
    match: /(?:^|[\s:(])cli-native-temperature-unsupported(?=$|[\s:),;.])/i,
    key: 'sourceUpdates.detailCodes.temperatureUnsupported',
  },
  {
    match: /(?:^|[\s:(])cli-native-conversation-busy(?=$|[\s:),;.])/i,
    key: 'sourceUpdates.detailCodes.runtimeBusy',
  },
  {
    match:
      /(?:^|[\s:(])cli-native-(?:provider|carrier|executable)-unavailable(?=$|[\s:),;.])|(?:^|[\s:(])cli-native-executable-version-[a-z0-9-]+(?=$|[\s:),;.])/i,
    key: 'sourceUpdates.detailCodes.providerUnavailable',
  },
  {
    match:
      /(?:^|[\s:(])cli-native-(?:[a-z0-9-]+-unsupported|capability-unavailable)(?=$|[\s:),;.])/i,
    key: 'sourceUpdates.detailCodes.capabilityUnsupported',
  },
  {
    match: /(?:^|[\s:(])cli-native-[a-z0-9-]+(?=$|[\s:),;.])/i,
    key: 'sourceUpdates.detailCodes.runtimeError',
  },
  {
    match: /(?:^|[\s:(])core-port-unregistered(?::[a-z0-9-]*)?(?=$|[\s:),;.])/i,
    key: 'sourceUpdates.detailCodes.hostPortUnavailable',
  },
  {
    match:
      /(?:^|[\s:(])(?:native-enhanced-chapter:)?(?:checkpoint-mismatch|goal-locator-invalid|chapter-source-path-unsupported)(?=$|[\s:),;.])/i,
    key: 'sourceUpdates.detailCodes.checkpointMismatch',
  },
  {
    match: /(?:^|[\s:(])native-enhanced-chapter:[a-z0-9-]+(?=$|[\s:),;.])/i,
    key: 'sourceUpdates.detailCodes.stageCheckFailed',
  },
  {
    match: /(?:^|[\s:(])(?:timeout|etimedout|timed\s+out)(?=$|[\s:),;.])/i,
    key: 'sourceUpdates.detailCodes.timeout',
  },
  {
    match: /(?:^|[\s:(])(?:aborterror|aborted|cancelled|canceled)(?=$|[\s:),;.])/i,
    key: 'sourceUpdates.detailCodes.aborted',
  },
];

export interface FormattedStageDetail {
  readonly summary: string;
  readonly technicalCode?: string;
}

/**
 * Translates structured backend error codes inside stage receipts into plain localized copy,
 * keeping the original code in `technicalCode` for optional collapsed diagnostics.
 * Normal prose with spaces that does not contain a known code is returned as-is.
 */
export function formatSourceUpdateStageDetail(raw: string, t: Translate): FormattedStageDetail {
  const trimmed = raw.trim();
  if (!trimmed) return { summary: '' };

  for (const rule of STAGE_DETAIL_RULES) {
    if (rule.match.test(trimmed)) {
      return {
        summary: t(rule.key),
        technicalCode: trimmed,
      };
    }
  }

  if (BARE_STRUCTURED_CODE_RE.test(trimmed)) {
    return {
      summary: t('sourceUpdates.detailCodes.genericCode'),
      technicalCode: trimmed,
    };
  }

  return { summary: trimmed };
}

export type SourceUpdateRowStatus = 'current' | 'needs' | 'blocked';

export function getSourceUpdateRowStatus(
  row: SourceUpdateCatalogRow | undefined,
): SourceUpdateRowStatus {
  if (!row || row.sourceState.status !== 'current') return 'blocked';
  const s = WORKBENCH_SOURCE_UPDATE_STAGES.map((k) => getCatalogStageState(row, k)).filter(
    (v) => v !== undefined,
  );
  if (!s.length || s.some((v) => v.status === 'unavailable' && !isNotApplicableStageState(v)))
    return 'blocked';
  return s.every(isStageSettled) ? 'current' : 'needs';
}

export function getUnsettledSourceUpdateStages(
  row: SourceUpdateCatalogRow,
): ReadonlyArray<(typeof WORKBENCH_SOURCE_UPDATE_STAGES)[number]> {
  return WORKBENCH_SOURCE_UPDATE_STAGES.filter((stage) => {
    const st = getCatalogStageState(row, stage);
    return st !== undefined && !isStageSettled(st);
  });
}

export function isSourceUpdateResumePending(
  resume: SourceUpdatePendingResume | null,
  view: SourceUpdateReadView | null,
): boolean {
  return Boolean(
    resume &&
      view &&
      resume.packetHash === view.packetHash &&
      sameProjectPath(resume.operation.projectPath, view.operation.projectPath) &&
      resume.operation.sessionId === view.operation.sessionId &&
      resume.operation.originalRequestId === view.operation.originalRequestId,
  );
}

export function isSourceUpdateActivelyRunning(params: {
  readonly viewState: string | undefined;
  readonly busy: boolean;
  readonly hasRunningGoal: boolean;
  readonly error: string | null;
}): boolean {
  if (params.viewState === 'running') return true;
  if (params.viewState === 'completed') return false;
  return params.hasRunningGoal || params.busy || params.error === 'reconcileInProgress';
}

export interface MergedStageDetails {
  readonly summaries: readonly string[];
  readonly technicalCodes: readonly string[];
}

/** Formats and deduplicates a stage's result detail and historical qualification detail. */
export function buildMergedStageDetails(
  details: ReadonlyArray<string | undefined>,
  t: Translate,
): MergedStageDetails {
  const summaries: string[] = [];
  const technicalCodes: string[] = [];
  for (const raw of details) {
    if (!raw) continue;
    const formatted = formatSourceUpdateStageDetail(raw, t);
    if (formatted.summary && !summaries.includes(formatted.summary)) {
      summaries.push(formatted.summary);
    }
    if (formatted.technicalCode && !technicalCodes.includes(formatted.technicalCode)) {
      technicalCodes.push(formatted.technicalCode);
    }
  }
  return { summaries, technicalCodes };
}
