import { describe, expect, it } from 'vitest';
import {
  PROTECTED_CORE_FIELD_PREFIXES,
  applyAssetCardActions,
  applyAssetCardActionsWithGuard,
  assetCardActionSchema,
  assetCardBaseSchema,
  assetCardSchema,
  assetCardTypeSchema,
  assetCardsSchema,
  checkLockedCardMutation,
  compileSettingPrefix,
  creativeBriefSchema,
  isAssetCardLocked,
  outlineV2Schema,
  resolveAssetCardLockScope,
  summarizeWorldGuardrails,
  worldGuardrailsSchema,
  worldSettingSchema,
  type AssetCard,
} from '../src';
import {
  ALL_GUARDRAIL_MODULE_KEYS,
  CORE_GUARDRAIL_MODULE_KEYS,
  GUARDRAIL_MODULE_CATALOG,
  SPECIALIZED_GUARDRAIL_MODULE_KEYS,
  buildRecommendedWorldGuardrails,
  resolveVisibleGuardrailModules,
} from '../src/contracts/world-guardrail-presets';

describe('world-guardrail-presets dynamic visibility & preset packs', () => {
  it('exposes complete catalog metadata for 3 universal + 3 specialized guardrail modules', () => {
    expect(CORE_GUARDRAIL_MODULE_KEYS).toHaveLength(3);
    expect(SPECIALIZED_GUARDRAIL_MODULE_KEYS).toHaveLength(3);
    expect(ALL_GUARDRAIL_MODULE_KEYS).toHaveLength(6);
    expect(GUARDRAIL_MODULE_CATALOG.map((m) => m.key)).toEqual([...ALL_GUARDRAIL_MODULE_KEYS]);
  });

  it('resolves visible guardrail modules and preset packs accurately across genres & content modes', () => {
    // 1. Blank/general project -> only 3 universal pillars
    expect(resolveVisibleGuardrailModules({})).toEqual([...CORE_GUARDRAIL_MODULE_KEYS]);
    const universal = buildRecommendedWorldGuardrails({});
    expect(universal.presetPackId).toBe('universal-core');
    expect(universal.rationalAntagonistAndAntiSycophancy?.enabled).toBe(true);
    expect(universal.powerAndMapGuard?.enabled).toBe(false);
    expect(universal.romanceAndPersonaGuard?.enabled).toBe(false);
    expect(universal.canonAndRuleGuard?.enabled).toBe(false);

    // 2. Male progression cultivation -> universal + powerAndMapGuard
    const maleCultivation = buildRecommendedWorldGuardrails({
      audience: '男频',
      genreTags: ['仙侠', '家族修仙'],
      powerSystemType: '修炼',
    });
    expect(maleCultivation.presetPackId).toBe('male-progression');
    expect(maleCultivation.powerAndMapGuard?.enabled).toBe(true);
    expect(maleCultivation.powerAndMapGuard?.crossTierRule).toBeTruthy();
    expect(maleCultivation.romanceAndPersonaGuard?.enabled).toBe(false);

    // 3. Female romance -> universal + romanceAndPersonaGuard; Female 无CP -> hides romanceAndPersonaGuard
    const femaleRomance = buildRecommendedWorldGuardrails({
      audience: '女频',
      genreTags: ['古代言情', '追妻火葬场'],
    });
    expect(femaleRomance.presetPackId).toBe('female-romance');
    expect(femaleRomance.romanceAndPersonaGuard?.enabled).toBe(true);
    expect(femaleRomance.romanceAndPersonaGuard?.intimacyPersonaAnchor).toBeUndefined();

    const femaleNoCp = resolveVisibleGuardrailModules({
      audience: '女频',
      genreTags: ['大女主事业', '无CP'],
    });
    expect(femaleNoCp).not.toContain('romanceAndPersonaGuard');

    // 4. Native R18 -> r18-persona-tension with intimacyPersonaAnchor populated
    const nativeR18 = buildRecommendedWorldGuardrails({
      genreTags: ['都市', '禁忌背德'],
      contentMode: 'adult_native_r18',
    });
    expect(nativeR18.presetPackId).toBe('r18-persona-tension');
    expect(nativeR18.romanceAndPersonaGuard?.enabled).toBe(true);
    expect(nativeR18.romanceAndPersonaGuard?.intimacyPersonaAnchor).toContain('主导权');

    // 5. Fanfic vs Rule Horror -> canonAndRuleGuard differentiated rules
    const fanfic = buildRecommendedWorldGuardrails({
      genreTags: ['二次元同人', '综漫', '意难平救赎'],
    });
    expect(fanfic.presetPackId).toBe('fanfic-canon');
    expect(fanfic.canonAndRuleGuard?.enabled).toBe(true);
    expect(fanfic.canonAndRuleGuard?.butterflyConservationRule).toContain('世界线惯性');

    const ruleHorror = buildRecommendedWorldGuardrails({
      genreTags: ['规则怪谈', '死亡轮回'],
    });
    expect(ruleHorror.presetPackId).toBe('rule-horror');
    expect(ruleHorror.canonAndRuleGuard?.enabled).toBe(true);
    expect(ruleHorror.canonAndRuleGuard?.immutableCoreRules.length).toBeGreaterThan(0);

    // 6. Explicitly enabled module in existingGuardrails stays visible even without matching tags
    const stickyVisible = resolveVisibleGuardrailModules({
      existingGuardrails: worldGuardrailsSchema.parse({
        canonAndRuleGuard: { enabled: true },
      }),
    });
    expect(stickyVisible).toContain('canonAndRuleGuard');
  });
});

