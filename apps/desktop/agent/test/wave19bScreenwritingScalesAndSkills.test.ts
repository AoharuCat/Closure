import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it } from 'vitest';
import { isLegacyScatteredReadTool } from '@closure/shared-contracts';
import { loadSkillFromDir } from '../src/skill/loadSkillFromDir';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import { computeLiteraryStylometrics } from '../src/lint/literaryStylometrics';
import { computeScreenwritingProseScales } from '../src/lint/screenwritingProseScales';
import {
  buildNegativeMicroProbePrompt,
  evaluateProseLightSourceIntentFitness,
  parseNegativeMicroProbeResponse,
  PROSE_MICRO_PROBE_IDS,
  runNegativeMicroProbe,
  type ProseJudgeLlmRunner,
} from '../src/prose';

const BUNDLED_SKILLS_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../client/shell/resources/skills',
);

describe('Wave 19B · 1) Bundled Screenwriting Skills Integrity & Reference Suite', () => {
  beforeEach(() => {
    registry.__clearForTest();
    registerBuiltinTools();
  });

  it('loads screenwriting-craft + 2 workflow skills with kind=undefined, <=200 char metadata, and only real public allowed-tools', async () => {
    const publicIds = new Set(registry.all().map((t) => t.id));
    const newSkills = [
      'screenwriting-craft',
      'opening-three-chapters-optimizer',
      'writers-room-revision-coach',
    ] as const;

    for (const skillName of newSkills) {
      const skillDir = path.join(BUNDLED_SKILLS_ROOT, skillName);
      const loaded = await loadSkillFromDir(skillDir, 'bundled');
      expect(loaded.kind, `${skillName} must load`).toBe('loaded');
      if (loaded.kind !== 'loaded') continue;

      expect(loaded.skill.kind, `${skillName} must omit kind:methodology`).toBeUndefined();
      expect(loaded.skill.permission, `${skillName} must omit permission`).toBeUndefined();
      expect((loaded.skill.description ?? '').length).toBeGreaterThan(20);
      expect((loaded.skill.description ?? '').length).toBeLessThanOrEqual(200);
      expect((loaded.skill.appliesTo ?? '').length).toBeGreaterThan(20);
      expect((loaded.skill.appliesTo ?? '').length).toBeLessThanOrEqual(200);

      for (const toolId of loaded.skill.allowedTools ?? []) {
        expect(isLegacyScatteredReadTool(toolId), `${skillName} retired tool ${toolId}`).toBe(
          false,
        );
        expect(publicIds.has(toolId), `${skillName} unknown tool ${toolId}`).toBe(true);
      }
    }
  });

  it('verifies all 6 screenwriting-craft reference files and workflow skill coverage', () => {
    const expectedRefs: Array<{ file: string; mustContain: string[] }> = [
      {
        file: '01-conception-and-premise.md',
        mustContain: [
          '剧情流',
          '画靶流',
          '情绪流',
          '学院派',
          '设定流',
          '人性旅程流',
          '唯一绝对红线',
          '表达光源',
        ],
      },
      {
        file: '02-character-bone-and-arc.md',
        mustContain: ['Want', 'Need', '生理', '社会', '心理', '人性四格旅程轴', '称呼矩阵'],
      },
      {
        file: '03-box-script-and-pacing.md',
        mustContain: ['箱书', '先落后起', '双重点', '50 个升级点', '换地图', '前埋网状因果法'],
      },
      {
        file: '04-scene-polarity-and-scenario.md',
        mustContain: [
          '价值极性翻转',
          '3×3',
          '同题三景',
          '范式 A',
          '范式 B',
          '范式 C',
          '仆人周本反面三问',
        ],
      },
      {
        file: '05-staging-subtext-and-rhythm.md',
        mustContain: ['舞台', '表演', '形象', '潜台词', '配角杂音垫场', '一镜双信息', '四关安全阀'],
      },
      {
        file: '06-three-pass-and-anti-script-flavor.md',
        mustContain: ['三遍分轨', '去剧本腔', '导演约束重演', '描写对话化', '有机升华', '偷懒跑偏'],
      },
    ];

    for (const ref of expectedRefs) {
      const fullPath = path.join(
        BUNDLED_SKILLS_ROOT,
        'screenwriting-craft',
        'references',
        ref.file,
      );
      expect(existsSync(fullPath), `missing reference ${ref.file}`).toBe(true);
      const raw = readFileSync(fullPath, 'utf-8');
      expect(raw.length).toBeGreaterThan(800);
      for (const token of ref.mustContain) {
        expect(raw, `${ref.file} must contain ${token}`).toContain(token);
      }
    }

    const skillMain = readFileSync(
      path.join(BUNDLED_SKILLS_ROOT, 'screenwriting-craft', 'SKILL.md'),
      'utf-8',
    );
    expect(skillMain).toContain('screenwriting_blueprint_commit');
    expect(skillMain).toContain("workbench_write_draft(draftType='scene_blueprint')");

    const openingRaw = readFileSync(
      path.join(BUNDLED_SKILLS_ROOT, 'opening-three-chapters-optimizer', 'SKILL.md'),
      'utf-8',
    );
    for (const token of [
      'newbie_contract',
      'commercial_general',
      'literary_freeform',
      'Opening Arena',
      '第一桶金',
      '前埋网状因果法',
    ]) {
      expect(openingRaw).toContain(token);
    }

    const expectedOpeningRefs: Array<{ file: string; mustContain: string[] }> = [
      {
        file: '01-meta-formula-and-diagnostics.md',
        mustContain: ['## 速查摘要', 'composite_dual_beat', '第一口甜头'],
      },
      {
        file: '02-five-universal-archetype-templates.md',
        mustContain: ['## 速查摘要', '横向对照总表', '范本 ①', '范本 ⑤'],
      },
      {
        file: '03-composite-blending-and-opening-arena.md',
        mustContain: ['## 速查摘要', 'Opening Arena', 'composite_dual_beat'],
      },
      {
        file: '04-long-serial-capacity-and-map-bridge.md',
        mustContain: ['## 速查摘要', '50 个升级点', '前埋网状因果法'],
      },
    ];
    for (const ref of expectedOpeningRefs) {
      const fullPath = path.join(
        BUNDLED_SKILLS_ROOT,
        'opening-three-chapters-optimizer',
        'references',
        ref.file,
      );
      expect(existsSync(fullPath), `missing opening reference ${ref.file}`).toBe(true);
      const raw = readFileSync(fullPath, 'utf-8');
      expect(raw.length).toBeGreaterThan(800);
      for (const token of ref.mustContain) {
        expect(raw, `${ref.file} must contain ${token}`).toContain(token);
      }
    }

    const coachRaw = readFileSync(
      path.join(BUNDLED_SKILLS_ROOT, 'writers-room-revision-coach', 'SKILL.md'),
      'utf-8',
    );
    for (const token of [
      'Notes Behind the Notes',
      '六色合并同类项',
      '30 天冷稿盲读',
      '三阶自演自录',
      '导演约束重演',
    ]) {
      expect(coachRaw).toContain(token);
    }
  });
});

