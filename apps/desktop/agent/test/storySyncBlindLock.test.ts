import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NodeRunInput } from '../src/contracts/run';
import type { GenerateFn } from '../src/nodes/llm-node';
import { createStorySyncNode } from '../src/nodes/story-sync-agent';
import {
  prepareBlindSettingDocsForStorySync,
  projectStorySyncArtifactForReExtract,
  settleChapterOpSettingMdPatches,
  verifyStorySyncSettingMdPatches,
} from '../src/nodes/story-sync-agent/settingMdBlindSync';
import { summarizeRunSnapshot } from '../src/runtime/chainRunner';
import type { RunSnapshot } from '../src/contracts/run';
import { closeDb } from '../src/agent/persistence';
import { createWorkflowRuntime } from './nativeWorkflowFixture';
import { rmBestEffort } from './rmBestEffort';

function makeInput(): NodeRunInput {
  return {
    run: {
      runId: 'run_blind_1',
      artifacts: {
        'draft.initial': {
          chapterId: 'ch_5',
          text: '林渊在星陨崖开启灵脉，确认灵脉共鸣需要三枚星石作为媒介。',
        },
        chapter_brief_input: { episodeId: 'ep5', brief: {} },
      },
    } as NodeRunInput['run'],
    requirement: 'ep5',
  };
}

function writeBaseProject(dir: string): void {
  writeFileSync(
    path.join(dir, 'project.yaml'),
    JSON.stringify({
      meta: {
        id: 'proj-blind',
        name: '星陨纪',
        type: 'novel',
        version: 1,
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-01T00:00:00Z',
      },
      name: '星陨纪',
      asset_cards: [],
      episode_outlines: [{ id: 'ep5', index: 5, title: '第五章' }],
      field_metadata: {},
    }),
    'utf8',
  );
}

