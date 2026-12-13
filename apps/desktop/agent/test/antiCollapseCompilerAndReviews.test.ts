import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildNativeReadContext,
  type ChapterBrief,
  type SceneGraph,
  type WorldPatch,
} from '@closure/shared-contracts';

const mockPorts = vi.hoisted(() => ({
  getTool: vi.fn(),
  executeGateway: vi.fn(),
  readToolContext: vi.fn(),
}));

vi.mock('../src/tool/registry', () => ({
  registry: {
    get: (id: string) => mockPorts.getTool(id),
    getPublic: (id: string) => mockPorts.getTool(id),
  },
}));

vi.mock('../src/gateway', () => ({
  executeChainToolCall: (...args: unknown[]) => mockPorts.executeGateway(...args),
}));

vi.mock('../src/nodes/native-chapter-operation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/nodes/native-chapter-operation')>();
  return {
    ...actual,
    currentNativeChapterOperation: () => {
      const ctx = mockPorts.readToolContext();
      return ctx ? { readToolContext: () => ctx } : undefined;
    },
  };
});

import {
  METHODOLOGY_PRODUCES_VOCABULARY,
  PRODUCES_ROUTE_TABLE,
  checkMethodologyConsistency,
} from '../src/skill/methodology';
import { shouldBlockWriteForMethodologyRoute } from '../src/runtime/toolPolicy';
import { parseSkillFile } from '../src/skill/loader';
import {
  compileGoldenFingerSuppressionConstraints,
  compileMasqueradeIsolationDirectives,
  createBriefCompilerNode,
} from '../src/nodes/brief-compiler-node';
import {
  CONTRACT_SUBCLASS_EXEMPT_WHITELIST,
  createReaderAuditNode,
  createRouteNode,
  fetchPlaybookRefsForAudit,
  hasNarrativeFeatureBlock,
} from '../src/nodes/chapter-nodes';
import {
  buildAntiCollapseAuditContext,
  clampSycophancySeverity,
  resolveChapterAllowAdult,
} from '../src/nodes/multi-review-node';
import {
  fetchTaskWorldMemoryViaTool,
  fetchWorldPatchesViaTool,
  fetchWorldStateSnapshotViaTool,
  fetchWorldStateSnapshotsViaTool,
  resolveAntiSpoilerMaxChapterOrdinal,
  type WorldQuerySession,
} from '../src/nodes/world-state-query';
import { loadAgentPrompt } from '../src/prompt/agentPrompt';
import type { RunSnapshot } from '../src/contracts/run';

const REPO_ROOT = path.resolve(__dirname, '../../../..');

function makeRunSnapshot(artifacts: Record<string, unknown>): RunSnapshot {
  return {
    runId: 'run-anti-collapse-test',
    projectPath: '/test-project',
    status: 'running',
    currentNodeId: null,
    completedNodes: [],
    pendingNodes: [],
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
    artifacts,
  };
}

