import {
  WORKSPACE_DIRECTORY_NAME,
  chapterFrontmatterInner,
  createDefaultChapterDistributionPolicy,
  createDefaultWritingRulesConfig,
  splitChapterFrontmatter,
  updateFrontmatter,
  type ChapterRuleOverrides,
} from '@closure/shared-contracts';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as yaml from 'yaml';
import {
  isAdultUnlockedMode,
  resolveActiveFictionRulePacks,
} from '../src/lint/fictionRulesetLoader';
import { createDefaultChapterDistributionPolicyForBrief } from '../src/nodes/briefRuleHelpers';
import { resolveChapterAllowAdult } from '../src/nodes/multi-review-node';
import { compileCameraDiscipline } from '../src/writing-rules/cameraDisciplineCompiler';
import { resolveCrossChapterCanonContext } from '../src/writing-rules/dualTrackCanonIsolation';
import {
  compileDialogueAndInquiryRulesSummary,
  compileRevisionPolishRules,
  compileWriterChapterRules,
} from '../src/writing-rules/projectRulesLoader';
import {
  compileAdultIntimacyEngine,
  compilePlatformCompliantWelfare,
  projectWritingRulesForTvd,
  resolveAdultModelRoutingHint,
} from '../src/writing-rules/welfareAndIntimacyCompiler';
import { rmBestEffort } from './rmBestEffort';

describe('Round 28 [Micro P1-4]: updateFrontmatter yaml.parse round-trip validation', () => {
  it('produces 100% yaml.parse-valid frontmatter for zero-indent sequences, multiline block scalars with blank lines, BOM, and empty frontmatter', () => {
    const cases: Array<{
      name: string;
      input: string;
      action: Parameters<typeof updateFrontmatter>[1];
      expected: Record<string, unknown>;
      expectedBody: string;
    }> = [
      {
        name: 'zero-indent sequence + preserved metadata',
        input: [
          '\uFEFF---  ',
          "id: 'char-01'",
          "type: 'character'",
          'tags:',
          '- 主角',
          '- 战斗',
          'linked_entities:',
          '- org-1',
          "rating_scope: 'adult_only'",
          'adult_only: true',
          '--- \t',
          '# 主角',
        ].join('\n'),
        action: { op: 'update_meta', tags: ['主角', '成长'] },
        expected: {
          id: 'char-01',
          type: 'character',
          tags: ['主角', '成长'],
          linked_entities: ['org-1'],
          rating_scope: 'adult_only',
          adult_only: true,
        },
        expectedBody: '# 主角',
      },
      {
        name: 'multiline block scalar with blank lines and ----/---note inside',
        input: [
          '---',
          "id: 'lore-02'",
          'type: |',
          '  第一行',
          '',
          '  ----',
          '  ---note',
          "tags: ['世界']",
          "linked_entities: ['ent-a']",
          "rating_scope: 'general'",
          'adult_only: false',
          '---',
          '正文\n---\n尾注',
        ].join('\n'),
        action: { op: 'update_meta', type: 'worldbuilding' },
        expected: {
          id: 'lore-02',
          type: 'worldbuilding',
          tags: ['世界'],
          linked_entities: ['ent-a'],
          rating_scope: 'general',
          adult_only: false,
        },
        expectedBody: '正文\n---\n尾注',
      },
      {
        name: 'empty frontmatter with prose --- divider',
        input: '---\n---\n正文内容\n---\n尾注',
        action: { op: 'update_meta', type: 'faction', tags: ['阵营'] },
        expected: {
          type: 'faction',
          tags: ['阵营'],
        },
        expectedBody: '正文内容\n---\n尾注',
      },
      {
        name: 'flow sequence with unquoted apostrophe/quote + YAML tag/anchor multiline flow',
        input: [
          '---',
          "id: 'flow-apostrophe'",
          "tags: [O'Brien, Chang'an, 5\" blade]",
          'linked_entities: !!seq [',
          '  ent-old-1,',
          '  ent-old-2',
          ']',
          "rating_scope: 'adult_only'",
          'adult_only: true',
          '---',
          '# 正文',
        ].join('\n'),
        action: { op: 'update_meta', tags: ['英雄'], linked_entities: ['ent-new'] },
        expected: {
          id: 'flow-apostrophe',
          tags: ['英雄'],
          linked_entities: ['ent-new'],
          rating_scope: 'adult_only',
          adult_only: true,
        },
        expectedBody: '# 正文',
      },
    ];

    for (const c of cases) {
      const updated = updateFrontmatter(c.input, c.action);
      const inner = chapterFrontmatterInner(updated);
      expect(inner, c.name).not.toBeNull();
      const parsed = yaml.parse(inner!) as Record<string, unknown>;
      expect(parsed, c.name).toEqual(c.expected);
      expect(splitChapterFrontmatter(updated).body, c.name).toBe(c.expectedBody);
    }
  });
});

