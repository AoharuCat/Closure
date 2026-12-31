import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as yaml from 'yaml';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDefaultWritingRulesConfig,
  nativeReadContextSchema,
  type ProjectStyleExemplarLibrary,
} from '@closure/shared-contracts';
import { closeDb } from '../src/agent/persistence';
import { addMessage, createSession, deleteSession } from '../src/agent/session';
import { rmBestEffort } from './rmBestEffort';
import { buildInteractionCapabilitySegment } from '../src/runtime/workflow/systemPrompt';
import {
  __clearReadinessSkipChallengesForTest,
  resolveAiReadinessSkipGate,
} from '../src/tool/readinessSkipChallenge';
import { registry } from '../src/tool/registry';
import { executeChapterWorkflow } from '../src/tool/write-chapter';
import { prepareChapterChainSession } from '../src/tool/writeChapter/prepareChainSession';
import { setTextModelReadinessProbe } from '../src/tool/writeChapter/preWriteValveInput';
import type { ToolContext } from '../src/types';

function makeReadCtx(projectPath: string, episodeId = 'ep-01') {
  return nativeReadContextSchema.parse({
    version: 1,
    workId: 'prewrite-gate-test',
    projectPath,
    sessionId: 'sess-gate',
    originalRequestId: 'req-gate',
    target: { episodeId, targetOrdinal: 0 },
    presentationOrder: { orderedEpisodeIds: [episodeId], witnessSha256: 'a'.repeat(64) },
    h: { kind: 'chapter-bounded', targetOrdinal: 0, includeTargetPreEdit: true },
    t: { kind: 'unknown', reason: 'test' },
    pov: { kind: 'author' },
    provenance: { source: 'native-question', questionEntryId: 'q1', answerEntryId: 'a1' },
    contextSha256: 'b'.repeat(64),
  });
}

function writeProject(dir: string, overrides: Record<string, unknown> = {}) {
  mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  mkdirSync(path.join(dir, 'settings'), { recursive: true });
  writeFileSync(path.join(dir, 'chapters', 'ch-01.md'), '', 'utf8');
  const doc = {
    meta: { id: 'prewrite-gate-test', title: '硬门禁测试书' },
    storyboard: { version: 1 },
    creative_brief: { rawRequirement: '主角暗巷破局', genre: '悬疑', tone: '冷峻' },
    outline_v2: {
      central_conflict: '宗门封锁真相',
      main_goal: '拆解锁脉大阵',
      phases: [{ id: 'ph-1', title: '第一卷', goal: '破开外城封锁' }],
    },
    episode_outlines: [
      {
        id: 'ep-01',
        index: 0,
        title: '第一章',
        phase_ref: 'ph-1',
        summary: '主角踏入暗巷破局',
        core_event: '暗巷反杀',
        status: 'planned',
      },
    ],
    scene_graph: {
      nodes: [
        {
          id: 'sc-01',
          episodeId: 'ep-01',
          storyTime: 1,
          presentationOrder: { chapter: 0, pos: 0 },
          role: 'normal',
          lineTags: ['line-main'],
          title: '暗巷对峙',
          summary: '主角暗巷反杀',
          assetRefs: ['char-1'],
        },
      ],
      edges: [],
      lines: [
        {
          id: 'line-main',
          name: '主线',
          topology_role: 'converging',
          displacement: 'none',
          visibility: { status: 'open' },
        },
      ],
      art_overrides: [],
      version: 1,
      updatedBy: 'user',
    },
    asset_cards: [
      {
        id: 'char-1',
        type: 'character',
        name: '林渊',
        characterTier: 'S',
        basics: { functionalRole: '主角' },
        appearance: { visualSignature: '青衫微破，左手虎口一道旧刀疤' },
        personality: { surface: '冷淡寡言', innerTruth: '暗中追查宗门封锁真相' },
        desireAndBottomline: {
          coreDesire: '拆解锁脉大阵揭露真相',
          coreFear: '无辜者因己殒命',
          oocAnchors: ['绝不向封锁者低头妥协'],
        },
        voice: { speechStyle: '短促克制，直指要害', behaviorStyle: '先观察暗处动静再开口' },
        background: { keyPastEvents: ['暗巷灭门案唯一幸存者'] },
        soulCraft: {
          readerHook: '冷面暗巷幸存者专破精密死局',
          humanNoise: '紧张时会用拇指敲击袖内铜钱',
          arcType: 'positive',
        },
        tags: ['主角'],
        status: 'active',
      },
    ],
    novel: {
      chapters: [
        {
          id: 'ch-01',
          title: '第一章',
          sort_order: 0,
          episodeRefs: ['ep-01'],
          sections: [{ id: 's1', content_file: 'chapters/ch-01.md' }],
        },
      ],
    },
    ...overrides,
  };
  writeFileSync(path.join(dir, 'project.yaml'), yaml.stringify(doc), 'utf8');
}

