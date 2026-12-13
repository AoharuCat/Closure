export type ClosureInquiryTab = 'report' | 'cards' | 'triage' | 'route' | 'dag';

export type ParsedAgentMarkdownLink =
  | { type: 'external-https'; href: string; url: string }
  | {
      type: 'closure-inquiry';
      href: string;
      runId: string;
      tab?: ClosureInquiryTab;
      cardId?: string;
    }
  | {
      type: 'closure-doc';
      href: string;
      relativePath: string;
    };

const SAFE_INQUIRY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{1,127}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const ALLOWED_INQUIRY_TABS: ReadonlySet<string> = new Set<ClosureInquiryTab>([
  'report',
  'cards',
  'triage',
  'route',
  'dag',
]);
const BLOCKED_METADATA_DIRS: ReadonlySet<string> = new Set(['.closure', '.orison', '.git']);
const DOUBLE_ENCODED_SEGMENT_HAZARD_RE = /%(?:2e|2f|5c|00|3a)/i;

function isSafeDecodedDocSegmentValue(value: string): boolean {
  if (
    !value ||
    CONTROL_CHAR_RE.test(value) ||
    value.includes('/') ||
    value.includes('\\') ||
    /^[A-Za-z]:/.test(value) ||
    value.includes(':') ||
    DOUBLE_ENCODED_SEGMENT_HAZARD_RE.test(value)
  ) {
    return false;
  }
  const folded = value.replace(/[. ]+$/, '').toLowerCase();
  if (!folded || folded === '.' || folded === '..' || BLOCKED_METADATA_DIRS.has(folded)) {
    return false;
  }
  return true;
}

/**
 * Strictly validates and parses a Markdown anchor `href` emitted in agent messages.
 *
 * Allowed targets (everything else returns `null` and is stripped to plain non-clickable text):
 * 1. Public `https://` URLs (without embedded credentials);
 * 2. `closure-ref://inquiry/<runId>[?tab=report|cards|triage|route|dag&card=<cardId>]`;
 * 3. `closure-ref://doc/<encodedProjectRelativePath>` (POSIX project-relative only;
 *    rejects empty paths, leading/trailing slashes, backslashes, Windows drive letters,
 *    `..`/`.` traversal, NUL/control characters, and `.closure`/`.orison`/`.git` segments).
 */
export function parseSafeAgentMarkdownHref(
  rawHref: string | null | undefined,
): ParsedAgentMarkdownLink | null {
  if (typeof rawHref !== 'string') return null;
  const trimmed = rawHref.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return null;

  if (/^https:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'https:' || !parsed.hostname) return null;
      if (parsed.username || parsed.password) return null;
      return {
        type: 'external-https',
        href: trimmed,
        url: parsed.href,
      };
    } catch {
      return null;
    }
  }

  if (!/^closure-ref:\/\//i.test(trimmed)) return null;

  const afterScheme = trimmed.slice('closure-ref://'.length);
  if (!afterScheme || afterScheme.includes('#')) return null;

  const queryIndex = afterScheme.indexOf('?');
  const authorityAndPath = queryIndex === -1 ? afterScheme : afterScheme.slice(0, queryIndex);
  const queryString = queryIndex === -1 ? '' : afterScheme.slice(queryIndex + 1);

  if (authorityAndPath.startsWith('inquiry/')) {
    const runId = authorityAndPath.slice('inquiry/'.length);
    if (!SAFE_INQUIRY_ID_RE.test(runId)) return null;

    let tab: ClosureInquiryTab | undefined;
    let cardId: string | undefined;

    if (queryString.length > 0) {
      const params = new URLSearchParams(queryString);
      for (const [key, value] of params.entries()) {
        if (key === 'tab') {
          if (!ALLOWED_INQUIRY_TABS.has(value)) return null;
          tab = value as ClosureInquiryTab;
        } else if (key === 'card') {
          if (!SAFE_INQUIRY_ID_RE.test(value)) return null;
          cardId = value;
        } else {
          return null;
        }
      }
    }

    const canonicalParams = new URLSearchParams();
    if (tab) canonicalParams.set('tab', tab);
    if (cardId) canonicalParams.set('card', cardId);
    const qs = canonicalParams.toString();

    return {
      type: 'closure-inquiry',
      href: `closure-ref://inquiry/${runId}${qs ? `?${qs}` : ''}`,
      runId,
      ...(tab ? { tab } : {}),
      ...(cardId ? { cardId } : {}),
    };
  }

  if (authorityAndPath.startsWith('doc/')) {
    if (queryIndex !== -1) return null;
    const rawRel = authorityAndPath.slice('doc/'.length);
    if (
      !rawRel ||
      rawRel.startsWith('/') ||
      rawRel.endsWith('/') ||
      rawRel.includes('\\') ||
      /%5c|%2f|%00/i.test(rawRel)
    ) {
      return null;
    }

    const rawSegments = rawRel.split('/');
    const decodedSegments: string[] = [];

    for (const seg of rawSegments) {
      if (!seg) return null;
      let decoded: string;
      try {
        decoded = decodeURIComponent(seg);
      } catch {
        return null;
      }
      let current = decoded;
      for (let pass = 0; pass < 4; pass += 1) {
        if (!isSafeDecodedDocSegmentValue(current)) {
          return null;
        }
        if (!current.includes('%')) break;
        let next: string;
        try {
          next = decodeURIComponent(current);
        } catch {
          break;
        }
        if (next === current) break;
        if (pass === 3) return null;
        current = next;
      }
      decodedSegments.push(decoded);
    }

    if (decodedSegments.length === 0) return null;

    const relativePath = decodedSegments.join('/');
    const canonicalEncoded = decodedSegments.map((s) => encodeURIComponent(s)).join('/');
    return {
      type: 'closure-doc',
      href: `closure-ref://doc/${canonicalEncoded}`,
      relativePath,
    };
  }

  return null;
}
