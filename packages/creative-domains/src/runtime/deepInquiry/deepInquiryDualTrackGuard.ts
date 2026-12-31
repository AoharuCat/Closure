import path from 'node:path';
import {
  coerceAuthoritativeSessionTrackScope,
  detectConservativeRatingScope,
  doesEffectiveRatingTrackAllowAdult,
  type CanonMemoryPolicy,
  type EffectiveRatingTrack,
  type Material,
  type RatingScope,
  type SessionTrackScope,
} from '@closure/shared-contracts';
import {
  resolveL5CanonMemoryPolicyForTarget as resolveCanonMemoryPolicyForTarget,
  resolveL5SessionTrackScope as resolveSessionTrackScope,
} from '@closure/shell-core/core/l5CreativePorts';
import {
  resolveExecutionPolicy,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  hasAdultRestrictedTextContent,
  hasRestrictedFrontmatterFileSync,
  isRestrictedAdultRelativePath,
} from '@closure/shell-core/core/restrictedBlockSanitizer';

export interface AuthoritativeInquiryTrackResolution {
  readonly track: EffectiveRatingTrack;
  readonly allowAdult: boolean;
  readonly ratingScope: RatingScope;
  readonly isDualTrackHybrid: boolean;
  readonly targetChapterId?: string;
}

/** True iff `projectPath` is an active `dual_track_hybrid` project (never showcase/all-ages). */
export function isDualTrackHybridInquiryProject(projectPath: string): boolean {
  if (!projectPath || !projectPath.trim()) return false;
  const resolved = path.resolve(projectPath);
  if (resolveExecutionPolicy({ projectDir: resolved }).mode === 'showcase-readonly') return false;
  const track = resolveProjectEffectiveRatingTrack(resolved).track;
  return track === 'dual_track_public' || track === 'dual_track_adult';
}

/**
 * Resolves authoritative `EffectiveRatingTrack` for a DeepInquiry run or DeepReading session.
 * Coerces optional `requestedTrack` Fail-Closed via `coerceAuthoritativeSessionTrackScope`.
 */
export function resolveAuthoritativeInquiryTrack(input: {
  readonly projectPath: string;
  readonly requestedTrack?: SessionTrackScope | string | null;
  readonly targetChapterId?: string | null;
  readonly asOfEpisodeId?: string | null;
  readonly readContext?: unknown;
}): AuthoritativeInquiryTrackResolution {
  const projectRoot = path.resolve(input.projectPath);
  const targetChapterId =
    typeof input.targetChapterId === 'string' && input.targetChapterId.trim()
      ? input.targetChapterId.trim()
      : undefined;
  const targetEpisodeId =
    typeof input.asOfEpisodeId === 'string' && input.asOfEpisodeId.trim()
      ? input.asOfEpisodeId.trim()
      : undefined;

  if (resolveExecutionPolicy({ projectDir: projectRoot }).mode === 'showcase-readonly') {
    return {
      track: 'all_ages',
      allowAdult: false,
      ratingScope: 'general',
      isDualTrackHybrid: false,
      ...(targetChapterId ? { targetChapterId } : {}),
    };
  }

  const baseDecision = resolveProjectEffectiveRatingTrack(projectRoot);
  const isDualTrackHybrid =
    baseDecision.track === 'dual_track_public' || baseDecision.track === 'dual_track_adult';
  const bookProfile =
    baseDecision.track === 'adult_only'
      ? 'adult_native_r18'
      : isDualTrackHybrid
        ? 'dual_track_hybrid'
        : 'public_serialized';

  const hasExplicitRequestedTrack =
    typeof input.requestedTrack === 'string' && input.requestedTrack.trim().length > 0;
  const coercedScope = coerceAuthoritativeSessionTrackScope(
    input.requestedTrack,
    bookProfile,
    false,
  );

  if (isDualTrackHybrid && hasExplicitRequestedTrack) {
    if (coercedScope === 'adult') {
      return {
        track: 'dual_track_adult',
        allowAdult: true,
        ratingScope: 'adult_only',
        isDualTrackHybrid: true,
        ...(targetChapterId ? { targetChapterId } : {}),
      };
    }
    return {
      track: 'dual_track_public',
      allowAdult: false,
      ratingScope: 'general',
      isDualTrackHybrid: true,
      ...(targetChapterId ? { targetChapterId } : {}),
    };
  }

  const chapterDecision = resolveProjectEffectiveRatingTrack(projectRoot, {
    ...(input.readContext !== undefined ? { readContext: input.readContext } : {}),
    ...(targetChapterId ? { targetChapterId } : {}),
    ...(targetEpisodeId ? { targetEpisodeId } : {}),
  });
  return {
    track: chapterDecision.track,
    allowAdult: chapterDecision.allowAdult,
    ratingScope: chapterDecision.ratingScope,
    isDualTrackHybrid,
    ...(targetChapterId ? { targetChapterId } : {}),
  };
}

