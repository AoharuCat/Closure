import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { rmBestEffort } from './rmBestEffort';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseSkillFile } from '../src/skill/loader';
import { logger } from '../src/logger';
import {
  checkMethodologyConsistency,
  METHODOLOGY_PRODUCES_VOCABULARY,
  PRODUCES_ROUTE_TABLE,
} from '../src/skill/methodology';
import type { NormalizedSkill } from '../src/skill/types';

// ─────────────────────────────────────────────────────────────────────────────
// E9.2 W2：方法论 skill frontmatter 三字段（kind/appliesTo/produces）解析 + 装配期
// produces 一致性校验 helper（prd D-3）。
// ─────────────────────────────────────────────────────────────────────────────

describe('methodology frontmatter parsing（parseSkillFile）', () => {
  it('parses kind / appliesTo / produces from frontmatter', () => {
    const parsed = parseSkillFile(
      [
        '---',
        'name: six-step-method',
        'description: 六步法场景设计',
        'kind: methodology',
        'appliesTo: 新场景起步/场景空转诊断',
        'produces: scene-design',
        '---',
        '',
        '提问序列正文。',
      ].join('\n'),
      '/somewhere/SKILL.md',
    );
    expect(parsed?.kind).toBe('methodology');
    expect(parsed?.appliesTo).toBe('新场景起步/场景空转诊断');
    expect(parsed?.produces).toBe('scene-design');
  });

  it('legacy skills without the new fields parse unchanged（旧 skill 零影响回归锚）', () => {
    const parsed = parseSkillFile(
      ['---', 'name: plain-skill', 'description: legacy', '---', 'body'].join('\n'),
      '/somewhere/SKILL.md',
    );
    expect(parsed?.name).toBe('plain-skill');
    expect(parsed?.kind).toBeUndefined();
    expect(parsed?.appliesTo).toBeUndefined();
    expect(parsed?.produces).toBeUndefined();
  });

  it('rejects non-methodology kind values（枚举拒绝 → undefined，mirror priority）', () => {
    const parsed = parseSkillFile(
      ['---', 'name: some-skill', 'kind: story', '---', 'body'].join('\n'),
      '/somewhere/SKILL.md',
    );
    expect(parsed?.kind).toBeUndefined();
  });

  it('normalizes kind casing', () => {
    const parsed = parseSkillFile(
      ['---', 'name: some-skill', 'kind: METHODOLOGY', '---', 'body'].join('\n'),
      '/somewhere/SKILL.md',
    );
    expect(parsed?.kind).toBe('methodology');
  });

  it('produces is stored trimmed（CR-5：引号内漏网空白不落库，空值归 undefined）', () => {
    const parsed = parseSkillFile(
      [
        '---',
        'name: trim-method',
        'kind: methodology',
        'produces: " scene-design "',
        '---',
        'body',
      ].join('\n'),
      '/somewhere/trim-method/SKILL.md',
    );
    expect(parsed?.produces).toBe('scene-design');

    const empty = parseSkillFile(
      ['---', 'name: trim-method', 'produces: ""', '---', 'body'].join('\n'),
      '/somewhere/trim-method/SKILL.md',
    );
    expect(empty?.produces).toBeUndefined();
  });
});

