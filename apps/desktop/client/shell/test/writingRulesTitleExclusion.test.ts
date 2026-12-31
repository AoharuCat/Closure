import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  configureWritingStyleAndRulesHandler,
  loadProjectWritingRules,
  saveProjectWritingRules,
} from '../main/ipc/toolHandlers/writingRulesAndBatchHandlers';
import {
  applyTitleRuleMutualExclusion,
  mergeChapterTitlePolicyPatch,
} from '../main/ipc/toolHandlers/writingRulesTitlePolicyMerge';

describe('chapterTitlePolicy atomic mutual exclusion across save and handler paths', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function createProjectDir(): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-title-rule-mutex-'));
    tempDirs.push(dir);
    mkdirSync(path.join(dir, 'settings'), { recursive: true });
    writeFileSync(
      path.join(dir, 'project.yaml'),
      [
        'meta:',
        '  id: "p-title"',
        '  name: "测试作品"',
        '  type: novel',
        '  version: 1',
        '  created_at: "2026-01-01T00:00:00.000Z"',
        '  updated_at: "2026-01-01T00:00:00.000Z"',
        'storyboard: {}',
        '',
      ].join('\n'),
      'utf8',
    );
    return dir;
  }

  function runConfigureTool(projectDir: string, params: Record<string, unknown>) {
    return configureWritingStyleAndRulesHandler({
      params,
      projectDir,
      sessionId: 'sess-title-mutex',
      abort: new AbortController().signal,
    });
  }

  it('resolves conflicting whole-object and simultaneous dual-key inputs cleanly in merge helpers', () => {
    // 1. Stale presetCardId carried alongside new customRulePrompt -> presetCardId cleared
    const toCustom = applyTitleRuleMutualExclusion(
      { presetCardId: 'preset-a', customRulePrompt: '双段意象标题' },
      { presetCardId: 'preset-a', minChars: 4 },
    );
    expect(toCustom.customRulePrompt).toBe('双段意象标题');
    expect(toCustom.presetCardId).toBeUndefined();
    expect(toCustom.minChars).toBe(4);

    // 2. Stale customRulePrompt carried alongside new presetCardId -> customRulePrompt cleared
    const toPreset = applyTitleRuleMutualExclusion(
      { presetCardId: 'preset-b', customRulePrompt: '双段意象标题' },
      { customRulePrompt: '双段意象标题', maxChars: 16 },
    );
    expect(toPreset.presetCardId).toBe('preset-b');
    expect(toPreset.customRulePrompt).toBeUndefined();
    expect(toPreset.maxChars).toBe(16);

    // 3. Both newly set simultaneously -> explicit customRulePrompt wins, presetCardId cleared
    const dualNew = applyTitleRuleMutualExclusion(
      { presetCardId: 'preset-c', customRulePrompt: '强制自定义优先' },
      undefined,
    );
    expect(dualNew.customRulePrompt).toBe('强制自定义优先');
    expect(dualNew.presetCardId).toBeUndefined();

    // 4. Policy-level merge resolves both defaultRule and volumeOverrides
    const mergedPolicy = mergeChapterTitlePolicyPatch(
      {
        defaultRule: { presetCardId: 'preset-book', enabled: true },
        volumeOverrides: {
          'phase-1': { customRulePrompt: '旧卷规则', enabled: true },
        },
      },
      {
        defaultRule: { presetCardId: 'preset-book', customRulePrompt: '新全书自定义' },
        volumeOverrides: {
          'phase-1': { presetCardId: 'preset-v1', customRulePrompt: '旧卷规则' },
        },
      },
    );
    const defaultRule = mergedPolicy.defaultRule as Record<string, unknown>;
    const phase1 = (mergedPolicy.volumeOverrides as Record<string, Record<string, unknown>>)[
      'phase-1'
    ]!;
    expect(defaultRule.customRulePrompt).toBe('新全书自定义');
    expect(defaultRule.presetCardId).toBeUndefined();
    expect(phase1.presetCardId).toBe('preset-v1');
    expect(phase1.customRulePrompt).toBeUndefined();
  });

  it('atomically clears customRulePrompt when writing presetCardId and clears presetCardId when writing customRulePrompt via saveProjectWritingRules', async () => {
    const projectDir = createProjectDir();

    const seeded = await saveProjectWritingRules(projectDir, {
      chapterTitlePolicy: {
        volumeOverrides: {
          'phase-1': {
            phaseId: 'phase-1',
            customRulePrompt: '每章标题采用四字古风短语',
            exampleTitles: ['霜落寒江'],
          },
        },
      },
    });
    expect(seeded.ok).toBe(true);
    if (!seeded.ok) return;
    expect(seeded.rules.chapterTitlePolicy.volumeOverrides['phase-1']?.customRulePrompt).toBe(
      '每章标题采用四字古风短语',
    );
    expect(
      seeded.rules.chapterTitlePolicy.volumeOverrides['phase-1']?.presetCardId,
    ).toBeUndefined();

    const switchedToPreset = await saveProjectWritingRules(projectDir, {
      chapterTitlePolicy: {
        volumeOverrides: {
          'phase-1': {
            presetCardId: 'title-preset-suspense',
          },
        },
      },
    });
    expect(switchedToPreset.ok).toBe(true);
    if (!switchedToPreset.ok) return;
    const afterPreset = switchedToPreset.rules.chapterTitlePolicy.volumeOverrides['phase-1'];
    expect(afterPreset?.presetCardId).toBe('title-preset-suspense');
    expect(afterPreset?.customRulePrompt).toBeUndefined();
    expect(afterPreset?.exampleTitles).toEqual(['霜落寒江']);

    const switchedToCustom = await saveProjectWritingRules(projectDir, {
      chapterTitlePolicy: {
        volumeOverrides: {
          'phase-1': {
            customRulePrompt: '双段破折号意象标题',
          },
        },
      },
    });
    expect(switchedToCustom.ok).toBe(true);
    if (!switchedToCustom.ok) return;
    const afterCustom = switchedToCustom.rules.chapterTitlePolicy.volumeOverrides['phase-1'];
    expect(afterCustom?.customRulePrompt).toBe('双段破折号意象标题');
    expect(afterCustom?.presetCardId).toBeUndefined();

    const reloaded = await loadProjectWritingRules(projectDir);
    expect(reloaded.chapterTitlePolicy.volumeOverrides['phase-1']?.customRulePrompt).toBe(
      '双段破折号意象标题',
    );
    expect(reloaded.chapterTitlePolicy.volumeOverrides['phase-1']?.presetCardId).toBeUndefined();
  });

  it('preserves existing presetCardId when updating unrelated volume override fields', async () => {
    const projectDir = createProjectDir();

    await saveProjectWritingRules(projectDir, {
      chapterTitlePolicy: {
        volumeOverrides: {
          'phase-2': {
            presetCardId: 'title-preset-urban',
            minChars: 4,
          },
        },
      },
    });

    const updated = await saveProjectWritingRules(projectDir, {
      chapterTitlePolicy: {
        volumeOverrides: {
          'phase-2': {
            maxChars: 16,
          },
        },
      },
    });
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    expect(updated.rules.chapterTitlePolicy.volumeOverrides['phase-2']?.presetCardId).toBe(
      'title-preset-urban',
    );
    expect(updated.rules.chapterTitlePolicy.volumeOverrides['phase-2']?.minChars).toBe(4);
    expect(updated.rules.chapterTitlePolicy.volumeOverrides['phase-2']?.maxChars).toBe(16);
  });

  it('enforces mutual exclusion in configureWritingStyleAndRulesHandler for volumeTitleOverride, chapterTitlePolicy whole-object updates, and natural-language instructions', async () => {
    const projectDir = createProjectDir();

    // 1. Seed volumeTitleOverride with customRulePrompt via agent tool
    await runConfigureTool(projectDir, {
      volumeTitleOverride: {
        phaseId: 'phase-1',
        rule: {
          customRulePrompt: '四字古风意象',
          exampleTitles: ['孤灯照雪'],
        },
      },
    });
    let persisted = await loadProjectWritingRules(projectDir);
    expect(persisted.chapterTitlePolicy.volumeOverrides['phase-1']?.customRulePrompt).toBe(
      '四字古风意象',
    );
    expect(persisted.chapterTitlePolicy.volumeOverrides['phase-1']?.presetCardId).toBeUndefined();

    // 2. Switch volumeTitleOverride from custom -> preset via agent tool
    await runConfigureTool(projectDir, {
      volumeTitleOverride: {
        phaseId: 'phase-1',
        rule: { presetCardId: 'title-preset-suspense' },
      },
    });
    persisted = await loadProjectWritingRules(projectDir);
    expect(persisted.chapterTitlePolicy.volumeOverrides['phase-1']?.presetCardId).toBe(
      'title-preset-suspense',
    );
    expect(
      persisted.chapterTitlePolicy.volumeOverrides['phase-1']?.customRulePrompt,
    ).toBeUndefined();

    // 3. Switch volumeTitleOverride back from preset -> custom via agent tool
    await runConfigureTool(projectDir, {
      volumeTitleOverride: {
        phaseId: 'phase-1',
        rule: { customRulePrompt: '悬疑动词钩子' },
      },
    });
    persisted = await loadProjectWritingRules(projectDir);
    expect(persisted.chapterTitlePolicy.volumeOverrides['phase-1']?.customRulePrompt).toBe(
      '悬疑动词钩子',
    );
    expect(persisted.chapterTitlePolicy.volumeOverrides['phase-1']?.presetCardId).toBeUndefined();

    // 4. Whole-object chapterTitlePolicy update on defaultRule & volumeOverrides carrying stale keys
    await runConfigureTool(projectDir, {
      chapterTitlePolicy: {
        defaultRule: { presetCardId: 'title-preset-literary', enabled: true },
        volumeOverrides: {
          'phase-1': {
            phaseId: 'phase-1',
            customRulePrompt: '悬疑动词钩子',
            presetCardId: 'title-preset-noir',
          },
          'vol-2': {
            phaseId: 'vol-2',
            presetCardId: 'title-preset-volume-2',
          },
        },
      },
    });
    persisted = await loadProjectWritingRules(projectDir);
    expect(persisted.chapterTitlePolicy.defaultRule?.presetCardId).toBe('title-preset-literary');
    expect(persisted.chapterTitlePolicy.defaultRule?.customRulePrompt).toBeUndefined();
    expect(persisted.chapterTitlePolicy.volumeOverrides['phase-1']?.presetCardId).toBe(
      'title-preset-noir',
    );
    expect(
      persisted.chapterTitlePolicy.volumeOverrides['phase-1']?.customRulePrompt,
    ).toBeUndefined();
    expect(persisted.chapterTitlePolicy.volumeOverrides['vol-2']?.presetCardId).toBe(
      'title-preset-volume-2',
    );

    // 5. Whole-object chapterTitlePolicy update switching defaultRule preset -> custom while carrying stale presetCardId
    await runConfigureTool(projectDir, {
      chapterTitlePolicy: {
        defaultRule: {
          presetCardId: 'title-preset-literary',
          customRulePrompt: '全书统一意象副题',
        },
      },
    });
    persisted = await loadProjectWritingRules(projectDir);
    expect(persisted.chapterTitlePolicy.defaultRule?.customRulePrompt).toBe('全书统一意象副题');
    expect(persisted.chapterTitlePolicy.defaultRule?.presetCardId).toBeUndefined();

    // 6. Natural-language instruction for vol-2 clears pre-existing presetCardId on vol-2
    await runConfigureTool(projectDir, {
      instruction: '第2卷所有章名统一用双段破折号意象，比如《沉沦——The Revolution》',
    });
    persisted = await loadProjectWritingRules(projectDir);
    expect(persisted.chapterTitlePolicy.volumeOverrides['vol-2']?.customRulePrompt).toContain(
      '第2卷所有章名统一用双段破折号意象',
    );
    expect(persisted.chapterTitlePolicy.volumeOverrides['vol-2']?.presetCardId).toBeUndefined();

    // 7. Natural-language instruction for book defaultRule clears pre-existing presetCardId
    await runConfigureTool(projectDir, {
      chapterTitlePolicy: {
        defaultRule: { presetCardId: 'title-preset-hook' },
      },
    });
    await runConfigureTool(projectDir, {
      instruction: '全书章名格式统一为四字短语，比如《霜落寒江》',
    });
    persisted = await loadProjectWritingRules(projectDir);
    expect(persisted.chapterTitlePolicy.defaultRule?.customRulePrompt).toContain(
      '全书章名格式统一为四字短语',
    );
    expect(persisted.chapterTitlePolicy.defaultRule?.presetCardId).toBeUndefined();
  });
});