describe('Wave 19B · 2) 5 Deterministic Screenwriting L1 Prose Scales (0-LLM)', () => {
  it('1) povPronounPullbackRate flags repeated name/pronoun re-triggers inside subjective close-POV paragraphs while keeping zero-subject follow-up clean', () => {
    const pullbackText = [
      '林默心里猛地一沉，视线落在门锁那道新鲜划痕上。林默觉得屋里刚才肯定进来过人。他意识到烟盒被人挪动了半寸。他又想起昨晚老周那句似是而非的警告。他明白自己已经暴露了。',
    ].join('\n');

    const cleanZeroSubjectText = [
      '林默心里猛地一沉，视线落在门锁那道新鲜划痕上。屋里刚才肯定进来过人，烟盒被人挪动了半寸，连昨晚老周那句似是而非的警告此刻都泛起冷意——已经暴露了。',
    ].join('\n');

    const pullbackReport = computeScreenwritingProseScales(pullbackText, {
      knownCharacterNames: ['林默'],
    });
    const cleanReport = computeScreenwritingProseScales(cleanZeroSubjectText, {
      knownCharacterNames: ['林默'],
    });

    expect(pullbackReport.subjectiveParagraphCount).toBe(1);
    expect(pullbackReport.povPullbackHits).toBeGreaterThanOrEqual(4);
    expect(pullbackReport.povPronounPullbackRate).toBeGreaterThanOrEqual(0.75);
    expect(pullbackReport.povPullbackParagraphIds).toEqual(['P1']);

    expect(cleanReport.povPullbackHits).toBe(0);
    expect(cleanReport.povPronounPullbackRate).toBe(0);
  });

  it('2) dialogueDescriptionTugCount detects rapid dialogue <-> detached panoramic description alternation and stays 0 for concentrated dialogue', () => {
    const tugText = [
      '“你把账本藏哪儿了？”',
      '远处天空压着厚重的铅灰云层，整座码头的屋檐与街道笼罩在潮湿而漫长的黄昏阴影里，仿佛一场永远不会停歇的旧梦。',
      '“我没拿过你的东西。”',
      '四周空气寂静而冰冷，微风吹过空荡荡的石板巷口，夕阳最后的微光映照在斑驳的砖墙与幽暗的窗框上。',
      '“那这枚印章怎么解释？”',
      '夜色从河岸尽头缓缓延展过来，人群的影子在远处灯光下显得苍茫而模糊，宛如隔着一层厚重的毛玻璃。',
    ].join('\n');

    const concentratedDialogue = [
      '“你把账本藏哪儿了？”陈砚按住桌面。',
      '“没拿过。”',
      '“印章在抽屉底下。”他把铜印推过去半寸，“再装傻，明天查账的人先封你的铺子。”',
      '“行，三更码头见。”',
    ].join('\n');

    const tugReport = computeScreenwritingProseScales(tugText);
    const cleanReport = computeScreenwritingProseScales(concentratedDialogue);

    expect(tugReport.dialogueDescriptionTugCount).toBeGreaterThanOrEqual(3);
    expect(tugReport.dialogueDescriptionTugParagraphIds.length).toBeGreaterThanOrEqual(3);
    expect(cleanReport.dialogueDescriptionTugCount).toBe(0);
  });

  it('3) staticExpositionStallRatio detects contiguous zero-action zero-dialogue exposition spans', () => {
    const staticText = [
      '其实这座北境行省的盐税制度由来已久，因为自古以来商道险峻、运输成本极高，所以总督府按照惯例将三分之一的份额划归三大商行专营。本质上这种安排是为了稳定边疆粮饷，也就是说普通商户根本没有资格直接插手核心货源。',
      '事实上不仅如此，众所周知历来负责核验账目的主事官往往与世家盘根错节，归根结底普通行商想要在城里立足，就必须先弄清楚这套规矩背后的利益分配逻辑。',
    ].join('\n');

    const activeScene = [
      '陈砚踢开门槛，一把按住伙计肩膀：“货单呢？”',
      '伙计缩回柜台后，抽出一本焦黑的薄册摔在案上，转身就往后门冲。',
    ].join('\n');

    const staticReport = computeScreenwritingProseScales(staticText);
    const activeReport = computeScreenwritingProseScales(activeScene);

    expect(staticReport.staticExpositionStallRatio).toBeGreaterThanOrEqual(0.8);
    expect(staticReport.longestStaticRunChars).toBeGreaterThanOrEqual(120);
    expect(staticReport.staticStallParagraphIds).toEqual(['P1', 'P2']);

    expect(activeReport.staticExpositionStallRatio).toBe(0);
  });

  it('4) triadUniformityScore & uniformCadenceWarning fire on mechanical ~1:1:1 split and stay quiet on dialogue-clustered scenes', () => {
    const mechanicalTriad = [
      '陈砚推开木门，将潮湿的蓑衣挂在门口铁钩上，顺手拨亮桌角那盏快要熄灭的油灯。',
      '“货船延误了两天，码头那边的人已经开始起疑了，今晚必须给出一个交代。”',
      '心里隐约觉得事情不对劲，暗想对方故意压下回执恐怕另有所图，恐怕明天局势会彻底失控。',
      '林舟跨过门槛，摘下斗笠扣在椅背上，弯腰把火盆里的木炭拨旺了两分。',
      '“我已经在仓房里把备份账册藏好了，哪怕巡检司搜查也找不出半分破绽。”',
      '思忖片刻越发感到不安，意识到这件事牵扯的人太多，只怕稍有不慎便会满盘皆输。',
    ].join('\n');

    const dialogueHeavy = [
      '“钥匙呢？”',
      '“丢河里了。”',
      '“你疯了？那是库房唯一一把备用锁！”',
      '“总比落在巡检司手里强。走不走？再晚城门就落闸了。”',
      '“走！”',
    ].join('\n');

    const mechReport = computeScreenwritingProseScales(mechanicalTriad);
    const dlgReport = computeScreenwritingProseScales(dialogueHeavy);

    expect(mechReport.triadUniformityScore).toBeGreaterThanOrEqual(0.78);
    expect(mechReport.uniformCadenceWarning).toBe(true);
    expect(mechReport.lightSourceProfile.distribution).toBe('uniform');

    expect(dlgReport.uniformCadenceWarning).toBe(false);
    expect(dlgReport.lightSourceProfile.distribution).toBe('dialogue_heavy');
  });

  it('5) wires screenwritingScales cleanly into computeLiteraryStylometrics without breaking stylometrics output', () => {
    const sample = '“走吗？”\n“走。”\n陈砚拎起旧包，推开铁门跨进雨里。';
    const full = computeLiteraryStylometrics(sample, { knownCharacterNames: ['陈砚'] });
    expect(full.screenwritingScales).toBeDefined();
    expect(full.screenwritingScales.lightSourceProfile.projectedImpression.length).toBeGreaterThan(
      8,
    );
    expect(full.screenwritingScales.povPronounPullbackRate).toBe(0);
    expect(full.screenwritingScales.staticExpositionStallRatio).toBe(0);
  });
});