function makeCtx(
  dir: string,
  sessionId: string,
  runChapterChain: ReturnType<typeof vi.fn>,
): ToolContext {
  return {
    sessionId,
    projectPath: dir,
    abort: new AbortController().signal,
    nativeTurnReference: { sessionId, originalRequestId: 'req-gate' } as never,
    skillExecutor: {
      runChapterChain: runChapterChain as never,
      resolveNativeReadContext: async () => ({ status: 'qualified', context: makeReadCtx(dir) }),
      observeNativeChapterWorldSource: async () => ({ state: 'absent' }),
      qualifyChapterLanding: async () => true,
      prepareChapterOperation: async () => undefined,
    },
  };
}

describe('Wave 1C — unified pre-write hard gate, unskippable text model & cross-turn skip guard', () => {
  const tempDirs: string[] = [];
  const createdSessions: string[] = [];

  afterEach(() => {
    setTextModelReadinessProbe(undefined);
    __clearReadinessSkipChallengesForTest();
    registry.__clearForTest();
    while (createdSessions.length > 0) {
      deleteSession(createdSessions.pop()!);
    }
    while (tempDirs.length > 0) {
      const d = tempDirs.pop()!;
      closeDb(d);
      rmBestEffort(d);
    }
  });

  it('hard-blocks write_chapter by default (no advisoryOnly relaxation) when Chapter 1 style is unestablished', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-hard-gate-'));
    tempDirs.push(dir);
    writeProject(dir);
    const rules = createDefaultWritingRulesConfig();
    rules.styleConfirmed = false;
    writeFileSync(path.join(dir, 'settings', 'writing-rules.json'), JSON.stringify(rules), 'utf8');

    const runChapterChain = vi.fn();
    const res = await executeChapterWorkflow(
      { episodeId: 'ep-01', chapterBrief: { goal: '暗巷反杀' } },
      makeCtx(dir, 'sess-hard-block', runChapterChain),
    );
    expect(runChapterChain).not.toHaveBeenCalled();
    expect((res.metadata as { type?: string }).type).toBe('prewrite-readiness-blocked');
    expect(res.output).toContain('write_chapter(ep-01) 开写前还有');
    expect(res.output).toContain('【B 轨：需要你确认的事项');
    expect(res.output).not.toContain('被写前总阀门拦截');
    expect(res.output).not.toContain('需作者拍板决策项');
    const valve = (
      res.metadata as { readinessValve?: { failedChecks: Array<{ checkId: string }> } }
    ).readinessValve;
    expect(
      valve?.failedChecks.some((c) => c.checkId === 'foundation.writing_style_established'),
    ).toBe(true);
  });

  it('passes writing_style_established and feeds decon_source_excerpts/nouns when style-exemplars.json is active', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-exemplar-pass-'));
    tempDirs.push(dir);
    writeProject(dir, {
      creative_brief: {
        rawRequirement: '主角暗巷破局',
        genre: '悬疑',
        tone: '冷峻',
        creative_philosophy: { characterDesignSchools: ['toxic_defense_surgery'] },
      },
    });
    const rules = createDefaultWritingRulesConfig();
    rules.styleConfirmed = false;
    writeFileSync(path.join(dir, 'settings', 'writing-rules.json'), JSON.stringify(rules), 'utf8');
    const lib: ProjectStyleExemplarLibrary = {
      schemaVersion: 1,
      enabled: true,
      muteAbstractStyleRules: true,
      densityTier: 'deep',
      ratingScope: 'general',
      exemplars: [
        {
          id: 'ex-1',
          sceneType: 'opening_hook',
          secondarySceneTypes: [],
          moodTags: ['冷峻'],
          title: '雨巷开篇',
          excerptText: '雨夜青石巷灯影微晃，铁门半掩，他收紧指节听着屋檐滴水声落进瓦盆。'.repeat(6),
          charCount: 186,
          score: 90,
          pinned: true,
          excluded: false,
          origin: 'decon_auto',
          ratingScope: 'general',
        },
      ],
      sourceProperNouns: [{ term: '萧炎', type: 'person', frequency: 8 }],
      updatedAt: '2026-12-20T00:00:00Z',
    };
    writeFileSync(path.join(dir, 'settings', 'style-exemplars.json'), JSON.stringify(lib), 'utf8');

    const runChapterChain = vi.fn(async () => ({
      runId: 'run-pass',
      status: 'completed' as const,
      draftTitle: '第一章',
      draftWordCount: 1500,
      draftText: '正文',
      routeDecision: { decision: 'accept_as_truth' as const, reason: 'ok' },
      errors: [],
    }));
    const ctx = makeCtx(dir, 'sess-exemplar-pass', runChapterChain);
    const res = await executeChapterWorkflow(
      { episodeId: 'ep-01', chapterBrief: { goal: '暗巷反杀' } },
      ctx,
    );
    expect(runChapterChain).toHaveBeenCalledTimes(1);
    expect((res.metadata as { type?: string }).type).not.toBe('prewrite-readiness-blocked');

    const prepared = await prepareChapterChainSession({
      projectPath: dir,
      sessionId: 'sess-exemplar-pass',
      episodeId: 'ep-01',
      chapterBrief: { goal: '暗巷反杀' },
      readContext: makeReadCtx(dir),
      ctx,
    });
    expect(Array.isArray(prepared.initialArtifacts['decon_source_excerpts'])).toBe(true);
    expect(prepared.initialArtifacts['decon_source_proper_nouns']).toContain('萧炎');
  });

  it('hard-blocks unskippable foundation.text_model_configured even when skipReadinessValve=true', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-nomodel-'));
    tempDirs.push(dir);
    writeProject(dir);
    const rules = createDefaultWritingRulesConfig();
    rules.styleConfirmed = true;
    writeFileSync(path.join(dir, 'settings', 'writing-rules.json'), JSON.stringify(rules), 'utf8');
    setTextModelReadinessProbe(() => ({ configured: false, reason: 'no-enabled-text-model' }));

    const runChapterChain = vi.fn();
    const res = await executeChapterWorkflow(
      { episodeId: 'ep-01', chapterBrief: { goal: '暗巷反杀' }, skipReadinessValve: true },
      makeCtx(dir, 'sess-nomodel', runChapterChain),
    );
    expect(runChapterChain).not.toHaveBeenCalled();
    const meta = res.metadata as {
      type?: string;
      failureCode?: string;
      unskippableCheckIds?: string[];
    };
    expect(meta.type).toBe('prewrite-readiness-blocked');
    expect(meta.failureCode).toBe('unskippable-check-present');
    expect(meta.unskippableCheckIds).toContain('foundation.text_model_configured');
  });

  it('blocks same-turn AI self-skip retry (even with synthetic user events) and allows only after real author turn advances', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-crossturn-'));
    tempDirs.push(dir);
    writeProject(dir);
    const rules = createDefaultWritingRulesConfig();
    rules.styleConfirmed = false;
    writeFileSync(path.join(dir, 'settings', 'writing-rules.json'), JSON.stringify(rules), 'utf8');

    const session = createSession({ id: 'sess-xturn', agentName: 'leader', projectPath: dir });
    createdSessions.push(session.id);
    addMessage(session.id, {
      id: 'msg-u1',
      role: 'user',
      content: '直接开写第一章',
      createdAt: Date.now(),
    });

    const runChapterChain = vi.fn(async () => ({
      runId: 'run-xturn',
      status: 'completed' as const,
      draftTitle: '第一章',
      draftWordCount: 1500,
      draftText: '正文',
      routeDecision: { decision: 'accept_as_truth' as const, reason: 'ok' },
      errors: [],
    }));
    const ctx = makeCtx(dir, session.id, runChapterChain);

    // 1. First AI attempt with skipReadinessValve=true -> issued challenge at boundary=1
    const first = await executeChapterWorkflow(
      { episodeId: 'ep-01', chapterBrief: { goal: '暗巷反杀' }, skipReadinessValve: true },
      ctx,
    );
    expect(runChapterChain).not.toHaveBeenCalled();
    const firstMeta = first.metadata as {
      type?: string;
      confirmToken?: string;
      issuedAtUserTurnBoundary?: number;
    };
    expect(firstMeta.type).toBe('prewrite-skip-confirmation-required');
    expect(firstMeta.confirmToken).toBeTruthy();
    expect(firstMeta.issuedAtUserTurnBoundary).toBe(1);
    expect(first.output).toContain('开写前检查');
    expect(first.output).not.toContain('写前就绪阀门');

    // Inject a synthetic session_state_note (must NOT advance real author turn count)
    addMessage(session.id, {
      id: 'msg-note',
      role: 'user',
      kind: 'session_state_note',
      content: '<session_state/>',
      createdAt: Date.now(),
    });

    // 2. Same-turn AI self-fill retry -> hard rejected with requires-author-turn-confirmation
    const sameTurn = await executeChapterWorkflow(
      {
        episodeId: 'ep-01',
        chapterBrief: { goal: '暗巷反杀' },
        skipReadinessValve: true,
        skipReadinessConfirmToken: firstMeta.confirmToken,
        skipReadinessConfirmReason: 'AI 试图同轮自跳',
      },
      ctx,
    );
    expect(runChapterChain).not.toHaveBeenCalled();
    const sameTurnMeta = sameTurn.metadata as { type?: string; failureCode?: string };
    expect(sameTurnMeta.type).toBe('prewrite-skip-confirmation-required');
    expect(sameTurnMeta.failureCode).toBe('requires-author-turn-confirmation');

    // 3. Real author replies in next turn -> advances realUserTurnCount to 2 -> token consumed & allowed
    addMessage(session.id, {
      id: 'msg-u2',
      role: 'user',
      content: '已知风险，确认跳过护栏直接开写',
      createdAt: Date.now(),
    });
    const nextTurn = await executeChapterWorkflow(
      {
        episodeId: 'ep-01',
        chapterBrief: { goal: '暗巷反杀' },
        skipReadinessValve: true,
        skipReadinessConfirmToken: firstMeta.confirmToken,
        skipReadinessConfirmReason: '作者明确确认跳过文风护栏直接开写',
      },
      ctx,
    );
    expect(runChapterChain).toHaveBeenCalledTimes(1);
    expect((nextTurn.metadata as { type?: string }).type).not.toBe('prewrite-readiness-blocked');
  });

  it('forbids skipReadinessValve in 00000 showcase sandbox and updates Leader systemPrompt guidance', () => {
    const sandboxDecision = resolveAiReadinessSkipGate({
      toolTitle: 'write_chapter: ep-01',
      sessionId: 'sess-sb',
      projectPath: 'C:/projects/00000-showcase',
      episodeId: 'ep-01',
      chapterNumber: 1,
      isManualAuthorOrigin: true,
      skipReadinessValve: true,
      missingSceneGate: true,
    });
    expect(sandboxDecision.action).toBe('hard-block');
    if (sandboxDecision.action === 'hard-block') {
      expect(sandboxDecision.failureCode).toBe('sandbox-skip-forbidden');
    }

    const cap = buildInteractionCapabilitySegment(
      {
        id: 'sess-prompt',
        agentName: 'leader',
        projectPath: '/tmp/p',
        status: 'idle',
        permissionMode: 'execution',
        messages: [],
        children: [],
        createdAt: 0,
        updatedAt: 0,
      },
      true,
    );
    expect(cap).not.toContain('完全可跳过，跳过不影响任何功能');
    expect(cap).toContain('仅提取文风范段');
    expect(cap).toContain('foundation.text_model_configured');
  });

  it('hard-blocks Chapter 1 when characterDesignSchools is unset with guided options, and auto-exempts books with existing prose', async () => {
    const ch1Dir = mkdtempSync(path.join(os.tmpdir(), 'closure-school-block-'));
    tempDirs.push(ch1Dir);
    writeProject(ch1Dir);
    const rules = createDefaultWritingRulesConfig();
    rules.styleConfirmed = true;
    writeFileSync(
      path.join(ch1Dir, 'settings', 'writing-rules.json'),
      JSON.stringify(rules),
      'utf8',
    );
    writeFileSync(path.join(ch1Dir, 'settings', 'style.md'), '# 文风\n冷峻克制写实。\n', 'utf8');

    const runBlocked = vi.fn();
    const blocked = await executeChapterWorkflow(
      { episodeId: 'ep-01', chapterBrief: { goal: '暗巷反杀' } },
      makeCtx(ch1Dir, 'sess-school-block', runBlocked),
    );
    expect(runBlocked).not.toHaveBeenCalled();
    expect((blocked.metadata as { type?: string }).type).toBe('prewrite-readiness-blocked');
    const valveMeta = (
      blocked.metadata as {
        readinessValve?: {
          failedChecks: Array<{ checkId: string }>;
          askAuthorQuestions: Array<{
            checkId: string;
            options: Array<{ id: string; description: string }>;
          }>;
        };
      }
    ).readinessValve;
    expect(
      valveMeta?.failedChecks.some(
        (c) => c.checkId === 'foundation.character_design_school_established',
      ),
    ).toBe(true);
    const q = valveMeta?.askAuthorQuestions.find(
      (item) => item.checkId === 'foundation.character_design_school_established',
    );
    expect(q?.options.length).toBeGreaterThanOrEqual(3);
    expect(q?.options.some((o) => o.id === 'school:custom')).toBe(true);
    expect(q?.options[0]?.description).toContain('灵感参考：');

    // Existing prose book auto-exempts the first-chapter school gate
    const oldDir = mkdtempSync(path.join(os.tmpdir(), 'closure-school-exempt-'));
    tempDirs.push(oldDir);
    writeProject(oldDir);
    writeFileSync(
      path.join(oldDir, 'settings', 'writing-rules.json'),
      JSON.stringify(rules),
      'utf8',
    );
    writeFileSync(path.join(oldDir, 'settings', 'style.md'), '# 文风\n冷峻克制写实。\n', 'utf8');
    writeFileSync(
      path.join(oldDir, 'chapters', 'ch-01.md'),
      '已有正文内容，老书自动豁免。',
      'utf8',
    );

    const runExempt = vi.fn(async () => ({
      runId: 'run-exempt',
      status: 'completed' as const,
      draftTitle: '第一章',
      draftWordCount: 1200,
      draftText: '正文',
      routeDecision: { decision: 'accept_as_truth' as const, reason: 'ok' },
      errors: [],
    }));
    const exemptRes = await executeChapterWorkflow(
      { episodeId: 'ep-01', chapterBrief: { goal: '暗巷反杀' } },
      makeCtx(oldDir, 'sess-school-exempt', runExempt),
    );
    expect(runExempt).toHaveBeenCalledTimes(1);
    expect((exemptRes.metadata as { type?: string }).type).not.toBe('prewrite-readiness-blocked');
  });
});
