import {
  FINDING_BASIS_VALUES,
  isAuthenticityFindingLocator,
  type NeedsVerificationItem,
} from '@closure/shared-contracts';

export interface AuthorialAdjudicatorCandidateSummary {
  dimName: string;
  findingIndex: number;
  subClass: string;
  quote: string;
  location: string;
  explanation: string;
  matchedObsessionIds: string[];
  matchedObsessionTitles: string[];
  priorExcerpts: string[];
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

const NEEDS_VERIFICATION_EXPLANATION_MAX_CHARS = 80;
function truncateNeedsVerificationExplanation(explanation: string): string {
  return explanation.length > NEEDS_VERIFICATION_EXPLANATION_MAX_CHARS
    ? `${explanation.slice(0, NEEDS_VERIFICATION_EXPLANATION_MAX_CHARS)}……`
    : explanation;
}

/** Extract authenticity `needs-verification` items while preserving the full uncapped total. */
export function extractNeedsVerificationItems(
  reviewArt: unknown,
): { items: NeedsVerificationItem[]; total: number } | undefined {
  const review = recordOf(reviewArt);
  if (!review || !Array.isArray(review.dimensions)) return undefined;
  const items: NeedsVerificationItem[] = [];
  let total = 0;
  for (const dim of review.dimensions) {
    const d = recordOf(dim);
    if (!d || !Array.isArray(d.findings)) continue;
    for (const f of d.findings) {
      const finding = recordOf(f);
      if (!finding) continue;
      if (finding.severity !== 'info' || finding.flag !== 'needs-verification') continue;
      if (!isAuthenticityFindingLocator(d.name, finding.subClass)) continue;
      const quote = typeof finding.quote === 'string' ? finding.quote : '';
      if (!quote) continue;
      total += 1;
      if (items.length >= 10) continue;
      const basis = FINDING_BASIS_VALUES.find((v) => v === finding.basis);
      const explanationRaw =
        typeof finding.explanation === 'string' ? finding.explanation.trim() : '';
      const explanation =
        explanationRaw.length > 0
          ? truncateNeedsVerificationExplanation(explanationRaw)
          : undefined;
      items.push({
        quote,
        ...(typeof finding.subClass === 'string' ? { subClass: finding.subClass } : {}),
        ...(explanation !== undefined ? { explanation } : {}),
        ...(basis !== undefined ? { basis } : {}),
      });
    }
  }
  return total > 0 ? { items, total } : undefined;
}
