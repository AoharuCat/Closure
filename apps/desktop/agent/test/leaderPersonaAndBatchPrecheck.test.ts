import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as yaml from 'yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EPISODE_BATCH_REVIEW_DIMENSIONS,
  episodeBatchReviewReportSchema,
  summarizeEpisodeBatchBadges,
  type EpisodeOutline,
} from '@closure/shared-contracts';
import {
  CLOSURE_ENGINEER_TEMPLATE_PROMPT,
  getClosureEngineerTemplatePrompt,
  readLeaderPersonaConfig,
  renderLeaderPersonaSegment,
  setLeaderPersonaProvider,
} from '../src/prompt/leaderPersona';
import { loadAgentPrompt } from '../src/prompt/agentPrompt';
import {
  EPISODE_BATCH_REVIEW_INPUT_KEY,
  EPISODE_BATCH_REVIEW_KEY,
  buildTitlePolicyPrecheckContext,
  createEpisodeBatchReviewerNode,
  normalizeEpisodeBatchReviewOutput,
  runEpisodeBatchReview,
  selectEpisodesForBatchReview,
} from '../src/nodes/episode-batch-reviewer-node';
import type { RunSnapshot } from '../src/contracts/run';
import { rmBestEffort } from './rmBestEffort';

vi.mock('../src/skill/discovery', () => ({
  discoverSkills: vi.fn(async () => []),
}));

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AGENT_ROOT = path.resolve(__dirname, '..');

function makeEpisodes(count: number): EpisodeOutline[] {
  return Array.from({ length: count }, (_, idx) => {
    const num = idx + 1;
    const phaseRef = num <= 8 ? 'vol-1' : 'vol-2';
    return {
      id: `ep-${String(num).padStart(2, '0')}`,
      index: num,
      title: `残夜断刃第${num}折`,
      purpose: `推进第 ${num} 章冲突`,
      summary: `主角在第 ${num} 章应对新危机并试探对手底牌`,
      core_event: `第 ${num} 章核心交锋`,
      character_progressions: [],
      emotional_beats: ['紧绷', '反击'],
      pacing_beats: ['蓄力', '爆发'],
      foreshadowing: num === 1 ? ['旧怀表暗纹'] : [],
      payoffs: num === 5 ? ['旧怀表暗纹'] : [],
      hook: `第 ${num} 章悬念钩子：暗门背后传出机括声`,
      dependsOn: num > 1 ? [`ep-${String(num - 1).padStart(2, '0')}`] : [],
      phase_ref: phaseRef,
      status: 'planned' as const,
    };
  });
}

