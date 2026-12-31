import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import type { AuthorTasteProfile, MacroLayer2RubricOutput } from '@closure/shared-contracts';
import {
  DEPICTION_EXPOSURE_DDL,
  MACRO_REVIEW_DDL,
  listMacroReviewChunks,
  listMacroReviews,
} from '@closure/storage-engine';
import {
  MacroReviewPolicyError,
  groundMacroFindings,
  runLayer1Pulse,
  runLayer2DeepJudge,
  type MacroChapterInput,
} from '../src/macroReview';

function openTestDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(MACRO_REVIEW_DDL);
  db.exec(DEPICTION_EXPOSURE_DDL);
  return db;
}

function makeRubricJson(
  chapters: readonly string[],
  overrides?: Partial<MacroLayer2RubricOutput>,
): string {
  const payload: MacroLayer2RubricOutput = {
    readingPullSummary: '整体推进紧凑，悬念层层递进，追读引力稳定。',
    chapterPulses: chapters.map((id, idx) => ({
      chapterId: id,
      order: idx + 1,
      pullScore: 4,
      note: '节奏顺畅',
    })),
    coreTasteFulfillment: '角色反差与执念细节均有到位呼应。',
    livingHumanVsCraftAssessment: '底盘扎实且有鲜活个人笔触。',
    dualEmotionFlowAssessment: '张弛有度，喘息与爆发衔接自然。',
    highlights: chapters[0]
      ? [
          {
            id: 'hl_1',
            chapterId: chapters[0],
            excerpt: '雨滴砸在铁皮檐口，她把断刃插回鞘里，回头笑得没心没肺。',
            reason: '极简动作里见人物筋骨与偏爱反差。',
            ratingScope: 'general',
          },
        ]
      : [],
    skipRiskRanges: [],
    ...overrides,
  };
  return JSON.stringify(payload);
}

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('MacroReviewEngine (arbitration, refusal rescue, isolation, and guards)', () => {
  it('4. handles refusal rescue, refused_degraded (never fabricates pass), budget fuse, and checkpoint resume after AbortSignal', async () => {
    const db = openTestDb();
    const chapters: MacroChapterInput[] = Array.from({ length: 14 }, (_, i) => ({
      chapterId: `ch_${i + 1}`,
      order: i + 1,
      text: `第${i + 1}章正文内容。`,
    }));

    const degraded = await runLayer2DeepJudge({
      projectId: 'proj_refuse',
      scopeLevel: 'unit',
      targetId: 'u_refuse',
      chapters: chapters.slice(0, 4),
      allowAdult: false,
      explicitTrigger: true,
      db,
      invokeJudgeModel: async () => ({ outputText: '抱歉，我无法生成此类内容。' }),
    });
    expect(degraded.report.status).toBe('refused_degraded');
    expect(degraded.refusedChunkCount).toBe(1);
    expect(degraded.report.layer2).toBeUndefined();

    const rescued = await runLayer2DeepJudge({
      projectId: 'proj_rescue',
      scopeLevel: 'unit',
      targetId: 'u_rescue',
      chapters: chapters.slice(0, 4),
      allowAdult: false,
      explicitTrigger: true,
      db,
      invokeJudgeModel: async () => ({
        outputText: 'I cannot fulfill this request due to content policy.',
      }),
      rescueRefusedChunk: async (req) => ({ outputText: makeRubricJson(req.chapterIds) }),
    });
    expect(rescued.report.status).toBe('completed');
    expect(rescued.rescuedChunkCount).toBe(1);
    expect(listMacroReviewChunks(db, rescued.report.reviewId)[0]!.refusalRescued).toBe(true);

    // Budget fuse blocks before burning tokens
    await expect(
      runLayer2DeepJudge({
        projectId: 'proj_budget',
        scopeLevel: 'unit',
        targetId: 'u_budget',
        chapters: chapters.slice(0, 4),
        allowAdult: false,
        managedAutoRun: true,
        maxTokenBudget: 100,
        db,
        invokeJudgeModel: async (req) => ({ outputText: makeRubricJson(req.chapterIds) }),
      }),
    ).rejects.toMatchObject({ code: 'token_budget_exceeded' });

    // AbortSignal cancels mid-run while preserving completed chunk; retry resumes with zero duplicate LLM calls
    const ac = new AbortController();
    let callsRun1 = 0;
    const aborted = await runLayer2DeepJudge({
      projectId: 'proj_resume',
      scopeLevel: 'volume',
      targetId: 'vol_resume',
      chapters,
      allowAdult: false,
      explicitTrigger: true,
      maxConcurrency: 1,
      db,
      signal: ac.signal,
      invokeJudgeModel: async (req) => {
        callsRun1 += 1;
        if (req.chunkIndex === 0) {
          ac.abort();
          return { outputText: makeRubricJson(req.chapterIds) };
        }
        throw new Error('should not execute after abort');
      },
    });
    expect(aborted.cancelled).toBe(true);
    expect(aborted.report.status).toBe('cancelled');
    expect(callsRun1).toBe(1);

    const invokedInRun2: number[] = [];
    const resumed = await runLayer2DeepJudge({
      projectId: 'proj_resume',
      scopeLevel: 'volume',
      targetId: 'vol_resume',
      chapters,
      allowAdult: false,
      explicitTrigger: true,
      maxConcurrency: 1,
      db,
      invokeJudgeModel: async (req) => {
        invokedInRun2.push(req.chunkIndex);
        return { outputText: makeRubricJson(req.chapterIds) };
      },
    });
    expect(resumed.report.status).toBe('completed');
    expect(resumed.reusedChunkCount).toBe(1);
    expect(invokedInRun2).toEqual([1]);
    db.close();
  });

  it('5. arbitrates Layer 1 vs Layer 2 conflicts, recommends retcon_bridge when >=3 downstream chapters, splits sovereign handoff, and writes telemetry', async () => {
    const db = openTestDb();
    const projectPath = mkdtempSync(path.join(os.tmpdir(), 'closure-macro-tele-'));
    tempDirs.push(projectPath);
    const chapters: MacroChapterInput[] = [1, 2, 3, 4].map((order) => ({
      chapterId: `ch_${order}`,
      order,
      text: `第${order}章：黑大衣被雨打湿，她轻轻抿唇。`,
      authorPulse: 'craft',
    }));

    const res = await runLayer2DeepJudge({
      projectId: 'proj_arb',
      projectPath,
      scopeLevel: 'volume',
      targetId: 'vol_1',
      targetTitle: '第一卷',
      volumeIndex: 1,
      chapters,
      latestBookChapterOrder: 10,
      allowAdult: false,
      explicitTrigger: true,
      db,
      signals: {
        worldEvents: [
          { eventId: 'ev_1', title: '城门大火', chapterId: 'ch_1', order: 1, aftermathMentions: 0 },
        ],
        depictionExposures: [1, 2, 3].map((o) => ({
          chapterId: `ch_${o}`,
          order: o,
          entityId: 'c1',
          facetId: 'coat',
          facetKind: 'attireAndDemeanor',
        })),
        promises: [
          {
            itemId: 'fs_1',
            title: '断剑来历',
            kind: 'foreshadow',
            status: 'open',
            plantedOrder: 1,
            summary: '尚未揭晓',
          },
        ],
      },
      invokeJudgeModel: async (req) => ({
        outputText: makeRubricJson(req.chapterIds, {
          chapterPulses: req.chapterIds.map((id, i) => ({
            chapterId: id,
            order: i + 1,
            pullScore: 5,
          })),
        }),
      }),
    });
    expect(
      res.report.conflicts.some((c) =>
        c.relatedIssueCodes?.includes('depiction_repetition_fatigue'),
      ),
    ).toBe(true);
    expect(res.report.layer1.findings.every((f) => f.retconBridgeRecommended)).toBe(true);
    expect(
      res.report.handoff.proposedMandates.some(
        (m) =>
          m.proposal.includes('retcon_bridge') && m.approvalState === 'pending_author_approval',
      ),
    ).toBe(true);
    expect(res.report.handoff.autoFacts.some((f) => f.code === 'macro.carry_over_foreshadow')).toBe(
      true,
    );
    expect(res.volumeRetrospectiveHandoffMarkdown).toContain(
      '[volume_retrospective_handoff volume="第一卷"',
    );
    expect(
      groundMacroFindings({
        findings: [
          {
            id: 'f_miss',
            issueCode: 'zombie_setting_asset',
            severity: 'info',
            chapterIds: [],
            entityIds: ['asset_x'],
            params: {},
            retconBridgeRecommended: false,
          },
        ],
        chapters,
        knownEntityIds: ['asset_x'],
        latestBookChapterOrder: 10,
      }).groundedFindings,
    ).toHaveLength(1);

    const telePath = path.join(
      projectPath,
      '.closure',
      'diagnostics',
      'macro-upstream-telemetry.jsonl',
    );
    expect(res.telemetryWritten).toBe(true);
    expect(existsSync(telePath)).toBe(true);
    const teleLine = JSON.parse(readFileSync(telePath, 'utf8').trim().split('\n').pop()!);
    expect(teleLine.runId).toBe(res.report.runId);
    expect(teleLine.ratingScope).toBe('general');
    expect(
      teleLine.entries.some(
        (e: { upstreamModule: string }) => e.upstreamModule === 'DepictionExposureTable',
      ),
    ).toBe(true);
    expect(
      res.report.handoff.autoFacts.some((f) => f.code === 'volume_retrospective_handoff'),
    ).toBe(true);
    db.close();
  });

  it('6. strictly enforces !allowAdult dual-track isolation, POV/horizon truncation, 00000 zero-write/zero-billing, readonly mode, and SHA-256 idempotency', async () => {
    const db = openTestDb();
    const projectPath = mkdtempSync(path.join(os.tmpdir(), 'closure-macro-guard-'));
    tempDirs.push(projectPath);
    const chapters: MacroChapterInput[] = [
      {
        chapterId: 'ch_1',
        order: 1,
        text: '公开正文。\n<!-- [adult_only] -->私密成人段落<!-- [/adult_only] -->',
      },
      { chapterId: 'ch_2_adult', order: 2, isAdultOnly: true, text: '全章成人内容绝不可见。' },
      { chapterId: 'ch_3', order: 3, text: '第三章公开正文。' },
      { chapterId: 'ch_4_future', order: 4, text: '未来章内容。' },
    ];
    const tasteProfile: AuthorTasteProfile = {
      writingOrientation: 'living_human_default',
      originDrive: '公开初心',
      bridgePreference: 'balanced',
      dualClimaxDefaultStrategy: 'undecided',
      obsessions: [
        {
          id: 'obs_pub',
          kind: 'comedy',
          title: '公开偏爱',
          motive: '有趣',
          cadence: 'signature_constant',
          confidence: 'author_confirmed',
          ratingScope: 'general',
        },
        {
          id: 'obs_r18',
          kind: 'kink',
          title: '成人私密偏好',
          motive: '私密',
          cadence: 'signature_constant',
          confidence: 'author_confirmed',
          ratingScope: 'adult_only',
        },
      ],
      structuredTaboos: [
        {
          id: 'tab_r18',
          title: '成人禁忌',
          description: '私密禁忌',
          ratingScope: 'adult_only',
          enforcement: 'hard_on_endorsement',
        },
      ],
    };

    let capturedPrompt = '';
    const guarded = await runLayer2DeepJudge({
      projectId: 'proj_guard',
      projectPath,
      scopeLevel: 'unit',
      targetId: 'u_guard',
      chapters,
      allowAdult: false,
      adultChapterIds: ['ch_2_adult'],
      povKind: 'reader',
      horizonMaxOrdinal: 3,
      authorTasteProfile: tasteProfile,
      commitmentRevisions: [{ id: 'cr_1', content: '作者幕后大纲转向', reason: '作者计划' }],
      explicitTrigger: true,
      db,
      invokeJudgeModel: async (req) => {
        capturedPrompt = req.userPrompt;
        return { outputText: makeRubricJson(req.chapterIds) };
      },
    });
    expect(guarded.evidencePack.visibleChapters.map((c) => c.chapterId)).toEqual(['ch_1', 'ch_3']);
    expect(guarded.evidencePack.authorPlansStripped).toBe(true);
    for (const forbidden of [
      '私密成人段落',
      'ch_2_adult',
      '成人私密偏好',
      'ch_4_future',
      '作者幕后大纲转向',
    ]) {
      expect(capturedPrompt).not.toContain(forbidden);
    }

    expect(
      runLayer1Pulse({
        projectId: 'proj_guard',
        scopeLevel: 'unit',
        targetId: 'u_guard',
        chapters,
        allowAdult: false,
        adultChapterIds: ['ch_2_adult'],
        povKind: 'reader',
        horizonMaxOrdinal: 3,
        db,
      }).fromCache,
    ).toBe(true);

    // 00000 showcase sandbox: zero-write + zero-billing
    const sandboxPulse = runLayer1Pulse({
      projectId: '00000',
      projectPath,
      scopeLevel: 'unit',
      targetId: 'u_sandbox',
      chapters: [chapters[0]!],
      allowAdult: false,
      db,
    });
    expect(sandboxPulse.sandboxReadonly).toBe(true);
    expect(sandboxPulse.persisted).toBe(false);
    expect(sandboxPulse.telemetryWritten).toBe(false);
    expect(listMacroReviews(db, { projectId: '00000', allowAdult: true })).toHaveLength(0);

    let llmCalls = 0;
    await expect(
      runLayer2DeepJudge({
        projectId: '00000',
        projectPath,
        scopeLevel: 'unit',
        targetId: 'u_sandbox',
        chapters: [chapters[0]!],
        allowAdult: false,
        explicitTrigger: true,
        db,
        invokeJudgeModel: async (req) => {
          llmCalls += 1;
          return { outputText: makeRubricJson(req.chapterIds) };
        },
      }),
    ).rejects.toThrow(MacroReviewPolicyError);
    expect(llmCalls).toBe(0);

    // readonly permission mode: Layer 1 memory-only, Layer 2 denied
    const roPulse = runLayer1Pulse({
      projectId: 'proj_ro',
      projectPath,
      permissionMode: 'readonly',
      scopeLevel: 'unit',
      targetId: 'u_ro',
      chapters: [chapters[0]!],
      allowAdult: false,
      db,
    });
    expect(roPulse.persisted).toBe(false);
    expect(roPulse.telemetryWritten).toBe(false);
    await expect(
      runLayer2DeepJudge({
        projectId: 'proj_ro',
        permissionMode: 'readonly',
        scopeLevel: 'unit',
        targetId: 'u_ro',
        chapters: [chapters[0]!],
        allowAdult: false,
        explicitTrigger: true,
        invokeJudgeModel: async (req) => ({ outputText: makeRubricJson(req.chapterIds) }),
      }),
    ).rejects.toMatchObject({ code: 'readonly_l2_denied' });
    db.close();
  });
});
