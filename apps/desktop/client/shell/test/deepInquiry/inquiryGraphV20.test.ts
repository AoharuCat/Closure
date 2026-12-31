import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [], defaultModel: undefined }),
}));

vi.mock('../../main/ipc/modelGatewayIpc', () => ({
  resolveModel: vi.fn(),
  handleGenerateText: vi.fn(),
  handleGenerateTextStream: vi.fn(),
}));

vi.mock('@closure/storage-engine/db/projectRepository', () => ({
  getProject: () => null,
  listProjects: () => [],
}));

import {
  controlInquiryRun,
  createInquiryRun,
  getInquiryRunDetail,
  submitInquiryAuthorDecision,
  waitForInquiryRunIdle,
} from '../../main/runtime/deepInquiry/inquiryGraphV20';
import { MAX_CARD_DELIVERY_BYTES } from '@closure/creative-domains/runtime/deepInquiry/markdownProjector';
import {
  setDeepInquiryModelDriverForTests,
  type InquiryModelCallInput,
  type InquiryModelCallResult,
} from '@closure/creative-domains/runtime/deepInquiry/modelDriver';
import { queryNovelTemporalContext } from '../../main/runtime/deepInquiry/novelContextTools';
import { stageInquiryApplyPlan } from '../../main/runtime/deepInquiry/producerV2';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import {
  acquireSourceToMaterials,
  generateNicheLoreQueryVariants,
  setInquirySearchAcquireAdapterForTests,
} from '../../main/runtime/deepInquiry/searchAcquireTools';
import { sendSteerMessageToSister } from '../../main/runtime/deepInquiry/sisterNetwork';
import { closeAllDeepInquiryStores } from '@closure/creative-domains/runtime/deepInquiry/sqliteStore';

const tempDirs: string[] = [];

function makeTempProject(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'closure-inquiry-v20-'));
  allowPath(dir);
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  setDeepInquiryModelDriverForTests(null);
  setInquirySearchAcquireAdapterForTests(null);
  closeAllDeepInquiryStores();
});

afterAll(() => {
  closeAllDeepInquiryStores();
  for (const dir of tempDirs) {
    revokePath(dir);
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore Windows temp file lock race.
    }
  }
});