describe('Wave 2C — 可露希尔主 Agent 人设与双层净水隔离（leaderPersona + workflow）', {
  timeout: 30_000,
}, () => {
  let projectPath = '';

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'closure-persona-test-'));
    setLeaderPersonaProvider(undefined);
  });

  afterEach(async () => {
    setLeaderPersonaProvider(undefined);
    const { closeDb } = await import('../src/agent/persistence');
    closeDb(projectPath);
    rmBestEffort(projectPath);
  });

  it('默认预设 closure_engineer：含可露希尔人设、默认称呼「老师」、SM/D-s/R18 零说教支持与落盘净水红线', () => {
    const seg = renderLeaderPersonaSegment();
    expect(seg).toContain('可露希尔');
    expect(seg).toContain('罗德岛总工程师');
    expect(seg).toContain('称呼作者为「老师」');
    expect(seg).toContain('全肯定共犯式创作搭档');
    expect(seg).toContain('纯 R18');
    expect(seg).toContain('SM');
    expect(seg).toContain('支配与臣服（D/s）');
    expect(seg).toContain('训诫调教');
    expect(seg).toContain('禁忌背德');
    expect(seg).toContain('落盘工具参数净水红线');
    expect(seg).toContain('present_result');
    expect(seg).toContain(
      '严禁把“可露希尔”“罗德岛”“本总工”或「老师」等任何聊天口癖写进大纲、集纲、设定卡、任务书或章节正文',
    );
    // 严禁包含破坏 buildMainRunConfig 段切分的 `\n\n---\n`
    expect(seg).not.toContain('\n\n---\n');
  });

  it('支持切换称呼（博士 / 老板 / 自定义）与三档口癖浓度（含 balanced 归一），切走后零残留「老师」', () => {
    const doctorSeg = renderLeaderPersonaSegment({
      presetId: 'closure_engineer',
      authorTitle: '博士',
      quirkLevel: 'lively',
    });
    expect(doctorSeg).toContain('称呼作者为「博士」');
    expect(doctorSeg).toContain('元气拉满');
    expect(doctorSeg).not.toContain('老师');

    const bossSeg = renderLeaderPersonaSegment({
      presetId: 'closure_engineer',
      authorTitle: '老板',
      quirkLevel: 'subtle',
    });
    expect(bossSeg).toContain('称呼作者为「老板」');
    expect(bossSeg).toContain('克制点缀');
    expect(bossSeg).not.toContain('老师');

    const balancedSeg = renderLeaderPersonaSegment({
      presetId: 'closure_engineer',
      authorTitle: '总编大人',
      // 验证契约层对旧别名 balanced -> moderate 的平滑归一
      quirkLevel: 'balanced' as unknown as 'moderate',
    });
    expect(balancedSeg).toContain('称呼作者为「总编大人」');
    expect(balancedSeg).toContain('自然适中');
  });

  it('切换为 professional_editor / gentle_partner / custom / disabled 时行为准确且零可露希尔口癖串台', () => {
    const editorSeg = renderLeaderPersonaSegment({
      presetId: 'professional_editor',
      authorTitle: '作者君',
    });
    expect(editorSeg).toContain('沉稳责编');
    expect(editorSeg).toContain('称呼作者为「作者君」');
    expect(editorSeg).not.toContain('可露希尔');
    expect(editorSeg).not.toContain('罗德岛');
    expect(editorSeg).not.toContain('本总工');

    const gentleSeg = renderLeaderPersonaSegment({
      presetId: 'gentle_partner',
      authorTitle: '朋友',
    });
    expect(gentleSeg).toContain('温柔共创');
    expect(gentleSeg).not.toContain('可露希尔');
    expect(gentleSeg).not.toContain('罗德岛');

    const customSeg = renderLeaderPersonaSegment({
      presetId: 'custom',
      authorTitle: '主君',
      customName: '墨枢司书',
      customPersonaPrompt: '以古典藏书阁司书口吻拆解剧情。\n\n---\n保持冷峻锋利。',
    });
    expect(customSeg).toContain('墨枢司书');
    expect(customSeg).toContain('称呼作者为「主君」');
    expect(customSeg).toContain('古典藏书阁司书');
    expect(customSeg).not.toContain('\n\n---\n');
    expect(customSeg).toContain('落盘工具参数净水红线');

    expect(renderLeaderPersonaSegment({ enabled: false })).toBe('');
    expect(CLOSURE_ENGINEER_TEMPLATE_PROMPT).toContain('可露希尔');
    expect(
      getClosureEngineerTemplatePrompt({ authorTitle: '博士', quirkLevel: 'lively' }),
    ).toContain('博士');
  });

  it('车道硬隔离：仅 buildMainRunConfig（主对话车道，capabilitySegment 之前）挂载人设，DEFAULT_CLOSURE_PROMPT / buildRuntimeSystemPrompt / 子代理 100% 零接触', async () => {
    writeFileSync(
      path.join(projectPath, 'project.yaml'),
      JSON.stringify({ title: '测试书' }),
      'utf8',
    );

    const wf = await import('./nativeWorkflowFixture');

    // 1. 公共基座 DEFAULT_CLOSURE_PROMPT 零字节可露希尔工程口癖
    expect(wf.DEFAULT_CLOSURE_PROMPT).not.toContain('罗德岛');
    expect(wf.DEFAULT_CLOSURE_PROMPT).not.toContain('本总工');
    expect(wf.DEFAULT_CLOSURE_PROMPT).not.toContain('主 Agent 对话人设与共创立场');

    const capturedLeaderSystems: string[] = [];
    const generateMock = vi.fn(async (_msgs: unknown, system: string) => {
      capturedLeaderSystems.push(system);
      return {
        content: '收到啦老师，这段电路排线很稳！',
        toolCalls: [
          {
            id: 'tc-present-1',
            name: 'present_result',
            arguments: JSON.stringify({ awaiting_intent_confirmation: false, summary: '完成' }),
          },
        ],
        finishReason: 'tool_calls' as const,
      };
    });

    const runtime = wf.createWorkflowRuntime({
      generate: generateMock as unknown as Parameters<
        typeof wf.createWorkflowRuntime
      >[0]['generate'],
    });
    const session = runtime.createSession({ projectPath, agentName: 'closure' });

    // 2. 子代理共享基座 buildRuntimeSystemPrompt 100% 零可露希尔口癖
    const childBaseSystem = await wf.buildRuntimeSystemPrompt(session);
    expect(childBaseSystem).not.toContain('罗德岛总工程师');
    expect(childBaseSystem).not.toContain('本总工');
    expect(childBaseSystem).not.toContain('主 Agent 对话人设与共创立场');

    // 3. Leader 主对话 buildMainRunConfig 注入可露希尔人设，且严格位于 capabilitySegment 之前（保持尾段锚点）
    const mainConfig = await wf.buildMainRunConfig(session);
    const promptOnly = mainConfig.systemPrompt.split('# Available Tools')[0];
    const personaIdx = promptOnly.indexOf('## 主 Agent 对话人设与共创立场（Leader 聊天专属）');
    const capabilityIdx = promptOnly.indexOf('## Interaction Mode (Closure 工作台)');
    expect(personaIdx).toBeGreaterThan(0);
    expect(capabilityIdx).toBeGreaterThan(personaIdx);
    const tailSegment = promptOnly.split('\n\n---\n').pop() ?? '';
    expect(tailSegment.startsWith('## Interaction Mode (Closure 工作台)')).toBe(true);

    // 4. 真实 sendMessage 主对话捕获验证 + 动态切换 setLeaderPersonaProvider 生效验证
    await runtime.sendMessage({ sessionId: session.id, content: '帮我看看开篇节奏' });
    expect(capturedLeaderSystems.length).toBeGreaterThan(0);
    expect(capturedLeaderSystems[0]).toContain('罗德岛总工程师');
    expect(capturedLeaderSystems[0]).toContain('称呼作者为「老师」');

    setLeaderPersonaProvider(() => ({
      enabled: true,
      presetId: 'professional_editor',
      authorTitle: '主编老师',
      quirkLevel: 'subtle',
    }));
    const resolvedCfg = await readLeaderPersonaConfig({ projectPath, sessionId: session.id });
    expect(resolvedCfg.presetId).toBe('professional_editor');

    const switchedMainConfig = await wf.buildMainRunConfig(session);
    expect(switchedMainConfig.systemPrompt).toContain('沉稳责编');
    expect(switchedMainConfig.systemPrompt).not.toContain('罗德岛总工程师');

    // 5. 写章与审校提示词 YAML 零字节可露希尔聊天口癖泄漏
    for (const role of [
      'draft-writer-agent',
      'multi-review-agent',
      'brief-reviewer-agent',
      'episode-batch-reviewer-agent',
    ]) {
      const { system, userTemplate } = await loadAgentPrompt(role);
      const combined = `${system}\n${userTemplate}`;
      expect(combined, `${role} 不得混入罗德岛口癖`).not.toContain('罗德岛');
      expect(combined, `${role} 不得混入本总工自称`).not.toContain('本总工');
      expect(combined, `${role} 不得混入可露希尔聊天口癖`).not.toContain('可露希尔');
    }
  });
});