describe('frontmatter near-miss warns（CR-6）', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('camelCase allowedTools warns and stays ignored', () => {
    // location 各用例唯一：warnOnce 模块级 Set 按 key 去重，静态 import 下不随用例重置。
    const parsed = parseSkillFile(
      [
        '---',
        'name: nm-tools',
        'kind: methodology',
        'produces: scene-design',
        'allowedTools: [scene_graph_update]',
        '---',
        'body',
      ].join('\n'),
      '/somewhere/nm-tools/SKILL.md',
    );
    expect(parsed?.allowedTools).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({ field: 'allowedTools', location: '/somewhere/nm-tools/SKILL.md' }),
      expect.stringContaining('allowed-tools'),
    );
  });

  it('kind present but unrecognized warns（字段名拼写/大小写或取值不符同面）', () => {
    const parsed = parseSkillFile(
      ['---', 'name: nm-kind', 'kind: story', '---', 'body'].join('\n'),
      '/somewhere/nm-kind/SKILL.md',
    );
    expect(parsed?.kind).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({ field: 'kind', location: '/somewhere/nm-kind/SKILL.md' }),
      expect.stringContaining('kind: methodology'),
    );
  });

  it('valid frontmatter does not warn', () => {
    const parsed = parseSkillFile(
      [
        '---',
        'name: ok-kind',
        'kind: methodology',
        'allowed-tools: [scene_graph_update]',
        '---',
        'body',
      ].join('\n'),
      '/somewhere/ok-kind/SKILL.md',
    );
    expect(parsed?.kind).toBe('methodology');
    expect(parsed?.allowedTools).toEqual(['scene_graph_update']);
    expect(warnSpy).not.toHaveBeenCalled();
  });
});

describe('methodology fields through the loading chain', () => {
  let root = '';

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'orison-methodology-load-'));
  });

  afterEach(() => {
    rmBestEffort(root);
    vi.resetModules();
  });

  const SKILL_MD = [
    '---',
    'name: six-step-method',
    'description: 六步法',
    'kind: methodology',
    'appliesTo: 场景设计',
    'produces: scene-design',
    'allowed-tools: [scene_graph_update, creative_brief_update]',
    '---',
    '',
    '提问序列正文。',
  ].join('\n');

  it('directory skill keeps the three fields end to end', async () => {
    const skillDir = path.join(root, 'six-step-method');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(path.join(skillDir, 'SKILL.md'), SKILL_MD, 'utf-8');

    const { loadSkillFromDir } = await import('../src/skill/loadSkillFromDir');
    const outcome = await loadSkillFromDir(skillDir, 'project');
    expect(outcome.kind).toBe('loaded');
    if (outcome.kind === 'loaded') {
      expect(outcome.skill.kind).toBe('methodology');
      expect(outcome.skill.appliesTo).toBe('场景设计');
      expect(outcome.skill.produces).toBe('scene-design');
      expect(outcome.skill.allowedTools).toEqual(['scene_graph_update', 'creative_brief_update']);
    }
  });

  it('bare SKILL.md fallback keeps the three fields（白名单式构造处不丢字段）', async () => {
    const skillDir = path.join(root, 'bare-method');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(path.join(skillDir, 'SKILL.md'), SKILL_MD, 'utf-8');

    // 裸回退平时几乎不可达（目录 skill 装载失败才落进来）——mock 掉 adapter 强制走该分支。
    vi.doMock('../src/skill/runtime/directoryAdapter', () => ({
      loadDirectorySkill: vi.fn(async () => {
        throw new Error('adapter unavailable');
      }),
    }));
    const { loadSkillFromDir } = await import('../src/skill/loadSkillFromDir');
    const outcome = await loadSkillFromDir(skillDir, 'project');
    expect(outcome.kind).toBe('loaded');
    if (outcome.kind === 'loaded') {
      expect(outcome.skill.kind).toBe('methodology');
      expect(outcome.skill.appliesTo).toBe('场景设计');
      expect(outcome.skill.produces).toBe('scene-design');
    }
  });

  it('manifest skill keeps methodology metadata', async () => {
    const skillDir = path.join(root, 'manifest-method');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      path.join(skillDir, 'skill.json'),
      JSON.stringify({
        name: 'manifest-method',
        prompt: '提问。',
        kind: 'methodology',
        appliesTo: '角色设计',
        produces: 'character-design',
        allowedTools: ['asset_cards_update'],
      }),
      'utf-8',
    );

    const { loadSkillFromDir } = await import('../src/skill/loadSkillFromDir');
    const outcome = await loadSkillFromDir(skillDir, 'project');
    expect(outcome.kind).toBe('loaded');
    if (outcome.kind === 'loaded') {
      expect(outcome.skill.kind).toBe('methodology');
      expect(outcome.skill.appliesTo).toBe('角色设计');
      expect(outcome.skill.produces).toBe('character-design');
    }
  });

  it('manifest skill with a non-methodology kind drops the kind marker', async () => {
    const skillDir = path.join(root, 'manifest-other');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      path.join(skillDir, 'skill.json'),
      JSON.stringify({
        name: 'manifest-other',
        prompt: '内容。',
        kind: 'reference',
      }),
      'utf-8',
    );

    const { loadSkillFromDir } = await import('../src/skill/loadSkillFromDir');
    const outcome = await loadSkillFromDir(skillDir, 'project');
    expect(outcome.kind).toBe('loaded');
    if (outcome.kind === 'loaded') {
      expect(outcome.skill.kind).toBeUndefined();
    }
  });

  it('manifest skill kind is case-insensitively normalized and produces trimmed（CR-5）', async () => {
    const skillDir = path.join(root, 'manifest-cased');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      path.join(skillDir, 'skill.json'),
      JSON.stringify({
        name: 'manifest-cased',
        prompt: '提问。',
        kind: 'METHODOLOGY',
        produces: ' scene-design ',
      }),
      'utf-8',
    );

    const { loadSkillFromDir } = await import('../src/skill/loadSkillFromDir');
    const outcome = await loadSkillFromDir(skillDir, 'project');
    expect(outcome.kind).toBe('loaded');
    if (outcome.kind === 'loaded') {
      expect(outcome.skill.kind).toBe('methodology');
      expect(outcome.skill.produces).toBe('scene-design');
    }
  });
});

