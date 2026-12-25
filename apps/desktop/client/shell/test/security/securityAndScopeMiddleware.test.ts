import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  buildNativeReadContext,
  resolveEffectiveRatingTrack,
  type NativeReadContext,
} from '@closure/shared-contracts';
import { ShowcaseSandboxReadonlyError } from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  SECURITY_MIDDLEWARE_STAGE_ORDER,
  SecurityMiddlewareError,
  createSecurityAndScopeMiddleware,
  isAuthorizedDirectWriteMode,
  runWithSecurityAndScopeMiddleware,
  stricterPermissionMode,
  type SecurityMiddlewareTraceEvent,
} from '@closure/shell-core/security/securityAndScopeMiddleware';

function sha256Hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function makeReadContext(
  targetEpisodeId = 'ep-2',
  pov: 'author' | 'reader' = 'author',
): NativeReadContext {
  const built = buildNativeReadContext({
    selection: { version: 1, hBoundary: 'target-chapter', pov },
    projectPath: 'C:/projects/sample-book',
    sessionId: 'sess-1',
    workId: 'work-1',
    originalRequestId: 'req-1',
    targetEpisodeId,
    episodeOutlines: [
      { id: 'ep-1', index: 1 },
      { id: 'ep-2', index: 2 },
      { id: 'ep-3', index: 3 },
    ],
    novelChapters: [
      { id: 'ch-1', sort_order: 1, episodeRefs: ['ep-1'] },
      { id: 'ch-2', sort_order: 2, episodeRefs: ['ep-2'] },
      { id: 'ch-3', sort_order: 3, episodeRefs: ['ep-3'] },
    ],
    characterCardIds: [],
    storyTimeEndByEpisode: [],
    provenance: { source: 'manual-chapter', manualActionId: 'act-1' },
    hash: sha256Hash,
  });
  if (!built.ok) throw new Error(`Fixture read context failed: ${built.reason}`);
  return built.context;
}

