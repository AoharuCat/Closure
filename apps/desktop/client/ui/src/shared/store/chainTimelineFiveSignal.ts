/**
 * Five-signal independent audit & post-write needsVerification defensive parsers
 * extracted from `chainTimeline.ts` to keep the timeline store under the 800-line ceiling.
 * Types are re-exported directly from `@closure/shared-contracts` (single source of truth).
 */
import type {
  FiveSignalAuditKey,
  FiveSignalAuditStatus,
  FiveSignalAuditSummary,
  NeedsVerificationItemSummary,
  SceneCraftFindingSummary,
} from '@closure/shared-contracts';

export type {
  FiveSignalAuditKey,
  FiveSignalAuditStatus,
  FiveSignalAuditSummary,
  NeedsVerificationItemSummary,
  SceneCraftFindingSummary,
};
export type FiveSignalKey = FiveSignalAuditKey;
export type FiveSignalStatus = FiveSignalAuditStatus;

/** escalate findings plan-review item (grounding names task-card fields, never prose quote). */
export type PlanEscalateFindingsItem = {
  dimension: string;
  severity: 'hard' | 'soft';
  grounding: string;
  note: string;
};

export function projectPlanEscalateFindingItems(rawItems: unknown): PlanEscalateFindingsItem[] {
  if (!Array.isArray(rawItems)) return [];
  const items: PlanEscalateFindingsItem[] = [];
  for (const raw of rawItems) {
    const item = recordOf(raw);
    if (
      !item ||
      (item.severity !== 'hard' && item.severity !== 'soft') ||
      typeof item.dimension !== 'string' ||
      !item.dimension.trim() ||
      typeof item.grounding !== 'string' ||
      !item.grounding.trim() ||
      typeof item.note !== 'string' ||
      !item.note.trim()
    )
      continue;
    items.push({
      dimension: item.dimension,
      severity: item.severity,
      grounding: item.grounding,
      note: item.note,
    });
  }
  return items;
}

const FIVE_SIGNAL_KEYS: readonly FiveSignalKey[] = [
  'goal',
  'polarity',
  'infoGap',
  'staging',
  'voice',
];

export function recordOf(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function normalizeFiveSignalStatus(raw: unknown): FiveSignalStatus {
  if (raw === 'pass' || raw === 'elevated' || raw === 'drifted' || raw === 'na') return raw;
  if (raw === 'ok' || raw === 'clean' || raw === 'aligned' || raw === 'none') return 'pass';
  if (raw === 'warn' || raw === 'warning' || raw === 'organic' || raw === 'minor')
    return 'elevated';
  if (raw === 'block' || raw === 'fail' || raw === 'error' || raw === 'drift') return 'drifted';
  return 'na';
}

function readStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) out.push(item.trim());
  }
  return out;
}

function parseSceneCraftFindings(raw: unknown): SceneCraftFindingSummary[] {
  if (!Array.isArray(raw)) return [];
  const out: SceneCraftFindingSummary[] = [];
  for (const item of raw) {
    const rec = recordOf(item);
    if (!rec) continue;
    const summary =
      typeof rec.summary === 'string' && rec.summary.trim()
        ? rec.summary.trim()
        : typeof rec.note === 'string' && rec.note.trim()
          ? rec.note.trim()
          : typeof rec.explanation === 'string' && rec.explanation.trim()
            ? rec.explanation.trim()
            : '';
    if (!summary) continue;
    const dimension =
      typeof rec.dimension === 'string' && rec.dimension.trim()
        ? rec.dimension.trim()
        : typeof rec.label === 'string' && rec.label.trim()
          ? rec.label.trim()
          : 'general';
    const severity: 'info' | 'warn' | 'block' =
      rec.severity === 'info' || rec.classification === 'organic_elevation'
        ? 'info'
        : rec.severity === 'block' ||
            rec.severity === 'hard' ||
            rec.severity === 'drifted' ||
            rec.severity === 'error'
          ? 'block'
          : 'warn';
    const entry: SceneCraftFindingSummary = { dimension, severity, summary };
    if (typeof rec.sceneId === 'string' && rec.sceneId.trim()) entry.sceneId = rec.sceneId.trim();
    if (typeof rec.quote === 'string' && rec.quote.trim()) entry.quote = rec.quote.trim();
    if (typeof rec.suggestion === 'string' && rec.suggestion.trim()) {
      entry.suggestion = rec.suggestion.trim();
    }
    out.push(entry);
  }
  return out;
}

/**
 * Defensively extract five-signal audit summary from a chain node artifact payload.
 * Returns null unless structured audit fields are genuinely present (never fabricates defaults).
 */
export function extractFiveSignalAuditFromArtifact(
  summary: unknown,
): FiveSignalAuditSummary | null {
  const root = recordOf(summary);
  if (!root) return null;
  const candidate = recordOf(root.fiveSignalAudit) ?? recordOf(root.brief) ?? root;
  const rawSignals = recordOf(candidate.fiveSignals);
  const organicElevationHighlights = readStringArray(
    candidate.organicElevationHighlights ?? root.organicElevationHighlights,
  );
  const executionDriftBlockers = readStringArray(
    candidate.executionDriftBlockers ?? root.executionDriftBlockers,
  );
  const sceneCraftFindings = parseSceneCraftFindings(
    candidate.sceneCraftFindings ?? root.sceneCraftFindings,
  );
  const classification =
    typeof candidate.classification === 'string' && candidate.classification.trim()
      ? candidate.classification.trim()
      : typeof root.classification === 'string' && root.classification.trim()
        ? root.classification.trim()
        : undefined;
  const recommendedAction =
    typeof candidate.recommendedAction === 'string' && candidate.recommendedAction.trim()
      ? candidate.recommendedAction.trim()
      : typeof root.recommendedAction === 'string' && root.recommendedAction.trim()
        ? root.recommendedAction.trim()
        : undefined;

  if (
    !rawSignals &&
    organicElevationHighlights.length === 0 &&
    executionDriftBlockers.length === 0 &&
    sceneCraftFindings.length === 0 &&
    !classification &&
    !recommendedAction
  ) {
    return null;
  }

  const fiveSignals: Record<FiveSignalKey, FiveSignalStatus> = {
    goal: 'na',
    polarity: 'na',
    infoGap: 'na',
    staging: 'na',
    voice: 'na',
  };
  if (rawSignals) {
    for (const key of FIVE_SIGNAL_KEYS) {
      if (key in rawSignals) fiveSignals[key] = normalizeFiveSignalStatus(rawSignals[key]);
    }
  }
  return {
    fiveSignals,
    ...(classification ? { classification } : {}),
    ...(recommendedAction ? { recommendedAction } : {}),
    organicElevationHighlights,
    executionDriftBlockers,
    sceneCraftFindings,
  };
}

