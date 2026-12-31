import {
  getAgentSession,
  loadSessionMeta,
  stripStructuredRestrictedBlocks,
  type SessionMeta,
} from '@closure/desktop-agent';
import {
  coerceAuthoritativeSessionTrackScope,
  detectConservativeRatingScope,
  doesEffectiveRatingTrackAllowAdult,
  resolveEnhancedGenerationForTrack,
  type CanonMemoryPolicy,
  type EffectiveRatingTrack,
  type EnhancedGenerationConfig,
  type RatingScope,
  type SessionTrackScope,
} from '@closure/shared-contracts';
import {
  isShowcaseSandboxTarget,
  readProjectChapterTrackMetadata,
  readWritingRulesBookProfile,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  hasAdultRestrictedTextContent,
  stripRestrictedTextBlocks,
} from '@closure/shell-core/core/restrictedBlockSanitizer';

export function isAuthoritativeDualTrackHybridProject(
  projectDir: string | null | undefined,
): boolean {
  if (!projectDir || !projectDir.trim()) return false;
  if (isShowcaseSandboxTarget({ projectDir })) return false;
  return readWritingRulesBookProfile(projectDir) === 'dual_track_hybrid';
}

/**
 * Unlocks book-level author UI management (materials/craft/decon/hindsight/git) for
 * `dual_track_hybrid` projects while keeping `public_serialized` and `00000` Fail-Closed.
 */
export function canManageAuthorDualTrackProject(
  projectDir: string | null | undefined,
  trackAllowAdult: boolean,
): boolean {
  if (!projectDir || !projectDir.trim()) return false;
  if (isShowcaseSandboxTarget({ projectDir })) return false;
  return trackAllowAdult || isAuthoritativeDualTrackHybridProject(projectDir);
}

/** Coerces `agent:create-session` `trackScope` Fail-Closed against disk project profile. */
export function coerceCreateSessionInputTrackScope<
  T extends { projectPath?: string; trackScope?: SessionTrackScope; boundChapterId?: string },
>(input: T): T & { trackScope: SessionTrackScope } {
  const projectPath = typeof input?.projectPath === 'string' ? input.projectPath.trim() : '';
  const isShowcase = projectPath ? isShowcaseSandboxTarget({ projectPath }) : false;
  const profile = projectPath ? readWritingRulesBookProfile(projectPath) : undefined;
  const trackScope = coerceAuthoritativeSessionTrackScope(input?.trackScope, profile, isShowcase);
  const boundChapterId =
    typeof input?.boundChapterId === 'string' && input.boundChapterId.trim()
      ? input.boundChapterId.trim().replace(/\.md$/i, '')
      : undefined;
  return {
    ...input,
    trackScope,
    ...(boundChapterId ? { boundChapterId } : {}),
  };
}

/**
 * Reads a session's authoritative `trackScope` from live memory or persisted metadata and
 * coerces it against the project's disk profile. Returns `undefined` for legacy sessions
 * that carry no explicit `trackScope` so chapter-level resolution still works when unbound.
 */
export function resolveSessionTrackScope(
  projectDir: string | null | undefined,
  sessionId: string | null | undefined,
): { readonly trackScope?: SessionTrackScope; readonly boundChapterId?: string } {
  if (!projectDir || !projectDir.trim() || !sessionId || !sessionId.trim()) return {};
  const live = getAgentSession(sessionId) as
    | { trackScope?: SessionTrackScope; boundChapterId?: string }
    | undefined;
  const disk = !live?.trackScope ? loadSessionMeta(projectDir, sessionId) : null;
  const rawScope = live?.trackScope ?? disk?.trackScope;
  const boundChapterId =
    (typeof live?.boundChapterId === 'string' && live.boundChapterId.trim()
      ? live.boundChapterId.trim()
      : undefined) ??
    (typeof disk?.boundChapterId === 'string' && disk.boundChapterId.trim()
      ? disk.boundChapterId.trim()
      : undefined);
  if (!rawScope) return boundChapterId ? { boundChapterId } : {};
  const isShowcase = isShowcaseSandboxTarget({ projectDir });
  const profile = readWritingRulesBookProfile(projectDir);
  return {
    trackScope: coerceAuthoritativeSessionTrackScope(rawScope, profile, isShowcase),
    ...(boundChapterId ? { boundChapterId } : {}),
  };
}

/** True if a session is adult-scoped or bound to an `internal_unlocked` / `adult_only` chapter. */
export function isAdultScopedSessionMeta(
  projectDir: string,
  meta: Pick<SessionMeta, 'trackScope' | 'boundChapterId'>,
): boolean {
  if (meta.trackScope === 'adult') return true;
  const bound = typeof meta.boundChapterId === 'string' ? meta.boundChapterId.trim() : '';
  if (!bound) return false;
  const chMeta = readProjectChapterTrackMetadata(projectDir, bound);
  if (!chMeta) return false;
  return chMeta.distributionMode === 'internal_unlocked' || chMeta.ratingScope === 'adult_only';
}