describe('W2A · SecurityAndScopeMiddleware 4-gate onion pipeline', () => {
  it('executes all 4 security gates strictly in fixed order before invoking the handler', async () => {
    const trace: SecurityMiddlewareTraceEvent[] = [];
    const readContext = makeReadContext('ep-2', 'author');
    const middleware = createSecurityAndScopeMiddleware({
      resolveRatingTrack: () =>
        resolveEffectiveRatingTrack({
          bookDistributionProfile: 'public_serialized',
          inProjectContext: true,
        }),
    });

    const result = await middleware.execute(
      {
        input: { chapterId: 'ch-2' },
        operationName: 'chapter:write',
        operationKind: 'write',
        sandboxTarget: { projectId: 'proj-real', projectDir: 'C:/projects/sample-book' },
        sessionMode: 'execution',
        requireReadContext: true,
        readContextResolution: { status: 'qualified', context: readContext },
        candidateOrdinal: 0, // strictly prior chapter (ep-1 < ep-2)
        onStageEvent: (ev) => trace.push(ev),
      },
      (input, scope) => ({
        written: input.chapterId,
        directWriteAuthorized: scope.directWriteAuthorized,
        track: scope.ratingTrack.track,
      }),
    );

    expect(trace.map((t) => t.stage)).toEqual([...SECURITY_MIDDLEWARE_STAGE_ORDER]);
    expect(trace.every((t) => t.outcome === 'pass')).toBe(true);
    expect(result).toEqual({
      written: 'ch-2',
      directWriteAuthorized: true,
      track: 'all_ages',
    });
  });

  it('Gate 1 (00000 Showcase Sandbox): blocks write and billing BEFORE permission/readContext/rating/handler, allows read', async () => {
    const trace: SecurityMiddlewareTraceEvent[] = [];
    const handler = vi.fn();

    await expect(
      runWithSecurityAndScopeMiddleware(
        {
          input: {},
          operationName: 'chapter:write',
          operationKind: 'write',
          sandboxTarget: { projectId: '00000' },
          sessionMode: 'auto',
          onStageEvent: (ev) => trace.push(ev),
        },
        handler,
      ),
    ).rejects.toBeInstanceOf(ShowcaseSandboxReadonlyError);
    expect(handler).not.toHaveBeenCalled();
    expect(trace.map((t) => `${t.stage}:${t.outcome}`)).toEqual(['sandbox:deny']);

    // Billing operation also blocked on 00000
    await expect(
      runWithSecurityAndScopeMiddleware(
        {
          input: {},
          operationName: 'visual:generate',
          operationKind: 'billing',
          sandboxTarget: { projectId: '00000' },
          sessionMode: 'execution',
        },
        handler,
      ),
    ).rejects.toMatchObject({ code: 'showcase-sandbox-readonly', operation: 'billing' });
    expect(handler).not.toHaveBeenCalled();

    // Pure read operation passes Gate 1 on 00000
    const readRes = await runWithSecurityAndScopeMiddleware(
      {
        input: 'ok',
        operationName: 'chapter:read',
        operationKind: 'read',
        sandboxTarget: { projectId: '00000' },
        sessionMode: 'readonly',
      },
      (input, scope) => ({ input, policyMode: scope.executionPolicy.mode }),
      {
        resolveRatingTrack: () =>
          resolveEffectiveRatingTrack({
            bookDistributionProfile: 'public_serialized',
            inProjectContext: true,
          }),
      },
    );
    expect(readRes).toEqual({ input: 'ok', policyMode: 'showcase-readonly' });
  });

  it('Gate 2 (SessionPermissionMode): enforces execution/auto parity, blocks readonly/discussion, keeps suggest diff non-autoApply, and never escalates skill permissions', async () => {
    expect(isAuthorizedDirectWriteMode('execution')).toBe(true);
    expect(isAuthorizedDirectWriteMode('auto')).toBe(true);
    expect(isAuthorizedDirectWriteMode('discussion')).toBe(false);
    expect(isAuthorizedDirectWriteMode('readonly')).toBe(false);
    expect(isAuthorizedDirectWriteMode('suggest')).toBe(false);
    expect(stricterPermissionMode('auto', 'readonly')).toBe('readonly');
    expect(stricterPermissionMode('readonly', 'auto')).toBe('readonly');

    const safeTrack = () =>
      resolveEffectiveRatingTrack({
        bookDistributionProfile: 'public_serialized',
        inProjectContext: true,
      });

    // execution & auto behave identically for write
    for (const mode of ['execution', 'auto'] as const) {
      const res = await runWithSecurityAndScopeMiddleware(
        {
          input: mode,
          operationName: 'story_sync:apply',
          operationKind: 'write',
          sandboxTarget: { projectId: 'proj-1' },
          sessionMode: mode,
        },
        (_in, scope) => scope.directWriteAuthorized,
        { resolveRatingTrack: safeTrack },
      );
      expect(res).toBe(true);
    }

    // discussion / readonly / suggest cannot direct-write
    for (const mode of ['discussion', 'readonly', 'suggest'] as const) {
      await expect(
        runWithSecurityAndScopeMiddleware(
          {
            input: mode,
            operationName: 'story_sync:apply',
            operationKind: 'write',
            sandboxTarget: { projectId: 'proj-1' },
            sessionMode: mode,
          },
          () => 'never',
          { resolveRatingTrack: safeTrack },
        ),
      ).rejects.toMatchObject({ code: 'permission-denied', stage: 'permission' });
    }

    // suggest allows diff with directWriteAuthorized=false (PatchReview only)
    const suggestDiff = await runWithSecurityAndScopeMiddleware(
      {
        input: {},
        operationName: 'scene_graph_update',
        operationKind: 'diff',
        sandboxTarget: { projectId: 'proj-1' },
        sessionMode: 'suggest',
      },
      (_in, scope) => scope.directWriteAuthorized,
      { resolveRatingTrack: safeTrack },
    );
    expect(suggestDiff).toBe(false);

    // Active skill tightening to readonly overrides session auto
    await expect(
      runWithSecurityAndScopeMiddleware(
        {
          input: {},
          operationName: 'chapter:write',
          operationKind: 'write',
          sandboxTarget: { projectId: 'proj-1' },
          sessionMode: 'auto',
          activeSkillPermission: 'readonly',
        },
        () => 'never',
        { resolveRatingTrack: safeTrack },
      ),
    ).rejects.toBeInstanceOf(SecurityMiddlewareError);
  });

  it('Gate 3 (NativeReadContext Horizon): blocks missing context, future-chapter spoilers, and parent context widening', async () => {
    const safeTrack = () =>
      resolveEffectiveRatingTrack({
        bookDistributionProfile: 'public_serialized',
        inProjectContext: true,
      });
    const ctxEp2 = makeReadContext('ep-2', 'author');
    const ctxEp3 = makeReadContext('ep-3', 'author');

    // Missing required readContext -> Fail-Closed
    await expect(
      runWithSecurityAndScopeMiddleware(
        {
          input: {},
          operationName: 'recall_story',
          operationKind: 'read',
          sandboxTarget: { projectId: 'proj-1' },
          sessionMode: 'discussion',
          requireReadContext: true,
        },
        () => 'never',
        { resolveRatingTrack: safeTrack },
      ),
    ).rejects.toMatchObject({ code: 'read-context-unavailable', stage: 'readContext' });

    // Reading ordinal 2 (ep-3) when target is ordinal 1 (ep-2) -> spoiler blocked!
    await expect(
      runWithSecurityAndScopeMiddleware(
        {
          input: {},
          operationName: 'read_chapters',
          operationKind: 'read',
          sandboxTarget: { projectId: 'proj-1' },
          sessionMode: 'discussion',
          requireReadContext: true,
          readContextResolution: { status: 'qualified', context: ctxEp2 },
          candidateOrdinal: 2,
        },
        () => 'never',
        { resolveRatingTrack: safeTrack },
      ),
    ).rejects.toMatchObject({
      code: 'spoiler-horizon-blocked',
      stage: 'readContext',
      reason: 'after-target',
    });

    // Child trying to widen parent horizon (ep-2 -> ep-3) -> blocked!
    await expect(
      runWithSecurityAndScopeMiddleware(
        {
          input: {},
          operationName: 'child:read',
          operationKind: 'read',
          sandboxTarget: { projectId: 'proj-1' },
          sessionMode: 'discussion',
          requireReadContext: true,
          parentReadContext: ctxEp2,
          readContextResolution: { status: 'qualified', context: ctxEp3 },
        },
        () => 'never',
        { resolveRatingTrack: safeTrack },
      ),
    ).rejects.toMatchObject({
      code: 'read-context-widened',
      stage: 'readContext',
      reason: 'h-widened',
    });
  });

  it('Gate 4 (EffectiveRatingTrack Fail-Closed): blocks adult-only access on all-ages/dual-public tracks and allows on authorized adult track', async () => {
    const publicHybridResolver = () =>
      resolveEffectiveRatingTrack({
        bookDistributionProfile: 'dual_track_hybrid',
        chapterDistributionMode: 'public_platform',
        inProjectContext: true,
      });

    // Public chapter in dual-track book MUST fail-closed on requireAdultTrack
    await expect(
      runWithSecurityAndScopeMiddleware(
        {
          input: {},
          operationName: 'adult:write',
          operationKind: 'write',
          sandboxTarget: { projectId: 'proj-1' },
          sessionMode: 'execution',
          requireAdultTrack: true,
        },
        () => 'never',
        { resolveRatingTrack: publicHybridResolver },
      ),
    ).rejects.toMatchObject({ code: 'rating-track-blocked', stage: 'ratingTrack' });

    // Public chapter reading an internal_unlocked candidate chapter MUST be excluded
    await expect(
      runWithSecurityAndScopeMiddleware(
        {
          input: {},
          operationName: 'recall_story',
          operationKind: 'read',
          sandboxTarget: { projectId: 'proj-1' },
          sessionMode: 'discussion',
          candidateChapterTrack: {
            distributionMode: 'internal_unlocked',
            ratingScope: 'adult_only',
          },
        },
        () => 'never',
        { resolveRatingTrack: publicHybridResolver },
      ),
    ).rejects.toMatchObject({ code: 'rating-track-blocked', stage: 'ratingTrack' });

    // Authorized dual_track_adult chapter passes cleanly
    const adultResolver = () =>
      resolveEffectiveRatingTrack({
        bookDistributionProfile: 'dual_track_hybrid',
        chapterDistributionMode: 'internal_unlocked',
        inProjectContext: true,
      });

    const ok = await runWithSecurityAndScopeMiddleware(
      {
        input: 'ok',
        operationName: 'adult:write',
        operationKind: 'write',
        sandboxTarget: { projectId: 'proj-1' },
        sessionMode: 'execution',
        requireAdultTrack: true,
        candidateChapterTrack: { distributionMode: 'internal_unlocked', ratingScope: 'adult_only' },
      },
      (_in, scope) => scope.ratingTrack,
      { resolveRatingTrack: adultResolver },
    );
    expect(ok).toMatchObject({ track: 'dual_track_adult', allowAdult: true });
  });
});