/**
 * Author visibility/control gate for DeepInquiry runs & events on `dual_track_hybrid` projects.
 * - `public_serialized` / `00000` showcase: ALWAYS `false` (Fail-Closed).
 * - Explicit public-only read scope (`requestedScope === 'public'`): ALWAYS `false`.
 * - `adult_native_r18` or `dual_track_hybrid` author management: `true`.
 */
export function canAuthorManageAdultInquiryRuns(
  projectPath: string,
  baseAllowAdult: boolean,
  opts?: { readonly requestedTrack?: string | null; readonly targetChapterId?: string | null },
): boolean {
  if (baseAllowAdult) return true;
  if (!opts?.requestedTrack && !opts?.targetChapterId) return false;
  return resolveAuthoritativeInquiryTrack({
    projectPath,
    requestedTrack: opts.requestedTrack,
    targetChapterId: opts.targetChapterId,
  }).allowAdult;
}

/**
 * Fail-Closed pre-creation validation preventing invisible/unstoppable zombie runs:
 * rejects adult `rootQuestion`, `title`, `userInstructions`, `materialDocIds`, or `internal_unlocked`
 * `asOfEpisodeId`/`targetChapterId` whenever the resolved track has `!allowAdult`.
 */
export function assertDeepInquiryPreCreationAllowed(input: {
  readonly projectPath: string;
  readonly effectiveTrack: Pick<AuthoritativeInquiryTrackResolution, 'track' | 'allowAdult'>;
  readonly rootQuestion: string;
  readonly title?: string;
  readonly userInstructions?: readonly string[];
  readonly materialDocIds?: readonly string[];
  readonly asOfEpisodeId?: string;
  readonly targetChapterId?: string;
  readonly hasAdultPayload?: (v: unknown) => boolean;
  readonly matchesAdultMaterial?: (docId: string) => boolean;
}): { readonly ok: true } | { readonly ok: false; readonly error: string } {
  if (input.effectiveTrack.allowAdult) return { ok: true };
  const checkText = (text: string | undefined): boolean => {
    if (!text || !text.trim()) return false;
    if (input.hasAdultPayload?.(text)) return true;
    return (
      hasAdultRestrictedTextContent(text) ||
      detectConservativeRatingScope({ text }) === 'adult_only'
    );
  };
  if (checkText(input.rootQuestion) || checkText(input.title)) {
    return {
      ok: false,
      error: `rating-track-forbidden: 当前轨道（${input.effectiveTrack.track}）未授权成人内容，已拒绝创建包含 R18/成人受限内容的研究任务。`,
    };
  }
  for (const inst of input.userInstructions ?? []) {
    if (checkText(inst)) {
      return {
        ok: false,
        error: `rating-track-forbidden: 当前轨道（${input.effectiveTrack.track}）未授权成人内容，已拒绝包含成人受限表述的运行指令。`,
      };
    }
  }
  for (const docId of input.materialDocIds ?? []) {
    if (
      isRestrictedAdultRelativePath(docId) ||
      input.matchesAdultMaterial?.(docId) ||
      checkText(docId)
    ) {
      return {
        ok: false,
        error: `rating-track-forbidden: 当前轨道（${input.effectiveTrack.track}）禁止挂载成人受限资料（${docId}）。`,
      };
    }
  }
  const projectRoot = path.resolve(input.projectPath);
  for (const [label, chId, epId] of [
    ['targetChapterId', input.targetChapterId, undefined],
    ['asOfEpisodeId', undefined, input.asOfEpisodeId],
  ] as const) {
    const val = chId ?? epId;
    if (!val || !val.trim()) continue;
    if (isRestrictedAdultRelativePath(val)) {
      return {
        ok: false,
        error: `rating-track-forbidden: 当前公开轨道禁止指向成人受限章节（${label}=${val}）。`,
      };
    }
    const targetDec = resolveProjectEffectiveRatingTrack(projectRoot, {
      ...(chId ? { targetChapterId: chId } : {}),
      ...(epId ? { targetEpisodeId: epId } : {}),
    });
    if (targetDec.allowAdult) {
      return {
        ok: false,
        error: `rating-track-forbidden: 目标章节（${val}）属于 internal_unlocked 成人轨，当前公开轨道任务禁止引用。`,
      };
    }
  }
  return { ok: true };
}

