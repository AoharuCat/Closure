import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, rmSync, mkdirSync, writeFileSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import {
  createEmptyProjectDocument,
  saveProject,
  loadProject,
  upgradeNarrativeDomainProject,
  applyFieldPatchesWithSkipped,
} from '../../main/sync';
import { quarantineProjectDir } from '@closure/storage-engine/sync/corruptRecovery';
import { projectDocumentSchema } from '@closure/shared-contracts';
import { createHash } from 'node:crypto';
import {
  onFieldEdited,
  prepareOnFieldEdited,
  prepareSceneGraphStructureEdit,
  toggleFieldLock,
} from '@closure/storage-engine/sync/fieldSyncBridge';
import {
  formatModelAdmissionErrorCode,
  isAllowedModelAdmissionReason,
  isSafeModelAdmissionErrorCode,
} from '@closure/shell-core/core/modelAdmissionCodes';

const TEST_PROJECT_DIR = path.join(process.cwd(), 'test-tmp-field-sync');

// 判腐隔离根钉进测试目录：quarantineRootDir 的 env 缺省回落真机 ~/.orison/quarantine，
// 不设则每次判腐用例都在真实 home 落 project.yaml.corrupt-* 备份（测试污染）。
process.env.ORISON_QUARANTINE_ROOT = path.join(TEST_PROJECT_DIR, 'quarantine');