describe('Round 28 [Micro P1-3]: public_serialized Fail-Closed convergence across Agent 4 sites', () => {
  const staleUnlockedOverride: ChapterRuleOverrides = {
    distributionPolicy: {
      chapterKind: 'interlude_bonus',
      distributionMode: 'internal_unlocked',
      canonMemoryPolicy: 'facts_only_sanitized',
    },
  };

  it('projectRulesLoader: compileWriterChapterRules / compileRevisionPolishRules / compileDialogueAndInquiryRulesSummary force all-ages under public_serialized even with residual internal_unlocked', () => {
    const publicConfig = createDefaultWritingRulesConfig({
      bookDistributionProfile: 'public_serialized',
    });
    publicConfig.publicPlatformCeiling = { sex: 'S2', violence: 'V2' };

    const writerCompiled = compileWriterChapterRules(publicConfig, {
      chapterOrdinal: 5,
      chapterOverrides: staleUnlockedOverride,
      chapterTaskSummaryText: '两人夜雨独处擦药，气氛升温。',
    });
    expect(writerCompiled.allowAdult).toBe(false);
    expect(writerCompiled.distributionPolicy.distributionMode).toBe('public_platform');
    expect(writerCompiled.adultIntimacyResult.active).toBe(false);
    expect(writerCompiled.adultIntimacyResult.engineRulesBlock).toBe('');
    expect(writerCompiled.cameraResult.arbitrations.map((a) => a.code)).not.toContain(
      'UNLOCKED_CHAPTER_SUSPENDS_PUBLIC_SAFE_EDGE',
    );
    expect(writerCompiled.cameraResult.effectiveConfig.contextualSubPacks.intimacyWelfare).toBe(
      'platform_safe_edge',
    );
    expect(writerCompiled.stablePrefixRulesBlock).not.toContain('【深度亲密场景叙事引擎】');
    expect(writerCompiled.stablePrefixRulesBlock).not.toContain('【成人向高张力叙事手艺精要');
    expect(writerCompiled.stablePrefixRulesBlock).toContain('【公开章情感分寸基线】');

    const polishCompiled = compileRevisionPolishRules(publicConfig, {
      chapterOverrides: staleUnlockedOverride,
    });
    expect(polishCompiled).not.toContain('【深度亲密场景叙事引擎】');

    const summary = compileDialogueAndInquiryRulesSummary(undefined, {
      artifacts: {
        writing_rules: publicConfig,
        chapter_rule_overrides: staleUnlockedOverride,
      },
    });
    expect(summary).toContain('public_serialized');
    expect(summary).not.toContain('深度亲密与张力引擎');
    expect(summary).toContain('公开章张力分寸五法');

    // Control: dual_track_hybrid + internal_unlocked and adult_native_r18 still unlock normally
    const dualConfig = createDefaultWritingRulesConfig({
      bookDistributionProfile: 'dual_track_hybrid',
    });
    const dualUnlocked = compileWriterChapterRules(dualConfig, {
      chapterOrdinal: 5,
      chapterOverrides: staleUnlockedOverride,
    });
    expect(dualUnlocked.allowAdult).toBe(true);
    expect(dualUnlocked.adultIntimacyResult.active).toBe(true);

    const dualPublic = compileWriterChapterRules(dualConfig, { chapterOrdinal: 5 });
    expect(dualPublic.allowAdult).toBe(false);
    expect(dualPublic.adultIntimacyResult.active).toBe(false);

    const r18Config = createDefaultWritingRulesConfig({
      bookDistributionProfile: 'adult_native_r18',
    });
    const r18Compiled = compileWriterChapterRules(r18Config, { chapterOrdinal: 5 });
    expect(r18Compiled.allowAdult).toBe(true);
    expect(r18Compiled.adultIntimacyResult.active).toBe(true);
  });

  it('welfareAndIntimacyCompiler: public_serialized stays Fail-Closed across welfare, intimacy engine, routing hint, and TVD projection', () => {
    const publicConfig = createDefaultWritingRulesConfig({
      bookDistributionProfile: 'public_serialized',
    });
    publicConfig.publicPlatformCeiling = { sex: 'S2', violence: 'V2' };
    const staleDist = {
      ...createDefaultChapterDistributionPolicy('interlude_bonus', 'dual_track_hybrid'),
      distributionMode: 'internal_unlocked' as const,
    };

    const welfare = compilePlatformCompliantWelfare(publicConfig.platformCompliantWelfare, {
      bookDistributionProfile: 'public_serialized',
      publicPlatformCeiling: publicConfig.publicPlatformCeiling,
      distributionPolicy: staleDist,
      chapterOverrides: staleUnlockedOverride,
      sceneContextText: '两人夜雨独处擦药，呼吸交错。',
    });
    expect(welfare.staticBaselineBlock).toContain('【公开章情感分寸基线】');
    expect(welfare.heatUpTriggered).toBe(true);
    expect(welfare.dynamicPhase2Block).toContain('平台机审高频敏感词规避');

    const intimacy = compileAdultIntimacyEngine(publicConfig.adultIntimacy, {
      bookDistributionProfile: 'public_serialized',
      distributionPolicy: staleDist,
      chapterOverrides: staleUnlockedOverride,
    });
    expect(intimacy.active).toBe(false);
    expect(intimacy.engineRulesBlock).toBe('');
    expect(intimacy.phase1KinematicsBlock).toBe('');

    const routing = resolveAdultModelRoutingHint(publicConfig, staleDist, 'claude-sonnet-4');
    expect(routing.requiresLowRefusalModel).toBe(false);
    expect(routing.tvdAutoLatchRecommended).toBe(false);

    const tvd = projectWritingRulesForTvd(publicConfig, { distributionPolicy: staleDist });
    expect(tvd.latchMode).toBe('preserve_user_choice');

    // Control: dual_track_hybrid + internal_unlocked activates adult engine & suppresses public welfare
    const dualWelfare = compilePlatformCompliantWelfare(publicConfig.platformCompliantWelfare, {
      bookDistributionProfile: 'dual_track_hybrid',
      publicPlatformCeiling: publicConfig.publicPlatformCeiling,
      distributionPolicy: staleDist,
      sceneContextText: '独处擦药',
    });
    expect(dualWelfare.staticBaselineBlock).toBe('');
    expect(dualWelfare.dynamicPhase2Block).toBe('');

    const dualIntimacy = compileAdultIntimacyEngine(publicConfig.adultIntimacy, {
      bookDistributionProfile: 'dual_track_hybrid',
      distributionPolicy: staleDist,
    });
    expect(dualIntimacy.active).toBe(true);
    expect(dualIntimacy.engineRulesBlock).toContain('【深度亲密场景叙事引擎】');
  });

  it('dualTrackCanonIsolation: resolveCrossChapterCanonContext keeps public_serialized Fail-Closed even if target chapter carries residual internal_unlocked', () => {
    const chapters = [
      {
        id: 'ch-12',
        title: '第12章 主线',
        chapterKind: 'mainline' as const,
        distributionMode: 'public_platform' as const,
        bodyText: '第十二章公开主线尾段：两人在廊下告别。',
      },
      {
        id: 'ch-12-5',
        title: '第12.5章 残留解限间章',
        chapterKind: 'interlude_bonus' as const,
        distributionMode: 'internal_unlocked' as const,
        canonMemoryPolicy: 'facts_only_sanitized' as const,
        bodyText: '【残留内部解限原文绝不可泄露】',
        sanitizedFactSummary: '两人于夜谈后交换信物。',
      },
      {
        id: 'ch-13',
        title: '第13章 残留标记目标章',
        chapterKind: 'mainline' as const,
        distributionMode: 'internal_unlocked' as const,
      },
    ];
    const memoryEntries = [
      {
        entryId: 'm-raw',
        sourceChapterId: 'ch-12-5',
        sourceDistributionMode: 'internal_unlocked' as const,
        sourceCanonMemoryPolicy: 'facts_only_sanitized' as const,
        isRawExcerpt: true,
        content: '残留露骨原文片段',
      },
      {
        entryId: 'm-main',
        sourceChapterId: 'ch-12',
        sourceDistributionMode: 'public_platform' as const,
        content: '公开主线记忆',
      },
    ];

    const publicRes = resolveCrossChapterCanonContext({
      chapters,
      targetChapterId: 'ch-13',
      bookDistributionProfile: 'public_serialized',
      memoryEntries,
    });
    expect(publicRes.exemptFromPublicAuditRedline).toBe(false);
    expect(publicRes.isolatedRawChapterIds).toContain('ch-12-5');
    expect(publicRes.tailSourceChapterId).toBe('ch-12');
    expect(publicRes.previousChapterTail).not.toContain('残留内部解限原文');
    expect(publicRes.allowedMemoryEntries.some((m) => m.entryId === 'm-raw')).toBe(false);
    expect(publicRes.allowedMemoryEntries.some((m) => m.entryId === 'm-main')).toBe(true);

    // Control: dual_track_hybrid with target internal_unlocked still unlocks
    const dualRes = resolveCrossChapterCanonContext({
      chapters,
      targetChapterId: 'ch-13',
      bookDistributionProfile: 'dual_track_hybrid',
      memoryEntries,
    });
    expect(dualRes.exemptFromPublicAuditRedline).toBe(true);

    // Control: adult_native_r18 still unlocks
    const r18Res = resolveCrossChapterCanonContext({
      chapters,
      targetChapterId: 'ch-13',
      bookDistributionProfile: 'adult_native_r18',
      memoryEntries,
    });
    expect(r18Res.exemptFromPublicAuditRedline).toBe(true);
  });

  it('fictionRulesetLoader: isAdultUnlockedMode & resolveActiveFictionRulePacks keep platform-audit-redline and block adult-anti-greasy-slop under public_serialized', () => {
    expect(
      isAdultUnlockedMode({
        bookDistributionProfile: 'public_serialized',
        distributionMode: 'internal_unlocked',
      }),
    ).toBe(false);

    const publicPacks = resolveActiveFictionRulePacks({
      bookDistributionProfile: 'public_serialized',
      distributionMode: 'internal_unlocked',
    });
    expect(publicPacks).toContain('platform-audit-redline');
    expect(publicPacks).not.toContain('adult-anti-greasy-slop');

    // Control: dual_track_hybrid + internal_unlocked and adult_native_r18
    expect(
      isAdultUnlockedMode({
        bookDistributionProfile: 'dual_track_hybrid',
        distributionMode: 'internal_unlocked',
      }),
    ).toBe(true);
    const dualPacks = resolveActiveFictionRulePacks({
      bookDistributionProfile: 'dual_track_hybrid',
      distributionMode: 'internal_unlocked',
    });
    expect(dualPacks).toContain('adult-anti-greasy-slop');
    expect(dualPacks).not.toContain('platform-audit-redline');

    expect(
      isAdultUnlockedMode({
        bookDistributionProfile: 'dual_track_hybrid',
        distributionMode: 'public_platform',
      }),
    ).toBe(false);
    expect(
      isAdultUnlockedMode({
        bookDistributionProfile: 'adult_native_r18',
        distributionMode: 'public_platform',
      }),
    ).toBe(true);
    // Missing bookDistributionProfile (e.g. legacy all-ages project without writing-rules.json) is Fail-Closed
    expect(isAdultUnlockedMode({ distributionMode: 'internal_unlocked' })).toBe(false);
    expect(resolveActiveFictionRulePacks({ distributionMode: 'internal_unlocked' })).toContain(
      'platform-audit-redline',
    );
    expect(resolveActiveFictionRulePacks({ distributionMode: 'internal_unlocked' })).not.toContain(
      'adult-anti-greasy-slop',
    );
    expect(isAdultUnlockedMode({})).toBe(false);
  });

  it('cameraDisciplineCompiler / briefRuleHelpers / multi-review-node stay Fail-Closed under public_serialized and missing profile', () => {
    const publicConfig = createDefaultWritingRulesConfig({
      bookDistributionProfile: 'public_serialized',
    });
    publicConfig.cameraDiscipline.contextualSubPacks.intimacyWelfare = 'platform_safe_edge';

    const camPublic = compileCameraDiscipline(publicConfig.cameraDiscipline, {
      bookDistributionProfile: 'public_serialized',
      distributionMode: 'internal_unlocked',
      chapterOverrides: staleUnlockedOverride,
    });
    expect(camPublic.arbitrations.map((a) => a.code)).not.toContain(
      'UNLOCKED_CHAPTER_SUSPENDS_PUBLIC_SAFE_EDGE',
    );
    expect(camPublic.effectiveConfig.contextualSubPacks.intimacyWelfare).toBe('platform_safe_edge');

    const camDual = compileCameraDiscipline(publicConfig.cameraDiscipline, {
      bookDistributionProfile: 'dual_track_hybrid',
      chapterOverrides: staleUnlockedOverride,
    });
    expect(camDual.arbitrations.map((a) => a.code)).toContain(
      'UNLOCKED_CHAPTER_SUSPENDS_PUBLIC_SAFE_EDGE',
    );
    expect(camDual.effectiveConfig.contextualSubPacks.intimacyWelfare).toBe('sensory_literary');

    // briefRuleHelpers: both WITH public_serialized writing_rules and WITHOUT writing_rules (default public_serialized)
    const briefWithPublicRules = createDefaultChapterDistributionPolicyForBrief({
      artifacts: {
        writing_rules: publicConfig,
        chapter_rule_overrides: staleUnlockedOverride,
      },
    });
    expect(briefWithPublicRules?.toneRule).toContain('公开平台合规');
    expect(briefWithPublicRules?.toneRule).not.toContain('解限');

    const briefWithoutConfig = createDefaultChapterDistributionPolicyForBrief({
      artifacts: {
        chapter_rule_overrides: staleUnlockedOverride,
      },
    });
    expect(briefWithoutConfig?.toneRule ?? '').not.toContain('解限');
    expect(briefWithoutConfig?.toneRule ?? '').not.toContain('internal_unlocked');

    const dualConfig = createDefaultWritingRulesConfig({
      bookDistributionProfile: 'dual_track_hybrid',
    });
    const briefDualUnlocked = createDefaultChapterDistributionPolicyForBrief({
      artifacts: {
        writing_rules: dualConfig,
        chapter_rule_overrides: staleUnlockedOverride,
      },
    });
    expect(briefDualUnlocked?.toneRule).toContain('双轨 internal_unlocked');

    // multi-review-node: resolveChapterAllowAdult
    expect(
      resolveChapterAllowAdult({
        writing_rules: { bookDistributionProfile: 'public_serialized' },
        chapter_distribution_policy: {
          chapterKind: 'interlude_bonus',
          distributionMode: 'internal_unlocked',
        },
      }),
    ).toBe(false);
    expect(
      resolveChapterAllowAdult({
        chapter_distribution_policy: {
          chapterKind: 'interlude_bonus',
          distributionMode: 'internal_unlocked',
        },
      }),
    ).toBe(false);
    expect(
      resolveChapterAllowAdult({
        writing_rules: { bookDistributionProfile: 'dual_track_hybrid' },
        chapter_distribution_policy: {
          chapterKind: 'interlude_bonus',
          distributionMode: 'internal_unlocked',
        },
      }),
    ).toBe(true);
    expect(
      resolveChapterAllowAdult({
        writing_rules: { bookDistributionProfile: 'adult_native_r18' },
        chapter_distribution_policy: {
          chapterKind: 'mainline',
          distributionMode: 'public_platform',
        },
      }),
    ).toBe(true);
  });
});