describe('compileSettingPrefix integration', () => {
  it('compiles narrative_perspective, enabled world_guardrails, npcAutonomy, and suppressionArcs compactly', () => {
    const guardrails = buildRecommendedWorldGuardrails({
      audience: '男频',
      genreTags: ['玄幻', '规则怪谈'],
      powerSystemType: '修炼',
    });
    // Explicitly disable antiDeusExMachinaAndSanderson to verify disabled pillars are omitted
    guardrails.antiDeusExMachinaAndSanderson = {
      enabled: false,
      forbidUnplantedSaviorOrPower: true,
      enforceThreeLegalEntrances: true,
      preferDepthOverNewSystems: true,
    };

    const bullets = summarizeWorldGuardrails(guardrails);
    expect(bullets.some((b) => b.includes('[反讨好与有限理性]'))).toBe(true);
    expect(bullets.some((b) => b.includes('[立场反转三条件]'))).toBe(true);
    expect(bullets.some((b) => b.includes('[防机械降神]'))).toBe(false);
    expect(bullets.some((b) => b.includes('[战力与地图护栏]'))).toBe(true);
    expect(bullets.some((b) => b.includes('[同人与规则护栏]'))).toBe(true);
    expect(bullets.some((b) => b.includes('[情感与人设护栏]'))).toBe(false);

    const prefixItems = compileSettingPrefix({
      creative_brief: creativeBriefSchema.parse({
        rawRequirement: '怪谈修仙',
        genre: '诡异仙侠',
        narrative_perspective: {
          person: 'third_person',
          pov_mode: 'single_limited',
          protagonist_focus: 'male_lead',
          viewpoint_notes: '紧贴林夜主观推理，严禁提前泄露古铃器灵真实谋划',
        },
      }),
      world_setting: worldSettingSchema.parse({
        premise: '不可直视仙神真容',
        world_guardrails: guardrails,
      }),
      asset_cards: assetCardsSchema.parse([
        {
          id: 'char-villain',
          type: 'character',
          name: '沈司命',
          tier: 'core',
          npcAutonomy: {
            independentAgenda: '借主角之手斩断天道锁链以复活旧朝女帝',
            resourceCeiling: '仅能动用司天监暗桩，调不动皇城供奉',
          },
        },
        {
          id: 'gf-bell',
          type: 'golden_finger',
          name: '残响铜铃',
          tier: 'core',
          suppressionArcs: [
            {
              arcId: 'seal-now',
              title: '血月反噬断奶期',
              currentlyActive: true,
              suppressionMode: 'full_seal',
              forbiddenCapabilities: ['时间回溯'],
              protagonistFallbackMeans: '靠布局引诱两派互噬破局',
              postEvolutionNote: '解封后解锁因果剪裁',
            },
            {
              arcId: 'seal-future',
              title: '上界法则压制期',
              currentlyActive: false,
              volumeIndex: 5,
              fromEpisodeId: 'ep-80',
              toEpisodeId: 'ep-88',
              suppressionMode: 'backlash_inverted',
            },
          ],
        },
      ]),
    });

    const briefItem = prefixItems.find((i) => i.label === '创作 Brief 核心设定')!;
    expect(briefItem.content).toContain(
      '叙事视角：人称=third_person · 视角模式=single_limited · 主角聚焦=male_lead',
    );
    expect(briefItem.content).toContain('严禁提前泄露古铃器灵真实谋划');

    const worldItem = prefixItems.find((i) => i.label === '世界设定')!;
    expect(worldItem.content).toContain('本书防写崩铁律：');
    expect(worldItem.content).toContain('[战力与地图护栏]');
    expect(worldItem.content).not.toContain('[防机械降神]');

    const charItem = prefixItems.find((i) => i.label.startsWith('沈司命'))!;
    expect(charItem.content).toContain(
      '配角自主性与防降智：独立目标：借主角之手斩断天道锁链以复活旧朝女帝；资源上限：仅能动用司天监暗桩，调不动皇城供奉',
    );

    const gfItem = prefixItems.find((i) => i.label.startsWith('残响铜铃'))!;
    expect(gfItem.content).toContain('外挂封禁与低谷破局：血月反噬断奶期[当前生效·完全休眠封禁]');
    expect(gfItem.content).toContain('上界法则压制期[规划区间(第5卷/ep-80~ep-88)·强调反噬]');
  });
});
