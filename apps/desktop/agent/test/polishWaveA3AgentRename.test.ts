import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as yaml from 'yaml';
import {
  __clearReadinessSkipChallengesForTest,
  buildReadinessSkipDigest,
  consumeReadinessSkipChallenge,
  issueReadinessSkipChallenge,
  READINESS_SKIP_CHALLENGE_TTL_MS,
  resolveAiReadinessSkipGate,
} from '../src/tool/readinessSkipChallenge';
import {
  executeEntityRename,
  previewEntityRename,
  undoEntityRename,
} from '../src/runtime/entityRenameEngine';
import { registry } from '../src/tool/registry';
import type { SessionState, ToolContext } from '../src/types';
import { getSession } from '../src/agent/session';
import { fixtureChapterTool } from './chapterToolFixture';

vi.mock('../src/agent/session', () => ({
  getSession: vi.fn(() => ({ permissionMode: 'execution' }) as SessionState),
  loadSession: vi.fn(),
  createSession: vi.fn(),
  deleteSession: vi.fn(),
  addMessage: vi.fn(),
  updateStatus: vi.fn(),
  loadSessionMeta: vi.fn(),
}));

const mockedGetSession = vi.mocked(getSession);
const tempDirs: string[] = [];

afterEach(() => {
  mockedGetSession.mockReturnValue({ permissionMode: 'execution' } as SessionState);
  __clearReadinessSkipChallengesForTest();
  registry.__clearForTest();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Wave A3 · 5B write_chapter skipReadinessValve AI autonomous double-confirm challenge', () => {
  it('enforces single-use, TTL, scope, chapter, reason, and digest binding on challenge tokens', () => {
    const missingChecks = [
      {
        checkId: 'plot.episode_scenes',
        domain: 'plot_hierarchy',
        remediationTrack: 'auto_remediable_by_leader',
        summaryZh: '缺少真实分场节点',
      },
    ];
    const digest = buildReadinessSkipDigest({ missingChecks, missingSceneGate: true });
    const now = 1_700_000_000_000;

    // 1. Human UI origin bypasses challenge cleanly
    const humanRes = resolveAiReadinessSkipGate({
      toolTitle: 'write_chapter: ep1',
      sessionId: 'sess-1',
      projectPath: 'c:/tmp/p1',
      episodeId: 'ep1',
      chapterNumber: 1,
      isManualAuthorOrigin: true,
      skipReadinessValve: true,
      missingSceneGate: true,
      nowMs: now,
    });
    expect(humanRes).toEqual({ action: 'allow', audit: { origin: 'manual-author' } });

    // 2. First AI skip attempt issues challenge token
    const first = resolveAiReadinessSkipGate({
      toolTitle: 'write_chapter: ep1',
      sessionId: 'sess-1',
      projectPath: 'c:/tmp/p1',
      episodeId: 'ep1',
      chapterNumber: 1,
      isManualAuthorOrigin: false,
      skipReadinessValve: true,
      missingSceneGate: true,
      nowMs: now,
    });
    expect(first.action).toBe('challenge');
    if (first.action !== 'challenge') throw new Error('expected challenge');
    const meta = first.toolResult.metadata as Record<string, unknown>;
    expect(meta.status).toBe('prewrite-skip-confirmation-required');
    const token = String(meta.confirmToken);
    expect(token.startsWith('rskip_')).toBe(true);
    expect(meta.missingChecksDigest).toBe(digest);

    // 3. Forged token rejected
    expect(
      consumeReadinessSkipChallenge({
        token: 'rskip_forged_token',
        reason: '作者明确要求跳过',
        sessionId: 'sess-1',
        projectPath: 'c:/tmp/p1',
        episodeId: 'ep1',
        chapterNumber: 1,
        missingChecksDigest: digest,
        nowMs: now + 1000,
      }),
    ).toEqual({ ok: false, failureCode: 'invalid-or-consumed-token' });

    // 4. Empty reason rejected (without consuming valid token)
    expect(
      consumeReadinessSkipChallenge({
        token,
        reason: '   ',
        sessionId: 'sess-1',
        projectPath: 'c:/tmp/p1',
        episodeId: 'ep1',
        chapterNumber: 1,
        missingChecksDigest: digest,
        nowMs: now + 1000,
      }),
    ).toEqual({ ok: false, failureCode: 'missing-reason' });

    // 5. Cross-chapter & cross-session rejected
    expect(
      consumeReadinessSkipChallenge({
        token,
        reason: '作者明确要求跳过',
        sessionId: 'sess-1',
        projectPath: 'c:/tmp/p1',
        episodeId: 'ep2',
        chapterNumber: 2,
        missingChecksDigest: digest,
        nowMs: now + 1000,
      }),
    ).toEqual({ ok: false, failureCode: 'chapter-mismatch' });

    expect(
      consumeReadinessSkipChallenge({
        token,
        reason: '作者明确要求跳过',
        sessionId: 'sess-other',
        projectPath: 'c:/tmp/p1',
        episodeId: 'ep1',
        chapterNumber: 1,
        missingChecksDigest: digest,
        nowMs: now + 1000,
      }),
    ).toEqual({ ok: false, failureCode: 'scope-mismatch' });

    // 6. Valid second call consumes token and allows
    const second = resolveAiReadinessSkipGate({
      toolTitle: 'write_chapter: ep1',
      sessionId: 'sess-1',
      projectPath: 'c:/tmp/p1',
      episodeId: 'ep1',
      chapterNumber: 1,
      isManualAuthorOrigin: false,
      skipReadinessValve: true,
      skipReadinessConfirmToken: token,
      skipReadinessConfirmReason: '作者在对话中明确指示直接跳过分场开写第 1 章',
      missingSceneGate: true,
      nowMs: now + 5000,
    });
    expect(second.action).toBe('allow');
    if (second.action === 'allow') {
      expect(second.audit.origin).toBe('ai-confirmed');
      expect(second.audit.reason).toContain('作者在对话中明确指示');
    }

    // 7. Replay of consumed token rejected
    expect(
      consumeReadinessSkipChallenge({
        token,
        reason: '再次重放',
        sessionId: 'sess-1',
        projectPath: 'c:/tmp/p1',
        episodeId: 'ep1',
        chapterNumber: 1,
        missingChecksDigest: digest,
        nowMs: now + 6000,
      }),
    ).toEqual({ ok: false, failureCode: 'invalid-or-consumed-token' });

    // 8. Expired token rejected
    const expiring = issueReadinessSkipChallenge({
      sessionId: 'sess-1',
      projectPath: 'c:/tmp/p1',
      episodeId: 'ep1',
      chapterNumber: 1,
      missingChecksDigest: digest,
      nowMs: now,
    });
    expect(
      consumeReadinessSkipChallenge({
        token: expiring.confirmToken,
        reason: '作者要求跳过',
        sessionId: 'sess-1',
        projectPath: 'c:/tmp/p1',
        episodeId: 'ep1',
        chapterNumber: 1,
        missingChecksDigest: digest,
        nowMs: now + READINESS_SKIP_CHALLENGE_TTL_MS + 1,
      }),
    ).toEqual({ ok: false, failureCode: 'expired-token' });
  });

  it('enforces cross-turn author confirmation for AI write_chapter(skipReadinessValve=true) while letting manualChapter pass straight through', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'closure-w3-5b-'));
    tempDirs.push(dir);
    mkdirSync(path.join(dir, 'chapters'), { recursive: true });
    writeFileSync(
      path.join(dir, 'project.yaml'),
      yaml.stringify({
        meta: { id: 'w-5b', title: '二次确认测试' },
        storyboard: { version: 1 },
        creative_brief: { rawRequirement: '少年逆袭', genre: '玄幻', tone: '热血' },
        outline_v2: {
          central_conflict: '宗门暗涌',
          main_goal: '登顶大道',
          phases: [{ id: 'p1', title: '第一卷', goal: '外门立足' }],
        },
        episode_outlines: [
          { id: 'ep1', index: 0, title: '第一章', summary: '主角雨夜入宗门', status: 'planned' },
        ],
        asset_cards: [
          { id: 'char-1', type: 'character', name: '陈安', tags: ['主角'], status: 'active' },
        ],
        novel: {
          chapters: [
            {
              id: 'ch1',
              title: '第一章',
              sort_order: 0,
              episodeRefs: ['ep1'],
              sections: [{ id: 's1', content_file: 'chapters/ch1.md' }],
            },
          ],
        },
      }),
      'utf8',
    );
    writeFileSync(path.join(dir, 'chapters', 'ch1.md'), '', 'utf8');

    const runChapterChain = vi.fn(async () => ({
      runId: 'run-5b',
      status: 'completed' as const,
      title: '第一章',
      wordCount: 1200,
      draftText: '第一章正文',
      routeDecision: { decision: 'accept_as_truth' as const, reason: 'ok' },
      errors: [],
    }));
    const runAgentWithExplicitSystem = vi.fn(async () => ({ content: '{}' }));
    const writeChapterTool = await fixtureChapterTool();
    const baseCtx: ToolContext = {
      projectPath: dir,
      sessionId: 'sess-5b',
      abort: new AbortController().signal,
      skillExecutor: {
        runChapterChain,
        runAgentWithExplicitSystem,
        runSubagent: vi.fn(),
      },
    };

    // 1. Default AI call with skipReadinessValve=true -> issues cross-turn confirmation challenge
    mockedGetSession.mockReturnValue({
      permissionMode: 'execution',
      messages: [{ id: 'msg-u1', role: 'user', content: '跳过前置检查直接开写', createdAt: 1 }],
    } as SessionState);
    const challengeRes = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: '主角雨夜入宗门' }, skipReadinessValve: true },
      baseCtx,
    );
    expect(runChapterChain).toHaveBeenCalledTimes(0);
    const challengeMeta = challengeRes.metadata as {
      type?: string;
      status?: string;
      confirmToken?: string;
      issuedAtUserTurnBoundary?: number;
    };
    expect(challengeMeta.type).toBe('prewrite-skip-confirmation-required');
    expect(challengeMeta.status).toBe('prewrite-skip-confirmation-required');
    expect(challengeMeta.confirmToken).toBeTruthy();
    expect(challengeMeta.issuedAtUserTurnBoundary).toBe(1);

    // 1b. Same-turn AI self-retry with token -> hard rejected
    const sameTurnRes = await writeChapterTool.execute(
      {
        episodeId: 'ep1',
        chapterBrief: { goal: '主角雨夜入宗门' },
        skipReadinessValve: true,
        skipReadinessConfirmToken: challengeMeta.confirmToken,
        skipReadinessConfirmReason: 'AI 试图同轮自跳',
      },
      baseCtx,
    );
    expect(runChapterChain).toHaveBeenCalledTimes(0);
    const sameTurnMeta = sameTurnRes.metadata as { type?: string; failureCode?: string };
    expect(sameTurnMeta.type).toBe('prewrite-skip-confirmation-required');
    expect(sameTurnMeta.failureCode).toBe('requires-author-turn-confirmation');

    // 1c. Real author replies in next turn -> advances turn boundary & consumes token to proceed
    mockedGetSession.mockReturnValue({
      permissionMode: 'execution',
      messages: [
        { id: 'msg-u1', role: 'user', content: '跳过前置检查直接开写', createdAt: 1 },
        { id: 'msg-u2', role: 'user', content: '已知风险，确认跳过护栏直接开写', createdAt: 2 },
      ],
    } as SessionState);
    const confirmedRes = await writeChapterTool.execute(
      {
        episodeId: 'ep1',
        chapterBrief: { goal: '主角雨夜入宗门' },
        skipReadinessValve: true,
        skipReadinessConfirmToken: challengeMeta.confirmToken,
        skipReadinessConfirmReason: '作者下一轮明确确认跳过护栏直接开写',
      },
      baseCtx,
    );
    expect(runChapterChain).toHaveBeenCalledTimes(1);
    expect((confirmedRes.metadata as { status?: string } | undefined)?.status).not.toBe(
      'prewrite-skip-confirmation-required',
    );

    // 2. Manual human UI origin (`ctx.manualChapter`) -> straight passthrough without challenge or advisory warning!
    const rawProject = yaml.parse(readFileSync(path.join(dir, 'project.yaml'), 'utf8'));
    const { nativeReadContextSchema } = await import('@closure/shared-contracts');
    const manualReadCtx = nativeReadContextSchema.parse({
      version: 1,
      workId: 'w-5b',
      projectPath: dir,
      sessionId: 'sess-5b',
      originalRequestId: 'manual-req-1',
      target: { episodeId: 'ep1', targetOrdinal: 0 },
      presentationOrder: { orderedEpisodeIds: ['ep1'], witnessSha256: 'a'.repeat(64) },
      h: { kind: 'chapter-bounded', targetOrdinal: 0, includeTargetPreEdit: true },
      t: { kind: 'unknown', reason: 'manual-test' },
      pov: { kind: 'author' },
      provenance: { source: 'native-question', questionEntryId: 'q1', answerEntryId: 'a1' },
      contextSha256: 'b'.repeat(64),
    });
    const manualCtx: ToolContext = {
      ...baseCtx,
      skillExecutor: {
        ...baseCtx.skillExecutor!,
        resolveNativeReadContext: async () => ({ status: 'qualified', context: manualReadCtx }),
        observeNativeChapterWorldSource: async () => ({ state: 'absent' }),
        qualifyChapterLanding: async () => true,
      },
      manualChapter: {
        author: { sessionId: 'sess-5b', originalRequestId: 'manual-req-1' } as never,
        basis: { version: 1, project: rawProject, world: { state: 'absent' } } as never,
        validateSource: async () => {},
      },
    };
    const manualRes = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: '主角雨夜入宗门' }, skipReadinessValve: true },
      manualCtx,
    );
    expect(runChapterChain).toHaveBeenCalledTimes(2);
    expect((manualRes.metadata as Record<string, unknown> | undefined)?.status).not.toBe(
      'prewrite-skip-confirmation-required',
    );
  });
});