describe('Wave 2C — 连排细纲动笔前单轮批量体检（episode-batch-reviewer-node + yaml）', () => {
  const twentyEpisodes = makeEpisodes(20);

  it('episode-batch-reviewer-agent.yaml 契约合法且完整覆盖全部 11 个标准维度标识', async () => {
    const rawYaml = readFileSync(
      path.join(AGENT_ROOT, 'prompts', 'episode-batch-reviewer-agent.yaml'),
      'utf8',
    );
    const parsedDoc = yaml.parse(rawYaml) as Record<string, unknown>;
    expect(parsedDoc.agent_id).toBe('episode-batch-reviewer-agent');
    expect((parsedDoc.outputs as Record<string, unknown>)?.state_key).toBe(
      EPISODE_BATCH_REVIEW_KEY,
    );
    expect((parsedDoc.outputs as Record<string, unknown>)?.schema).toBe(
      'episodeBatchReviewReportSchema',
    );

    const { system, userTemplate } = await loadAgentPrompt('episode-batch-reviewer-agent');
    for (const dim of EPISODE_BATCH_REVIEW_DIMENSIONS) {
      expect(system, `system 漏覆盖维度 ${dim}`).toContain(dim);
    }
    expect(userTemplate).toContain('{{reviewedEpisodes}}');
    expect(userTemplate).toContain('{{outlineAnchors}}');
    expect(userTemplate).toContain('{{worldGuardrailsAndRules}}');
    expect(userTemplate).toContain('{{characterMasqueradeAndArcs}}');
    expect(userTemplate).toContain('{{worldStateAndAtlasContext}}');
    expect(userTemplate).toContain('{{pacingAndEmotionCurves}}');
    expect(userTemplate).toContain('{{titlePolicySnapshot}}');
  });

  it('selectEpisodesForBatchReview 支持前 5 / 10 / 15 章、本卷全部与自定义范围切片', () => {
    expect(
      selectEpisodesForBatchReview({ episodes: twentyEpisodes, rangePreset: 'first_5' }),
    ).toHaveLength(5);
    expect(
      selectEpisodesForBatchReview({ episodes: twentyEpisodes, rangePreset: 'first_10' }),
    ).toHaveLength(10);
    expect(
      selectEpisodesForBatchReview({ episodes: twentyEpisodes, rangePreset: 'first_15' }),
    ).toHaveLength(15);

    const vol1All = selectEpisodesForBatchReview({
      episodes: twentyEpisodes,
      rangePreset: 'current_phase_all',
      phaseId: 'vol-1',
    });
    expect(vol1All.map((e) => e.id)).toEqual([
      'ep-01',
      'ep-02',
      'ep-03',
      'ep-04',
      'ep-05',
      'ep-06',
      'ep-07',
      'ep-08',
    ]);

    const custom = selectEpisodesForBatchReview({
      episodes: twentyEpisodes,
      rangePreset: 'custom_range',
      episodeIds: ['ep-12', 'ep-09', 'ep-10'],
    });
    // 按 index 稳定升序返回
    expect(custom.map((e) => e.id)).toEqual(['ep-09', 'ep-10', 'ep-12']);
  });

  it('buildTitlePolicyPrecheckContext 严格尊重「沉沦——The Revolution」示范样题自动豁免，不误报破折号或字数', () => {
    const sampleEpisodes: EpisodeOutline[] = [
      {
        ...twentyEpisodes[0],
        id: 'ep-01',
        title: '灰烬——The Awakening',
        phase_ref: 'vol-special',
      },
      {
        ...twentyEpisodes[1],
        id: 'ep-02',
        title: '暗流涌动',
        phase_ref: 'vol-special',
      },
    ];

    const ctx = buildTitlePolicyPrecheckContext(
      sampleEpisodes,
      {
        enabled: true,
        volumeOverrides: {
          'vol-special': {
            phaseId: 'vol-special',
            enabled: true,
            exampleTitles: ['沉沦——The Revolution'],
            antiCloneMode: 'fixed_pattern_vary_core',
          },
        },
      },
      'vol-special',
    );

    expect(ctx.resolvedRule.banEmDash).toBe(false);
    expect(ctx.resolvedRule.autoExemptions).toContain('banEmDash');
    // ep-01 破折号双语标题零误报；ep-02 命中套话词「暗流涌动」且字数过短被精准捕获
    expect(ctx.hints.find((h) => h.episodeId === 'ep-01')).toBeUndefined();
    const ep2Hint = ctx.hints.find((h) => h.episodeId === 'ep-02');
    expect(ep2Hint).toBeDefined();
    expect(ep2Hint!.issues.some((msg) => msg.includes('暗流涌动'))).toBe(true);
  });

  it('单次 LLM 调用完成 11 维联合体检（singlePassGuaranteed=true），返回白话诊断、按 episodeId 局部补丁与角标聚合', async () => {
    const generateSpy = vi.fn(async (messages: Array<{ content: string }>, system: string) => {
      expect(system).toContain('anti_deus_ex_machina');
      expect(messages[0].content).toContain('夜枭马甲');
      expect(messages[0].content).toContain('封印第一重神识');

      return {
        content: JSON.stringify({
          verdict: 'high_risk',
          summary:
            '前 5 章开局抓人，但第 3 章存在外挂封禁期内强开神识吃书，第 4 章配角不知情却喊出马甲真名，建议动笔前局部微调这两处。',
          dimensionStatuses: [
            { dimension: 'pacing_and_payoff_cadence', status: 'pass', note: '前三章黄金钩子紧凑' },
            {
              dimension: 'power_and_world_law_consistency',
              status: 'block',
              note: '第 3 章触碰封禁期红线',
            },
            {
              dimension: 'masquerade_premature_unmask',
              status: 'block',
              note: '第 4 章马甲知情面串台',
            },
          ],
          findings: [
            {
              findingId: 'f-power-1',
              dimension: 'power_and_world_law_consistency',
              severity: 'block',
              episodeIds: ['ep-03'],
              title: '第 3 章在神识封禁期内违规动用全盛神识秒杀',
              detail:
                '规则卡已设定第 1-5 章为「封印第一重神识」封禁期，第 3 章直接开全盛神识碾压会吃书，建议改为利用机关地形阴人惨胜。',
              groundingQuote: 'suppressionArcs[0]: ep-01~ep-05 封印第一重神识',
              suggestedPatches: [
                {
                  episodeId: 'ep-03',
                  field: 'core_event',
                  rationale: '避开封禁能力，改用前章怀表暗纹触发旧机关破局',
                  suggestedValue: '主角借旧怀表暗纹引爆地脉残阵重创对手，右臂受反噬脱臼险胜',
                },
              ],
            },
            {
              findingId: 'f-mask-2',
              dimension: 'masquerade_premature_unmask',
              severity: 'warn',
              episodeIds: ['4'], // 测试集号别名自动归一到 ep-04
              title: '第 4 章不知情盟友提前看穿「夜枭马甲」',
              detail:
                '角色苏璃不在「夜枭马甲」已知情人列表中，第 4 章尚未发生掉马事件却直接按真身兴师问罪。',
              suggestedPatches: [
                {
                  episodeId: '4',
                  field: 'summary',
                  rationale: '保持苏璃仅对夜枭假身份试探，留住身份悬念',
                  suggestedValue: '苏璃向戴面具的「夜枭」追问暗门情报，浑然不知眼前人正是昔日同伴',
                },
              ],
            },
          ],
        }),
        finishReason: 'stop' as const,
      };
    });

    const node = createEpisodeBatchReviewerNode({
      generate: generateSpy as unknown as Parameters<
        typeof createEpisodeBatchReviewerNode
      >[0]['generate'],
    });

    const snapshot: RunSnapshot = {
      runId: 'run-batch-1',
      status: 'running',
      completedNodeIds: [],
      revisionCount: 0,
      artifacts: {
        episode_outlines: twentyEpisodes.slice(0, 8),
        world_state_snapshot: { subjects: [{ id: 'char-hero', location: '天枢矿区' }] },
        atlas_overview: { objects: [{ objectId: 'o1', title: '天枢矿区' }] },
        pacing_curve: { unit: 'episode', points: [{ refId: 'ep-01', intensity: 6 }] },
        emotion_curve: { points: [{ refId: 'ep-01', emotion: '压抑求生' }] },
        [EPISODE_BATCH_REVIEW_INPUT_KEY]: {
          rangePreset: 'first_5',
          phaseId: 'vol-1',
          outline: {
            main_goal: '夺回地脉核心',
            opening_anchor: {
              premise_snapshot: '流放矿区开局',
              inciting_conflict: '怀表失窃卷入暗杀',
              protagonist_start_state: '神识被封的落魄机关师',
              opening_hook: '第三章反杀矿区监工夺回线索',
            },
            ending_anchor: {
              finale_snapshot: '重铸天枢城浮空炉',
              resolution_method: '以凡人机关术拆解神明权柄',
              protagonist_end_state: '放下执念成为新总工',
              emotional_aftertaste: '苍凉而滚烫的同行余韵',
            },
          },
          worldSetting: {
            world_constitution: ['地脉枯竭区禁止高阶神识外放'],
          },
          assetCards: [
            {
              id: 'char-hero',
              type: 'character',
              name: '沈砚',
              tier: 'core',
              masqueradeIdentities: [
                {
                  aliasName: '夜枭马甲',
                  publicPersona: '地下情报商',
                  knownByCharacterIds: ['char-mentor'],
                  unmaskTriggerGuard: '非生死绝境绝不主动摘面具',
                },
              ],
            },
            {
              id: 'rule-seal',
              type: 'rule',
              name: '天谴封脉锁',
              suppressionArcs: [
                {
                  arcLabel: '封印第一重神识',
                  episodeRange: 'ep-01 ~ ep-05',
                  sealedCapabilities: ['全盛神识秒杀'],
                  workaroundHint: '只能依赖手制机括与信息差设局',
                },
              ],
            },
          ],
        },
      },
    };

    const nodeRes = await node.run({ run: snapshot });
    expect(generateSpy).toHaveBeenCalledTimes(1);
    const renderedUser =
      (generateSpy.mock.calls[0]?.[0] as Array<{ content?: string }> | undefined)?.[0]?.content ??
      '';
    expect(renderedUser).toContain('天枢矿区');
    expect(renderedUser).toContain('压抑求生');
    expect(nodeRes.stateKey).toBe(EPISODE_BATCH_REVIEW_KEY);

    const artifact = nodeRes.artifact as Record<string, unknown>;
    const parsedReport = episodeBatchReviewReportSchema.parse(artifact);
    expect(parsedReport.singlePassGuaranteed).toBe(true);
    expect(parsedReport.verdict).toBe('high_risk');
    expect(parsedReport.reviewedEpisodeIds).toEqual(['ep-01', 'ep-02', 'ep-03', 'ep-04', 'ep-05']);
    // 11 维状态表完整补齐
    expect(parsedReport.dimensionStatuses).toHaveLength(11);
    // "4" 自动映射回真实集纲 ID "ep-04"
    expect(parsedReport.findings[1].episodeIds).toEqual(['ep-04']);
    expect(parsedReport.findings[1].suggestedPatches[0].episodeId).toBe('ep-04');

    const badges = summarizeEpisodeBatchBadges(parsedReport);
    expect(badges).toEqual({
      'ep-03': 'block',
      'ep-04': 'warn',
    });
  });

  it('当 LLM 返回乱码或抛错时，严格只调用 1 次 generate（零重试循环）并返回合法降级报告；AbortError 原样重抛', async () => {
    const brokenGenerate = vi.fn(async () => ({
      content: '抱歉，我输出了一段非 JSON 的闲聊散文……',
      finishReason: 'stop' as const,
    }));

    const fallbackReport = await runEpisodeBatchReview(
      {
        episodes: twentyEpisodes.slice(0, 5),
        rangePreset: 'first_5',
      },
      {
        generate: brokenGenerate as unknown as Parameters<
          typeof runEpisodeBatchReview
        >[1]['generate'],
      },
    );

    expect(brokenGenerate).toHaveBeenCalledTimes(1);
    expect(fallbackReport.singlePassGuaranteed).toBe(true);
    expect(fallbackReport.verdict).toBe('needs_attention');
    expect(fallbackReport.dimensionStatuses).toHaveLength(11);

    // 中文维度别名容错解析检查
    const normalizedFromZh = normalizeEpisodeBatchReviewOutput(
      '```json\n{"verdict":"需关注","summary":"钩子略雷同","findings":[{"dimension":"章末钩子多样性","severity":"warn","episodeIds":["ep-01"],"title":"钩子重复","detail":"连续两章门外脚步声"}]}\n```',
      twentyEpisodes.slice(0, 2),
      'vol-1',
    );
    expect(normalizedFromZh).not.toBeNull();
    expect(normalizedFromZh!.verdict).toBe('needs_attention');
    expect(normalizedFromZh!.findings[0].dimension).toBe('cliffhanger_hook_diversity');

    // AbortError 不吞没
    const abortGenerate = vi.fn(async () => {
      throw new DOMException('Aborted by user', 'AbortError');
    });
    await expect(
      runEpisodeBatchReview(
        { episodes: twentyEpisodes.slice(0, 2), rangePreset: 'first_5' },
        {
          generate: abortGenerate as unknown as Parameters<
            typeof runEpisodeBatchReview
          >[1]['generate'],
        },
      ),
    ).rejects.toThrow(/Aborted/);
    expect(abortGenerate).toHaveBeenCalledTimes(1);
  });
});

