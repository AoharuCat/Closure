import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import {
  assertVisualUseBindingAllowed,
  hasConservativeAdultPromptSignal,
  isAuthoritativeDualTrackHybridProject,
  scanProposalRecordForAdultPrompt,
} from '@closure/media-research/imageStudio/visualDualTrackGuard';
import { resolveGeneratedAssetRatingScope } from '@closure/media-research/imageStudio/visualPipelineExecutionHelpers';
import { getSharedVisualPipelineService } from '@closure/media-research/imageStudio/visualPipelineService';
import {
  allowWritableProjectRoot,
  revokeWritableProjectRoot,
} from '@closure/shell-core/core/pathGuard';
import { proposeVisualGenerationHandler } from '../main/ipc/toolHandlers/imageHandlers';
import { isProposalAdultOnly } from '../main/ipc/visualDirectorAuthHelpers';
import {
  assertDualTrackBranchMergeBoundary,
  buildInquiryTrackFrontmatter,
  canAuthorManageAdultInquiryRuns,
  resolveAuthoritativeInquiryTrack,
} from '@closure/creative-domains/runtime/deepInquiry/deepInquiryDualTrackGuard';
import { createInquiryRun } from '../main/runtime/deepInquiry/inquiryGraphV20';
import { loadProjectDocuments } from '../main/runtime/deepInquiry/pageIndexTools';
import { startDeepReadingSession } from '../main/runtime/deepInquiry/readingEngine';
import {
  closeAllDeepInquiryStores,
  getDeepInquiryStore,
} from '@closure/creative-domains/runtime/deepInquiry/sqliteStore';

const tempDirs: string[] = [];

function createTempProject(
  profile: 'public_serialized' | 'dual_track_hybrid' | 'adult_native_r18',
  chapterOverrides?: Record<string, { distributionMode: 'public_platform' | 'internal_unlocked' }>,
): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `closure-w2c2-${profile}-`));
  tempDirs.push(dir);
  allowWritableProjectRoot(dir);
  mkdirSync(path.join(dir, '.closure'), { recursive: true });
  mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  writeFileSync(
    path.join(dir, 'project.yaml'),
    `meta:\n  id: proj-${profile}\n  title: Test Book\n  version: 1\n`,
    'utf8',
  );
  if (chapterOverrides) {
    for (const [chId, pol] of Object.entries(chapterOverrides)) {
      writeFileSync(
        path.join(dir, 'chapters', `${chId}.md`),
        `---\nid: ${chId}\ndistributionMode: ${pol.distributionMode}\n---\n# ${chId}\n`,
        'utf8',
      );
    }
  }
  writeFileSync(
    path.join(dir, '.closure', 'writing-rules.json'),
    JSON.stringify({
      bookDistributionProfile: profile,
      ...(chapterOverrides
        ? {
            chapterOverrides: Object.fromEntries(
              Object.entries(chapterOverrides).map(([k, v]) => [k, { distributionPolicy: v }]),
            ),
          }
        : {}),
    }),
    'utf8',
  );
  return dir;
}

