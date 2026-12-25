import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as yaml from 'yaml';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDefaultWritingRulesConfig } from '@closure/shared-contracts';
import { lintChapterReportSchema } from '@closure/shared-contracts/server';
import type { RunSnapshot } from '../src/contracts/run';
import type { TaskWorldMemory } from '../src/nodes/world-state-query';

const fetchTaskWorldMemoryMock = vi.hoisted(() =>
  vi.fn<(...args: any[]) => Promise<TaskWorldMemory>>(),
);

vi.mock('../src/nodes/world-state-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/nodes/world-state-query')>();
  return {
    ...actual,
    fetchTaskWorldMemoryViaTool: (...args: Parameters<typeof actual.fetchTaskWorldMemoryViaTool>) =>
      fetchTaskWorldMemoryMock(...args),
  };
});

import { resolveChapterLintScanContext } from '../src/lint/lintEngine';
import { lintChapterLedgerPath, writeLintChapterLedger } from '../src/lint/lintLedger';
import { buildDraftWriterVars } from '../src/nodes/chapter-nodes';
import { buildEpisodeBatchReviewPromptVars } from '../src/nodes/episode-batch-reviewer-node';
import { createLintNode } from '../src/nodes/lint-node';
import { buildAntiCollapseAuditContext } from '../src/nodes/multi-review-node';
import { compileWritingMemory } from '../src/nodes/writing-memory';
import { applyDualTrackCanonIsolationToArtifacts } from '../src/tool/writeChapter/dualTrackAndProjectLock';
import { extractChapterRuleOverrides } from '../src/writing-rules/projectRulesLoader';
import { rmBestEffort } from './rmBestEffort';

const tmpDirs: string[] = [];

