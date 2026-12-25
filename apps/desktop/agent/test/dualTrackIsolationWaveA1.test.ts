import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  WORKSPACE_DIRECTORY_NAME,
  createDefaultWritingRulesConfig,
  createEmptyCardSchemaSpec,
  type CardSchemaSpec,
} from '@closure/shared-contracts';
import {
  buildEnrichedSettingPrefixOptions,
  compileSharedStoryContext,
} from '../src/context/sharedStoryContext';
import { sanitizeOutputForNativeReadContext } from '../src/tool/unified-retrieval';
import {
  SANITIZE_EXPLICIT_RESIDUE_REGEX,
  buildSanitizedBridgeFactFromSlots,
  loadDualTrackChapterRecordsSync,
  sanitizeFactBridgeSummary,
  stripStructuredRestrictedBlocks,
} from '../src/writing-rules/dualTrackCanonIsolation';
import { ProjectYamlReadError } from '../src/tool/readShardedProjectYaml';

const tempDirs: string[] = [];

function createTempProject(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'closure-wave-a1-dual-track-'));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf-8');
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Wave A1 Path B — Dual-Track Fail-Closed & Structured Block Filtering', () => {
  it('resolves dual_track_hybrid per target chapter rather than book-level unlock', async () => {
    const projectDir = createTempProject({
      'project.yaml': [
        'meta:',
        '  id: dual-track-proj-1',
        '  title: 双轨测试书',
        '  genre: 都市',
        'creative_brief:',
        '  premise: 测试双轨隔离',
        'episode_outlines:',
        '  - id: ep-12',
        '    index: 0',
        '    title: 第12章',
        '    summary: 主线第12章',
        '  - id: ep-12-5',
        '    index: 1',
        '    title: 第12.5章',
        '    summary: 内部解限间章',
        '  - id: ep-13',
        '    index: 2',
        '    title: 第13章',
        '    summary: 主线第13章',
        'novel:',
        '  chapters:',
        '    - id: ch-12',
        '      title: 第12章',
        '      sort_order: 0',
        '      episodeRefs: [ep-12]',
        '    - id: ch-12-5',
        '      title: 第12.5章',
        '      sort_order: 1',
        '      episodeRefs: [ep-12-5]',
        '      distributionMode: internal_unlocked',
        '      canonMemoryPolicy: facts_only_sanitized',
        '    - id: ch-13',
        '      title: 第13章',
        '      sort_order: 2',
        '      episodeRefs: [ep-13]',
        '      distributionMode: public_platform',
        'asset_cards:',
        '  - id: char-1',
        '    type: character',
        '    name: 林晚',
        '    tier: core',
        '    customFields:',
        '      public_note: 公开设定摘要',
        '      r18_secret: 敏感成人专属秘密字段内容',
      ].join('\n'),
      'settings/writing-rules.json': JSON.stringify({
        ...createDefaultWritingRulesConfig(),
        bookDistributionProfile: 'dual_track_hybrid',
      }),
      'settings/chapter-rule-overrides.json': JSON.stringify({
        'ch-12-5': {
          distributionPolicy: {
            distributionMode: 'internal_unlocked',
            canonMemoryPolicy: 'facts_only_sanitized',
          },
        },
        'ch-13': {
          distributionPolicy: {
            distributionMode: 'public_platform',
          },
        },
      }),
    });

    const cardSchema: CardSchemaSpec = {
      ...createEmptyCardSchemaSpec(),
      customCategories: [],
      customFields: [
        {
          key: 'public_note',
          label: '公开备注',
          appliesTo: ['character'],
          control: 'text',
          promptTier: 'scene_brief',
          lockPolicy: 'unlocked',
          secretScope: 'public',
          adultOnly: false,
        },
        {
          key: 'r18_secret',
          label: '成人秘密',
          appliesTo: ['character'],
          control: 'text',
          promptTier: 'scene_brief',
          lockPolicy: 'unlocked',
          secretScope: 'public',
          adultOnly: true,
        },
      ],
    };
    mkdirSync(path.join(projectDir, WORKSPACE_DIRECTORY_NAME), { recursive: true });
    writeFileSync(
      path.join(projectDir, `${WORKSPACE_DIRECTORY_NAME}/card-schema.json`),
      JSON.stringify(cardSchema),
      'utf-8',
    );

    // 1. Target = public mainline chapter ch-13 => Fail-Closed (allowAdult === false)
    const publicCtx = await compileSharedStoryContext({
      projectPath: projectDir,
      targetChapterId: 'ch-13',
      targetEpisodeId: 'ep-13',
    });
    const publicCombined = `${publicCtx.l0StaticBone}\n${publicCtx.l1LiveRadar}\n${publicCtx.l2TacticalSlice}`;
    expect(publicCombined).not.toContain('敏感成人专属秘密字段内容');

    // 2. Target = unspecified in dual_track_hybrid => Fail-Closed (allowAdult === false)
    const unspecifiedCtx = await compileSharedStoryContext({
      projectPath: projectDir,
    });
    const unspecifiedCombined = `${unspecifiedCtx.l0StaticBone}\n${unspecifiedCtx.l1LiveRadar}\n${unspecifiedCtx.l2TacticalSlice}`;
    expect(unspecifiedCombined).not.toContain('敏感成人专属秘密字段内容');

    // 3. Target = internal_unlocked interlude ch-12-5 => allowAdult === true
    const unlockedOpts = buildEnrichedSettingPrefixOptions({
      projectPath: projectDir,
      doc: {
        meta: { id: 'dual-track-proj-1', title: '双轨测试书' },
        novel: { chapters: [{ id: 'ch-12-5', distributionMode: 'internal_unlocked' }] },
      },
      targetChapterId: 'ch-12-5',
      targetEpisodeId: 'ep-12-5',
    });
    expect(unlockedOpts.allowAdult).toBe(true);

    // 4. Target = public ch-13 via buildEnrichedSettingPrefixOptions => allowAdult === false
    const publicOpts = buildEnrichedSettingPrefixOptions({
      projectPath: projectDir,
      doc: {
        meta: { id: 'dual-track-proj-1', title: '双轨测试书' },
        novel: { chapters: [{ id: 'ch-13', distributionMode: 'public_platform' }] },
      },
      targetChapterId: 'ch-13',
      targetEpisodeId: 'ep-13',
    });
    expect(publicOpts.allowAdult).toBe(false);
  });

  it('strips entire restricted sections, paragraphs, code blocks, and JSON records (Fail-Closed when allowAdult is omitted)', () => {
    const markdownWithAdultSection = [
      '## 公开线索',
      '主角在咖啡馆签下了契约。',
      '',
      '## 内部解限桥段 [adult_only]',
      '这是第一段绝对不能泄漏的敏感正文。',
      '',
      '这是第二段同样必须整节移除的敏感正文。',
      '',
      '### 子标题（应随父节一并剔除）',
      '子节内部敏感细节。',
      '',
      '## 后续公开剧情',
      '次日清晨，两人出发前往港口。',
    ].join('\n');

    // allowAdult omitted (undefined) => Fail-Closed MUST strip entire adult section!
    const sanitized = sanitizeOutputForNativeReadContext(markdownWithAdultSection, {
      pov: { kind: 'author' },
    } as never);
    expect(sanitized).toContain('主角在咖啡馆签下了契约。');
    expect(sanitized).toContain('次日清晨，两人出发前往港口。');
    expect(sanitized).not.toContain('绝对不能泄漏的敏感正文');
    expect(sanitized).not.toContain('同样必须整节移除的敏感正文');
    expect(sanitized).not.toContain('子节内部敏感细节');

    // Paragraph-level stripping (marker on line 1 must remove subsequent lines of the same paragraph!)
    const paragraphLeak = [
      '公开第一段。',
      '',
      'distribution_mode: internal_unlocked',
      '同段落第二行敏感正文不可放行。',
      '同段落第三行敏感正文也不可放行。',
      '',
      '公开最后一段。',
    ].join('\n');
    const strippedPara = stripStructuredRestrictedBlocks(paragraphLeak, {
      stripAuthorOnly: false,
      stripAdultOnly: true,
    });
    expect(strippedPara).toContain('公开第一段。');
    expect(strippedPara).toContain('公开最后一段。');
    expect(strippedPara).not.toContain('同段落第二行敏感正文不可放行');
    expect(strippedPara).not.toContain('同段落第三行敏感正文也不可放行');

    // JSON structural pruning keeps valid JSON and strips entire restricted records
    const jsonPayload = JSON.stringify({
      entries: [
        { id: 'c1', text: '正常公开章节' },
        { id: 'c2', adultOnly: true, text: '绝不可透出的成人正文' },
        { id: 'c3', canonMemoryPolicy: 'facts_only_sanitized', text: '绝不可透出的间章原文' },
      ],
    });
    const strippedJson = sanitizeOutputForNativeReadContext(jsonPayload, {
      pov: { kind: 'author' },
      allowAdult: false,
    } as never);
    const parsed = JSON.parse(strippedJson) as { entries: Array<{ id: string; text: string }> };
    expect(parsed.entries).toHaveLength(1);
    expect(parsed.entries[0]?.id).toBe('c1');
    expect(strippedJson).not.toContain('绝不可透出的成人正文');
    expect(strippedJson).not.toContain('绝不可透出的间章原文');
  });

  it('scrubs expanded explicit CN/EN residue and builds clean 4-slot S0/S1 bridge facts', () => {
    const dirty = '两人在雨夜赤身裸体交合并呻吟喘息，出现 NSFW 与 orgasm 露骨词。';
    expect(SANITIZE_EXPLICIT_RESIDUE_REGEX.test(dirty)).toBe(true);
    const cleaned = sanitizeFactBridgeSummary(dirty);
    expect(cleaned).not.toContain('赤身裸体');
    expect(cleaned).not.toContain('交合');
    expect(cleaned).not.toContain('呻吟喘息');
    expect(cleaned.toLowerCase()).not.toContain('nsfw');
    expect(cleaned.toLowerCase()).not.toContain('orgasm');

    const bridge = buildSanitizedBridgeFactFromSlots({
      location: '老城区阁楼',
      time: '第12章当夜子时',
      relationshipChange: '确认彼此心意（此前有赤身裸体描写已被脱敏）',
      commitmentOrItemHandoff: '林晚将银质怀表交予顾沉并约定次日同行',
    });
    expect(bridge).toContain('地点：老城区阁楼');
    expect(bridge).toContain('时间：第12章当夜子时');
    expect(bridge).toContain('关系状态变化：');
    expect(bridge).toContain('承诺/道具交接：林晚将银质怀表交予顾沉并约定次日同行');
    expect(bridge).not.toContain('赤身裸体');
  });

  it('loads adult chapter isolation metadata from Option A+ v2 canon/outline.yaml and fails closed on missing declared shard', () => {
    const projectDir = createTempProject({
      'project.yaml': [
        'canon_layout_version: 2',
        'meta:',
        '  id: v2-dual-track-1',
        '  title: 分片双轨测试',
        'canon_shards:',
        '  outline: abc123',
        '  cards: def456',
      ].join('\n'),
      'canon/outline.yaml': [
        'novel:',
        '  chapters:',
        '    - id: ch-main',
        '      title: 主线章',
        '      sort_order: 0',
        '    - id: ch-adult',
        '      title: 内部解限章',
        '      sort_order: 1',
        '      distributionMode: internal_unlocked',
        '      canonMemoryPolicy: isolated_if_branch',
      ].join('\n'),
      'canon/cards.yaml': [
        'asset_cards:',
        '  - id: char-secret',
        '    type: character',
        '    name: 夜枭',
        '    tier: core',
        '    adult_only: true',
      ].join('\n'),
    });

    const records = loadDualTrackChapterRecordsSync(projectDir);
    expect(records.map((r) => r.id)).toEqual(['ch-main', 'ch-adult']);
    expect(records[1]?.distributionMode).toBe('internal_unlocked');
    expect(records[1]?.canonMemoryPolicy).toBe('isolated_if_branch');

    // Removing a declared canon shard MUST fail closed instead of returning [].
    rmSync(path.join(projectDir, 'canon/outline.yaml'));
    expect(() => loadDualTrackChapterRecordsSync(projectDir)).toThrow(ProjectYamlReadError);
  });
});