describe('Wave 19B · 3) Two-Stage Non-Judgmental Light-Source Lens & 7 Selectable L2 Micro-Probes', () => {
  it('Stage 2 explicitly protects popular_clarity webnovel prose & steady_cool pacing from false penalties while catching dramatic_immersion mismatch', () => {
    const coolExpositionText = [
      '其实这座城的规矩很简单，因为外城巡防归卫所管，内城账目归盐司管，所以商队进门前必须先办妥两张路引。',
      '林默心里平静地盘算着这笔账，意识到硬闯肯定吃亏，暗自决定先按老规矩把税银补齐再说。',
      '事实上原本也没多少回旋余地，毕竟手里本钱有限，稳妥起见先站稳脚跟才是正理。',
    ].join('\n');

    const scales = computeScreenwritingProseScales(coolExpositionText, {
      knownCharacterNames: ['林默'],
    });

    const popularFit = evaluateProseLightSourceIntentFitness(
      scales.lightSourceProfile,
      { expressionLight: 'popular_clarity', primaryRulers: ['clarity_structure'] },
      scales,
    );
    expect(popularFit.protectedFromFalsePenalty).toBe(true);
    expect(popularFit.protectionReason).toContain('popular_clarity');

    const steadyCoolFit = evaluateProseLightSourceIntentFitness(
      scales.lightSourceProfile,
      { expressionLight: 'steady_cool', primaryRulers: ['pacing_speed'] },
      scales,
    );
    expect(steadyCoolFit.protectedFromFalsePenalty).toBe(true);
    expect(steadyCoolFit.verdict).toBe('aligned');

    const dramaticFit = evaluateProseLightSourceIntentFitness(
      scales.lightSourceProfile,
      { expressionLight: 'dramatic_immersion', primaryRulers: ['staging_distance'] },
      scales,
    );
    expect(dramaticFit.protectedFromFalsePenalty).toBe(false);
    expect(dramaticFit.verdict).toBe('misaligned');
    expect(dramaticFit.surgicalEntryPoints.length).toBeGreaterThan(0);
  });

  it('supports 7 selectable micro-probes, parses thicknessCenterShift & performabilityCameraDistance, and keeps 100% backward compatibility with Wave 19A 5-key JSON', async () => {
    expect(PROSE_MICRO_PROBE_IDS).toHaveLength(7);
    expect(PROSE_MICRO_PROBE_IDS).toContain('thickness_center_shift');
    expect(PROSE_MICRO_PROBE_IDS).toContain('performability_camera_distance');

    const promptAll7 = buildNegativeMicroProbePrompt({
      text: '“别动。”陈砚扣住扳机，视线死死钉在门缝上。',
      authorIntent: {
        expressionLight: 'dramatic_immersion',
        primaryRulers: ['thickness', 'staging_distance'],
      },
    });
    expect(promptAll7.system).toContain('thicknessCenterShift');
    expect(promptAll7.system).toContain('performabilityCameraDistance');
    expect(promptAll7.system).toContain('popular_clarity');
    expect(promptAll7.user).toContain('dramatic_immersion');

    const promptSubset = buildNegativeMicroProbePrompt({
      text: '“别动。”陈砚扣住扳机。',
      selectedProbes: ['adjective_strip_survival', 'thickness_center_shift'],
    });
    expect(promptSubset.system).toContain('thicknessCenterShift');
    expect(promptSubset.system).not.toContain('performabilityCameraDistance');

    // Backward-compatible Wave 19A 5-key response still parses cleanly
    const legacyParsed = parseNegativeMicroProbeResponse(
      JSON.stringify({
        adjectiveStripSurvival: {
          passed: true,
          survivalRatio: 0.9,
          verdict: '骨架扎实',
          weakSentences: [],
        },
        voiceMaskDistinction: {
          passed: true,
          distinguishableRatio: 0.85,
          verdict: '声线清晰',
          blurredPairs: [],
        },
        lineLevelDefects: [],
        dramaticPolarityBalance: {
          polarityShifts: 2,
          screenplayDrynessRisk: 'low',
          verdict: '张力饱满',
        },
        summaryVerdict: '合格',
      }),
    );
    expect(legacyParsed).not.toBeNull();
    expect(legacyParsed!.thicknessCenterShift).toBeUndefined();
    expect(legacyParsed!.performabilityCameraDistance).toBeUndefined();

    // Full Wave 19B 7-probe runner attaches lightSourceProjection + intentFitness + new probes
    const fakeRunner: ProseJudgeLlmRunner = async () =>
      JSON.stringify({
        adjectiveStripSurvival: {
          passed: true,
          survivalRatio: 0.88,
          verdict: '动作扎实',
          weakSentences: [],
        },
        voiceMaskDistinction: {
          passed: true,
          distinguishableRatio: 0.9,
          verdict: '辨识度高',
          blurredPairs: [],
        },
        lineLevelDefects: [
          {
            defectKind: 'dialogue_description_tug',
            paragraphId: 'P2',
            originalSentence: '远处云层宛如深邃黑洞压迫着整座港口。',
            diagnosis: '远景比喻打断近景对话节奏',
            surgicalRewriteSample: '“天快黑透了，再拖下去谁也走不了。”',
            severity: 'medium',
          },
        ],
        dramaticPolarityBalance: {
          polarityShifts: 2,
          screenplayDrynessRisk: 'low',
          verdict: '极性翻转明确',
        },
        thicknessCenterShift: {
          estimatedTier: 4,
          centerHijackDetected: false,
          sixColorGroupingClarity: 'clear',
          regroupingSuggestions: ['P2 的环境比喻可合并入对话动作段'],
          verdict: '多层语义未偏移表象重心',
        },
        performabilityCameraDistance: {
          directorPerformability: 'high',
          awkwardDialogueLines: [],
          descriptionToDialogueOpportunities: ['将“宛如深邃黑洞”转为角色催促口语'],
          cameraDistancePullbacks: [],
          verdict: '可直接交演员排演',
        },
        summaryVerdict: '演剧感强，仅一处远景比喻可对话化。',
      });

    const result = await runNegativeMicroProbe({
      text: '“别动。”\n远处云层宛如深邃黑洞压迫着整座港口。\n陈砚抬手扣上保险。',
      authorIntent: { expressionLight: 'dramatic_immersion', primaryRulers: ['staging_distance'] },
      llmRunner: fakeRunner,
    });

    expect(result).not.toBeNull();
    expect(result!.enabledProbes).toHaveLength(7);
    expect(result!.lightSourceProjection).toBeDefined();
    expect(result!.intentFitness).toBeDefined();
    expect(result!.thicknessCenterShift?.estimatedTier).toBe(4);
    expect(result!.thicknessCenterShift?.sixColorGroupingClarity).toBe('clear');
    expect(result!.performabilityCameraDistance?.directorPerformability).toBe('high');
    expect(result!.lineLevelDefects[0]?.defectKind).toBe('dialogue_description_tug');
  });
});