function makeTmpProject(): string {
  const dir = mkdtempSync(join(tmpdir(), 'review-fix-backend-agent-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  fetchTaskWorldMemoryMock.mockReset();
  while (tmpDirs.length > 0) {
    rmBestEffort(tmpDirs.pop()!);
  }
});

function makeRunSnapshot(projectPath: string, artifacts: Record<string, unknown>): RunSnapshot {
  return {
    runId: 'run-review-fix-backend',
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

describe('BLOCKER-2: dual-track canon isolation in writing-memory & write-chapter', () => {
  it('strips 12.5 internal_unlocked raw semanticRecall, query_story evidence & previous_chapter_tail in dual_track_hybrid while bridging sanitized facts', async () => {
    const projectDir = makeTmpProject();
    mkdirSync(join(projectDir, 'settings'), { recursive: true });
    mkdirSync(join(projectDir, 'chapters'), { recursive: true });

    const rules = createDefaultWritingRulesConfig({ bookDistributionProfile: 'dual_track_hybrid' });
    writeFileSync(
      join(projectDir, 'settings', 'writing-rules.json'),
      JSON.stringify(rules, null, 2),
      'utf-8',
    );

    const ch12Body = '第十二章主线正文：雨夜客栈里，沈砚将密信拍在桌上，烛火微晃。';
    const ch125Body =
      '---\ndisplay_number: "12.5"\nchapter_kind: interlude_bonus\ndistribution_mode: internal_unlocked\n---\n' +
      'UNIQUE_UNLOCKED_12_5_PROSE_MARKER 屏风后红烛摇曳的私密长夜原片。';

    writeFileSync(join(projectDir, 'chapters', 'ch-12.md'), ch12Body, 'utf-8');
    writeFileSync(join(projectDir, 'chapters', 'ch-12-5.md'), ch125Body, 'utf-8');

    const projectDoc = {
      meta: {
        id: 'proj-dt',
        name: '双轨记忆隔离测试书',
        type: 'novel',
        version: 1,
        created_at: '2026-11-15T00:00:00.000Z',
        updated_at: '2026-11-15T00:00:00.000Z',
      },
      episode_outlines: [
        { id: 'ep-12', index: 12, title: '雨夜密谈', summary: '客栈交锋' },
        { id: 'ep-13', index: 13, title: '破晓启程', summary: '离开客栈' },
      ],
      novel: {
        chapters: [
          {
            id: 'ch-12',
            title: '雨夜密谈',
            sort_order: 120,
            chapter_kind: 'mainline',
            display_number: '12',
            distribution_mode: 'public_platform',
            sections: [{ id: 's12', sort_order: 0, content_file: 'chapters/ch-12.md' }],
          },
          {
            id: 'ch-12-5',
            title: '屏风夜话',
            sort_order: 125,
            chapter_kind: 'interlude_bonus',
            display_number: '12.5',
            distribution_mode: 'internal_unlocked',
            canon_memory_policy: 'facts_only_sanitized',
            source_mainline_chapter_id: 'ch-12',
            sanitized_fact_summary: '沈砚与苏晚确认同盟并将玄铁令交予苏晚保管。',
            sections: [{ id: 's125', sort_order: 0, content_file: 'chapters/ch-12-5.md' }],
          },
          {
            id: 'ch-13',
            title: '破晓启程',
            sort_order: 130,
            chapter_kind: 'mainline',
            display_number: '13',
            distribution_mode: 'public_platform',
            sections: [],
          },
        ],
      },
    };
    writeFileSync(join(projectDir, 'project.yaml'), yaml.stringify(projectDoc), 'utf-8');

    // 1. Test compileWritingMemory (`writing-memory.ts`)
    fetchTaskWorldMemoryMock.mockResolvedValue({
      gaps: [],
      evidence: {
        text: [
          '## 雨夜密谈 (出处：ch-12)\n雨夜客栈里，沈砚将密信拍在桌上。',
          '## 第12.5章 屏风夜话 (出处：ch-12-5)\nUNIQUE_UNLOCKED_12_5_PROSE_MARKER 屏风后私密原文切片。',
        ].join('\n\n'),
        sources: {
          'hit-1': { chapterId: 'ch-12', title: '雨夜密谈' },
          'hit-2': { chapterId: 'ch-12-5', title: '屏风夜话' },
        },
      },
      semanticRecall: [
        { chapterId: 'ch-12', text: '沈砚将密信拍在桌上。' },
        { chapterId: 'ch-12-5', text: 'UNIQUE_UNLOCKED_12_5_PROSE_MARKER 露骨切片' },
      ],
      previousChapterTail: ch125Body,
    } as unknown as TaskWorldMemory);

    const run = makeRunSnapshot(projectDir, {
      native_enhanced_chapter_target: { chapterId: 'ch-13' },
      native_chapter_source_basis: { project: projectDoc },
      episode_outlines: projectDoc.episode_outlines,
    });

    const packet = await compileWritingMemory({
      run,
      episodeId: 'ep-13',
      brief: {
        goal: '清晨离开客栈前往北境',
        ending: '城门盘查',
        promiseTasks: [],
      } as any,
    });

    const actualRecord = packet.actual as unknown as Record<string, unknown>;
    expect(packet.actual.evidence?.text).toContain('雨夜客栈里，沈砚将密信拍在桌上');
    expect(packet.actual.evidence?.text).not.toContain('UNIQUE_UNLOCKED_12_5_PROSE_MARKER');
    expect(packet.actual.evidence?.sources).toEqual({
      'hit-1': { chapterId: 'ch-12', title: '雨夜密谈' },
    });
    expect(actualRecord.semanticRecall).toEqual([
      { chapterId: 'ch-12', text: '沈砚将密信拍在桌上。' },
    ]);
    expect(String(actualRecord.previousChapterTail ?? '')).toContain('沈砚将密信拍在桌上');
    expect(String(actualRecord.previousChapterTail ?? '')).not.toContain(
      'UNIQUE_UNLOCKED_12_5_PROSE_MARKER',
    );
    expect(actualRecord.sanitizedBridgeFacts).toEqual([
      expect.stringContaining('沈砚与苏晚确认同盟并将玄铁令交予苏晚保管'),
    ]);

    // 2. Test applyDualTrackCanonIsolationToArtifacts (`write-chapter.ts`) + buildDraftWriterVars (`chapter-nodes.ts`)
    const artifactsForWriteChapter: Record<string, unknown> = {
      native_enhanced_chapter_target: { chapterId: 'ch-13' },
      native_chapter_source_basis: { project: projectDoc },
      previous_chapter_tail: ch125Body,
      chapter_brief: {
        goal: '清晨离开客栈前往北境',
        scenes: [],
        promiseTasks: [],
      },
      world_memory: {
        semanticRecall: [
          { chapterId: 'ch-12', text: '沈砚将密信拍在桌上。' },
          { chapterId: 'ch-12-5', text: 'UNIQUE_UNLOCKED_12_5_PROSE_MARKER 露骨原文' },
        ],
      },
    };

    applyDualTrackCanonIsolationToArtifacts({
      projectPath: projectDir,
      episodeId: 'ep-13',
      chapterId: 'ch-13',
      initialArtifacts: artifactsForWriteChapter,
    });

    expect(String(artifactsForWriteChapter.previous_chapter_tail ?? '')).toContain(
      '沈砚将密信拍在桌上',
    );
    expect(String(artifactsForWriteChapter.previous_chapter_tail ?? '')).not.toContain(
      'UNIQUE_UNLOCKED_12_5_PROSE_MARKER',
    );
    const filteredMem = artifactsForWriteChapter.world_memory as Record<string, unknown>;
    expect(filteredMem.semanticRecall).toEqual([
      { chapterId: 'ch-12', text: '沈砚将密信拍在桌上。' },
    ]);

    const writerVars = buildDraftWriterVars(makeRunSnapshot(projectDir, artifactsForWriteChapter));
    expect(writerVars.chapterTask).toContain('沈砚与苏晚确认同盟并将玄铁令交予苏晚保管');
    expect(writerVars.chapterTask).not.toContain('UNIQUE_UNLOCKED_12_5_PROSE_MARKER');
    expect(writerVars.projectContext).not.toContain('UNIQUE_UNLOCKED_12_5_PROSE_MARKER');
    expect(JSON.stringify(artifactsForWriteChapter.world_memory)).not.toContain(
      'UNIQUE_UNLOCKED_12_5_PROSE_MARKER',
    );
  });

  it('executes full_canon_merge in adult_native_r18 so 12.5 recall & tail flow unimpeded', () => {
    const projectDir = makeTmpProject();
    mkdirSync(join(projectDir, 'settings'), { recursive: true });
    mkdirSync(join(projectDir, 'chapters'), { recursive: true });

    const r18Rules = createDefaultWritingRulesConfig({
      bookDistributionProfile: 'adult_native_r18',
    });
    writeFileSync(
      join(projectDir, 'settings', 'writing-rules.json'),
      JSON.stringify(r18Rules, null, 2),
      'utf-8',
    );

    const ch125Body = 'NATIVE_R18_FULL_MERGE_TAIL_PROSE 昨夜密室余温仍在。';
    writeFileSync(join(projectDir, 'chapters', 'ch-12-5.md'), ch125Body, 'utf-8');

    const projectDoc = {
      novel: {
        chapters: [
          {
            id: 'ch-12-5',
            title: '密室长夜',
            sort_order: 125,
            chapter_kind: 'interlude_bonus',
            display_number: '12.5',
            distribution_mode: 'internal_unlocked',
            canon_memory_policy: 'full_canon_merge',
            sections: [{ id: 's125', sort_order: 0, content_file: 'chapters/ch-12-5.md' }],
          },
          {
            id: 'ch-13',
            title: '次日清晨',
            sort_order: 130,
            chapter_kind: 'mainline',
            display_number: '13',
            distribution_mode: 'internal_unlocked',
            sections: [],
          },
        ],
      },
    };
    writeFileSync(join(projectDir, 'project.yaml'), yaml.stringify(projectDoc), 'utf-8');

    const artifacts: Record<string, unknown> = {
      native_enhanced_chapter_target: { chapterId: 'ch-13' },
      native_chapter_source_basis: { project: projectDoc },
      world_memory: {
        semanticRecall: [{ chapterId: 'ch-12-5', text: ch125Body }],
      },
    };

    applyDualTrackCanonIsolationToArtifacts({
      projectPath: projectDir,
      episodeId: 'ep-13',
      chapterId: 'ch-13',
      initialArtifacts: artifacts,
    });

    const worldMem = artifacts.world_memory as Record<string, unknown>;
    expect(worldMem.semanticRecall).toEqual([{ chapterId: 'ch-12-5', text: ch125Body }]);
    expect(String(artifacts.previous_chapter_tail ?? '')).toContain(
      'NATIVE_R18_FULL_MERGE_TAIL_PROSE',
    );
  });
});

describe('IMPORTANT-3: lint-node & lintLedger route bookDistributionProfile, distributionMode & asset_cards', () => {
  it('exempts asset_cards character & masquerade names, disables platform-audit-redline on 12.5 / R18, and mounts adult-anti-greasy-slop', async () => {
    const projectDir = makeTmpProject();
    mkdirSync(join(projectDir, 'settings'), { recursive: true });

    const dualRules = createDefaultWritingRulesConfig({
      bookDistributionProfile: 'dual_track_hybrid',
    });
    writeFileSync(
      join(projectDir, 'settings', 'writing-rules.json'),
      JSON.stringify(dualRules, null, 2),
      'utf-8',
    );

    const projectDoc = {
      asset_cards: [
        {
          id: 'card-hero',
          type: 'character',
          name: '瞳孔地震', // matches slop12.f03.pupil-earthquake -> proves character name exemption
          masqueradeIdentities: [
            {
              personaId: 'mask-1',
              codename: '咬碎了一口银牙', // matches slop12.f03.adams-apple-jawline -> proves masquerade exemption
              layer: 'mid_alias',
              status: 'tightly_hidden',
            },
          ],
        },
      ],
      novel: {
        chapters: [
          {
            id: 'ch-pub-12',
            title: '公开第十二章',
            sort_order: 120,
            chapter_kind: 'mainline',
            display_number: '12',
            distribution_mode: 'public_platform',
            sections: [],
          },
          {
            id: 'ch-priv-12-5',
            title: '番外12.5',
            sort_order: 125,
            chapter_kind: 'interlude_bonus',
            display_number: '12.5',
            distribution_mode: 'internal_unlocked',
            sections: [],
          },
        ],
      },
    };
    writeFileSync(join(projectDir, 'project.yaml'), yaml.stringify(projectDoc), 'utf-8');

    // Verify resolveChapterLintScanContext directly
    const pubCtx = resolveChapterLintScanContext({
      projectPath: projectDir,
      chapterId: 'ch-pub-12',
    });
    expect(pubCtx.bookDistributionProfile).toBe('dual_track_hybrid');
    expect(pubCtx.distributionMode).toBe('public_platform');
    expect(Array.isArray(pubCtx.assetCards)).toBe(true);

    const privCtx = resolveChapterLintScanContext({
      projectPath: projectDir,
      chapterId: 'ch-priv-12-5',
    });
    expect(privCtx.bookDistributionProfile).toBe('dual_track_hybrid');
    expect(privCtx.distributionMode).toBe('internal_unlocked');

    // Sample prose containing:
    // 1) asset_cards exempt character/masquerade names (`瞳孔地震`, `咬碎了一口银牙`)
    // 2) platform-audit-redline trigger (`一丝不挂`)
    // 3) adult-anti-greasy-slop trigger (`苏醒的巨龙`, `神秘的桃源`)
    const sampleProse =
      '代号咬碎了一口银牙的信使与瞳孔地震并肩走过长廊。帷幕后一丝不挂的身影轻轻晃动。苏醒的巨龙在夜色里探向神秘的桃源。';

    // Note: writeLintChapterLedger writes into `.closure/lint/chapters/<id>.json`
    expect(
      await writeLintChapterLedger({
        projectPath: projectDir,
        chapterId: 'ch-pub-12',
        text: sampleProse,
      }),
    ).toBe(true);
    expect(
      await writeLintChapterLedger({
        projectPath: projectDir,
        chapterId: 'ch-priv-12-5',
        text: sampleProse,
      }),
    ).toBe(true);

    const pubLedger = lintChapterReportSchema.parse(
      JSON.parse(readFileSync(lintChapterLedgerPath(projectDir, 'ch-pub-12'), 'utf-8')),
    );
    const privLedger = lintChapterReportSchema.parse(
      JSON.parse(readFileSync(lintChapterLedgerPath(projectDir, 'ch-priv-12-5'), 'utf-8')),
    );

    // Asset card character & masquerade names must NEVER be flagged as cliché matches in either chapter
    expect(pubLedger.issues.some((i) => i.match.includes('咬碎了一口银牙'))).toBe(false);
    expect(pubLedger.issues.some((i) => i.match.includes('瞳孔地震'))).toBe(false);
    expect(privLedger.issues.some((i) => i.match.includes('咬碎了一口银牙'))).toBe(false);
    expect(privLedger.issues.some((i) => i.match.includes('瞳孔地震'))).toBe(false);

    // Public chapter mounts platform-audit-redline; 12.5 internal_unlocked disables platform-audit-redline and mounts adult-anti-greasy-slop!
    expect(
      pubLedger.issues.some((i) => i.namespace.includes('redline') || i.ruleId.includes('redline')),
    ).toBe(true);
    expect(
      privLedger.issues.some(
        (i) => i.namespace.includes('redline') || i.ruleId.includes('redline'),
      ),
    ).toBe(false);
    expect(
      privLedger.issues.some((i) => i.ruleId.includes('greasy') || i.namespace.includes('adult')),
    ).toBe(true);

    // Also verify createLintNode (`lint-node.ts`) honors 12.5 internal_unlocked & asset_cards
    const lintNode = createLintNode();
    const nodeRes = await lintNode.run({
      run: makeRunSnapshot(projectDir, {
        'draft.initial': {
          text: sampleProse,
          wordCount: sampleProse.length,
          chapterId: 'ch-priv-12-5',
        },
        chapter_brief_input: { episodeId: 'ch-priv-12-5', chapterId: 'ch-priv-12-5' },
      }),
      requirement: '',
    });
    const nodeReport = lintChapterReportSchema.parse(nodeRes.artifact);
    expect(
      nodeReport.issues.some(
        (i) => i.namespace.includes('redline') || i.ruleId.includes('redline'),
      ),
    ).toBe(false);
    expect(
      nodeReport.issues.some((i) => i.ruleId.includes('greasy') || i.namespace.includes('adult')),
    ).toBe(true);
    expect(nodeReport.issues.some((i) => i.match.includes('咬碎了一口银牙'))).toBe(false);
    expect(nodeReport.issues.some((i) => i.match.includes('瞳孔地震'))).toBe(false);
  });
});

describe('IMPORTANT-4 & IMPORTANT-5: per-chapter overrides disk fallback + outline_v2 & EpisodeOutline field alignment', () => {
  it('loads settings/chapter-rule-overrides.json from disk when artifacts omit overrides, and reads outline_v2 + purpose/core_event', () => {
    const projectDir = makeTmpProject();
    mkdirSync(join(projectDir, 'settings'), { recursive: true });

    const rules = createDefaultWritingRulesConfig({ bookDistributionProfile: 'dual_track_hybrid' });
    writeFileSync(
      join(projectDir, 'settings', 'writing-rules.json'),
      JSON.stringify(rules, null, 2),
      'utf-8',
    );

    const diskOverrides = {
      'ch-0005': {
        customChapterNotes: '本章雪林夜战保持冷峻硬派悬疑叙事',
        ratingCeilingOverride: { sex: 'S3', violence: 'V2' },
        distributionPolicy: {
          chapterKind: 'interlude_bonus',
          displayNumber: '5.5',
          distributionMode: 'internal_unlocked',
          unlockedRatingCeiling: { sex: 'S3', violence: 'V2' },
          canonMemoryPolicy: 'facts_only_sanitized',
        },
      },
    };
    writeFileSync(
      join(projectDir, 'settings', 'chapter-rule-overrides.json'),
      JSON.stringify(diskOverrides, null, 2),
      'utf-8',
    );

    const projectDoc = {
      outline_v2: {
        premise: '北境孤城谍战',
        phases: [
          {
            id: 'custom-vol-alpha',
            index: 1,
            title: '第一卷·风起孤城',
            goal: '潜伏城防司查明内鬼',
            entry_state: '初入北境',
            exit_state: '执掌暗桩',
          },
        ],
      },
      episode_outlines: [
        {
          id: 'ep-05',
          index: 5,
          phase_ref: 'custom-vol-alpha',
          title: '雪夜截杀',
          summary: '城外雪林伏击敌方信使',
          purpose: '夺取密信并试探副统领底细',
          core_event: '沈砚以断刃破开信使机关匣',
        },
      ],
      asset_cards: [
        {
          id: 'item-seal',
          type: 'golden_finger',
          name: '观星铜镜',
          suppressionArcs: [
            {
              arcId: 'arc-vol-1',
              title: '第一卷北境地磁紊乱压制铜镜推演',
              suppressionMode: 'full_seal',
              volumeIndex: 1,
              forbiddenCapabilities: ['天机推演'],
              protagonistFallbackMeans: '仅靠刑侦推理破局',
            },
          ],
        },
      ],
      novel: {
        chapters: [
          {
            id: 'ch-0005',
            title: '雪夜截杀',
            sort_order: 5,
            sections: [],
          },
        ],
      },
    };
    writeFileSync(join(projectDir, 'project.yaml'), yaml.stringify(projectDoc), 'utf-8');

    // Disk fallback via episodeId -> chapterId mapping when artifacts has NO chapter_rule_overrides
    const resolvedOverride = extractChapterRuleOverrides(
      { native_chapter_source_basis: { project: projectDoc } },
      { projectPath: projectDir, episodeId: 'ep-05' },
    );
    expect(resolvedOverride).toBeDefined();
    expect(resolvedOverride?.customChapterNotes).toBe('本章雪林夜战保持冷峻硬派悬疑叙事');
    expect(resolvedOverride?.distributionPolicy?.distributionMode).toBe('internal_unlocked');
    expect(resolvedOverride?.distributionPolicy?.unlockedRatingCeiling).toEqual({
      sex: 'S3',
      violence: 'V2',
    });

    // buildAntiCollapseAuditContext reads BOTH outline_v2.phases (resolving volumeIndex=1 -> custom-vol-alpha) AND disk chapter-rule-overrides.json!
    const auditCtx = buildAntiCollapseAuditContext(
      { native_chapter_source_basis: { project: projectDoc } },
      'ep-05',
      projectDir,
    );
    expect(auditCtx).toContain('第一卷北境地磁紊乱压制铜镜推演');
    expect(auditCtx).toContain('仅靠刑侦推理破局');
    expect(auditCtx).toContain('S3');
    expect(auditCtx).toContain('V2');

    // buildEpisodeBatchReviewPromptVars extracts golden_finger suppressionArcs, outline_v2 phases, purpose & core_event
    const promptCtx = buildEpisodeBatchReviewPromptVars(
      {
        episodes: projectDoc.episode_outlines as any,
        outline: projectDoc.outline_v2 as any,
        assetCards: projectDoc.asset_cards as any,
      },
      projectDoc.episode_outlines as any,
    );
    expect(promptCtx.vars.outlineAnchors).toContain('第一卷·风起孤城');
    expect(promptCtx.vars.reviewedEpisodes).toContain('夺取密信并试探副统领底细');
    expect(promptCtx.vars.reviewedEpisodes).toContain('沈砚以断刃破开信使机关匣');
    expect(promptCtx.vars.worldGuardrailsAndRules).toContain('第一卷北境地磁紊乱压制铜镜推演');
  });
});
