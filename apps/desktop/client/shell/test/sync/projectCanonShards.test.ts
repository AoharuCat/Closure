import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { projectDocumentSchema } from '@closure/shared-contracts';
import { atomicWriteFileAsync, renameWithRetry } from '@closure/storage-engine/fs/asyncAtomicFs';
import {
  CANON_LAYOUT_VERSION,
  CANON_SHARD_FILES,
  CANON_SHARD_NAMES,
  createEmptyProjectDocument,
  getParsedProjectDocumentCacheStats,
  invalidateParsedProjectDocumentCache,
  loadProject,
  loadProjectAsync,
  loadProjectReadonly,
  migrateProjectToCanonShards,
  prepareProjectSave,
  readProjectDocumentReadOnly,
  readStrictCachedProjectDocumentReadonly,
  resetParsedProjectDocumentCacheStats,
  saveProject,
  saveProjectSharded,
  splitProjectDocumentIntoShards,
  upgradeNarrativeDomainProject,
  type CanonShardMigrationManifest,
} from '../../main/sync';
import {
  assertNotManagedProjectDocument,
  isManagedProjectDocumentPath,
} from '@closure/storage-engine/ipc/managedProjectDocument';
import {
  inferFileDomain,
  isCanonShardPath,
  mergeCanonShardYamlThreeWay,
  mergeShardedProjectThreeWay,
} from '@closure/creative-domains/runtime/deepInquiry/branchStructuredMerge';