describe('Round 28 [Micro P2-3]: corrupt .meta.json degraded recovery via intact .jsonl', () => {
  const tempDirs: string[] = [];

  function createTempProject(): { projectPath: string; sessionsDir: string } {
    const projectPath = mkdtempSync(path.join(os.tmpdir(), 'closure-r28-corrupt-meta-'));
    tempDirs.push(projectPath);
    const sessionsDir = path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'sessions');
    mkdirSync(sessionsDir, { recursive: true });
    return { projectPath, sessionsDir };
  }

  afterEach(async () => {
    const { closeAllDbs } = await import('../src/agent/persistence');
    closeAllDbs();
    for (const dir of tempDirs.splice(0)) {
      rmBestEffort(dir);
    }
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it('recovers session history from .jsonl and detects existence when .meta.json has invalid JSON syntax', async () => {
    const { projectPath, sessionsDir } = createTempProject();
    const sessionId = 'corrupt-json-session';
    writeFileSync(
      path.join(sessionsDir, `${sessionId}.meta.json`),
      '{"id":"corrupt-json-session","agentName":',
      'utf-8',
    );
    writeFileSync(
      path.join(sessionsDir, `${sessionId}.jsonl`),
      [
        JSON.stringify({ id: 'm1', role: 'user', content: '第一章大纲怎么写？', createdAt: 1000 }),
        JSON.stringify({
          id: 'm2',
          role: 'assistant',
          content: '先确立核心冲突。',
          createdAt: 2000,
        }),
      ].join('\n') + '\n',
      'utf-8',
    );

    const { logger } = await import('../src/logger');
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const { loadSessionMeta } = await import('../src/agent/persistence');
    const { loadSession, sessionExistsOnDisk } = await import('../src/agent/session');

    expect(() => loadSessionMeta(projectPath, sessionId)).not.toThrow();
    expect(loadSessionMeta(projectPath, sessionId)).toBeUndefined();
    expect(warnSpy).toHaveBeenCalled();

    expect(() => sessionExistsOnDisk(projectPath, sessionId)).not.toThrow();
    expect(sessionExistsOnDisk(projectPath, sessionId)).toBe(true);

    const recovered = loadSession(sessionId, projectPath);
    expect(recovered).toBeDefined();
    expect(recovered?.id).toBe(sessionId);
    expect(recovered?.projectPath).toBe(projectPath);
    expect(recovered?.agentName).toBe('writer');
    expect(recovered?.status).toBe('idle');
    expect(recovered?.messages).toHaveLength(2);
    expect(recovered?.messages[0]?.content).toBe('第一章大纲怎么写？');
    expect(recovered?.messages[1]?.content).toBe('先确立核心冲突。');
    expect(recovered?.createdAt).toBe(1000);
    expect(recovered?.updatedAt).toBe(2000);
  });

  it('handles non-object JSON payloads (null / array / scalar) in .meta.json without TypeError', async () => {
    const { projectPath, sessionsDir } = createTempProject();
    const { loadSessionMeta } = await import('../src/agent/persistence');
    const { loadSession, sessionExistsOnDisk } = await import('../src/agent/session');

    for (const [idx, payload] of ['null', '[]', '123', '"broken"'].entries()) {
      const sessionId = `non-object-meta-${idx}`;
      writeFileSync(path.join(sessionsDir, `${sessionId}.meta.json`), payload, 'utf-8');
      writeFileSync(
        path.join(sessionsDir, `${sessionId}.jsonl`),
        `${JSON.stringify({ id: 'm1', role: 'user', content: `msg-${idx}`, createdAt: 500 })}\n`,
        'utf-8',
      );

      expect(loadSessionMeta(projectPath, sessionId)).toBeUndefined();
      expect(sessionExistsOnDisk(projectPath, sessionId)).toBe(true);
      const recovered = loadSession(sessionId, projectPath);
      expect(recovered?.messages[0]?.content).toBe(`msg-${idx}`);
    }
  });

  it('returns undefined / false cleanly when .meta.json is corrupt and no .jsonl history exists', async () => {
    const { projectPath, sessionsDir } = createTempProject();
    const sessionId = 'corrupt-meta-only';
    writeFileSync(path.join(sessionsDir, `${sessionId}.meta.json`), '{broken-json', 'utf-8');

    const { loadSession, sessionExistsOnDisk } = await import('../src/agent/session');
    expect(() => sessionExistsOnDisk(projectPath, sessionId)).not.toThrow();
    expect(sessionExistsOnDisk(projectPath, sessionId)).toBe(false);
    expect(() => loadSession(sessionId, projectPath)).not.toThrow();
    expect(loadSession(sessionId, projectPath)).toBeUndefined();
  });

  it('still rejects valid .meta.json belonging to a different projectPath (no cross-project regression)', async () => {
    const { projectPath, sessionsDir } = createTempProject();
    const otherProject = mkdtempSync(path.join(os.tmpdir(), 'closure-r28-other-proj-'));
    tempDirs.push(otherProject);
    const sessionId = 'foreign-meta-session';

    writeFileSync(
      path.join(sessionsDir, `${sessionId}.meta.json`),
      JSON.stringify({
        id: sessionId,
        agentName: 'writer',
        projectPath: otherProject,
        status: 'idle',
        children: [],
        createdAt: 1,
        updatedAt: 2,
      }),
      'utf-8',
    );
    writeFileSync(
      path.join(sessionsDir, `${sessionId}.jsonl`),
      `${JSON.stringify({ id: 'm1', role: 'user', content: 'foreign', createdAt: 1 })}\n`,
      'utf-8',
    );

    const { loadSession, sessionExistsOnDisk } = await import('../src/agent/session');
    expect(sessionExistsOnDisk(projectPath, sessionId)).toBe(false);
    expect(loadSession(sessionId, projectPath)).toBeUndefined();
  });
});