afterEach(() => {
  closeAllDeepInquiryStores();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    revokeWritableProjectRoot(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Wave 2C-2 Part A: Image Generation & Visual Studio R18 Guardrails (IMG-1/2/3/5)', () => {
  it('IMG-1: rejects adult_only requests & adult prompts Fail-Closed instead of laundering to general', () => {
    const pubDir = createTempProject('public_serialized');
    const dualDir = createTempProject('dual_track_hybrid', {
      'ch-1': { distributionMode: 'public_platform' },
      'ch-12.5': { distributionMode: 'internal_unlocked' },
    });
    expect(isAuthoritativeDualTrackHybridProject(pubDir)).toBe(false);
    expect(isAuthoritativeDualTrackHybridProject(dualDir)).toBe(true);

    // Explicit adult_only request on all-ages must REJECT (never launder to general!)
    const launderAttempt = resolveGeneratedAssetRatingScope({
      projectPath: pubDir,
      requestedRatingScope: 'adult_only',
    });
    expect(launderAttempt.ok).toBe(false);

    // Implicit NSFW Danbooru tag in positive prompt on dual_track_public must REJECT!
    const implicitAdult = resolveGeneratedAssetRatingScope({
      projectPath: dualDir,
      targetChapterId: 'ch-1',
      promptCheck: { compiledPrompt: '1girl, solo, nude, explicit, nipples' },
    });
    expect(implicitAdult.ok).toBe(false);

    // Clean prompt on public chapter succeeds as general
    const cleanPub = resolveGeneratedAssetRatingScope({
      projectPath: dualDir,
      targetChapterId: 'ch-1',
      promptCheck: { compiledPrompt: '1girl, school uniform, sunset rooftop, masterpiece' },
    });
    expect(cleanPub).toEqual({ ok: true, ratingScope: 'general', allowAdult: false });

    // Authorized 12.5 internal_unlocked chapter in dual_track_hybrid allows adult_only!
    const extra125 = resolveGeneratedAssetRatingScope({
      projectPath: dualDir,
      targetChapterId: 'ch-12.5',
      promptCheck: { compiledPrompt: '1girl, nsfw, explicit' },
    });
    expect(extra125).toEqual({ ok: true, ratingScope: 'adult_only', allowAdult: true });
  });

  it('IMG-2: scans positive prompt fields (compiled/itemPrompts/charCaptions/naturalLanguage/title) and excludes negativePrompt', () => {
    expect(
      scanProposalRecordForAdultPrompt({
        title: 'Normal Cover',
        compiledPrompt: '1girl, library, soft light',
        negativePrompt: 'nsfw, nude, explicit, porn, hentai',
      }),
    ).toBe(false);

    expect(
      scanProposalRecordForAdultPrompt({
        title: 'Normal',
        charCaptions: [{ char_caption: '1girl, completely nude, uncensored' }],
      }),
    ).toBe(true);

    expect(
      scanProposalRecordForAdultPrompt({
        itemPrompts: [{ compiledPrompt: '1girl, r18, explicit sex scene' }],
      }),
    ).toBe(true);

    expect(
      hasConservativeAdultPromptSignal({
        naturalLanguagePrompt: '两位角色在密室中的 R18 情色描写',
      }),
    ).toBe(true);
  });

  it('IMG-3/IMG-5: blocks adult_only assets from binding to covers, backdrops, public avatars, or public chapters', () => {
    const dualDir = createTempProject('dual_track_hybrid', {
      'ch-1': { distributionMode: 'public_platform' },
      'ch-12.5': { distributionMode: 'internal_unlocked' },
    });
    const adultDir = createTempProject('adult_native_r18');

    for (const target of [
      { kind: 'project-cover' },
      { kind: 'volume-cover', volumeId: 'v1' },
      { kind: 'atlas-backdrop', atlasId: 'a1' },
      { kind: 'character-avatar', characterId: 'char-hero' },
      { kind: 'chapter-illustration', chapterId: 'ch-1' },
    ]) {
      expect(() => assertVisualUseBindingAllowed(dualDir, 'adult_only', target)).toThrow(
        /VISUAL_ASSET_PUBLIC_SURFACE_FORBIDDEN/,
      );
    }

    // Even on adult_native_r18, project-cover cannot be overwritten by adult_only
    expect(() =>
      assertVisualUseBindingAllowed(adultDir, 'adult_only', { kind: 'project-cover' }),
    ).toThrow(/VISUAL_ASSET_PUBLIC_SURFACE_FORBIDDEN/);

    // Authorized internal_unlocked 12.5 chapter illustration IS allowed
    expect(() =>
      assertVisualUseBindingAllowed(dualDir, 'adult_only', {
        kind: 'chapter-illustration',
        chapterId: 'ch-12.5',
      }),
    ).not.toThrow();

    // General assets remain unrestricted
    expect(() =>
      assertVisualUseBindingAllowed(dualDir, 'general', { kind: 'project-cover' }),
    ).not.toThrow();
  });
});

describe('Wave 2C-2 Part B: Deep Creation & Deep Reading R18 Guardrails (DC-1/2/4/6)', () => {
  it('DC-1: rejects adult zombie-run creation on !allowAdult with ZERO SQLite rows and persists dual_track_adult cleanly', async () => {
    const pubDir = createTempProject('public_serialized');
    const dualDir = createTempProject('dual_track_hybrid', {
      'ch-1': { distributionMode: 'public_platform' },
      'ch-12.5': { distributionMode: 'internal_unlocked' },
    });

    // Public project trying requestedTrack='adult' coerces Fail-Closed to all_ages & rejects adult question
    const coercedPub = resolveAuthoritativeInquiryTrack({
      projectPath: pubDir,
      requestedTrack: 'adult',
    });
    expect(coercedPub.track).toBe('all_ages');
    expect(coercedPub.allowAdult).toBe(false);

    const rejected = await createInquiryRun({
      projectPath: pubDir,
      rootQuestion: '请设计一段 R18 情色剧情冲突',
      requestedTrack: 'adult',
    });
    expect(rejected.ok).toBe(false);
    expect(getDeepInquiryStore(pubDir).listRuns()).toHaveLength(0);

    // dual_track_hybrid on default public track rejects internal_unlocked targetChapterId before DB insert
    const rejectedDualPub = await createInquiryRun({
      projectPath: dualDir,
      rootQuestion: '普通剧情分析',
      requestedTrack: 'public',
      targetChapterId: 'ch-12.5',
    });
    expect(rejectedDualPub.ok).toBe(false);
    expect(getDeepInquiryStore(dualDir).listRuns()).toHaveLength(0);

    // Author visibility guard: default unspecified stays Fail-Closed on dual_track_hybrid, explicit adult unlocks, public_serialized stays false
    expect(canAuthorManageAdultInquiryRuns(dualDir, false)).toBe(false);
    expect(canAuthorManageAdultInquiryRuns(dualDir, false, { requestedTrack: 'adult' })).toBe(true);
    expect(canAuthorManageAdultInquiryRuns(pubDir, false, { requestedTrack: 'adult' })).toBe(false);
  });

  it('DC-2: startDeepReadingSession rejects unauthorized adult focusPrompt BEFORE SQLite insert (zero orphan rows)', async () => {
    const pubDir = createTempProject('public_serialized');
    const res = await startDeepReadingSession({
      projectPath: pubDir,
      docIds: ['mat-clean'],
      focusPrompt: '拆解其中的 <adult_only>R18 成人桥段</adult_only>',
    });
    expect(res.ok).toBe(false);
    expect(getDeepInquiryStore(pubDir).listReadingSessions()).toHaveLength(0);
  });

  it('DC-4: pageIndexTools enforces read symmetry (dual_track_adult sees adult materials, public/all_ages Fail-Closed)', () => {
    const dualDir = createTempProject('dual_track_hybrid');
    const pubDir = createTempProject('public_serialized');
    for (const dir of [dualDir, pubDir]) {
      mkdirSync(path.join(dir, 'materials', '.derived'), { recursive: true });
      writeFileSync(
        path.join(dir, 'materials', '.derived', 'clean-guide.md'),
        '# Clean Guide\nSafe lore.',
        'utf8',
      );
      writeFileSync(
        path.join(dir, 'materials', '.derived', 'adult_r18_notes.md'),
        '---\nrating_scope: adult_only\n---\n# Adult Notes\nRestricted.',
        'utf8',
      );
    }

    // Default public call on dual_track_hybrid hides adult file
    const dualPubDocs = loadProjectDocuments(dualDir);
    expect(dualPubDocs.some((d) => d.relPath.includes('adult_r18_notes'))).toBe(false);
    expect(dualPubDocs.some((d) => d.relPath.includes('clean-guide'))).toBe(true);

    // Authorized dual_track_adult call on dual_track_hybrid sees adult file symmetrically
    const dualAdultDocs = loadProjectDocuments(dualDir, {
      effectiveRatingTrack: 'dual_track_adult',
    });
    expect(dualAdultDocs.some((d) => d.relPath.includes('adult_r18_notes'))).toBe(true);

    // public_serialized ALWAYS hides adult file even if caller passes dual_track_adult!
    const pubAttempt = loadProjectDocuments(pubDir, {
      effectiveRatingTrack: 'dual_track_adult',
    });
    expect(pubAttempt.some((d) => d.relPath.includes('adult_r18_notes'))).toBe(false);
  });

  it('DC-6: dual_track_adult shadow merge blocks adult writes onto public mainline surfaces while permitting adult_only targets', () => {
    const blockedPublic = assertDualTrackBranchMergeBoundary({
      effectiveRatingTrack: 'dual_track_adult',
      mainWorkingFiles: new Map([
        ['outline_v2.md', '# Main Outline\nClean plot.'],
        ['settings/world.md', '# World\nPublic lore.'],
      ]),
      mergedFiles: new Map([
        ['outline_v2.md', '# Main Outline\n<adult_only>Explicit R18 arc</adult_only>'],
        ['settings/world.md', '# World\nPublic lore.'],
      ]),
      branchTouchedFiles: new Set(['outline_v2.md']),
      journalOps: [
        { kind: 'hindsight_retain', payload: { content: '<adult_only>R18 fact</adult_only>' } },
      ],
    });
    expect(blockedPublic.ok).toBe(false);
    if (!blockedPublic.ok) {
      expect(blockedPublic.blockedTargets).toContain('outline_v2.md');
      expect(blockedPublic.blockedTargets).toContain('journal:hindsight_retain');
    }

    const allowedAdultTarget = assertDualTrackBranchMergeBoundary({
      effectiveRatingTrack: 'dual_track_adult',
      mainWorkingFiles: new Map(),
      mergedFiles: new Map([
        [
          'chapters/ch-12.5.md',
          '---\ndistributionMode: internal_unlocked\nrating_scope: adult_only\n---\n<adult_only>Extra scene</adult_only>',
        ],
      ]),
      branchTouchedFiles: new Set(['chapters/ch-12.5.md']),
      journalOps: [
        {
          kind: 'hindsight_retain',
          ratingScope: 'adult_only',
          payload: { content: '<adult_only>R18 memory</adult_only>', tags: ['adult_only'] },
        },
      ],
    });
    expect(allowedAdultTarget.ok).toBe(true);

    const fm = buildInquiryTrackFrontmatter({
      effectiveRatingTrack: 'dual_track_adult',
      targetChapterId: 'ch-12.5',
    });
    expect(fm).toContain('effectiveRatingTrack: dual_track_adult');
    expect(fm).toContain('targetChapterId: "ch-12.5"');
  });

  it('IMG-6 / Verifier #3: proposeVisualGenerationHandler enforces sessionTrackScope on both session & target resolution', async () => {
    const dualDir = createTempProject('dual_track_hybrid', {
      'ch-001': { distributionMode: 'public_platform' },
      'ch-12.5': { distributionMode: 'internal_unlocked' },
    });
    const pubDir = createTempProject('public_serialized');

    const writeSessionMeta = (
      dir: string,
      sessionId: string,
      trackScope: 'public' | 'adult',
    ): void => {
      const sDir = path.join(dir, WORKSPACE_DIRECTORY_NAME, 'sessions');
      mkdirSync(sDir, { recursive: true });
      writeFileSync(
        path.join(sDir, `${sessionId}.meta.json`),
        JSON.stringify({ id: sessionId, trackScope }),
        'utf8',
      );
    };

    writeSessionMeta(dualDir, 'sess-locked-pub', 'public');
    writeSessionMeta(dualDir, 'sess-explicit-adult', 'adult');
    writeSessionMeta(pubDir, 'sess-pub-book-adult', 'adult');

    const abort = new AbortController().signal;
    const adultParams = {
      projectId: 'proj-dual_track_hybrid',
      engine: 'novelai_v5_full' as const,
      operationKind: 'generate' as const,
      title: '12.5 番外插图',
      prompt: '1girl, nude, nsfw, bedroom, dramatic lighting',
      ratingScope: 'adult_only' as const,
    };

    // (a) Locked 'public' session with readContext pointing to internal_unlocked chapter MUST be blocked!
    await expect(
      proposeVisualGenerationHandler({
        projectDir: dualDir,
        sessionId: 'sess-locked-pub',
        readContext: { target: { chapterId: 'ch-12.5' } } as never,
        abort,
        params: { ...adultParams, chapterId: 'ch-12.5' },
      }),
    ).rejects.toThrow(/VISUAL_PIPELINE_ADULT_RAIL_FORBIDDEN/);

    // (b) Explicit 'adult' session on dual_track_hybrid with NO readContext and NO targetChapterId MUST succeed!
    const okRes = await proposeVisualGenerationHandler({
      projectDir: dualDir,
      sessionId: 'sess-explicit-adult',
      abort,
      params: adultParams,
    });
    expect(okRes.metadata?.ok).toBe(true);
    const createdProposal = okRes.metadata?.proposal as Parameters<typeof isProposalAdultOnly>[1];
    expect(createdProposal?.proposalId).toBeTruthy();
    expect(isProposalAdultOnly(getSharedVisualPipelineService(), createdProposal)).toBe(true);

    // (c) Explicit 'adult' session targeting a public_platform chapter clamps down and blocks adult proposal!
    await expect(
      proposeVisualGenerationHandler({
        projectDir: dualDir,
        sessionId: 'sess-explicit-adult',
        abort,
        params: { ...adultParams, chapterId: 'ch-001' },
      }),
    ).rejects.toThrow(/VISUAL_PIPELINE_ADULT_RAIL_FORBIDDEN/);

    // (d) public_serialized remains strictly Fail-Closed even if session meta claims trackScope: 'adult'!
    await expect(
      proposeVisualGenerationHandler({
        projectDir: pubDir,
        sessionId: 'sess-pub-book-adult',
        abort,
        params: { ...adultParams, projectId: 'proj-public_serialized' },
      }),
    ).rejects.toThrow(/VISUAL_PIPELINE_ADULT_RAIL_FORBIDDEN/);
  });
});
