import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as yaml from 'yaml';
import { UNIFIED_RETRIEVAL_TOOL_IDS, type NativeReadContext } from '@closure/shared-contracts';
import {
  WORLD_AMENDER_ALLOWED_TOOLS,
  getFocusedWorldAmendmentBridge,
  registerBuiltinTools,
  registry,
  type StandaloneChapterReviewInput,
} from '@closure/desktop-agent';
import { createSession, deleteSession } from '../../../agent/src/agent/session';
import { rmBestEffort } from './rmBestEffort';

const TEST_HOME = vi.hoisted(() => {
  const sep = process.platform === 'win32' ? '\\' : '/';
  const base = process.env.TEMP || process.env.TMPDIR || '/tmp';
  return `${base}${sep}closure-test-e9-amend-${process.pid}-${Date.now()}`;
});

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => TEST_HOME };
  return { ...withHome, default: withHome };
});
vi.mock('electron', () => ({
  app: { getPath: () => TEST_HOME, isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
}));

import { closeDb } from '../main/db/index';
import { readFeedbackLedger } from '../main/db/feedbackLedgerRepository';
import { readLiveWorldSourceSha256 } from '../main/db/focusedStateRepairRepository';
import { clearEphemeralShowcaseProject, ensureProject } from '../main/db/projectRepository';
import {
  insertWorldSlice,
  listWorldPatches,
  reduceWorldSubject,
  resetWorldState,
} from '../main/db/worldStateRepository';
import { reviewExistingChapterForProject } from '../main/ipc/closureChainIpc';
import {
  allowPath,
  allowWritableProjectRoot,
  revokePath,
  revokeWritableProjectRoot,
} from '../main/core/pathGuard';
import {
  requestWorldAmendmentViaFocusedRepair,
  setRequestWorldAmendmentEngineDepsForTest,
} from '../main/ipc/toolHandlers/worldStateHandlers';
import * as agentRuntimeMod from '../main/ipc/agentIpc';
import * as nativeOneShotRoutingMod from '../main/runtime/piDurable/nativeOneShotRouting';
import { closeAllHindsightDbs, retainHindsightMemory } from '../main/runtime/hindsight';
import {
  clearFocusedRepairSessionStoreForTest,
  undoFocusedStateRepair,
  type FocusedRepairEngineDeps,
} from '../main/runtime/sourceUpdates/focusedStateRepairEngine';

const RETIRED_SCATTERED_READ_TOOL_IDS = [
  'query_world_state',
  'query_world_slice',
  'build_world_snapshot',
  'find_world_refs',
  'query_cognition',
  'query_cognition_graph',
  'query_story',
  'query_relations',
  'catalog_entries',
  'get_entry',
  'query_mentions',
  'chapter_read',
  'chapter_list',
] as const;

let sqliteUsable = true;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require('better-sqlite3');
  const probe = new Database(':memory:');
  probe.close();
} catch {
  sqliteUsable = false;
}

const CHAPTER_PROSE = [
  '第一章 雨夜塔楼',
  '',
  '沈砚推开湿冷的木门，把生锈的青铜钥匙轻轻放在褪色的柜台上。雨丝顺着檐角砸在青砖地面，发出一连串细密的脆响。',
  '周掌柜停下拨算盘的手，抬眼盯着柜台上的青铜钥匙，压低声音道：“你既带着这把钥匙来塔楼，便该知道今夜走不出这条街。”',
  '沈砚没有急着辩解，只把衣袖往里收了半寸，指节叩响木台两下，听着楼上隐约传来的靴跟拖地声。',
].join('\n');

