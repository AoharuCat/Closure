import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';

const ipcHandlers = vi.hoisted(() => new Map<string, (...args: any[]) => any>());

vi.mock('electron', () => ({
  app: {
    getPath: () => tmpdir(),
    isPackaged: false,
  },
  ipcMain: {
    handle: vi.fn((channel: string, fn: (...args: any[]) => any) => {
      ipcHandlers.set(channel, fn);
    }),
    removeHandler: vi.fn((channel: string) => {
      ipcHandlers.delete(channel);
    }),
    on: vi.fn(),
  },
}));

const capturedToolParams = vi.hoisted(() => new Map<string, Record<string, unknown>>());

vi.mock('../main/ipc/toolHandlers/deepInquiryHandlers', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    deepInquiryStartHandler: vi.fn(async (ctx: { params: Record<string, unknown> }) => {
      capturedToolParams.set('deep_inquiry_start', ctx.params);
      return { title: 'deep_inquiry_start', output: 'ok', metadata: { ok: true } };
    }),
  };
});

vi.mock('../main/ipc/toolHandlers/hindsightToolHandlers', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    handleRecordAuthorOpinionTool: vi.fn((_dir: string, params: Record<string, unknown>) => {
      capturedToolParams.set('record_author_opinion', params);
      return { ok: true, receiptPill: { summary: 'ok' } };
    }),
  };
});

import { sanitizePersonaQuirksFromPayload, shouldSanitizeToolArgs } from '@closure/desktop-agent';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import { nativeDialoguePorts } from '../main/runtime/piDurable/dialogueHostRegistry';
import { handleToolExecute } from '../main/ipc/toolExecution';
import {
  _setClosureUserHomeForTest,
  loadGlobalLeaderPersona,
  loadProjectLeaderPersonaOverride,
  registerWritingRulesAndBatchIpc,
  resolveProjectEffectiveLeaderPersona,
  saveGlobalLeaderPersona,
  saveProjectLeaderPersonaOverride,
} from '../main/ipc/toolHandlers/writingRulesAndBatchHandlers';

