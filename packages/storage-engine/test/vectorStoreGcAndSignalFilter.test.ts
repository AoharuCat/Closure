import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { closeAllDbs, openManagedSqliteDatabase } from '../src/db';
import { SqliteVecVectorStore } from '../src/db/sqliteVecVectorStore';
import {
  VECTOR_SHARD_FILENAME_RE,
  flushPendingVectorShardDeletes,
  getOpenVectorShardCount,
  getPendingVectorShardDeleteCount,
  removeVectorShardFiles,
  resolveSafeVectorShardPath,
  sweepOrphanVectorShards,
  vectorDigest,
  vectorTableName,
  type VectorBinding,
  type VectorPayload,
} from '../src/db/vectorStore';
import { detectAuthorCraftOpinionSignals } from '../src/runtime/hindsight/authorFeedbackAutoRetain';
import {
  isChapterAdvanceCommandClause,
  isMultiStepWorkflowChecklistMessage,
  isWorkflowOrchestrationOrWriteCommandClause,
  shouldSkipCandidateClause,
  shouldSkipWholeUserMessage,
} from '../src/runtime/hindsight/authorFeedbackSignalFilters';

let sqliteUsable = true;
try {
  const probe = openManagedSqliteDatabase(':memory:', { trackForShutdown: false });
  probe.close();
} catch {
  sqliteUsable = false;
}

const tempDirs: string[] = [];
const openedStores: SqliteVecVectorStore[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeBinding(generation: string): VectorBinding {
  return {
    work: { namespace: 'project', registryId: '00001', workId: 'work-gc' },
    lane: 'entry',
    generation,
    spaceId: 'fixed/model-a/rev1/recipe1/3d',
    dimension: 3,
  };
}

function makePayload(id: string): VectorPayload {
  return {
    entryId: `00001:${id}`,
    vectorId: `00001:${id}#body`,
    vectorKind: 'body',
    occurrenceId: `occ:${id}`,
    originKey: vectorDigest({ source: id }),
    embeddingInputHash: vectorDigest(`body:${id}`),
    sourceFingerprint: vectorDigest(`fp:${id}`),
    sourceRefs: [],
    provenance: { sourceKind: 'setting_card' },
  };
}

function listShardFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => VECTOR_SHARD_FILENAME_RE.test(name));
}