describe('checkMethodologyConsistency（D-3 装配期校验）', () => {
  function baseSkill(overrides: Partial<NormalizedSkill> = {}): NormalizedSkill {
    return {
      format: 'directory',
      name: 'my-method',
      location: '/somewhere/my-method',
      entryPath: '/somewhere/my-method/SKILL.md',
      prompt: '提问序列。',
      workflowMode: 'prompt',
      assets: { references: [], scripts: [], assets: [] },
      ...overrides,
    };
  }

  it('word-table produces with a routed allowedTool passes（合法三态之一）', () => {
    // CR-09-22-e9-2bcd-7 部分覆盖判据后，合法态要求带齐全部路由写工具（scene-design 双件）。
    const issues = checkMethodologyConsistency(
      baseSkill({
        kind: 'methodology',
        produces: 'scene-design',
        allowedTools: ['scene_graph_update', 'creative_brief_update'],
      }),
    );
    expect(issues).toEqual([]);
  });

  it('every vocabulary entry has a non-empty route table（词表/路由表同源锚）', () => {
    // 9.2b-d D5 扩键：4→5（info-release-design）；防写崩护栏：5→6（world-guardrails）；
    // Wave 10.1B 补齐角色群像与自定义系统表路由：6→8（character-ensemble + world-system-tables）。
    expect(METHODOLOGY_PRODUCES_VOCABULARY).toContain('info-release-design');
    expect(METHODOLOGY_PRODUCES_VOCABULARY).toContain('world-guardrails');
    expect(METHODOLOGY_PRODUCES_VOCABULARY).toContain('character-ensemble');
    expect(METHODOLOGY_PRODUCES_VOCABULARY).toContain('world-system-tables');
    expect(METHODOLOGY_PRODUCES_VOCABULARY.length).toBe(8);
    for (const key of METHODOLOGY_PRODUCES_VOCABULARY) {
      expect(PRODUCES_ROUTE_TABLE[key].length).toBeGreaterThan(0);
    }
  });

  it('character-ensemble routes to asset_cards_update + growth_curve_update + relationship_graph_update', () => {
    expect([...PRODUCES_ROUTE_TABLE['character-ensemble']].sort()).toEqual(
      ['asset_cards_update', 'growth_curve_update', 'relationship_graph_update'].sort(),
    );
    expect(
      checkMethodologyConsistency(
        baseSkill({
          name: 'character-architect',
          kind: 'methodology',
          produces: 'character-ensemble',
          allowedTools: [
            'card_schema_read',
            'asset_cards_update',
            'growth_curve_update',
            'relationship_graph_update',
            'query_story',
            'catalog_entries',
          ],
        }),
      ),
    ).toEqual([]);
    const partial = checkMethodologyConsistency(
      baseSkill({
        name: 'character-architect',
        kind: 'methodology',
        produces: 'character-ensemble',
        allowedTools: ['asset_cards_update', 'growth_curve_update'],
      }),
    );
    expect(partial).toHaveLength(1);
    expect(partial[0]?.reason).toContain('relationship_graph_update');
  });

  it('world-system-tables routes to world_table_define + world_table_mutate + asset_cards_update', () => {
    expect([...PRODUCES_ROUTE_TABLE['world-system-tables']].sort()).toEqual(
      ['asset_cards_update', 'world_table_define', 'world_table_mutate'].sort(),
    );
    expect(
      checkMethodologyConsistency(
        baseSkill({
          name: 'world-system-architect',
          kind: 'methodology',
          produces: 'world-system-tables',
          allowedTools: [
            'query_world_tables',
            'world_table_define',
            'world_table_mutate',
            'asset_cards_update',
            'ask_author',
          ],
        }),
      ),
    ).toEqual([]);
    const partial = checkMethodologyConsistency(
      baseSkill({
        name: 'world-system-architect',
        kind: 'methodology',
        produces: 'world-system-tables',
        allowedTools: ['world_table_define'],
      }),
    );
    expect(partial).toHaveLength(1);
    expect(partial[0]?.reason).toContain('world_table_mutate');
  });

  it('world-guardrails routes to genre_contract_update and asset_cards_update（防写崩方法论双写门）', () => {
    expect([...PRODUCES_ROUTE_TABLE['world-guardrails']].sort()).toEqual(
      ['asset_cards_update', 'genre_contract_update'].sort(),
    );
    const issues = checkMethodologyConsistency(
      baseSkill({
        kind: 'methodology',
        produces: 'world-guardrails',
        allowedTools: ['genre_contract_update', 'asset_cards_update'],
      }),
    );
    expect(issues).toEqual([]);
  });

  it('info-release-design routes to the E6 intent-track writers（D5：意图轨 + 伏笔承诺两件）', () => {
    expect([...PRODUCES_ROUTE_TABLE['info-release-design']].sort()).toEqual(
      ['info_release_map_update', 'promise_ledger_update'].sort(),
    );
  });

  it('character-design route covers card and curve（D6：卡/弧分工——欲望 static 归卡、演变归弧）', () => {
    expect([...PRODUCES_ROUTE_TABLE['character-design']].sort()).toEqual(
      ['asset_cards_update', 'growth_curve_update'].sort(),
    );
  });

  it('missing produces flags an issue（且 allowed-tools 恒查同发——两面独立，CR-5）', () => {
    const issues = checkMethodologyConsistency(baseSkill({ kind: 'methodology' }));
    expect(issues).toHaveLength(2);
    const reasons = issues.map((issue) => issue.reason).join('\n');
    expect(reasons).toContain('produces');
    expect(reasons).toContain('allowed-tools');
  });

  it('word-table produces with NO allowedTools flags the always-on allowed-tools check（CR-5 恒查）', () => {
    const issues = checkMethodologyConsistency(
      baseSkill({ kind: 'methodology', produces: 'scene-design' }),
    );
    expect(issues).toHaveLength(1);
    expect(issues[0]?.reason).toContain('allowed-tools');
  });

  it('empty allowedTools array is an issue regardless of produces（CR-5 恒查，词表外也查）', () => {
    const issues = checkMethodologyConsistency(
      baseSkill({
        kind: 'methodology',
        produces: 'world-rule',
        allowedTools: [],
      }),
    );
    expect(issues).toHaveLength(1);
    expect(issues[0]?.reason).toContain('allowed-tools');
  });

  it('vocabulary hit is case-insensitive（CR-5：Scene-Design 算命中）', () => {
    // CR-09-22-e9-2bcd-7 后合法态 = 全路由覆盖（scene-design 双件）。
    const issues = checkMethodologyConsistency(
      baseSkill({
        kind: 'methodology',
        produces: 'Scene-Design',
        allowedTools: ['scene_graph_update', 'creative_brief_update'],
      }),
    );
    expect(issues).toEqual([]);
  });

  it('case-insensitive vocabulary hit still enforces route intersection（CR-5）', () => {
    const issues = checkMethodologyConsistency(
      baseSkill({
        kind: 'methodology',
        produces: 'SCENE-DESIGN',
        allowedTools: ['asset_cards_update'],
      }),
    );
    expect(issues).toHaveLength(1);
    expect(issues[0]?.reason).toContain('scene_graph_update');
  });

  it('free-form produces within the length cap passes（自由值容忍，词表非门禁）', () => {
    const issues = checkMethodologyConsistency(
      baseSkill({
        kind: 'methodology',
        produces: 'world-rule',
        allowedTools: ['whatever_update'],
      }),
    );
    expect(issues).toEqual([]);
  });

  it('overlong free-form produces flags misuse（描述误写进 produces；allowed-tools 恒查同发）', () => {
    const issues = checkMethodologyConsistency(
      baseSkill({
        kind: 'methodology',
        produces: 'x'.repeat(65),
      }),
    );
    expect(issues).toHaveLength(2);
    const reasons = issues.map((issue) => issue.reason).join('\n');
    expect(reasons).toContain('produces');
    expect(reasons).toContain('allowed-tools');
  });

  it('word-table produces without any routed allowedTool flags an empty intersection（相交空三态）', () => {
    // 9.2d D6 后 character-design 路由 = [asset_cards_update, growth_curve_update]——探针换真路由外件。
    const issues = checkMethodologyConsistency(
      baseSkill({
        kind: 'methodology',
        produces: 'character-design',
        allowedTools: ['scene_graph_update', 'promise_ledger_update'],
      }),
    );
    expect(issues).toHaveLength(1);
    expect(issues[0]?.reason).toContain('asset_cards_update');
  });

  it('partial route coverage flags an issue（CR-09-22-e9-2bcd-7：缺一件 = 终章缺一半产物）', () => {
    // character-design 双件路由只带卡件 → 弧腿被写门拦，装配期补 issue 可见。
    const issues = checkMethodologyConsistency(
      baseSkill({
        kind: 'methodology',
        produces: 'character-design',
        allowedTools: ['asset_cards_update'],
      }),
    );
    expect(issues).toHaveLength(1);
    expect(issues[0]?.reason).toContain('未覆盖');
    expect(issues[0]?.reason).toContain('growth_curve_update');
  });

  it('full route coverage passes（CR-09-22-e9-2bcd-7 对拍：带齐全路由零 issue）', () => {
    const issues = checkMethodologyConsistency(
      baseSkill({
        kind: 'methodology',
        produces: 'info-release-design',
        allowedTools: ['info_release_map_update', 'promise_ledger_update'],
      }),
    );
    expect(issues).toEqual([]);
  });

  it('non-methodology skills always pass（kind 是方法论专用标记）', () => {
    const issues = checkMethodologyConsistency(
      baseSkill({ produces: undefined, allowedTools: undefined }),
    );
    expect(issues).toEqual([]);
  });
});