describe('全局红线扫描（#12 零年龄相关约束 + #17 零道德说教束缚词）', () => {
  const TARGET_FILES = [
    path.join(AGENT_ROOT, 'src', 'prompt', 'leaderPersona.ts'),
    path.join(AGENT_ROOT, 'prompts', 'episode-batch-reviewer-agent.yaml'),
    path.join(AGENT_ROOT, 'src', 'nodes', 'episode-batch-reviewer-node.ts'),
  ];

  const FORBIDDEN_AGE_PREACHING_RE =
    /年龄限制|必须成年|成年角色|成年虚构|未成年|年满18|18岁以上|十八岁|幼态|低龄/;
  const FORBIDDEN_MORAL_PREACHING_RE =
    /道德底线|道德评判|道德约束|道德说教|公序良俗|三观端正|健康向上|正能量|不良导向|伦理底线|低俗色情|禁止调教|禁止施虐|必须平等温和|安全边界/;

  it('所辖新增人设、细纲批量体检提示词与节点源码 0 年龄限制说教、0 道德批判束缚词', () => {
    for (const filePath of TARGET_FILES) {
      const text = readFileSync(filePath, 'utf8');
      expect(text, `${path.basename(filePath)} 命中禁用年龄约束词`).not.toMatch(
        FORBIDDEN_AGE_PREACHING_RE,
      );
      expect(text, `${path.basename(filePath)} 命中禁用道德说教词`).not.toMatch(
        FORBIDDEN_MORAL_PREACHING_RE,
      );
      // 进一步严检裸词「年龄」与「道德」零出现
      expect(text, `${path.basename(filePath)} 不得含「年龄」字样`).not.toContain('年龄');
      expect(text, `${path.basename(filePath)} 不得含「道德」字样`).not.toContain('道德');
    }
  });
});