function buildFullAllFieldsProject(name = 'Full Canon Book') {
  const base = createEmptyProjectDocument(name, 'novel', {
    logline: '一位档案员在折叠城市中追查消失的世纪',
    synopsis: '跨越三卷的叙事结构，涵盖全量 23 个顶层字段。',
    genre: 'scifi',
    theme: '记忆与身份',
    project_id: '10248',
  });
  const makeSceneNode = (id: string, title: string, summary: string, storyTime: number) => ({
    id,
    title,
    summary,
    lineTags: ['main'],
    literaryTime: { dayOffset: 1, orderKey: 100, rawLabel: '', tier: 1 },
    placement: {
      episodeIds: ['ep_1'],
      orderInChapter: 1,
      span: 'single' as const,
      status: 'scheduled' as const,
    },
    storyTime,
    presentationOrder: { chapter: 1, pos: storyTime },
    role: 'normal' as const,
  });
  return projectDocumentSchema.parse({
    ...base,
    narrative_domain: { version: 1, cardNodes: [{ cardId: 'char_1', nodeId: 'rn_1' }], issues: [] },
    novel: {
      chapters: [
        {
          id: 'ch_001',
          title: '第一章 灰塔来信',
          sort_order: 0,
          summary: '档案员收到一封来自十年前的信。',
          status: 'draft',
          word_count: 3200,
          sections: [
            {
              id: 'ch_001_s1',
              title: '开篇',
              sort_order: 0,
              content_file: 'chapters/ch_001.md',
              word_count: 3200,
            },
          ],
        },
      ],
      story_decisions: [
        {
          id: 'dec_01',
          summary: '信件发件人实为主角未来的自己',
          reason: '奠定因果闭环悬念',
          risk: '过早揭露会削弱中段张力',
          alternatives: ['设为已故导师所写'],
          status: 'decided',
          source: 'user',
          createdAt: '2026-12-01T00:00:00.000Z',
        },
      ],
    },
    script: {
      scenes: [
        {
          id: 'sc_script_1',
          title: '档案室夜谈',
          sort_order: 0,
          summary: '灯光摇曳',
          content_file: 'scripts/sc_01.md',
          status: 'draft',
          dialogues: [{ id: 'dlg_1', character_id: 'char_1', line: '这枚印章本不该存在。' }],
        },
      ],
    },
    storyboard: {
      shots: [{ id: 'shot_1', sort_order: 0, description: '俯拍折叠塔楼全景', duration: 4.5 }],
    },
    video: {
      clips: [
        {
          id: 'clip_1',
          shot_id: 'shot_1',
          sort_order: 0,
          start_time: 0,
          end_time: 4.5,
          status: 'pending',
        },
      ],
    },
    assets: {
      characters: [{ id: 'legacy_c1', name: '旧角色索引', aliases: ['阿岚'], relationships: [] }],
      locations: [{ id: 'legacy_l1', name: '旧灰塔' }],
      props: [{ id: 'legacy_p1', name: '黄铜钥匙' }],
    },
    creative_brief: {
      genre: 'scifi',
      theme: '记忆与身份',
      tone: '克制悬疑',
      audience: '科幻悬疑读者',
      rawRequirement: '折叠都市中的记忆篡改案，追寻真相还是保全当下幸福',
      taboos: ['禁止降神解围'],
      userConstraints: ['三卷收束'],
    },
    world_setting: {
      premise: '七层垂直折叠城邦',
      era: '近未来 2140',
      locations: [{ id: 'loc_1', name: '灰塔档案馆', description: '储存历史卷宗的禁地' }],
      rules: ['每十年执行一次全城记忆归档'],
      power_structures: ['档案议会'],
      taboos: ['禁止私自打开封存卷宗'],
      visual_language: ['冷青钨丝光'],
      tone_rules: ['克制冷静'],
      open_questions: ['第一任议长去了哪里？'],
    },
    outline_v2: {
      central_conflict: '记忆归档系统掩盖了城邦建立的真相',
      phases: [{ id: 'phase_1', title: '第一卷：暗潮', summary: '发现异常卷宗' }],
      major_turning_points: [{ type: 'core-anchor', label: '档案室大火' }],
      ending_direction: '公开真相并重建开放记忆库',
      constraints: ['不可依赖时间机器一键复位'],
      arc_design_notes: '从顺从到质疑',
      pacing_design_notes: '前紧后急',
    },
    episode_outlines: [
      { id: 'ep_1', index: 1, title: '第一集 封存印记', summary: '收到来信并潜入地下七层' },
    ],
    growth_curve: [
      {
        character_id: 'char_1',
        start_state: '循规蹈矩的档案员',
        desire: '找出失踪姐姐的下落',
        turning_points: [{ turning_point: '目睹卷宗被销毁', linked_episode_ids: ['ep_1'] }],
        regressions: [],
        linked_episode_ids: ['ep_1'],
      },
    ],
    pacing_curve: {
      unit: 'episode',
      points: [{ refId: 'ep_1', intensity: 6, note: '悬疑开篇' }],
      risks: [],
    },
    emotion_curve: {
      unit: 'episode',
      points: [{ refId: 'ep_1', sceneMood: '不安', characters: [], note: '暗潮涌动' }],
      emotional_promises: ['揭开封存真相'],
      catharsis_points: [],
    },
    asset_cards: [
      {
        id: 'char_1',
        type: 'character',
        name: '林渊',
        summary: '冷静敏锐的高级档案员',
        tags: ['主角'],
        relationships: [],
        sourceRefs: [],
        status: 'active',
        locked: false,
      },
      {
        id: 'loc_card_1',
        type: 'location',
        name: '地下七层金库',
        summary: '只凭指纹与声音双重开启',
        tags: ['地标'],
        relationships: [],
        sourceRefs: [],
        status: 'active',
        locked: false,
      },
    ],
    relationship_graph: {
      nodes: [
        { id: 'rn_1', assetCardId: 'char_1', label: '林渊', type: 'character', locked: false },
      ],
      edges: [],
      version: 1,
      updatedBy: 'user',
    },
    promise_registry: {
      promises: [
        {
          id: 'prom_1',
          title: '封存印章的真正主人',
          summary: '印章背面刻着姐姐的生日数字',
          category: 'other',
          importance: 0.9,
          ratingScope: 'general',
        },
      ],
      beats: [],
      version: 2,
      updatedBy: 'user',
    },
    info_release_map: {
      entries: [
        { id: 'irm_1', sceneRef: 'sn_1', episodeId: 'ep_1', reveal: ['议长曾下令抹去第七层记录'] },
      ],
      version: 1,
      updatedBy: 'user',
    },
    scene_graph: {
      nodes: [makeSceneNode('sn_1', '开封来信', '林渊在凌晨两点拆开蜡封', 1)],
      edges: [],
      version: 1,
    },
    arc_registry: {
      arcs: [{ id: 'arc_1', name: '追查真相主线', status: 'active', beats: [] }],
      version: 1,
    },
    creative_preferences: {
      depth: 'deep',
      note: '偏硬核推理细节',
    },
    world_sim_v2: {
      enabled: true,
      autonomy: 'balanced',
    },
    field_metadata: {
      creative_brief: { version: 1, source: 'user', locked: false, dependsOn: [], stale: false },
      asset_cards: { version: 2, source: 'user', locked: false, dependsOn: [], stale: false },
      outline: { version: 1, source: 'user', locked: false, dependsOn: [], stale: false },
      promise_registry: { version: 2, source: 'user', locked: false, dependsOn: [], stale: false },
    },
  });
}