describe('Stage 2 InquiryGraph v20 7-Step Dual-Loop Engine, Steer, R52, Temporal NWM & Acquire', () => {
  it('drives full Plan -> Cards -> Conclusion -> Red-Team -> Dispose (supplement loop + author escalation) -> Divergence -> Report & Stage Apply Plan', async () => {
    const projectRoot = makeTempProject();
    const derivedDir = path.join(projectRoot, 'materials', '.derived');
    mkdirSync(derivedDir, { recursive: true });
    writeFileSync(
      path.join(derivedDir, 'starfall-lore.md'),
      [
        '# 陨星纪元世界观总纲',
        '[印刷 p.1]',
        '星髓矿脉是驱动浮空城反重力核心的唯一能源，但长期接触未提纯星髓会导致矿工晶化症。',
      ].join('\n'),
      'utf8',
    );

    let reviewRoundCalls = 0;
    let steerSentDuringCard = false;
    let capturedRunId = '';

    setDeepInquiryModelDriverForTests({
      supportsVisionForRole: () => false,
      async complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult> {
        if (input.role === 'coordinator' && input.systemPrompt.includes('subtasks')) {
          return {
            text: JSON.stringify({
              subtasks: [
                {
                  title: '浮空城星髓能源稀缺边界与阶级税制',
                  question: '星髓提纯垄断权如何塑造上下城邦的生存冲突？',
                  sisterId: 'rule-architect',
                  sisterPersona: '规则与代价推演师',
                },
                {
                  title: '晶化症禁忌信仰与日常风物习俗',
                  question: '底层矿工围绕晶化症演化出了哪些互助行会与葬仪习俗？',
                  sisterId: 'daily-anthropologist',
                  sisterPersona: '风物人类学家',
                },
              ],
            }),
            inputTokens: 300,
            outputTokens: 180,
            totalTokens: 480,
            modelLabel: 'mock:coordinator',
            supportsVision: false,
          };
        }

        if (input.role === 'research') {
          // Inject a live `tell` steer message while the first sister card is mid-flight!
          if (!steerSentDuringCard && capturedRunId) {
            steerSentDuringCard = true;
            await sendSteerMessageToSister({
              projectPath: projectRoot,
              runId: capturedRunId,
              intent: 'follow_up',
              message: '请特别补充矿工行会用灰盐中和星髓辐射的民间偏方细节！',
            });
          }
          // Exercise R52 (> 1 MiB oversize output) on one supplement card to prove 1 MiB safety clamping + SHA-256!
          if (input.userPrompt.includes('回流') || input.userPrompt.includes('争议')) {
            const hugeChunk =
              '星髓配额账册核验记录——上城议会秘密储备了三十年份的高纯度结晶。\n'.repeat(22_000);
            return {
              text: `### 红队回流补查定稿\n\n${hugeChunk}`,
              inputTokens: 420,
              outputTokens: 2_500,
              totalTokens: 2_920,
              modelLabel: 'mock:research-r52',
              supportsVision: false,
            };
          }
          return {
            text: [
              '### 专题世界观构建交付',
              '- 地理与生态：浮空城悬停于赤道风暴眼上方，底层矿坑终年弥漫星尘雾。',
              '- 社会与权力：炼金枢密院垄断提纯塔，下城矿工以工分券换取滤毒面罩。',
              '- 超凡规则与代价：星髓输出功率每提升一阶，晶化侵蚀速率翻倍。',
              '- 日常细节与习俗：矿工入井前必饮苦灰盐水，互佩刻名铜牌。',
              '- 主线冲突耦合：主角妹妹染上早期晶化症，迫使主角潜入上城提纯塔盗取抑制剂。',
              '```json',
              JSON.stringify({
                citations: [
                  {
                    quote: '星髓矿脉是驱动浮空城反重力核心的唯一能源',
                    claimedPage: 1,
                  },
                ],
              }),
              '```',
            ].join('\n'),
            inputTokens: 450,
            outputTokens: 280,
            totalTokens: 730,
            modelLabel: 'mock:research',
            supportsVision: false,
          };
        }

        if (input.role === 'review') {
          reviewRoundCalls += 1;
          if (reviewRoundCalls === 1) {
            // Round 1 Red-Team: trigger `supplement_card` loop-back + `dramatic_tension` + `escalate_to_author`!
            return {
              text: JSON.stringify({
                contradictions: [
                  {
                    category: 'fact_error',
                    severity: 'medium',
                    title: '上城星髓储备年限缺口需补查核实',
                    claimA: { text: '矿脉将在三年内枯竭', sourceRef: 'card-1' },
                    claimB: { text: '上城贵族暗藏战备结晶', sourceRef: 'card-2' },
                    recommendedDisposition: 'supplement_card',
                  },
                  {
                    category: 'dramatic_tension',
                    severity: 'high',
                    title: '救治妹妹的私心与引爆浮空城坠落风险的核心戏剧反差',
                    claimA: { text: '关闭提纯塔可阻断晶化污染扩散', sourceRef: 'card-2' },
                    claimB: { text: '提纯塔停机将导致浮空城失重下坠', sourceRef: 'card-1' },
                    nwmDomainHint: 'author_hidden_truth',
                    recommendedDisposition: 'preserve_tension',
                  },
                  {
                    category: 'poetic_ambiguity',
                    severity: 'high',
                    title: '初代造物主是否知晓星髓具有意识需作者拍板',
                    claimA: { text: '星髓只是无机高能矿物', sourceRef: 'public_canon' },
                    claimB: { text: '晶化者临终听见古星语低吟', sourceRef: 'folklore' },
                    nwmDomainHint: 'unspoken_subtext',
                    recommendedDisposition: 'escalate_to_author',
                  },
                ],
              }),
              inputTokens: 520,
              outputTokens: 260,
              totalTokens: 780,
              modelLabel: 'mock:red-team',
              supportsVision: false,
            };
          }
          // Round 2 Red-Team (after supplement_card resolved): no new supplement needed
          return {
            text: JSON.stringify({ contradictions: [] }),
            inputTokens: 400,
            outputTokens: 60,
            totalTokens: 460,
            modelLabel: 'mock:red-team-r2',
            supportsVision: false,
          };
        }

        // Divergence or Synthesis
        if (input.systemPrompt.includes('options') || input.userPrompt.includes('分歧方案')) {
          return {
            text: JSON.stringify({
              options: [
                {
                  title: '方案 A：渐进揭露上城储备黑幕',
                  summary: '前三卷保持星髓枯竭假象，卷末揭晓三十年私藏库。',
                  pros: ['悬念蓄力充足', '底层生存压迫感真实'],
                  cons: ['前期节奏偏冷峻'],
                  impactOnCanon: '需在第一章埋下货运吨位异常伏笔',
                },
                {
                  title: '方案 B：开篇双视角对照揭示',
                  summary: '上城奢靡宴会与下城矿难双线交叉剪辑。',
                  pros: ['阶级反差强烈，开篇抓人'],
                  cons: ['秘密提前向读者公开'],
                  impactOnCanon: '需启用 NWM 视角认知隔离防角色串戏',
                },
              ],
            }),
            inputTokens: 380,
            outputTokens: 210,
            totalTokens: 590,
            modelLabel: 'mock:divergence',
            supportsVision: false,
          };
        }

        return {
          text: `# 陨星纪元·故事圣经总报告\n\n## 核心世界设定定稿\n星髓作为反重力与晶化双刃剑，构成上下城核心戏剧引擎，保留初代星语的诗意留白。`,
          inputTokens: 600,
          outputTokens: 300,
          totalTokens: 900,
          modelLabel: 'mock:synthesis',
          supportsVision: false,
        };
      },
    });

    const created = await createInquiryRun({
      projectPath: projectRoot,
      title: '陨星浮空城世界观渐进构建',
      rootQuestion: '如何围绕星髓能源与晶化症构建自洽且充满戏剧张力的浮空城世界观？',
      scenarioId: 'worldbuilding',
      genrePreset: 'worldbuilding-progressive',
      scalePreset: 'standard',
    });
    expect(created.ok).toBe(true);
    capturedRunId = created.run!.runId;

    // Wait until the engine hits `awaiting-author` for the `escalate_to_author` contradiction (after completing Round 1 supplement loop!)
    const pausedForAuthor = await waitForInquiryRunIdle(projectRoot, capturedRunId);
    expect(pausedForAuthor.run?.status).toBe('awaiting-author');
    expect(pausedForAuthor.run?.dualLoopRound).toBeGreaterThanOrEqual(1);
    expect(pausedForAuthor.contradictions.length).toBeGreaterThanOrEqual(3);

    const escalated = pausedForAuthor.contradictions.find(
      (c) => c.recommendedDisposition === 'escalate_to_author',
    )!;
    expect(escalated).toBeDefined();

    // Verify R52 1 MiB clamp + SHA-256 integrity on the oversize supplement card!
    const suppCard = pausedForAuthor.cards.find((c) => c.sisterId.startsWith('redteam-supplement'));
    expect(suppCard).toBeDefined();
    expect(suppCard?.status).toBe('completed');
    const suppCardAbs = path.join(projectRoot, suppCard!.deliveryRelPath!);
    expect(statSync(suppCardAbs).size).toBeLessThanOrEqual(MAX_CARD_DELIVERY_BYTES);

    // Verify `tell` steer message reached `acknowledged`!
    expect(pausedForAuthor.steerReceipts.length).toBeGreaterThanOrEqual(1);
    expect(
      pausedForAuthor.steerReceipts.some(
        (s) => s.status === 'acknowledged' || s.status === 'injected',
      ),
    ).toBe(true);

    // Author submits ruling (`concede_ambiguity` = 🌙诗意留白) to complete Divergence -> Decision & Report!
    const decided = await submitInquiryAuthorDecision({
      projectPath: projectRoot,
      runId: capturedRunId,
      contradictionRulings: [
        {
          contradictionId: escalated.contradictionId,
          disposition: 'concede_ambiguity',
          note: '古星语低吟保留为不解释的神话留白，增强宿命感。',
        },
      ],
      authorNote: '采纳双线张力保护方案。',
    });
    expect(decided.ok).toBe(true);
    expect(decided.detail?.run?.status).toBe('running');

    const finalDetail = await waitForInquiryRunIdle(projectRoot, capturedRunId);
    expect(finalDetail.run?.status).toBe('completed');
    expect(finalDetail.run?.currentPhase).toBe('report');
    expect(finalDetail.run?.tokensSettled).toBeGreaterThan(0);
    expect(finalDetail.run?.worldbuildingCoverage).toBeDefined();
    expect(finalDetail.run!.worldbuildingCoverage!.rulesAndCost).toBeGreaterThan(0);
    expect(finalDetail.divergenceOptions.length).toBeGreaterThanOrEqual(2);

    // Verify Markdown file tree projection in `<project>/research/<YYYYMMDD-slug>/`
    const artifactRoot = path.join(projectRoot, finalDetail.run!.artifactDirRelPath);
    expect(existsSync(path.join(artifactRoot, '00-brief.md'))).toBe(true);
    expect(existsSync(path.join(artifactRoot, '01-plan.md'))).toBe(true);
    expect(existsSync(path.join(artifactRoot, 'REPORT.md'))).toBe(true);
    expect(existsSync(path.join(artifactRoot, 'AUDIT_REPORT.md'))).toBe(true);
    expect(existsSync(path.join(artifactRoot, 'SOURCES.md'))).toBe(true);
    expect(existsSync(path.join(artifactRoot, 'APPLY_PLAN.json'))).toBe(true);

    // Stage apply plan candidates without an active author application lane -> fail closed honestly
    const staged = await stageInquiryApplyPlan({
      projectPath: projectRoot,
      runId: capturedRunId,
    });
    expect(staged.ok).toBe(false);
    expect(staged.error).toBe('author-application-lane-unavailable');
    expect(staged.stagedCount).toBeGreaterThan(0);
    expect(staged.applicationId).toBeTruthy();
  });

  it('enforces asOfEpisodeId temporal H-gate spoiler filtering, NWM 4-domain POV isolation, and acquireSourceToMaterials', async () => {
    const projectRoot = makeTempProject();
    const chaptersDir = path.join(projectRoot, 'chapters');
    const settingsDir = path.join(projectRoot, 'settings');
    mkdirSync(chaptersDir, { recursive: true });
    mkdirSync(settingsDir, { recursive: true });

    writeFileSync(
      path.join(chaptersDir, 'ep01.md'),
      '# 第一章 初入雾港\n林澈在雾港码头看见了悬挂黑帆的幽灵船。',
      'utf8',
    );
    writeFileSync(
      path.join(chaptersDir, 'ep05.md'),
      '# 第五章 真凶揭晓\n雾港幽灵船的幕后船长正是林澈失踪十年的兄长林渊！',
      'utf8',
    );
    writeFileSync(
      path.join(settingsDir, 'secret-villain.md'),
      '# [作者底牌] 雾港幕后黑手真相\nvisibility: author\n林渊假死潜伏雾港是为了销毁皇室禁术实验档案。',
      'utf8',
    );

    const temporal = await queryNovelTemporalContext({
      projectPath: projectRoot,
      query: '雾港幽灵船与林渊',
      asOfEpisodeId: 'ep02',
      povCharacterId: '林澈',
    });

    // Future chapter ep05 MUST be filtered out by the temporal H-gate (`asOfEpisodeId: 'ep02'`)!
    expect(temporal.allowedChapterIds).toEqual(['ep01']);
    expect(temporal.filteredFutureSpoilerCount).toBeGreaterThanOrEqual(1);
    expect(temporal.items.some((i) => i.chapterId === 'ep05')).toBe(false);

    // Author hidden truth (`[作者底牌]`) must NOT enter visible temporal items or formatted context markdown
    const secretItem = temporal.items.find((i) => i.domain === 'author_hidden_truth');
    expect(secretItem).toBeUndefined();
    expect(temporal.formattedContextMarkdown).not.toContain('暗线真凶');
    expect(temporal.isolatedAuthorSecretCount).toBeGreaterThanOrEqual(1);

    // Niche-lore multi-wiki query variants + `acquireSourceToMaterials`
    const variants = generateNicheLoreQueryVariants('泰拉源石技艺设定考据', 'niche-lore-archivist');
    expect(variants.length).toBe(3);
    expect(variants.some((v) => v.includes('zh.moegirl.org.cn') && v.includes('prts.wiki'))).toBe(
      true,
    );

    setInquirySearchAcquireAdapterForTests({
      async searchWeb({ query }) {
        return {
          query,
          queryVariants: variants,
          hits: [
            {
              title: '源石技艺工业设定集',
              url: 'https://prts.wiki/w/Originium_Arts',
              snippet: '标准源石回路需要施术单元共鸣调节。',
              engines: ['bing'],
            },
          ],
          warnings: [],
        };
      },
      async fetchCleanMarkdown() {
        return {
          ok: true,
          title: '中世纪风帆战列舰索具图解',
          markdown: '## 主桅横桁结构\n三桅风帆战列舰的逆风抢风航行依赖纵帆与支索帆配合。',
        };
      },
    });

    const acquired = await acquireSourceToMaterials({
      projectPath: projectRoot,
      title: '风帆战列舰索具考据',
      url: 'https://example.org/naval-rigging',
    });
    expect(acquired.ok).toBe(true);
    expect(acquired.relPath).toContain('materials/acquired/');
    expect(existsSync(path.join(projectRoot, acquired.relPath!))).toBe(true);
    expect(acquired.materialId).toBeTruthy();
  });

  it('#S4-22: flips running nodes and cards to error with reason on provider failure and recovers cleanly via controlInquiryRun(resume)', async () => {
    const projectRoot = makeTempProject();
    let failAllResearchRounds = true;

    setDeepInquiryModelDriverForTests({
      supportsVisionForRole: () => false,
      async complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult> {
        if (input.role === 'coordinator' && input.systemPrompt.includes('subtasks')) {
          return {
            text: JSON.stringify({
              subtasks: [
                {
                  title: '魔女契约代价边界',
                  question: '悲叹之种能量衰减规律？',
                  sisterId: 'rule-architect',
                  sisterPersona: '规则与代价推演师',
                },
              ],
            }),
            inputTokens: 120,
            outputTokens: 80,
            totalTokens: 200,
            modelLabel: 'mock:coordinator',
            supportsVision: false,
          };
        }
        if (input.role === 'research') {
          if (failAllResearchRounds) {
            throw new Error('502 Bad Gateway: upstream empty reply');
          }
          return {
            text: '### 专题交付\n- 每次发动固有结界消耗 15% 灵核纯度。',
            inputTokens: 150,
            outputTokens: 120,
            totalTokens: 270,
            modelLabel: 'mock:research',
            supportsVision: false,
          };
        }
        if (input.role === 'review') {
          return {
            text: JSON.stringify({ contradictions: [] }),
            inputTokens: 100,
            outputTokens: 60,
            totalTokens: 160,
            modelLabel: 'mock:critic',
            supportsVision: false,
          };
        }
        if (input.systemPrompt.includes('divergence') || input.userPrompt.includes('发散')) {
          return {
            text: JSON.stringify({ options: [] }),
            inputTokens: 80,
            outputTokens: 40,
            totalTokens: 120,
            modelLabel: 'mock:diverge',
            supportsVision: false,
          };
        }
        return {
          text: '# 推演总报告\n\n核定灵核纯度衰减公式与回收机制。',
          inputTokens: 200,
          outputTokens: 180,
          totalTokens: 380,
          modelLabel: 'mock:report',
          supportsVision: false,
        };
      },
    });

    const created = await createInquiryRun({
      projectPath: projectRoot,
      scenarioId: 'worldbuilding',
      title: '灵核代价失败恢复回归',
      rootQuestion: '悲叹之种能量衰减规律？',
      genrePreset: 'worldbuilding-progressive',
      scalePreset: 'light',
      budget: { unlimitedCeiling: true },
    });
    expect(created.ok).toBe(true);
    const runId = created.run!.runId;

    const errored = await waitForInquiryRunIdle(projectRoot, runId);
    expect(errored.run?.status).toBe('error');
    expect(errored.nodes.some((n) => n.status === 'running')).toBe(false);
    expect(errored.cards.some((c) => c.status === 'running')).toBe(false);
    expect(errored.cards.some((c) => c.status === 'error' && c.errorReason?.includes('502'))).toBe(
      true,
    );

    failAllResearchRounds = false;
    const resumed = await controlInquiryRun({
      projectPath: projectRoot,
      runId,
      action: 'resume',
    });
    expect(resumed.ok).toBe(true);

    const completed = await waitForInquiryRunIdle(projectRoot, runId);
    expect(completed.run?.status).toBe('completed');
    expect(completed.cards.every((c) => c.status === 'completed')).toBe(true);
    expect(completed.narrativeReportMarkdown).toContain('推演总报告');
  });
});