function seedProjectFiles(dir: string, projectId: string): void {
  mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  mkdirSync(path.join(dir, 'settings'), { recursive: true });
  writeFileSync(path.join(dir, 'chapters', 'ch-01.md'), CHAPTER_PROSE, 'utf8');
  writeFileSync(
    path.join(dir, 'project.yaml'),
    yaml.stringify({
      meta: {
        id: projectId,
        name: '塔楼夜雨',
        type: 'novel',
        version: 1,
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-01T00:00:00Z',
      },
      creative_brief: {
        title: '塔楼夜雨',
        genre: '悬疑推理',
        book_distribution_profile: 'public_serialized',
        rawRequirement: '旧书店学徒持青铜钥匙夜探塔楼追查失踪案。',
        logline: '旧书店学徒持青铜钥匙夜探塔楼追查失踪案。',
      },
      novel: {
        chapters: [
          {
            id: 'ch-01',
            title: '雨夜塔楼',
            file: 'chapters/ch-01.md',
            episodeId: 'ep-01',
            sort_order: 0,
            tags: ['悬疑对峙'],
          },
        ],
      },
      storyboard: { scenes: [] },
      episode_outlines: [
        {
          id: 'ep-01',
          index: 1,
          title: '第一集：雨夜试探',
          summary: '沈砚持青铜钥匙夜访塔楼试探周掌柜。',
          chapterIds: ['ch-01'],
        },
      ],
      scene_graph: {
        nodes: [
          {
            id: 'sc-ep1-1',
            episodeId: 'ep-01',
            title: '塔楼试探',
            summary: '沈砚在柜台前试探周掌柜口风',
            storyTime: 100,
            presentationOrder: { chapter: 0, pos: 0 },
            role: 'core-anchor',
            lineTags: ['main'],
            craftBlueprint: {
              authoredBy: 'author_discussion',
              goal: '套出楼上神秘来客身份',
              obstacle: '周掌柜借官差巡夜转移话题',
              polarity: { entry: '试探占优', turnPoint: '楼上传来靴跟声', exit: '陷入被动' },
            },
          },
        ],
        edges: [],
        lines: [
          {
            id: 'main',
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
          id: 'character:shen-yan',
          type: 'character',
          name: '沈砚',
          summary: '冷静敏锐的旧书店学徒',
          rating_scope: 'general',
        },
        {
          id: 'character:adult-secret',
          type: 'character',
          name: '禁域角色绝密代号',
          summary: '不可泄露给公开全龄轨道的设定',
          rating_scope: 'adult_only',
        },
      ],
    }),
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'settings', 'writing-rules.json'),
    JSON.stringify(
      {
        schemaVersion: 1,
        bookDistributionProfile: 'public_serialized',
        conditionalFeedbackRules: [
          {
            id: 'rule-general-suspense',
            title: '悬疑对峙潜台词',
            enabled: true,
            applyTo: ['review'],
            ratingScope: 'general',
            priority: 10,
            condition: { sceneTags: ['悬疑对峙'] },
            instruction: '悬疑对峙场优先检查动作潜台词，避免直接喊出答案。',
          },
          {
            id: 'rule-adult-hidden',
            title: '成人轨隐藏规则',
            enabled: true,
            applyTo: ['review'],
            ratingScope: 'adult_only',
            priority: 20,
            condition: { always: true },
            instruction: '绝密成人轨道审读指令_MUST_NOT_LEAK',
          },
        ],
        ephemeralRevisionNote: {
          text: '本次独立重审务必检查柜台与楼上声响的节奏衔接。',
          targetChapterId: 'ch-01',
          createdAtIso: '2026-12-05T10:00:00.000Z',
        },
      },
      null,
      2,
    ),
    'utf8',
  );
}

