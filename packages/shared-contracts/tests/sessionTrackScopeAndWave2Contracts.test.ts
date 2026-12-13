import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as browserEntry from '../src/browser-index';
import * as rendererEntry from '../src/renderer';
import {
  SESSION_TRACK_SCOPES,
  coerceAuthoritativeSessionTrackScope,
  deepInquiryCreateInputSchema,
  deepInquiryRunSummarySchema,
  deepReadingSessionSummarySchema,
  deepReadingStartInputSchema,
  effectiveRatingTrackDecisionSchema,
  effectiveRatingTrackSourceSchema,
  generateTextPayloadSchema,
  resolveAllowedSessionTrackScopes,
  resolveEffectiveRatingTrack,
  sessionTrackScopeSchema,
  type AgentSessionSummaryDto,
  type ClosureDesktopApi,
  type CreateAgentSessionInput,
  type GenerateTextPayload,
  type SessionTrackScope,
} from '../src/index';

const HERE = dirname(fileURLToPath(import.meta.url));

describe('SessionTrackScope constants, coercion & zero-Zod renderer parity', () => {
  it('exports SESSION_TRACK_SCOPES and helpers from index, browser-index, and renderer without Zod', () => {
    expect(SESSION_TRACK_SCOPES).toEqual(['public', 'adult']);
    expect(sessionTrackScopeSchema.parse('public')).toBe('public');
    expect(sessionTrackScopeSchema.parse('adult')).toBe('adult');
    expect(sessionTrackScopeSchema.safeParse('r18').success).toBe(false);

    for (const entry of [browserEntry, rendererEntry]) {
      expect(entry.SESSION_TRACK_SCOPES).toEqual(SESSION_TRACK_SCOPES);
      expect(entry.resolveAllowedSessionTrackScopes).toBe(resolveAllowedSessionTrackScopes);
      expect(entry.coerceAuthoritativeSessionTrackScope).toBe(coerceAuthoritativeSessionTrackScope);
    }

    const leafSrc = readFileSync(resolve(HERE, '../src/contracts/sessionTrackScope.ts'), 'utf8');
    expect(leafSrc).not.toMatch(/\bfrom\s+['"]zod['"]/);
    expect(leafSrc).not.toMatch(/\bfrom\s+['"]node:/);
    expect(leafSrc).not.toMatch(/^\s*import\s/m);
  });

  it('resolves allowed session scopes and coerces Fail-Closed across profiles and showcase sandbox', () => {
    expect(resolveAllowedSessionTrackScopes('public_serialized')).toEqual(['public']);
    expect(resolveAllowedSessionTrackScopes(undefined)).toEqual(['public']);
    expect(resolveAllowedSessionTrackScopes('unknown_profile')).toEqual(['public']);
    expect(resolveAllowedSessionTrackScopes('adult_native_r18')).toEqual(['adult']);
    expect(resolveAllowedSessionTrackScopes('dual_track_hybrid')).toEqual(['public', 'adult']);

    // Showcase sandbox overrides every profile Fail-Closed to ['public']
    expect(resolveAllowedSessionTrackScopes('adult_native_r18', true)).toEqual(['public']);
    expect(resolveAllowedSessionTrackScopes('dual_track_hybrid', true)).toEqual(['public']);
    expect(coerceAuthoritativeSessionTrackScope('adult', 'adult_native_r18', true)).toBe('public');
    expect(coerceAuthoritativeSessionTrackScope('adult', 'dual_track_hybrid', true)).toBe('public');

    // Non-sandbox profile coercion
    expect(coerceAuthoritativeSessionTrackScope('adult', 'public_serialized')).toBe('public');
    expect(coerceAuthoritativeSessionTrackScope('adult', undefined)).toBe('public');
    expect(coerceAuthoritativeSessionTrackScope('public', 'adult_native_r18')).toBe('adult');
    expect(coerceAuthoritativeSessionTrackScope(undefined, 'adult_native_r18')).toBe('adult');
    expect(coerceAuthoritativeSessionTrackScope(undefined, 'dual_track_hybrid')).toBe('public');
    expect(coerceAuthoritativeSessionTrackScope('', 'dual_track_hybrid')).toBe('public');
    expect(coerceAuthoritativeSessionTrackScope('invalid', 'dual_track_hybrid')).toBe('public');
    expect(coerceAuthoritativeSessionTrackScope('public', 'dual_track_hybrid')).toBe('public');
    expect(coerceAuthoritativeSessionTrackScope('adult', 'dual_track_hybrid')).toBe('adult');
  });
});

describe('resolveEffectiveRatingTrack with sessionTrackScope Fail-Closed matrix', () => {
  it('never escalates public_serialized or unknown profiles even when sessionTrackScope is adult', () => {
    const pub = resolveEffectiveRatingTrack({
      bookDistributionProfile: 'public_serialized',
      chapterDistributionMode: 'internal_unlocked',
      sessionTrackScope: 'adult',
      inProjectContext: true,
    });
    expect(pub).toMatchObject({
      track: 'all_ages',
      allowAdult: false,
      ratingScope: 'general',
      source: 'book_profile',
    });

    const missing = resolveEffectiveRatingTrack({
      bookDistributionProfile: undefined,
      sessionTrackScope: 'adult',
      inProjectContext: true,
    });
    expect(missing).toMatchObject({
      track: 'all_ages',
      allowAdult: false,
      ratingScope: 'general',
      source: 'fail_closed',
    });
  });

  it('keeps adult_native_r18 unconditionally adult_only regardless of sessionTrackScope', () => {
    for (const scope of [undefined, 'public', 'adult'] as const) {
      const decision = resolveEffectiveRatingTrack({
        bookDistributionProfile: 'adult_native_r18',
        sessionTrackScope: scope,
        inProjectContext: true,
      });
      expect(decision).toMatchObject({
        track: 'adult_only',
        allowAdult: true,
        ratingScope: 'adult_only',
        source: 'book_profile',
      });
    }
  });

  it('enforces dual_track_hybrid session public lock even over internal_unlocked chapters, and unlocks on adult scope or unlocked chapter', () => {
    expect(effectiveRatingTrackSourceSchema.parse('session_scope')).toBe('session_scope');

    // CRITICAL: locked public session can NEVER silently escalate even if chapterDistributionMode === 'internal_unlocked'
    const lockedPublic = resolveEffectiveRatingTrack({
      bookDistributionProfile: 'dual_track_hybrid',
      chapterDistributionMode: 'internal_unlocked',
      sessionTrackScope: 'public',
      inProjectContext: true,
    });
    expect(effectiveRatingTrackDecisionSchema.parse(lockedPublic)).toMatchObject({
      track: 'dual_track_public',
      allowAdult: false,
      ratingScope: 'general',
      source: 'session_scope',
      reason: 'dual-track-session-locked-public',
    });

    // Adult session scope unlocks dual_track_adult even without chapter override
    const sessionAdult = resolveEffectiveRatingTrack({
      bookDistributionProfile: 'dual_track_hybrid',
      sessionTrackScope: 'adult',
      inProjectContext: true,
    });
    expect(effectiveRatingTrackDecisionSchema.parse(sessionAdult)).toMatchObject({
      track: 'dual_track_adult',
      allowAdult: true,
      ratingScope: 'adult_only',
      source: 'session_scope',
    });

    // Both chapter override and adult scope attributes source to chapter_override
    const bothAdult = resolveEffectiveRatingTrack({
      bookDistributionProfile: 'dual_track_hybrid',
      chapterDistributionMode: 'internal_unlocked',
      sessionTrackScope: 'adult',
      inProjectContext: true,
    });
    expect(bothAdult).toMatchObject({
      track: 'dual_track_adult',
      allowAdult: true,
      ratingScope: 'adult_only',
      source: 'chapter_override',
    });

    // Omitted session scope preserves chapter override & Fail-Closed default
    expect(
      resolveEffectiveRatingTrack({
        bookDistributionProfile: 'dual_track_hybrid',
        chapterDistributionMode: 'internal_unlocked',
      }),
    ).toMatchObject({ track: 'dual_track_adult', allowAdult: true, source: 'chapter_override' });
    expect(
      resolveEffectiveRatingTrack({
        bookDistributionProfile: 'dual_track_hybrid',
      }),
    ).toMatchObject({ track: 'dual_track_public', allowAdult: false, source: 'fail_closed' });
  });
});

describe('DeepInquiry, DeepReading, GenerateText & DesktopApi Wave 2A contracts', () => {
  it('validates requestedTrack, ratingTrack, and targetChapterId on deepInquiry & deepReading schemas', () => {
    const createOk = deepInquiryCreateInputSchema.parse({
      projectPath: '/proj/book',
      rootQuestion: '梳理第 12.5 间章动机链',
      requestedTrack: 'adult',
      targetChapterId: 'ch-0012-5',
    });
    expect(createOk.requestedTrack).toBe('adult');
    expect(createOk.targetChapterId).toBe('ch-0012-5');
    expect(
      deepInquiryCreateInputSchema.safeParse({
        projectPath: '/proj/book',
        rootQuestion: 'q',
        requestedTrack: 'invalid',
      }).success,
    ).toBe(false);

    const readStartOk = deepReadingStartInputSchema.parse({
      projectPath: '/proj/book',
      docIds: ['doc-1'],
      requestedTrack: 'public',
      targetChapterId: 'ch-0001',
    });
    expect(readStartOk.requestedTrack).toBe('public');
    expect(readStartOk.targetChapterId).toBe('ch-0001');

    const runSummary = deepInquiryRunSummarySchema.parse({
      runId: 'run-1',
      projectPath: '/proj/book',
      slug: '20261213-ch12',
      mode: 'research',
      title: '间章深研',
      rootQuestion: 'q',
      genrePreset: 'auto',
      scalePreset: 'standard',
      status: 'running',
      currentPhase: 'cards',
      dualLoopRound: 1,
      activeSistersCount: 2,
      unreadResults: 0,
      pendingAuthorDecisionCount: 0,
      tokensSettled: 0,
      unlimitedCeiling: true,
      leaseHealth: 'healthy',
      artifactDirRelPath: 'research/20261213-ch12',
      ratingTrack: 'dual_track_adult',
      targetChapterId: 'ch-0012-5',
      createdAtMs: 1,
      updatedAtMs: 2,
    });
    expect(runSummary.ratingTrack).toBe('dual_track_adult');
    expect(runSummary.targetChapterId).toBe('ch-0012-5');

    const readSummary = deepReadingSessionSummarySchema.parse({
      sessionId: 'rs-1',
      projectPath: '/proj/book',
      slug: '20261213-doc',
      title: '精读',
      docIds: ['doc-1'],
      status: 'active',
      turnCount: 1,
      artifactDirRelPath: 'reading/20261213-doc',
      ratingTrack: 'dual_track_public',
      targetChapterId: 'ch-0001',
      createdAtMs: 1,
      updatedAtMs: 2,
    });
    expect(readSummary.ratingTrack).toBe('dual_track_public');
    expect(readSummary.targetChapterId).toBe('ch-0001');
  });

  it('validates targetChapterId & tavernBypass on generateTextPayloadSchema and desktopApi/session DTO types', () => {
    const payload = generateTextPayloadSchema.parse({
      ref: { keyId: 'k1', modelId: 'm1' },
      request: { model: 'm1', messages: [{ role: 'user', content: 'hi' }] },
      targetChapterId: 'ch-0012',
      tavernBypass: true,
    });
    expect(payload.targetChapterId).toBe('ch-0012');
    expect(payload.tavernBypass).toBe(true);
    expect(
      generateTextPayloadSchema.safeParse({
        ref: { keyId: 'k1', modelId: 'm1' },
        request: { model: 'm1', messages: [{ role: 'user', content: 'hi' }] },
        targetChapterId: '',
      }).success,
    ).toBe(false);

    // Compile-time type parity assertions for DesktopApi & Session DTOs
    const createSessionInput: Parameters<ClosureDesktopApi['agent']['createAgentSession']>[0] = {
      agentName: 'leader',
      projectPath: '/proj/book',
      trackScope: 'adult' satisfies SessionTrackScope,
      boundChapterId: 'ch-0012-5',
    };
    const typedCreateInput: CreateAgentSessionInput = createSessionInput;
    const summaryDto: AgentSessionSummaryDto = {
      id: 'sess-1',
      agentName: 'leader',
      trackScope: 'public',
      boundChapterId: 'ch-0001',
    };
    const genPayload: Parameters<ClosureDesktopApi['models']['generateText']>[0] = {
      ref: { keyId: 'k1', modelId: 'm1' },
      request: { model: 'm1', messages: [{ role: 'user', content: 'hi' }] },
      targetChapterId: 'ch-0012',
      tavernBypass: true,
    } satisfies GenerateTextPayload;
    expect(typedCreateInput.trackScope).toBe('adult');
    expect(summaryDto.trackScope).toBe('public');
    expect(genPayload.tavernBypass).toBe(true);
  });
});
