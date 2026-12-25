import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LEADER_PERSONA_CONFIG,
  LEADER_PERSONA_AUTHOR_TITLE_PRESETS,
  LEADER_PERSONA_PRESET_IDS,
  LEADER_PERSONA_PRESET_META,
  createDefaultLeaderPersonaConfig,
  customLeaderPersonaItemSchema,
  leaderPersonaConfigSchema,
  resolveEffectiveLeaderPersonaConfig,
} from '../src/index';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe('Workstream B — leader-persona 内置猫娘「琉璃幻梦」与多自定义人设库契约', () => {
  it('内置 neko_liuli（猫娘搭档 · 琉璃幻梦）预设元数据与 5 档称呼预设完整对齐', () => {
    expect(LEADER_PERSONA_PRESET_IDS).toEqual([
      'closure_engineer',
      'neko_liuli',
      'professional_editor',
      'gentle_partner',
      'custom',
    ]);

    expect(LEADER_PERSONA_PRESET_META.neko_liuli).toEqual({
      presetId: 'neko_liuli',
      nameZh: '猫娘搭档 · 琉璃幻梦',
      subtitleZh: '灵动护短的猫娘搭档，轻度口癖点缀，聊画面感与情感张力直白自然',
      hasCharacterQuirk: true,
      zeroMoralPreaching: true,
      strictArtifactIsolation: true,
    });

    expect(LEADER_PERSONA_AUTHOR_TITLE_PRESETS).toEqual(['老师', '博士', '老板', '主人', '铲屎官']);

    const defaults = createDefaultLeaderPersonaConfig();
    expect(defaults).toEqual(DEFAULT_LEADER_PERSONA_CONFIG);
    expect(defaults.quirkLevel).toBe('subtle');
    expect(defaults.customPersonas).toEqual([]);
    expect(defaults.activeCustomPersonaId).toBeUndefined();
  });

  it('customLeaderPersonaItemSchema 支持裁剪校验、口癖 balanced 归一与长度上限保护', () => {
    const item = customLeaderPersonaItemSchema.parse({
      id: '  neko-fork-1  ',
      name: '  草莓猫仙  ',
      subtitle: '  毒舌但护短的分镜搭子  ',
      prompt: '喜欢窝在屏幕边晃尾巴点评镜头。',
      authorTitle: '  铲屎官  ',
      quirkLevel: 'balanced',
      updatedAt: '2026-11-15T01:00:00.000Z',
    });

    expect(item).toEqual({
      id: 'neko-fork-1',
      name: '草莓猫仙',
      subtitle: '毒舌但护短的分镜搭子',
      prompt: '喜欢窝在屏幕边晃尾巴点评镜头。',
      authorTitle: '铲屎官',
      quirkLevel: 'moderate',
      updatedAt: '2026-11-15T01:00:00.000Z',
    });

    // 空白 id 或 name 拒绝
    expect(
      customLeaderPersonaItemSchema.safeParse({
        id: '   ',
        name: '合法名',
        prompt: '内容',
      }).success,
    ).toBe(false);
    expect(
      customLeaderPersonaItemSchema.safeParse({
        id: 'ok-id',
        name: '   ',
        prompt: '内容',
      }).success,
    ).toBe(false);
  });

  it('旧版单自定义字段无损迁移为 custom-default，且显式传入 customPersonas: [] 时绝不幽灵复活旧字段', () => {
    // 1. 未传 customPersonas 且存在旧 customName / customPersonaPrompt -> 自动迁移为 custom-default
    const migratedWithBoth = leaderPersonaConfigSchema.parse({
      presetId: 'custom',
      authorTitle: '主人',
      customName: '凯尔希',
      customPersonaPrompt: '冷静克制的医疗顾问语气。',
    });
    expect(migratedWithBoth.customPersonas).toEqual([
      {
        id: 'custom-default',
        name: '凯尔希',
        prompt: '冷静克制的医疗顾问语气。',
      },
    ]);
    expect(migratedWithBoth.activeCustomPersonaId).toBe('custom-default');
    expect(migratedWithBoth.customName).toBe('凯尔希');
    expect(migratedWithBoth.customPersonaPrompt).toBe('冷静克制的医疗顾问语气。');

    // 2. 仅传 customPersonaPrompt 未传 customName -> 默认名称为「自定义人设 1」
    const migratedPromptOnly = leaderPersonaConfigSchema.parse({
      presetId: 'custom',
      customPersonaPrompt: '极简冷硬侦探搭档。',
    });
    expect(migratedPromptOnly.customPersonas).toEqual([
      {
        id: 'custom-default',
        name: '自定义人设 1',
        prompt: '极简冷硬侦探搭档。',
      },
    ]);
    expect(migratedPromptOnly.activeCustomPersonaId).toBe('custom-default');
    expect(migratedPromptOnly.customName).toBe('自定义人设 1');

    // 3. 用户删除最后一个自定义人设后显式传 customPersonas: []（即使对象上残留旧字段也彻底清空）
    const afterDeletingLast = leaderPersonaConfigSchema.parse({
      presetId: 'closure_engineer',
      authorTitle: '老师',
      customPersonas: [],
      activeCustomPersonaId: 'custom-default',
      customName: '凯尔希',
      customPersonaPrompt: '冷静克制的医疗顾问语气。',
    });
    expect(afterDeletingLast.customPersonas).toEqual([]);
    expect(afterDeletingLast.activeCustomPersonaId).toBeUndefined();
    expect(afterDeletingLast.customName).toBeUndefined();
    expect(afterDeletingLast.customPersonaPrompt).toBeUndefined();
  });

  it('多自定义人设激活项解析与 legacy 字段双向一致同步', () => {
    const multi = leaderPersonaConfigSchema.parse({
      presetId: 'custom',
      authorTitle: '铲屎官',
      activeCustomPersonaId: 'p-2',
      customName: '过期旧名',
      customPersonaPrompt: '过期旧提示词',
      customPersonas: [
        {
          id: 'p-1',
          name: '雪鸮',
          subtitle: '冷面剑客',
          prompt: '惜字如金，专挑动作戏破绽。',
        },
        {
          id: 'p-2',
          name: '绯月魔女',
          subtitle: '哥特幻想共犯',
          prompt: '偏爱浓郁歌剧感与心理拉扯。',
        },
      ],
    });
    expect(multi.activeCustomPersonaId).toBe('p-2');
    expect(multi.customName).toBe('绯月魔女');
    expect(multi.customPersonaPrompt).toBe('偏爱浓郁歌剧感与心理拉扯。');

    // activeCustomPersonaId 不存在时无感回退至首项 customPersonas[0]
    const fallbackFirst = leaderPersonaConfigSchema.parse({
      presetId: 'custom',
      activeCustomPersonaId: 'non-existent-id',
      customPersonas: multi.customPersonas,
    });
    expect(fallbackFirst.activeCustomPersonaId).toBe('p-1');
    expect(fallbackFirst.customName).toBe('雪鸮');
    expect(fallbackFirst.customPersonaPrompt).toBe('惜字如金，专挑动作戏破绽。');

    // 单项目覆写同样完整保留多自定义人设与 neko_liuli
    const effective = resolveEffectiveLeaderPersonaConfig(multi, {
      mode: 'override',
      overrideConfig: {
        presetId: 'neko_liuli',
        authorTitle: '主人',
        quirkLevel: 'lively',
      },
    });
    expect(effective.presetId).toBe('neko_liuli');
    expect(effective.authorTitle).toBe('主人');
    expect(effective.quirkLevel).toBe('lively');
  });

  it('契约源码红线扫描：0 年龄相关词、0 道德说教词、0 外部提示词标签泄漏', () => {
    const src = readFileSync(path.resolve(__dirname, '../src/contracts/leader-persona.ts'), 'utf8');
    expect(src).not.toMatch(/年龄|成年|未成年|18岁|十八岁|幼态|低龄/);
    expect(src).not.toMatch(/道德|公序良俗|三观端正|健康向上|正能量|不良导向|低俗色情/);
    expect(src).not.toMatch(/<game>|<think_nya>|SoliUmbra|Meowssiah/i);
  });
});
