import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { rmBestEffort } from './rmBestEffort';
import {
  assetCardSchema,
  buildCustomTableEvalSnapshot,
  buildNativeReadContext,
  compileSettingPrefix,
  sceneNodeSchema,
  type AssetCard,
  type ChapterBrief,
  type NativeReadContext,
  type SceneGraph,
} from '@closure/shared-contracts';
import { createBriefCompilerNode } from '../src/nodes/brief-compiler-node';
import { compileWorldSimulationGate } from '../src/nodes/world-sim-precheck';
import { compileSharedStoryContext } from '../src/context/sharedStoryContext';
import type { RunSnapshot } from '../src/contracts/run';
import { resolveAssetCardForReadContext } from '../../client/shell/main/db/narrativeReadQualification';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmBestEffort(dir);
  }
});

function hashObj(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

function makeReadCtx(opts?: {
  pov?: 'author' | 'reader' | 'character';
  targetEpisodeId?: string;
}): NativeReadContext {
  const res = buildNativeReadContext({
    selection: {
      version: 1,
      hBoundary: 'target-chapter',
      pov: opts?.pov ?? 'author',
      ...(opts?.pov === 'character' ? { characterSubjectId: 'char_lin' } : {}),
      storyTime: 20,
    },
    projectPath: '/proj',
    sessionId: 'sess-p1-11',
    workId: 'w-p1-11',
    originalRequestId: 'req-p1-11',
    targetEpisodeId: opts?.targetEpisodeId ?? 'ep2',
    episodeOutlines: [
      { id: 'ep1', index: 0 },
      { id: 'ep2', index: 1 },
      { id: 'ep10', index: 2 },
    ],
    novelChapters: [
      { id: 'ch1', sort_order: 0 },
      { id: 'ch2', sort_order: 1 },
      { id: 'ch10', sort_order: 2 },
    ],
    characterCardIds: ['char_lin'],
    characterSubjects: [{ cardId: 'char_lin', subjectId: 'char_lin' }],
    storyTimeEndByEpisode: [
      { episodeId: 'ep1', storyTimeEnd: 10 },
      { episodeId: 'ep2', storyTimeEnd: 20 },
    ],
    provenance: { source: 'native-question', questionEntryId: 'q1', answerEntryId: 'a1' },
    hash: hashObj,
  });
  if (!res.ok) throw new Error(res.reason);
  return res.context;
}

function buildTestCards(): AssetCard[] {
  return [
    assetCardSchema.parse({
      id: 'char_lin',
      type: 'character',
      name: '林玄',
      summary: '外门青衫剑修',
      evolutionStages: [
        {
          stageId: 'st_inner_demon',
          label: '心魔缠身态',
          status: 'planned',
          activationCondition: 'sanity <= 20',
          fieldOverrides: { summary: '神智濒临失控的入魔剑修' },
          stageTaboos: ['严禁表现得心如止水'],
        },
        {
          stageId: 'st_future_ascend',
          label: '第十章飞升态',
          status: 'planned',
          effectiveFromChapterId: 'ep10',
          activationCondition: 'level >= 1',
          fieldOverrides: { summary: '未来剧透飞升态' },
          stageTaboos: ['未来阶段禁写'],
        },
      ],
    }),
    assetCardSchema.parse({
      id: 'rule_secret_sword',
      type: 'rule',
      name: '紫霄秘剑律',
      summary: '筑基十层方可感应的隐藏剑律',
      activationGates: [{ when: 'cultivation.level >= 10', effect: 'activate', label: '修为门槛' }],
    }),
    assetCardSchema.parse({
      id: 'rule_adult_only_gate',
      type: 'rule',
      name: '成人表触发隐律',
      summary: '受成人表门控的隐律',
      activationGates: [{ when: 'adult_secret_tbl.heat >= 1', effect: 'activate' }],
    }),
  ];
}

describe('P1-11 真实生产主链端到端反空转穿透测试', () => {
  it('① 穿透 createBriefCompilerNode().run() 与 compileWorldSimulationGate()：低数值隐藏、高数值动态激活且未来阶段恒剥离', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'closure-p1-11-brief-'));
    tempDirs.push(tmpDir);
    const cards = buildTestCards();
    const scene = sceneNodeSchema.parse({
      id: 'sc2',
      episodeId: 'ep2',
      storyTime: 20,
      presentationOrder: { chapter: 1, pos: 0 },
      title: '钟楼试剑',
      assetRefs: ['char_lin', 'rule_secret_sword'],
    });
    const sceneGraph: SceneGraph = {
      nodes: [scene],
      edges: [],
      lines: [],
      art_overrides: [],
      version: 1,
      updatedBy: 'agent',
    };
    const episodes = [
      { id: 'ep1', index: 0, title: '第一章' },
      { id: 'ep2', index: 1, title: '第二章' },
      { id: 'ep10', index: 2, title: '第十章' },
    ];
    const readContext = makeReadCtx({ pov: 'author', targetEpisodeId: 'ep2' });

    const runWithStats = async (level: number, sanity: number) => {
      const run: RunSnapshot = {
        runId: `run-${level}-${sanity}`,
        projectPath: tmpDir,
        sessionId: 'sess-p1-11',
        episodeId: 'ep2',
        status: 'running',
        steps: [],
        artifacts: {
          read_context: readContext,
          chapter_brief_input: {
            episodeId: 'ep2',
            brief: { goal: '林玄在钟楼迎敌' },
          },
          scene_graph: sceneGraph,
          asset_cards: cards,
          episode_outlines: episodes,
          content_mode: 'all_ages',
          custom_world_tables: [
            {
              tableId: 'cultivation',
              name: '修为面板',
              hud: `level=${level}, sanity=${sanity}`,
              def: {
                tableId: 'cultivation',
                name: '修为面板',
                category: 'system_panel',
                mode: 'singleton_kv',
                ownerSubjectId: 'char_lin',
                columns: [
                  { key: 'level', label: '层数', type: 'number' },
                  { key: 'sanity', label: '神智', type: 'number' },
                ],
              },
              rows: [{ rowKey: 'default', values: { level, sanity } }],
            },
            {
              tableId: 'adult_secret_tbl',
              name: '成人暗表',
              ratingScope: 'adult_only',
              hud: 'heat=99',
              def: {
                tableId: 'adult_secret_tbl',
                name: '成人暗表',
                category: 'system_panel',
                mode: 'singleton_kv',
                ratingScope: 'adult_only',
                columns: [{ key: 'heat', label: '热度', type: 'number' }],
              },
              rows: [{ rowKey: 'default', values: { heat: 99 } }],
            },
          ],
        },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      const out = await createBriefCompilerNode().run({ run, requirement: '写第二章' });
      return out.artifact as ChapterBrief;
    };

    // 低数值 (level=5, sanity=80)：隐藏法则卡与心魔阶段均不注入，成人表在全龄轨下零触发
    const briefLow = await runWithStats(5, 80);
    const lowBlob = JSON.stringify(briefLow);
    expect(lowBlob).not.toContain('紫霄秘剑律');
    expect(lowBlob).not.toContain('心魔缠身态');
    expect(lowBlob).not.toContain('严禁表现得心如止水');
    expect(lowBlob).not.toContain('成人表触发隐律');
    expect(lowBlob).not.toContain('第十章飞升态');

    // 更新数值 (level=12, sanity=15)：隐藏法则卡 + 心魔阶段 + 阶段禁写自动亮灯；未来阶段与成人表仍严防死守
    const briefHigh = await runWithStats(12, 15);
    const highBlob = JSON.stringify(briefHigh);
    expect(highBlob).toContain('紫霄秘剑律');
    expect(highBlob).toContain('心魔缠身态');
    expect(highBlob).toContain('严禁表现得心如止水');
    expect(highBlob).not.toContain('第十章飞升态');
    expect(highBlob).not.toContain('未来阶段禁写');
    expect(highBlob).not.toContain('成人表触发隐律');

    // 直接穿透 compileWorldSimulationGate：低数值抑制隐藏卡，高数值注入心魔阶段禁写
    const simLow = compileWorldSimulationGate({
      episodeId: 'ep2',
      isColdStartFirstChapter: false,
      readContext,
      sceneGraph,
      chapterScenes: [scene],
      brief: { goal: '林玄试剑' } as ChapterBrief,
      assetCards: cards,
      hasActiveAtlas: false,
      allowAdult: false,
      targetOrdinal: 1,
      worldStateSnapshot: {
        subjects: [
          { subjectId: 'char_lin', state: { hp: 80 } },
          { subjectId: 'rule_secret_sword', state: { active: true } },
        ],
      },
      customTableSnapshots: buildCustomTableEvalSnapshot([
        {
          def: { tableId: 'cultivation', ownerSubjectId: 'char_lin' },
          rows: [{ rowKey: 'default', values: { level: 5, sanity: 80 } }],
        },
      ]),
    });
    expect(simLow.worldSimulationSheet?.onStageCharacters?.join('\n') ?? '').not.toContain(
      '紫霄秘剑律',
    );
    expect(simLow.worldSimulationSheet?.promiseAndTabooLines?.join('\n') ?? '').not.toContain(
      '严禁表现得心如止水',
    );

    const simHigh = compileWorldSimulationGate({
      episodeId: 'ep2',
      isColdStartFirstChapter: false,
      readContext,
      sceneGraph,
      chapterScenes: [scene],
      brief: { goal: '林玄试剑' } as ChapterBrief,
      assetCards: cards,
      hasActiveAtlas: false,
      allowAdult: false,
      targetOrdinal: 1,
      customTableSnapshots: buildCustomTableEvalSnapshot([
        {
          def: { tableId: 'cultivation', ownerSubjectId: 'char_lin' },
          rows: [{ rowKey: 'default', values: { level: 12, sanity: 15 } }],
        },
      ]),
    });
    expect(simHigh.worldSimulationSheet?.promiseAndTabooLines?.join('\n') ?? '').toContain(
      '严禁表现得心如止水',
    );
    expect(simHigh.worldSimulationSheet?.promiseAndTabooLines?.join('\n') ?? '').not.toContain(
      '未来阶段禁写',
    );
  });

  it('② 穿透 compileSharedStoryContext（真实无 rating_scope 列 SQLite + 双轨/历史回看隔离）与 00000 零建库只读守恒', async () => {
    const projDir = mkdtempSync(path.join(os.tmpdir(), 'closure-p1-11-ctx-'));
    tempDirs.push(projDir);
    const closureDir = path.join(projDir, '.closure');
    mkdirSync(closureDir, { recursive: true });
    writeFileSync(
      path.join(projDir, 'project.yaml'),
      [
        'meta:',
        '  name: 门控实测书',
        '  content_mode: all_ages',
        'episode_outlines:',
        '  - id: ep1',
        '    index: 0',
        '    title: 第一章',
        '  - id: ep2',
        '    index: 1',
        '    title: 第二章',
        'asset_cards:',
        '  - id: char_lin',
        '    type: character',
        '    name: 林玄',
        '    summary: 外门弟子',
        '    evolutionStages:',
        '      - stageId: st_demon',
        '        label: 心魔缠身态',
        '        status: planned',
        '        activationCondition: "sanity <= 20"',
        '        stageTaboos:',
        '          - 严禁冷静',
        '  - id: card_adult_npc',
        '    type: character',
        '    name: 暗阁妖姬',
        '    tags:',
        '      - adult_only',
        '  - id: rule_secret',
        '    type: rule',
        '    name: 秘剑法则',
        '    summary: 仅高阶激活',
        '    activationGates:',
        '      - when: "cultivation.level >= 10"',
        '        effect: activate',
        '  - id: rule_adult_owner_ref',
        '    type: rule',
        '    name: 归属成人卡表门控卡',
        '    activationGates:',
        '      - when: "npc_intimate_tbl.heat >= 1"',
        '        effect: activate',
        '  - id: rule_adult_name_ref',
        '    type: rule',
        '    name: 含成人标记名表门控卡',
        '    activationGates:',
        '      - when: "r18_secret_tbl.heat >= 1"',
        '        effect: activate',
        '  - id: rule_missing_ref',
        '    type: rule',
        '    name: 缺失表门控卡',
        '    activationGates:',
        '      - when: "nonexistent_tbl.heat >= 1"',
        '        effect: activate',
      ].join('\n'),
      'utf8',
    );

    // 严格按真实生产建表 DDL（db/index.ts:1711-1730，无 rating_scope 列！）
    const dbPath = path.join(closureDir, 'project.sqlite');
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE closure_world_custom_table (
        project_id  TEXT NOT NULL,
        table_id    TEXT NOT NULL,
        schema_json TEXT NOT NULL,
        updated_at  TEXT NOT NULL,
        PRIMARY KEY (project_id, table_id)
      );
      CREATE TABLE closure_world_custom_row (
        project_id  TEXT NOT NULL,
        table_id    TEXT NOT NULL,
        row_id      TEXT NOT NULL,
        data_json   TEXT NOT NULL,
        sort_order  INTEGER NOT NULL DEFAULT 0,
        updated_at  TEXT NOT NULL,
        PRIMARY KEY (project_id, table_id, row_id)
      );
    `);
    const now = new Date().toISOString();
    const insertTbl = db.prepare(
      'INSERT INTO closure_world_custom_table (project_id, table_id, schema_json, updated_at) VALUES (?, ?, ?, ?)',
    );
    const insertRow = db.prepare(
      'INSERT INTO closure_world_custom_row (project_id, table_id, row_id, data_json, sort_order, updated_at) VALUES (?, ?, ?, ?, 0, ?)',
    );
    insertTbl.run(
      'proj-1',
      'cultivation',
      JSON.stringify({ tableId: 'cultivation', ownerSubjectId: 'char_lin', name: '修为表' }),
      now,
    );
    insertRow.run(
      'proj-1',
      'cultivation',
      'default',
      JSON.stringify({ level: 15, sanity: 12 }),
      now,
    );
    // 成人表 1：归属 adult_only 设定卡 card_adult_npc（无 rating_scope 字段）
    insertTbl.run(
      'proj-1',
      'npc_intimate_tbl',
      JSON.stringify({
        tableId: 'npc_intimate_tbl',
        ownerSubjectId: 'card_adult_npc',
        name: '好感记录',
      }),
      now,
    );
    insertRow.run('proj-1', 'npc_intimate_tbl', 'default', JSON.stringify({ heat: 100 }), now);
    // 成人表 2：表名/ID 含成人向标记（无 rating_scope 字段）
    insertTbl.run(
      'proj-1',
      'r18_secret_tbl',
      JSON.stringify({ tableId: 'r18_secret_tbl', name: 'R18限制级面板' }),
      now,
    );
    insertRow.run('proj-1', 'r18_secret_tbl', 'default', JSON.stringify({ heat: 100 }), now);
    db.close();

    const ctx = await compileSharedStoryContext({
      projectPath: projDir,
      targetEpisodeId: 'ep2',
      targetOrdinal: 1,
      activeCardIds: [
        'char_lin',
        'rule_secret',
        'rule_adult_owner_ref',
        'rule_adult_name_ref',
        'rule_missing_ref',
      ],
      scope: { allowAdult: false },
    });
    const prefixText = ctx.l0StaticBookBone.coreSettingPrefixItems
      .map((i) => `${i.label}\n${i.content}`)
      .join('\n');
    expect(prefixText).toContain('秘剑法则');
    expect(prefixText).toContain('心魔缠身态');
    expect(prefixText).not.toContain('归属成人卡表门控卡');
    expect(prefixText).not.toContain('含成人标记名表门控卡');
    expect(prefixText).not.toContain('缺失表门控卡');
    expect(ctx.l2TacticalSlice?.stageResolvedPresentCards ?? '').toContain('心魔缠身态');
    expect(ctx.l2TacticalSlice?.stageResolvedPresentCards ?? '').not.toContain(
      '归属成人卡表门控卡',
    );

    // 历史回看视界（指定 maxChapterOrdinal 且未注入 as-of-T 快照）：不得让 SQLite 最新表值倒灌激活未来阶段
    const historicalCtx = await compileSharedStoryContext({
      projectPath: projDir,
      targetEpisodeId: 'ep1',
      targetOrdinal: 0,
      activeCardIds: ['char_lin', 'rule_secret'],
      scope: { allowAdult: false, maxChapterOrdinal: 0 },
    });
    const histPrefix = historicalCtx.l0StaticBookBone.coreSettingPrefixItems
      .map((i) => `${i.label}\n${i.content}`)
      .join('\n');
    expect(histPrefix).not.toContain('心魔缠身态');

    // 上层显式注入已按 as-of-T 投影的 customTableSnapshots 时，历史视界可按该时点精确求值
    const injectedAsOfCtx = await compileSharedStoryContext({
      projectPath: projDir,
      targetEpisodeId: 'ep1',
      targetOrdinal: 0,
      activeCardIds: ['char_lin', 'rule_secret'],
      scope: { allowAdult: false, maxChapterOrdinal: 0 },
      customTableSnapshots: buildCustomTableEvalSnapshot([
        {
          def: { tableId: 'cultivation', ownerSubjectId: 'char_lin' },
          rows: [{ rowKey: 'default', values: { level: 3, sanity: 15 } }],
        },
      ]),
    });
    const injectedPrefix = injectedAsOfCtx.l0StaticBookBone.coreSettingPrefixItems
      .map((i) => `${i.label}\n${i.content}`)
      .join('\n');
    expect(injectedPrefix).toContain('心魔缠身态');
    expect(injectedPrefix).not.toContain('秘剑法则');

    // 00000 只读守恒：无 .closure/project.sqlite 的项目执行上下文编译零建库零写盘
    const sandboxDir = mkdtempSync(path.join(os.tmpdir(), 'closure-00000-sandbox-'));
    tempDirs.push(sandboxDir);
    writeFileSync(
      path.join(sandboxDir, 'project.yaml'),
      'meta:\n  name: 00000示范书\nasset_cards:\n  - id: c1\n    type: character\n    name: 示范角色\n    activationGates:\n      - when: "cultivation.level >= 10"\n',
      'utf8',
    );
    await compileSharedStoryContext({ projectPath: sandboxDir, scope: { allowAdult: false } });
    expect(existsSync(path.join(sandboxDir, '.closure', 'project.sqlite'))).toBe(false);
  }, 60_000);

  it('③ 穿透只读检索 resolveAssetCardForReadContext & WorldSim m5 自定义成人分类/归属成人卡表兜底', () => {
    const cards = buildTestCards();
    const readCtx = makeReadCtx({ pov: 'author', targetEpisodeId: 'ep2' });
    const ordMap = new Map([
      ['ch1', 0],
      ['ch2', 1],
      ['ch10', 2],
    ]);
    const lowSnaps = buildCustomTableEvalSnapshot([
      {
        def: { tableId: 'cultivation', ownerSubjectId: 'char_lin' },
        rows: [{ rowKey: 'default', values: { level: 3, sanity: 90 } }],
      },
    ]);
    const highSnaps = buildCustomTableEvalSnapshot([
      {
        def: { tableId: 'cultivation', ownerSubjectId: 'char_lin' },
        rows: [{ rowKey: 'default', values: { level: 15, sanity: 10 } }],
      },
    ]);

    expect(
      resolveAssetCardForReadContext(cards[1], readCtx, ordMap, null, {
        allowAdult: false,
        customTableSnapshots: lowSnaps,
      }),
    ).toBeNull();
    expect(
      resolveAssetCardForReadContext(cards[1], readCtx, ordMap, null, {
        allowAdult: false,
        customTableSnapshots: highSnaps,
      })?.name,
    ).toBe('紫霄秘剑律');

    const resolvedHero = resolveAssetCardForReadContext(cards[0], readCtx, ordMap, null, {
      allowAdult: false,
      customTableSnapshots: highSnaps,
    });
    expect(resolvedHero?.summary).toBe('神智濒临失控的入魔剑修');

    // 全龄轨直接传空快照对成人表门控卡与不存在表门控卡返回完全一致的 null
    const emptySnaps = buildCustomTableEvalSnapshot([]);
    const adultGatedPrefix = compileSettingPrefix(
      { asset_cards: [cards[2]] },
      { allowAdult: false, customTableSnapshots: emptySnaps },
    );
    expect(adultGatedPrefix).toEqual([]);

    // m5 回归：WorldSim 在 allowAdult=false 下结合 cardSchema 自定义成人分类与 adultSubjectIds 剥离归属成人卡的自定义表
    const customAdultSchema = {
      version: 1 as const,
      customCategories: [
        { id: 'forbidden_cat', baseType: 'character' as const, label: '私密分类', adultOnly: true },
      ],
      customFields: [],
    };
    const adultCatCard = assetCardSchema.parse({
      id: 'char_adult_cat',
      type: 'character',
      name: '暗影贵妃',
      customCategory: 'forbidden_cat',
    });
    const gatedByAdultOwner = assetCardSchema.parse({
      id: 'rule_by_adult_owner',
      type: 'rule',
      name: '归属成人分类卡表门控',
      activationGates: [{ when: 'owner_bound_tbl.score >= 1', effect: 'activate' }],
      evolutionStages: [
        {
          stageId: 'st_leak',
          label: '不应泄露态',
          status: 'planned',
          activationCondition: 'owner_bound_tbl.score >= 1',
          stageTaboos: ['严禁由成人分类表触发'],
        },
      ],
    });
    const scene = sceneNodeSchema.parse({
      id: 'sc2',
      episodeId: 'ep2',
      storyTime: 20,
      presentationOrder: { chapter: 1, pos: 0 },
      title: '试剑',
      assetRefs: ['char_adult_cat', 'rule_by_adult_owner'],
    });
    const simM5 = compileWorldSimulationGate({
      episodeId: 'ep2',
      isColdStartFirstChapter: false,
      readContext: readCtx,
      chapterScenes: [scene],
      brief: { goal: '试剑' } as ChapterBrief,
      assetCards: [adultCatCard, gatedByAdultOwner],
      hasActiveAtlas: false,
      allowAdult: false,
      cardSchema: customAdultSchema,
      targetOrdinal: 1,
      customSystemTables: [
        {
          tableId: 'owner_bound_tbl',
          name: '角色表',
          def: {
            tableId: 'owner_bound_tbl',
            schemaVersion: 1,
            name: '角色表',
            category: 'system_panel',
            mode: 'singleton_kv',
            ownerSubjectId: 'char_adult_cat',
            primaryKeyColumn: 'id',
            columns: [{ key: 'score', label: '分值', type: 'number', overflowCarry: true }],
            invariants: [],
            promptTier: 'scene_brief',
          },
          rows: [{ rowKey: 'default', values: { score: 99 } }],
        },
      ],
    });
    expect(simM5.worldSimulationSheet?.promiseAndTabooLines?.join('\n') ?? '').not.toContain(
      '严禁由成人分类表触发',
    );
  });
});