describe('story-sync-agent WeakMap blind-reference lock & surgical guard', () => {
  let projectDir = '';
  let settingsDir = '';

  beforeEach(() => {
    projectDir = mkdtempSync(path.join(os.tmpdir(), 'closure-blind-sync-'));
    settingsDir = path.join(projectDir, 'settings');
    mkdirSync(settingsDir, { recursive: true });
    writeBaseProject(projectDir);
  });

  afterEach(() => {
    try {
      closeDb(projectDir);
    } catch {
      // ignore if DB was never opened
    }
    rmBestEffort(projectDir);
  });

  it('seals LOCKED fences, heading locks, inline AUTHOR_ONLY, and skips AUTHOR_ONLY / ADULT_ONLY docs before LOCKED', async () => {
    writeFileSync(
      path.join(settingsDir, 'magic-system.md'),
      [
        '---',
        'id: magic-system',
        'type: magic_system',
        '---',
        '# 灵脉法则',
        '',
        '<!-- LOCKED -->',
        '铁律原文：灵脉绝对不可逆转生死，作者绝密设定A。',
        '<!-- /LOCKED -->',
        '',
        '## 绝对禁区 <!-- locked -->',
        '标题锁原文：星陨崖底沉睡古神，作者绝密设定B。',
        '',
        '## 日常共鸣',
        '<!-- AUTHOR_ONLY -->',
        '作者私密伏笔：主角其实是初代器灵转世。',
        '<!-- /AUTHOR_ONLY -->',
        '普通灵脉共鸣需要一枚星石作为媒介，且必须在夜间于静室中完成基础引导仪式以保持稳定。',
      ].join('\n'),
      'utf8',
    );

    // AUTHOR_ONLY whole-doc (even if also locked) must be excluded first.
    writeFileSync(
      path.join(settingsDir, 'secret-outline.md'),
      '---\nid: secret-outline\nauthor_only: true\nlocked: true\n---\n# 剧透总纲\n绝密真结局。',
      'utf8',
    );

    // ADULT_ONLY whole-doc (even if also locked) must be excluded when allowAdult=false.
    writeFileSync(
      path.join(settingsDir, 'adult-lore.md'),
      '---\nid: adult-lore\nrating_scope: adult_only\nlocked: true\n---\n# 成人设定\n限制级内容。',
      'utf8',
    );

    // Whole-doc locked via frontmatter ai_editable: false.
    writeFileSync(
      path.join(settingsDir, 'world-constitution.md'),
      '---\nid: world-constitution\nai_editable: false\n---\n# 世界宪法\n整篇只读铁律。',
      'utf8',
    );

    const preparedGeneral = await prepareBlindSettingDocsForStorySync(projectDir, false);
    const idsGeneral = preparedGeneral.docs.map((d) => d.settingId);
    expect(idsGeneral).toContain('magic-system');
    expect(idsGeneral).toContain('world-constitution');
    expect(idsGeneral).not.toContain('secret-outline');
    expect(idsGeneral).not.toContain('adult-lore');

    const magicDoc = preparedGeneral.docs.find((d) => d.settingId === 'magic-system')!;
    expect(magicDoc.lockedTokenCount).toBe(3);
    expect(magicDoc.content).toContain('[[CLOSURE_LOCKED_REF:');
    expect(magicDoc.content).not.toContain('作者绝密设定A');
    expect(magicDoc.content).not.toContain('作者绝密设定B');
    expect(magicDoc.content).not.toContain('初代器灵转世');
    expect(magicDoc.content).toContain('普通灵脉共鸣需要一枚星石作为媒介');

    const constitutionDoc = preparedGeneral.docs.find((d) => d.settingId === 'world-constitution')!;
    expect(constitutionDoc.writableCharCount).toBe(0);
    expect(constitutionDoc.lockedTokenCount).toBe(1);
    expect(constitutionDoc.content).not.toContain('整篇只读铁律');

    // JSON serialization of PreparedBlindSettingDocs must never expose raw locked text.
    const serialized = JSON.stringify({
      docs: preparedGeneral.docs,
      handles: [...preparedGeneral.handles.values()],
    });
    expect(serialized).not.toContain('作者绝密设定A');
    expect(serialized).not.toContain('作者绝密设定B');
    expect(serialized).not.toContain('初代器灵转世');
    expect(serialized).not.toContain('整篇只读铁律');

    // When allowAdult=true, adult-lore is visible (still blind-locked), while author_only stays excluded.
    const preparedAdult = await prepareBlindSettingDocsForStorySync(projectDir, true);
    const idsAdult = preparedAdult.docs.map((d) => d.settingId);
    expect(idsAdult).toContain('adult-lore');
    expect(idsAdult).not.toContain('secret-outline');
    const adultDoc = preparedAdult.docs.find((d) => d.settingId === 'adult-lore')!;
    expect(adultDoc.content).not.toContain('限制级内容');
  });

  it('excludes all setting docs inside showcase sandbox 00000 paths', async () => {
    const sandboxDir = path.join(projectDir, '00000-showcase-demo');
    mkdirSync(path.join(sandboxDir, 'settings'), { recursive: true });
    writeFileSync(
      path.join(sandboxDir, 'settings', 'demo.md'),
      '---\nid: demo\n---\n# 演示\n正文内容。',
      'utf8',
    );
    const prepared = await prepareBlindSettingDocsForStorySync(sandboxDir, true);
    expect(prepared.docs).toHaveLength(0);
    expect(prepared.handles.size).toBe(0);
  });

  it('accepts valid surgical settingMdPatches and records blocked patches into failedSettingMdPatches', async () => {
    const writableParagraph =
      '普通灵脉共鸣需要一枚星石作为媒介，且必须在夜间于静室中完成基础引导仪式以保持稳定。后续研究者在北境观测站记录了大量对照样本与损耗数据。';
    writeFileSync(
      path.join(settingsDir, 'magic-system.md'),
      [
        '---',
        'id: magic-system',
        'type: magic_system',
        '---',
        '# 灵脉法则',
        '<!-- LOCKED -->',
        '核心铁律：绝不可修改的法则文本。',
        '<!-- /LOCKED -->',
        '',
        writableParagraph,
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      path.join(settingsDir, 'frozen.md'),
      '---\nid: frozen\nlocked: true\n---\n# 冻结文档\n不可修改。',
      'utf8',
    );

    const generate = vi.fn(async (messages: Array<{ content: string }>) => {
      const promptText = messages[0]?.content ?? '';
      // Verify LLM never received locked prose.
      expect(promptText).not.toContain('绝不可修改的法则文本');
      expect(promptText).not.toContain('不可修改。');
      const tokenMatch = promptText.match(/\[\[CLOSURE_LOCKED_REF:[0-9a-f]{16}:0\]\]/);
      expect(tokenMatch).not.toBeNull();
      const leakedToken = tokenMatch![0];

      return {
        content: JSON.stringify({
          summary: '同步星石数量变化',
          patches: [],
          settingMdPatches: [
            {
              settingId: 'magic-system',
              actions: [
                {
                  op: 'replace_span',
                  anchor: { quote: '需要一枚星石作为媒介' },
                  replacement: '需要三枚星石作为媒介',
                },
              ],
              reason: '第五章确认需三枚星石',
            },
            {
              settingId: 'magic-system',
              actions: [
                {
                  op: 'replace_span',
                  anchor: { quote: leakedToken },
                  replacement: '试图篡改锁段',
                },
              ],
            },
            {
              settingId: 'frozen',
              actions: [
                {
                  op: 'replace_span',
                  anchor: { quote: '不可修改。' },
                  replacement: '强行修改。',
                },
              ],
            },
            {
              settingId: 'magic-system',
              actions: [
                {
                  op: 'update_meta',
                  type: 'magic_system',
                  locked: false,
                },
              ],
            },
          ],
        }),
        finishReason: 'stop',
      };
    });

    const node = createStorySyncNode({
      llm: { generate: generate as unknown as GenerateFn },
      projectPath: projectDir,
    });
    const res = await node.run(makeInput());
    const artifact = res.artifact as {
      settingMdPatches?: Array<{ settingId: string }>;
      failedSettingMdPatches?: Array<{ settingId: string; code: string }>;
    };

    expect(artifact.settingMdPatches).toHaveLength(1);
    expect(artifact.settingMdPatches?.[0]?.settingId).toBe('magic-system');
    expect(artifact.failedSettingMdPatches).toHaveLength(3);
    const codes = new Set(artifact.failedSettingMdPatches?.map((f) => f.code));
    expect(codes.has('frontmatter_span_forbidden')).toBe(true);
    expect(codes.has('token_reference_forbidden')).toBe(true);
    expect(codes.has('no_writable_content')).toBe(true);
  });

  it('rejects oversized >256 quote, multiline quote, >60% coverage, overlapping spans, and marker injection', async () => {
    const longLine = '甲'.repeat(300);
    writeFileSync(
      path.join(settingsDir, 'long-lore.md'),
      `---\nid: long-lore\n---\n# 长设定\n${longLine}\n第二行稳定设定内容用于锚定验证。\n第三行补充内容。`,
      'utf8',
    );
    const prepared = await prepareBlindSettingDocsForStorySync(projectDir, false);
    const verified = verifyStorySyncSettingMdPatches(prepared, [
      {
        settingId: 'long-lore',
        actions: [
          {
            op: 'replace_span',
            anchor: { quote: '甲'.repeat(257) },
            replacement: '短',
          },
        ],
      },
      {
        settingId: 'long-lore',
        actions: [
          {
            op: 'replace_span',
            anchor: { quote: '第二行稳定设定内容用于锚定验证。\n第三行补充内容。' },
            replacement: '单行',
          },
        ],
      },
      {
        settingId: 'long-lore',
        actions: [
          {
            op: 'replace_span',
            anchor: { quote: '第二行稳定设定内容' },
            replacement: '改A',
          },
          {
            op: 'replace_span',
            anchor: { quote: '设定内容用于锚定验证' },
            replacement: '改B',
          },
        ],
      },
      {
        settingId: 'long-lore',
        actions: [
          {
            op: 'replace_span',
            anchor: { quote: '第三行补充内容。' },
            replacement: '<!-- LOCKED -->企图注入锁标签',
          },
        ],
      },
      {
        settingId: 'nonexistent-secret',
        actions: [
          {
            op: 'replace_span',
            anchor: { quote: '任意文本' },
            replacement: '改写',
          },
        ],
      },
    ]);

    expect(verified.settingMdPatches).toHaveLength(0);
    expect(verified.failedSettingMdPatches.map((f) => f.code)).toEqual([
      'old_text_exceeds_256',
      'old_text_multiline_forbidden',
      'overlapping_patch_ranges',
      'injected_lock_or_restricted_marker',
      'setting_doc_unavailable',
    ]);
  });

  it('reExtractChapter preserves failedSettingMdPatches and settingMdPatches even when patches is empty', async () => {
    // 1. Direct projection helper invariants.
    expect(
      projectStorySyncArtifactForReExtract({ patches: [], summary: 'empty' }, 'r0', 'ch_5'),
    ).toBeUndefined();
    const projectedOnlyFailure = projectStorySyncArtifactForReExtract(
      {
        runId: 'r-fail',
        summary: '',
        patches: [],
        failedSettingMdPatches: [
          { settingId: 'frozen', code: 'no_writable_content', reason: 'locked' },
        ],
      },
      'fallback-run',
      'ch_5',
    );
    expect(projectedOnlyFailure).toEqual({
      runId: 'r-fail',
      chapterId: 'ch_5',
      summary: 'story-sync setting_md patches',
      patches: [],
      failedSettingMdPatches: [
        { settingId: 'frozen', code: 'no_writable_content', reason: 'locked' },
      ],
    });

    // 2. End-to-end WorkflowRuntime.reExtractChapter with locked setting doc and empty patches[].
    mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
    writeFileSync(
      path.join(projectDir, 'chapters', 'ch_5.md'),
      '---\nid: ch_5\n---\n林渊在星陨崖开启灵脉，确认灵脉共鸣需要三枚星石作为媒介。',
      'utf8',
    );
    writeFileSync(
      path.join(projectDir, 'project.yaml'),
      JSON.stringify({
        meta: {
          id: 'proj-reextract-lock',
          name: '星陨纪',
          type: 'novel',
          version: 1,
          created_at: '2026-12-01T00:00:00Z',
          updated_at: '2026-12-01T00:00:00Z',
        },
        name: '星陨纪',
        episode_outlines: [{ id: 'ep5', index: 0, title: '第五章' }],
        novel: {
          chapters: [
            {
              id: 'ch_5',
              title: '第五章',
              sort_order: 0,
              sections: [{ id: 'ch_5_s1', sort_order: 0, content_file: 'chapters/ch_5.md' }],
            },
          ],
        },
        scene_graph: {
          nodes: [
            {
              id: 's5',
              episodeId: 'ep5',
              storyTime: 10,
              presentationOrder: { chapter: 0, pos: 0 },
              lineTags: ['l1'],
            },
          ],
          edges: [],
          lines: [{ id: 'l1', name: '主线', topology_role: 'converging' }],
          art_overrides: [],
          version: 0,
        },
      }),
      'utf8',
    );
    writeFileSync(
      path.join(settingsDir, 'frozen.md'),
      '---\nid: frozen\nlocked: true\n---\n# 冻结文档\n不可修改。',
      'utf8',
    );

    const generate = vi.fn(async (_messages: unknown, system: string) => {
      if (system.includes('story-sync-agent')) {
        return {
          content: JSON.stringify({
            summary: '仅尝试修改锁定设定文档',
            patches: [],
            settingMdPatches: [
              {
                settingId: 'frozen',
                actions: [
                  { op: 'replace_span', anchor: { quote: '不可修改。' }, replacement: '改写。' },
                ],
              },
            ],
          }),
          toolCalls: [],
          usage: null,
        };
      }
      return {
        content: JSON.stringify({ events: [], slices: [], patches: [], promises: [], beats: [] }),
        toolCalls: [],
        usage: null,
      };
    }) as unknown as GenerateFn;

    const runtime = createWorkflowRuntime({ generate });
    const parent = runtime.createSession({
      agentName: 'chapter-reextract',
      projectPath: projectDir,
    });
    const reExtractResult = await runtime.reExtractChapter(parent.id, { chapterId: 'ch_5' });

    expect(reExtractResult.ok).toBe(true);
    expect(reExtractResult.storySync).toBeDefined();
    expect(reExtractResult.storySync?.patches).toEqual([]);
    expect(reExtractResult.storySync?.failedSettingMdPatches).toHaveLength(1);
    expect(reExtractResult.storySync?.failedSettingMdPatches?.[0]).toMatchObject({
      settingId: 'frozen',
      code: 'no_writable_content',
    });
  });

  it('summarizeRunSnapshot preserves settingMdPatches and failedSettingMdPatches and settleChapterOpSettingMdPatches lands valid patches while surfacing blocked failures', async () => {
    const snapshot = {
      runId: 'run-chain-summary-1',
      status: 'completed',
      completedNodes: ['route-agent', 'story-sync-agent'],
      artifacts: {
        route_decision: { decision: 'accept_as_truth' },
        'story.sync': {
          runId: 'run-chain-summary-1',
          chapterId: 'ch_5',
          summary: '同步设定散文',
          patches: [],
          settingMdPatches: [
            {
              settingId: 'magic-system',
              actions: [
                {
                  op: 'replace_span',
                  anchor: { quote: '旧设定句。' },
                  replacement: '新设定句。',
                },
              ],
            },
          ],
          failedSettingMdPatches: [
            {
              settingId: 'frozen',
              code: 'no_writable_content',
              reason: 'Document is fully locked',
            },
          ],
        },
      },
    } as unknown as RunSnapshot;

    const summary = summarizeRunSnapshot(snapshot);
    const synced = summary.storySync as
      | (NonNullable<typeof summary.storySync> & {
          settingMdPatches?: Array<{ settingId: string }>;
          failedSettingMdPatches?: Array<{ settingId: string; code: string }>;
        })
      | undefined;
    expect(synced).toBeDefined();
    expect(synced?.patches).toEqual([]);
    expect(synced?.settingMdPatches).toHaveLength(1);
    expect(synced?.settingMdPatches?.[0]?.settingId).toBe('magic-system');
    expect(synced?.failedSettingMdPatches).toHaveLength(1);
    expect(synced?.failedSettingMdPatches?.[0]).toMatchObject({
      settingId: 'frozen',
      code: 'no_writable_content',
    });

    const saved = structuredClone(snapshot.artifacts['story.sync']) as Record<string, unknown>;
    const settled = settleChapterOpSettingMdPatches({
      saved,
      baseRes: {
        title: 'story_sync_apply',
        output: '设定反哺已生效（0 个字段：无）。 设定文档补丁已落地 1 份。',
        metadata: {
          ok: true,
          applied: true,
          appliedSettingMdCount: 1,
          appliedSettingMdIds: ['magic-system'],
          failedSettingMdPatches: [
            { settingId: 'locked-doc', code: 'locked_section_violation', reason: 'locked' },
          ],
        },
      },
    });
    expect(settled.metadata?.appliedSettingMdCount).toBe(1);
    expect(settled.metadata?.appliedSettingMdIds).toEqual(['magic-system']);
    expect(settled.metadata?.watermarkBlocked).toBe(true);
    expect(settled.metadata?.failedSettingMdPatches).toHaveLength(2);
    expect(saved.failedSettingMdPatches).toHaveLength(2);
  });

  it('registers story_sync_apply schema with patches: [] + settingMdPatches and never fakes setting_md_update or early-returns in write-chapter', async () => {
    const { registerBuiltinTools } = await import('../src/tool/builtin');
    const { registry } = await import('../src/tool/registry');
    registerBuiltinTools();
    const storySyncTool = registry.get('story_sync_apply');
    expect(storySyncTool).toBeDefined();
    const parsed = storySyncTool!.parameters.safeParse({
      runId: 'run-md-only',
      patches: [],
      settingMdPatches: [
        {
          settingId: 'magic-system',
          actions: [{ op: 'replace_span', anchor: { quote: '旧句' }, replacement: '新句' }],
        },
      ],
      autoApply: true,
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.settingMdPatches).toHaveLength(1);
      expect(parsed.data.settingMdPatches?.[0]?.settingId).toBe('magic-system');
    }

    const opSrc = readFileSync(
      path.resolve(__dirname, '../src/runtime/workflow/chapterCheckpointsAndOperations.ts'),
      'utf8',
    );
    const syncSection = opSrc.slice(opSrc.indexOf('async applyChapterStorySync'));
    const nextMethodIdx = syncSection.indexOf('async prepareChapterContinuation');
    const applyBody = syncSection.slice(0, nextMethodIdx);
    expect(applyBody).not.toContain("'setting_md_update'");
    expect(applyBody).toContain('settingMdPatches');
    expect(applyBody).toContain("domain: 'setting'");

    const wcSrc = readFileSync(path.resolve(__dirname, '../src/tool/write-chapter.ts'), 'utf8');
    const feedbackIdx = wcSrc.indexOf('async function applyStorySyncFeedback');
    const feedbackHead = wcSrc.slice(feedbackIdx, feedbackIdx + 600);
    expect(feedbackHead).not.toContain('if (!payload?.patches.length) return null;');
    expect(feedbackHead).toContain('settingMdPatches');
    expect(feedbackHead).toContain('failedSettingMdPatches');
  });

  it('preserves non-overlapping concurrent author edits and flags overlaps in verifyStorySyncSettingMdPatches', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-blind-drift-'));
    try {
      mkdirSync(path.join(dir, 'settings'), { recursive: true });
      const filePath = path.join(dir, 'settings', 'magic-system.md');
      const baseDoc = [
        '---',
        'id: magic-system',
        'type: magic_system',
        '---',
        '前缀：北境灵能共鸣需要消耗一枚标准晶核作为启动介质，且每日上限三次。',
        '<!-- LOCKED -->',
        '铁律：死灵禁忌不可触碰。',
        '<!-- /LOCKED -->',
      ].join('\n');
      writeFileSync(filePath, baseDoc, 'utf8');

      const prepared = await prepareBlindSettingDocsForStorySync(dir, false);
      const authorNonOverlap = baseDoc.replace('前缀：北境灵能', '前缀：极寒北境灵能');
      writeFileSync(filePath, authorNonOverlap, 'utf8');

      const okVerified = verifyStorySyncSettingMdPatches(prepared, [
        {
          settingId: 'magic-system',
          actions: [
            {
              op: 'replace_span',
              anchor: {
                prefix: '前缀：北境灵能共鸣需要消耗一枚标准晶核作为启动介质，',
                quote: '且每日上限三次。',
              },
              replacement: '且满月之夜可豁免一次消耗。',
            },
          ],
        },
      ]);
      expect(okVerified.failedSettingMdPatches).toHaveLength(0);
      expect(okVerified.settingMdPatches).toHaveLength(1);

      const authorOverlap = baseDoc.replace('且每日上限三次。', '且严禁连续施法超过两次。');
      writeFileSync(filePath, authorOverlap, 'utf8');
      const conflictVerified = verifyStorySyncSettingMdPatches(prepared, [
        {
          settingId: 'magic-system',
          actions: [
            {
              op: 'replace_span',
              anchor: { quote: '且每日上限三次。' },
              replacement: '且满月之夜可豁免一次消耗。',
            },
          ],
        },
      ]);
      expect(conflictVerified.settingMdPatches).toHaveLength(0);
      expect(conflictVerified.failedSettingMdPatches).toHaveLength(1);
      expect(conflictVerified.failedSettingMdPatches[0]?.reason).toContain(
        '[CONFLICT_NEEDS_REVIEW]',
      );
    } finally {
      await rmBestEffort(dir);
    }
  });
});