function makeWorldSession(
  overrides: Partial<WorldQuerySession> = {},
  storyTimeCeiling = 200,
): WorldQuerySession {
  const built = buildNativeReadContext({
    selection: {
      version: 1,
      hBoundary: 'whole-book-author-plan',
      pov: 'author',
      storyTime: storyTimeCeiling,
    },
    projectPath: '/test-project',
    sessionId: 'sess-1',
    workId: 'work-1',
    originalRequestId: 'req-1',
    targetEpisodeId: 'ep-5',
    episodeOutlines: [
      { id: 'ep-1', index: 0 },
      { id: 'ep-2', index: 1 },
      { id: 'ep-3', index: 2 },
      { id: 'ep-4', index: 3 },
      { id: 'ep-5', index: 4 },
    ],
    novelChapters: [],
    characterCardIds: [],
    storyTimeEndByEpisode: [],
    provenance: {
      source: 'native-question',
      questionEntryId: 'q-1',
      answerEntryId: 'a-1',
    },
    hash: (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex'),
  });
  if (!built.ok) {
    throw new Error(`Failed to build NativeReadContext: ${built.reason}`);
  }
  return {
    sessionId: 'sess-1',
    abort: new AbortController().signal,
    readContext: built.context,
    nativeTurnReference: { sessionId: 'sess-1', originalRequestId: 'req-1' },
    ...overrides,
  };
}

beforeEach(() => {
  mockPorts.getTool.mockReset();
  mockPorts.executeGateway.mockReset();
  mockPorts.readToolContext.mockReset();
});

describe('Wave 2D — 1. methodology.ts world-guardrails 路由与 SKILL.md 全链路', () => {
  it('registers world-guardrails in METHODOLOGY_PRODUCES_VOCABULARY and maps to genre_contract_update + asset_cards_update', () => {
    expect(METHODOLOGY_PRODUCES_VOCABULARY).toContain('world-guardrails');
    expect([...PRODUCES_ROUTE_TABLE['world-guardrails']].sort()).toEqual(
      ['asset_cards_update', 'genre_contract_update'].sort(),
    );
    expect(
      shouldBlockWriteForMethodologyRoute({
        toolName: 'genre_contract_update',
        activeSkillKind: 'methodology',
        activeSkillProduces: 'world-guardrails',
      }),
    ).toBe(false);
    expect(
      shouldBlockWriteForMethodologyRoute({
        toolName: 'asset_cards_update',
        activeSkillKind: 'methodology',
        activeSkillProduces: 'world-guardrails',
      }),
    ).toBe(false);
    expect(
      shouldBlockWriteForMethodologyRoute({
        toolName: 'scene_graph_update',
        activeSkillKind: 'methodology',
        activeSkillProduces: 'world-guardrails',
      }),
    ).toBe(true);
  });

  it('parses real anti-collapse-guardrails-method/SKILL.md and passes checkMethodologyConsistency with zero issues', () => {
    const skillPath = path.join(
      REPO_ROOT,
      'apps/desktop/client/shell/resources/skills/anti-collapse-guardrails-method/SKILL.md',
    );
    const rawContent = fs.readFileSync(skillPath, 'utf8');
    const parsed = parseSkillFile(rawContent, skillPath);
    expect(parsed).toBeDefined();
    expect(parsed?.name).toBe('anti-collapse-guardrails-method');
    expect(parsed?.kind).toBe('methodology');
    expect(parsed?.produces).toBe('world-guardrails');
    expect([...(parsed?.allowedTools ?? [])].sort()).toEqual(
      ['asset_cards_update', 'genre_contract_update'].sort(),
    );

    const issues = checkMethodologyConsistency({
      id: 'anti-collapse-guardrails-method',
      source: 'builtin',
      format: 'directory',
      name: parsed!.name,
      description: parsed!.description,
      location: path.dirname(skillPath),
      entryPath: skillPath,
      prompt: parsed!.body,
      workflowMode: 'prompt',
      kind: parsed!.kind,
      appliesTo: parsed!.appliesTo,
      produces: parsed!.produces,
      allowedTools: parsed!.allowedTools,
      assets: { references: [], scripts: [], assets: [] },
    });
    expect(issues).toEqual([]);
  });
});

describe('Wave 2D — 2. brief-compiler-node.ts 马甲认知隔离与防硬掉马编译锁', () => {
  const assetCards = [
    {
      id: 'char-linye',
      type: 'character',
      name: '林夜',
      masqueradeIdentities: [
        {
          personaId: 'mask-owl',
          codename: '灰鸮',
          layer: 'hidden_mastermind',
          publicMask: '暗网裁决人',
          isolationAnchors: ['哑灰骨面', '左手反握短刃'],
          knownByCharacterIds: ['char-luchen'],
          status: 'tightly_hidden',
          unmaskCondition: '唯有苏晚晴濒死绝境才可掀底牌救场',
          plannedRevealEpisodeRef: 'ep-28',
        },
      ],
    },
    {
      id: 'char-su',
      type: 'character',
      name: '苏晚晴',
    },
    {
      id: 'char-luchen',
      type: 'character',
      name: '陆沉',
    },
    {
      id: 'loc-tower',
      type: 'location',
      name: '钟楼残骸',
    },
  ];

  it('injects mustHide, sustain_unknown forbiddenMoves, and doNotWrite when unaware characters share the chapter', () => {
    const sceneGraph: SceneGraph = {
      nodes: [
        {
          id: 'sc-1',
          episodeId: 'ep-12',
          storyTime: 12,
          presentationOrder: { chapter: 11, pos: 0 },
          role: 'normal',
          lineTags: [],
          assetRefs: ['char-linye', 'char-su', 'char-luchen', 'loc-tower'],
        },
      ],
      edges: [],
      lines: [],
      art_overrides: [],
      version: 1,
      updatedBy: 'agent',
    };

    const result = compileMasqueradeIsolationDirectives({
      episodeId: 'ep-12',
      sceneGraph,
      assetCards,
    });

    expect(result.mustHideItems).toHaveLength(1);
    expect(result.mustHideItems[0]).toContain('[马甲认知隔离]');
    expect(result.mustHideItems[0]).toContain('苏晚晴');
    expect(result.mustHideItems[0]).not.toContain('在场角色【陆沉');
    expect(result.mustHideItems[0]).not.toContain('钟楼残骸');
    expect(result.mustHideItems[0]).toContain('哑灰骨面');

    expect(result.directives).toHaveLength(1);
    expect(result.directives[0]?.mode).toBe('sustain_unknown');
    expect(result.directives[0]?.forbiddenMoves.length).toBeGreaterThanOrEqual(2);

    expect(result.doNotWriteItems).toHaveLength(1);
    expect(result.doNotWriteItems[0]).toContain('灰鸮');
    expect(result.doNotWriteItems[0]).toContain('预计掉马锚点：ep-28');
  });

  it('skips isolation injection when all co-present characters are in knownByCharacterIds', () => {
    const sceneGraph: SceneGraph = {
      nodes: [
        {
          id: 'sc-only-known',
          episodeId: 'ep-12',
          storyTime: 12,
          presentationOrder: { chapter: 11, pos: 0 },
          role: 'normal',
          lineTags: [],
          assetRefs: ['char-linye', 'char-luchen', 'loc-tower'],
        },
      ],
      edges: [],
      lines: [],
      art_overrides: [],
      version: 1,
      updatedBy: 'agent',
    };

    const result = compileMasqueradeIsolationDirectives({
      episodeId: 'ep-12',
      sceneGraph,
      assetCards,
    });
    expect(result.mustHideItems).toEqual([]);
    expect(result.directives).toEqual([]);
    expect(result.doNotWriteItems).toEqual([]);
  });

  it('wires masquerade isolation & golden-finger suppression into createBriefCompilerNode().run()', async () => {
    const sceneGraph: SceneGraph = {
      nodes: [
        {
          id: 'sc-ep12',
          episodeId: 'ep-12',
          storyTime: 12,
          presentationOrder: { chapter: 11, pos: 0 },
          role: 'normal',
          lineTags: [],
          assetRefs: ['char-linye', 'char-su'],
        },
      ],
      edges: [],
      lines: [],
      art_overrides: [],
      version: 1,
      updatedBy: 'agent',
    };
    const cardsWithGf = [
      ...assetCards,
      {
        id: 'gf-1',
        type: 'golden_finger',
        name: '万物推演盘',
        suppressionArcs: [
          {
            arcId: 'arc-seal-1',
            title: '天道巡查·系统休眠断奶期',
            active: false,
            fromEpisodeId: 'ep-10',
            toEpisodeId: 'ep-15',
            suppressionMode: 'full_seal',
            forbiddenCapabilities: ['全知天机推演', '时间回溯'],
            protagonistFallbackMeans: '仅凭自身刑侦推理与旧伏笔残卷破局',
          },
        ],
      },
    ];
    const episodeOutlines = [
      { id: 'ep-10', index: 10, title: '第十章' },
      { id: 'ep-12', index: 12, title: '第十二章' },
      { id: 'ep-15', index: 15, title: '第十五章' },
    ];

    mockPorts.readToolContext.mockReturnValue(makeWorldSession());
    mockPorts.getTool.mockReturnValue({ id: 'build_world_snapshot' });
    mockPorts.executeGateway.mockResolvedValue({
      metadata: {
        ok: true,
        completeness: 'qualified-sources',
        snapshots: [{ at: 12, subjects: [] }],
      },
    });

    const run = makeRunSnapshot({
      chapter_brief_input: {
        episodeId: 'ep-12',
        brief: {
          goal: '林夜以灰鸮身份潜入钟楼与苏晚晴交锋',
          mustHide: '幕后议会真实名单',
        },
      },
      scene_graph: sceneGraph,
      asset_cards: cardsWithGf,
      episode_outlines: episodeOutlines,
    });

    const nodeResult = await createBriefCompilerNode().run({ run, requirement: '写第12章' });
    const compiled = nodeResult.artifact as ChapterBrief;

    expect(compiled.mustHide).toContain('幕后议会真实名单');
    expect(compiled.mustHide).toContain('[马甲认知隔离]');
    expect(compiled.mustHide).toContain('苏晚晴');
    expect(compiled.manipulationDirectives?.some((d) => d.mode === 'sustain_unknown')).toBe(true);
    expect(compiled.doNotWrite).toContain('[金手指封禁期硬令]');
    expect(compiled.doNotWrite).toContain('天道巡查·系统休眠断奶期');
    expect(compiled.doNotWrite).toContain('全知天机推演');
    expect(compiled.doNotWrite).toContain('仅凭自身刑侦推理与旧伏笔残卷破局');
  });
});

describe('Wave 2D — 3. brief-compiler-node.ts 金手指封禁弧区间与 currentlyActive 判定', () => {
  const gfCards = [
    {
      id: 'gf-core',
      type: 'golden_finger',
      name: '深渊魔典',
      suppressionArcs: [
        {
          arcId: 'arc-vol2',
          title: '圣堂禁魔领域断奶期',
          active: false,
          volumeIndex: 2,
          fromEpisodeId: 'ep-11',
          toEpisodeId: 'ep-20',
          suppressionMode: 'backlash_inverted',
          forbiddenCapabilities: ['深渊吞噬', '魔神降临'],
          protagonistFallbackMeans: '白刃格斗与盟友机关术配合',
        },
      ],
    },
  ];

  const episodeOutlines = {
    episodes: [
      { id: 'ep-05', index: 5, phase_ref: 'vol-1' },
      { id: 'ep-10', index: 10, phase_ref: 'vol-2' },
      { id: 'ep-11', index: 11, phase_ref: 'vol-2' },
      { id: 'ep-16', index: 16, phase_ref: 'vol-2' },
      { id: 'ep-25', index: 25, phase_ref: 'vol-3' },
    ],
  };
  const outlinePhases = [{ id: 'vol-1' }, { id: 'vol-2' }, { id: 'vol-3' }];

  it('activates within [fromEpisodeId, toEpisodeId] and stays silent outside (including earlier episode in same volume)', () => {
    const inRange = compileGoldenFingerSuppressionConstraints({
      episodeId: 'ep-16',
      episodeOutlines,
      outlinePhases,
      assetCards: gfCards,
    });
    expect(inRange).toHaveLength(1);
    expect(inRange[0]).toContain('[金手指封禁期硬令]');
    expect(inRange[0]).toContain('圣堂禁魔领域断奶期');
    expect(inRange[0]).toContain('反噬倒转');

    const beforeRange = compileGoldenFingerSuppressionConstraints({
      episodeId: 'ep-05',
      episodeOutlines,
      outlinePhases,
      assetCards: gfCards,
    });
    expect(beforeRange).toEqual([]);

    const sameVolBeforeStart = compileGoldenFingerSuppressionConstraints({
      episodeId: 'ep-10',
      episodeOutlines,
      outlinePhases,
      assetCards: gfCards,
    });
    expect(sameVolBeforeStart).toEqual([]);

    const afterRange = compileGoldenFingerSuppressionConstraints({
      episodeId: 'ep-25',
      episodeOutlines,
      outlinePhases,
      assetCards: gfCards,
    });
    expect(afterRange).toEqual([]);
  });

  it('activates immediately when currentlyActive === true even without episode outlines', () => {
    const manualActive = compileGoldenFingerSuppressionConstraints({
      episodeId: 'ep-99',
      assetCards: [
        {
          id: 'gf-manual',
          type: 'golden_finger',
          name: '因果怀表',
          suppressionArcs: [
            {
              arcId: 'arc-now',
              title: '怀表齿轮碎裂休眠',
              currentlyActive: true,
              suppressionMode: 'full_seal',
              forbiddenCapabilities: ['时间暂停'],
            },
          ],
        },
      ],
    });
    expect(manualActive).toHaveLength(1);
    expect(manualActive[0]).toContain('[金手指封禁期硬令]');
    expect(manualActive[0]).toContain('怀表齿轮碎裂休眠');
    expect(manualActive[0]).toContain('时间暂停');
  });
});

describe('Wave 2D — 4. chapter-nodes.ts adult_only 手册物理门禁与 Contract.* auto_revise 解锁', () => {
  it('physically filters 100% of rating_scope: adult_only playbooks in all-ages public chapters (0 adult items)', async () => {
    let queryCraftCalled = false;
    mockPorts.getTool.mockImplementation((id: string) => {
      if (id !== 'query_craft') return undefined;
      return {
        execute: async () => {
          queryCraftCalled = true;
          return {
            output:
              '## 高张力禁忌背德与体面溃散剧情向成人言情 (playbook)\nrating_scope: adult_only\n内容...\n_相关性: 95%_',
            metadata: {
              count: 1,
              hits: [
                {
                  craftId: 'r18-high-tension-taboo-romance',
                  craftType: 'playbook',
                  ratingScope: 'adult_only',
                  name: '高张力禁忌背德与体面溃散剧情向成人言情',
                  bodyText: 'rating_scope: adult_only\n内容...',
                },
              ],
            },
          };
        },
      };
    });

    // 仅含 R18 标签时输入门直接物理短路，0 条返回且不向下游泄露成人标签
    const pureAdultTagsOnPublic = await fetchPlaybookRefsForAudit(
      '/test-project',
      ['禁忌背德', 'ABO信息素', '支配臣服'],
      'multi-review-agent',
      { allowAdult: false },
    );
    expect(pureAdultTagsOnPublic).toBe('');
    expect(queryCraftCalled).toBe(false);

    // 混合标签且底层检出 adult_only 手册时，输出物理门禁 100% 剥离，返回空串（0 条）
    const mixedOnPublic = await fetchPlaybookRefsForAudit(
      '/test-project',
      ['都市', '禁忌背德'],
      'multi-review-agent',
      { allowAdult: false },
    );
    expect(mixedOnPublic).toBe('');
    expect(queryCraftCalled).toBe(true);
  });

  it('recalls adult_only playbooks normally in pure R18 projects and 12.5 internal_unlocked chapters', async () => {
    const r18Markdown =
      '## 高张力禁忌背德与体面溃散剧情向成人言情 (playbook)\n权力位阶翻转与克制溃散拉扯...\n_相关性: 96%_';
    let receivedTags: string[] = [];
    mockPorts.getTool.mockImplementation((id: string) => {
      if (id !== 'query_craft') return undefined;
      return {
        execute: async (params: { tags: string[] }) => {
          receivedTags = params.tags;
          return {
            output: r18Markdown,
            metadata: {
              count: 1,
              hits: [
                {
                  craftId: 'r18-high-tension-taboo-romance',
                  craftType: 'playbook',
                  ratingScope: 'adult_only',
                  name: '高张力禁忌背德与体面溃散剧情向成人言情',
                },
              ],
            },
          };
        },
      };
    });

    // 1) 纯 R18 整书项目
    expect(
      resolveChapterAllowAdult({
        writing_rules: { bookDistributionProfile: 'adult_native_r18' },
      }),
    ).toBe(true);

    // 2) 双轨混合项目的普通公开主线章 -> false；12.5 内部解限章 -> true
    expect(
      resolveChapterAllowAdult({
        writing_rules: { bookDistributionProfile: 'dual_track_hybrid' },
        chapter_distribution_policy: {
          chapterKind: 'mainline',
          distributionMode: 'public_platform',
        },
      }),
    ).toBe(false);

    expect(
      resolveChapterAllowAdult({
        writing_rules: { bookDistributionProfile: 'dual_track_hybrid' },
        chapter_distribution_policy: {
          chapterKind: 'interlude_bonus',
          displayNumber: '12.5',
          distributionMode: 'internal_unlocked',
        },
      }),
    ).toBe(true);

    const unlockedRecall = await fetchPlaybookRefsForAudit(
      '/test-project',
      ['支配臣服'],
      'multi-review-agent',
      { allowAdult: true },
    );
    expect(unlockedRecall).toContain('高张力禁忌背德与体面溃散剧情向成人言情');
    expect(receivedTags).toContain('禁忌背德');
    expect(receivedTags).toContain('BDSM');
  });

  it('unlocks Contract.writing-rule-violation & Contract.rating-ceiling-exceeded for auto_revise while keeping soft literary blocks on escalate_user', async () => {
    expect(CONTRACT_SUBCLASS_EXEMPT_WHITELIST.has('Contract.writing-rule-violation')).toBe(true);
    expect(CONTRACT_SUBCLASS_EXEMPT_WHITELIST.has('Contract.rating-ceiling-exceeded')).toBe(true);

    const hardRuleReview = {
      verdict: 'revise',
      summary: '存在硬规则与尺度越界，可自动修订降档',
      dimensions: [
        {
          // 即使 LLM 给维度起了含“文风”二字的名字，白名单硬规则违例也不得被误锁进强制 escalate
          name: '文风与规则契约',
          findings: [
            {
              subClass: 'Contract.writing-rule-violation',
              severity: 'block' as const,
              quote: '第一人称视角突然切入千里外敌帅心理独白',
              location: '段4',
              explanation: '违反本章限知视角硬规则',
            },
            {
              subClass: 'Contract.rating-ceiling-exceeded',
              severity: 'block' as const,
              quote: '超上限直白段落',
              location: '段8',
              explanation: '超出公开连载章 S2 上限，需意象化降档修订',
            },
          ],
        },
      ],
      reasons: ['视角越界与尺度超上限均可自动改稿修复'],
    };
    expect(hasNarrativeFeatureBlock(hardRuleReview, undefined)).toBe(false);

    const routeNode = createRouteNode({
      generate: async () => ({
        content: JSON.stringify({
          decision: 'auto_revise',
          reason: '硬规则违例明确可由修订环修复',
        }),
      }),
    });
    const hardRouteRes = await routeNode.run({
      run: makeRunSnapshot({
        'review.latest': hardRuleReview,
        chapter_brief: { goal: '潜入谈判' },
        'draft.initial': { title: '第七章', text: '正文...', wordCount: 2000, chapterId: 'ch-7' },
      }),
      requirement: '路由审校结果',
    });
    expect((hardRouteRes.artifact as { decision: string }).decision).toBe('auto_revise');

    // 软文学评价 block（非白名单）仍严格保持强制 escalate_user
    const softLiteraryReview = {
      verdict: 'revise',
      summary: '叙事意象陈旧',
      dimensions: [
        {
          name: 'narrative-feature',
          findings: [
            {
              subClass: 'imagery-staleness',
              severity: 'block' as const,
              quote: '命运的齿轮开始转动',
              location: '段1',
              explanation: '陈旧套话需作者重塑叙事基调',
            },
          ],
        },
      ],
      reasons: ['叙事基调问题'],
    };
    expect(hasNarrativeFeatureBlock(softLiteraryReview, undefined)).toBe(true);
    const softRouteRes = await routeNode.run({
      run: makeRunSnapshot({
        'review.latest': softLiteraryReview,
        chapter_brief: { goal: '潜入谈判' },
        'draft.initial': { title: '第七章', text: '正文...', wordCount: 2000, chapterId: 'ch-7' },
      }),
      requirement: '路由审校结果',
    });
    expect((softRouteRes.artifact as { decision: string }).decision).toBe('escalate_user');
  });

  it('mounts anti-collapse context in single Reader-Audit call and clamps sycophancy-and-dumb-down to warn', async () => {
    let capturedPrompt = '';
    let llmCallCount = 0;
    const auditNode = createReaderAuditNode({
      generate: async (messages) => {
        llmCallCount += 1;
        capturedPrompt = String(messages[0]?.content ?? '');
        return {
          content: JSON.stringify({
            verdict: 'pass',
            summary: '配角略显捧场，做软提醒',
            dimensions: [
              {
                name: 'narrative-feature',
                findings: [
                  {
                    subClass: 'sycophancy-and-dumb-down',
                    severity: 'block',
                    quote: '城主一见林夜便纳头便拜奉上全城兵符',
                    location: '段3',
                    explanation: '违反反讨好主角症护栏与城主职级利益上限',
                  },
                ],
              },
            ],
            reasons: ['讨好主角症软警告'],
          }),
        };
      },
    });

    const res = await auditNode.run({
      run: makeRunSnapshot({
        'draft.initial': {
          title: '第十二章',
          text: '城主一见林夜便纳头便拜奉上全城兵符。',
          wordCount: 20,
          chapterId: 'ch-12',
        },
        chapter_brief_input: { episodeId: 'ep-12' },
        chapter_brief: { goal: '入城谈判' },
        world_setting: {
          world_guardrails: {
            rationalAntagonistAndAntiSycophancy: { enabled: true, antiSycophancy: true },
            antiDeusExMachinaAndSanderson: { enabled: true },
          },
        },
      }),
      requirement: '审校第12章',
    });

    expect(llmCallCount).toBe(1);
    expect(capturedPrompt).toContain('【防写崩护栏与卡片硬锁审计上下文】');
    expect(capturedPrompt).toContain('rationalAntagonistAndAntiSycophancy');

    const review = res.artifact as {
      dimensions: Array<{ findings: Array<{ subClass?: string; severity: string }> }>;
    };
    expect(review.dimensions[0]?.findings[0]?.severity).toBe('warn');
    expect(clampSycophancySeverity(review as never).dimensions[0]?.findings[0]?.severity).toBe(
      'warn',
    );
    expect(buildAntiCollapseAuditContext({})).toBe('');
  });
});

describe('Wave 2D — 5. 审校提示词挂载与作者最高禁令（零年龄相关约束 + 零道德说教词）审计', () => {
  it('mounts anti-collapse rules in brief-reviewer-agent.yaml and multi-review-agent.yaml', async () => {
    const briefPrompt = await loadAgentPrompt('brief-reviewer-agent');
    expect(briefPrompt.system).toContain('防机械降神三入口');
    expect(briefPrompt.system).toContain('配角反转三条件');
    expect(briefPrompt.system).toContain('反讨好主角症与反派有限理性');
    expect(briefPrompt.system).toContain('[马甲认知隔离]');
    expect(briefPrompt.system).toContain('[金手指封禁期硬令]');
    expect(briefPrompt.system).toContain('支配臣服 D/s、SM、强弱调教');

    const multiPrompt = await loadAgentPrompt('multi-review-agent');
    expect(multiPrompt.system).toContain('sycophancy-and-dumb-down');
    expect(multiPrompt.system).toContain('防机械降神三入口违例');
    expect(multiPrompt.system).toContain('配角立场反转三条件违例');
    expect(multiPrompt.system).toContain('封禁期吃书开挂拦截');
    expect(multiPrompt.system).toContain('Contract.writing-rule-violation');
    expect(multiPrompt.system).toContain('Contract.rating-ceiling-exceeded');
    expect(multiPrompt.system).toContain('支配臣服 D/s、SM');
  });

  it('enforces zero age-related constraints and zero moralizing constraint words across all Wave 2D files', () => {
    const targetFiles = [
      'apps/desktop/agent/src/skill/methodology.ts',
      'apps/desktop/agent/src/nodes/brief-compiler-node.ts',
      'apps/desktop/agent/src/nodes/chapter-nodes.ts',
      'apps/desktop/agent/src/nodes/multi-review-node.ts',
      'apps/desktop/agent/prompts/brief-reviewer-agent.yaml',
      'apps/desktop/agent/prompts/multi-review-agent.yaml',
      'apps/desktop/agent/src/nodes/world-state-query.ts',
    ];

    const forbiddenAgePattern =
      /必须成年|全员成年|未成年|年满\s*18|18\s*周岁|年龄限制|年龄红线|法定年龄/;
    const forbiddenMoralPattern =
      /道德底线|公序良俗|三观端正|健康向上|违背伦理道德|不良价值导向|社会主义核心价值/;

    for (const rel of targetFiles) {
      const text = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      expect(text, `${rel} must contain zero age constraint words`).not.toMatch(
        forbiddenAgePattern,
      );
      expect(text, `${rel} must contain zero moral preaching words`).not.toMatch(
        forbiddenMoralPattern,
      );
    }
  });
});

describe('Wave 2D — 6. world-state-query.ts 工作台激活章节反剧透天花板 maxChapterOrdinal = k - 1', () => {
  it('computes maxChapterOrdinal = k - 1 for pre_chapter_baseline and k for include_current_chapter', () => {
    expect(resolveAntiSpoilerMaxChapterOrdinal({ activeChapterOrdinal: 5 })).toBe(4);
    expect(
      resolveAntiSpoilerMaxChapterOrdinal({
        activeChapterOrdinal: 18,
        horizonMode: 'pre_chapter_baseline',
      }),
    ).toBe(17);
    expect(
      resolveAntiSpoilerMaxChapterOrdinal({
        activeChapterOrdinal: 1,
        horizonMode: 'pre_chapter_baseline',
      }),
    ).toBe(0);
    expect(
      resolveAntiSpoilerMaxChapterOrdinal({
        activeChapterOrdinal: 5,
        horizonMode: 'include_current_chapter',
      }),
    ).toBe(5);
    expect(resolveAntiSpoilerMaxChapterOrdinal({})).toBeUndefined();
  });

  it('clamps queries to chapter k - 1 ceiling when rewinding from Chapter 18 back to Chapter 5, and blocks Chapter 1 spoilers', async () => {
    const storyTimeEndByChapterOrdinal = {
      1: 10,
      2: 20,
      3: 30,
      4: 40,
      5: 55,
      18: 200,
    };

    const patches: WorldPatch[] = [
      {
        id: 'p-ch2',
        sliceId: 'sl-2',
        subjectId: 'char-linye',
        storyTime: 18,
        path: '/status/mask',
        op: 'replace',
        value: 'hidden',
        axis: 'cognitive',
        source: 'derived',
      },
      {
        id: 'p-ch12-spoiler',
        sliceId: 'sl-12',
        subjectId: 'char-linye',
        storyTime: 120,
        path: '/status/mask',
        op: 'replace',
        value: 'unmasked_spoiler',
        axis: 'cognitive',
        source: 'derived',
      },
    ];

    mockPorts.getTool.mockImplementation((id: string) => ({ id }));
    mockPorts.executeGateway.mockImplementation(
      async ({ toolId, params }: { toolId: string; params: Record<string, unknown> }) => {
        if (toolId === 'query_world_slice') {
          return {
            title: 'world',
            output: '',
            metadata: {
              ok: true,
              completeness: 'qualified-sources',
              slices: [
                { chapterOrdinal: 2, patches: [patches[0]] },
                { chapterOrdinal: 12, patches: [patches[1]] },
              ],
              memory: {
                snapshot: {
                  subjects: [{ subjectId: 'char-linye', state: { mask: 'hidden' }, issueCount: 0 }],
                },
              },
            },
          };
        }
        if (toolId === 'build_world_snapshot') {
          const ats = Array.isArray(params.ats) ? (params.ats as number[]) : [params.at as number];
          return {
            title: 'snapshot',
            output: '',
            metadata: {
              ok: true,
              completeness: 'qualified-sources',
              snapshots: ats.map((at) => ({
                at,
                subjects: [{ subjectId: 'char-linye', state: { clampedAt: at }, issueCount: 0 }],
              })),
            },
          };
        }
        return {
          title: 'story',
          output: '截至第4章证据',
          metadata: { ok: true, diagnostics: { sdkNwm: { state: 'ready' } } },
        };
      },
    );

    // 切回第 5 章重修（k = 5 -> maxChapterOrdinal = 4，storyTime 上限锁死在 40）
    const sessionCh5 = makeWorldSession({
      activeChapterOrdinal: 5,
      horizonMode: 'pre_chapter_baseline',
      storyTimeEndByChapterOrdinal,
    });
    const visiblePatches = await fetchWorldPatchesViaTool('/test-project', sessionCh5);
    expect(visiblePatches).toEqual([patches[0]]);
    expect(mockPorts.executeGateway.mock.calls[0]?.[0]?.params).toMatchObject({
      withPatches: true,
      at: 40,
      maxChapterOrdinal: 4,
    });

    const singleSnap = await fetchWorldStateSnapshotViaTool('/test-project', 180, {
      session: sessionCh5,
    });
    expect(singleSnap?.subjects[0]?.state).toEqual({ clampedAt: 40 });

    const taskMem = await fetchTaskWorldMemoryViaTool('/test-project', {
      cardIds: ['char-linye'],
      query: '灰鸮马甲知情人',
      session: sessionCh5,
    });
    expect(taskMem.evidence?.text).toBe('截至第4章证据');

    // 切回第 1 章（k = 1 -> maxChapterOrdinal = 0）：写前空白基线，零后续剧透泄漏
    const sessionCh1 = makeWorldSession({
      activeChapterOrdinal: 1,
      horizonMode: 'pre_chapter_baseline',
      storyTimeEndByChapterOrdinal,
    });
    expect(await fetchWorldPatchesViaTool('/test-project', sessionCh1)).toEqual([]);
    expect(
      await fetchWorldStateSnapshotViaTool('/test-project', 10, { session: sessionCh1 }),
    ).toBeUndefined();
    expect(
      await fetchWorldStateSnapshotsViaTool('/test-project', [5, 10], { session: sessionCh1 }),
    ).toEqual([undefined, undefined]);
  });
});