/** Defensively extract needsVerification items (direct array or tagged `items` summary). */
export function extractNeedsVerificationFromArtifact(
  summary: unknown,
): NeedsVerificationItemSummary[] {
  const root = recordOf(summary);
  if (!root) return [];
  const rawList = Array.isArray(root.needsVerification)
    ? root.needsVerification
    : Array.isArray(root.needs_verification)
      ? root.needs_verification
      : root.kind === 'items' &&
          typeof root.label === 'string' &&
          /^(needs[_-]?verification|unverified[_-]?claims)$/i.test(root.label) &&
          Array.isArray(root.items)
        ? root.items
        : [];
  const out: NeedsVerificationItemSummary[] = [];
  for (const raw of rawList) {
    if (typeof raw === 'string' && raw.trim()) {
      out.push({ claim: raw.trim() });
      continue;
    }
    const rec = recordOf(raw);
    if (!rec) continue;
    const claim =
      typeof rec.claim === 'string' && rec.claim.trim()
        ? rec.claim.trim()
        : typeof rec.text === 'string' && rec.text.trim()
          ? rec.text.trim()
          : '';
    if (!claim) continue;
    const item: NeedsVerificationItemSummary = { claim };
    if (typeof rec.id === 'string' && rec.id.trim()) item.id = rec.id.trim();
    if (typeof rec.reason === 'string' && rec.reason.trim()) item.reason = rec.reason.trim();
    if (typeof rec.severity === 'string' && rec.severity.trim()) {
      item.severity = rec.severity.trim();
    }
    if (typeof rec.quote === 'string' && rec.quote.trim()) item.quote = rec.quote.trim();
    out.push(item);
  }
  return out;
}

export function extractNeedsVerificationCountFromArtifact(summary: unknown): number | undefined {
  const root = recordOf(summary);
  if (!root) return undefined;
  const raw = root.needsVerificationCount ?? root.needsVerificationTotal;
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : undefined;
}

export function buildRunningSentinelTimeline<
  TEntry,
  T extends {
    sessionId: string;
    entries: TEntry[];
    runEnded?: boolean;
    fiveSignalAudit?: FiveSignalAuditSummary;
    needsVerification?: NeedsVerificationItemSummary[];
    needsVerificationCount?: number;
  },
>(prev: T, sessionId: string, phaseLabel: string | undefined, keepProgress: boolean) {
  return {
    sessionId,
    entries: keepProgress ? prev.entries : ([] as TEntry[]),
    ...(keepProgress && prev.fiveSignalAudit ? { fiveSignalAudit: prev.fiveSignalAudit } : {}),
    ...(keepProgress && prev.needsVerification
      ? { needsVerification: prev.needsVerification }
      : {}),
    ...(keepProgress && prev.needsVerificationCount !== undefined
      ? { needsVerificationCount: prev.needsVerificationCount }
      : {}),
    ...(phaseLabel !== undefined ? { preparingLabel: phaseLabel } : {}),
    runEnded: false,
    updatedAt: Date.now(),
  };
}

export function patchArtifactAuditFields<
  T extends {
    fiveSignalAudit?: FiveSignalAuditSummary;
    needsVerification?: NeedsVerificationItemSummary[];
    needsVerificationCount?: number;
  },
>(base: T, summary: unknown): T {
  const audit = extractFiveSignalAuditFromArtifact(summary);
  const verify = extractNeedsVerificationFromArtifact(summary);
  const declaredCount = extractNeedsVerificationCountFromArtifact(summary);
  if (audit === null && verify.length === 0 && declaredCount === undefined) return base;
  const mergedVerify =
    verify.length > 0 ? mergeNeedsVerificationItems(base.needsVerification, verify) : undefined;
  const nextCount =
    declaredCount !== undefined || mergedVerify !== undefined
      ? Math.max(declaredCount ?? 0, mergedVerify?.length ?? 0, base.needsVerificationCount ?? 0)
      : undefined;
  return {
    ...base,
    ...(audit !== null ? { fiveSignalAudit: audit } : {}),
    ...(mergedVerify !== undefined ? { needsVerification: mergedVerify } : {}),
    ...(nextCount !== undefined ? { needsVerificationCount: nextCount } : {}),
  };
}

export function mergeNeedsVerificationItems(
  prev: readonly NeedsVerificationItemSummary[] | undefined,
  incoming: readonly NeedsVerificationItemSummary[],
): NeedsVerificationItemSummary[] {
  const seen = new Set<string>();
  const merged: NeedsVerificationItemSummary[] = [];
  for (const item of [...(prev ?? []), ...incoming]) {
    const key = item.id ? `id:${item.id}` : `claim:${item.claim}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
  }
  return merged;
}
