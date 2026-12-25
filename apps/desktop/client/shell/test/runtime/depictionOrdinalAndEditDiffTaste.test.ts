import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CHAPTER_WORK_MODES,
  nativeReadContextSchema,
  type AssetCard,
  type AuthorObsessionItem,
} from '@closure/shared-contracts';
import { closeAllDbs, openManagedSqliteDatabase } from '@closure/storage-engine/db';
import { openProjectSqliteDatabase } from '@closure/storage-engine/db/projectDatabase';
import { upsertMacroReview } from '@closure/storage-engine/db/macroReviewRepository';
import {
  closeAllHindsightDbs,
  openProjectHindsightDb,
} from '@closure/storage-engine/runtime/hindsight';
import { subscribeToolEventsInternal, type ToolEvent } from '@closure/shell-core/core/toolNotify';
import type { ResolvedSecurityScope } from '@closure/shell-core/security/securityAndScopeMiddleware';
import { registerDepictionExposurePort } from '@closure/desktop-agent';
import type { RunSnapshot } from '../../../../agent/src/contracts/run';
import { resolveChapterAuthorialContextForRun } from '../../../../agent/src/nodes/briefAuthorialInjector';
import {
  postProcessReviewWithAuthorialAdjudication,
  prepareAuthorialReviewArtifacts,
} from '../../../../agent/src/nodes/authorialReviewAdjudication';
import { computeRecentIndulgenceMetrics } from '../../../../agent/src/nodes/depictionDeltaView';
import { createDepictionExposurePortImpl } from '../../main/runtime/depictionExposurePortImpl';
import {
  deriveStableEditDiffPatternKey,
  recordStyleDiffOp,
  reviewStyleSampleOp,
} from '../../main/runtime/cocreationKernelLedgerService';
import { enrichChaptersWithAuthorialSignals } from '../../main/runtime/macroReviewSignalsLoader';
import { getVolumeRetrospectiveFromMacroDb } from '../../main/foreshadow/volumeRetrospectiveEngine';

let sqliteUsable = true;
try {
  const probe = openManagedSqliteDatabase(':memory:', { trackForShutdown: false });
  probe.close();
} catch {
  sqliteUsable = false;
}

function makeSecurityScope(projectDir: string): ResolvedSecurityScope {
  return {
    operationName: 'test',
    operationKind: 'write',
    projectDir,
    sessionMode: 'execution',
    ratingTrack: {
      track: 'all_ages',
      allowAdult: false,
      ratingScope: 'general',
      reason: 'test',
    },
  } as unknown as ResolvedSecurityScope;
}

function makeReadContext(input: {
  projectPath: string;
  pov: 'author' | 'reader';
  targetEpisodeId: string;
  targetChapterId: string;
  targetOrdinal: number;
  horizonTargetOrdinal: number;
}) {
  return nativeReadContextSchema.parse({
    version: 1,
    projectPath: input.projectPath,
    sessionId: 'sess-w4-r2',
    workId: '00099',
    originalRequestId: 'req-w4-r2',
    target: {
      episodeId: input.targetEpisodeId,
      chapterId: input.targetChapterId,
      targetOrdinal: input.targetOrdinal,
    },
    presentationOrder: {
      orderedEpisodeIds: Array.from(
        { length: 22 },
        (_, i) => `ep-${String(i + 1).padStart(2, '0')}`,
      ),
      witnessSha256: 'a'.repeat(64),
    },
    h: {
      kind: 'chapter-bounded',
      targetOrdinal: input.horizonTargetOrdinal,
      includeTargetPreEdit: input.pov === 'author',
    },
    t: { kind: 'unknown', reason: 'author-story-time-unspecified' },
    pov: { kind: input.pov },
    provenance: { source: 'manual-chapter', manualActionId: 'act-w4-r2' },
    contextSha256: 'b'.repeat(64),
  });
}

