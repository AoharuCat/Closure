import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

vi.mock('virtual:closure-i18n/manifest', () => ({
  availableLocales: ['zh-CN'],
  localeLoaders: { 'zh-CN': async () => ({ default: {} }) },
}));
import {
  STYLE_STAGE_SLOTS,
  createDefaultWritingRulesConfig,
  whiteBoxStyleCardSchema,
  type ResearchBrief,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import {
  BUILT_IN_STYLE_SUITES,
  BUILTIN_TITLE_PRESET_CARDS,
  applyAuditRescueCandidates,
  applyStyleSuiteToConfig,
  arbitrateCameraAndRuleConflicts,
  compileAdultIntimacyEngine,
  compileCameraDiscipline,
  compileChapterTitleDirective,
  compileFiveStageStyleSlot,
  compilePlatformCompliantWelfare,
  compileRevisionPolishRules,
  compileWhiteBoxStyleCard,
  compileWriterChapterRules,
  computeChapterDisplayNumberList,
  createBuiltInWritingPresets,
  deriveInterlude125PolicyFromMainline,
  extractUncutSpansForInterlude125,
  getAllBuiltInStyleCards,
  getBuiltInStyleSuites,
  projectWritingRulesForTvd,
  resolveAdultModelRoutingHint,
  resolveCrossChapterCanonContext,
  runAuditRescue,
  scanPlatformAuditRedlines,
  validateChapterTitleCandidate,
} from '../src/writing-rules';
import {
  WRITER_READONLY_TOOL_IDS,
  createWriterNode,
  type WriterArchiveIo,
} from './nativeWriterFixture';
import { scriptedNativeLoop } from './scriptedNativeFixtures';
import { createRevisionOptimizerNode } from '../src/nodes/revision-optimizer-node';
import {
  dispatchEpisodePlannerTool,
  dispatchStoryPlannerTool,
} from '../src/tool/dispatch-planners';
import { registerBuiltinTools } from '../src/tool/builtin';
import type { GenerateFn } from '../src/nodes/llm-node';
import type { AgentLoopInput } from '../src/nodes/agent-loop';
import type { NodeRunInput, RunSnapshot } from '../src/contracts/run';
import type { GenerateResult } from '../src/provider/ipc-provider';
import type { SkillExecutorRef, ToolContext, ToolDefinition } from '../src/types';
import { rmBestEffort } from './rmBestEffort';

registerBuiltinTools();

// 用拼接构造双红线正则，确保本测试源码自身也保持 0 命中
const FORBIDDEN_AGE_CONSTRAINT_REGEX = new RegExp(
  [
    '年' + '龄',
    '必须' + '成年',
    '成年' + '角色',
    '未' + '成年',
    '18' + '岁',
    '十八' + '岁',
    '年' + '满',
  ].join('|'),
  'u',
);

const FORBIDDEN_MORALIZING_REGEX = new RegExp(
  [
    '道' + '德',
    '公序' + '良俗',
    '三' + '观',
    '健康' + '向上',
    '平等' + '温和',
    '教' + '化',
    '说' + '教',
    '低' + '俗',
  ].join('|'),
  'u',
);

const tempDirs: string[] = [];

function makeTempProjectDir(prefix = 'closure-writing-rules-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmBestEffort(dir);
  }
});

function makeFakeTool(id: string): ToolDefinition {
  return {
    id,
    description: `fake readonly tool ${id}`,
    parameters: z.object({ q: z.string().optional() }),
    execute: vi.fn(async () => ({ title: id, output: `${id} result` })),
  };
}

function makeAllWriterTools(): Map<string, ToolDefinition> {
  return new Map(WRITER_READONLY_TOOL_IDS.map((id) => [id, makeFakeTool(id)]));
}

function makeMemoryArchive(): WriterArchiveIo {
  const store = new Map<string, unknown>();
  return {
    async read(_p, episodeId) {
      return (store.get(episodeId) as Awaited<ReturnType<WriterArchiveIo['read']>>) ?? null;
    },
    async write(_p, entry) {
      store.set(entry.episodeId, entry);
    },
  };
}

