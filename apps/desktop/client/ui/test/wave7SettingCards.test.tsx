import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_CARD_PRESET_PACKS,
  applyCardSchemaActions,
  createEmptyCardSchemaSpec,
  type AssetCard,
  type CardSchemaSpec,
} from '@closure/shared-contracts';
import { unmountSafeDeletePortal, useSafeDeleteStore } from '../src/features/safe-delete';
import { CardForm } from '../src/features/setting/CardForm';
import { SettingPage } from '../src/features/setting/SettingPage';
import { cardSchemaApi, hasCardSchemaBridge } from '../src/shared/api/cardSchema';
import { useAppStore } from '../src/shared/store/appStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';

function seedSettingStore(cards: AssetCard[], overrides: Record<string, unknown> = {}) {
  useAppStore.setState({
    currentProject: { projectId: 'proj-w7', name: 'Wave7Proj', path: '/proj-w7', type: 'novel' },
    resolvedLocale: 'zh-CN',
  } as any);
  useAppStore.setState({
    creativeFields: {
      asset_cards: cards,
      growth_curve: [],
      episode_outlines: [
        { id: 'EP-01', index: 1, title: '山门试炼' },
        { id: 'EP-12', index: 12, title: '秘境坍塌' },
      ],
      outline: {
        phases: [
          { id: 'phase-1', name: '第一卷·微末潜行' },
          { id: 'phase-2', name: '第二卷·宗门风云' },
        ],
      },
    },
    novelChapters: [
      { id: 'ch-01', sortOrder: 1, title: '第一章 入山' },
      { id: 'ch-12', sortOrder: 12, title: '第十二章 崩塌' },
    ],
    fieldMetadata: {},
    settingView: {
      selectedCardId: cards[0]?.id ?? null,
      tab: 'cards',
      typeFilter: 'all',
    },
    settingViewHydratedPath: '/proj-w7',
    agentPanelOpen: false,
    mainView: 'page',
    ...overrides,
  } as any);
}

