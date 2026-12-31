/**
 * Plain-language formatting for chapter-chain node errors and internal prefix stripping.
 * Keeps `agentErrorDisplay.ts` concise while mapping internal codes across all 10 locales.
 */

const INTERNAL_NODE_PREFIX_RE = /^\s*node\s+["']?[a-z0-9_.:-]+["']?\s+(?:error|failed)\s*:\s*/i;
const INTERNAL_RESUME_PREFIX_RE = /^\s*链段续跑失败[:：]\s*/;

const MISSING_REQUIRED_SPEC_LABEL_KEYS: Readonly<Record<string, string>> = {
  atlas: 'agent.chainErrorDimAtlas',
  cognition: 'agent.chainErrorDimCognition',
  promise: 'agent.chainErrorDimPromise',
  world: 'agent.chainErrorDimWorld',
  plot: 'agent.chainErrorDimPlot',
  recall: 'agent.chainErrorDimRecall',
  craft: 'agent.chainErrorDimCraft',
};

const KNOWN_SPEC_CODE_RE = /\b(atlas|cognition|promise|world|plot|recall|craft)\b/gi;

/** Strips leading `node "<internal-id>" error:` and `链段续跑失败:` wrappers so raw prefixes never leak. */
export function stripInternalChainNodePrefix(error: string): string {
  let out = error;
  for (let i = 0; i < 3; i += 1) {
    const next = out.replace(INTERNAL_NODE_PREFIX_RE, '').replace(INTERNAL_RESUME_PREFIX_RE, '');
    if (next === out) break;
    out = next;
  }
  return out;
}

function translateOrFallback(t: (key: string) => string, key: string, fallback: string): string {
  const val = t(key);
  return val && val !== key ? val : fallback;
}

function parseMissingRequiredSpecCodes(text: string): string[] {
  const candidates: string[] = [];
  const parenMatches = text.matchAll(/[（(]([^（）()]+)[）)]/g);
  for (const m of parenMatches) {
    const inner = m[1] ?? '';
    if (!inner || /^\s*missing_required_tools\s*$/i.test(inner)) continue;
    for (const spec of inner.matchAll(KNOWN_SPEC_CODE_RE)) {
      candidates.push((spec[1] ?? '').toLowerCase());
    }
  }
  if (candidates.length === 0) {
    const afterCode = /missing_required_tools\s*[:：]\s*([^\r\n;；]+)/i.exec(text);
    if (afterCode?.[1]) {
      for (const spec of afterCode[1].matchAll(KNOWN_SPEC_CODE_RE)) {
        candidates.push((spec[1] ?? '').toLowerCase());
      }
    }
  }
  return Array.from(new Set(candidates.filter((c) => c in MISSING_REQUIRED_SPEC_LABEL_KEYS)));
}

/**
 * Formats known chapter-chain writer/retrieval error codes into plain author-facing copy.
 * Returns `null` when the error does not match a known chain error rule.
 */
export function tryFormatChainNodeError(error: string, t: (key: string) => string): string | null {
  const cleaned = stripInternalChainNodePrefix(error);
  if (/\batlas-read-budget\b/i.test(cleaned)) {
    return t('agent.errorAtlasReadBudget');
  }
  if (/\bmissing_required_tools\b/i.test(cleaned)) {
    const specs = parseMissingRequiredSpecCodes(cleaned);
    if (specs.length > 0) {
      const separator = translateOrFallback(t, 'agent.chainErrorDimSeparator', '、');
      const dims = specs
        .map((code) => translateOrFallback(t, MISSING_REQUIRED_SPEC_LABEL_KEYS[code]!, code))
        .join(separator);
      return t('agent.errorMissingRequiredTools').replace('{dims}', dims);
    }
    return t('agent.errorMissingRequiredToolsGeneric');
  }
  if (/\breadonly_tool_failure\b/i.test(cleaned)) {
    return t('agent.errorReadonlyToolFailure');
  }
  if (/\bphase1_parse_failed\b/i.test(cleaned)) {
    return t('agent.errorPhase1ParseFailed');
  }
  if (/\bturn-assignment-conflict\b/i.test(cleaned)) {
    return t('agent.errorTurnAssignmentConflict');
  }
  return null;
}
