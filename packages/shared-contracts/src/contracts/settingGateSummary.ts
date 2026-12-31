/**
 * Pure zero-Zod activation gate plain-language summarizer safe for Electron renderer.
 * Mirrors expression syntax from `setting-gate-rules.ts` without pulling Zod runtime.
 */

export interface ActivationGateRuleLike {
  readonly id?: string;
  readonly when?: string;
  readonly effect?: 'activate' | 'suppress';
  readonly defaultTableId?: string;
  readonly defaultRowKey?: string;
  readonly label?: string;
}

export interface ActivationGateTargetLike {
  readonly activationCondition?: string | null;
  readonly activationGates?: readonly ActivationGateRuleLike[] | null;
}

export interface ActivationGateSummaryClause {
  readonly effect: 'activate' | 'suppress';
  readonly label?: string;
  readonly rawExpression: string;
  readonly plainPhrase: string;
  readonly tableRef?: string;
}

export interface ActivationGatePlainSummary {
  readonly hasGates: boolean;
  readonly totalCount: number;
  readonly activateCount: number;
  readonly suppressCount: number;
  readonly clauses: readonly ActivationGateSummaryClause[];
  readonly oneLineSummary: string;
}

export interface ActivationGatePlainLabels {
  and: string;
  or: string;
  not: string;
  exists: string;
  contains: string;
  length: string;
}

const DEFAULT_GATE_PLAIN_LABELS: ActivationGatePlainLabels = {
  and: '&',
  or: '|',
  not: '!',
  exists: '?',
  contains: '~',
  length: 'len',
};

const MAX_SUMMARY_CLAUSES = 8;
const MAX_PHRASE_CHARS = 72;

function resolveGatePlainLabels(
  overrides?: Partial<ActivationGatePlainLabels>,
): ActivationGatePlainLabels {
  const pick = (val: string | undefined, fallback: string) =>
    typeof val === 'string' && val.trim().length > 0 ? val.trim() : fallback;
  return {
    and: pick(overrides?.and, DEFAULT_GATE_PLAIN_LABELS.and),
    or: pick(overrides?.or, DEFAULT_GATE_PLAIN_LABELS.or),
    not: pick(overrides?.not, DEFAULT_GATE_PLAIN_LABELS.not),
    exists: pick(overrides?.exists, DEFAULT_GATE_PLAIN_LABELS.exists),
    contains: pick(overrides?.contains, DEFAULT_GATE_PLAIN_LABELS.contains),
    length: pick(overrides?.length, DEFAULT_GATE_PLAIN_LABELS.length),
  };
}

function truncatePhrase(text: string, maxChars = MAX_PHRASE_CHARS): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars - 1).trimEnd()}…`;
}

function humanizeGateExpression(raw: string, labels: ActivationGatePlainLabels): string {
  let out = raw.trim().replace(/\s+/g, ' ');
  if (!out) return '';
  const notPrefix = labels.not === '!' ? '!' : `${labels.not} `;
  out = out
    .replace(/\bexists\s*\(\s*([^)]+)\s*\)/g, (_, arg: string) => `${arg.trim()} ${labels.exists}`)
    .replace(
      /\bcontains\s*\(\s*([^,]+?)\s*,\s*([^)]+)\s*\)/g,
      (_, left: string, right: string) => `${left.trim()} ${labels.contains} ${right.trim()}`,
    )
    .replace(/\blen\s*\(\s*([^)]+)\s*\)/g, (_, arg: string) => `${arg.trim()} ${labels.length}`)
    .replace(/\s*&&\s*/g, () => ` ${labels.and} `)
    .replace(/\s*\|\|\s*/g, () => ` ${labels.or} `)
    .replace(/\s*>=\s*/g, ' ≥ ')
    .replace(/\s*<=\s*/g, ' ≤ ')
    .replace(/\s*==\s*/g, ' = ')
    .replace(/\s*!=\s*/g, ' ≠ ')
    .replace(/\s*>\s*/g, ' > ')
    .replace(/\s*<\s*/g, ' < ')
    .replace(/!(?!=)/g, () => notPrefix);
  return truncatePhrase(out);
}

/**
 * Summarizes `activationGates` / `activationCondition` on a setting card or stage
 * into structured clauses and a 1-line author-readable summary (zero Zod, zero eval).
 */
export function summarizeActivationGatesPlain(
  target: ActivationGateTargetLike | null | undefined,
  labels?: Partial<ActivationGatePlainLabels>,
): ActivationGatePlainSummary {
  if (!target || typeof target !== 'object') {
    return {
      hasGates: false,
      totalCount: 0,
      activateCount: 0,
      suppressCount: 0,
      clauses: [],
      oneLineSummary: '',
    };
  }

  const resolvedLabels = resolveGatePlainLabels(labels);
  const clauses: ActivationGateSummaryClause[] = [];
  const rawCondition =
    typeof target.activationCondition === 'string' ? target.activationCondition.trim() : '';
  if (rawCondition) {
    clauses.push({
      effect: 'activate',
      rawExpression: rawCondition,
      plainPhrase: humanizeGateExpression(rawCondition, resolvedLabels),
    });
  }

  if (Array.isArray(target.activationGates)) {
    for (const rule of target.activationGates) {
      if (clauses.length >= MAX_SUMMARY_CLAUSES) break;
      if (!rule || typeof rule !== 'object') continue;
      const when = typeof rule.when === 'string' ? rule.when.trim() : '';
      if (!when) continue;
      const effect: 'activate' | 'suppress' = rule.effect === 'suppress' ? 'suppress' : 'activate';
      const label =
        typeof rule.label === 'string' && rule.label.trim() ? rule.label.trim() : undefined;
      const tableRef =
        typeof rule.defaultTableId === 'string' && rule.defaultTableId.trim()
          ? rule.defaultRowKey &&
            typeof rule.defaultRowKey === 'string' &&
            rule.defaultRowKey.trim()
            ? `${rule.defaultTableId.trim()}.${rule.defaultRowKey.trim()}`
            : rule.defaultTableId.trim()
          : undefined;
      clauses.push({
        effect,
        ...(label ? { label } : {}),
        rawExpression: when,
        plainPhrase: label ?? humanizeGateExpression(when, resolvedLabels),
        ...(tableRef ? { tableRef } : {}),
      });
    }
  }

  let activateCount = 0;
  let suppressCount = 0;
  for (const c of clauses) {
    if (c.effect === 'suppress') suppressCount += 1;
    else activateCount += 1;
  }

  const parts = clauses.slice(0, 2).map((c) => {
    const prefix = c.effect === 'suppress' ? '- ' : '+ ';
    return `${prefix}${c.plainPhrase}`;
  });
  const extra = clauses.length > 2 ? ` (+${clauses.length - 2})` : '';
  const oneLineSummary = parts.length > 0 ? `${parts.join(' · ')}${extra}` : '';

  return {
    hasGates: clauses.length > 0,
    totalCount: clauses.length,
    activateCount,
    suppressCount,
    clauses,
    oneLineSummary,
  };
}
