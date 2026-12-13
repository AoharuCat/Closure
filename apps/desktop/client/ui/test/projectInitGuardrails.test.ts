import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultWritingRulesConfig } from '@closure/shared-contracts';
import { useAppStore } from '../src/shared/store/appStore';

describe('initProjectContentModeConfig — auto-preset recommended worldGuardrails', () => {
  let initProjectContentMode: ReturnType<typeof vi.fn>;
  let syncField: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    initProjectContentMode = vi.fn(async (_projectPath: string, mode: 'all_ages' | 'r18') =>
      createDefaultWritingRulesConfig({
        bookDistributionProfile: mode === 'r18' ? 'adult_native_r18' : 'public_serialized',
      }),
    );
    syncField = vi.fn(async () => ({ ok: true }));

    (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
      setting: { initProjectContentMode, syncField },
    };

    useAppStore.setState({
      currentProject: null,
      creativeFields: {},
      projectWritingRulesByPath: {},
    } as never);
  });

  it('initializes public_serialized recommended worldGuardrails when world_guardrails is unset and persists on active project', async () => {
    useAppStore.setState({
      currentProject: {
        projectId: 'proj-pub',
        name: '青云剑歌',
        path: '/projects/qingyun',
        type: 'novel',
      },
    } as never);
    useAppStore.setState({
      creativeFields: {
        creative_brief: {
          rawRequirement: '传统仙侠升级',
          genre_tags: ['仙侠', '修仙'],
          commitments: [],
        },
        world_setting: {
          premise: '灵气复苏后的九州修仙界',
        },
      },
    } as never);

    const rules = await useAppStore
      .getState()
      .initProjectContentModeConfig('/projects/qingyun', 'all_ages');

    expect(rules.bookDistributionProfile).toBe('public_serialized');
    const ws = useAppStore.getState().creativeFields.world_setting as Record<string, any>;
    expect(ws.premise).toBe('灵气复苏后的九州修仙界');
    expect(ws.world_guardrails).toBeDefined();
    expect(ws.world_guardrails.presetPackId).toBe('male-progression');
    expect(ws.world_guardrails.rationalAntagonistAndAntiSycophancy.enabled).toBe(true);
    expect(ws.world_guardrails.reversalThreeConditions.enabled).toBe(true);
    expect(ws.world_guardrails.antiDeusExMachinaAndSanderson.enabled).toBe(true);
    expect(ws.world_guardrails.powerAndMapGuard.enabled).toBe(true);
    expect(syncField).toHaveBeenCalledWith(
      '/projects/qingyun',
      'world_setting',
      expect.objectContaining({
        premise: '灵气复苏后的九州修仙界',
        world_guardrails: expect.objectContaining({ presetPackId: 'male-progression' }),
      }),
    );
  });

  it('initializes adult_native_r18 recommended worldGuardrails with persona tension anchor for r18 mode', async () => {
    const rules = await useAppStore
      .getState()
      .initProjectContentModeConfig('/projects/velvet', 'r18');

    expect(rules.bookDistributionProfile).toBe('adult_native_r18');
    const ws = useAppStore.getState().creativeFields.world_setting as Record<string, any>;
    expect(ws.world_guardrails.presetPackId).toBe('r18-persona-tension');
    expect(ws.world_guardrails.romanceAndPersonaGuard.enabled).toBe(true);
    expect(ws.world_guardrails.romanceAndPersonaGuard.intimacyPersonaAnchor).toBeTruthy();
  });

  it('preserves existing user-configured world_guardrails and never mutates a different currently open project', async () => {
    const existingGuardrails = {
      presetPackId: 'custom-author-pack',
      rationalAntagonistAndAntiSycophancy: {
        enabled: false,
        antiSycophancy: false,
        boundedRationalityVillains: true,
        independentNpcAgendas: true,
      },
    };
    useAppStore.setState({
      currentProject: {
        projectId: 'proj-a',
        name: '已打开旧书',
        path: '/projects/book-a',
        type: 'novel',
      },
    } as never);
    useAppStore.setState({
      creativeFields: {
        world_setting: {
          world_guardrails: existingGuardrails,
        },
      },
    } as never);

    // 1. Re-initializing Book A does NOT overwrite its existing world_guardrails
    await useAppStore.getState().initProjectContentModeConfig('/projects/book-a', 'all_ages');
    expect(
      (useAppStore.getState().creativeFields.world_setting as Record<string, any>).world_guardrails,
    ).toEqual(existingGuardrails);
    expect(syncField).not.toHaveBeenCalled();

    // 2. Initializing newly created Book B while Book A is still active delegates persistence to main IPC without clobbering Book A
    await useAppStore.getState().initProjectContentModeConfig('/projects/book-b', 'r18');
    expect(initProjectContentMode).toHaveBeenCalledWith('/projects/book-b', 'r18');
    expect(
      (useAppStore.getState().creativeFields.world_setting as Record<string, any>).world_guardrails,
    ).toEqual(existingGuardrails);
    expect(syncField).not.toHaveBeenCalled();
  });
});
