import {
  manipulationActionSchema,
  manipulationModeSchema,
  type ManipulationAction,
  type ManipulationMode,
} from '@closure/shared-contracts';

const isRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);

const VALID_MANIPULATION_MODES = new Set<string>(manipulationModeSchema.options);
const VALID_MANIPULATION_ACTIONS = new Set<string>(manipulationActionSchema.options);

const MANIPULATION_MODE_ALIASES: Readonly<Record<string, ManipulationMode>> = {
  protagonist_edge: 'protagonist_advantage',
  suspense_unknown: 'sustain_unknown',
  hidden_method: 'method_foreseen',
  method_hidden: 'method_foreseen',
  mislead: 'subjective_mislead',
  misdirection: 'subjective_mislead',
  subjective_misdirection: 'subjective_mislead',
};

function normalizeEnumKey(raw: string): string {
  return raw
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[\s-]+/g, '_')
    .toLowerCase();
}

function normalizeManipulationMode(raw: unknown): ManipulationMode | undefined {
  if (typeof raw !== 'string') return undefined;
  const key = normalizeEnumKey(raw);
  if (VALID_MANIPULATION_MODES.has(key)) return key as ManipulationMode;
  return Object.hasOwn(MANIPULATION_MODE_ALIASES, key) ? MANIPULATION_MODE_ALIASES[key] : undefined;
}

function normalizeManipulationActions(raw: unknown): ManipulationAction[] {
  if (!Array.isArray(raw)) return [];
  const out: ManipulationAction[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const key = normalizeEnumKey(item);
    if (VALID_MANIPULATION_ACTIONS.has(key) && !out.includes(key as ManipulationAction)) {
      out.push(key as ManipulationAction);
    }
  }
  return out;
}

function normalizeManipulationDirectives(raw: unknown): unknown {
  if (!Array.isArray(raw)) return raw;
  const validItems: Record<string, unknown>[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const mode = normalizeManipulationMode(item.mode);
    const actions = normalizeManipulationActions(item.actions);
    if (!mode || actions.length === 0) continue;
    const next: Record<string, unknown> = { ...item, mode, actions };
    if (next.target !== undefined) next.target = coerceScalarString(next.target);
    if (next.forbiddenMoves !== undefined) {
      if (typeof next.forbiddenMoves === 'string') {
        const trimmed = next.forbiddenMoves.trim();
        if (trimmed) next.forbiddenMoves = [trimmed];
        else delete next.forbiddenMoves;
      } else if (Array.isArray(next.forbiddenMoves)) {
        const moves = next.forbiddenMoves
          .filter((m): m is string => typeof m === 'string')
          .map((m) => m.trim())
          .filter(Boolean);
        if (moves.length > 0) next.forbiddenMoves = moves;
        else delete next.forbiddenMoves;
      } else {
        delete next.forbiddenMoves;
      }
    }
    validItems.push(next);
  }
  return validItems.length > 0 ? validItems : undefined;
}

const TOP_LEVEL_SCALAR_STRING_KEYS = [
  'goal',
  'ending',
  'pov',
  'tone',
  'readerKnows',
  'protagonistKnows',
  'mustHide',
  'hintOnly',
  'pacing',
  'opening',
  'nextHook',
  'doNotWrite',
] as const;

const PLOT_POINT_SCALAR_KEYS = [
  'title',
  'summary',
  'continuity',
  'outcomeType',
  'pacingRole',
] as const;

const BLUEPRINT_SCALAR_LIMITS: Readonly<Record<string, number>> = {
  goal: 600,
  obstacle: 600,
  tacticShift: 600,
  relationAdvanceCapNote: 400,
};

const POLARITY_LIMITS: Readonly<Record<string, number>> = {
  entry: 400,
  turnPoint: 400,
  exit: 400,
};

const INFO_GAP_LIMITS: Readonly<Record<string, number>> = {
  readerKnows: 600,
  characterBlinds: 600,
  dramaticIrony: 600,
};

const SCENARIO_3X3_LIMITS: Readonly<Record<string, number>> = {
  functionNeed: 500,
  physicalBlockingConstraint: 500,
  spatialSymbolism: 500,
  causalEcho: 500,
};

const STAGING_LIMITS: Readonly<Record<string, number>> = {
  stageTonePermit: 500,
  physicalBlockingProps: 500,
  subtext: 500,
  imageReveal: 500,
};

const CADENCE_LIMITS: Readonly<Record<string, number>> = {
  rhythmWave: 500,
  foilNoiseBuffer: 500,
  doubleDutyBeat: 500,
  climaxFreezeFrame: 500,
};

function clampText(text: string, maxLen?: number): string {
  if (maxLen === undefined || text.length <= maxLen) return text;
  if (maxLen <= 1) return text.slice(0, maxLen);
  return `${text.slice(0, maxLen - 1).trimEnd()}…`;
}

/**
 * Coerces a scalar string (or `string[]` produced by an LLM) into a single string
 * joined with `'；'` and clamped cleanly to `maxLen` when specified.
 */
function coerceScalarString(value: unknown, maxLen?: number, allowEmptyJoin = true): unknown {
  if (typeof value === 'string') {
    return clampText(value, maxLen);
  }
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
    const parts = value.map((item) => item.trim()).filter((item) => item.length > 0);
    if (parts.length === 0) return allowEmptyJoin ? '' : value;
    return clampText(parts.join('；'), maxLen);
  }
  return value;
}