describe('fieldSyncBridge', () => {
  afterEach(() => {
    if (existsSync(TEST_PROJECT_DIR)) {
      rmSync(TEST_PROJECT_DIR, { recursive: true, force: true });
    }
  });

  it('编辑 relationship_graph 后生成 sync event 并标记下游 stale', () => {
    const project = createEmptyProjectDocument('Sync Test');
    project.asset_cards = [
      {
        id: 'c1',
        type: 'character',
        name: '侦探',
        summary: '',
        tags: [],
        relationships: [],
        sourceRefs: [],
        status: 'active',
      },
    ];
    saveProject(TEST_PROJECT_DIR, project);

    const newGraph = {
      nodes: [{ id: 'n1', assetCardId: 'c1', label: '侦探', type: 'character', locked: false }],
      edges: [
        {
          id: 'e1',
          from: 'n1',
          to: 'n1',
          relationType: 'rivalry',
          strength: 5,
          polarity: 'positive',
          visibility: 'public',
          locked: false,
        },
      ],
      version: 1,
      updatedBy: 'user',
    };

    const { syncEvent, staleFields } = onFieldEdited(
      TEST_PROJECT_DIR,
      'relationship_graph',
      newGraph,
    );

    // 验证 sync event
    expect(syncEvent.id).toMatch(/^evt_/);
    expect(syncEvent.source).toBe('user');
    expect(syncEvent.field).toBe('relationship_graph');
    expect(syncEvent.fromVersion).toBe(0);
    expect(syncEvent.toVersion).toBe(1);

    // 验证下游 stale 字段
    expect(staleFields).toContain('world_setting');
    expect(staleFields).toContain('outline');
    expect(staleFields).toContain('episode_outlines');
    expect(staleFields).toContain('growth_curve');
    expect(staleFields).toContain('pacing_curve');
    expect(staleFields).toContain('emotion_curve');
  });

  it('编辑 outline 后只标记曲线和集纲为 stale', () => {
    const project = createEmptyProjectDocument('Outline Sync');
    saveProject(TEST_PROJECT_DIR, project);

    const { staleFields } = onFieldEdited(TEST_PROJECT_DIR, 'outline', {
      title: '新大纲',
      logline: '测试',
      central_conflict: '冲突',
      synopsis: '故事梗概',
      major_turning_points: [],
      ending_direction: '结局',
    });

    expect(staleFields).toContain('growth_curve');
    expect(staleFields).toContain('pacing_curve');
    expect(staleFields).toContain('emotion_curve');
    expect(staleFields).toContain('episode_outlines');
    expect(staleFields).not.toContain('outline');
    expect(staleFields).not.toContain('asset_cards');
    expect(staleFields).not.toContain('relationship_graph');
  });

  it('编辑后 field_metadata 版本递增且 stale 字段被标记', () => {
    const project = createEmptyProjectDocument('Meta Test');
    saveProject(TEST_PROJECT_DIR, project);

    onFieldEdited(TEST_PROJECT_DIR, 'asset_cards', [
      {
        id: 'c1',
        type: 'character',
        name: '测试',
        summary: '测试角色',
        tags: [],
        relationships: [],
        sourceRefs: [],
        status: 'active',
        locked: false,
      },
    ]);

    // 再次读取验证持久化
    const loaded = loadProject(TEST_PROJECT_DIR);
    expect(loaded).not.toBeNull();

    expect(loaded!.field_metadata!.asset_cards!.version).toBe(1);
    expect(loaded!.field_metadata!.asset_cards!.source).toBe('user');
    expect(loaded!.field_metadata!.asset_cards!.stale).toBe(false);

    // 下游应被标记 stale
    expect(loaded!.field_metadata!.world_setting!.stale).toBe(true);
    expect(loaded!.field_metadata!.outline!.stale).toBe(true);
    expect(loaded!.field_metadata!.episode_outlines!.stale).toBe(true);
  });

  it('编辑 promise_registry 后标记 episode_outlines 为 stale', () => {
    const project = createEmptyProjectDocument('Promise Sync');
    saveProject(TEST_PROJECT_DIR, project);

    // Story 6.5：promise_registry 替代 foreshadow_registry（creative field 改名 + 泛化）。
    // shape = { promises, beats, version, updatedBy }（promiseRegistrySchema，mirror InfoReleaseMap）。
    const newPromise = {
      promises: [{ id: 'p_001', title: '神秘钥匙', summary: '主角捡到古老钥匙——读者欠的债' }],
      beats: [],
      version: 0,
      updatedBy: 'user',
    };

    const { syncEvent, staleFields } = onFieldEdited(
      TEST_PROJECT_DIR,
      'promise_registry',
      newPromise,
    );

    expect(syncEvent.field).toBe('promise_registry');
    expect(syncEvent.toVersion).toBe(1);

    // promise_registry 下游：episode_outlines（workflow-sync 依赖图 :37）
    expect(staleFields).toContain('episode_outlines');

    // 确认持久化：promise_registry 的 key 被正确写入（FIELD_TO_KEY :15 改名后）
    const loaded = loadProject(TEST_PROJECT_DIR);
    expect(loaded!.promise_registry).toBeDefined();
    expect(loaded!.field_metadata!.promise_registry!.version).toBe(1);
    expect(loaded!.field_metadata!.episode_outlines!.stale).toBe(true);
  });

  it('编辑 asset_cards 后 promise_registry 也应标记为 stale', () => {
    const project = createEmptyProjectDocument('Asset to Promise');
    saveProject(TEST_PROJECT_DIR, project);

    const newAssets = [
      {
        id: 'c1',
        type: 'character' as const,
        name: '新角色',
        summary: '',
        tags: [],
        relationships: [],
        sourceRefs: [],
        status: 'active' as const,
        locked: false,
      },
    ];

    const { staleFields } = onFieldEdited(TEST_PROJECT_DIR, 'asset_cards', newAssets);

    // asset_cards 下游含 promise_registry（workflow-sync 依赖图 :14）
    expect(staleFields).toContain('promise_registry');
  });

  it('编辑只有 project.json 的项目时自愈创建 project.yaml（回归：Project not found）', () => {
    // 复现 bug：新建项目只写了 project.json，从无 project.yaml。
    mkdirSync(TEST_PROJECT_DIR, { recursive: true });
    writeFileSync(
      path.join(TEST_PROJECT_DIR, 'project.json'),
      JSON.stringify({
        name: '我的小说',
        type: 'script',
        coverImage: null,
        projectId: 'p1',
        logline: '一句话梗概',
        synopsis: '完整故事梗概',
        genre: '悬疑',
        theme: '救赎',
        writing_style: '冷硬',
        tone: '黑暗',
      }),
      'utf8',
    );
    expect(existsSync(path.join(TEST_PROJECT_DIR, 'project.yaml'))).toBe(false);

    // 旧逻辑会抛 "Project not found"；现在应自愈。
    const { syncEvent, staleFields } = onFieldEdited(TEST_PROJECT_DIR, 'outline', {
      central_conflict: '冲突',
      major_turning_points: [],
      ending_direction: '结局',
      constraints: [],
    });

    expect(syncEvent.field).toBe('outline');
    expect(syncEvent.toVersion).toBe(1);
    expect(staleFields).toContain('episode_outlines');

    // project.yaml 被创建，且 name/type + 全部概览 meta 字段都取自 project.json
    // （不只是 name/type——否则概览页填的元信息会漂移丢失）。
    const loaded = loadProject(TEST_PROJECT_DIR);
    expect(loaded).not.toBeNull();
    expect(loaded!.meta.name).toBe('我的小说');
    expect(loaded!.meta.type).toBe('script');
    expect(loaded!.meta.logline).toBe('一句话梗概');
    expect(loaded!.meta.synopsis).toBe('完整故事梗概');
    expect(loaded!.meta.genre).toBe('悬疑');
    expect(loaded!.meta.theme).toBe('救赎');
    expect(loaded!.meta.writing_style).toBe('冷硬');
    expect(loaded!.meta.tone).toBe('黑暗');
    expect(loaded!.outline_v2).toBeDefined();
  });

  it('编辑 locked 字段时抛出错误', () => {
    const project = createEmptyProjectDocument('Lock Test');
    saveProject(TEST_PROJECT_DIR, project);

    // 先写入一次以创建 metadata，然后手动锁定
    onFieldEdited(TEST_PROJECT_DIR, 'world_setting', {
      premise: '初始',
      era: '',
      locations: [],
      rules: [],
      power_structures: [],
      taboos: [],
      visual_language: [],
      tone_rules: [],
      open_questions: [],
    });

    // 手动锁定字段
    const loaded = loadProject(TEST_PROJECT_DIR)!;
    const locked = {
      ...loaded,
      field_metadata: {
        ...loaded.field_metadata,
        world_setting: { ...loaded.field_metadata!.world_setting!, locked: true },
      },
    };
    saveProject(TEST_PROJECT_DIR, locked);

    // 尝试编辑 locked 字段应抛出
    expect(() =>
      onFieldEdited(TEST_PROJECT_DIR, 'world_setting', {
        premise: '被锁定不应写入',
        era: '',
        locations: [],
        rules: [],
        power_structures: [],
        taboos: [],
        visual_language: [],
        tone_rules: [],
        open_questions: [],
      }),
    ).toThrow('locked');
  });

  // Story 3.1 WP5: toggleFieldLock 仅翻转 field_metadata[field].locked——不 bump
  // version、不触发下游 stale（区别于 onFieldEdited 的用户编辑路径）。
  it('toggleFieldLock 翻转 locked 且不 bump version / 不触发 stale', () => {
    // 直接装配 field_metadata（不走 onFieldEdited——它会标下游 stale，污染断言）。
    const project = createEmptyProjectDocument('Toggle Lock Test');
    const seeded = {
      ...project,
      field_metadata: {
        ...project.field_metadata,
        world_setting: {
          version: 1,
          source: 'user' as const,
          locked: false,
          dependsOn: [],
          stale: false,
        },
      },
    };
    saveProject(TEST_PROJECT_DIR, seeded);
    const before = loadProject(TEST_PROJECT_DIR)!;
    const versionBefore = before.field_metadata!.world_setting!.version;
    expect(versionBefore).toBe(1);
    expect(before.field_metadata!.world_setting!.locked).toBe(false);

    // 锁定：locked 翻 true，field_metadata version 不变，但文档级 meta.version 递增保持时钟一致
    const docVersionBefore = before.meta.version;
    toggleFieldLock(TEST_PROJECT_DIR, 'world_setting');
    const locked = loadProject(TEST_PROJECT_DIR)!;
    expect(locked.field_metadata!.world_setting!.locked).toBe(true);
    expect(locked.field_metadata!.world_setting!.version).toBe(versionBefore);
    expect(locked.meta.version).toBe(docVersionBefore + 1);

    // 下游字段不被新标 stale（onFieldEdited 会标 world_setting 编辑的下游；
    // toggleFieldLock 不应——outline/episode_outlines 仍保持 seed 时的 false）。
    expect(locked.field_metadata!.outline?.stale ?? false).toBe(false);
    expect(locked.field_metadata!.episode_outlines?.stale ?? false).toBe(false);

    // 再翻一次：解锁，field version 仍不变，meta.version 再递增
    toggleFieldLock(TEST_PROJECT_DIR, 'world_setting');
    const unlocked = loadProject(TEST_PROJECT_DIR)!;
    expect(unlocked.field_metadata!.world_setting!.locked).toBe(false);
    expect(unlocked.field_metadata!.world_setting!.version).toBe(versionBefore);
    expect(unlocked.meta.version).toBe(docVersionBefore + 2);
  });

  // Story 6.5 A1（CR-A1 critical，block AC2）：onFieldEdited options.source='agent' 让自动链段节点
  // （emergence promise-emergence-node）复用同一落盘流（version bump + markStaleFields + parse + save），
  // 区别仅 source='agent'（非 'user'）。缺省（无 options）= 用户手编流 source='user'，向后兼容。
  it('A1：options.source="agent" → field_metadata.source + syncEvent.source 均为 agent（emergence 自动落盘）', () => {
    const project = createEmptyProjectDocument('Agent Source Test');
    saveProject(TEST_PROJECT_DIR, project);

    const { syncEvent } = onFieldEdited(
      TEST_PROJECT_DIR,
      'promise_registry',
      {
        promises: [{ id: 'p1', title: 'T', summary: 'S' }],
        beats: [],
        version: 0,
        updatedBy: 'agent',
      },
      { source: 'agent', reason: 'Promise 涌现登记（emergence node 自动落盘）' },
    );

    // syncEvent source='agent'（非 'user'）+ reason 来自 options（非默认「用户编辑了 ...」）。
    expect(syncEvent.source).toBe('agent');
    expect(syncEvent.reason).toBe('Promise 涌现登记（emergence node 自动落盘）');
    expect(syncEvent.field).toBe('promise_registry');

    // field_metadata.source='agent' + version bump + 下游 stale 传播（同用户编辑流）。
    const loaded = loadProject(TEST_PROJECT_DIR)!;
    expect(loaded.field_metadata!.promise_registry!.source).toBe('agent');
    expect(loaded.field_metadata!.promise_registry!.version).toBe(1);
    expect(loaded.field_metadata!.episode_outlines?.stale).toBe(true);
    // promise_registry data 落盘正确。
    expect(loaded.promise_registry!.promises).toHaveLength(1);
    expect(loaded.promise_registry!.promises[0].id).toBe('p1');
  });

  it('A1：缺省 options → source="user"（向后兼容，用户手编流不变）', () => {
    const project = createEmptyProjectDocument('Default Source Test');
    saveProject(TEST_PROJECT_DIR, project);

    const { syncEvent } = onFieldEdited(TEST_PROJECT_DIR, 'promise_registry', {
      promises: [],
      beats: [],
      version: 0,
    });

    // 缺省 options → source='user'（向后兼容，既有用户手编流行为不变）。
    expect(syncEvent.source).toBe('user');
    expect(syncEvent.reason).toBe('用户编辑了 promise_registry');
    const loaded = loadProject(TEST_PROJECT_DIR)!;
    expect(loaded.field_metadata!.promise_registry!.source).toBe('user');
  });

  // quarantine-notify（2026-08-27）：onFieldEdited 的 loadProject 判腐隔离事实必须透出——
  // 否则隔离静默变 bootstrap 空文档落盘（本字段之外的数据全丢而用户零感知）。
  it('未恢复的隔离档拒绝编辑和后续锁切换，保留原件且不 bootstrap', () => {
    const base = createEmptyProjectDocument('Field Sync Quarantine');
    const bad = { ...base, meta: { ...base.meta, name: '' } };
    mkdirSync(TEST_PROJECT_DIR, { recursive: true });
    const original = YAML.stringify(bad);
    writeFileSync(path.join(TEST_PROJECT_DIR, 'project.yaml'), original, 'utf8');

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(() =>
        onFieldEdited(TEST_PROJECT_DIR, 'promise_registry', {
          promises: [],
          beats: [],
          version: 0,
        }),
      ).toThrow(/project-edit\/recovery-required: .*project\.yaml\.corrupt-/);
      const backupDir = quarantineProjectDir(TEST_PROJECT_DIR);
      const backup = readdirSync(backupDir).find((name) =>
        name.startsWith('project.yaml.corrupt-'),
      )!;
      expect(readFileSync(path.join(backupDir, backup), 'utf8')).toBe(original);
      expect(existsSync(path.join(TEST_PROJECT_DIR, 'project.yaml'))).toBe(false);
      expect(() => toggleFieldLock(TEST_PROJECT_DIR, 'promise_registry')).toThrow(
        'project-edit/recovery-required',
      );
      expect(() =>
        onFieldEdited(TEST_PROJECT_DIR, 'promise_registry', {
          promises: [],
          beats: [],
          version: 0,
        }),
      ).toThrow('project-edit/recovery-required');
      expect(existsSync(path.join(TEST_PROJECT_DIR, 'project.yaml'))).toBe(false);

      // Same basename under a different parent directory must NOT be blocked by the first project's quarantine record
      const siblingSameName = path.join(
        TEST_PROJECT_DIR,
        'other-parent',
        path.basename(TEST_PROJECT_DIR),
      );
      mkdirSync(siblingSameName, { recursive: true });
      const siblingEdit = onFieldEdited(siblingSameName, 'promise_registry', {
        promises: [],
        beats: [],
        version: 0,
      });
      expect(siblingEdit.syncEvent.toVersion).toBe(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('已有空 yaml 拒绝编辑，真正首次编辑的旧 meta 项目仍可创建', () => {
    mkdirSync(TEST_PROJECT_DIR, { recursive: true });
    const yamlPath = path.join(TEST_PROJECT_DIR, 'project.yaml');
    writeFileSync(yamlPath, '', 'utf8');
    expect(() => toggleFieldLock(TEST_PROJECT_DIR, 'asset_cards')).toThrow(
      'project-edit/recovery-required',
    );
    expect(readFileSync(yamlPath, 'utf8')).toBe('');

    const fresh = path.join(TEST_PROJECT_DIR, 'fresh');
    mkdirSync(fresh);
    writeFileSync(
      path.join(fresh, 'project.json'),
      JSON.stringify({ name: '新作品', type: 'novel' }),
      'utf8',
    );
    onFieldEdited(fresh, 'promise_registry', { promises: [], beats: [], version: 0 });
    expect(loadProject(fresh)?.meta.name).toBe('新作品');
  });

  it('正式升级后普通编辑与批补保存两次仍保全八类身份、作者档案和未知原值', () => {
    const types = [
      'character',
      'location',
      'prop',
      'organization',
      'rule',
      'visual_motif',
      'lore',
      'golden_finger',
    ];
    const document = {
      ...createEmptyProjectDocument('Eight synthetic cards'),
      asset_cards: types.map((type, i) => ({
        id: `card-${i}`,
        type,
        name: '同名',
        authorProfile: { domain: 'planned' },
        identity: { subjectId: `subject-${i}`, aliases: [`alias-${i}`] },
        customFields: { 原始键: { 原始值: i } },
        unknownOriginal: [false, i],
        relationships: [],
      })),
    };
    mkdirSync(TEST_PROJECT_DIR, { recursive: true });
    writeFileSync(path.join(TEST_PROJECT_DIR, 'project.yaml'), YAML.stringify(document));
    const upgraded = upgradeNarrativeDomainProject(TEST_PROJECT_DIR, () => {})!;
    const edits = upgraded.asset_cards!.map(({ id, type, name }) => ({
      id,
      type,
      name,
      summary: '第一次编辑',
    }));
    onFieldEdited(TEST_PROJECT_DIR, 'asset_cards', edits);
    const first = loadProject(TEST_PROJECT_DIR)!;
    expect(first.asset_cards).toHaveLength(8);
    for (let i = 0; i < 8; i++) {
      expect(first.asset_cards![i]).toMatchObject({
        identity: document.asset_cards[i]!.identity,
        authorProfile: { domain: 'planned' },
        legacyFields: expect.arrayContaining([{ path: '/unknownOriginal', value: [false, i] }]),
      });
    }
    applyFieldPatchesWithSkipped(TEST_PROJECT_DIR, {
      runId: 'synthetic-card-edit',
      createdAt: new Date().toISOString(),
      patches: [
        {
          field: 'asset_cards',
          action: 'set',
          fieldVersion: first.field_metadata!.asset_cards!.version + 1,
          generatedBy: 'synthetic',
          data: edits.map((card) => ({ ...card, summary: '第二次编辑' })),
        },
      ],
    });
    const reopened = loadProject(TEST_PROJECT_DIR)!;
    expect(reopened.asset_cards!.map((card) => card.summary)).toEqual(Array(8).fill('第二次编辑'));
    expect(
      reopened.asset_cards!.map((card) => [card.identity, card.authorProfile, card.legacyFields]),
    ).toEqual(
      first.asset_cards!.map((card) => [card.identity, card.authorProfile, card.legacyFields]),
    );
    const bytes = readFileSync(path.join(TEST_PROJECT_DIR, 'project.yaml'), 'utf8');
    expect(() =>
      onFieldEdited(TEST_PROJECT_DIR, 'asset_cards', [
        {
          ...reopened.asset_cards![0],
          identity: { subjectId: 'changed-subject', aliases: ['换身份'] },
        },
        ...reopened.asset_cards!.slice(1),
      ]),
    ).toThrow('card-identity-readonly');
    expect(() =>
      onFieldEdited(TEST_PROJECT_DIR, 'asset_cards', [
        {
          ...reopened.asset_cards![0],
          relationships: [{ targetId: 'card-1', relationType: '第二来源' }],
        },
        ...reopened.asset_cards!.slice(1),
      ]),
    ).toThrow();
    expect(readFileSync(path.join(TEST_PROJECT_DIR, 'project.yaml'), 'utf8')).toBe(bytes);
    onFieldEdited(TEST_PROJECT_DIR, 'asset_cards', [
      { ...reopened.asset_cards![0], identity: { aliases: ['作者新别名'] } },
      ...reopened.asset_cards!.slice(1),
    ]);
    expect(loadProject(TEST_PROJECT_DIR)!.asset_cards![0]!.identity).toEqual({
      subjectId: 'subject-0',
      aliases: ['作者新别名'],
    });
  });

  it.each(['locked', 'status'] as const)('单卡 %s 锁阻止普通保存与批补删除', (lock) => {
    const project = projectDocumentSchema.parse({
      ...createEmptyProjectDocument('Locked synthetic'),
      asset_cards: [
        {
          id: 'card',
          type: 'prop',
          name: '合成物件',
          ...(lock === 'locked' ? { locked: true } : { status: 'locked' }),
        },
      ],
    });
    saveProject(TEST_PROJECT_DIR, project);
    const original = readFileSync(path.join(TEST_PROJECT_DIR, 'project.yaml'), 'utf8');
    expect(() =>
      onFieldEdited(TEST_PROJECT_DIR, 'asset_cards', [{ id: 'card', type: 'prop', name: '改名' }]),
    ).toThrow('card-locked');
    expect(() =>
      applyFieldPatchesWithSkipped(TEST_PROJECT_DIR, {
        runId: 'synthetic',
        createdAt: new Date().toISOString(),
        patches: [
          {
            field: 'asset_cards',
            action: 'delete',
            data: null,
            fieldVersion: 1,
            generatedBy: 'synthetic',
          },
        ],
      }),
    ).toThrow('card-locked');
    expect(readFileSync(path.join(TEST_PROJECT_DIR, 'project.yaml'), 'utf8')).toBe(original);
  });

  it('迁移失败经编辑入口传播，原件重复打开不隔离也不 bootstrap', () => {
    mkdirSync(TEST_PROJECT_DIR, { recursive: true });
    const original = YAML.stringify({
      ...createEmptyProjectDocument('Unmigratable synthetic'),
      narrative_domain: { version: 999 },
      asset_cards: [{ id: 'bad', type: 'not-a-card-type' }],
    });
    writeFileSync(path.join(TEST_PROJECT_DIR, 'project.yaml'), original);
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(() => onFieldEdited(TEST_PROJECT_DIR, 'asset_cards', [])).toThrow(
        'domain-data-unreadable',
      );
      expect(() => toggleFieldLock(TEST_PROJECT_DIR, 'asset_cards')).toThrow(
        'domain-data-unreadable',
      );
      expect(readFileSync(path.join(TEST_PROJECT_DIR, 'project.yaml'), 'utf8')).toBe(original);
    }
    expect(readdirSync(TEST_PROJECT_DIR)).toEqual(['project.yaml']);
  });

  it('普通局部编辑保留省略的可选字段，显式 replaceAssetCardIds 清空省略的可选字段且维持只读/锁保护', () => {
    const project = projectDocumentSchema.parse({
      ...createEmptyProjectDocument('Partial vs Replace'),
      asset_cards: [
        {
          id: 'c1',
          type: 'location',
          name: '港湾',
          status: 'active',
          details: { body: 'keep-on-merge' },
          basics: { aliases: ['旧别名'] },
          tier: 'core',
          identity: { subjectId: 'sub-1', aliases: ['港'] },
          authorProfile: { domain: 'planned' },
        },
        {
          id: 'c2',
          type: 'character',
          name: '船长',
          status: 'active',
          details: { role: 'captain' },
          tier: 'core',
        },
      ],
    });
    saveProject(TEST_PROJECT_DIR, project);

    // Partial edit omits details/basics/tier -> all preserved.
    onFieldEdited(TEST_PROJECT_DIR, 'asset_cards', [
      { id: 'c1', type: 'location', name: '港湾（局部改名）', status: 'active' },
      { id: 'c2', type: 'character', name: '船长（局部改名）', status: 'active' },
    ]);
    const afterMerge = loadProject(TEST_PROJECT_DIR)!;
    expect(afterMerge.asset_cards![0]).toMatchObject({
      name: '港湾（局部改名）',
      details: { body: 'keep-on-merge' },
      basics: { aliases: ['旧别名'] },
      tier: 'core',
      identity: { subjectId: 'sub-1', aliases: ['港'] },
      authorProfile: { domain: 'planned' },
    });
    expect(afterMerge.asset_cards![1]).toMatchObject({
      name: '船长（局部改名）',
      details: { role: 'captain' },
      tier: 'core',
    });

    // Explicit replaceAssetCardIds clears omitted optional fields on c1 only,
    // while keeping c2's omitted optional fields and enforcing readonly identity.
    expect(() =>
      onFieldEdited(
        TEST_PROJECT_DIR,
        'asset_cards',
        [
          {
            id: 'c1',
            type: 'location',
            name: '篡改主体',
            status: 'active',
            identity: { subjectId: 'forged', aliases: [] },
          },
          { id: 'c2', type: 'character', name: '船长（局部改名）', status: 'active' },
        ],
        { replaceAssetCardIds: ['c1'] },
      ),
    ).toThrow('card-identity-readonly');

    onFieldEdited(
      TEST_PROJECT_DIR,
      'asset_cards',
      [
        { id: 'c1', type: 'location', name: '港湾（全卡替换）', status: 'active' },
        { id: 'c2', type: 'character', name: '船长（局部改名）', status: 'active' },
      ],
      { replaceAssetCardIds: ['c1'] },
    );
    const afterReplace = loadProject(TEST_PROJECT_DIR)!;
    expect(afterReplace.asset_cards![0]).toMatchObject({
      id: 'c1',
      name: '港湾（全卡替换）',
      identity: { subjectId: 'sub-1', aliases: ['港'] },
      authorProfile: { domain: 'planned' },
    });
    expect(afterReplace.asset_cards![0]).not.toHaveProperty('details');
    expect(afterReplace.asset_cards![0]).not.toHaveProperty('basics');
    expect(afterReplace.asset_cards![0]).not.toHaveProperty('tier');
    expect(afterReplace.asset_cards![1]).toMatchObject({
      id: 'c2',
      details: { role: 'captain' },
      tier: 'core',
    });
  });

  it('prepareSceneGraphStructureEdit uses monotonic version CAS across async boundaries and gracefully no-ops stale writes', async () => {
    const project = createEmptyProjectDocument('CAS Scene Graph');
    project.scene_graph = {
      nodes: [
        {
          id: 's1',
          title: 'Opening',
          summary: 'v1',
          storyTime: 1,
          presentationOrder: { chapter: 1, pos: 1 },
          role: 'normal',
          lineTags: [],
        },
      ],
      edges: [],
      lines: [],
      art_overrides: [],
      version: 1,
      updatedBy: 'user',
    };
    saveProject(TEST_PROJECT_DIR, project);

    const makeExpectedSource = () => {
      const loaded = loadProject(TEST_PROJECT_DIR)!;
      const bytes = readFileSync(path.join(TEST_PROJECT_DIR, 'project.yaml'));
      return {
        work: { namespace: 'project' as const, workId: loaded.meta.id, registryId: '12345' },
        domain: 'project-document' as const,
        sourceId: 'project.yaml',
        clock: 'project-document-version' as const,
        revision: String(loaded.meta.version),
        contentHash: createHash('sha256').update(bytes).digest('hex'),
      };
    };

    // 1. Crossing a microtask / await boundary succeeds cleanly instead of throwing scene-graph-prepared-expired
    const graph1 = structuredClone(loadProject(TEST_PROJECT_DIR)!.scene_graph!);
    graph1.nodes[0].title = 'Updated Across Microtask';
    const prepared1 = prepareSceneGraphStructureEdit(
      TEST_PROJECT_DIR,
      graph1,
      makeExpectedSource(),
      {
        source: 'user',
        reason: 'async-commit',
      },
    );
    await Promise.resolve();
    const firstCommit = prepared1.commit();
    expect(firstCommit.applied).toBe(true);
    expect(firstCommit.stale).toBe(false);
    expect(firstCommit.resyncRequired).toBe(false);
    expect(loadProject(TEST_PROJECT_DIR)!.scene_graph!.nodes[0].title).toBe(
      'Updated Across Microtask',
    );

    // 2. Re-committing an already-committed handle gracefully no-ops instead of throwing
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const repeatCommit = prepared1.commit();
      expect(repeatCommit.applied).toBe(false);
      expect(repeatCommit.stale).toBe(true);
      expect(repeatCommit.resyncRequired).toBe(true);

      // 3. Concurrent prepare superseded by a newer prepare/commit gracefully no-ops and preserves newer disk state
      const expectedBeforeRace = makeExpectedSource();
      const graphStale = structuredClone(loadProject(TEST_PROJECT_DIR)!.scene_graph!);
      graphStale.nodes[0].title = 'Stale Writer Should Not Win';
      const stalePrepared = prepareSceneGraphStructureEdit(
        TEST_PROJECT_DIR,
        graphStale,
        expectedBeforeRace,
        {
          source: 'user',
          reason: 'older-prepare',
        },
      );

      const graphFresh = structuredClone(loadProject(TEST_PROJECT_DIR)!.scene_graph!);
      graphFresh.nodes[0].title = 'Newer Writer Wins';
      const freshPrepared = prepareSceneGraphStructureEdit(
        TEST_PROJECT_DIR,
        graphFresh,
        expectedBeforeRace,
        {
          source: 'user',
          reason: 'newer-prepare',
        },
      );

      expect(freshPrepared.commit().applied).toBe(true);
      const staleOutcome = stalePrepared.commit();
      expect(staleOutcome.applied).toBe(false);
      expect(staleOutcome.stale).toBe(true);
      expect(staleOutcome.resyncRequired).toBe(true);
      expect(loadProject(TEST_PROJECT_DIR)!.scene_graph!.nodes[0].title).toBe('Newer Writer Wins');
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('prepareOnFieldEdited executes all domain/lock/schema checks before commit and leaves zero disk side effects on failure', () => {
    const project = createEmptyProjectDocument('Two-Phase Field Edit');
    project.asset_cards = [
      {
        id: 'c-legacy',
        type: 'character',
        name: '旧设定角色',
        summary: '原摘要',
        legacyFields: [{ path: '/oldOrigin', value: 'v1' }],
        tags: [],
        relationships: [],
        sourceRefs: [],
        status: 'active',
      },
    ];
    saveProject(TEST_PROJECT_DIR, project);
    const yamlPath = path.join(TEST_PROJECT_DIR, 'project.yaml');
    const beforeBytes = readFileSync(yamlPath, 'utf8');

    expect(() =>
      prepareOnFieldEdited(TEST_PROJECT_DIR, 'asset_cards', [
        {
          id: 'c-legacy',
          type: 'character',
          name: '旧设定角色',
          summary: '改摘要',
          legacyFields: [
            { path: '/oldOrigin', value: 'v1' },
            { path: '/injected', value: 'bad' },
          ],
          tags: [],
          relationships: [],
          sourceRefs: [],
          status: 'active',
        },
      ]),
    ).toThrow(/project-edit\/card-legacyFields-readonly/);
    expect(readFileSync(yamlPath, 'utf8')).toBe(beforeBytes);

    const prepared = prepareOnFieldEdited(
      TEST_PROJECT_DIR,
      'asset_cards',
      [
        {
          id: 'c-legacy',
          type: 'character',
          name: '旧设定角色',
          summary: '合法更新',
          legacyFields: [{ path: '/oldOrigin', value: 'v1' }],
          tags: [],
          relationships: [],
          sourceRefs: [],
          status: 'active',
        },
      ],
      { source: 'agent', reason: 'two-phase-test' },
    );
    expect(readFileSync(yamlPath, 'utf8')).toBe(beforeBytes);

    const committed = prepared.commit();
    expect(committed.syncEvent.field).toBe('asset_cards');
    expect(committed.syncEvent.toVersion).toBe(1);
    const reloaded = loadProject(TEST_PROJECT_DIR)!;
    expect(reloaded.asset_cards?.[0]?.summary).toBe('合法更新');
    expect(reloaded.asset_cards?.[0]?.legacyFields).toEqual([{ path: '/oldOrigin', value: 'v1' }]);
  });

  it('modelAdmissionCodes allows native-chapter-source-occurrence-unsettled (with and without run-budget prefix)', () => {
    expect(isAllowedModelAdmissionReason('native-chapter-source-occurrence-unsettled')).toBe(true);
    expect(
      isAllowedModelAdmissionReason('run-budget-native-chapter-source-occurrence-unsettled'),
    ).toBe(true);
    expect(formatModelAdmissionErrorCode('native-chapter-source-occurrence-unsettled')).toBe(
      'model-admission-denied:native-chapter-source-occurrence-unsettled',
    );
    expect(
      isSafeModelAdmissionErrorCode(
        'model-admission-denied:native-chapter-source-occurrence-unsettled',
      ),
    ).toBe(true);
  });
});