/** Re-resolves track-aware `EnhancedGenerationConfig` for a dialogue or goal session (G4). */
export function resolveEnhancedConfigForSessionTrack(
  projectDir: string,
  config: EnhancedGenerationConfig,
  options?: {
    readonly sessionId?: string | null;
    readonly targetChapterId?: string | null;
    readonly writingRulesR18?: boolean;
  },
): { readonly config: EnhancedGenerationConfig; readonly track: EffectiveRatingTrack } {
  const sessionInfo = resolveSessionTrackScope(projectDir, options?.sessionId);
  const targetChapterId = options?.targetChapterId?.trim() || sessionInfo.boundChapterId;
  const decision = resolveProjectEffectiveRatingTrack(projectDir, {
    ...(targetChapterId ? { targetChapterId } : {}),
    ...(sessionInfo.trackScope ? { sessionTrackScope: sessionInfo.trackScope } : {}),
  });
  if (!config.tracks) return { config, track: decision.track };
  const resolvedTrack =
    decision.allowAdult ||
    (!isShowcaseSandboxTarget({ projectDir }) &&
      sessionInfo.trackScope !== 'public' &&
      decision.source === 'fail_closed' &&
      decision.track === 'all_ages' &&
      decision.reason === 'default-fail-closed' &&
      options?.writingRulesR18 === true)
      ? 'r18'
      : 'all_ages';
  return {
    config: resolveEnhancedGenerationForTrack(config, resolvedTrack),
    track: decision.track,
  };
}

export function resolveChapterCanonMemoryPolicy(
  projectDir: string | null | undefined,
  chapterId: string | null | undefined,
): CanonMemoryPolicy | undefined {
  if (!projectDir || !projectDir.trim() || !chapterId || !chapterId.trim()) return undefined;
  const raw = readProjectChapterTrackMetadata(projectDir, chapterId)?.canonMemoryPolicy;
  if (
    raw === 'isolated_if_branch' ||
    raw === 'facts_only_sanitized' ||
    raw === 'full_canon_merge'
  ) {
    return raw;
  }
  return undefined;
}

/** Computes conservative `RatingScope` for drafts/snapshots/records (Fail-Closed). */
export function resolveConservativeArtifactRatingScope(input: {
  readonly allowAdult: boolean;
  readonly title?: string;
  readonly text?: string;
  readonly url?: string;
}): RatingScope {
  if (input.allowAdult) return 'adult_only';
  const combinedText = [input.url, input.text].filter(Boolean).join('\n') || undefined;
  const conservative = detectConservativeRatingScope({
    title: input.title,
    text: combinedText,
  });
  if (conservative === 'adult_only') return 'adult_only';
  if (
    (input.title && hasAdultRestrictedTextContent(input.title)) ||
    (combinedText && hasAdultRestrictedTextContent(combinedText))
  ) {
    return 'adult_only';
  }
  return 'general';
}