describe.skipIf(!sqliteUsable)(
  'E9 dual-review unification & world-amendment single-engine bridge',
  () => {
    let tmpRoot: string;
    let projectDir: string;
    let projectId: string;
    const createdSessionIds: string[] = [];

    beforeAll(() => {
      registerBuiltinTools();
      mkdirSync(TEST_HOME, { recursive: true });
      tmpRoot = mkdtempSync(path.join(TEST_HOME, 'unify-'));
      projectDir = path.join(tmpRoot, 'tower-book');
      seedProjectFiles(projectDir, 'proj-unify-1');
      const rec = ensureProject({
        name: '塔楼夜雨',
        type: 'novel',
        localFingerprint: projectDir,
        path: projectDir,
      });
      projectId = rec.projectId;
      allowPath(tmpRoot);
      allowWritableProjectRoot(projectDir);
    });

    afterAll(() => {
      setRequestWorldAmendmentEngineDepsForTest(undefined);
      closeAllHindsightDbs();
      revokeWritableProjectRoot(projectDir);
      revokePath(tmpRoot);
      closeDb();
      rmBestEffort(TEST_HOME);
    });

    beforeEach(() => {
      clearFocusedRepairSessionStoreForTest();
      setRequestWorldAmendmentEngineDepsForTest(undefined);
      resetWorldState(projectId);
      insertWorldSlice(
        projectId,
        { id: 'ep-01:100', storyTime: 100, title: '雨夜塔楼', episodeId: 'ep-01' },
        [
          {
            subjectId: 'character:shen-yan',
            path: '/location',
            op: 'replace',
            value: '旧书店',
            axis: 'physical',
            summary: '初始提取位置',
          },
          {
            subjectId: 'character:shen-yan',
            path: '/hp',
            op: 'replace',
            value: 90,
            axis: 'physical',
            summary: '初始生命值',
          },
        ],
        [{ id: 'character:shen-yan', type: 'character', name: '沈砚', firstSeenStoryTime: 100 }],
        'derived',
        false,
      );
    });

    afterEach(() => {
      setRequestWorldAmendmentEngineDepsForTest(undefined);
      while (createdSessionIds.length > 0) {
        deleteSession(createdSessionIds.pop()!);
      }
      clearEphemeralShowcaseProject();
    });

    it('E9 reviewExistingChapterForProject runs Scheme B parallel dual review, 6-gram anchoring, Hindsight, conditional rules, atomic ephemeral clear, feedback_ledger persist, and 00000 zero-write', async () => {
      seedProjectFiles(projectDir, projectId);
      retainHindsightMemory(projectDir, {
        scope: 'project',
        domain: 'prose_style',
        factType: 'experience',
        source: 'author_explicit',
        ratingScope: 'general',
        asDirective: true,
        content: '对话交锋时保留留白与动作潜台词，禁止长段心理独白解释动机。',
        canonicalKey: 'dialogue-subtext-directive',
      });

      const captured: Array<{
        system: string;
        user: string;
        toolCount: number;
        sessionId?: string;
      }> = [];
      const fakeGenerate: NonNullable<StandaloneChapterReviewInput['generate']> = async (
        messages,
        system,
        tools,
        _signal,
        opts,
      ) => {
        // Enforce strict Electron main generateTextImpl contract: sessionId non-empty & 0 tools
        expect(opts?.sessionId).toBe('sess-e9-strict');
        expect(tools?.length ?? 0).toBe(0);
        const user = messages
          .map((m) => (typeof m.content === 'string' ? m.content : ''))
          .join('\n');
        captured.push({
          system,
          user,
          toolCount: tools?.length ?? 0,
          sessionId: opts?.sessionId,
        });
        if (system.includes('编剧执行与文笔双目审查官')) {
          return {
            content: JSON.stringify({
              classification: 'execution_drift',
              fiveSignals: {
                goalAndObstacleHonor: 'pass',
                polarityTurnDelivered: 'drifted',
                infoGapAndIronyIntact: 'pass',
                stagingAndBlockingGrounded: 'pass',
                voiceAndProseCalibrationMatch: 'pass',
              },
              rationale: '楼上靴跟声触发的极性反转偏弱，需要再拉紧对峙张力。',
              organicElevationHighlights: ['青铜钥匙与雨声调度自然'],
              executionDriftBlockers: ['楼上靴跟声后缺少正面交锋回击'],
              sceneCraftFindings: [
                {
                  sceneId: 'sc-ep1-1',
                  dimension: 'polarity',
                  classification: 'execution_drift',
                  severity: 'warning',
                  evidence: '「指节叩响木台两下，听着楼上隐约传来的靴跟拖地声」极性反转收尾过轻',
                  recommendation: '让掌柜神色骤变或反扣柜台暗锁以兑现极性反转。',
                },
              ],
              recommendedAction: 'revise_draft',
              verifiedLessons: [],
            }),
            finishReason: 'stop',
          };
        }
        return {
          content: JSON.stringify({
            verdict: 'revise',
            summary: '雨夜氛围到位，但柜台试探的推进节奏仍可压缩。',
            dimensions: [
              {
                name: 'pacing',
                findings: [
                  {
                    subClass: 'Pacing.tension_drop',
                    severity: 'warn',
                    quote: '把生锈的青铜钥匙轻轻放在褪色的柜台上',
                    location: '第2段',
                    explanation: '动作展开略慢，可与掌柜停算盘的反应并置。',
                  },
                  {
                    subClass: 'Hallucination.fake_quote',
                    severity: 'warn',
                    quote: '这是一段原文里根本不存在的完全编造幻觉引文内容',
                    location: '第9段',
                    explanation: '应当被 6-gram 证据锚定守卫过滤。',
                  },
                ],
              },
            ],
            reasons: ['对峙节拍偏缓'],
          }),
          finishReason: 'stop',
        };
      };

      const res = await reviewExistingChapterForProject({
        projectPath: projectDir,
        sessionId: 'sess-e9-strict',
        chapterId: 'ch-01',
        episodeId: 'ep-01',
        revisionScope: 'whole_chapter_reshape',
        generate: fakeGenerate,
      });

      expect(res.ok).toBe(true);
      expect(res.reviewMode).toBe('full_dual_review');
      expect(res.readerAuditDegraded).toBeFalsy();
      expect(res.revisionScope).toBe('whole_chapter_reshape');
      expect(res.dualAuditResult?.ok).toBe(true);
      expect(captured.length).toBeGreaterThanOrEqual(2);
      const eye1Prompt = captured.find((c) => !c.system.includes('编剧执行与文笔双目审查官'));
      const eye2Prompt = captured.find((c) => c.system.includes('编剧执行与文笔双目审查官'));
      expect(eye1Prompt).toBeDefined();
      expect(eye2Prompt).toBeDefined();

      const countOccurrences = (haystack: string, needle: string) =>
        haystack.split(needle).length - 1;
      expect(countOccurrences(eye1Prompt!.user, '悬疑对峙场优先检查动作潜台词')).toBe(1);
      expect(countOccurrences(eye2Prompt!.user, '悬疑对峙场优先检查动作潜台词')).toBe(1);
      expect(
        countOccurrences(eye1Prompt!.user, '本次独立重审务必检查柜台与楼上声响的节奏衔接'),
      ).toBe(1);
      expect(
        countOccurrences(eye2Prompt!.user, '本次独立重审务必检查柜台与楼上声响的节奏衔接'),
      ).toBe(1);

      const allPromptText = captured.map((c) => `${c.system}\n${c.user}`).join('\n');
      expect(allPromptText).toContain('对话交锋时保留留白与动作潜台词');
      expect(allPromptText).toContain('whole_chapter_reshape');
      expect(allPromptText).not.toContain('绝密成人轨道审读指令_MUST_NOT_LEAK');
      expect(allPromptText).not.toContain('禁域角色绝密代号');

      expect(res.anchorQualityReview).toBeDefined();
      expect(res.anchorQualityReview!.issues.length).toBeGreaterThanOrEqual(1);
      expect(res.anchorQualityReview!.filteredUnsupportedCount).toBeGreaterThanOrEqual(1);
      expect(res.reviewArtifact?.dimensions.some((d) => d.name === 'scene-craft-fidelity')).toBe(
        true,
      );

      expect(res.consumedEphemeralNote).toBe(true);
      const rulesAfter = JSON.parse(
        readFileSync(path.join(projectDir, 'settings', 'writing-rules.json'), 'utf8'),
      );
      expect(rulesAfter.ephemeralRevisionNote).toBeUndefined();

      expect(res.feedbackLedgerPersisted).toBe(true);
      const ledger = readFeedbackLedger(projectId, 'ep-01', 'review.latest');
      expect(ledger?.payload).toMatchObject({
        source: 'standalone-e9-review',
        chapterId: 'ch-01',
        revisionScope: 'whole_chapter_reshape',
      });

      // 00000 showcase sandbox MUST fail-closed (0 LLM calls, preserve ephemeralRevisionNote, 0 feedback_ledger write)
      const sandboxDir = path.join(tmpRoot, '00000-e9-sandbox');
      seedProjectFiles(sandboxDir, '00000');
      ensureProject({
        projectId: '00000',
        name: 'Showcase E9',
        type: 'novel',
        localFingerprint: sandboxDir,
        path: sandboxDir,
      });
      const callsBeforeSandbox = captured.length;
      await expect(
        reviewExistingChapterForProject({
          projectPath: sandboxDir,
          sessionId: 'sess-e9-strict',
          chapterId: 'ch-01',
          episodeId: 'ep-01',
          generate: fakeGenerate,
        }),
      ).rejects.toThrow('showcase-sandbox-readonly');
      expect(captured.length).toBe(callsBeforeSandbox);
      const sandboxRules = JSON.parse(
        readFileSync(path.join(sandboxDir, 'settings', 'writing-rules.json'), 'utf8'),
      );
      expect(sandboxRules.ephemeralRevisionNote?.text).toContain('柜台与楼上声响');
      expect(readFeedbackLedger('00000', 'ep-01', 'review.latest')).toBeUndefined();
    });

    it('E9 production path without input.generate routes both eyes through runUnifiedSlotOneShot and clears ephemeral note + writes feedback_ledger', async () => {
      seedProjectFiles(projectDir, projectId);
      const runtimeSpy = vi.spyOn(agentRuntimeMod, 'getAgentRuntime').mockReturnValue({
        runChapterChain: vi.fn(),
        runAgentWithExplicitSystem: vi.fn(),
      } as never);
      const oneShotSpy = vi
        .spyOn(nativeOneShotRoutingMod, 'runUnifiedSlotOneShot')
        .mockImplementation(async (params) => {
          expect(params.projectPath).toBe(projectDir);
          expect(params.effectiveRatingTrack).toBe('all_ages');
          expect(params.sessionKey).toBe('sess-e9-prod');
          expect(params.slotPriority).toEqual(['multi-review', 'review-judge', 'dialogue']);
          if (params.system?.includes('编剧执行与文笔双目审查官')) {
            return {
              model: 'mock-eye2',
              text: JSON.stringify({
                classification: 'aligned',
                fiveSignals: {
                  goalAndObstacleHonor: 'pass',
                  polarityTurnDelivered: 'pass',
                  infoGapAndIronyIntact: 'pass',
                  stagingAndBlockingGrounded: 'pass',
                  voiceAndProseCalibrationMatch: 'pass',
                },
                rationale: '双目审查通过',
                organicElevationHighlights: [],
                executionDriftBlockers: [],
                sceneCraftFindings: [],
                recommendedAction: 'accept',
                verifiedLessons: [],
              }),
              finishReason: 'stop',
            };
          }
          return {
            model: 'mock-eye1',
            text: JSON.stringify({
              verdict: 'pass',
              summary: '生产路径主审通过',
              dimensions: [],
              reasons: [],
            }),
            finishReason: 'stop',
          };
        });
      try {
        const res = await reviewExistingChapterForProject({
          projectPath: projectDir,
          sessionId: 'sess-e9-prod',
          chapterId: 'ch-01',
          episodeId: 'ep-01',
        });
        expect(res.ok).toBe(true);
        expect(res.reviewMode).toBe('full_dual_review');
        expect(res.readerAuditDegraded).toBeFalsy();
        expect(res.dualAuditResult?.ok).toBe(true);
        expect(oneShotSpy).toHaveBeenCalledTimes(2);
        expect(res.consumedEphemeralNote).toBe(true);
        expect(res.feedbackLedgerPersisted).toBe(true);
        const ledger = readFeedbackLedger(projectId, 'ep-01', 'review.latest');
        expect(ledger?.payload).toMatchObject({
          source: 'standalone-e9-review',
          chapterId: 'ch-01',
        });
      } finally {
        oneShotSpy.mockRestore();
        runtimeSpy.mockRestore();
      }
    });

    it('world-amender has 0 retired scattered read tool IDs and bridges Leader request_world_amendment via focusedStateRepairEngine across execution/auto/suggest/readonly/discussion/00000', async () => {
      const amenderSrc = readFileSync(
        path.resolve(process.cwd(), '../../agent/src/nodes/world-amender.ts'),
        'utf8',
      );
      for (const retiredId of RETIRED_SCATTERED_READ_TOOL_IDS) {
        expect(WORLD_AMENDER_ALLOWED_TOOLS).not.toContain(retiredId);
        expect(amenderSrc).not.toContain(`'${retiredId}'`);
      }
      for (const unifiedId of UNIFIED_RETRIEVAL_TOOL_IDS) {
        expect(WORLD_AMENDER_ALLOWED_TOOLS).toContain(unifiedId);
      }
      expect(WORLD_AMENDER_ALLOWED_TOOLS).toContain('query_world_tables');
      expect(getFocusedWorldAmendmentBridge()).toBeTypeOf('function');

      const syncUndercurrents = vi.fn(() => ({ supersededSimPatchIds: [] }));
      const notifyWorldChanged = vi.fn();
      const scheduleNwmRefresh = vi.fn();
      let activeMockOutput = '';
      const runOneShot = vi.fn(async (params) => ({
        content: activeMockOutput,
        modelRef: params.modelRef,
        nativeEntryId: 'e-unify',
        replayed: false,
      }));
      const deps: Partial<FocusedRepairEngineDeps> = {
        resolveEpisodeMetaForChapter: vi.fn(async (_dir, chId) =>
          chId === 'ch-01'
            ? { episodeId: 'ep-01', episodeIndex: 0 }
            : { episodeId: undefined, episodeIndex: null },
        ),
        buildProjectChapterTrackMap: vi.fn(() => new Map()),
        collectAdultProjectEpisodeIds: vi.fn(() => new Set<string>()),
        readModelConfig: vi.fn(() => ({
          keys: [],
          taskModels: { extraction: { keyId: 'k1', modelId: 'm1' } },
        })) as unknown as FocusedRepairEngineDeps['readModelConfig'],
        runOneShot,
        syncUndercurrents,
        notifyWorldChanged,
        scheduleNwmRefresh,
      };
      setRequestWorldAmendmentEngineDepsForTest(deps);

      const tool = registry.get('request_world_amendment')!;
      expect(tool).toBeDefined();
      const makeCtx = (sessionId: string, dir = projectDir) => ({
        sessionId,
        messageId: 'm-1',
        agent: 'leader',
        projectPath: dir,
        abort: new AbortController().signal,
        spawnDepth: 0,
        skillExecutor: {} as never,
      });
      const baseSha = readLiveWorldSourceSha256(projectId);

      const makeModeSession = (
        mode: 'execution' | 'auto' | 'suggest' | 'readonly' | 'discussion',
      ) => {
        const s = createSession({
          agentName: 'leader',
          projectPath: projectDir,
          ...(mode === 'readonly' ? { permissionMode: 'readonly' } : {}),
        });
        s.permissionMode = mode;
        s.behaviorMode = mode === 'readonly' || mode === 'discussion' ? 'discuss' : 'normal';
        createdSessionIds.push(s.id);
        return s;
      };

      // 1. zero_effective_change & rule-violation ops rejected honestly without mutating DB
      const execSess = makeModeSession('execution');
      activeMockOutput = JSON.stringify({
        summary: '无实际变化的空修补',
        ops: [
          {
            sliceId: 'ep-01:100',
            subjectId: 'character:shen-yan',
            axis: 'physical',
            path: '/location',
            op: 'replace',
            value: '旧书店',
            rationale: '与当前归约值相同',
          },
        ],
      });
      const zeroRes = await tool.execute(
        {
          subjectId: 'character:shen-yan',
          chapterId: 'ch-01',
          problemDescription: '检查位置状态',
        },
        makeCtx(execSess.id),
      );
      expect(zeroRes.metadata).toMatchObject({
        ok: false,
        mode: 'rejected',
        persisted: false,
        code: 'zero_effective_change',
      });
      expect(readLiveWorldSourceSha256(projectId)).toBe(baseSha);

      activeMockOutput = JSON.stringify({
        summary: '非法原型污染路径',
        ops: [
          {
            sliceId: 'ep-01:100',
            subjectId: 'character:shen-yan',
            axis: 'physical',
            path: '/__proto__/polluted',
            op: 'replace',
            value: true,
            rationale: 'attempt prototype pollution',
          },
        ],
      });
      const protoRes = await tool.execute(
        {
          subjectId: 'character:shen-yan',
          chapterId: 'ch-01',
          problemDescription: '非法路径测试',
        },
        makeCtx(execSess.id),
      );
      expect(protoRes.metadata).toMatchObject({
        ok: false,
        mode: 'rejected',
        persisted: false,
        code: 'dry_run_rejected',
      });
      expect(readLiveWorldSourceSha256(projectId)).toBe(baseSha);

      // 2. execution mode: auto-commit immediately without confirmation popup + undoable undoToken
      activeMockOutput = JSON.stringify({
        summary: '按正文将沈砚位置更新为塔楼并调整生命值',
        ops: [
          {
            sliceId: 'ep-01:100',
            subjectId: 'character:shen-yan',
            axis: 'physical',
            path: '/location',
            op: 'replace',
            value: '塔楼',
            rationale: '第一章正文已明确抵达塔楼',
          },
        ],
      });
      const commitRes = await tool.execute(
        {
          subjectId: 'character:shen-yan',
          chapterId: 'ch-01',
          problemDescription: '沈砚已到达塔楼，状态仍显示旧书店',
          targetAxes: ['physical'],
        },
        makeCtx(execSess.id),
      );
      const commitMeta = commitRes.metadata as Record<string, unknown>;
      expect(commitMeta).toMatchObject({
        ok: true,
        mode: 'committed',
        persisted: true,
        appliedCount: 1,
      });
      expect(typeof commitMeta.undoToken).toBe('string');
      expect(typeof commitMeta.afterWorldSha256).toBe('string');
      expect(reduceWorldSubject(projectId, 'character:shen-yan').state.location).toBe('塔楼');
      expect(
        listWorldPatches(projectId, 'character:shen-yan').some((p) => p.source === 'amendment'),
      ).toBe(true);
      expect(syncUndercurrents).toHaveBeenCalledTimes(1);
      expect(notifyWorldChanged).toHaveBeenCalledTimes(1);
      expect(scheduleNwmRefresh).toHaveBeenCalledTimes(1);

      // Undo cleanly reverts SQLite bit-for-bit
      const undoRes = await undoFocusedStateRepair(
        {
          projectPath: projectDir,
          undoToken: String(commitMeta.undoToken),
          expectedAfterWorldSha256: String(commitMeta.afterWorldSha256),
        },
        { projectPath: projectDir, allowAdult: false },
        deps,
      );
      expect(undoRes.ok).toBe(true);
      expect(readLiveWorldSourceSha256(projectId)).toBe(baseSha);
      expect(reduceWorldSubject(projectId, 'character:shen-yan').state.location).toBe('旧书店');

      // 3. suggest mode: returns sandbox preview diff + proposalId without persisting
      const suggestSess = makeModeSession('suggest');
      const suggestRes = await tool.execute(
        {
          subjectId: 'character:shen-yan',
          chapterId: 'ch-01',
          problemDescription: '建议模式下预览沈砚位置修补',
        },
        makeCtx(suggestSess.id),
      );
      expect(suggestRes.metadata).toMatchObject({
        ok: true,
        mode: 'preview_only',
        persisted: false,
      });
      expect(typeof (suggestRes.metadata as Record<string, unknown>).proposalId).toBe('string');
      expect(
        Array.isArray((suggestRes.metadata as Record<string, unknown>).diffs) &&
          ((suggestRes.metadata as Record<string, unknown>).diffs as unknown[]).length > 0,
      ).toBe(true);
      expect(readLiveWorldSourceSha256(projectId)).toBe(baseSha);

      // 4. auto mode: also auto-commits immediately and returns undoToken
      const autoSess = makeModeSession('auto');
      const autoRes = await tool.execute(
        {
          subjectId: 'character:shen-yan',
          chapterId: 'ch-01',
          problemDescription: '全权模式下直接落盘沈砚位置修补',
        },
        makeCtx(autoSess.id),
      );
      expect(autoRes.metadata).toMatchObject({
        ok: true,
        mode: 'committed',
        persisted: true,
      });
      expect(typeof (autoRes.metadata as Record<string, unknown>).undoToken).toBe('string');

      // 5. readonly, discussion, and 00000 showcase sandbox: strict Fail-Closed with 0 LLM calls
      runOneShot.mockClear();
      const roSess = makeModeSession('readonly');
      const discSess = makeModeSession('discussion');
      for (const sid of [roSess.id, discSess.id]) {
        const denied = await tool.execute(
          {
            subjectId: 'character:shen-yan',
            chapterId: 'ch-01',
            problemDescription: '只读/讨论态禁止修补',
          },
          makeCtx(sid),
        );
        expect(denied.metadata).toMatchObject({ ok: false, mode: 'denied', persisted: false });
      }
      const sandboxDir = path.join(tmpRoot, '00000-amend-sandbox');
      mkdirSync(sandboxDir, { recursive: true });
      ensureProject({
        projectId: '00000',
        name: 'Showcase Amend',
        type: 'novel',
        localFingerprint: sandboxDir,
        path: sandboxDir,
      });
      const sandboxDenied = await requestWorldAmendmentViaFocusedRepair(
        {
          projectPath: sandboxDir,
          sessionId: execSess.id,
          permissionMode: 'execution',
          subjectId: 'character:shen-yan',
          chapterId: 'ch-01',
          problemDescription: '示范沙盒禁止修补',
        },
        deps,
      );
      expect(sandboxDenied).toMatchObject({
        ok: false,
        mode: 'denied',
        persisted: false,
        code: 'sandbox_blocked',
      });
      expect(runOneShot).not.toHaveBeenCalled();

      // 6. dual_track_hybrid cross-track privilege escalation guard:
      //    public-track session passing adult chapterId MUST be hard-denied (0 LLM, 0 DB writes),
      //    while a genuinely adult-bound session IS allowed.
      const hybridDir = path.join(tmpRoot, 'hybrid-track-book');
      seedProjectFiles(hybridDir, 'proj-hybrid-1');
      writeFileSync(
        path.join(hybridDir, 'settings', 'writing-rules.json'),
        JSON.stringify({ schemaVersion: 1, bookDistributionProfile: 'dual_track_hybrid' }, null, 2),
        'utf8',
      );
      writeFileSync(
        path.join(hybridDir, 'project.yaml'),
        yaml.stringify({
          meta: {
            id: 'proj-hybrid-1',
            name: '双轨混合测试书',
            type: 'novel',
            version: 1,
            created_at: '2026-12-01T00:00:00Z',
            updated_at: '2026-12-01T00:00:00Z',
          },
          creative_brief: {
            title: '双轨混合测试书',
            genre: '悬疑推理',
            book_distribution_profile: 'dual_track_hybrid',
            rawRequirement: '双轨测试作品。',
            logline: '双轨测试作品。',
          },
          novel: {
            chapters: [
              {
                id: 'ch-01',
                title: '公开章',
                file: 'chapters/ch-01.md',
                episodeId: 'ep-01',
                sort_order: 0,
              },
              {
                id: 'ch-adult',
                title: '限定暗线章',
                file: 'chapters/ch-adult.md',
                episodeId: 'ep-adult',
                distributionMode: 'internal_unlocked',
                rating_scope: 'adult_only',
                sort_order: 1,
              },
            ],
          },
          storyboard: { scenes: [] },
        }),
        'utf8',
      );
      writeFileSync(
        path.join(hybridDir, 'chapters', 'ch-adult.md'),
        '---\ndistributionMode: internal_unlocked\nrating_scope: adult_only\n---\n沈砚在密室中取走暗格钥匙。',
        'utf8',
      );
      const hybridRec = ensureProject({
        name: '双轨混合测试书',
        type: 'novel',
        localFingerprint: hybridDir,
        path: hybridDir,
      });
      allowWritableProjectRoot(hybridDir);
      insertWorldSlice(
        hybridRec.projectId,
        { id: 'ep-adult:200', storyTime: 200, title: '密室暗格', episodeId: 'ep-adult' },
        [
          {
            subjectId: 'character:shen-yan',
            path: '/location',
            op: 'replace',
            value: '走廊',
            axis: 'physical',
            summary: '密室前位置',
          },
        ],
        [{ id: 'character:shen-yan', type: 'character', name: '沈砚', firstSeenStoryTime: 200 }],
        'derived',
        false,
      );
      const hybridBaseSha = readLiveWorldSourceSha256(hybridRec.projectId);
      const hybridDeps: Partial<FocusedRepairEngineDeps> = {
        ...deps,
        resolveEpisodeMetaForChapter: vi.fn(async (_dir, chId) =>
          chId === 'ch-adult'
            ? { episodeId: 'ep-adult', episodeIndex: 1 }
            : { episodeId: 'ep-01', episodeIndex: 0 },
        ),
        collectAdultProjectEpisodeIds: vi.fn(() => new Set(['ep-adult'])),
      };
      const makeReadCtx = (targetChId: string): NativeReadContext =>
        ({
          version: 1,
          contextSha256: 'a'.repeat(64),
          projectPath: hybridDir,
          pov: { kind: 'author' },
          h: { kind: 'whole-book-author-plan' },
          t: { kind: 'whole-book-author-plan' },
          target: {
            chapterId: targetChId,
            episodeId: targetChId === 'ch-adult' ? 'ep-adult' : 'ep-01',
          },
          presentationOrder: {
            orderedEpisodeIds: ['ep-01', 'ep-adult'],
            witnessSha256: 'b'.repeat(64),
          },
        }) as unknown as NativeReadContext;

      runOneShot.mockClear();
      for (const rc of [undefined, makeReadCtx('ch-01')]) {
        const escalated = await requestWorldAmendmentViaFocusedRepair(
          {
            projectPath: hybridDir,
            sessionId: execSess.id,
            permissionMode: 'execution',
            subjectId: 'character:shen-yan',
            chapterId: 'ch-adult',
            problemDescription: '试图从公开轨越权修补成人章状态',
            ...(rc ? { readContext: rc } : {}),
          },
          hybridDeps,
        );
        expect(escalated).toMatchObject({
          ok: false,
          mode: 'denied',
          persisted: false,
          code: 'track_blocked',
          reason: 'cross-track-adult-chapter-denied',
        });
      }
      expect(runOneShot).not.toHaveBeenCalled();
      expect(readLiveWorldSourceSha256(hybridRec.projectId)).toBe(hybridBaseSha);

      activeMockOutput = JSON.stringify({
        summary: '成人轨会话合法更新沈砚密室位置',
        ops: [
          {
            sliceId: 'ep-adult:200',
            subjectId: 'character:shen-yan',
            axis: 'physical',
            path: '/location',
            op: 'replace',
            value: '密室',
            rationale: '成人章正文明确进入密室',
          },
        ],
      });
      const adultAllowed = await requestWorldAmendmentViaFocusedRepair(
        {
          projectPath: hybridDir,
          sessionId: execSess.id,
          permissionMode: 'execution',
          subjectId: 'character:shen-yan',
          chapterId: 'ch-adult',
          problemDescription: '成人轨合法修补沈砚密室位置',
          readContext: makeReadCtx('ch-adult'),
        },
        hybridDeps,
      );
      expect(adultAllowed).toMatchObject({
        ok: true,
        mode: 'committed',
        persisted: true,
      });
      expect(reduceWorldSubject(hybridRec.projectId, 'character:shen-yan').state.location).toBe(
        '密室',
      );
      revokeWritableProjectRoot(hybridDir);
    });
  },
);