describe('Wave A3 · 10A entityRenameEngine includes target card self-narrative fields while protecting system keys', () => {
  it('replaces narrative fields on the target card itself, shields longer names, preserves system/enum keys, and round-trips undo', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'closure-w3-10a-rename-'));
    tempDirs.push(dir);
    mkdirSync(path.join(dir, 'chapters'), { recursive: true });
    const initialYaml = [
      '# Preserve project header comment',
      'meta:',
      '  version: 2',
      'asset_cards:',
      '  - id: char-lin',
      '    cardId: 林渊',
      '    type: character',
      '    category: 林渊',
      '    name: 林渊',
      '    aliases:',
      '      - 阿渊',
      '    createdAt: "林渊-2026-01-01"',
      '    updatedAt: "林渊-2026-01-02"',
      '    rating_scope: general',
      '    adultOnly: false',
      '    customRefId: 林渊',
      '    summary: 林渊是北境守夜人，与林渊明素有旧怨。',
      '    description: 人们都说林渊从不回头。',
      '    personality:',
      '      surface: 林渊表面冷漠寡言',
      '      innerTruth: 林渊内心始终护短',
      '    background:',
      '      keyPastEvents:',
      '        - 林渊十岁拜入玄剑宗',
      '        - 林渊明曾在雪夜救下林渊',
      '  - id: char-lin-senior',
      '    type: character',
      '    name: 林渊明',
      '    summary: 林渊明的师弟是林渊。',
    ].join('\n');
    writeFileSync(path.join(dir, 'project.yaml'), initialYaml, 'utf8');

    const preview = await previewEntityRename({
      projectPath: dir,
      target: { entityId: 'char-lin' },
      requestedName: '沈砚',
      actor: 'author_ui',
    });

    expect(preview.blockers).toEqual([]);
    expect(preview.structuredCounts).toEqual(
      expect.arrayContaining([
        { label: 'asset_card_master', count: 1 },
        expect.objectContaining({ label: 'asset_card_self_narrative' }),
      ]),
    );
    const selfNarrativeBucket = preview.structuredCounts.find(
      (item) => item.label === 'asset_card_self_narrative',
    );
    expect(selfNarrativeBucket!.count).toBe(6);

    const yamlChange = preview.fileChanges.find((f) => f.filePath === 'project.yaml');
    expect(yamlChange).toBeDefined();
    const previewParsed = yaml.parse(yamlChange!.afterContent) as {
      asset_cards: Array<Record<string, unknown>>;
    };
    const updatedTarget = previewParsed.asset_cards.find((c) => c.id === 'char-lin')!;

    // Narrative fields updated & longer sibling name shielded
    expect(updatedTarget.name).toBe('沈砚');
    expect(updatedTarget.summary).toBe('沈砚是北境守夜人，与林渊明素有旧怨。');
    expect(updatedTarget.description).toBe('人们都说沈砚从不回头。');
    expect((updatedTarget.personality as Record<string, string>).surface).toBe('沈砚表面冷漠寡言');
    expect((updatedTarget.personality as Record<string, string>).innerTruth).toBe(
      '沈砚内心始终护短',
    );
    expect((updatedTarget.background as { keyPastEvents: string[] }).keyPastEvents).toEqual([
      '沈砚十岁拜入玄剑宗',
      '林渊明曾在雪夜救下沈砚',
    ]);

    // System/identifier/enum keys strictly untouched
    expect(updatedTarget.id).toBe('char-lin');
    expect(updatedTarget.cardId).toBe('林渊');
    expect(updatedTarget.type).toBe('character');
    expect(updatedTarget.category).toBe('林渊');
    expect(updatedTarget.createdAt).toBe('林渊-2026-01-01');
    expect(updatedTarget.updatedAt).toBe('林渊-2026-01-02');
    expect(updatedTarget.rating_scope).toBe('general');
    expect(updatedTarget.adultOnly).toBe(false);
    expect(updatedTarget.customRefId).toBe('林渊');

    // Sibling card still flagged for manual review (not silently mutated)
    expect(preview.manualReview.some((m) => m.label === '林渊明')).toBe(true);

    // Execute + undo round-trip
    const execRes = await executeEntityRename({
      projectPath: dir,
      target: { entityId: 'char-lin' },
      newName: '沈砚',
      expectedBaselineHash: preview.baselineHash,
      permissionMode: 'execution',
      actor: 'author_ui',
    });
    expect(execRes.ok).toBe(true);
    expect(readFileSync(path.join(dir, 'project.yaml'), 'utf8')).toContain(
      '沈砚是北境守夜人，与林渊明素有旧怨。',
    );

    const undoRes = await undoEntityRename({
      patch: execRes.undoPatch,
      permissionMode: 'execution',
    });
    expect(undoRes.ok).toBe(true);
    expect(readFileSync(path.join(dir, 'project.yaml'), 'utf8')).toBe(initialYaml);
  });
});