function makeRun(projectPath: string, artifacts: Record<string, unknown>): RunSnapshot {
  return {
    runId: 'run-w4-r2',
    status: 'running',
    currentNodeId: null,
    projectPath,
    completedNodes: [],
    pendingNodes: [],
    artifacts,
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
  };
}

describe.skipIf(!sqliteUsable)('Wave 4 R2 cross-layer regressions (P0-5, P1-4#2, P2)', () => {
  let tmpRoot: string;
  let projectDir: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'closure-w4-r2-'));
    projectDir = path.join(tmpRoot, 'novel-099');
    mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
    const chapterYaml = Array.from({ length: 22 }, (_, i) => {
      const n = String(i + 1).padStart(2, '0');
      return `    - id: ch-${n}\n      title: "第${i + 1}章"\n      sort_order: ${i}`;
    }).join('\n');
    writeFileSync(
      path.join(projectDir, 'project.yaml'),
      [
        'meta:',
        '  id: "00099"',
        '  name: "Wave4 R2 Regression"',
        '  type: novel',
        '  version: 1',
        '  created_at: "2026-01-01T00:00:00.000Z"',
        '  updated_at: "2026-01-01T00:00:00.000Z"',
        'novel:',
        '  chapters:',
        chapterYaml,
        'storyboard: {}',
        'creative_brief:',
        '  rawRequirement: "Test"',
        '  author_taste_profile:',
        '    writingOrientation: living_human_default',
        '    originDrive: "冷峻反差"',
        '    obsessions:',
        '      - id: obs-coat',
        '        kind: sensory_object_gaze',
        '        title: "雨夜黑大衣"',
        '        motive: "偏爱质感"',
        '        cadence: opportunistic_treat',
        '        confidence: author_confirmed',
        '        ratingScope: general',
        '        anchorKeywords: ["黑色大衣"]',
        'asset_cards:',
        '  - id: char-lin',
        '    type: character',
        '    name: 林砚',
        '    appearance:',
        '      visualSignature: 黑色大衣',
        '',
      ].join('\n'),
      'utf8',
    );
  });

  afterEach(() => {
    registerDepictionExposurePort(null);
    closeAllHindsightDbs();
    closeAllDbs();
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('P0-5: aligns 1-based ordinals across repo/port/write/review for Ch22 (0-based 21), preserves Ch5 chapter-bounded horizon, and rejects missing refOrd', async () => {
    expect(computeRecentIndulgenceMetrics([20, 21], undefined)).toEqual({
      hitCount: 0,
      maxStreak: 0,
    });
    expect(computeRecentIndulgenceMetrics([20, 21], 0)).toEqual({ hitCount: 0, maxStreak: 0 });
    expect(computeRecentIndulgenceMetrics([20, 21], -2)).toEqual({ hitCount: 0, maxStreak: 0 });
    expect(computeRecentIndulgenceMetrics([20, 21], 22)).toEqual({ hitCount: 2, maxStreak: 2 });

    const port = createDepictionExposurePortImpl();
    registerDepictionExposurePort(port);

    await port.recordChapterExposures?.({
      projectDir,
      chapterId: 'ch-05',
      content: '林砚穿着黑色大衣站在渡口石阶上。',
      ratingScope: 'general',
    });
    await port.recordChapterExposures?.({
      projectDir,
      chapterId: 'ch-20',
      content: '林砚穿着黑色大衣穿过雨幕。',
      ratingScope: 'general',
    });
    await port.recordChapterExposures?.({
      projectDir,
      chapterId: 'ch-21',
      content: '林砚的黑色大衣衣角沾着雪水。',
      ratingScope: 'general',
    });

    const obs: AuthorObsessionItem = {
      id: 'obs-coat',
      kind: 'sensory_object_gaze',
      title: '雨夜黑大衣',
      motive: '偏爱质感',
      cadence: 'opportunistic_treat',
      confidence: 'author_confirmed',
      ratingScope: 'general',
      anchorKeywords: ['黑色大衣'],
    };
    const heroCard = {
      id: 'char-lin',
      type: 'character',
      name: '林砚',
      appearance: { visualSignature: '黑色大衣' },
    } as unknown as AssetCard;
    const creativeBrief = {
      author_taste_profile: {
        writingOrientation: 'living_human_default',
        bridgePreference: 'balanced',
        originDrive: '冷峻反差',
        obsessions: [obs],
        structuredTaboos: [],
      },
    };

    // 1) Write-side Ch22 (0-based ep.index = 21) detects Ch20 & Ch21 hits [20, 21] -> hitCount=2
    const writeRun = makeRun(projectDir, {});
    const writeCtx = await resolveChapterAuthorialContextForRun({
      run: writeRun,
      creativeBrief,
      episode: { id: 'ep-22', index: 21 },
      chapterId: 'ch-22',
      chapterOrdinal: 21,
      onStageEntities: [heroCard],
      allowAdult: false,
      povKind: 'author',
    });
    expect(writeCtx.deltaView?.indulgenceHints).toHaveLength(1);
    expect(writeCtx.deltaView?.indulgenceHints[0]?.recentHitCount).toBe(2);

    // 2) Review-side Ch22 (0-based ep.index = 21) detects Ch20 & Ch21 streak=2
    const reviewRun = makeRun(projectDir, {
      chapter_brief_input: { chapterId: 'ch-22', episodeId: 'ep-22' },
      episode_outlines: [{ id: 'ep-22', index: 21 }],
      creative_brief: creativeBrief,
      asset_cards: [heroCard],
      read_context: makeReadContext({
        projectPath: projectDir,
        pov: 'author',
        targetEpisodeId: 'ep-22',
        targetChapterId: 'ch-22',
        targetOrdinal: 21,
        horizonTargetOrdinal: 21,
      }),
    });
    const prep22 = await prepareAuthorialReviewArtifacts({
      run: reviewRun,
      draftText: '林砚推开木门走进廊下。',
      allowAdult: false,
    });
    expect(prep22.referenceOrdinal).toBe(22);
    expect(prep22.indulgenceRecentHits['obs-coat']).toEqual([5, 20, 21]);
    const merged22 = postProcessReviewWithAuthorialAdjudication({
      run: reviewRun,
      review: { verdict: 'pass', summary: 'ok', dimensions: [], reasons: [] },
      auditorResult: null,
      allowAdult: false,
      ...prep22,
    });
    expect(merged22.reasons.some((r) => r.includes('连续 2 章高频出现'))).toBe(true);

    // 3) chapter-bounded Reader POV at Ch5 (0-based targetOrdinal = 4 -> 1-based horizon 5) MUST NOT truncate Ch5!
    const readerRun = makeRun(projectDir, {
      chapter_brief_input: { chapterId: 'ch-06', episodeId: 'ep-06' },
      episode_outlines: [{ id: 'ep-06', index: 5 }],
      creative_brief: creativeBrief,
      asset_cards: [heroCard],
      read_context: makeReadContext({
        projectPath: projectDir,
        pov: 'reader',
        targetEpisodeId: 'ep-06',
        targetChapterId: 'ch-06',
        targetOrdinal: 5,
        horizonTargetOrdinal: 4,
      }),
    });
    const prepReader = await prepareAuthorialReviewArtifacts({
      run: readerRun,
      draftText: '林砚走下渡口台阶。',
      allowAdult: false,
    });
    expect(prepReader.exposureEntries.some((e) => e.lastChapterId === 'ch-05')).toBe(true);
    expect(prepReader.exposureEntries.some((e) => e.lastChapterId === 'ch-20')).toBe(false);
    expect(prepReader.indulgenceRecentHits).toEqual({});
  });

  it('P1-4#2: wires stable cross-chapter patternKey through recordStyleDiffOp -> ready_to_suggest Hindsight candidate + notifyUI -> reject tombstone suppression', async () => {
    const scope = makeSecurityScope(projectDir);
    const events: ToolEvent[] = [];
    const unsubscribe = subscribeToolEventsInternal((ev) => events.push(ev));
    try {
      // 0) Tiny edit stays below_edit_threshold
      const tiny = await recordStyleDiffOp(
        {
          projectPath: projectDir,
          sourceChapterId: 'ch-01',
          chapterTitle: '第一章',
          beforeText: '他推开了门走进来。',
          afterText: '他推开门走了进来。',
        },
        scope,
      );
      expect(tiny.tasteSuggestion?.status).toBe('below_edit_threshold');

      // 1) First substantial tightening edit in ch-01 -> accumulating (below repeat threshold 2)
      const first = await recordStyleDiffOp(
        {
          projectPath: projectDir,
          sourceChapterId: 'ch-01',
          chapterTitle: '第一章',
          beforeText:
            '他不由自主地感到一阵莫名的心悸，空气仿佛瞬间凝固了一般，他的眼中闪过一丝不易察觉的冷意，嘴角微微上扬。整间屋子安静得可怕，仿佛连时间都在这一刻彻底停止了流动，每个人心里都沉甸甸地压着一块大石头。',
          afterText: '他盯着杯沿，指节发白。「说吧。」',
          authorNote: '砍掉网文套话',
        },
        scope,
      );
      expect(first.recorded).toBe(true);
      expect(first.tasteSuggestion?.status).toBe('accumulating');
      expect(first.tasteSuggestion?.occurrences).toBe(1);
      expect(first.tasteSuggestion?.persistedCandidate).toBeUndefined();

      // 2) Second substantial similar edit in DIFFERENT chapter ch-02 -> same stable patternKey -> ready_to_suggest + persisted pending candidate + hindsight:changed
      const second = await recordStyleDiffOp(
        {
          projectPath: projectDir,
          sourceChapterId: 'ch-02',
          chapterTitle: '第二章',
          beforeText:
            '她忍不住在心里反复权衡着所有得失，内心掀起了惊涛骇浪般的波澜，神情顿时变得无比凝重而复杂。码头上的风刮得人睁不开眼，仿佛有一只看不见的巨手正将所有人的命运推向无法回头的深渊。',
          afterText: '铁链撞在船舷上。她扣紧风衣领口，没回头。',
          authorNote: '删冗长心理总结',
        },
        scope,
      );
      expect(second.recorded).toBe(true);
      expect(second.pair?.id).not.toBe(first.pair?.id);
      expect(deriveStableEditDiffPatternKey(second.pair!)).toBe(
        deriveStableEditDiffPatternKey(first.pair!),
      );
      expect(second.tasteSuggestion?.status).toBe('ready_to_suggest');
      expect(second.tasteSuggestion?.occurrences).toBe(2);
      expect(second.tasteSuggestion?.persistedCandidate).toBe(true);
      expect(second.tasteSuggestion?.unitId).toBeTruthy();
      expect(events.some((e) => e.type === 'hindsight:changed')).toBe(true);

      const hsDb = openProjectHindsightDb(projectDir);
      const unitRow = hsDb
        .prepare(
          'SELECT source, domain, status, evidence_ids_json FROM hs_memory_units WHERE unit_id = ?',
        )
        .get(second.tasteSuggestion!.unitId) as {
        source: string;
        domain: string;
        status: string;
        evidence_ids_json: string;
      };
      expect(unitRow.source).toBe('author_edit_diff');
      expect(unitRow.domain).toBe('author_taste');
      expect(unitRow.status).toBe('active');
      expect(unitRow.evidence_ids_json).toContain('pending_confirm:author_edit_diff');
      const dirCount = hsDb.prepare('SELECT COUNT(*) AS n FROM hs_directives').get() as {
        n: number;
      };
      expect(dirCount.n).toBe(0);

      // 3) Rejecting sample writes tombstone for the same stable patternKey & suppresses 3rd edit
      await reviewStyleSampleOp(
        { projectPath: projectDir, id: second.pair!.id, action: 'reject' },
        scope,
      );
      const third = await recordStyleDiffOp(
        {
          projectPath: projectDir,
          sourceChapterId: 'ch-03',
          chapterTitle: '第三章',
          beforeText:
            '周围的气氛一下子压抑到了极点，所有人都下意识地屏住了呼吸，生怕发出一丁点声响打破这令人窒息的沉默。他心中闪过无数念头，仿佛整个世界都在这一瞬失去了色彩与温度。',
          afterText: '灯芯噼啪一响。他把账册推过桌面。',
          authorNote: '继续去水词',
        },
        scope,
      );
      expect(third.tasteSuggestion?.status).toBe('suppressed_retracted');
      expect(third.tasteSuggestion?.persistedCandidate).toBeUndefined();
      const activeCount = hsDb
        .prepare(
          "SELECT COUNT(*) AS n FROM hs_memory_units WHERE source = 'author_edit_diff' AND status = 'active'",
        )
        .get() as { n: number };
      expect(activeCount.n).toBe(0);
    } finally {
      unsubscribe();
    }
  });

  it('P2: macroReviewSignalsLoader validates CHAPTER_WORK_MODES and volumeRetrospectiveEngine overwrites stale highlights/mandates', () => {
    const doc = {
      novel: {
        chapters: [
          ...CHAPTER_WORK_MODES.map((m, idx) => ({ id: `ch-valid-${idx}`, workMode: m })),
          { id: 'ch-bad-1', workMode: 'craft_story' },
          { id: 'ch-bad-2', workMode: 'hybrid' },
        ],
      },
    };
    const enriched = enrichChaptersWithAuthorialSignals(
      [
        ...CHAPTER_WORK_MODES.map((_, idx) => ({
          chapterId: `ch-valid-${idx}`,
          order: idx + 1,
          title: `V${idx}`,
          text: '正文',
        })),
        { chapterId: 'ch-bad-1', order: 6, title: 'B1', text: '正文' },
        { chapterId: 'ch-bad-2', order: 7, title: 'B2', text: '正文' },
      ],
      doc,
      false,
    );
    expect(enriched.slice(0, CHAPTER_WORK_MODES.length).map((c) => c.workMode)).toEqual([
      ...CHAPTER_WORK_MODES,
    ]);
    expect(enriched[CHAPTER_WORK_MODES.length]?.workMode).toBeUndefined();
    expect(enriched[CHAPTER_WORK_MODES.length + 1]?.workMode).toBeUndefined();

    const db = openProjectSqliteDatabase(projectDir);
    upsertMacroReview(db, {
      projectId: '00099',
      scopeLevel: 'volume',
      targetId: 'vol-1',
      milestoneIncluded: false,
      startChapterOrder: 1,
      endChapterOrder: 10,
      chapterSetSha256: 'sha-vol-1',
      ratingScope: 'general',
      status: 'completed',
      stale: false,
      layer1Json: JSON.stringify({ volumeIndex: 1, chapterCount: 10 }),
      handoffReadonlyFactsJson: JSON.stringify([
        {
          id: 'volume_retrospective_handoff',
          code: 'volume_retrospective_handoff',
          chapterIds: [],
          params: {},
          summary:
            '[volume_retrospective_handoff volume="vol-1" index=1 chapters=1-10]\n[author_highlights]\n- 旧版残留高亮\n[next_volume_mandates]\n- 旧版残留要求',
        },
      ]),
      authorHighlightsJson: JSON.stringify(['新版权威高亮']),
      approvedMandatesJson: JSON.stringify(['新版权威要求']),
    });
    const retro = getVolumeRetrospectiveFromMacroDb(db, {
      projectIds: ['00099'],
      volumeId: 'vol-1',
      allowAdult: false,
    });
    expect(retro?.handoffPrompt).toContain('新版权威高亮');
    expect(retro?.handoffPrompt).not.toContain('旧版残留高亮');
    expect(retro?.handoffPrompt).toContain('新版权威要求');
    expect(retro?.handoffPrompt).not.toContain('旧版残留要求');
  });
});