function isExplicitlyAdultMarkedMarkdown(relPath: string, content: string): boolean {
  if (isRestrictedAdultRelativePath(relPath)) return true;
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content)?.[1] ?? '';
  if (!fm) return false;
  return (
    /(?:rating[_-]?scope|visibility)\s*:\s*['"]?adult_only['"]?/i.test(fm) ||
    /distribution[_-]?mode\s*:\s*['"]?internal_unlocked['"]?/i.test(fm)
  );
}

function isSharedPublicMainlineSurface(relPath: string, content: string): boolean {
  const norm = relPath.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
  if (norm === 'project.yaml' || norm.startsWith('outline_v2') || norm.startsWith('outlines/')) {
    return true;
  }
  if (norm.startsWith('settings/') && norm.endsWith('.md')) {
    return !isExplicitlyAdultMarkedMarkdown(norm, content);
  }
  if (norm.startsWith('asset_cards/') || norm.startsWith('assets/cards/')) {
    return !isExplicitlyAdultMarkedMarkdown(norm, content);
  }
  if (norm.startsWith('chapters/') && norm.endsWith('.md')) {
    return !isExplicitlyAdultMarkedMarkdown(norm, content);
  }
  return false;
}

function decodeFileText(value: string | Uint8Array | null | undefined): string | null {
  if (typeof value === 'string') return value;
  if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8');
  return null;
}

/**
 * DC-6 per-target boundary guard for `dual_track_adult` shadow branch merges inside `dual_track_hybrid` projects:
 * blocks adult-marked mutations from landing onto shared public mainline surfaces
 * (`project.yaml`, `outline_v2`, public `settings/*.md`, non-adult `asset_cards`, or public chapters).
 */
export function assertDualTrackBranchMergeBoundary(input: {
  readonly effectiveRatingTrack: EffectiveRatingTrack;
  readonly mergedFiles: ReadonlyMap<string, string | Uint8Array | null>;
  readonly mainWorkingFiles: ReadonlyMap<string, string | Uint8Array | null>;
  readonly branchTouchedFiles: ReadonlySet<string> | ReadonlyMap<string, unknown>;
  readonly journalOps?: ReadonlyArray<Record<string, unknown>>;
  readonly journal?: { readonly ops?: ReadonlyArray<unknown> } | null;
}):
  | { readonly ok: true }
  | { readonly ok: false; readonly blockedTargets: string[]; readonly error: string } {
  if (input.effectiveRatingTrack !== 'dual_track_adult') return { ok: true };
  const blockedTargets: string[] = [];
  const resolvedJournalOps =
    input.journalOps ?? (input.journal?.ops as ReadonlyArray<Record<string, unknown>> | undefined);
  const touchedKeys =
    input.branchTouchedFiles instanceof Map
      ? input.branchTouchedFiles.keys()
      : input.branchTouchedFiles.values();

  for (const relPath of touchedKeys) {
    const nextText = decodeFileText(input.mergedFiles.get(relPath));
    if (!nextText || !nextText.trim()) continue;
    const prevText = decodeFileText(input.mainWorkingFiles.get(relPath)) ?? '';
    if (nextText === prevText) continue;
    const hasAdult =
      hasAdultRestrictedTextContent(nextText) ||
      detectConservativeRatingScope({ filePath: relPath, text: nextText }) === 'adult_only';
    if (!hasAdult) continue;
    if (isSharedPublicMainlineSurface(relPath, nextText)) {
      blockedTargets.push(relPath);
    }
  }

  for (const op of resolvedJournalOps ?? []) {
    const serialized = JSON.stringify(op);
    const hasAdult =
      hasAdultRestrictedTextContent(serialized) ||
      detectConservativeRatingScope({ text: serialized }) === 'adult_only';
    if (!hasAdult) continue;
    const payload =
      op.payload && typeof op.payload === 'object' ? (op.payload as Record<string, unknown>) : op;
    const explicitAdult =
      op.ratingScope === 'adult_only' ||
      op.visibility === 'adult_only' ||
      payload.ratingScope === 'adult_only' ||
      payload.visibility === 'adult_only' ||
      (Array.isArray(payload.tags) &&
        payload.tags.some(
          (t) => typeof t === 'string' && /^(?:adult_only|r18|dual_track_adult)$/i.test(t.trim()),
        ));
    if (!explicitAdult) {
      const label =
        typeof op.kind === 'string'
          ? op.kind
          : typeof op.domain === 'string'
            ? op.domain
            : 'journal_op';
      blockedTargets.push(`journal:${label}`);
    }
  }

  if (blockedTargets.length > 0) {
    return {
      ok: false,
      blockedTargets,
      error: `Blocked dual_track_adult branch merge writing adult content onto public mainline surface(s): ${blockedTargets.join(', ')}`,
    };
  }
  return { ok: true };
}

/** Emits deterministic YAML frontmatter metadata for `REPORT.md` / `HIGHLIGHTS.md`. */
export function buildInquiryTrackFrontmatter(input: {
  readonly effectiveRatingTrack?: EffectiveRatingTrack;
  readonly targetChapterId?: string;
}): string {
  const track = input.effectiveRatingTrack ?? 'all_ages';
  const lines = [
    '---',
    `effectiveRatingTrack: ${track}`,
    `ratingScope: ${doesEffectiveRatingTrackAllowAdult(track) ? 'adult_only' : 'general'}`,
    ...(input.targetChapterId ? [`targetChapterId: ${JSON.stringify(input.targetChapterId)}`] : []),
    '---',
    '',
  ];
  return lines.join('\n');
}

/** Shared Fail-Closed `allowAdult` resolver for `pageIndexTools` and `sisterNetwork`. */
export function resolveScopedDeepInquiryAllowAdult(
  projectRoot: string,
  opts?: {
    readonly allowAdult?: boolean;
    readonly targetChapterId?: string;
    readonly effectiveRatingTrack?: EffectiveRatingTrack;
    readonly sessionTrackScope?: SessionTrackScope;
    readonly readContext?: unknown;
  },
): boolean {
  if (resolveExecutionPolicy({ projectDir: projectRoot }).mode === 'showcase-readonly')
    return false;
  if (opts?.allowAdult === false || opts?.sessionTrackScope === 'public') return false;
  if (opts?.effectiveRatingTrack) {
    return resolveAuthoritativeInquiryTrack({
      projectPath: projectRoot,
      requestedTrack: doesEffectiveRatingTrackAllowAdult(opts.effectiveRatingTrack)
        ? 'adult'
        : 'public',
      targetChapterId: opts.targetChapterId,
      readContext: opts.readContext,
    }).allowAdult;
  }
  if (opts?.allowAdult === true && isDualTrackHybridInquiryProject(projectRoot)) return true;
  return resolveProjectEffectiveRatingTrack(projectRoot, {
    ...(opts?.readContext !== undefined ? { readContext: opts.readContext } : {}),
    ...(opts?.targetChapterId ? { targetChapterId: opts.targetChapterId } : {}),
    ...(opts?.sessionTrackScope ? { sessionTrackScope: opts.sessionTrackScope } : {}),
  }).allowAdult;
}

export interface InquiryRunTrackExecutionContext {
  readonly effectiveRatingTrack: EffectiveRatingTrack;
  readonly allowAdult: boolean;
  readonly sessionTrackScope: SessionTrackScope;
  readonly targetChapterId?: string;
  readonly canonMemoryPolicy?: CanonMemoryPolicy;
}

/** Resolves and monotonically clamps a persisted run's dual-track execution context (Fail-Closed). */
export function resolveInquiryRunTrackExecutionContext(input: {
  readonly projectRoot: string;
  readonly storedRatingTrack?: EffectiveRatingTrack;
  readonly targetChapterId?: string;
  readonly asOfEpisodeId?: string;
  readonly sourceSessionId?: string;
  readonly requestedTrack?: SessionTrackScope | string | null;
}): InquiryRunTrackExecutionContext {
  const root = path.resolve(input.projectRoot);
  if (resolveExecutionPolicy({ projectDir: root }).mode === 'showcase-readonly') {
    return { effectiveRatingTrack: 'all_ages', allowAdult: false, sessionTrackScope: 'public' };
  }
  const sessionInfo = input.sourceSessionId
    ? resolveSessionTrackScope(root, input.sourceSessionId)
    : {};
  const targetChapterId = input.targetChapterId?.trim() || sessionInfo.boundChapterId || undefined;
  const asOfEpisodeId = input.asOfEpisodeId?.trim() || undefined;
  let sessionTrackScope: SessionTrackScope | undefined = input.storedRatingTrack
    ? doesEffectiveRatingTrackAllowAdult(input.storedRatingTrack)
      ? 'adult'
      : 'public'
    : sessionInfo.trackScope;
  if (input.requestedTrack === 'public') sessionTrackScope = 'public';
  const decision = resolveProjectEffectiveRatingTrack(root, {
    ...(targetChapterId ? { targetChapterId } : {}),
    ...(asOfEpisodeId ? { targetEpisodeId: asOfEpisodeId } : {}),
    ...(sessionTrackScope ? { sessionTrackScope } : {}),
  });
  const clampPublic =
    Boolean(
      input.storedRatingTrack && !doesEffectiveRatingTrackAllowAdult(input.storedRatingTrack),
    ) || input.requestedTrack === 'public';
  const allowAdult = clampPublic ? false : decision.allowAdult;
  const effectiveRatingTrack: EffectiveRatingTrack =
    clampPublic && decision.allowAdult
      ? (input.storedRatingTrack ?? 'dual_track_public')
      : decision.track;
  const canonMemoryPolicy = resolveCanonMemoryPolicyForTarget(root, targetChapterId, asOfEpisodeId);
  return {
    effectiveRatingTrack,
    allowAdult,
    sessionTrackScope: allowAdult ? 'adult' : 'public',
    ...(targetChapterId ? { targetChapterId } : {}),
    ...(canonMemoryPolicy ? { canonMemoryPolicy } : {}),
  };
}

/** Combined authoritative track resolution + Fail-Closed pre-creation validation for `createInquiryRun`. */
export function resolveAndValidateInquiryCreationTrack(input: {
  readonly projectPath: string;
  readonly requestedTrack?: SessionTrackScope | string | null;
  readonly targetChapterId?: string | null;
  readonly asOfEpisodeId?: string | null;
  readonly readContext?: unknown;
  readonly rootQuestion: string;
  readonly title?: string;
  readonly userInstructions?: readonly string[];
  readonly materialDocIds?: readonly string[];
  readonly hasAdultPayload?: (v: unknown) => boolean;
  readonly collectAdultMaterialKeys?: () => ReadonlySet<string>;
  readonly matchesAdultMaterial?: (docId: string, keys: ReadonlySet<string>) => boolean;
}):
  | { readonly ok: true; readonly resolvedTrack: AuthoritativeInquiryTrackResolution }
  | { readonly ok: false; readonly error: string } {
  const resolvedTrack = resolveAuthoritativeInquiryTrack(input);
  if (resolvedTrack.allowAdult) return { ok: true, resolvedTrack };
  const keys = input.collectAdultMaterialKeys?.();
  const precheck = assertDeepInquiryPreCreationAllowed({
    projectPath: input.projectPath,
    effectiveTrack: resolvedTrack,
    rootQuestion: input.rootQuestion,
    title: input.title,
    userInstructions: input.userInstructions,
    materialDocIds: input.materialDocIds,
    asOfEpisodeId: input.asOfEpisodeId ?? undefined,
    targetChapterId: resolvedTrack.targetChapterId,
    hasAdultPayload: input.hasAdultPayload,
    matchesAdultMaterial:
      keys && input.matchesAdultMaterial
        ? (docId) => input.matchesAdultMaterial!(docId, keys)
        : undefined,
  });
  return precheck.ok ? { ok: true, resolvedTrack } : precheck;
}

export function isMaterialAdultRestricted(matRow: Material): boolean {
  return (
    detectConservativeRatingScope({
      explicitScope: matRow.ratingScope,
      name: matRow.name,
      filePath: matRow.provenance.sourcePath,
      title: matRow.provenance.description ?? undefined,
    }) === 'adult_only'
  );
}

export function isBlockedDiskDoc(
  allowAdult: boolean,
  blockedAdultRels: ReadonlySet<string> | null,
  rel: string,
  fullPath: string,
): boolean {
  return Boolean(
    blockedAdultRels?.has(rel.toLowerCase()) ||
      (!allowAdult &&
        (isRestrictedAdultRelativePath(rel) || hasRestrictedFrontmatterFileSync(fullPath))),
  );
}