afterEach(() => {
  while (openedStores.length > 0) {
    try {
      openedStores.pop()!.close();
    } catch {
      // ignore teardown errors
    }
  }
  closeAllDbs();
  flushPendingVectorShardDeletes();
  while (tempDirs.length > 0) {
    try {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch {
      // ignore Windows transient locks
    }
  }
});

describe.skipIf(!sqliteUsable)('VectorStore shard GC & lifecycle (BUG-002)', () => {
  it('keeps vectors/ shard count bounded to 1 across 20 generation rotations', async () => {
    const dir = path.join(makeTempDir('closure-vec-gc-'), 'vectors');
    let previousBinding: VectorBinding | null = null;

    for (let i = 0; i < 20; i += 1) {
      const nextBinding = makeBinding(`gen-${i}`);
      const store = await SqliteVecVectorStore.open(dir, nextBinding, 'open-or-create');
      openedStores.push(store);
      await store.put([{ payload: makePayload(`card-${i}`), vector: [1, 0, 0] }]);

      if (previousBinding) {
        const result = SqliteVecVectorStore.retireBinding(dir, previousBinding);
        expect(result.deleted).toBe(true);
        expect(result.deferred).toBe(false);
        const oldPath = SqliteVecVectorStore.filePathFor(dir, previousBinding);
        expect(existsSync(oldPath)).toBe(false);
        expect(existsSync(`${oldPath}-wal`)).toBe(false);
        expect(existsSync(`${oldPath}-shm`)).toBe(false);
      }
      previousBinding = nextBinding;
    }

    const shards = listShardFiles(dir);
    expect(shards).toHaveLength(1);
    expect(shards[0]).toBe(`${vectorTableName(previousBinding!)}.sqlite`);
  });

  it('enforces safe shard path boundary and preserves non-shard files, rollback/, and legacy .lance', async () => {
    const root = makeTempDir('closure-vec-boundary-');
    const dir = path.join(root, 'vectors');
    mkdirSync(path.join(dir, 'rollback'), { recursive: true });
    mkdirSync(path.join(dir, 'v_0123456789abcdef01234567.lance'), { recursive: true });
    const siblingSecret = path.join(root, 'projects.db');
    const nonShardFile = path.join(dir, 'notes.txt');
    const rollbackFile = path.join(dir, 'rollback', 'gen-snap.sqlite');
    writeFileSync(siblingSecret, 'keep-me', 'utf8');
    writeFileSync(nonShardFile, 'keep-notes', 'utf8');
    writeFileSync(rollbackFile, 'keep-rollback', 'utf8');

    expect(resolveSafeVectorShardPath(dir, '../projects.db')).toBeNull();
    expect(resolveSafeVectorShardPath(dir, 'notes.txt')).toBeNull();
    expect(resolveSafeVectorShardPath(dir, 'rollback/gen-snap.sqlite')).toBeNull();
    expect(removeVectorShardFiles(dir, '../projects.db').error).toBe('unsafe-shard-path');
    expect(removeVectorShardFiles(dir, nonShardFile).error).toBe('unsafe-shard-path');

    const keptBinding = makeBinding('keep-active');
    const orphanBinding = makeBinding('orphan-dead');
    const keptStore = await SqliteVecVectorStore.open(dir, keptBinding, 'create');
    const orphanStore = await SqliteVecVectorStore.open(dir, orphanBinding, 'create');
    keptStore.close();
    orphanStore.close();

    const sweep = SqliteVecVectorStore.sweepRetiredShards(dir, [keptBinding]);
    expect(sweep.deleted).toBe(1);
    expect(sweep.kept).toBe(1);
    expect(existsSync(SqliteVecVectorStore.filePathFor(dir, keptBinding))).toBe(true);
    expect(existsSync(SqliteVecVectorStore.filePathFor(dir, orphanBinding))).toBe(false);
    expect(existsSync(siblingSecret)).toBe(true);
    expect(existsSync(nonShardFile)).toBe(true);
    expect(existsSync(rollbackFile)).toBe(true);
    expect(existsSync(path.join(dir, 'v_0123456789abcdef01234567.lance'))).toBe(true);
  });

  it('defers Windows EBUSY/EPERM unlink errors to pending queue and deletes cleanly on flush', async () => {
    const dir = path.join(makeTempDir('closure-vec-ebusy-'), 'vectors');
    const binding = makeBinding('locked-gen');
    const store = await SqliteVecVectorStore.open(dir, binding, 'create');
    await store.put([{ payload: makePayload('ebusy-card'), vector: [0, 1, 0] }]);
    store.close();
    const dbPath = SqliteVecVectorStore.filePathFor(dir, binding);

    const ebusyResult = removeVectorShardFiles(dir, dbPath, {
      unlinkFile: () => {
        const err = new Error('resource busy or locked') as NodeJS.ErrnoException;
        err.code = 'EBUSY';
        throw err;
      },
    });
    expect(ebusyResult.deferred).toBe(true);
    expect(ebusyResult.deleted).toBe(false);
    expect(existsSync(dbPath)).toBe(true);
    expect(getPendingVectorShardDeleteCount(dir)).toBe(1);

    const flushed = flushPendingVectorShardDeletes(dir);
    expect(flushed.deleted).toBe(1);
    expect(flushed.remaining).toBe(0);
    expect(existsSync(dbPath)).toBe(false);
    expect(getPendingVectorShardDeleteCount(dir)).toBe(0);
  });

  it('skips open handles during sweep and closes all tracked shards on closeAllDbs()', async () => {
    const dir = path.join(makeTempDir('closure-vec-open-'), 'vectors');
    const liveBinding = makeBinding('live-handle');
    const store = await SqliteVecVectorStore.open(dir, liveBinding, 'create');
    expect(getOpenVectorShardCount()).toBeGreaterThanOrEqual(1);

    // Even when not listed in retainedTableNames, open handles are never deleted underneath callers.
    const sweepWhileOpen = sweepOrphanVectorShards(dir, new Set());
    expect(sweepWhileOpen.skippedOpen).toBe(1);
    expect(sweepWhileOpen.deleted).toBe(0);
    expect(existsSync(SqliteVecVectorStore.filePathFor(dir, liveBinding))).toBe(true);

    closeAllDbs();
    expect(getOpenVectorShardCount()).toBe(0);
    await expect(store.count()).rejects.toThrow('vector-store/closed');

    const sweepAfterClose = sweepOrphanVectorShards(dir, new Set());
    expect(sweepAfterClose.deleted).toBe(1);
    expect(existsSync(SqliteVecVectorStore.filePathFor(dir, liveBinding))).toBe(false);
  });

  it('cancels deferred EBUSY delete on reopen and preserves retained shards across closeAllDbs + sweep', async () => {
    const dir = path.join(makeTempDir('closure-vec-reopen-race-'), 'vectors');
    const binding = makeBinding('reopen-after-ebusy');
    const dbPath = SqliteVecVectorStore.filePathFor(dir, binding);

    const first = await SqliteVecVectorStore.open(dir, binding, 'create');
    await first.put([{ payload: makePayload('v1'), vector: [1, 0, 0] }]);
    first.close();

    // Simulate transient EBUSY lock queuing this shard for deferred deletion.
    const deferred = removeVectorShardFiles(dir, dbPath, {
      unlinkFile: () => {
        const err = new Error('resource busy or locked') as NodeJS.ErrnoException;
        err.code = 'EBUSY';
        throw err;
      },
    });
    expect(deferred.deferred).toBe(true);
    expect(getPendingVectorShardDeleteCount(dir)).toBe(1);

    // Same binding is reopened and receives a new active vector -> pending delete must be cancelled.
    const reopened = await SqliteVecVectorStore.open(dir, binding, 'open-or-create');
    expect(getPendingVectorShardDeleteCount(dir)).toBe(0);
    await reopened.put([{ payload: makePayload('v2'), vector: [0, 1, 0] }]);

    // Even if a stale deferred delete is re-queued before closeAllDbs(), retainedTableNames protects it.
    const retained = new Set([vectorTableName(binding)]);
    closeAllDbs();
    const sweep = sweepOrphanVectorShards(dir, retained);
    expect(sweep.deleted).toBe(0);
    expect(sweep.kept).toBe(1);
    expect(existsSync(dbPath)).toBe(true);

    // Verify data survived intact after closeAllDbs() + sweep.
    const verify = await SqliteVecVectorStore.open(dir, binding, 'open');
    openedStores.push(verify);
    expect(await verify.count()).toBe(2);
  });
});

describe('Hindsight authorFeedbackSignalFilters workflow checklist rejection (UX-014)', () => {
  it('filters multi-step workflow orchestration and page-write commands without capturing opening_hook or prose_style', () => {
    const stepTwoCommand =
      '接下来请执行第二步：帮我把长篇大纲、分卷规划与第一卷分场细纲真正写入作品页面，顺便把前三章开篇钩子也填入大纲。';
    expect(isWorkflowOrchestrationOrWriteCommandClause(stepTwoCommand)).toBe(true);
    expect(shouldSkipWholeUserMessage(stepTwoCommand)).toBe(true);
    expect(detectAuthorCraftOpinionSignals(stepTwoCommand)).toEqual([]);

    const checklistPrompt = [
      '接下来请执行第二步：帮我完成以下筹备工作：',
      '1）把长篇大纲与分卷规划写入大纲页；',
      '2）创建主要角色的人物卡与关系网；',
      '3）补全核心设定集文档；',
      '4）规划第一卷前三章的分场细纲与开篇钩子；',
      '5）正式确立本作冷峻克制的叙事基调与写作规则。',
    ].join('\n');
    expect(isMultiStepWorkflowChecklistMessage(checklistPrompt)).toBe(true);
    expect(shouldSkipWholeUserMessage(checklistPrompt)).toBe(true);
    expect(detectAuthorCraftOpinionSignals(checklistPrompt)).toEqual([]);

    const standaloneNumberedItem = '5）正式确立本作冷峻克制的文风与叙事规则';
    expect(isWorkflowOrchestrationOrWriteCommandClause(standaloneNumberedItem)).toBe(true);
    expect(shouldSkipCandidateClause(standaloneNumberedItem)).toBe(true);
    expect(detectAuthorCraftOpinionSignals(standaloneNumberedItem)).toEqual([]);

    const inlineNumberedWorkflow =
      '请依次完成：1. 把总纲写入大纲页 2. 创建主角和反派的人物卡 3. 补全设定集并确立本作冷峻克制的基调';
    expect(isMultiStepWorkflowChecklistMessage(inlineNumberedWorkflow)).toBe(true);
    expect(detectAuthorCraftOpinionSignals(inlineNumberedWorkflow)).toEqual([]);
  });

  it('preserves genuine short craft preferences and numbered style-rule lists without false positives', () => {
    const psychSignals = detectAuthorCraftOpinionSignals('以后别用太多心理独白');
    expect(psychSignals).toHaveLength(1);
    expect(psychSignals[0]?.domain).toBe('prose_style');

    const voiceSignals = detectAuthorCraftOpinionSignals('主角说话要更克制');
    expect(voiceSignals).toHaveLength(1);
    expect(voiceSignals[0]?.domain).toBe('character_voice');

    const pacingSignals = detectAuthorCraftOpinionSignals('打斗节奏太拖沓了，要更紧凑一点');
    expect(pacingSignals).toHaveLength(1);
    expect(pacingSignals[0]?.domain).toBe('narrative_craft');

    const whiteSketchSignals = detectAuthorCraftOpinionSignals('不要写这么多紫散文，给我白描');
    expect(whiteSketchSignals).toHaveLength(1);
    expect(whiteSketchSignals[0]?.domain).toBe('prose_style');

    const genuineRuleList = [
      '以后写作规则请记住：',
      '1. 不要用太多心理独白',
      '2. 主角说话要更克制',
      '3. 少用微微、狠狠、顿时',
    ].join('\n');
    expect(isMultiStepWorkflowChecklistMessage(genuineRuleList)).toBe(false);
    const listSignals = detectAuthorCraftOpinionSignals(genuineRuleList);
    expect(listSignals.length).toBeGreaterThanOrEqual(2);
    expect(listSignals.some((s) => s.domain === 'prose_style')).toBe(true);
    expect(listSignals.some((s) => s.domain === 'character_voice')).toBe(true);
  });

  it('rejects meta-operation commands (outline, panel switch, next step, step X) including via structuredExtractor (EFF-10)', () => {
    const commands = [
      '帮我生成大纲',
      '帮我把长篇大纲',
      '帮我把长篇大纲整理一下',
      '切换面板',
      '切换到大纲面板',
      '下一步',
      '请执行第X步',
      '请执行第3步',
    ];
    for (const cmd of commands) {
      expect(shouldSkipCandidateClause(cmd), `clause should skip: ${cmd}`).toBe(true);
      expect(detectAuthorCraftOpinionSignals(cmd), `should retain nothing: ${cmd}`).toEqual([]);
    }

    const filtered = detectAuthorCraftOpinionSignals('这轮先聊聊结构方向', {
      structuredExtractor: () => [
        { content: '帮我生成大纲', domain: 'narrative_craft' },
        { content: '请执行第X步', domain: 'prose_style' },
        { content: '主角说话要更克制', domain: 'character_voice' },
      ],
    });
    expect(filtered.map((s) => s.content)).toEqual(['主角说话要更克制']);
  });

  it('skips routine chapter-advance execution prompts while preserving genuine author style preferences', () => {
    const routinePrompts = [
      '请继续推进并完成第 3 章正文（目标 2,500–3,000 字），保持前文设定、损耗刻度、人物声纹与信息差一致。完成后确认当章已保存并更新必要记录。',
      '请写第 4 章正文，保持设定与人物声纹一致。',
      '帮我继续撰写下一章，完成后保存并更新记录。',
      '保持前文设定、损耗刻度、人物声纹与信息差一致',
      'Please continue and complete chapter 3 (target 2,500 words), keeping character voice consistent.',
    ];
    for (const prompt of routinePrompts) {
      expect(detectAuthorCraftOpinionSignals(prompt), `should skip: ${prompt}`).toEqual([]);
    }
    expect(isChapterAdvanceCommandClause(routinePrompts[0]!)).toBe(true);

    const standingLecture = detectAuthorCraftOpinionSignals('以后每章不要用旁白说教');
    expect(standingLecture).toHaveLength(1);
    expect(standingLecture[0]?.domain).toBe('prose_style');

    const standingStyle = detectAuthorCraftOpinionSignals('以后保持冷硬白描风格');
    expect(standingStyle).toHaveLength(1);
    expect(standingStyle[0]?.domain).toBe('prose_style');

    const mixedTurn = detectAuthorCraftOpinionSignals(
      '请继续推进并完成第 3 章正文（目标 2,500–3,000 字）。以后每章不要用旁白说教。',
    );
    expect(mixedTurn).toHaveLength(1);
    expect(mixedTurn[0]?.content).toContain('以后每章不要用旁白说教');

    const chapterScopedRule = detectAuthorCraftOpinionSignals('仅这一章不要用心理描写');
    expect(chapterScopedRule).toHaveLength(1);
    expect(chapterScopedRule[0]?.scope).toBe('chapter');
  });
});
