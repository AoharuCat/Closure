function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function deepMergeRecord(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, val] of Object.entries(patch)) {
    if (val === undefined) continue;
    const prev = out[key];
    out[key] = isPlainRecord(prev) && isPlainRecord(val) ? deepMergeRecord(prev, val) : val;
  }
  return out;
}

function readTrimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Merges `incomingRule` onto optional `prevRule` and enforces atomic mutual exclusion
 * between `presetCardId` and `customRulePrompt` so both keys can never be persisted
 * non-empty simultaneously across incremental patches or whole-object updates.
 */
export function applyTitleRuleMutualExclusion(
  incomingRule: Record<string, unknown>,
  prevRule?: Record<string, unknown> | null,
): Record<string, unknown> {
  const base = isPlainRecord(prevRule) ? prevRule : undefined;
  const next = base ? deepMergeRecord(base, incomingRule) : { ...incomingRule };

  const hasPresetKey = Object.prototype.hasOwnProperty.call(incomingRule, 'presetCardId');
  const hasCustomKey = Object.prototype.hasOwnProperty.call(incomingRule, 'customRulePrompt');
  const incomingPreset = hasPresetKey ? readTrimmedString(incomingRule.presetCardId) : undefined;
  const incomingCustom = hasCustomKey
    ? readTrimmedString(incomingRule.customRulePrompt)
    : undefined;
  const prevPreset = base ? readTrimmedString(base.presetCardId) : undefined;
  const prevCustom = base ? readTrimmedString(base.customRulePrompt) : undefined;

  if (incomingPreset && incomingCustom) {
    const presetChanged = incomingPreset !== prevPreset;
    const customChanged = incomingCustom !== prevCustom;
    if (presetChanged && !customChanged) {
      delete next.customRulePrompt;
    } else {
      delete next.presetCardId;
    }
  } else if (incomingPreset && !incomingCustom) {
    delete next.customRulePrompt;
  } else if (incomingCustom && !incomingPreset) {
    delete next.presetCardId;
  }

  if (hasPresetKey && !incomingPreset) {
    delete next.presetCardId;
  }
  if (hasCustomKey && !incomingCustom) {
    delete next.customRulePrompt;
  }

  if (readTrimmedString(next.presetCardId) && readTrimmedString(next.customRulePrompt)) {
    delete next.presetCardId;
  }
  return next;
}

/**
 * Merges `incomingPolicy` onto `currentPolicy` while enforcing atomic mutual exclusion
 * on both `defaultRule` and every entry of `volumeOverrides`.
 */
export function mergeChapterTitlePolicyPatch(
  currentPolicy: Record<string, unknown> | null | undefined,
  incomingPolicy: Record<string, unknown>,
): Record<string, unknown> {
  const basePolicy = isPlainRecord(currentPolicy) ? currentPolicy : {};
  let nextTitlePolicy = deepMergeRecord(basePolicy, incomingPolicy);

  if (Object.prototype.hasOwnProperty.call(incomingPolicy, 'defaultRule')) {
    const incomingDefault = incomingPolicy.defaultRule;
    if (incomingDefault === null) {
      delete nextTitlePolicy.defaultRule;
    } else if (isPlainRecord(incomingDefault)) {
      const prevDefault = isPlainRecord(basePolicy.defaultRule)
        ? basePolicy.defaultRule
        : undefined;
      nextTitlePolicy = {
        ...nextTitlePolicy,
        defaultRule: applyTitleRuleMutualExclusion(incomingDefault, prevDefault),
      };
    }
  }

  if (Object.prototype.hasOwnProperty.call(incomingPolicy, 'volumeOverrides')) {
    const incomingVolOverrides = incomingPolicy.volumeOverrides;
    if (incomingVolOverrides === null) {
      nextTitlePolicy = { ...nextTitlePolicy, volumeOverrides: {} };
    } else if (isPlainRecord(incomingVolOverrides)) {
      const currentVolOverrides = isPlainRecord(basePolicy.volumeOverrides)
        ? basePolicy.volumeOverrides
        : {};
      const nextVolOverrides: Record<string, unknown> = {};
      for (const [phaseKey, val] of Object.entries(incomingVolOverrides)) {
        if (val === null || val === undefined) continue;
        const prevEntry = isPlainRecord(currentVolOverrides[phaseKey])
          ? currentVolOverrides[phaseKey]
          : undefined;
        nextVolOverrides[phaseKey] = isPlainRecord(val)
          ? applyTitleRuleMutualExclusion(val, prevEntry)
          : val;
      }
      nextTitlePolicy = { ...nextTitlePolicy, volumeOverrides: nextVolOverrides };
    }
  }

  return nextTitlePolicy;
}

export function normalizeVolumeTitleRuleAliases(
  rawRule: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...rawRule };
  if (
    (out.customRulePrompt === undefined || out.customRulePrompt === '') &&
    typeof out.patternInstruction === 'string' &&
    out.patternInstruction.trim()
  )
    out.customRulePrompt = out.patternInstruction.trim().slice(0, 500);
  delete out.patternInstruction;
  return out;
}

export function normalizeChapterTitlePolicyAliases(rawPolicy: unknown): unknown {
  if (!isPlainRecord(rawPolicy)) return rawPolicy;
  const out: Record<string, unknown> = { ...rawPolicy };
  if (isPlainRecord(out.defaultRule))
    out.defaultRule = normalizeVolumeTitleRuleAliases(out.defaultRule);
  if (isPlainRecord(out.volumeOverrides)) {
    const nextOverrides: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(out.volumeOverrides))
      nextOverrides[key] = isPlainRecord(entry) ? normalizeVolumeTitleRuleAliases(entry) : entry;
    out.volumeOverrides = nextOverrides;
  }
  return out;
}