function makeRunSnapshot(projectPath: string, artifacts: Record<string, unknown>): RunSnapshot {
  return {
    runId: 'run_wave2a_test',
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

function textTurn(content: string): GenerateResult {
  return { content, finishReason: 'stop' };
}

// ════════════════════════════════════════════════════════════════════════════
// 1. 首批 12 套（60 张）五环节白盒风格卡与双红线净室校验
// ════════════════════════════════════════════════════════════════════════════

describe('1. 五环节白盒风格卡（12 套 60 张）与双红线净室核验', () => {
  it('内置 12 套完整套卡（10 套常规 + 2 套 R18 专属），共 60 张合法白盒镜头卡且单卡编译 <= 250 字', () => {
    expect(BUILT_IN_STYLE_SUITES).toHaveLength(12);
    expect(getBuiltInStyleSuites({ allowAdult: true })).toHaveLength(12);
    expect(getBuiltInStyleSuites({ allowAdult: false })).toHaveLength(10);

    const adultSuites = BUILT_IN_STYLE_SUITES.filter((s) => s.isAdultR18Only);
    expect(adultSuites).toHaveLength(2);

    const allCards = getAllBuiltInStyleCards({ allowAdult: true });
    expect(allCards).toHaveLength(60);

    const seenIds = new Set<string>();
    for (const card of allCards) {
      const parsed = whiteBoxStyleCardSchema.parse(card);
      expect(seenIds.has(parsed.cardId)).toBe(false);
      seenIds.add(parsed.cardId);

      const compiled = compileWhiteBoxStyleCard(parsed);
      expect(compiled.length).toBeGreaterThan(20);
      expect(Array.from(compiled).length).toBeLessThanOrEqual(250);
    }

    const presetsPublic = createBuiltInWritingPresets({ allowAdult: false });
    const presetsAdult = createBuiltInWritingPresets({ allowAdult: true });
    expect(presetsPublic).toHaveLength(10);
    expect(presetsAdult).toHaveLength(12);
  });

  it('五环节物理隔离：单槽编译绝不泄漏其余四槽；第①开局槽在第 4 章起自动静默为 0 字节；公开模式剥离 R18 卡', () => {
    const urbanStyle = applyStyleSuiteToConfig('suite-01-urban-power-slap', { allowAdult: false });
    expect(urbanStyle).toBeDefined();

    // 第 1–3 章与总纲规划阶段均注入 opening 槽
    expect(
      compileFiveStageStyleSlot(urbanStyle, 'opening', { chapterOrdinal: 1 }).length,
    ).toBeGreaterThan(0);
    expect(
      compileFiveStageStyleSlot(urbanStyle, 'opening', { chapterOrdinal: 3 }).length,
    ).toBeGreaterThan(0);
    expect(
      compileFiveStageStyleSlot(urbanStyle, 'opening', { isOutlinePlanning: true }).length,
    ).toBeGreaterThan(0);

    // 第 4 章起 opening 槽严格 0 字节
    expect(compileFiveStageStyleSlot(urbanStyle, 'opening', { chapterOrdinal: 4 })).toBe('');

    // proseNarrative 槽不含 opening / polishRevision 标题或指令
    const proseCompiled = compileFiveStageStyleSlot(urbanStyle, 'proseNarrative', {
      chapterOrdinal: 8,
    });
    expect(proseCompiled).toContain(urbanStyle!.proseNarrative!.label);
    expect(proseCompiled).not.toContain(urbanStyle!.opening!.label);
    expect(proseCompiled).not.toContain(urbanStyle!.polishRevision!.label);

    // R18 专属套卡在 allowAdult: false 时严格返回 undefined / 0 字节
    expect(
      applyStyleSuiteToConfig('suite-11-r18-taboo-power-tension', { allowAdult: false }),
    ).toBeUndefined();
    const r18Style = applyStyleSuiteToConfig('suite-11-r18-taboo-power-tension', {
      allowAdult: true,
    });
    expect(r18Style).toBeDefined();
    expect(compileFiveStageStyleSlot(r18Style, 'proseNarrative', { allowAdult: false })).toBe('');
    expect(compileFiveStageStyleSlot(r18Style, 'proseNarrative', { allowAdult: true })).toContain(
      '主导方从容掌控',
    );
  });

  it('全量 60 张风格卡、8 张章名预设、writing-rules 全部源码与规划 YAML 严格通过双红线零命中扫描', () => {
    for (const suite of BUILT_IN_STYLE_SUITES) {
      const suiteDump = JSON.stringify(suite);
      expect(suiteDump).not.toMatch(FORBIDDEN_AGE_CONSTRAINT_REGEX);
      expect(suiteDump).not.toMatch(FORBIDDEN_MORALIZING_REGEX);
      for (const slot of STYLE_STAGE_SLOTS) {
        const compiled = compileWhiteBoxStyleCard(suite.cards[slot]);
        expect(compiled).not.toMatch(FORBIDDEN_AGE_CONSTRAINT_REGEX);
        expect(compiled).not.toMatch(FORBIDDEN_MORALIZING_REGEX);
      }
    }

    for (const card of BUILTIN_TITLE_PRESET_CARDS) {
      const dump = JSON.stringify(card);
      expect(dump).not.toMatch(FORBIDDEN_AGE_CONSTRAINT_REGEX);
      expect(dump).not.toMatch(FORBIDDEN_MORALIZING_REGEX);
    }

    const writingRulesDir = path.resolve(__dirname, '../src/writing-rules');
    const sourceFiles = [
      'styleSuites.ts',
      'cameraDisciplineCompiler.ts',
      'titlePolicyCompiler.ts',
      'welfareAndIntimacyCompiler.ts',
      'dualTrackCanonIsolation.ts',
      'auditRescue.ts',
      'projectRulesLoader.ts',
      'episodeBatchReviewGuardrails.ts',
      'index.ts',
    ];
    for (const file of sourceFiles) {
      const raw = readFileSync(path.join(writingRulesDir, file), 'utf-8');
      expect(raw, `${file} must pass clean-gate A`).not.toMatch(FORBIDDEN_AGE_CONSTRAINT_REGEX);
      expect(raw, `${file} must pass clean-gate B`).not.toMatch(FORBIDDEN_MORALIZING_REGEX);
    }

    const promptsDir = path.resolve(__dirname, '../prompts');
    for (const yamlFile of ['story-planner-agent.yaml', 'episode-planner-agent.yaml']) {
      const rawYaml = readFileSync(path.join(promptsDir, yamlFile), 'utf-8');
      expect(rawYaml, `${yamlFile} must pass clean-gate A`).not.toMatch(
        FORBIDDEN_AGE_CONSTRAINT_REGEX,
      );
      expect(rawYaml, `${yamlFile} must pass clean-gate B`).not.toMatch(FORBIDDEN_MORALIZING_REGEX);
    }
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 2. D1–D8 镜头纪律编译器：0 字节静默与 5 级冲突仲裁器
// ════════════════════════════════════════════════════════════════════════════

describe('2. D1–D8 镜头纪律编译器与冲突仲裁器', () => {
  it('总开关关闭或单维度关闭时编译产物严格为 0 字节，绝无否定式反向污染', () => {
    const cfg = createDefaultWritingRulesConfig();
    const disabledAll = compileCameraDiscipline(cfg.cameraDiscipline, { enabled: false });
    expect(disabledAll.stableRulesBlock).toBe('');
    expect(disabledAll.phase1SelfCheckBlock).toBe('');
    expect(disabledAll.activeForbiddenTerms).toEqual([]);

    const onlyD1 = compileCameraDiscipline(cfg.cameraDiscipline, {
      enabled: true,
      enabledDimensions: {
        D1: true,
        D2: false,
        D3: false,
        D4: false,
        D5: false,
        D6: false,
        D7: false,
        D8: false,
      },
    });
    expect(onlyD1.stableRulesBlock).toContain('D1 镜头视角与视距');
    expect(onlyD1.stableRulesBlock).not.toContain('D2 心理与知情权');
    expect(onlyD1.stableRulesBlock).not.toContain('D6 修辞去油');
    expect(onlyD1.phase1SelfCheckBlock).toBe('');

    // 单项布尔子开关全部设为 false 时，D5 与 D8 均严格产出 0 字节
    const silentSubTogglesCfg: WritingRulesConfig['cameraDiscipline'] = {
      ...cfg.cameraDiscipline,
      grounding: {
        mundaneAdaptability: false,
        banProfileStatReciting: false,
        somaticMicroActionChain: false,
        rigidBodyKinematicsLock: false,
      },
      preflight: {
        pairedPhase1SelfCheck: false,
        crossChapterCadenceAntiClone: false,
        forbidPrematureFullDraftInThink: false,
      },
    };
    const noD5D8 = compileCameraDiscipline(silentSubTogglesCfg, {
      enabledDimensions: {
        D1: false,
        D2: false,
        D3: false,
        D4: false,
        D5: true,
        D6: false,
        D7: false,
        D8: true,
      },
    });
    expect(noD5D8.stableRulesBlock).toBe('');
    expect(noD5D8.phase1SelfCheckBlock).toBe('');
  });

  it('5 级冲突仲裁器：纯对白流覆盖丰沛铺陈、全知视角解除单锚点死锁、内部解限章自动升格亲密镜头包', () => {
    const cfg = createDefaultWritingRulesConfig();
    const conflictConfig: WritingRulesConfig['cameraDiscipline'] = {
      ...cfg.cameraDiscipline,
      pov: {
        ...cfg.cameraDiscipline.pov,
        mode: 'omniscient_observer',
      },
      mind: {
        ...cfg.cameraDiscipline.mind,
        introspectionMode: 'anchor_introspection_only',
      },
      pacing: {
        ...cfg.cameraDiscipline.pacing,
        expansion: 'rich_elaboration',
      },
      dialogue: {
        ...cfg.cameraDiscipline.dialogue,
        dialogueRatioTier: 'pure_dialogue_stage',
      },
      contextualSubPacks: {
        ...cfg.cameraDiscipline.contextualSubPacks,
        intimacyWelfare: 'platform_safe_edge',
      },
    };

    const arb = arbitrateCameraAndRuleConflicts(conflictConfig, {
      distributionMode: 'internal_unlocked',
      chapterOverrides: {
        eventSpeed: 'rapid_dense',
      },
    });

    const codes = arb.arbitrations.map((a) => a.code);
    expect(codes).toContain('CHAPTER_OVERRIDE_APPLIED');
    expect(codes).toContain('DIALOGUE_STAGE_OVERRIDES_EXPANSION');
    expect(codes).toContain('OMNISCIENT_POV_RELAXES_SINGLE_ANCHOR');
    expect(codes).toContain('UNLOCKED_CHAPTER_SUSPENDS_PUBLIC_SAFE_EDGE');

    expect(arb.effective.pacing.eventSpeed).toBe('rapid_dense');
    expect(arb.effective.pacing.expansion).toBe('lean_whitespace');
    expect(arb.effective.mind.introspectionMode).toBe('marked_inner_monologue');
    expect(arb.effective.contextualSubPacks.intimacyWelfare).toBe('sensory_literary');
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 3. 三级按卷章节标题编译器与防克隆校验器（含《沉沦——The Revolution》自动豁免）
// ════════════════════════════════════════════════════════════════════════════

describe('3. 三级按卷章节标题编译器与防克隆校验器', () => {
  it('对齐 outline.phases[].id 三级继承，且示范样题《沉沦——The Revolution》自动豁免破折号禁令并拦截重核克隆', () => {
    const cfg = createDefaultWritingRulesConfig();
    const policy: WritingRulesConfig['chapterTitlePolicy'] = {
      ...cfg.chapterTitlePolicy,
      enabled: true,
      candidateCount: 3,
      defaultRule: {
        enabled: true,
        presetCardId: 'ancient_fate',
        exampleTitles: ['惊蛰借刀'],
        antiCloneMode: 'diverse_hooks',
      },
      volumeOverrides: {
        phase_vol_2: {
          enabled: true,
          customRulePrompt: '采用「二字中文意象——The + 英文名词」双语对照排式',
          exampleTitles: ['沉沦——The Revolution'],
          antiCloneMode: 'fixed_pattern_vary_core',
        },
      },
    };

    // 卷一（未命中 volumeOverrides，回退 defaultRule）：默认禁用破折号
    const vol1Check = validateChapterTitleCandidate('断剑——归途', policy, {
      phaseId: 'phase_vol_1',
    });
    expect(vol1Check.passed).toBe(false);
    expect(vol1Check.issues.map((i) => i.code)).toContain('BAN_EM_DASH');

    // 卷二（命中 phase_vol_2）：因示范样题含「沉沦——The Revolution」，自动豁免破折号、具象锚点与窄字数上限
    const vol2Valid = validateChapterTitleCandidate('灰烬——The Awakening', policy, {
      phaseId: 'phase_vol_2',
      recentTitles: ['沉沦——The Revolution'],
    });
    expect(vol2Valid.resolvedRule.source).toBe('volume_override');
    expect(vol2Valid.resolvedRule.banEmDash).toBe(false);
    expect(vol2Valid.resolvedRule.autoExemptions).toContain('banEmDash');
    expect(vol2Valid.passed).toBe(true);

    // 固定排式换核（fixed_pattern_vary_core）：复读核心词「沉沦」或「Revolution」必须被拦截
    const vol2CloneCn = validateChapterTitleCandidate('沉沦——The Reckoning', policy, {
      phaseId: 'phase_vol_2',
      recentTitles: ['沉沦——The Revolution'],
    });
    expect(vol2CloneCn.passed).toBe(false);
    expect(vol2CloneCn.issues.map((i) => i.code)).toContain('ANTI_CLONE_CORE_WORD_REPEATED');

    const vol2CloneEn = validateChapterTitleCandidate('破晓——The Revolution', policy, {
      phaseId: 'phase_vol_2',
      recentTitles: ['沉沦——The Revolution'],
    });
    expect(vol2CloneEn.passed).toBe(false);
    expect(vol2CloneEn.issues.map((i) => i.code)).toContain('ANTI_CLONE_CORE_WORD_REPEATED');

    // 多钩子轮换（diverse_hooks）：连续套用「XX的YY」句式触发防克隆告警
    const diverseClone = validateChapterTitleCandidate('雨夜的底牌', policy, {
      phaseId: 'phase_vol_1',
      recentTitles: ['长街的暗影', '故人的密信'],
    });
    expect(diverseClone.passed).toBe(false);
    expect(diverseClone.issues.map((i) => i.code)).toContain('ANTI_CLONE_STRUCTURE_REPEATED');

    // 编译器输出包含 1 主标题 + 2 备选章名指引
    const directive = compileChapterTitleDirective(policy, {
      phaseId: 'phase_vol_2',
      phaseTitle: '第二卷·暗潮',
      recentTitles: ['沉沦——The Revolution'],
      includeCandidatesInstruction: true,
    });
    expect(directive).toContain('phase_vol_2');
    expect(directive).toContain('《沉沦——The Revolution》');
    expect(directive).toContain('额外构思 2 个不同切入角度的备选章名（共 3 个候选）');
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 4. 公开章 S0 -> 13+ 五法动态补挂 & writer-node Phase 1 == Phase 2 stablePrefix 字节相等
// ════════════════════════════════════════════════════════════════════════════

describe('4. 公开章福利五法动态补挂与 writer-node KV 缓存 stablePrefix 字节相等守卫', () => {
  it('S0 公开章或未命中升温信号时五法严格 0 字节；命中升温信号时动态产出平台合规福利五法', () => {
    const cfg = createDefaultWritingRulesConfig({ bookDistributionProfile: 'public_serialized' });

    // S0 上限：五法 0 字节
    const s0Result = compilePlatformCompliantWelfare(cfg.platformCompliantWelfare, {
      bookDistributionProfile: 'public_serialized',
      publicPlatformCeiling: { sex: 'S0', violence: 'V1' },
      distributionPolicy: {
        chapterKind: 'mainline',
        distributionMode: 'public_platform',
        unlockedRatingCeiling: { sex: 'S0', violence: 'V1' },
        canonMemoryPolicy: 'full_canon_merge',
      },
      sceneContextText: '屋檐下独处替她擦药，呼吸交错心动升温',
    });
    expect(s0Result.heatUpTriggered).toBe(false);
    expect(s0Result.dynamicPhase2Block).toBe('');

    // S2 上限 + 纯战斗商战无升温信号：五法严格 0 字节，零强行发糖污染
    const combatResult = compilePlatformCompliantWelfare(cfg.platformCompliantWelfare, {
      bookDistributionProfile: 'public_serialized',
      publicPlatformCeiling: { sex: 'S2', violence: 'V2' },
      distributionPolicy: {
        chapterKind: 'mainline',
        distributionMode: 'public_platform',
        unlockedRatingCeiling: { sex: 'S2', violence: 'V2' },
        canonMemoryPolicy: 'full_canon_merge',
      },
      sceneContextText: '城门箭雨倾泻，两军阵前调兵遣将死守瓮城',
    });
    expect(combatResult.heatUpTriggered).toBe(false);
    expect(combatResult.dynamicPhase2Block).toBe('');

    // S2 上限 + 自然感情升温信号：动态挂载平台合规高张力福利五法（全 5 法齐备）
    const romanceResult = compilePlatformCompliantWelfare(cfg.platformCompliantWelfare, {
      bookDistributionProfile: 'public_serialized',
      publicPlatformCeiling: { sex: 'S2', violence: 'V2' },
      distributionPolicy: {
        chapterKind: 'mainline',
        distributionMode: 'public_platform',
        unlockedRatingCeiling: { sex: 'S2', violence: 'V2' },
        canonMemoryPolicy: 'full_canon_merge',
      },
      sceneContextText: '暴雨夜屋檐下独处替她擦药，指尖贴近耳语，心动升温',
    });
    expect(romanceResult.heatUpTriggered).toBe(true);
    expect(romanceResult.dynamicPhase2Block).toContain('S0 → S2');
    expect(romanceResult.dynamicPhase2Block).toContain('1. 安全锚点感官错位');
    expect(romanceResult.dynamicPhase2Block).toContain('2. 器物与风物同构映射');
    expect(romanceResult.dynamicPhase2Block).toContain('3. 衣饰半遮与阻力留白');
    expect(romanceResult.dynamicPhase2Block).toContain('4. 人设破防与微表情失序');
    expect(romanceResult.dynamicPhase2Block).toContain('5. 蒙太奇跳切与事后余韵');
  });

  it('writer-node 实跑：Phase 1 / Phase 2 / Phase 2.5 stablePrefix 逐字节 100% 相等，Phase 2 动态补挂五法且解析 candidateTitles', async () => {
    const projectDir = makeTempProjectDir('writer-kv-prefix-');
    const rules = createDefaultWritingRulesConfig({ bookDistributionProfile: 'public_serialized' });
    const suite = applyStyleSuiteToConfig('suite-07-sweet-daily-healing');
    rules.fiveStageStyle = suite!;
    rules.publicPlatformCeiling = { sex: 'S2', violence: 'V1' };
    rules.chapterTitlePolicy.candidateCount = 3;

    const romanceBrief: ResearchBrief = {
      plan: '雨夜书房独处替对方包扎手腕旧伤，呼吸交错间心动升温',
      entries: [
        {
          ref: 'char-shen',
          kind: 'asset',
          key_facts: [{ fact: '沈砚一贯克制冷静', source: '人物卡 char-shen' }],
        },
      ],
      issues: [],
      execution_plan: [
        { scene_ref: 's_study', beat_coverage: '近身擦药与视线错开', notes: '指节微顿留白' },
      ],
      deviations: [],
    };

    const draftWithCandidates = {
      title: '半卷绷带',
      candidateTitles: ['温在指尖的药香', '雨夜失态半寸'],
      text: '窗外急雨敲打芭蕉，沈砚垂眸替她系紧手腕绷带，指尖微顿。',
      wordCount: 2600,
      chapterId: 'ch_02',
    };

    const validDeclaration = {
      synopsis: '沈砚在雨夜书房替她包扎旧伤，两人关系悄然拉近。',
      present: [{ name: '沈砚' }],
      mentioned: [],
    };

    const capturedSnapshots: Array<Array<{ role: string; content: string }>> = [];
    const responses = [
      textTurn(`${JSON.stringify(romanceBrief)}\n<RESEARCH_BRIEF_READY>`),
      textTurn(`${JSON.stringify(draftWithCandidates)}\n<DRAFT_READY>`),
      textTurn(`${JSON.stringify(validDeclaration)}\n<CAST_DECLARATION_READY>`),
    ];
    const generate = vi.fn<GenerateFn>(async (messages) => {
      capturedSnapshots.push(
        messages.map((m) => ({ role: m.role, content: String(m.content ?? '') })),
      );
      const next = responses.shift();
      if (!next) throw new Error('unexpected extra generate call');
      return next;
    });

    const node = createWriterNode({
      generate,
      resolveTool: (id) => makeAllWriterTools().get(id),
      archiveIo: makeMemoryArchive(),
      nowISO: () => '2026-11-15T00:00:00Z',
    });

    const runInput: NodeRunInput = {
      run: makeRunSnapshot(projectDir, {
        writing_rules: rules,
        chapter_brief: { chapterNumber: 2, phase_ref: 'vol_1', goal: '书房包扎' },
        chapter_brief_input: { episodeId: 'ep-02', brief: { goal: '书房包扎' } },
        scene_graph: { nodes: [] },
        settings_context: '架空江南世家设定',
      }),
      requirement: '',
    };

    const result = await node.run(runInput);
    expect(result.stateKey).toBe('draft.initial');

    // 共运行 Phase 1 (selfcheck) + Phase 2 (draft) + Phase 2.5 (declaration) 三轮共享前缀对话
    expect(capturedSnapshots).toHaveLength(3);
    const [phase1Msgs, phase2Msgs, phase25Msgs] = capturedSnapshots;

    const prefix1 = phase1Msgs![0]?.content ?? '';
    const prefix2 = phase2Msgs![0]?.content ?? '';
    const prefix25 = phase25Msgs![0]?.content ?? '';

    expect(prefix1.length).toBeGreaterThan(100);
    // 核心 KV 缓存不变量：同一章各阶段 stablePrefix 逐字节严格相等！
    expect(Buffer.from(prefix1, 'utf-8').equals(Buffer.from(prefix2, 'utf-8'))).toBe(true);
    expect(Buffer.from(prefix1, 'utf-8').equals(Buffer.from(prefix25, 'utf-8'))).toBe(true);

    // 静态前缀已注入第①开局槽（第 2 章 <= 3）、第③章名槽、第④正文槽与 D1–D7 纪律
    expect(prefix1).toContain(suite!.opening!.label);
    expect(prefix1).toContain(suite!.proseNarrative!.label);
    expect(prefix1).toContain('D1 镜头视角与视距');
    // 静态前缀不含 Phase 2 动态五法，确保简报产出前后前缀不变
    expect(prefix1).not.toContain('S0 → S2');

    // Phase 1 userPrompt 挂载 D8 行前自检清单
    const phase1UserPrompt = phase1Msgs!.map((m) => m.content).join('\n');
    expect(phase1UserPrompt).toContain('D8 动笔前行前自检纪律');

    // Phase 2 userPrompt 根据 Phase 1 简报信号动态补挂「平台合规高张力福利五法」与备选章名提示
    const phase2UserPrompt = phase2Msgs!
      .slice(1)
      .map((m) => m.content)
      .join('\n');
    expect(phase2UserPrompt).toContain('S0 → S2');
    expect(phase2UserPrompt).toContain('candidateTitles');

    // 产出物完整保留 2 个备选章名供工作台一键换名
    expect(result.artifact).toMatchObject({
      title: '半卷绷带',
      candidateTitles: ['温在指尖的药香', '雨夜失态半寸'],
    });
    expect(runInput.run.artifacts['draft.candidate_titles']).toEqual([
      '温在指尖的药香',
      '雨夜失态半寸',
    ]);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 5. 自适应 R18 深度场景引擎（SM / D-s 纯粹技法丝滑支持 + 运动学核查 + TVD 零泄漏投影）
// ════════════════════════════════════════════════════════════════════════════

describe('5. 自适应 R18 深度场景引擎、SM/D-s 权力拉扯支持与 TVD 联动', () => {
  it('按题材标签自适应切换三档防误发情门禁（悬疑正剧克制 vs 甜宠自然升温 vs 魅魔/ABO/SM/D-s 无门槛畅写）', () => {
    const r18Rules = createDefaultWritingRulesConfig({
      bookDistributionProfile: 'adult_native_r18',
    });

    const mysteryRes = compileAdultIntimacyEngine(r18Rules.adultIntimacy, {
      bookDistributionProfile: 'adult_native_r18',
      distributionPolicy: {
        chapterKind: 'mainline',
        distributionMode: 'internal_unlocked',
        unlockedRatingCeiling: { sex: 'S4', violence: 'V3' },
        canonMemoryPolicy: 'full_canon_merge',
      },
      genreTags: ['悬疑', '权谋', '正剧'],
    });
    expect(mysteryRes.active).toBe(true);
    expect(mysteryRes.effectiveArousalGate).toBe('strict_narrative');
    expect(mysteryRes.engineRulesBlock).toContain('防误发情门禁【正剧严控档】');

    const romanceRes = compileAdultIntimacyEngine(r18Rules.adultIntimacy, {
      bookDistributionProfile: 'adult_native_r18',
      distributionPolicy: {
        chapterKind: 'mainline',
        distributionMode: 'internal_unlocked',
        unlockedRatingCeiling: { sex: 'S4', violence: 'V2' },
        canonMemoryPolicy: 'full_canon_merge',
      },
      genreTags: ['都市', '甜宠', '恋爱日常'],
    });
    expect(romanceRes.effectiveArousalGate).toBe('flexible_romance');

    for (const specialTagGroup of [
      ['魅魔', '奇幻'],
      ['ABO'],
      ['SM', '支配臣服'],
      ['D/s', '调教'],
    ]) {
      const unres = compileAdultIntimacyEngine(r18Rules.adultIntimacy, {
        bookDistributionProfile: 'adult_native_r18',
        distributionPolicy: {
          chapterKind: 'mainline',
          distributionMode: 'internal_unlocked',
          unlockedRatingCeiling: { sex: 'S4', violence: 'V2' },
          canonMemoryPolicy: 'full_canon_merge',
        },
        genreTags: specialTagGroup,
      });
      expect(unres.effectiveArousalGate).toBe('unrestricted_erotica');
      expect(unres.engineRulesBlock).toContain('设定直驱门禁【无冷却畅享档】');
    }
  });

  it('直白/含蓄双档去油禁解剖腔、power_tension_yielding 丝滑支撑 SM/D-s、四项刚体运动学核查与 TVD 投影零泄漏', () => {
    const r18Rules = createDefaultWritingRulesConfig({
      bookDistributionProfile: 'adult_native_r18',
    });
    r18Rules.adultIntimacy = {
      ...r18Rules.adultIntimacy,
      dictionTier: 'direct_candid',
      banCringeEuphemismsAndClinicalList: true,
      intimacyTone: 'power_tension_yielding',
      earsideAsmr: true,
      multiBeatNoFastForward: true,
      whiteBoxPreferencePrompt: '聚焦皮质手套触感与眼神失焦细节',
    };

    const compiled = compileWriterChapterRules(r18Rules, {
      chapterOrdinal: 6,
      genreTags: ['禁忌背德', '支配臣服', 'SM'],
    });

    expect(compiled.allowAdult).toBe(true);
    expect(compiled.adultIntimacyResult.active).toBe(true);
    expect(compiled.stablePrefixRulesBlock).toContain('用词坦诚度【直白坦诚档】');
    expect(compiled.stablePrefixRulesBlock).toContain('去油与去冰冷双锁');
    expect(compiled.stablePrefixRulesBlock).toContain('强弱博弈·支配臣服（D/s / SM）·禁忌拉扯');
    expect(compiled.stablePrefixRulesBlock).toContain('局部耳畔声效触发');
    expect(compiled.stablePrefixRulesBlock).toContain('多拍沉浸防快进');
    expect(compiled.stablePrefixRulesBlock).toContain('聚焦皮质手套触感与眼神失焦细节');

    // 严格遵守双禁令：编译出的 R18 + D/s 提示词通过双红线零命中校验
    expect(compiled.stablePrefixRulesBlock).not.toMatch(FORBIDDEN_AGE_CONSTRAINT_REGEX);
    expect(compiled.stablePrefixRulesBlock).not.toMatch(FORBIDDEN_MORALIZING_REGEX);
    expect(compiled.phase1SelfCheckBlock).not.toMatch(FORBIDDEN_AGE_CONSTRAINT_REGEX);
    expect(compiled.phase1SelfCheckBlock).not.toMatch(FORBIDDEN_MORALIZING_REGEX);

    // Phase 1 挂载四项刚体运动学核查
    expect(compiled.phase1SelfCheckBlock).toContain('身高体型差对齐');
    expect(compiled.phase1SelfCheckBlock).toContain('承重支点连续');
    expect(compiled.phase1SelfCheckBlock).toContain('四手占用锁');
    expect(compiled.phase1SelfCheckBlock).toContain('衣饰与束缚具状态连续');

    // 低审查模型路由提示：高拒答商业模型告警 vs 开源低审查模型通过
    const riskyHint = resolveAdultModelRoutingHint(r18Rules, undefined, 'claude-sonnet-4-20250514');
    expect(riskyHint.requiresLowRefusalModel).toBe(true);
    expect(riskyHint.tvdAutoLatchRecommended).toBe(true);
    expect(riskyHint.warningTag).toBe('HIGH_REFUSAL_COMMERCIAL_MODEL_RISK');

    const openHint = resolveAdultModelRoutingHint(r18Rules, undefined, 'deepseek-v3-creative');
    expect(openHint.requiresLowRefusalModel).toBe(true);
    expect(openHint.warningTag).toBeUndefined();

    // TVD 结构化投影：单向闩锁 + 0 分级敏感词泄漏
    const tvdAuto = projectWritingRulesForTvd(r18Rules);
    expect(tvdAuto.latchMode).toBe('auto_on_if_unset');
    const tvdAfterManualOff = projectWritingRulesForTvd(r18Rules, {
      userExplicitlyToggledTvd: true,
    });
    expect(tvdAfterManualOff.latchMode).toBe('preserve_user_choice');
    const tvdJoined = tvdAuto.styleAssertions.join(' | ');
    expect(tvdJoined).not.toMatch(/R18|S4|色情|情色|裸露/iu);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 6. auditRescue.ts 过审急救保福利微创转译 + 非锚点 0 字节改动 + [0.85, 1.15] 字数比
// ════════════════════════════════════════════════════════════════════════════

describe('6. auditRescue.ts 公开章过审急救服务与 L1 机械门禁', () => {
  it('精准定位红线区间、保存未删减快照、产出双策略候选，且替换后非锚点区 0 字节改动、字数比稳居 [0.85, 1.15]', async () => {
    const projectDir = makeTempProjectDir('audit-rescue-');
    const safeOpening =
      '夜雨敲打着江南旧宅的青瓦，长廊尽头的书房灯火微晃。沈砚将湿透的披风挂在衣架上，转身望向窗边静立的人影，桌上清茶尚存余温。\n';
    const redlineSpan1 =
      '他指腹探入衣襟内用力揉捏胸前滚烫肌肤，两人赤身裸体倒在榻间呻吟喘息，衣衫尽数滑落。\n';
    const safeMiddle =
      '更鼓在远街敲过三声，檐角铜铃随夜风轻响，案头那封密信的火漆印在烛火下映出暗红光泽，城外的调令明日一早便会送达驿站。\n';
    const redlineSpan2 = '夜深露重，两人肉体交缠难舍难分，指尖顺着大腿内侧一路摩挲啃咬直至天明。\n';
    const safeEnding = '破晓时分雨势渐歇，庭院青石板上落满海棠残瓣，马车已在后门外悄然备妥。';

    const originalChapter = `${safeOpening}${redlineSpan1}${safeMiddle}${redlineSpan2}${safeEnding}`;

    const rescueResult = await runAuditRescue(
      {
        projectPath: projectDir,
        chapterId: 'ch_012',
        platformHitKeywords: [],
        manualRanges: [],
        preserveWordCount: true,
        strictnessLevel: 'standard_platform',
        preferredStrategy: 'imagery_metaphor',
      },
      {
        chapterText: originalChapter,
        generateCandidate: async ({ anchor, strategy }) => {
          const base =
            strategy === 'safe_zone_displacement'
              ? '指尖克制地扣住微凉腕骨与衣袖边缘，近在咫尺的呼吸拂过耳畔，将未出口的悸动悄然收束在克制沉默之中。'
              : '窗外骤雨轻敲琉璃，案前烛火在暗色屏风上投下交错剪影，茶汤轻颤荡开细纹，漫开的热意悄然化开所有客套。';
          const targetLen = Array.from(anchor.originalText).length;
          const chars = Array.from(base);
          return chars.length > targetLen
            ? `${chars.slice(0, Math.max(1, targetLen - 1)).join('')}。`
            : base;
        },
      },
    );

    // 1. 精准命中 2 处红线句子区间，安全段落未被卷入锚点
    expect(rescueResult.anchors).toHaveLength(2);
    expect(rescueResult.preAuditUncutSnapshotSaved).toBe(true);
    expect(rescueResult.snapshotRef).toBeDefined();

    // 2. 未删减原稿快照已真实落盘到统一 .closure/snapshots/pre_audit_uncut/ 路径且与原文逐字相等
    expect(rescueResult.snapshotRef!.replace(/\\/g, '/')).toMatch(
      /^\.closure\/snapshots\/pre_audit_uncut\/ch_012-\d+\.md$/,
    );
    const snapshotAbs = path.join(projectDir, rescueResult.snapshotRef!);
    expect(existsSync(snapshotAbs)).toBe(true);
    expect(readFileSync(snapshotAbs, 'utf-8')).toBe(originalChapter);

    // 3. 每个锚点均产出双策略候选（imagery_metaphor + safe_zone_displacement），共 4 个候选
    expect(rescueResult.candidates).toHaveLength(4);
    for (const cand of rescueResult.candidates) {
      expect(cand.redlineHitsAfter).toBe(0);
      expect(cand.lengthRatio).toBeGreaterThanOrEqual(0.85);
      expect(cand.lengthRatio).toBeLessThanOrEqual(1.15);
    }

    // 4. 选取每个锚点的主选候选拼回全文，验证 L1 机械门禁：非锚点区 0 字节改动 + 全文零红线残留
    const selectedPrimary = rescueResult.anchors.map((anchor) => {
      const match = rescueResult.candidates.find(
        (c) => c.spanId === anchor.spanId && c.strategy === 'imagery_metaphor',
      )!;
      return { spanId: anchor.spanId, replacementText: match.replacementText };
    });

    const applied = applyAuditRescueCandidates({
      originalText: originalChapter,
      anchors: rescueResult.anchors,
      selectedCandidates: selectedPrimary,
      preserveWordCount: true,
    });

    expect(applied.guardReport.passed).toBe(true);
    expect(applied.guardReport.outsideAnchorZeroDiff).toBe(true);
    expect(applied.guardReport.outsideAnchorByteDiff).toBe(0);
    expect(applied.guardReport.anchorLengthRatio).toBeGreaterThanOrEqual(0.85);
    expect(applied.guardReport.anchorLengthRatio).toBeLessThanOrEqual(1.15);

    // 安全区首段、中段、尾段逐字原封不动保留
    expect(applied.patchedText.startsWith(safeOpening)).toBe(true);
    expect(applied.patchedText).toContain(safeMiddle);
    expect(applied.patchedText.endsWith(safeEnding)).toBe(true);

    const postScan = await scanPlatformAuditRedlines(applied.patchedText, {
      strictnessLevel: 'standard_platform',
    });
    expect(postScan).toHaveLength(0);

    // 5. 支持将未删减片段提取为 12.5 福利间章扩展素材包
    const uncutFor125 = extractUncutSpansForInterlude125(originalChapter, rescueResult.anchors);
    expect(uncutFor125.chapterSeedTitle).toContain('未删减');
    expect(uncutFor125.uncutExcerpts).toHaveLength(2);
    expect(uncutFor125.combinedSeedMarkdown).toContain('赤身裸体');
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 7. 规划节点四格呼应挂载、润色节点第⑤槽挂载与 12.5 双轨防回流隔离 vs 纯 R18 全贯通
// ════════════════════════════════════════════════════════════════════════════

describe('7. 规划/润色节点挂载与 12.5 双轨记忆隔离 vs 纯 R18 全贯通', () => {
  it('story-planner 注入第①+②槽与首尾四格镜像指令；episode-planner 注入第②+③槽与按卷章名规律', async () => {
    const projectDir = makeTempProjectDir('planner-rules-');
    mkdirSync(path.join(projectDir, 'settings'), { recursive: true });

    writeFileSync(
      path.join(projectDir, 'project.yaml'),
      JSON.stringify({
        meta: { name: '双生镜测试' },
        creative_brief: {
          rawRequirement: '东方权谋奇幻长篇',
          genre_tags: ['古言', '权谋'],
          structure_pattern: 'anchor-single',
        },
        world_setting: { premise: '九洲乱世' },
        asset_cards: [],
        relationship_graph: { nodes: [], edges: [] },
        outline_v2: {
          phases: [
            { id: 'vol_1', title: '第一卷·潜渊' },
            { id: 'vol_2', title: '第二卷·惊雷' },
          ],
        },
        scene_graph: { nodes: [], lines: [], edges: [] },
        growth_curve: [],
        pacing_curve: [],
        emotion_curve: { points: [] },
      }),
      'utf-8',
    );

    const rules = createDefaultWritingRulesConfig({ bookDistributionProfile: 'public_serialized' });
    rules.fiveStageStyle = applyStyleSuiteToConfig('suite-03-ancient-romance-court')!;
    rules.chapterTitlePolicy.volumeOverrides = {
      vol_2: {
        enabled: true,
        exampleTitles: ['沉沦——The Revolution'],
        antiCloneMode: 'fixed_pattern_vary_core',
      },
    };
    writeFileSync(
      path.join(projectDir, 'settings', 'writing-rules.json'),
      JSON.stringify(rules, null, 2),
      'utf-8',
    );

    const runAgentWithExplicitSystem = vi.fn<
      NonNullable<SkillExecutorRef['runAgentWithExplicitSystem']>
    >(async () => ({ content: '规划草案已完成' }));

    const ctx: ToolContext = {
      sessionId: 'sess-plan',
      messageId: 'msg-plan',
      projectPath: projectDir,
      abort: new AbortController().signal,
      skillExecutor: {
        runAgentWithExplicitSystem,
        executeSkillByName: vi.fn(),
        runSubagent: vi.fn(),
        runChapterChain: vi.fn(),
      },
    };

    await dispatchStoryPlannerTool.execute({ intent: '生成三卷总纲与首尾四格锚点' }, ctx);
    expect(runAgentWithExplicitSystem).toHaveBeenCalledTimes(1);
    const storyVars = runAgentWithExplicitSystem.mock.calls[0]![2] as Record<string, string>;
    expect(storyVars.styleBrief).toContain(rules.fiveStageStyle.opening!.label);
    expect(storyVars.styleBrief).toContain(rules.fiveStageStyle.arcTree!.label);
    expect(storyVars.styleBrief).not.toContain(rules.fiveStageStyle.proseNarrative!.label);
    expect(storyVars.styleBrief).toContain('opening_anchor');
    expect(storyVars.styleBrief).toContain('ending_anchor');
    expect(storyVars.styleBrief).toContain('premise_snapshot');
    expect(storyVars.styleBrief).toContain('emotional_aftertaste');

    await dispatchEpisodePlannerTool.execute({ intent: '细化第二卷 vol_2 前五集集纲与章名' }, ctx);
    expect(runAgentWithExplicitSystem).toHaveBeenCalledTimes(2);
    const epVars = runAgentWithExplicitSystem.mock.calls[1]![2] as Record<string, string>;
    expect(epVars.styleBrief).toContain(rules.fiveStageStyle.arcTree!.label);
    expect(epVars.styleBrief).toContain(rules.fiveStageStyle.chapterTitle!.label);
    expect(epVars.styleBrief).toContain('《沉沦——The Revolution》');
    expect(epVars.styleBrief).not.toContain(rules.fiveStageStyle.opening!.label);
  });

  it('revision-optimizer-node 注入第⑤润色槽、视角硬锁与禁用套话不退化红线', async () => {
    const projectDir = makeTempProjectDir('rev-opt-rules-');
    const rules = createDefaultWritingRulesConfig({ bookDistributionProfile: 'public_serialized' });
    rules.fiveStageStyle = applyStyleSuiteToConfig('suite-05-suspense-noir-hardboiled')!;

    let capturedUserPrompt = '';
    const validIntentJson = JSON.stringify({
      change: {
        summary: '将空泛情绪套话改写为捻灭烟蒂的具体动作',
        details: ['替换廉价眼神套话'],
      },
      lockedItems: [{ field: '雨夜时间锚点', authority: 'hard', evidence: '保持现场连续' }],
      rationale: {
        source: 'user-directive',
        note: '收紧悬疑冷硬质感',
      },
      provenance: {
        rawUserInstruction: '修订本章套话缺陷',
        compilerNote: '据 findings 编译',
      },
    });

    const generate: GenerateFn = vi.fn(async (messages) => {
      capturedUserPrompt = messages.map((m) => m.content).join('\n');
      return textTurn(validIntentJson);
    });

    const revNode = createRevisionOptimizerNode({ generate });
    const draftText =
      '第一段：林探长推开法医室铁门，冷白灯光照在解剖台边缘。\n第二段：他心里非常难受，眼底闪过一丝不易察觉的悲伤。\n第三段：门外走廊传来急促脚步声。';

    const res = await revNode.run({
      run: makeRunSnapshot(projectDir, {
        writing_rules: rules,
        'draft.initial': { title: '干涸雨衣', text: draftText, wordCount: 120 },
        'review.latest': {
          verdict: 'revise',
          summary: '第二段存在套话',
          dimensions: [
            {
              name: 'prose',
              findings: [
                {
                  severity: 'block',
                  quote: '眼底闪过一丝不易察觉的悲伤',
                  location: '第2段',
                  explanation: '廉价情绪套话',
                },
              ],
            },
          ],
          reasons: ['廉价情绪套话'],
        },
      }),
      requirement: '',
    });

    expect(res.stateKey).toBe('revision_intent');
    expect(capturedUserPrompt).toContain(rules.fiveStageStyle.polishRevision!.label);
    expect(capturedUserPrompt).toContain('【视角硬锁】');
    expect(capturedUserPrompt).toContain('【禁用套话不退化红线】');
    expect(compileRevisionPolishRules(rules)).not.toContain(
      rules.fiveStageStyle.proseNarrative!.label,
    );
  });

  it('12.5 独立计号器不挤占第 13 章序号；双轨模式 0 字节防回流隔离 vs 纯 R18 模式 100% 跨章原文与记忆全贯通（含 UI novelChapterSlice 联动）', async () => {
    const interlude125 = {
      id: 'ch_12_5',
      title: '屏风之后（内部完整版）',
      chapterKind: 'interlude_bonus' as const,
      sourceMainlineChapterId: 'ch_12',
      distributionMode: 'internal_unlocked' as const,
      canonMemoryPolicy: 'facts_only_sanitized' as const,
      bodyText: '【12.5未删减高尺度正文】此处为绝不可泄漏进公开第13章的内部专享段落。',
      sanitizedFactSummary: '两人在画舫夜谈中解开旧日误会并确立同盟信任。',
    };

    const ch13Public = {
      id: 'ch_13',
      title: '晨雾启航',
      chapterKind: 'mainline' as const,
      distributionMode: 'public_platform' as const,
      canonMemoryPolicy: 'full_canon_merge' as const,
      bodyText: '',
    };

    const full13Chapters = [
      ...Array.from({ length: 12 }, (_, idx) => ({
        id: `ch_${idx + 1}`,
        title: `主线${idx + 1}`,
        chapterKind: 'mainline' as const,
        distributionMode: 'public_platform' as const,
        canonMemoryPolicy: 'full_canon_merge' as const,
        sourceMainlineChapterId: undefined,
        sanitizedFactSummary: undefined,
        bodyText: `第${idx + 1}章公开尾段原文`,
      })),
      interlude125,
      ch13Public,
    ];

    // 1. 独立章号计号器：第 12 章 -> 12.5 -> 第 13 章（绝不挤成第 14 章）
    const numbered13 = computeChapterDisplayNumberList(full13Chapters);
    expect(numbered13.find((n) => n.id === 'ch_12')?.displayNumber).toBe('12');
    expect(numbered13.find((n) => n.id === 'ch_12_5')?.displayNumber).toBe('12.5');
    expect(numbered13.find((n) => n.id === 'ch_13')?.displayNumber).toBe('13');
    expect(numbered13.find((n) => n.id === 'ch_13')?.mainlineOrdinal).toBe(13);

    // 衍生第二个同源间章自动顺延为 12.6
    const secondInterlude = deriveInterlude125PolicyFromMainline({
      sourceMainlineChapterId: 'ch_12',
      existingChapters: full13Chapters,
      bookDistributionProfile: 'dual_track_hybrid',
    });
    expect(secondInterlude.displayNumber).toBe('12.6');
    expect(secondInterlude.insertAfterChapterId).toBe('ch_12_5');

    const memories = [
      {
        entryId: 'mem_12',
        sourceChapterId: 'ch_12',
        sourceChapterKind: 'mainline' as const,
        sourceDistributionMode: 'public_platform' as const,
        content: '第12章公开记忆：画舫夜宴遇袭',
      },
      {
        entryId: 'mem_12_5_raw',
        sourceChapterId: 'ch_12_5',
        sourceChapterKind: 'interlude_bonus' as const,
        sourceDistributionMode: 'internal_unlocked' as const,
        sourceCanonMemoryPolicy: 'facts_only_sanitized' as const,
        isRawExcerpt: true,
        content: '12.5未脱敏私密原文召回片段',
      },
    ];

    // 2. 双轨模式（dual_track_hybrid）下续写公开第 13 章：0 字节 12.5 原文回流 + 仅注入脱敏事实桥接
    const dualTrackCtx = resolveCrossChapterCanonContext({
      chapters: full13Chapters,
      targetChapterId: 'ch_13',
      bookDistributionProfile: 'dual_track_hybrid',
      memoryEntries: memories,
    });
    expect(dualTrackCtx.tailSourceChapterId).toBe('ch_12');
    expect(dualTrackCtx.previousChapterTail).toBe('第12章公开尾段原文');
    expect(dualTrackCtx.previousChapterTail).not.toContain('12.5未删减高尺度正文');
    expect(dualTrackCtx.isolatedRawChapterIds).toContain('ch_12_5');
    expect(dualTrackCtx.sanitizedBridgeFacts).toEqual([
      '两人在画舫夜谈中解开旧日误会并确立同盟信任。',
    ]);
    expect(dualTrackCtx.allowedMemoryEntries.map((m) => m.entryId)).toEqual(['mem_12']);
    expect(dualTrackCtx.exemptFromPublicAuditRedline).toBe(false);

    // 3. 纯 R18 成人原生模式（adult_native_r18）：0 隔离墙，全书前文尾段与记忆库 100% 完整贯通
    const pureR18Ctx = resolveCrossChapterCanonContext({
      chapters: full13Chapters,
      targetChapterId: 'ch_13',
      bookDistributionProfile: 'adult_native_r18',
      memoryEntries: memories,
    });
    expect(pureR18Ctx.tailSourceChapterId).toBe('ch_12_5');
    expect(pureR18Ctx.previousChapterTail).toContain('12.5未删减高尺度正文');
    expect(pureR18Ctx.isolatedRawChapterIds).toEqual([]);
    expect(pureR18Ctx.allowedMemoryEntries).toHaveLength(2);
    expect(pureR18Ctx.exemptFromPublicAuditRedline).toBe(true);

    // 4. 验证前端 novelChapterSlice 纯函数同样严守 12 -> 12.5 -> 13 计号与双轨隔离契约
    const memStore = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => memStore.get(k) ?? null,
      setItem: (k: string, v: string) => {
        memStore.set(k, v);
      },
      removeItem: (k: string) => {
        memStore.delete(k);
      },
    });
    try {
      const uiSliceMod = await import('../../client/ui/src/shared/store/novelChapterSlice');
      const uiNumbered = uiSliceMod.computeNovelChapterDisplayNumbers(full13Chapters);
      expect(uiNumbered.find((x) => x.id === 'ch_12_5')?.displayNumber).toBe('12.5');
      expect(uiNumbered.find((x) => x.id === 'ch_13')?.displayNumber).toBe('13');

      const uiDerived = uiSliceMod.deriveInterludeChapterMeta(
        full13Chapters
          .filter((c) => c.id !== 'ch_12_5')
          .map((c, idx) => ({
            id: c.id,
            title: c.title,
            order: idx + 1,
            status: 'accepted' as const,
            chapterKind: c.chapterKind,
          })),
        'ch_12',
        { bookProfile: 'dual_track_hybrid' },
      );
      expect(uiDerived).not.toBeNull();
      expect(uiDerived!.derived.displayNumber).toBe('12.5');
      expect(uiDerived!.derived.canonMemoryPolicy).toBe('facts_only_sanitized');

      const uiCtx = uiSliceMod.resolveNovelCrossChapterContext({
        bookDistributionProfile: 'dual_track_hybrid',
        targetChapterId: 'ch_13',
        chapters: full13Chapters.map((c, idx) => ({
          id: c.id,
          title: c.title,
          order: idx + 1,
          status: 'accepted' as const,
          chapterKind: c.chapterKind,
          distributionMode: c.distributionMode,
          canonMemoryPolicy: c.canonMemoryPolicy,
          sourceMainlineChapterId: c.sourceMainlineChapterId,
          sanitizedFactSummary: c.sanitizedFactSummary,
        })),
        chapterBodies: {
          ch_12: '第12章公开尾段原文',
          ch_12_5: '【12.5未删减高尺度正文】内部专享段落',
        },
      });
      expect(uiCtx.tailSourceChapterId).toBe('ch_12');
      expect(uiCtx.previousChapterTail).toBe('第12章公开尾段原文');
      expect(uiCtx.isolatedChapterIds).toContain('ch_12_5');
      expect(uiCtx.sanitizedBridgeFacts).toEqual(['两人在画舫夜谈中解开旧日误会并确立同盟信任。']);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