const ADULT_HTML_SECTION_RE =
  /<(?:section|div|article|aside|p)\b[^>]*\bdata-rating-scope\s*=\s*["']adult_only["'][^>]*>[\s\S]*?<\/(?:section|div|article|aside|p)>/gi;

/** Sanitizes caller-supplied HTML for PDF export when `!allowAdult` (7B Fail-Closed). */
export function sanitizeExportHtmlForTrack(html: string, allowAdult: boolean): string {
  if (!html || allowAdult) return html;
  const withoutAdultNodes = html.replace(ADULT_HTML_SECTION_RE, '');
  const pass1 = stripStructuredRestrictedBlocks(withoutAdultNodes, {
    stripAuthorOnly: false,
    stripAdultOnly: true,
  });
  return stripRestrictedTextBlocks(pass1, {
    stripAuthorOnly: false,
    stripAdultOnly: true,
  });
}

/** Enforces Fail-Closed sanitization/rejection on caller-supplied `payload.html` (7B). */
export function enforceRawPdfExportHtmlForTrack(
  html: string,
  allowAdult: boolean,
): { readonly ok: true; readonly html: string } | { readonly ok: false; readonly error: string } {
  if (allowAdult) return { ok: true, html };
  const sanitized = sanitizeExportHtmlForTrack(html, false);
  const plainText = sanitized
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (
    plainText.length > 0 &&
    (hasAdultRestrictedTextContent(plainText) ||
      detectConservativeRatingScope({ text: plainText }) === 'adult_only')
  ) {
    return { ok: false, error: 'manuscript-export:dual-track-raw-html-blocked' };
  }
  return { ok: true, html: sanitized };
}

export function resolveToolTrackAllowAdult(
  projectDir?: string | null,
  readContext?: unknown,
  sessionId?: string | null,
): boolean {
  if (!projectDir || !projectDir.trim()) return false;
  const sessionScope = resolveSessionTrackScope(projectDir, sessionId);
  return resolveProjectEffectiveRatingTrack(projectDir, {
    ...(readContext !== undefined ? { readContext } : {}),
    ...(sessionScope.trackScope ? { sessionTrackScope: sessionScope.trackScope } : {}),
  }).allowAdult;
}

export function resolveAuthorSafeDeleteAllowAdult(
  projectPath: string,
  rawAllowAdult: boolean | undefined,
): boolean {
  if (isShowcaseSandboxTarget({ projectDir: projectPath })) return false;
  if (rawAllowAdult === false) return false;
  if (readWritingRulesBookProfile(projectPath) === 'public_serialized') return false;
  if (rawAllowAdult === true) return true;
  return canManageAuthorDualTrackProject(
    projectPath,
    resolveProjectEffectiveRatingTrack(projectPath).allowAdult,
  );
}

/** Partitions any key-value cache (`get`/`set`) by `adult:` vs `public:` track prefix (5B). */
export function partitionCacheByTrack<C extends object>(cache: C, allowAdult: boolean): C {
  const prefix = allowAdult ? 'adult:' : 'public:';
  return new Proxy(cache, {
    get(target, prop, receiver) {
      if (prop === 'get' || prop === 'set') {
        const fn = Reflect.get(target, prop, target);
        if (typeof fn === 'function') {
          return (key: string, ...rest: unknown[]) => fn.call(target, `${prefix}${key}`, ...rest);
        }
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
}

export function isWebContentBlockedForTrack(input: {
  readonly allowAdult: boolean;
  readonly url?: string;
  readonly title?: string;
  readonly text?: string;
}): boolean {
  return (
    !input.allowAdult &&
    resolveConservativeArtifactRatingScope({
      allowAdult: false,
      url: input.url,
      title: input.title,
      text: input.text,
    }) === 'adult_only'
  );
}

export function guardWorldSimCommitPayload<T>(
  projectPath: string,
  targetChapterId: string | undefined,
  episodeId: string | undefined,
  payload: T,
): { readonly blocked: true } | { readonly blocked: false; readonly payload: T } {
  const policy = resolveCanonMemoryPolicyForTarget(projectPath, targetChapterId, episodeId);
  if (policy === 'isolated_if_branch') return { blocked: true };
  return {
    blocked: false,
    payload: policy === 'facts_only_sanitized' ? sanitizeValueForFactsOnlyCanon(payload) : payload,
  };
}

const ADULT_ONLY_STRIP = { stripAuthorOnly: false, stripAdultOnly: true } as const;

export function resolveWorkbenchDraftAllowAdult(
  projectPath: string | undefined,
  sessionId?: string | null,
  explicitAllowAdult?: boolean,
): boolean {
  if (explicitAllowAdult === false) return false;
  if (projectPath && projectPath.trim()) {
    if (isShowcaseSandboxTarget({ projectDir: projectPath })) return false;
    if (readWritingRulesBookProfile(projectPath) === 'public_serialized') return false;
  }
  if (explicitAllowAdult === true) return true;
  if (!projectPath || !projectPath.trim()) return false;
  const sessionInfo = resolveSessionTrackScope(projectPath, sessionId);
  return resolveProjectEffectiveRatingTrack(
    projectPath,
    sessionInfo.trackScope ? { sessionTrackScope: sessionInfo.trackScope } : undefined,
  ).allowAdult;
}

export function resolveWorkbenchDraftWriteScope(input: {
  readonly allowAdult: boolean;
  readonly title?: string;
  readonly body?: string;
}): RatingScope {
  const scope = resolveConservativeArtifactRatingScope({
    allowAdult: input.allowAdult,
    title: input.title,
    text: input.body,
  });
  if (!input.allowAdult && scope === 'adult_only') {
    throw new Error('workbench-draft-adult-write-denied');
  }
  return scope;
}

export function isWorkbenchDraftBlockedForTrack(
  record: { readonly ratingScope?: unknown; readonly title?: unknown; readonly body?: unknown },
  allowAdult: boolean,
): boolean {
  if (allowAdult) return false;
  if (record.ratingScope === 'adult_only') return true;
  if (record.ratingScope === 'general') return false;
  return (
    resolveConservativeArtifactRatingScope({
      allowAdult: false,
      title: typeof record.title === 'string' ? record.title : undefined,
      text: typeof record.body === 'string' ? record.body : undefined,
    }) === 'adult_only'
  );
}

export function resolveCanonMemoryPolicyForTarget(
  projectDir: string | null | undefined,
  chapterId?: string | null,
  episodeId?: string | null,
): CanonMemoryPolicy | undefined {
  return (
    resolveChapterCanonMemoryPolicy(projectDir, chapterId) ??
    resolveChapterCanonMemoryPolicy(projectDir, episodeId)
  );
}

function stripJsonStructuralWhitespace(text: string): string {
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inStr) {
      out += ch;
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') {
      inStr = true;
      out += ch;
    } else if (ch !== ' ' && ch !== '\t' && ch !== '\r' && ch !== '\n') {
      out += ch;
    }
  }
  return out;
}

/** Recursively strips adult-only restricted text blocks for `facts_only_sanitized` landing. */
export function sanitizeValueForFactsOnlyCanon<T>(value: T, depth = 0): T {
  if (depth > 10 || value == null) return value;
  if (typeof value === 'string') {
    const pass1 = stripStructuredRestrictedBlocks(value, ADULT_ONLY_STRIP);
    const pass2 = stripRestrictedTextBlocks(pass1, ADULT_ONLY_STRIP);
    if (pass2 !== value) {
      const trimmed = value.trim();
      if (
        ((trimmed.startsWith('{') && trimmed.endsWith('}')) ||
          (trimmed.startsWith('[') && trimmed.endsWith(']'))) &&
        stripJsonStructuralWhitespace(trimmed) === stripJsonStructuralWhitespace(pass2)
      ) {
        return value;
      }
    }
    return pass2 as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValueForFactsOnlyCanon(item, depth + 1)) as T;
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = sanitizeValueForFactsOnlyCanon(v, depth + 1);
    }
    return out as T;
  }
  return value;
}

export function isSceneNodeBlockedForTrack(
  node: unknown,
  allowAdult: boolean,
  hiddenAdultCardIds: ReadonlySet<string>,
  projectPath?: string,
): boolean {
  if (allowAdult || !node || typeof node !== 'object') return false;
  const rec = node as Record<string, unknown>;
  if (
    rec.ratingScope === 'adult_only' ||
    rec.distributionMode === 'internal_unlocked' ||
    rec.adultOnly === true ||
    rec.adult_only === true
  ) {
    return true;
  }
  if (projectPath) {
    for (const idKey of ['chapterId', 'episodeId'] as const) {
      const idVal = typeof rec[idKey] === 'string' ? (rec[idKey] as string).trim() : '';
      if (!idVal) continue;
      const meta = readProjectChapterTrackMetadata(projectPath, idVal);
      if (meta?.distributionMode === 'internal_unlocked' || meta?.ratingScope === 'adult_only') {
        return true;
      }
    }
  }
  if (Array.isArray(rec.assetRefs)) {
    for (const ref of rec.assetRefs) {
      if (typeof ref === 'string' && hiddenAdultCardIds.has(ref.trim())) return true;
    }
  }
  for (const key of ['title', 'summary', 'goal', 'conflict'] as const) {
    const val = rec[key];
    if (typeof val === 'string' && hasAdultRestrictedTextContent(val)) return true;
  }
  return false;
}

export function mapSnapshotChaptersForExport(
  rawChapters: ReadonlyArray<{ id: string; title: string; body: string }>,
) {
  return rawChapters.map((c) => {
    const e = c as Record<string, unknown>;
    const ck = e.chapterKind;
    const dm = e.distributionMode;
    const cp = e.canonMemoryPolicy;
    return {
      id: c.id,
      title: c.title,
      body: c.body,
      ...(typeof e.displayNumber === 'string' ? { displayNumber: e.displayNumber } : {}),
      ...(ck === 'mainline' || ck === 'interlude_bonus' || ck === 'side_story'
        ? { chapterKind: ck as 'mainline' | 'interlude_bonus' | 'side_story' }
        : {}),
      ...(typeof e.volumeTitle === 'string' ? { volumeTitle: e.volumeTitle } : {}),
      ...(dm === 'public_mainline' ||
      dm === 'public_platform' ||
      dm === 'public_serialized' ||
      dm === 'internal_unlocked'
        ? {
            distributionMode: dm as
              | 'public_mainline'
              | 'public_platform'
              | 'public_serialized'
              | 'internal_unlocked',
          }
        : {}),
      ...(cp === 'mainline_canonical' ||
      cp === 'isolated_if_branch' ||
      cp === 'facts_only_sanitized'
        ? {
            canonMemoryPolicy: cp as
              | 'mainline_canonical'
              | 'isolated_if_branch'
              | 'facts_only_sanitized',
          }
        : {}),
      ...(typeof e.adultOnly === 'boolean' ? { adultOnly: e.adultOnly } : {}),
    };
  });
}