describe('Workstream B — Shell 多自定义人设持久化与删空防幽灵复活测试', () => {
  let rootTempDir: string;
  let projectDir: string;
  let fakeHomeDir: string;

  beforeEach(() => {
    rootTempDir = mkdtempSync(path.join(tmpdir(), 'closure-persona-multi-'));
    projectDir = path.join(rootTempDir, 'novel-proj');
    fakeHomeDir = path.join(rootTempDir, 'fake-home');
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(fakeHomeDir, { recursive: true });
    allowPath(rootTempDir);
    allowPath(projectDir);
    _setClosureUserHomeForTest(fakeHomeDir);
    ipcHandlers.clear();
    registerWritingRulesAndBatchIpc();
  });

  afterEach(() => {
    _setClosureUserHomeForTest(null);
    rmBestEffort(rootTempDir);
  });

  it('支持全局保存 neko_liuli 与多个自定义人设、切换激活项，并在删除最后一个自定义人设（customPersonas: []）时彻底清空旧字段不复活', () => {
    const savedMulti = saveGlobalLeaderPersona({
      presetId: 'custom',
      authorTitle: '铲屎官',
      quirkLevel: 'lively',
      activeCustomPersonaId: 'cp-2',
      customPersonas: [
        {
          id: 'cp-1',
          name: '琉璃微调版',
          subtitle: '双倍草莓小鱼干猫娘',
          prompt: '本喵今天要盯紧每一场戏的五感张力喵~',
        },
        {
          id: 'cp-2',
          name: '罗德岛夜班总工',
          subtitle: '深夜改稿搭子',
          prompt: '咖啡管够，今晚把第三卷伏笔线路全部焊牢。',
        },
      ],
    });

    expect(savedMulti.presetId).toBe('custom');
    expect(savedMulti.activeCustomPersonaId).toBe('cp-2');
    expect(savedMulti.customPersonas).toHaveLength(2);
    expect(savedMulti.customName).toBe('罗德岛夜班总工');
    expect(savedMulti.customPersonaPrompt).toContain('咖啡管够');

    // 切换到内置猫娘 neko_liuli 时，保留已保存的 2 个自定义人设库不丢失
    const switchedToLiuli = saveGlobalLeaderPersona({
      presetId: 'neko_liuli',
      authorTitle: '主人',
    });
    expect(switchedToLiuli.presetId).toBe('neko_liuli');
    expect(switchedToLiuli.authorTitle).toBe('主人');
    expect(switchedToLiuli.customPersonas).toHaveLength(2);

    // 删除最后一个自定义人设（显式传入 customPersonas: []）-> 绝不能被 deepMergePlain + 旧 customPersonaPrompt 复活为 custom-default！
    const afterDeleteAll = saveGlobalLeaderPersona({
      presetId: 'closure_engineer',
      customPersonas: [],
    });
    expect(afterDeleteAll.presetId).toBe('closure_engineer');
    expect(afterDeleteAll.customPersonas).toEqual([]);
    expect(afterDeleteAll.activeCustomPersonaId).toBeUndefined();
    expect(afterDeleteAll.customName).toBeUndefined();
    expect(afterDeleteAll.customPersonaPrompt).toBeUndefined();

    const reloaded = loadGlobalLeaderPersona();
    expect(reloaded.customPersonas).toEqual([]);
    expect(reloaded.customName).toBeUndefined();
    expect(reloaded.customPersonaPrompt).toBeUndefined();
  });

  it('兼容磁盘旧版单自定义人设无损迁移与旧式调用方仅传 customName/customPersonaPrompt 保存', async () => {
    const legacyGlobalFile = path.join(fakeHomeDir, '.closure', 'user', 'leader-persona.json');
    mkdirSync(path.dirname(legacyGlobalFile), { recursive: true });
    writeFileSync(
      legacyGlobalFile,
      JSON.stringify({
        enabled: true,
        presetId: 'custom',
        authorTitle: '博士',
        quirkLevel: 'moderate',
        customName: '旧版独苗人设',
        customPersonaPrompt: '旧版未带数组的单条自定义人设内容。',
      }),
      'utf-8',
    );

    const loadedLegacy = loadGlobalLeaderPersona();
    expect(loadedLegacy.customPersonas).toEqual([
      {
        id: 'custom-default',
        name: '旧版独苗人设',
        prompt: '旧版未带数组的单条自定义人设内容。',
      },
    ]);
    expect(loadedLegacy.activeCustomPersonaId).toBe('custom-default');

    // 旧式调用方直接更新 customName / customPersonaPrompt 时同步写回激活项
    const updatedViaLegacyPatch = saveGlobalLeaderPersona({
      customName: '升级后人设名',
      customPersonaPrompt: '更新后的提示词内容。',
    });
    expect(updatedViaLegacyPatch.customPersonas[0]?.name).toBe('升级后人设名');
    expect(updatedViaLegacyPatch.customPersonas[0]?.prompt).toBe('更新后的提示词内容。');

    // 在全新单项目覆盖上测试 overrideConfig 与扁平传参两种模式的增删闭环
    const projSaved = await saveProjectLeaderPersonaOverride(projectDir, {
      mode: 'override',
      overrideConfig: {
        presetId: 'custom',
        authorTitle: '主人',
        customPersonas: [
          {
            id: 'proj-cp-1',
            name: '单书专属猫仙',
            prompt: '专为本书暗黑奇幻世界观定制的猫神搭档。',
          },
        ],
        activeCustomPersonaId: 'proj-cp-1',
      },
    });
    expect(projSaved.overrideConfig?.customPersonas).toHaveLength(1);
    expect(projSaved.overrideConfig?.customName).toBe('单书专属猫仙');

    const effectiveBeforeClear = resolveProjectEffectiveLeaderPersona(projectDir);
    expect(effectiveBeforeClear.presetId).toBe('custom');
    expect(effectiveBeforeClear.customPersonas[0]?.id).toBe('proj-cp-1');

    // 单项目覆盖删除最后一个自定义人设（结构化 overrideConfig 路径）
    const projCleared = await saveProjectLeaderPersonaOverride(projectDir, {
      mode: 'override',
      overrideConfig: {
        presetId: 'neko_liuli',
        customPersonas: [],
      },
    });
    expect(projCleared.overrideConfig?.presetId).toBe('neko_liuli');
    expect(projCleared.overrideConfig?.customPersonas).toEqual([]);
    expect(projCleared.overrideConfig?.activeCustomPersonaId).toBeUndefined();
    expect(projCleared.overrideConfig?.customName).toBeUndefined();
    expect(projCleared.overrideConfig?.customPersonaPrompt).toBeUndefined();

    // 扁平传参路径同样尊重 customPersonas: []
    await saveProjectLeaderPersonaOverride(projectDir, {
      presetId: 'custom',
      customName: '临时单书人设',
      customPersonaPrompt: '临时单书提示词',
    });
    expect(
      loadProjectLeaderPersonaOverride(projectDir).overrideConfig?.customPersonas,
    ).toHaveLength(1);

    const flatCleared = await saveProjectLeaderPersonaOverride(projectDir, {
      presetId: 'closure_engineer',
      customPersonas: [],
    });
    expect(flatCleared.overrideConfig?.customPersonas).toEqual([]);
    expect(flatCleared.overrideConfig?.customName).toBeUndefined();
    expect(flatCleared.overrideConfig?.customPersonaPrompt).toBeUndefined();
  });

  it('Shell 单一关口 toolExecution.ts 对旁路直调工具统一净水（含 screenwriting_blueprint_commit / setting_md_update / deep_inquiry_start / record_author_opinion）', async () => {
    capturedToolParams.clear();
    const prevAssert = nativeDialoguePorts.assertNativeWorkbenchEffect;
    const prevPrepare = nativeDialoguePorts.prepareNativeWorkbenchEffect;
    nativeDialoguePorts.assertNativeWorkbenchEffect = vi.fn(async () => undefined);
    nativeDialoguePorts.prepareNativeWorkbenchEffect = vi.fn(async () => undefined);

    saveGlobalLeaderPersona({
      enabled: true,
      presetId: 'custom',
      authorTitle: '主人',
      quirkLevel: 'lively',
      activeCustomPersonaId: 'cp-gate',
      customPersonas: [
        {
          id: 'cp-gate',
          name: '幻梦司辰',
          prompt: '自称「本尊」，口头禅：“绝绝子”。',
        },
      ],
    });

    const nativeTurnReference = {
      sessionId: 'sess-gate',
      originalRequestId: 'req-gate',
      toolOccurrence: {
        providerCallId: 'call-1',
        toolName: 'test',
        occurrenceIndex: 0,
      },
    };
    const abort = new AbortController().signal;

    writeFileSync(
      path.join(projectDir, 'project.yaml'),
      [
        'meta:',
        '  id: proj-persona-gate',
        '  name: 净水测试书',
        '  type: novel',
        '  version: 1',
        '  created_at: "2026-12-25T00:00:00.000Z"',
        '  updated_at: "2026-12-25T00:00:00.000Z"',
        'storyboard:',
        '  scenes: []',
        '',
      ].join('\n'),
      'utf-8',
    );

    try {
      const bpRes = await handleToolExecute({
        toolId: 'screenwriting_blueprint_commit',
        params: {
          conception: {
            coreSellingPoint:
              '（幻梦司辰觉得超赞）\n本喵整理的总纲像精密电路排线，主角在暴雨夜夺回密信，顺手焊死逻辑漏洞喵~',
          },
        },
        projectDir,
        sessionId: 'sess-gate',
        abort,
        nativeTurnReference: nativeTurnReference as never,
      });

      await handleToolExecute({
        toolId: 'deep_inquiry_start',
        params: {
          rootQuestion: '幻梦司辰：主线伏笔断路悬空怎么办喵~',
          userInstructions: '给主人整理的排查任务，本总工建议核对人物动机短路跳闸',
        },
        projectDir,
        sessionId: 'sess-gate',
        abort,
      });

      await handleToolExecute({
        toolId: 'record_author_opinion',
        params: {
          action: 'retain',
          canonicalKey: 'style.no_jargon',
          content: '本喵记住啦：大纲避免飞线抢修方案，绝绝子喵~',
        },
        projectDir,
        sessionId: 'sess-gate',
        abort,
        nativeTurnReference: nativeTurnReference as never,
      });

      const persistedProjectYaml = readFileSync(path.join(projectDir, 'project.yaml'), 'utf-8');
      expect(bpRes.metadata?.ok).toBe(true);
      expect(persistedProjectYaml).toContain('夺回密信');
      expect(persistedProjectYaml).not.toContain('幻梦司辰');
      expect(persistedProjectYaml).not.toContain('本喵');
      expect(persistedProjectYaml).not.toContain('电路排线');
      expect(persistedProjectYaml).not.toContain('焊死逻辑漏洞');
      expect(persistedProjectYaml).not.toContain('喵~');

      // setting_md_update 经同一单源白名单进入 toolExecution.ts 净水中间件（保留 settingId 结构键）
      expect(shouldSanitizeToolArgs('setting_md_update')).toBe(true);
      const settingSanitized = sanitizePersonaQuirksFromPayload(
        {
          settingId: 'world-core',
          actions: [
            {
              op: 'create_file',
              title: '世界观设定',
              content: '本尊认为第三章设定存在水章泄压掉电，城邦依靠潮汐塔供能，绝绝子！',
            },
          ],
        },
        resolveProjectEffectiveLeaderPersona(projectDir),
      ).value;
      expect(settingSanitized.settingId).toBe('world-core');
      expect(settingSanitized.actions[0]?.content).toContain('潮汐塔供能');
      expect(settingSanitized.actions[0]?.content).not.toContain('本尊');
      expect(settingSanitized.actions[0]?.content).not.toContain('水章泄压掉电');
      expect(settingSanitized.actions[0]?.content).not.toContain('绝绝子');

      const inquiry = capturedToolParams.get('deep_inquiry_start');
      expect(inquiry?.rootQuestion).not.toContain('幻梦司辰');
      expect(inquiry?.rootQuestion).not.toContain('伏笔断路悬空');
      expect(inquiry?.rootQuestion).not.toContain('喵~');
      expect(inquiry?.userInstructions).not.toContain('给主人整理的');
      expect(inquiry?.userInstructions).not.toContain('本总工');
      expect(inquiry?.userInstructions).not.toContain('短路跳闸');

      const opinion = capturedToolParams.get('record_author_opinion');
      expect(opinion?.canonicalKey).toBe('style.no_jargon');
      expect(opinion?.content).not.toContain('本喵');
      expect(opinion?.content).not.toContain('飞线抢修');
      expect(opinion?.content).not.toContain('绝绝子');
      expect(opinion?.content).not.toContain('喵~');
    } finally {
      nativeDialoguePorts.assertNativeWorkbenchEffect = prevAssert;
      nativeDialoguePorts.prepareNativeWorkbenchEffect = prevPrepare;
    }
  });
});
