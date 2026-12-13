export interface AntigravityModelCandidate {
  id: string;
  name?: string;
  alias?: string;
}

const EXCLUDED_FAMILY_RE = /gpt|claude/i;
const HIGH_OR_XHIGH_ID_RE = /(?:-|_)(?:x?high)$/i;
const HIGH_OR_XHIGH_LABEL_RE = /\(\s*x?high\s*\)$/i;

/**
 * 3B-1 default auto-enable predicate for Antigravity CLI models:
 * - Excludes GPT and Claude family models (case-insensitive match on id / name / alias).
 * - Matches High / XHigh thinking tiers by id suffix (`-high`, `_high`, `-xhigh`, `_xhigh`)
 *   or display label suffix (`(High)`, `(XHigh)`).
 * - All non-matching models stay in the provider's model roster with `enabled: false`
 *   so users can manually toggle any of them on at any time.
 */
export function shouldAutoEnableAntigravityModel(model: AntigravityModelCandidate): boolean {
  const id = model.id.trim();
  if (!id) return false;
  const name = model.name?.trim() ?? '';
  const alias = model.alias?.trim() ?? '';

  if (
    EXCLUDED_FAMILY_RE.test(id) ||
    (name.length > 0 && EXCLUDED_FAMILY_RE.test(name)) ||
    (alias.length > 0 && EXCLUDED_FAMILY_RE.test(alias))
  ) {
    return false;
  }

  return (
    HIGH_OR_XHIGH_ID_RE.test(id) ||
    (name.length > 0 && HIGH_OR_XHIGH_LABEL_RE.test(name)) ||
    (alias.length > 0 && HIGH_OR_XHIGH_LABEL_RE.test(alias))
  );
}