function normalizeRecordStrings(
  rec: Record<string, unknown>,
  limits: Readonly<Record<string, number | undefined>>,
  allowEmptyJoin = true,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...rec };
  for (const [key, maxLen] of Object.entries(limits)) {
    if (Object.prototype.hasOwnProperty.call(out, key) && out[key] !== undefined) {
      out[key] = coerceScalarString(out[key], maxLen, allowEmptyJoin);
    }
  }
  return out;
}

function normalizeCraftBlueprint(raw: unknown): unknown {
  if (!isRecord(raw)) return raw;
  const out = normalizeRecordStrings(raw, BLUEPRINT_SCALAR_LIMITS);
  if (isRecord(out.polarity)) {
    out.polarity = normalizeRecordStrings(out.polarity, POLARITY_LIMITS, false);
  }
  if (isRecord(out.infoGapHook)) {
    out.infoGapHook = normalizeRecordStrings(out.infoGapHook, INFO_GAP_LIMITS);
  }
  if (isRecord(out.scenario3x3)) {
    out.scenario3x3 = normalizeRecordStrings(out.scenario3x3, SCENARIO_3X3_LIMITS);
  }
  if (isRecord(out.staging)) {
    const staging = normalizeRecordStrings(out.staging, STAGING_LIMITS);
    if (isRecord(staging.performanceMotivation)) {
      staging.performanceMotivation = normalizeRecordStrings(
        staging.performanceMotivation,
        { beatHook: 300 },
        false,
      );
    }
    out.staging = staging;
  }
  if (isRecord(out.cadenceAndAnchors)) {
    out.cadenceAndAnchors = normalizeRecordStrings(out.cadenceAndAnchors, CADENCE_LIMITS);
  }
  return out;
}

function normalizePlotPoint(raw: unknown): unknown {
  if (!isRecord(raw)) return raw;
  const out: Record<string, unknown> = { ...raw };
  for (const key of PLOT_POINT_SCALAR_KEYS) {
    if (Object.prototype.hasOwnProperty.call(out, key) && out[key] !== undefined) {
      out[key] = coerceScalarString(out[key]);
    }
  }
  if (out.craftBlueprint !== undefined) {
    out.craftBlueprint = normalizeCraftBlueprint(out.craftBlueprint);
  }
  return out;
}

/**
 * Normalizes a raw LLM `ChapterBrief` revision patch BEFORE required-clause enforcement
 * and `chapterBriefSchema.safeParse`: coerces accidental `string[]` values on scalar-string
 * fields into `'；'`-joined strings and clamps bounded blueprint strings to schema `.max()`.
 */
export function normalizeLlmBriefPatch(rawPatch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...rawPatch };
  for (const key of TOP_LEVEL_SCALAR_STRING_KEYS) {
    if (Object.prototype.hasOwnProperty.call(out, key) && out[key] !== undefined) {
      out[key] = coerceScalarString(out[key]);
    }
  }
  if (Array.isArray(out.plotPoints)) {
    out.plotPoints = out.plotPoints.map(normalizePlotPoint);
  }
  if (Array.isArray(out.characterProgressions)) {
    out.characterProgressions = out.characterProgressions.map((item) =>
      isRecord(item)
        ? normalizeRecordStrings(item, {
            characterName: undefined,
            from: undefined,
            to: undefined,
            turningPoint: undefined,
          })
        : item,
    );
  }
  if (Array.isArray(out.promiseTasks)) {
    out.promiseTasks = out.promiseTasks.map((item) =>
      isRecord(item)
        ? normalizeRecordStrings(item, {
            title: undefined,
            summary: undefined,
            category: undefined,
            note: undefined,
            payoffExpectation: undefined,
          })
        : item,
    );
  }
  if (Array.isArray(out.openDecisions)) {
    out.openDecisions = out.openDecisions.map((item) =>
      isRecord(item) ? normalizeRecordStrings(item, { summary: undefined, risk: undefined }) : item,
    );
  }
  if (Object.prototype.hasOwnProperty.call(out, 'manipulationDirectives')) {
    out.manipulationDirectives = normalizeManipulationDirectives(out.manipulationDirectives);
  }
  return out;
}

/**
 * Ensures all system-enforced lock clauses are present in a scalar brief field (`mustHide` / `doNotWrite`).
 * When an otherwise valid string omits a mandatory clause, re-appends the missing clause(s) cleanly
 * instead of silently dropping the entire field revision.
 */
export function enforceRequiredClauses(
  nextVal: unknown,
  requiredClauses?: readonly string[],
  maxLen?: number,
): { ok: true; value: string; reappended: boolean } | { ok: false } {
  if (typeof nextVal !== 'string') return { ok: false };
  const trimmedClauses = Array.from(
    new Set((requiredClauses ?? []).map((c) => c.trim()).filter((c) => c.length > 0)),
  );
  if (trimmedClauses.length === 0) {
    return { ok: true, value: clampText(nextVal, maxLen), reappended: false };
  }
  const missing = trimmedClauses.filter((clause) => !nextVal.includes(clause));
  if (missing.length === 0) {
    return { ok: true, value: clampText(nextVal, maxLen), reappended: false };
  }
  const suffix = missing.join('；');
  const base = nextVal.trim();
  if (!base) {
    return { ok: true, value: clampText(suffix, maxLen), reappended: true };
  }
  const combined = `${base}；${suffix}`;
  if (maxLen === undefined || combined.length <= maxLen) {
    return { ok: true, value: combined, reappended: true };
  }
  const reserve = suffix.length + 1;
  if (reserve >= maxLen) {
    return { ok: true, value: clampText(suffix, maxLen), reappended: true };
  }
  return {
    ok: true,
    value: `${clampText(base, maxLen - reserve)}；${suffix}`,
    reappended: true,
  };
}