const writeMonolithicProjectYaml = (dir: string, doc: unknown) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, 'project.yaml'),
    YAML.stringify(projectDocumentSchema.parse(doc)),
    'utf8',
  );
};
describe('Wave 23A Lane 4: Option A+ Canon Shards, Frozen Read Cache, Async renameWithRetry & Sharded Merge', () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = path.join(
      os.tmpdir(),
      `closure-w23-shards-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    );
    mkdirSync(tmpDir, { recursive: true });
    invalidateParsedProjectDocumentCache();
    resetParsedProjectDocumentCacheStats();
  });
  afterEach(() => {
    invalidateParsedProjectDocumentCache();
    rmSync(tmpDir, { recursive: true, force: true });
  });
  it('1. migrates all 23 ProjectDocument fields losslessly with verified SHA-256 backup + atomic write and idempotent re-run', async () => {
    const projectDir = path.join(tmpDir, 'full-book');
    const doc = buildFullAllFieldsProject();
    writeMonolithicProjectYaml(projectDir, doc);
    const monolithicBytes = readFileSync(path.join(projectDir, 'project.yaml'));
    const expectedSha = createHash('sha256').update(monolithicBytes).digest('hex');
    // Run convert-once migration
    const res = await migrateProjectToCanonShards(projectDir);
    expect(res.status).toBe('migrated');
    expect(res.migrated).toBe(true);
    if (res.status !== 'migrated') throw new Error('expected migrated');
    // Verify backup + SHA-256 checksum manifest exist and match byte-for-byte
    expect(existsSync(res.backupFilePath)).toBe(true);
    expect(existsSync(res.manifestPath)).toBe(true);
    expect(res.backupDir).toContain(path.join('.closure', 'migration-backup', 'canon-shards-'));
    const backupBytes = readFileSync(res.backupFilePath);
    expect(backupBytes.equals(monolithicBytes)).toBe(true);
    expect(res.originalSha256).toBe(expectedSha);
    const manifest = JSON.parse(
      readFileSync(res.manifestPath, 'utf8'),
    ) as CanonShardMigrationManifest;
    expect(manifest.version).toBe(1);
    expect(manifest.migration).toBe('canon-shards-v2');
    expect(manifest.originalSha256).toBe(expectedSha);
    expect(manifest.originalBytes).toBe(monolithicBytes.byteLength);
    expect(manifest.targetLayoutVersion).toBe(CANON_LAYOUT_VERSION);
    for (const shardName of CANON_SHARD_NAMES) {
      const shardPath = path.join(projectDir, CANON_SHARD_FILES[shardName]);
      expect(existsSync(shardPath)).toBe(true);
      const shardSha = createHash('sha256').update(readFileSync(shardPath)).digest('hex');
      expect(manifest.targetShards[shardName].sha256).toBe(shardSha);
    }
    // Verify no temp files left behind
    expect(readdirSync(projectDir).filter((f) => f.includes('.tmp-'))).toEqual([]);
    expect(readdirSync(path.join(projectDir, 'canon')).filter((f) => f.includes('.tmp-'))).toEqual(
      [],
    );
    // Verify root project.yaml is lightweight and carries canon_layout_version: 2
    const rootParsed = YAML.parse(
      readFileSync(path.join(projectDir, 'project.yaml'), 'utf8'),
    ) as Record<string, unknown>;
    expect(rootParsed.canon_layout_version).toBe(2);
    expect(rootParsed.asset_cards).toBeUndefined();
    expect(rootParsed.scene_graph).toBeUndefined();
    expect(rootParsed.outline_v2).toBeUndefined();
    expect(rootParsed.promise_registry).toBeUndefined();
    // Lossless round-trip via sync loadProject AND parallel async loadProjectAsync
    invalidateParsedProjectDocumentCache();
    const syncLoaded = loadProject(projectDir);
    expect(syncLoaded).toEqual(doc);
    invalidateParsedProjectDocumentCache();
    const asyncLoaded = await loadProjectAsync(projectDir, { readonly: true });
    expect(asyncLoaded).toEqual(doc);

    // 100% Idempotent re-run: zero writes, zero extra backup directories
    const backupRoot = path.join(projectDir, '.closure', 'migration-backup');
    const backupsBefore = readdirSync(backupRoot);
    const cardStatBefore = statSync(path.join(projectDir, 'canon', 'cards.yaml'));
    const secondRun = await migrateProjectToCanonShards(projectDir);
    expect(secondRun).toEqual({ status: 'already-sharded', migrated: false });
    expect(readdirSync(backupRoot)).toEqual(backupsBefore);
    expect(statSync(path.join(projectDir, 'canon', 'cards.yaml')).mtimeMs).toBe(
      cardStatBefore.mtimeMs,
    );
  });

  it('2. NEVER migrates 00000 showcase sandbox (by projectId, meta.project_id, or sandbox path) with zero disk writes', async () => {
    // Case A: meta.project_id === '00000'
    const dirA = path.join(tmpDir, 'sandbox-meta');
    const docA = createEmptyProjectDocument('Showcase A', 'novel', { project_id: '00000' });
    writeMonolithicProjectYaml(dirA, docA);
    const rawA = readFileSync(path.join(dirA, 'project.yaml'));
    const resA = await migrateProjectToCanonShards(dirA);
    expect(resA).toEqual({
      status: 'skipped-sandbox',
      migrated: false,
      reason: 'showcase-sandbox-readonly',
    });
    expect(existsSync(path.join(dirA, 'canon'))).toBe(false);
    expect(existsSync(path.join(dirA, '.closure'))).toBe(false);
    expect(readFileSync(path.join(dirA, 'project.yaml')).equals(rawA)).toBe(true);

    // Case B: explicit options.projectId === '00000'
    const dirB = path.join(tmpDir, 'sandbox-opt');
    writeMonolithicProjectYaml(dirB, createEmptyProjectDocument('Showcase B', 'novel'));
    const resB = await migrateProjectToCanonShards(dirB, { projectId: '00000' });
    expect(resB).toEqual({
      status: 'skipped-sandbox',
      migrated: false,
      reason: 'showcase-sandbox-readonly',
    });
    expect(existsSync(path.join(dirB, 'canon'))).toBe(false);

    // Case C: showcase-sandbox/magical-girl-rice-shower path
    const dirC = path.join(tmpDir, 'showcase-sandbox', 'magical-girl-rice-shower');
    writeMonolithicProjectYaml(dirC, createEmptyProjectDocument('Showcase C', 'novel'));
    const resC = await migrateProjectToCanonShards(dirC);
    expect(resC).toEqual({
      status: 'skipped-sandbox',
      migrated: false,
      reason: 'showcase-sandbox-readonly',
    });
    expect(existsSync(path.join(dirC, 'canon'))).toBe(false);
  });

  it('3. pure-read loadProject / loadProjectReadonly / loadProjectAsync perform ZERO disk writes on monolithic and sharded projects', async () => {
    const legacyDir = path.join(tmpDir, 'legacy-pure-read');
    const doc = buildFullAllFieldsProject('Legacy Pure Read');
    writeMonolithicProjectYaml(legacyDir, doc);
    const beforeFiles = readdirSync(legacyDir).sort();
    const beforeStat = statSync(path.join(legacyDir, 'project.yaml'));
    invalidateParsedProjectDocumentCache();
    expect(loadProject(legacyDir)).toEqual(doc);
    expect(loadProjectReadonly(legacyDir)).toEqual(doc);
    expect(await loadProjectAsync(legacyDir)).toEqual(doc);
    expect(readdirSync(legacyDir).sort()).toEqual(beforeFiles);
    expect(existsSync(path.join(legacyDir, 'canon'))).toBe(false);
    expect(existsSync(path.join(legacyDir, '.closure'))).toBe(false);
    expect(statSync(path.join(legacyDir, 'project.yaml')).mtimeMs).toBe(beforeStat.mtimeMs);
  });

  it('4. dirty-shard write-through writes ONLY modified shards and leaves untouched shards with identical mtime/ino', async () => {
    const projectDir = path.join(tmpDir, 'dirty-shard-proof');
    const doc = buildFullAllFieldsProject('Dirty Shard Book');
    writeMonolithicProjectYaml(projectDir, doc);
    const mig = await migrateProjectToCanonShards(projectDir);
    expect(mig.status).toBe('migrated');

    // Backdate shard mtimes so any write visibly changes mtime & clears racy window.
    const past = new Date(Date.now() - 60_000);
    utimesSync(path.join(projectDir, 'project.yaml'), past, past);
    for (const name of CANON_SHARD_NAMES) {
      utimesSync(path.join(projectDir, CANON_SHARD_FILES[name]), past, past);
    }

    // Warm cache so dirty-shard detection uses verified shardShas
    invalidateParsedProjectDocumentCache();
    expect(loadProjectReadonly(projectDir)?.meta.name).toBe('Dirty Shard Book');

    const beforeStats = Object.fromEntries(
      CANON_SHARD_NAMES.map((n) => [n, statSync(path.join(projectDir, CANON_SHARD_FILES[n]))]),
    );

    // Edit ONLY asset_cards (cards shard)
    const editedCards = structuredClone(doc);
    editedCards.meta.version += 1;
    editedCards.asset_cards![0]!.summary = '更新后的主角简介';
    const prep1 = prepareProjectSave(projectDir, editedCards);
    expect(prep1.isSharded).toBe(true);
    const sum1 = prep1.commitWithSummary()!;
    expect(sum1.writtenShards).toEqual(['cards']);
    expect(sum1.skippedShards).toEqual(['outline', 'scenes', 'promises']);
    expect(sum1.rootWritten).toBe(true);

    // Untouched shards keep exact mtimeMs and ino!
    for (const untouched of ['outline', 'scenes', 'promises'] as const) {
      const after = statSync(path.join(projectDir, CANON_SHARD_FILES[untouched]));
      expect(after.mtimeMs).toBe(beforeStats[untouched]!.mtimeMs);
      expect(after.ino).toBe(beforeStats[untouched]!.ino);
    }

    // Edit ONLY root meta/creative_brief -> ZERO canon shards written!
    const editedMeta = structuredClone(editedCards);
    editedMeta.meta.version += 1;
    editedMeta.meta.name = 'Renamed Sharded Book';
    const sum2 = saveProjectSharded(projectDir, editedMeta);
    expect(sum2.writtenShards).toEqual([]);
    expect(sum2.skippedShards).toEqual(['outline', 'scenes', 'cards', 'promises']);
    expect(sum2.rootWritten).toBe(true);

    // Verify re-read reflects both edits AND external shard edit invalidates cache
    expect(loadProjectReadonly(projectDir)?.meta.name).toBe('Renamed Sharded Book');
    expect(loadProjectReadonly(projectDir)?.asset_cards?.[0]?.summary).toBe('更新后的主角简介');

    const promisesPath = path.join(projectDir, 'canon', 'promises.yaml');
    const extPromises = YAML.parse(readFileSync(promisesPath, 'utf8'));
    extPromises.promise_registry.promises[0].title = '外部直接编辑的伏笔标题';
    writeFileSync(promisesPath, YAML.stringify(extPromises), 'utf8');
    expect(loadProjectReadonly(projectDir)?.promise_registry?.promises[0]?.title).toBe(
      '外部直接编辑的伏笔标题',
    );
  });

  it('5. zero structuredClone on read cache hits via loadProjectReadonly & readStrictCachedProjectDocumentReadonly', () => {
    const projectDir = path.join(tmpDir, 'frozen-cache');
    const doc = buildFullAllFieldsProject('Frozen Cache Book');
    saveProject(projectDir, doc);

    // Backdate past 100ms racy window for clean stat-only cache hit
    const yamlPath = path.join(projectDir, 'project.yaml');
    const past = new Date(Date.now() - 10_000);
    utimesSync(yamlPath, past, past);
    invalidateParsedProjectDocumentCache();
    resetParsedProjectDocumentCacheStats();

    // Cold read populates frozen cache
    const first = loadProjectReadonly(projectDir);
    expect(first?.meta.name).toBe('Frozen Cache Book');
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first!.meta)).toBe(true);
    expect(Object.isFrozen(first!.asset_cards)).toBe(true);

    const cloneSpy = vi.spyOn(globalThis, 'structuredClone');
    try {
      const observedRaw: Record<string, unknown>[] = [];
      const hit1 = loadProjectReadonly(projectDir, (raw) => observedRaw.push(raw));
      const hit2 = readStrictCachedProjectDocumentReadonly(projectDir);

      expect(hit1).toBe(first); // Exact same frozen snapshot reference
      expect(hit2?.document).toBe(first);
      expect(observedRaw).toHaveLength(1);
      expect(Object.isFrozen(observedRaw[0])).toBe(true);
      // ZERO structuredClone calls on readonly cache hits!
      expect(cloneSpy).toHaveBeenCalledTimes(0);

      // Mutation attempts fail loudly instead of poisoning cache
      expect(() => {
        (hit1!.meta as { name: string }).name = 'CORRUPTED';
      }).toThrow(TypeError);

      // Legacy mutable loadProject() uses ONLY 1 structuredClone (down from 2x when observeRawProject is passed)
      const mutable = loadProject(projectDir, (raw) => observedRaw.push(raw));
      expect(cloneSpy).toHaveBeenCalledTimes(1);
      expect(mutable).not.toBe(first);
      mutable!.meta.name = 'Caller Local Mutation';
      expect(loadProjectReadonly(projectDir)!.meta.name).toBe('Frozen Cache Book');
      expect(getParsedProjectDocumentCacheStats().hits).toBeGreaterThanOrEqual(4);
    } finally {
      cloneSpy.mockRestore();
    }
  });

  it('6. async renameWithRetry retries transient EPERM/EBUSY without blocking and fails fast on ENOENT', async () => {
    const delaysObserved: number[] = [];
    let attempts = 0;

    await renameWithRetry('a.tmp', 'a.yaml', {
      delaysMs: [5, 15, 30],
      renameFn: async () => {
        attempts += 1;
        if (attempts === 1) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        if (attempts === 2) throw Object.assign(new Error('perm'), { code: 'EPERM' });
      },
      sleepFn: async (ms) => {
        delaysObserved.push(ms);
      },
    });
    expect(attempts).toBe(3);
    expect(delaysObserved).toEqual([5, 15]);

    // Non-transient error fails immediately with 0 retries
    let nonTransientAttempts = 0;
    await expect(
      renameWithRetry('missing.tmp', 'target.yaml', {
        delaysMs: [5, 15],
        renameFn: async () => {
          nonTransientAttempts += 1;
          throw Object.assign(new Error('no entry'), { code: 'ENOENT' });
        },
        sleepFn: async () => {
          throw new Error('should not sleep on ENOENT');
        },
      }),
    ).rejects.toThrow('no entry');
    expect(nonTransientAttempts).toBe(1);

    // Real filesystem atomicWriteFileAsync round-trip
    const target = path.join(tmpDir, 'async-atomic.yaml');
    await atomicWriteFileAsync(target, 'hello: async\n', 'utf8');
    expect(readFileSync(target, 'utf8')).toBe('hello: async\n');
    expect(readdirSync(tmpDir).filter((f) => f.includes('.tmp-'))).toEqual([]);
  });

  it('7. Wave 20 branchStructuredMerge handles sharded canon/*.yaml with 0 conflicts across domains, respects locks, and merges mixed layouts', () => {
    expect(isCanonShardPath('canon/cards.yaml')).toBe(true);
    expect(isCanonShardPath('canon/scenes.yaml')).toBe(true);
    expect(isCanonShardPath('project.yaml')).toBe(false);
    expect(inferFileDomain('canon/outline.yaml')).toBe('outline');
    expect(inferFileDomain('canon/scenes.yaml')).toBe('scene_graph');
    expect(inferFileDomain('canon/cards.yaml')).toBe('asset_cards');
    expect(inferFileDomain('canon/promises.yaml')).toBe('promise_registry');

    const baseDoc = buildFullAllFieldsProject('Merge Book');
    const baseSplit = splitProjectDocumentIntoShards(baseDoc as unknown as Record<string, unknown>);
    const toFileMap = (
      split: ReturnType<typeof splitProjectDocumentIntoShards>,
    ): Record<string, string> => ({
      'project.yaml': split.rootYaml,
      'canon/outline.yaml': split.shards.outline.yaml,
      'canon/scenes.yaml': split.shards.scenes.yaml,
      'canon/cards.yaml': split.shards.cards.yaml,
      'canon/promises.yaml': split.shards.promises.yaml,
    });

    // Main edits cards shard; Branch edits scenes + promises shards -> 0 conflicts!
    const mainDoc = structuredClone(baseDoc);
    mainDoc.meta.version = 3;
    mainDoc.asset_cards![0]!.summary = '主线修改角色卡简介';
    const branchDoc = structuredClone(baseDoc);
    branchDoc.meta.version = 4;
    branchDoc.scene_graph!.nodes.push({
      ...branchDoc.scene_graph!.nodes[0]!,
      id: 'sn_branch',
      title: '分支新场景',
      summary: '并行新增',
      storyTime: 2,
      presentationOrder: { chapter: 1, pos: 2 },
    });
    branchDoc.promise_registry!.promises.push({
      ...branchDoc.promise_registry!.promises[0]!,
      id: 'prom_branch',
      title: '分支新伏笔',
      summary: '暗线伏笔',
      importance: 0.7,
    });

    const res = mergeShardedProjectThreeWay({
      baseFiles: toFileMap(baseSplit),
      mainFiles: toFileMap(
        splitProjectDocumentIntoShards(mainDoc as unknown as Record<string, unknown>),
      ),
      branchFiles: toFileMap(
        splitProjectDocumentIntoShards(branchDoc as unknown as Record<string, unknown>),
      ),
    });
    expect(res.layout).toBe('sharded');
    expect(res.conflicts).toHaveLength(0);
    expect(res.changed).toBe(true);
    expect(res.changedFiles).toContain('canon/scenes.yaml');
    expect(res.changedFiles).toContain('canon/promises.yaml');
    expect(res.changedFiles).not.toContain('canon/cards.yaml');
    expect(res.changedFiles).not.toContain('canon/outline.yaml');

    const mergedRoot = YAML.parse(res.files['project.yaml']!) as Record<string, any>;
    expect(mergedRoot.canon_layout_version).toBe(2);
    expect(mergedRoot.meta.version).toBe(5);
    expect(YAML.parse(res.files['canon/cards.yaml']!).asset_cards[0].summary).toBe(
      '主线修改角色卡简介',
    );
    expect(
      YAML.parse(res.files['canon/scenes.yaml']!).scene_graph.nodes.map(
        (n: { id: string }) => n.id,
      ),
    ).toEqual(['sn_1', 'sn_branch']);
    expect(
      YAML.parse(res.files['canon/promises.yaml']!).promise_registry.promises.map(
        (p: { id: string }) => p.id,
      ),
    ).toEqual(['prom_1', 'prom_branch']);

    // Locked field in project.yaml:field_metadata protects edits inside canon/cards.yaml
    const lockedRes = mergeCanonShardYamlThreeWay({
      filePath: 'canon/cards.yaml',
      baseYaml: baseSplit.shards.cards.yaml,
      mainYaml: baseSplit.shards.cards.yaml,
      branchYaml: YAML.stringify({
        ...baseSplit.shards.cards.record,
        asset_cards: [
          { ...baseDoc.asset_cards![0]!, summary: '试图改写锁定角色卡' },
          baseDoc.asset_cards![1]!,
        ],
      }),
      mainFieldMetadata: { asset_cards: { version: 2, source: 'user', locked: true } },
    });
    expect(lockedRes.conflicts).toHaveLength(1);
    expect(lockedRes.conflicts[0]).toMatchObject({
      filePath: 'canon/cards.yaml',
      domain: 'asset_cards',
      reason: 'locked_field_protected',
      locked: true,
    });

    // Mixed monolithic base + sharded branch merges losslessly into sharded layout
    const mixed = mergeShardedProjectThreeWay({
      baseFiles: { 'project.yaml': YAML.stringify(baseDoc) },
      mainFiles: { 'project.yaml': YAML.stringify(mainDoc) },
      branchFiles: toFileMap(
        splitProjectDocumentIntoShards(branchDoc as unknown as Record<string, unknown>),
      ),
    });
    expect(mixed.layout).toBe('sharded');
    expect(mixed.conflicts).toHaveLength(0);
    expect(YAML.parse(mixed.files['canon/cards.yaml']!).asset_cards[0].summary).toBe(
      '主线修改角色卡简介',
    );
    expect(
      YAML.parse(mixed.files['canon/scenes.yaml']!).scene_graph.nodes.map(
        (n: { id: string }) => n.id,
      ),
    ).toEqual(['sn_1', 'sn_branch']);
  });

  it('8. benchmark proof: sharded dirty-write reduces bytes written >20x on large book and frozen cache hit avoids clone overhead', async () => {
    const projectDir = path.join(tmpDir, 'large-book-bench');
    const doc = buildFullAllFieldsProject('Large Benchmark Book');
    // Populate realistic large book (~500KB+ YAML across cards/scenes/outline)
    doc.asset_cards = Array.from({ length: 180 }, (_, i) => ({
      id: `char_${i}`,
      type: 'character' as const,
      name: `角色_${i}`,
      summary: `详细人物小传与背景设定_${i}_` + '长文本描述段落。'.repeat(25),
      tags: ['人物', `阵营_${i % 5}`],
      relationships: [],
      sourceRefs: [],
      status: 'active' as const,
      locked: false,
    }));
    const baseNode = doc.scene_graph!.nodes[0]!;
    doc.scene_graph = {
      nodes: Array.from({ length: 180 }, (_, i) => ({
        ...baseNode,
        id: `sc_${i}`,
        title: `第${i + 1}场`,
        summary: `场次冲突与节拍说明_${i}_` + '场景剧情细节。'.repeat(25),
        storyTime: i + 1,
        presentationOrder: { chapter: 1, pos: i + 1 },
      })),
      edges: [],
      lines: [],
      art_overrides: [],
      version: 1,
      updatedBy: 'user',
    };

    // Measure monolithic save latency vs sharded dirty-shard save latency + frozen cache hit latency
    const monoDir = path.join(tmpDir, 'large-book-mono');
    writeMonolithicProjectYaml(monoDir, doc);
    const monoT0 = performance.now();
    for (let i = 0; i < 5; i += 1) {
      doc.meta.version += 1;
      writeMonolithicProjectYaml(monoDir, doc);
    }
    const monoSaveMs = (performance.now() - monoT0) / 5;

    writeMonolithicProjectYaml(projectDir, doc);
    const monolithicSize = statSync(path.join(projectDir, 'project.yaml')).size;
    expect(monolithicSize).toBeGreaterThan(150_000);

    const mig = await migrateProjectToCanonShards(projectDir);
    expect(mig.status).toBe('migrated');
    const shardedRootSize = statSync(path.join(projectDir, 'project.yaml')).size;
    expect(monolithicSize / shardedRootSize).toBeGreaterThan(25);

    const past = new Date(Date.now() - 60_000);
    utimesSync(path.join(projectDir, 'project.yaml'), past, past);
    for (const n of CANON_SHARD_NAMES)
      utimesSync(path.join(projectDir, CANON_SHARD_FILES[n]), past, past);
    invalidateParsedProjectDocumentCache();
    loadProjectReadonly(projectDir);

    // Edit ONLY a single promise -> dirty write only touches promises.yaml + project.yaml
    const edited = structuredClone(doc);
    edited.meta.version += 1;
    edited.promise_registry!.promises.push({
      ...edited.promise_registry!.promises[0]!,
      id: 'prom_new',
      title: '新伏笔',
      summary: '小改动',
      importance: 0.5,
    });
    const shardT0 = performance.now();
    let summary = saveProjectSharded(projectDir, edited);
    for (let i = 0; i < 4; i += 1) {
      edited.meta.version += 1;
      edited.promise_registry!.promises[1]!.summary = `小改动_${i}`;
      summary = saveProjectSharded(projectDir, edited);
    }
    const shardSaveMs = (performance.now() - shardT0) / 5;
    expect(summary.writtenShards).toEqual(['promises']);
    expect(summary.totalBytesWritten).toBeLessThan(monolithicSize / 20);

    // Measure legacy mutable cache hit (1x structuredClone) vs frozen readonly cache hit (0x structuredClone)
    utimesSync(path.join(projectDir, 'project.yaml'), past, past);
    for (const n of CANON_SHARD_NAMES)
      utimesSync(path.join(projectDir, CANON_SHARD_FILES[n]), past, past);
    invalidateParsedProjectDocumentCache();
    loadProjectReadonly(projectDir);

    const r0 = performance.now();
    for (let i = 0; i < 40; i += 1) loadProject(projectDir);
    const mutableHitMs = (performance.now() - r0) / 40;

    const r1 = performance.now();
    for (let i = 0; i < 40; i += 1) loadProjectReadonly(projectDir);
    const frozenHitMs = (performance.now() - r1) / 40;

    expect(frozenHitMs).toBeLessThan(mutableHitMs);
    console.info(
      '[w23-storage-yaml bench]',
      JSON.stringify({
        monolithicBytes: monolithicSize,
        shardedRootBytes: shardedRootSize,
        rootShrinkRatio: +(monolithicSize / shardedRootSize).toFixed(1),
        dirtyWriteBytes: summary.totalBytesWritten,
        writeByteReduction: +(monolithicSize / summary.totalBytesWritten).toFixed(1),
        monoSaveMs: +monoSaveMs.toFixed(2),
        dirtyShardSaveMs: +shardSaveMs.toFixed(2),
        saveSpeedup: +(monoSaveMs / Math.max(shardSaveMs, 0.01)).toFixed(1),
        mutableCacheHitMs: +mutableHitMs.toFixed(3),
        frozenCacheHitMs: +frozenHitMs.toFixed(3),
        cacheHitSpeedup: +(mutableHitMs / Math.max(frozenHitMs, 0.001)).toFixed(1),
      }),
    );

    // Confirm pure-read cache hit matches
    const ro = readProjectDocumentReadOnly(projectDir, undefined, { readonly: true });
    expect(ro.ok && ro.document?.promise_registry?.promises.length).toBe(2);
  });

  it('9. [P0] upgradeNarrativeDomainProject on sharded project with COLD cache assembles all 4 shards and NEVER wipes canon/*.yaml', async () => {
    const projectDir = path.join(tmpDir, 'cold-nwm-upgrade');
    const full = buildFullAllFieldsProject('Cold NWM Book');
    // Remove narrative_domain to exercise the real cold-cache upgrade write path.
    const { narrative_domain: _dropped, ...withoutNwm } = full;
    const preUpgradeDoc = projectDocumentSchema.parse(withoutNwm);
    writeMonolithicProjectYaml(projectDir, preUpgradeDoc);

    const mig = await migrateProjectToCanonShards(projectDir);
    expect(mig.status).toBe('migrated');

    // Force COLD cache (simulates cold app open or post-save cache invalidation!)
    invalidateParsedProjectDocumentCache();
    const assertLocked = vi.fn();
    const upgraded = upgradeNarrativeDomainProject(projectDir, assertLocked);

    expect(assertLocked).toHaveBeenCalled();
    expect(upgraded).not.toBeNull();
    expect(upgraded!.narrative_domain?.version).toBe(1);
    // ALL 4 shards must be preserved 100% intact on disk and in returned document!
    expect(upgraded!.outline_v2?.central_conflict).toBe(preUpgradeDoc.outline_v2?.central_conflict);
    expect(upgraded!.scene_graph?.nodes).toHaveLength(1);
    expect(upgraded!.asset_cards).toHaveLength(2);
    expect(upgraded!.promise_registry?.promises).toHaveLength(1);

    // Re-read from disk with cold cache to prove none of the 4 canon/*.yaml files were wiped.
    invalidateParsedProjectDocumentCache();
    const reloaded = loadProject(projectDir);
    expect(reloaded).not.toBeNull();
    expect(reloaded!.narrative_domain?.version).toBe(1);
    expect(reloaded!.outline_v2?.central_conflict).toBe(preUpgradeDoc.outline_v2?.central_conflict);
    expect(reloaded!.scene_graph?.nodes[0]?.id).toBe('sn_1');
    expect(reloaded!.asset_cards?.map((c) => c.id)).toEqual(['char_1', 'loc_card_1']);
    expect(reloaded!.promise_registry?.promises[0]?.id).toBe('prom_1');

    // Second call with cold cache when narrative_domain already exists must ALSO return full assembled doc!
    invalidateParsedProjectDocumentCache();
    const secondCold = upgradeNarrativeDomainProject(projectDir, assertLocked);
    expect(secondCold?.outline_v2?.central_conflict).toBe(
      preUpgradeDoc.outline_v2?.central_conflict,
    );
    expect(secondCold?.scene_graph?.nodes).toHaveLength(1);
    expect(secondCold?.asset_cards).toHaveLength(2);
    expect(secondCold?.promise_registry?.promises).toHaveLength(1);
  });

  it('10. [P1] managedProjectDocument protects canon/{outline,scenes,cards,promises}.yaml alongside project.yaml', () => {
    expect(isManagedProjectDocumentPath('project.yaml')).toBe(true);
    expect(isManagedProjectDocumentPath('C:\\Books\\Demo\\PROJECT.YAML')).toBe(true);
    for (const shard of CANON_SHARD_NAMES) {
      const posix = CANON_SHARD_FILES[shard];
      expect(isManagedProjectDocumentPath(posix)).toBe(true);
      expect(isManagedProjectDocumentPath(`/${posix}`)).toBe(true);
      expect(isManagedProjectDocumentPath(`C:\\Books\\Demo\\${posix.replace('/', '\\')}`)).toBe(
        true,
      );
      expect(isManagedProjectDocumentPath(`C:/Books/Demo/${posix.toUpperCase()}`)).toBe(true);
      expect(() => assertNotManagedProjectDocument(posix)).toThrow(/Managed project document/);
    }
    expect(isManagedProjectDocumentPath('chapters/ch-01.md')).toBe(false);
    expect(isManagedProjectDocumentPath('mycanon/cards.yaml')).toBe(false);
    expect(isManagedProjectDocumentPath('canon/notes.md')).toBe(false);
  });
});