describe('Wave 7 Batch 4A — Adaptive S/A/B/C CardForm, All-Type EvolutionStages & Custom Card Schema Drawer', () => {
  beforeEach(() => {
    delete (window as { closureDesktop?: unknown }).closureDesktop;
    useAppStore.setState({ resolvedLocale: 'zh-CN' } as any);
  });

  afterEach(() => {
    cleanup();
    unmountSafeDeletePortal();
    useSafeDeleteStore.getState().reset();
    delete (window as { closureDesktop?: unknown }).closureDesktop;
  });

  it('1. cardSchema.ts API wrapper 正确对接 window.closureDesktop.getCardSchema / saveCardSchema / applyCardPreset', async () => {
    expect(hasCardSchemaBridge()).toBe(false);
    await expect(cardSchemaApi.getCardSchema('/proj-w7')).rejects.toThrow(
      /desktop bridge unavailable/,
    );

    const emptySpec = createEmptyCardSchemaSpec();
    const getCardSchema = vi.fn(async () => ({
      ok: true as const,
      schema: emptySpec,
      adultUnlocked: false,
      availablePresets: BUILTIN_CARD_PRESET_PACKS.filter((p) => !p.adultOnly),
    }));
    const saveCardSchema = vi.fn(async ({ schema }: { projectPath: string; schema: unknown }) => ({
      ok: true as const,
      schema: schema as CardSchemaSpec,
    }));
    const applyCardPreset = vi.fn(
      async ({ presetId }: { projectPath: string; presetId: string }) => ({
        ok: true as const,
        schema: applyCardSchemaActions(emptySpec, [{ op: 'apply_preset', presetId }]),
        preset: BUILTIN_CARD_PRESET_PACKS.find((p) => p.id === presetId),
      }),
    );

    (window as any).closureDesktop = {
      setting: { getCardSchema, saveCardSchema, applyCardPreset },
    };

    expect(hasCardSchemaBridge()).toBe(true);
    const loaded = await cardSchemaApi.getCardSchema({ projectPath: '/proj-w7' });
    expect(loaded.ok).toBe(true);
    expect(getCardSchema).toHaveBeenCalledWith({ projectPath: '/proj-w7' });

    const saved = await cardSchemaApi.saveCardSchema({
      projectPath: '/proj-w7',
      schema: emptySpec,
    });
    expect(saved.ok).toBe(true);
    expect(saveCardSchema).toHaveBeenCalledTimes(1);

    const applied = await cardSchemaApi.applyCardPreset({
      projectPath: '/proj-w7',
      presetId: BUILTIN_CARD_PRESET_PACKS[0].id,
    });
    expect(applied.ok).toBe(true);
    expect(applyCardPreset).toHaveBeenCalledWith({
      projectPath: '/proj-w7',
      presetId: BUILTIN_CARD_PRESET_PACKS[0].id,
    });
  });

  it('2. S/A/B/C 角色自适应表单：C 级默认仅显示 3 项极简字段 + 一键展开 + C->B->A->S 一键无损晋升 + S 级独立 growth_curve', () => {
    let currentCard: AssetCard = {
      id: 'char-gatekeeper',
      type: 'character',
      name: '守山外门执事',
      status: 'active',
      tier: 'micro',
      characterTier: 'C',
      tags: ['山门'],
      relationships: [],
      sourceRefs: [],
      summary: '贪财但畏惧内门长老的守山执事',
      basics: { functionalRole: '剧情工具/线索提供者', age: '42' },
      personality: { coreTraits: ['贪财', '惜命'] },
    };
    let currentCurves: unknown[] = [];

    const onSave = vi.fn((next: AssetCard) => {
      currentCard = next;
    });
    const onSaveGrowthCurve = vi.fn((nextCurves: unknown[]) => {
      currentCurves = nextCurves;
    });

    const { container, rerender } = render(
      <CardForm
        card={currentCard}
        growthCurveRaw={currentCurves}
        onSave={onSave}
        onSaveGrowthCurve={onSaveGrowthCurve}
      />,
    );

    // C 级极简模式：仅露出 名称 + 功能人物定位 + 摘要，隐藏次级折叠组（性格/秘密/多重马甲/自由补充）
    expect(screen.getByLabelText('名称')).toHaveValue('守山外门执事');
    expect(screen.getByLabelText('功能人物定位')).toHaveValue('剧情工具/线索提供者');
    expect(screen.getByLabelText('摘要')).toHaveValue('贪财但畏惧内门长老的守山执事');
    expect(screen.queryByRole('button', { name: '性格' })).toBeNull();
    expect(container.querySelector('[data-card-form-masquerade]')).toBeNull();
    // Silent-by-default: complete tier hides the pending completeness badge
    expect(container.querySelector('[data-character-tier-complete="false"]')).toBeNull();

    // 可按需展开全部档案分组再收起
    fireEvent.click(container.querySelector('[data-character-c-expand]')!);
    expect(screen.getByRole('button', { name: '性格' })).toBeInTheDocument();
    fireEvent.click(container.querySelector('[data-character-c-expand]')!);
    expect(screen.queryByRole('button', { name: '性格' })).toBeNull();

    // 1-Click Promotion: C -> B（全量保留原有已填字段）
    fireEvent.click(container.querySelector('[data-character-tier-promote="B"]')!);
    expect(onSave).toHaveBeenCalledTimes(1);
    expect((currentCard as any).characterTier).toBe('B');
    expect((currentCard as any).basics.functionalRole).toBe('剧情工具/线索提供者');
    expect((currentCard as any).basics.age).toBe('42');
    expect((currentCard as any).personality.coreTraits).toEqual(['贪财', '惜命']);
    expect(currentCard.summary).toBe('贪财但畏惧内门长老的守山执事');

    rerender(
      <CardForm
        card={currentCard}
        growthCurveRaw={currentCurves}
        onSave={onSave}
        onSaveGrowthCurve={onSaveGrowthCurve}
      />,
    );
    expect(screen.getByRole('button', { name: '性格' })).toBeInTheDocument();

    // B -> A（自动将 micro 同步升级为 core）
    fireEvent.click(container.querySelector('[data-character-tier-promote="A"]')!);
    expect((currentCard as any).characterTier).toBe('A');
    expect(currentCard.tier).toBe('core');

    rerender(
      <CardForm
        card={currentCard}
        growthCurveRaw={currentCurves}
        onSave={onSave}
        onSaveGrowthCurve={onSaveGrowthCurve}
      />,
    );

    // A -> S（展示已达最高 S 级 + 独立成长曲线创建面板）
    fireEvent.click(container.querySelector('[data-character-tier-promote="S"]')!);
    expect((currentCard as any).characterTier).toBe('S');

    rerender(
      <CardForm
        card={currentCard}
        growthCurveRaw={currentCurves}
        onSave={onSave}
        onSaveGrowthCurve={onSaveGrowthCurve}
      />,
    );
    expect(container.querySelector('[data-character-tier-max]')).not.toBeNull();
    expect(container.querySelector('[data-character-growth-curve-empty]')).not.toBeNull();

    // 一键建立 S 级角色独立 growth_curve 并编辑终局蜕变
    fireEvent.click(container.querySelector('[data-character-init-growth-curve]')!);
    expect(onSaveGrowthCurve).toHaveBeenCalledTimes(1);
    expect((currentCurves[0] as any).character_id).toBe('char-gatekeeper');

    rerender(
      <CardForm
        card={currentCard}
        growthCurveRaw={currentCurves}
        onSave={onSave}
        onSaveGrowthCurve={onSaveGrowthCurve}
      />,
    );
    const endInput = screen.getByLabelText('终局蜕变指向');
    fireEvent.change(endInput, { target: { value: '护山战死，化为剑冢守灵' } });
    fireEvent.blur(endInput);
    expect((currentCurves[0] as any).end_state).toBe('护山战死，化为剑冢守灵');
  });

  it('3. 全类型 evolutionStages 阶段演化编辑器：支持地点/道具等任意卡种及与金手指 SuppressionArcSection 无冲突共存，并投影至按章变化轨迹', () => {
    let gfCard: AssetCard = {
      id: 'gf-astrolabe',
      type: 'golden_finger',
      name: '残缺星盘',
      status: 'active',
      tags: [],
      relationships: [],
      sourceRefs: [],
      basics: { type: '器物型', essence: '时间' },
      suppressionArcs: [
        {
          arcId: 'supp-1',
          title: '灵脉断绝休眠期',
          currentlyActive: true,
          fromEpisodeId: 'EP-10',
          toEpisodeId: 'EP-18',
          suppressionMode: 'full_seal',
          forbiddenCapabilities: ['时间回溯'],
        },
      ],
    };

    const onSave = vi.fn((next: AssetCard) => {
      gfCard = next;
    });

    const { container, rerender } = render(
      <CardForm
        card={gfCard}
        onSave={onSave}
        episodeOutlinesRaw={[{ id: 'EP-20', index: 20, title: '星盘重铸' }]}
      />,
    );

    // 金手指封禁弧与全类型阶段演化同时在场且互不覆盖
    expect(container.querySelector('[data-card-form-suppression]')).not.toBeNull();
    expect(container.querySelector('[data-card-form-evolution-stages]')).not.toBeNull();

    // 添加演化阶段
    fireEvent.click(container.querySelector('[data-evolution-add]')!);
    expect(gfCard.evolutionStages).toHaveLength(1);

    rerender(<CardForm card={gfCard} onSave={onSave} />);

    // 切换状态为 active、视角暴露为 author_only，填写锚点、触发摘要、旧态残影、阶段禁写与字段覆写
    fireEvent.click(container.querySelector('[data-evolution-status-option="active"]')!);
    rerender(<CardForm card={gfCard} onSave={onSave} />);
    fireEvent.click(container.querySelector('[data-evolution-visibility-option="author_only"]')!);
    rerender(<CardForm card={gfCard} onSave={onSave} />);

    const fromEpInput = container.querySelector(
      '[data-evolution-field="fromEpisodeId"]',
    ) as HTMLInputElement;
    fireEvent.change(fromEpInput, { target: { value: 'EP-20' } });
    fireEvent.blur(fromEpInput);
    rerender(<CardForm card={gfCard} onSave={onSave} />);

    const triggerInput = container.querySelector(
      '[data-evolution-field="triggerSummary"]',
    ) as HTMLInputElement;
    fireEvent.change(triggerInput, { target: { value: '吞噬陨星核心完成二阶苏醒' } });
    fireEvent.blur(triggerInput);
    rerender(<CardForm card={gfCard} onSave={onSave} />);

    const traceInput = container.querySelector(
      '[data-evolution-field="residualTrace"]',
    ) as HTMLInputElement;
    fireEvent.change(traceInput, { target: { value: '盘面仍留一道暗金裂纹' } });
    fireEvent.blur(traceInput);
    rerender(<CardForm card={gfCard} onSave={onSave} />);

    // 内置字段覆写 + 自定义字段覆写
    fireEvent.click(container.querySelector('[data-evolution-override-add="field"]')!);
    const fieldKeyInput = container.querySelector(
      '[data-evolution-field="fieldOverrideKey"]',
    ) as HTMLInputElement;
    const fieldValInput = container.querySelector(
      '[data-evolution-field="fieldOverrideValue"]',
    ) as HTMLInputElement;
    fireEvent.change(fieldKeyInput, { target: { value: 'abilitySystem.coreAbility' } });
    fireEvent.change(fieldValInput, { target: { value: '十息因果倒流' } });
    fireEvent.blur(fieldValInput);
    rerender(<CardForm card={gfCard} onSave={onSave} />);

    fireEvent.click(container.querySelector('[data-evolution-override-add="custom"]')!);
    const customKeyInput = container.querySelector(
      '[data-evolution-field="customOverrideKey"]',
    ) as HTMLInputElement;
    const customValInput = container.querySelector(
      '[data-evolution-field="customOverrideValue"]',
    ) as HTMLInputElement;
    fireEvent.change(customKeyInput, { target: { value: 'awakeningGauge' } });
    fireEvent.change(customValInput, { target: { value: '85' } });
    fireEvent.blur(customValInput);
    rerender(<CardForm card={gfCard} onSave={onSave} />);

    const savedStage = gfCard.evolutionStages![0];
    expect(savedStage.status).toBe('active');
    expect(savedStage.visibility).toBe('author_only');
    expect(savedStage.phaseOrEpisodeAnchor?.fromEpisodeId).toBe('EP-20');
    expect(savedStage.triggerSummary).toBe('吞噬陨星核心完成二阶苏醒');
    expect(savedStage.residualTrace).toBe('盘面仍留一道暗金裂纹');
    expect(savedStage.fieldOverrides).toEqual({ 'abilitySystem.coreAbility': '十息因果倒流' });
    expect(savedStage.customDetailOverrides).toEqual({ awakeningGauge: 85 });
    expect(gfCard.suppressionArcs).toHaveLength(1);
    expect(container.querySelector('[data-evolution-active-banner]')).not.toBeNull();

    // 切换到顶部「按章变化轨迹」标签，验证封禁弧与阶段演化双双投影进虚线预告轨
    fireEvent.click(container.querySelector('[data-card-view-tab="timeline"]')!);
    expect(container.querySelectorAll('[data-planned-source="suppression_arc"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-planned-source="evolution_stage"]')).toHaveLength(1);
  });

  it('4. 自定义卡片类别与字段模板抽屉：12 套题材预设包（未解锁成人轨道严格隐藏第 12 套，解锁后可装载）', async () => {
    const locationCard: AssetCard = {
      id: 'loc-sect',
      type: 'location',
      name: '太虚剑宗',
      status: 'active',
      tags: [],
      relationships: [],
      sourceRefs: [],
    };
    seedSettingStore([locationCard]);

    const adultPack = BUILTIN_CARD_PRESET_PACKS.find((p) => p.adultOnly)!;
    expect(adultPack).toBeDefined();

    let serverSchema = createEmptyCardSchemaSpec();
    let serverAdultUnlocked = false;

    const getCardSchema = vi.fn(async () => ({
      ok: true as const,
      schema: serverSchema,
      adultUnlocked: serverAdultUnlocked,
      availablePresets: BUILTIN_CARD_PRESET_PACKS.filter(
        (p) => serverAdultUnlocked || !p.adultOnly,
      ),
    }));
    const applyCardPreset = vi.fn(
      async ({ presetId }: { projectPath: string; presetId: string }) => {
        serverSchema = applyCardSchemaActions(serverSchema, [{ op: 'apply_preset', presetId }], {
          allowAdult: serverAdultUnlocked,
        });
        return {
          ok: true as const,
          schema: serverSchema,
          preset: BUILTIN_CARD_PRESET_PACKS.find((p) => p.id === presetId),
        };
      },
    );

    (window as any).closureDesktop = {
      setting: {
        getCardSchema,
        saveCardSchema: vi.fn(async ({ schema }: { schema: CardSchemaSpec }) => {
          serverSchema = schema;
          return { ok: true as const, schema };
        }),
        applyCardPreset,
      },
    };

    const { container, unmount } = render(<SettingPage />);
    await waitFor(() => expect(getCardSchema).toHaveBeenCalled());

    // 打开自定义模板抽屉（常规全年龄项目：仅显 11 套，第 12 套成人包严格隐藏）
    fireEvent.click(container.querySelector('[data-setting-open-card-schema]')!);
    const drawerSurface = await waitFor(() => document.querySelector('[data-card-schema-drawer]'));
    expect(drawerSurface).not.toBeNull();
    expect(document.querySelector('[data-schema-adult-locked-notice]')).not.toBeNull();
    expect(document.querySelectorAll('[data-card-preset-item]')).toHaveLength(11);
    expect(document.querySelector(`[data-card-preset-item="${adultPack.id}"]`)).toBeNull();

    // 一键装载第 1 套预设包
    const firstPackId = BUILTIN_CARD_PRESET_PACKS[0].id;
    fireEvent.click(document.querySelector(`[data-apply-card-preset="${firstPackId}"]`)!);
    await waitFor(() =>
      expect(applyCardPreset).toHaveBeenCalledWith({
        projectPath: '/proj-w7',
        presetId: firstPackId,
      }),
    );
    await waitFor(() =>
      expect(
        document
          .querySelector(`[data-card-preset-item="${firstPackId}"]`)
          ?.getAttribute('data-preset-applied'),
      ).toBe('true'),
    );

    unmount();

    // 解锁成人轨道后挂载：全部 12 套预设包完整展示，含第 12 套成人专属预设包
    serverAdultUnlocked = true;
    const { container: unlockedContainer } = render(<SettingPage />);
    await waitFor(() => expect(getCardSchema).toHaveBeenCalledTimes(2));

    fireEvent.click(unlockedContainer.querySelector('[data-setting-open-card-schema]')!);
    await waitFor(() =>
      expect(document.querySelectorAll('[data-card-preset-item]')).toHaveLength(12),
    );
    expect(document.querySelector(`[data-card-preset-item="${adultPack.id}"]`)).not.toBeNull();
    expect(document.querySelector('[data-schema-adult-locked-notice]')).toBeNull();
  });

  it('5. 全部 8 种自定义字段控件（text/multiline/number/select/chips/boolean/gauge/card_ref）+ promptTier 徽标 + core_identity 锁状态完整闭环', () => {
    const customSchema: CardSchemaSpec = {
      schemaVersion: 1,
      appliedPresetIds: [],
      customCategories: [
        {
          id: 'sword_cultivator',
          label: '剑修传人',
          baseType: 'character',
          defaultTier: 'core',
        },
      ],
      customFields: [
        {
          key: 'swordTitle',
          label: '剑道尊号',
          groupLabel: '剑道面板',
          appliesTo: ['category:sword_cultivator'],
          control: 'text',
          promptTier: 'core',
          lockPolicy: 'core_identity',
          secretScope: 'public',
        },
        {
          key: 'swordMantra',
          label: '本命剑诀总纲',
          groupLabel: '剑道面板',
          appliesTo: ['character'],
          control: 'multiline',
          promptTier: 'scene_brief',
          lockPolicy: 'unlocked',
          secretScope: 'author_only',
        },
        {
          key: 'swordCount',
          label: '蕴养飞剑数',
          groupLabel: '剑道面板',
          appliesTo: ['character'],
          control: 'number',
          min: 0,
          max: 108,
          unit: '柄',
          promptTier: 'scene_brief',
          lockPolicy: 'unlocked',
          secretScope: 'public',
        },
        {
          key: 'realmStage',
          label: '当前大境界',
          groupLabel: '剑道面板',
          appliesTo: ['character'],
          control: 'select',
          options: ['筑基', '金丹', '元婴'],
          promptTier: 'core',
          lockPolicy: 'core_identity',
          secretScope: 'public',
        },
        {
          key: 'elementalAffinities',
          label: '灵根属性',
          groupLabel: '剑道面板',
          appliesTo: ['character'],
          control: 'chips',
          options: ['庚金', '天雷'],
          promptTier: 'scene_brief',
          lockPolicy: 'unlocked',
          secretScope: 'public',
        },
        {
          key: 'heartDemonAwakened',
          label: '心魔是否复苏',
          groupLabel: '剑道面板',
          appliesTo: ['character'],
          control: 'boolean',
          promptTier: 'tool_only',
          lockPolicy: 'unlocked',
          secretScope: 'public',
        },
        {
          key: 'swordIntentGauge',
          label: '剑意充盈槽',
          groupLabel: '剑道面板',
          appliesTo: ['character'],
          control: 'gauge',
          min: 0,
          max: 100,
          unit: '%',
          promptTier: 'scene_brief',
          lockPolicy: 'unlocked',
          secretScope: 'public',
        },
        {
          key: 'bondedSwordRef',
          label: '本命佩剑引用',
          groupLabel: '剑道面板',
          appliesTo: ['character'],
          control: 'card_ref',
          targetCardTypes: ['prop'],
          multiRef: false,
          promptTier: 'core',
          lockPolicy: 'core_identity',
          secretScope: 'public',
        },
      ],
    };

    let heroCard: AssetCard = {
      id: 'char-lin',
      type: 'character',
      name: '林寒渊',
      status: 'active',
      customCategory: 'sword_cultivator',
      locked: true,
      lockScope: 'core_identity',
      tags: [],
      relationships: [],
      sourceRefs: [],
      details: {
        swordIntentGauge: 40,
        bondedSwordRef: 'prop-frost-blade',
        extraNote: '保留自由扩展键',
      },
    };

    const allCards = [
      { id: 'char-lin', name: '林寒渊', type: 'character', customCategory: 'sword_cultivator' },
      { id: 'prop-frost-blade', name: '霜魄古剑', type: 'prop' },
      { id: 'prop-jade-seal', name: '镇岳玉印', type: 'prop' },
    ];

    const onSave = vi.fn((next: AssetCard) => {
      heroCard = next;
    });
    const onOpenCard = vi.fn();
    const onToggleCoreLock = vi.fn();

    const { container, rerender } = render(
      <CardForm
        card={heroCard}
        cardSchema={customSchema}
        allCards={allCards}
        onSave={onSave}
        onOpenCard={onOpenCard}
        onToggleCustomFieldCoreLock={onToggleCoreLock}
      />,
    );

    // 验证全部 8 种控件同时渲染且零裸 i18n 键名泄漏
    for (const ctrl of [
      'text',
      'multiline',
      'number',
      'select',
      'chips',
      'boolean',
      'gauge',
      'card_ref',
    ]) {
      expect(
        container.querySelector(`[data-custom-control="${ctrl}"]`),
        `missing control ${ctrl}`,
      ).not.toBeNull();
    }
    expect(container.textContent).not.toContain('settingPage.');
    expect(container.textContent).not.toContain('settingLocksTimeline.');

    // 验证 promptTier 徽标（core / scene_brief / tool_only）与 author_only 暗线徽标
    expect(
      container.querySelectorAll('[data-custom-field-prompt-tier="core"]').length,
    ).toBeGreaterThanOrEqual(3);
    expect(container.querySelector('[data-custom-field-prompt-tier="tool_only"]')).not.toBeNull();
    expect(container.querySelector('[data-custom-field-secret="author_only"]')).not.toBeNull();

    // 验证 core_identity 锁状态：因卡片已开 core_identity 防改锁，标记了 core_identity 的自定义字段激活保护高亮
    const swordTitleLockPill = container.querySelector(
      '[data-custom-field-lock-toggle="swordTitle"]',
    )!;
    expect(swordTitleLockPill).toHaveAttribute('data-custom-field-lock-policy', 'core_identity');
    expect(swordTitleLockPill).toHaveAttribute('data-custom-field-lock-active', 'true');
    fireEvent.click(swordTitleLockPill);
    expect(onToggleCoreLock).toHaveBeenCalledWith('swordTitle', false);

    // 交互验证：text / select / boolean / gauge / card_ref 均无损写回 details 并保留未托管 extraNote
    const titleInput = screen.getByLabelText('剑道尊号');
    fireEvent.change(titleInput, { target: { value: '北境凛霜剑主' } });
    fireEvent.blur(titleInput);
    rerender(
      <CardForm
        card={heroCard}
        cardSchema={customSchema}
        allCards={allCards}
        onSave={onSave}
        onOpenCard={onOpenCard}
      />,
    );

    fireEvent.click(container.querySelector('[data-custom-select-option="金丹"]')!);
    rerender(
      <CardForm
        card={heroCard}
        cardSchema={customSchema}
        allCards={allCards}
        onSave={onSave}
        onOpenCard={onOpenCard}
      />,
    );

    fireEvent.click(screen.getByRole('checkbox', { name: '心魔是否复苏' }));
    rerender(
      <CardForm
        card={heroCard}
        cardSchema={customSchema}
        allCards={allCards}
        onSave={onSave}
        onOpenCard={onOpenCard}
      />,
    );

    const slider = container.querySelector(
      '[data-custom-gauge-slider="swordIntentGauge"]',
    ) as HTMLInputElement;
    fireEvent.change(slider, { target: { value: '88' } });
    rerender(
      <CardForm
        card={heroCard}
        cardSchema={customSchema}
        allCards={allCards}
        onSave={onSave}
        onOpenCard={onOpenCard}
      />,
    );
    expect(
      container.querySelector('[data-custom-gauge-readout="swordIntentGauge"]')?.textContent,
    ).toContain('88 / 100 %');

    // card_ref 点击已绑定卡片名可直接跳转
    fireEvent.click(container.querySelector('[data-custom-cardref-jump="prop-frost-blade"]')!);
    expect(onOpenCard).toHaveBeenCalledWith('prop-frost-blade');

    expect(heroCard.details).toEqual({
      swordTitle: '北境凛霜剑主',
      realmStage: '金丹',
      heartDemonAwakened: true,
      swordIntentGauge: 88,
      bondedSwordRef: 'prop-frost-blade',
      extraNote: '保留自由扩展键',
    });
  });

  it('6. en-US 英文双语冒烟：抽屉与卡片表单零裸 i18n 键名', () => {
    act(() => {
      useAppStore.setState({ resolvedLocale: 'en-US' } as any);
    });
    const card: AssetCard = {
      id: 'char-en',
      type: 'character',
      name: 'Aria',
      status: 'active',
      characterTier: 'A',
      tags: [],
      relationships: [],
      sourceRefs: [],
      evolutionStages: [
        {
          stageId: 'st-1',
          label: 'Awakening',
          status: 'active',
          visibility: 'public',
          source: 'author',
        },
      ],
    };
    const { container } = render(<CardForm card={card} onSave={vi.fn()} />);
    expect(container.textContent).not.toContain('settingPage.');
    expect(container.textContent).not.toContain('settingLocksTimeline.');
    expect(container.textContent).toContain('↑ Promote to Tier S');
  });

  it('7. CardSchemaDrawer 自定义类别新建与 8 控件字段模板（含 core_identity 锁开关）持久化闭环', async () => {
    const propCard: AssetCard = {
      id: 'prop-pill',
      type: 'prop',
      name: '九转筑基丹',
      status: 'active',
      tags: [],
      relationships: [],
      sourceRefs: [],
    };
    seedSettingStore([propCard]);

    let persistedSchema = createEmptyCardSchemaSpec();
    const saveCardSchema = vi.fn(
      async ({ schema }: { projectPath: string; schema: CardSchemaSpec }) => {
        persistedSchema = schema;
        return { ok: true as const, schema };
      },
    );

    (window as any).closureDesktop = {
      setting: {
        getCardSchema: vi.fn(async () => ({
          ok: true as const,
          schema: persistedSchema,
          adultUnlocked: false,
          availablePresets: BUILTIN_CARD_PRESET_PACKS.filter((p) => !p.adultOnly),
        })),
        saveCardSchema,
        applyCardPreset: vi.fn(),
      },
    };

    const { container } = render(<SettingPage />);
    fireEvent.click(container.querySelector('[data-setting-open-card-schema]')!);
    await waitFor(() => expect(document.querySelector('[data-card-schema-drawer]')).not.toBeNull());

    // 切换到「自定义类别」标签并新建 elixir 子分类
    fireEvent.click(document.querySelector('[data-schema-tab="categories"]')!);
    fireEvent.change(document.querySelector('[data-schema-cat-id]')!, {
      target: { value: 'elixir' },
    });
    fireEvent.change(document.querySelector('[data-schema-cat-label]')!, {
      target: { value: '灵丹妙药' },
    });
    fireEvent.click(document.querySelector('[data-schema-cat-basetype="prop"]')!);
    fireEvent.click(document.querySelector('[data-schema-cat-save]')!);
    await waitFor(() => expect(saveCardSchema).toHaveBeenCalledTimes(1));
    expect(persistedSchema.customCategories[0]?.id).toBe('elixir');

    // 切换到「字段模板」标签并新建带 core_identity 锁保护的 gauge 字段
    fireEvent.click(document.querySelector('[data-schema-tab="fields"]')!);
    fireEvent.change(document.querySelector('[data-schema-field-key]')!, {
      target: { value: 'toxicityGauge' },
    });
    fireEvent.change(document.querySelector('[data-schema-field-label]')!, {
      target: { value: '丹毒纯度槽' },
    });
    fireEvent.click(document.querySelector('[data-schema-control-option="gauge"]')!);
    fireEvent.click(document.querySelector('[data-schema-applies-to="prop"]')!);
    fireEvent.click(document.querySelector('[data-schema-prompt-tier-option="core"]')!);
    fireEvent.click(document.querySelector('[data-schema-lock-policy-toggle]')!);
    fireEvent.click(document.querySelector('[data-schema-field-save]')!);

    await waitFor(() => expect(saveCardSchema).toHaveBeenCalledTimes(2));
    expect(persistedSchema.customFields[0]).toMatchObject({
      key: 'toxicityGauge',
      label: '丹毒纯度槽',
      control: 'gauge',
      promptTier: 'core',
      lockPolicy: 'core_identity',
    });
  });

  it('8. P1-1: SettingPage 存在 SafeDelete 桥接时删除设定卡走 SafeDeleteModal（不走 ConfirmStore），onCompleted 清理选中与列表', async () => {
    const heroCard: AssetCard = {
      id: 'char-hero-del',
      type: 'character',
      name: '林无尘',
      status: 'active',
      tags: [],
      relationships: [],
      sourceRefs: [],
    };
    const sideCard: AssetCard = {
      id: 'char-side-keep',
      type: 'character',
      name: '苏明月',
      status: 'active',
      tags: [],
      relationships: [],
      sourceRefs: [],
    };
    seedSettingStore([heroCard, sideCard]);

    const previewDeleteImpact = vi.fn(async () => ({
      target: { kind: 'setting_card' as const, id: 'char-hero-del', label: '林无尘' },
      autoCleanableRefs: [],
      reassignableRefs: [],
      hardNarrativeConflicts: [],
      affectedFileCount: 1,
    }));
    const executeSafeDelete = vi.fn(async () => ({ ok: true as const, opId: 'op-del-1' }));

    (window as any).closureDesktop = { fs: { previewDeleteImpact, executeSafeDelete } };

    render(<SettingPage />);
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '删除这张卡' }));

    const sdState = useSafeDeleteStore.getState();
    expect(sdState.modalOpen).toBe(true);
    expect(sdState.modalRequest?.mode).toBe('safe_delete');
    expect(sdState.modalRequest?.projectPath).toBe('/proj-w7');
    expect(sdState.modalRequest?.target).toEqual({
      kind: 'setting_card',
      id: 'char-hero-del',
      label: '林无尘',
    });
    expect(useConfirmStore.getState().confirmOpen).toBe(false);

    // 模拟 SafeDeleteModal 确认完成后触发 onCompleted
    act(() => {
      sdState.modalRequest?.onCompleted?.();
    });
    expect(useAppStore.getState().settingView.selectedCardId).toBeNull();
    expect(
      (useAppStore.getState().creativeFields.asset_cards as Array<{ id: string }>).map((c) => c.id),
    ).toEqual(['char-side-keep']);
  });

  it('9. P1-4①②③④⑤ + P2-2 + P2-3: 切卡滚顶、S 级未补齐锚点态、成长曲线点击滚动、无重复加号、数字单位内嵌、锁图标与无原始路径副标题', async () => {
    const incompleteSCard: AssetCard = {
      id: 'char-s-pending',
      type: 'character',
      name: '萧衍',
      status: 'active',
      tags: [],
      relationships: [],
      sourceRefs: [],
      characterTier: 'S',
      summary: '落魄世子',
    } as any;
    const secondCard: AssetCard = {
      id: 'char-b-second',
      type: 'character',
      name: '陆沉舟',
      status: 'active',
      tags: [],
      relationships: [],
      sourceRefs: [],
      characterTier: 'B',
      summary: '旧部副将',
    } as any;

    const schemaSpec: CardSchemaSpec = {
      ...createEmptyCardSchemaSpec(),
      customFields: [
        {
          key: 'spiritPower',
          label: '灵力上限',
          control: 'number',
          appliesTo: ['character'],
          unit: '点',
          promptTier: 'core',
          lockPolicy: 'core_identity',
        },
      ],
    };

    (window as any).closureDesktop = {
      setting: {
        getCardSchema: vi.fn(async () => ({
          ok: true as const,
          schema: schemaSpec,
          adultUnlocked: false,
          availablePresets: BUILTIN_CARD_PRESET_PACKS.filter((p) => !p.adultOnly),
        })),
        saveCardSchema: vi.fn(),
        applyCardPreset: vi.fn(),
      },
    };

    seedSettingStore([incompleteSCard, secondCard]);
    const { container } = render(<SettingPage />);

    // Wait for schema to hydrate so custom number field with unit renders
    await waitFor(() =>
      expect(container.querySelector('[data-custom-field-key="spiritPower"]')).not.toBeNull(),
    );

    // P1-4⑤: S 级锚点未补齐时不得显示「★ 已达最高 S 级」，应显示待补齐态
    const tierMaxEl = container.querySelector('[data-character-tier-max]');
    expect(tierMaxEl).not.toBeNull();
    expect(tierMaxEl?.getAttribute('data-character-tier-max')).toBe('incomplete');
    expect(tierMaxEl?.textContent).toBe('当前为 S 级（待补齐锚点）');
    expect(tierMaxEl?.textContent).not.toContain('★ 已达最高 S 级');

    // P1-4②: 成长曲线建立按钮无重复加号
    const initCurveBtn = container.querySelector('[data-character-init-growth-curve]');
    expect(initCurveBtn).not.toBeNull();
    expect(initCurveBtn?.textContent?.trim()).toBe('建立独立成长曲线');
    expect(initCurveBtn?.textContent).not.toContain('＋');

    // P1-4④: growth_curve 缺失锚点无英文括号且点击滚动聚焦至独立成长曲线区
    const growthChip = container.querySelector('[data-character-missing-anchor="growth_curve"]');
    expect(growthChip).not.toBeNull();
    expect(growthChip?.textContent).toBe('独立人物成长曲线');
    expect(growthChip?.textContent).not.toContain('(growth_curve)');

    const growthSection = container.querySelector(
      '[data-character-growth-curve]',
    ) as HTMLElement | null;
    expect(growthSection).not.toBeNull();
    const scrollIntoViewMock = vi.fn();
    Object.defineProperty(growthSection!, 'scrollIntoView', {
      value: scrollIntoViewMock,
      configurable: true,
    });
    fireEvent.click(growthChip!);
    expect(scrollIntoViewMock).toHaveBeenCalledTimes(1);

    // P1-4③: 数字型自定义字段单位应内嵌于 Fluent Input (.card-form-custom-number-row > .fui-Input)
    const numRow = container.querySelector(
      '[data-custom-field-key="spiritPower"].card-form-custom-number-row',
    );
    expect(numRow).not.toBeNull();
    expect(numRow?.querySelector('.fui-Input .card-form-custom-unit')?.textContent).toBe('点');

    // P2-2: 锁胶囊使用 SettingFluentIcon（.card-form-lock-capsule-icon）
    expect(container.querySelector('.card-form-lock-capsule-icon')).not.toBeNull();

    // P2-3: CardSchemaDrawer 副标题不暴露内部路径 .closure/setting/card-schema.yaml
    fireEvent.click(container.querySelector('[data-setting-open-card-schema]')!);
    await waitFor(() => expect(document.querySelector('[data-card-schema-drawer]')).not.toBeNull());
    const subtitleText =
      document.querySelector('.setting-schema-drawer-subtitle')?.textContent ?? '';
    expect(subtitleText).not.toContain('.closure/setting/card-schema.yaml');
    expect(subtitleText).not.toContain('card-schema.yaml');

    // P1-4①: 切换卡片时 .setting-right 滚动位置重置为 0
    const rightPane = container.querySelector('.setting-right') as HTMLDivElement;
    expect(rightPane).not.toBeNull();
    rightPane.scrollTop = 320;
    fireEvent.click(container.querySelector('[data-setting-card-id="char-b-second"]')!);
    await waitFor(() => expect(rightPane.scrollTop).toBe(0));

    // P1-4⑤ 对照：S 级全部 7 项锚点（含 growth_curve）补齐后显示「★ 已达最高 S 级」
    const completeSCard: AssetCard = {
      id: 'char-s-complete',
      type: 'character',
      name: '沈清秋',
      status: 'active',
      tags: [],
      relationships: [],
      sourceRefs: [],
      characterTier: 'S',
      summary: '清冷峰主',
      basics: { functionalRole: '主角/核心视角' },
      desireAndBottomline: {
        coreDesire: '护住师门全员存活',
        coreFear: '重蹈前世覆辙',
        oocAnchors: ['绝不出卖弟子'],
      },
      personality: {
        coreTraits: ['外冷内热'],
        surface: '端方雅正',
        innerTruth: '护短且爱吐槽',
      },
      voice: { speechStyle: '言简意赅，点到为止' },
      appearance: { visualSignature: '青衫折扇，眉目疏朗' },
      abilities: { core: ['修雅剑法'] },
      narrative: { storyFunction: '主线视角核心' },
    } as any;
    const { container: completeContainer } = render(
      <CardForm
        card={completeSCard}
        growthCurveRaw={[{ character_id: 'char-s-complete', start_state: '初入山门' }]}
        onSave={vi.fn()}
      />,
    );
    // Silent-by-default: complete S-tier hides redundant max-tier badge (only incomplete renders pending anchor)
    const completeMaxEl = completeContainer.querySelector('[data-character-tier-max]');
    expect(completeMaxEl).toBeNull();
  });

  it('10. P1-2 / P1-3 / P2-2 / P2-3 CSS 布局锁：防抽屉字段拉伸断层、防顶栏按钮折字、底部留白与 14px 锁图标', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const settingCss = readFileSync(resolve(here, '../src/features/setting/setting.css'), 'utf8');
    const formCss = readFileSync(resolve(here, '../src/features/setting/formCardForm.css'), 'utf8');

    // P1-2: .setting-schema-label 基准 flex: 0 0 auto，横向拉伸仅限定在 .setting-schema-form-row > .setting-schema-label
    expect(settingCss).toMatch(/\.setting-schema-label\s*\{[^}]*flex:\s*0\s+0\s+auto/s);
    expect(settingCss).toMatch(
      /\.setting-schema-form-row\s*>\s*\.setting-schema-label\s*\{[^}]*flex:\s*1\s+1\s+11rem/s,
    );

    // P1-3: 顶栏按钮不折行、不压缩，并具备 860px 容器折行规则
    expect(settingCss).toMatch(
      /\.setting-commands\s+\.setting-schema-btn\.setting-schema-btn,\s*\.setting-commands\s+\.setting-new-btn\.setting-new-btn\s*\{[^}]*flex-shrink:\s*0;[^}]*white-space:\s*nowrap/s,
    );
    expect(settingCss).toContain('@container setting-page (max-width: 860px)');

    // P2-3: 抽屉内容区双类底部呼吸留白
    expect(settingCss).toMatch(
      /\.setting-schema-drawer-content\.setting-schema-drawer-content\s*\{[^}]*padding-bottom:\s*var\(--space-xl\)/s,
    );

    // P2-2: 锁图标 0.875rem（14px）且无字面 px font-size
    expect(formCss).toMatch(/\.card-form-lock-capsule-icon[^}]*width:\s*0\.875rem/s);
    expect(settingCss).toMatch(/\.setting-cardrow-lock-icon\s*\{[^}]*width:\s*0\.875rem/s);
  });
});
