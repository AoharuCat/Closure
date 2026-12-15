import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import * as yaml from 'yaml';
import {
  WORKBENCH_SOURCE_UPDATE_STAGES,
  WORKSPACE_DIRECTORY_NAME,
  chapterStateSummarySchema,
  type Json,
} from '@closure/shared-contracts';
import { allowPath, revokePath } from '../main/ipc/pathGuard';
import { canonicalJsonHash } from '../main/runtime/storeRuntimeCore';
import { DEFAULT_NATIVE_DIALOGUE_ACTOR } from '../main/runtime/piDurable/nativeSessionPresentationWitness';
import { OPERATION_REVISION } from '../main/runtime/piDurable/nativeOperation';
import { readCurrentChapterReview } from '../main/runtime/piDurable/currentChapterReview';
import { readLatestChapterCheckpointProgressDetached } from '../main/runtime/piDurable/interruptedChapterChains';
import {
  EXTENDED_SOURCE_UPDATE_STAGES,
  SOURCE_UPDATE_STAGE_ORDER,
} from '../main/runtime/sourceUpdates/sourceUpdateProducer';
import { projectSourceUpdateLastResult } from '../main/runtime/piDurable/sourceUpdateResultProjection';
import {
  listStaleChaptersForProject,
  reviewExistingChapterForProject,
} from '../main/ipc/closureChainIpc';
import { getDb, closeDb } from '../main/db/index';
import { ensureProject } from '../main/db/projectRepository';
import { upsertChapterSummary } from '../main/db/worldStateRepository';
import {
  MENTION_SYNOPSIS_STALE_NOTE,
  upsertEpisodeMentions,
} from '../main/db/mentionLedgerRepository';
import { rmBestEffort } from './rmBestEffort';

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

function createMinimalPiDurableDb(dbPath: string): Database.Database {
  mkdirSync(join(dbPath, '..'), { recursive: true });
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS closure_pi_session_map (
      project_path TEXT NOT NULL,
      map_kind TEXT NOT NULL,
      business_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      parent_business_id TEXT,
      created_at_ms INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS closure_pi_authority (
      scope TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      actor TEXT NOT NULL,
      project_path TEXT NOT NULL,
      cancelled INTEGER NOT NULL DEFAULT 0,
      cancel_generation INTEGER NOT NULL DEFAULT 0,
      permissions_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS closure_pi_bindings (
      conversation_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      binding_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS submissions (
      id INTEGER PRIMARY KEY,
      conversation_id INTEGER NOT NULL,
      request_id TEXT NOT NULL,
      record TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS entries (
      id INTEGER PRIMARY KEY,
      conversation_id INTEGER NOT NULL,
      record TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY,
      conversation_id INTEGER NOT NULL,
      record TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS closure_pi_chapter_current (
      project_path TEXT NOT NULL,
      parent_session_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      snapshot_hash TEXT NOT NULL,
      status TEXT NOT NULL,
      claim_id TEXT
    );
    CREATE TABLE IF NOT EXISTS closure_pi_chapter_checkpoints (
      project_path TEXT NOT NULL,
      parent_session_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      snapshot_hash TEXT NOT NULL,
      snapshot_json TEXT NOT NULL,
      operation_json TEXT NOT NULL,
      binding_hash TEXT NOT NULL,
      actor TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL
    );
  `);
  return db;
}

function seedPausedDirectorCheckpoint(opts: {
  projectPath: string;
  parentSessionId: string;
  childSessionId: string;
  runId: string;
  episodeId: string;
  includeChapterInYaml: boolean;
  parentCancelled?: boolean;
  directorUnansweredDomainWait?: boolean;
  stage?: 'brief' | 'draft';
}): void {
  const {
    projectPath,
    parentSessionId,
    childSessionId,
    runId,
    episodeId,
    includeChapterInYaml,
    parentCancelled = false,
    directorUnansweredDomainWait = true,
    stage = 'brief',
  } = opts;

  mkdirSync(join(projectPath, 'chapters'), { recursive: true });
  writeFileSync(
    join(projectPath, 'project.yaml'),
    yaml.stringify({
      meta: { id: 'work-ws2', title: '测试作品' },
      episode_outlines: [{ id: episodeId, index: 1, title: '第一集' }],
      novel: {
        chapters: includeChapterInYaml
          ? [
              {
                id: 'ch-0001',
                sort_order: 0,
                title: '第一章',
                sections: [{ content_file: 'chapters/ch-0001.md' }],
              },
            ]
          : [],
      },
    }),
    'utf8',
  );

  const dbPath = join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite');
  const db = createMinimalPiDurableDb(dbPath);
  try {
    const childReqId = 'req-director-1';
    const executionKey = `chapter:${parentSessionId}`;
    const childOp = {
      projectPath,
      sessionId: childSessionId,
      originalRequestId: childReqId,
    };

    const opSnapshot = {
      version: 1,
      projectPath,
      sessionId: childSessionId,
      originalRequestId: childReqId,
      planId: 'plan-ws2-1',
      ceilingTokens: 100000,
      rootSource: 'chapter-chain',
      rootKind: 'child',
      rootRole: 'director',
      rootInvocationKey: executionKey,
      rootCallKey: `${executionKey}#1`,
      rootAttempt: 1,
      roles: {
        director: {
          modelRef: { keyId: 'k1', modelId: 'm1' },
          thinkingLevel: 'off',
          fallbacks: [],
          generation: {},
        },
      },
    };

    const childBinding = {
      conversationId: '2',
      requestId: childReqId,
      authority: {
        actor: DEFAULT_NATIVE_DIALOGUE_ACTOR,
        projectPath,
        cancelGeneration: 0,
        permissions: ['execution'],
        revisions: {
          [OPERATION_REVISION]: JSON.stringify(opSnapshot),
        },
      },
    };
    const bindingHash = canonicalJsonHash(childBinding as unknown as Json);

    const snapshot = {
      runId,
      projectPath,
      status: 'paused' as const,
      currentNodeId: stage === 'brief' ? 'brief-reviewer-node' : 'draft-writer-agent',
      completedNodes: ['director-agent', 'brief-compiler-node'],
      pendingNodes: ['draft-writer-agent', 'route-agent'],
      artifacts: {
        chapter_brief_input: { episodeId },
        chapter_brief: { goal: '推进第一集主线冲突' },
        ...(stage === 'draft' ? { 'draft.initial': { text: '第一章正文草稿内容。' } } : {}),
        native_chapter_operation: {
          source: 'chapter-chain',
          attempt: 1,
          local: true,
          operation: childOp,
          invocationKey: executionKey,
        },
        native_chain_execution: {
          version: 1,
          projectPath,
          parentSessionId,
          executionKey,
        },
      },
      review: null,
      archive: null,
      delivery: null,
      feedback: null,
    };
    const snapshotJson = JSON.stringify(snapshot);
    const snapshotHash = canonicalJsonHash(snapshot as unknown as Json);

    db.prepare(
      "INSERT INTO closure_pi_session_map(project_path,map_kind,business_id,conversation_id,parent_business_id,created_at_ms) VALUES(?,'session',?,'1',NULL,1000)",
    ).run(projectPath, parentSessionId);
    db.prepare(
      "INSERT INTO closure_pi_session_map(project_path,map_kind,business_id,conversation_id,parent_business_id,created_at_ms) VALUES(?,'child',?,'2',NULL,1001)",
    ).run(projectPath, childSessionId);

    db.prepare(
      "INSERT INTO closure_pi_authority(scope,scope_id,actor,project_path,cancelled,cancel_generation,permissions_json) VALUES('conversation','1',?,?,?,?,?)",
    ).run(
      DEFAULT_NATIVE_DIALOGUE_ACTOR,
      projectPath,
      parentCancelled ? 1 : 0,
      0,
      JSON.stringify(['execution']),
    );
    db.prepare(
      "INSERT INTO closure_pi_authority(scope,scope_id,actor,project_path,cancelled,cancel_generation,permissions_json) VALUES('conversation','2',?,?,?,?,?)",
    ).run(DEFAULT_NATIVE_DIALOGUE_ACTOR, projectPath, 0, 0, JSON.stringify(['execution']));

    db.prepare(
      'INSERT INTO closure_pi_bindings(conversation_id,request_id,binding_json) VALUES(?,?,?)',
    ).run('2', childReqId, JSON.stringify(childBinding));

    db.prepare('INSERT INTO entries(id,conversation_id,record) VALUES(?,?,?)').run(
      10,
      2,
      JSON.stringify({
        id: 10,
        conversationId: 2,
        kind: 'pi.user',
        model: [{ role: 'user', content: 'start' }],
      }),
    );
    if (directorUnansweredDomainWait) {
      db.prepare(
        'INSERT INTO submissions(id,conversation_id,request_id,record) VALUES(?,?,?,?)',
      ).run(
        20,
        2,
        childReqId,
        JSON.stringify({
          id: 20,
          conversationId: 2,
          type: 'input',
          status: 'unanswered',
          reason: 'domain-wait',
          requestId: childReqId,
          entry: 10,
        }),
      );
      db.prepare('INSERT INTO tasks(id,conversation_id,record) VALUES(?,?,?)').run(
        30,
        2,
        JSON.stringify({
          id: 30,
          conversationId: 2,
          kind: 'pi.generation',
          abortRequested: false,
          state: { status: 'terminal', outcome: { status: 'waiting' } },
        }),
      );
    } else {
      db.prepare('INSERT INTO entries(id,conversation_id,record) VALUES(?,?,?)').run(
        11,
        2,
        JSON.stringify({
          id: 11,
          conversationId: 2,
          kind: 'pi.assistant',
          byTaskId: 30,
          model: [{ role: 'assistant', content: [] }],
        }),
      );
      db.prepare(
        'INSERT INTO submissions(id,conversation_id,request_id,record) VALUES(?,?,?,?)',
      ).run(
        20,
        2,
        childReqId,
        JSON.stringify({
          id: 20,
          conversationId: 2,
          type: 'input',
          status: 'done',
          requestId: childReqId,
          entry: 10,
          answer: 11,
        }),
      );
      db.prepare('INSERT INTO tasks(id,conversation_id,record) VALUES(?,?,?)').run(
        30,
        2,
        JSON.stringify({
          id: 30,
          conversationId: 2,
          kind: 'pi.generation',
          abortRequested: false,
          state: { status: 'terminal', outcome: { status: 'completed', result: { entryId: 11 } } },
        }),
      );
    }

    db.prepare(
      'INSERT INTO closure_pi_chapter_current(project_path,parent_session_id,run_id,revision,snapshot_hash,status,claim_id) VALUES(?,?,?,?,?,?,NULL)',
    ).run(projectPath, parentSessionId, runId, 1, snapshotHash, 'paused');
    db.prepare(
      'INSERT INTO closure_pi_chapter_checkpoints(project_path,parent_session_id,run_id,revision,snapshot_hash,snapshot_json,operation_json,binding_hash,actor,created_at_ms) VALUES(?,?,?,?,?,?,?,?,?,?)',
    ).run(
      projectPath,
      parentSessionId,
      runId,
      1,
      snapshotHash,
      snapshotJson,
      JSON.stringify(childOp),
      bindingHash,
      DEFAULT_NATIVE_DIALOGUE_ACTOR,
      1700000001234,
    );
  } finally {
    db.close();
  }
}

describe('Shell WS-2 / WS-3 closure: 9-stage source updates, P2-2, P2-3, 2A stale & review', () => {
  const roots: string[] = [];
  const makeTempProject = (prefix: string) => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    roots.push(dir);
    allowPath(dir);
    return dir;
  };

  beforeAll(() => {
    getDb();
  });

  afterAll(() => {
    closeDb();
    for (const dir of roots) {
      revokePath(dir);
      rmBestEffort(dir);
    }
  });

  it('aligns SourceUpdateStage with all 9 WORKBENCH_SOURCE_UPDATE_STAGES and projects extended stage results', () => {
    expect([...SOURCE_UPDATE_STAGE_ORDER]).toEqual([...WORKBENCH_SOURCE_UPDATE_STAGES]);
    expect([...EXTENDED_SOURCE_UPDATE_STAGES]).toEqual([
      'promise',
      'arc',
      'mention',
      'story-sync',
      'atlas',
      'world-sim',
    ]);

    const work = { namespace: 'project' as const, registryId: '00001', workId: 'w-1' };
    const hash = sha256('fixture');
    const packet = {
      version: 1 as const,
      purpose: 'source-update' as const,
      actionId: 'act-9stage',
      projectPath: 'C:/fixture',
      work,
      selections: [
        {
          chapterId: 'ch-0001',
          episodeId: 'ep-1',
          episodeIndex: 0,
          sourceRefs: [
            {
              work,
              domain: 'chapter-file' as const,
              sourceId: 'ch-0001',
              clock: 'chapter-file-sha' as const,
              revision: hash,
              contentHash: hash,
              locator: { kind: 'chapter-file' as const, key: 'ch-0001' },
            },
          ],
          rawChapterSha256: hash,
          draftSha256: hash,
        },
      ],
      stages: ['summary', 'promise', 'arc', 'mention', 'story-sync', 'atlas', 'world-sim'] as Array<
        (typeof WORKBENCH_SOURCE_UPDATE_STAGES)[number]
      >,
      recipe: {
        id: 'world-extractor-v1' as const,
        parser: 'axis-extraction-v1' as const,
        sha256: hash,
      },
      steps: [],
      models: [],
      budget: null,
      sourceBasisSha256: hash,
      capturedAtMs: 1700000000000,
      unavailableStages: [],
    };
    const projected = projectSourceUpdateLastResult(packet, {
      id: 42,
      kind: 'initial',
      data: {
        state: 'completed',
        results: [
          { episodeId: 'ep-1', stage: 'promise', outcome: 'rebuilt', detail: 'promise synced' },
          {
            episodeId: 'ep-1',
            stage: 'world-sim',
            outcome: 'current-reused',
            detail: 'already current',
          },
        ],
      },
    });
    expect(projected?.stages).toEqual([
      { chapterId: 'ch-0001', stage: 'promise', outcome: 'rebuilt', detail: 'promise synced' },
      {
        chapterId: 'ch-0001',
        stage: 'world-sim',
        outcome: 'current-reused',
        detail: 'already current',
      },
    ]);
  });

  it('P2-2: allows pre-chapter brief pause without chapterId and accepts unanswered+domain-wait director root', () => {
    const project = makeTempProject('p22-prechapter-');
    seedPausedDirectorCheckpoint({
      projectPath: project,
      parentSessionId: 'parent-p22-1',
      childSessionId: 'child-dir-1',
      runId: 'run-p22-1',
      episodeId: 'ep-1',
      includeChapterInYaml: false,
      directorUnansweredDomainWait: true,
      stage: 'brief',
    });

    const result = readCurrentChapterReview({ projectPath: project, sessionId: 'parent-p22-1' });
    expect(result.unavailable).toBeNull();
    expect(result.review).not.toBeNull();
    expect(result.review?.chapterId).toBe('');
    expect(result.review?.episodeId).toBe('ep-1');
    expect(result.review?.summary).toMatchObject({ pausedStage: 'brief' });
  });

  it('P2-2: keeps draft stage strict when chapterId is missing, and marks cancelled parent as session-aborted', () => {
    const projectDraft = makeTempProject('p22-draft-missing-');
    seedPausedDirectorCheckpoint({
      projectPath: projectDraft,
      parentSessionId: 'parent-p22-2',
      childSessionId: 'child-dir-2',
      runId: 'run-p22-2',
      episodeId: 'ep-1',
      includeChapterInYaml: false,
      directorUnansweredDomainWait: true,
      stage: 'draft',
    });
    const draftRes = readCurrentChapterReview({
      projectPath: projectDraft,
      sessionId: 'parent-p22-2',
    });
    expect(draftRes.review).toBeNull();
    expect(draftRes.unavailable).toMatchObject({
      runId: 'run-p22-2',
      unavailableReason: 'checkpoint-unavailable',
    });

    const projectCancelled = makeTempProject('p22-cancelled-');
    seedPausedDirectorCheckpoint({
      projectPath: projectCancelled,
      parentSessionId: 'parent-p22-3',
      childSessionId: 'child-dir-3',
      runId: 'run-p22-3',
      episodeId: 'ep-1',
      includeChapterInYaml: true,
      parentCancelled: true,
      directorUnansweredDomainWait: true,
      stage: 'brief',
    });
    const cancelledRes = readCurrentChapterReview({
      projectPath: projectCancelled,
      sessionId: 'parent-p22-3',
    });
    expect(cancelledRes.review).toBeNull();
    expect(cancelledRes.unavailable).toMatchObject({
      runId: 'run-p22-3',
      unavailableReason: 'session-aborted',
    });
  });

  it('P2-3: readLatestChapterCheckpointProgressDetached hydrates checkpoint progress without opening native host', () => {
    const project = makeTempProject('p23-progress-');
    seedPausedDirectorCheckpoint({
      projectPath: project,
      parentSessionId: 'parent-p23-1',
      childSessionId: 'child-dir-p23',
      runId: 'run-p23-1',
      episodeId: 'ep-1',
      includeChapterInYaml: true,
      directorUnansweredDomainWait: true,
      stage: 'draft',
    });

    const progress = readLatestChapterCheckpointProgressDetached({
      projectPath: project,
      sessionId: 'parent-p23-1',
    });
    expect(progress).toEqual({
      runId: 'run-p23-1',
      status: 'paused',
      updatedAt: 1700000001234,
      completedNodes: ['director-agent', 'brief-compiler-node'],
      completedNodeCount: 2,
      totalNodeCount: 4,
      failedNodeId: 'draft-writer-agent',
      resumable: true,
      partialDraftSaved: false,
    });
  });

  it('2A: listStaleChaptersForProject returns persistent stale chapters from DB summary degradedNote & conservative mention rows', async () => {
    const project = makeTempProject('ws3-stale-');
    mkdirSync(join(project, 'chapters'), { recursive: true });
    writeFileSync(join(project, 'chapters', 'ch-0001.md'), '# 第一章\n\n手改正文内容。', 'utf8');
    writeFileSync(join(project, 'chapters', 'ch-0002.md'), '# 第二章\n\n干净正文内容。', 'utf8');
    writeFileSync(
      join(project, 'project.yaml'),
      yaml.stringify({
        meta: {
          id: 'work-stale-1',
          name: 'Stale测试',
          type: 'novel',
          version: 1,
          created_at: '2026-11-23T00:00:00Z',
          updated_at: '2026-11-23T00:00:00Z',
        },
        episode_outlines: [
          { id: 'ep-1', index: 0, title: '第一集' },
          { id: 'ep-2', index: 1, title: '第二集' },
        ],
        novel: {
          chapters: [
            {
              id: 'ch-0001',
              sort_order: 0,
              title: '第一章 风起',
              sections: [
                { id: 's1', sort_order: 0, title: '正文', content_file: 'chapters/ch-0001.md' },
              ],
            },
            {
              id: 'ch-0002',
              sort_order: 1,
              title: '第二章 云涌',
              sections: [
                { id: 's2', sort_order: 0, title: '正文', content_file: 'chapters/ch-0002.md' },
              ],
            },
          ],
        },
        storyboard: { shots: [] },
      }),
      'utf8',
    );
    const reg = ensureProject({
      name: 'Stale测试',
      type: 'novel',
      localFingerprint: project,
      path: project,
    });
    const baseSummary = (
      episodeId: string,
      episodeIndex: number,
      synopsis: string,
      degradedNote?: string,
    ) =>
      chapterStateSummarySchema.parse({
        episodeId,
        episodeIndex,
        storyTimeStart: null,
        storyTimeEnd: null,
        synopsis,
        ...(degradedNote ? { degradedNote } : {}),
      });
    upsertChapterSummary(reg.projectId, {
      episodeId: 'ep-1',
      episodeIndex: 0,
      storyTimeEnd: null,
      tokenEstimate: 120,
      truncated: false,
      patchRowidHigh: 0,
      summary: baseSummary('ep-1', 0, '第一章旧梗概', MENTION_SYNOPSIS_STALE_NOTE),
    });
    upsertChapterSummary(reg.projectId, {
      episodeId: 'ep-2',
      episodeIndex: 1,
      storyTimeEnd: null,
      tokenEstimate: 120,
      truncated: false,
      patchRowidHigh: 0,
      summary: baseSummary('ep-2', 1, '第二章新鲜梗概'),
    });
    upsertEpisodeMentions(reg.projectId, 'ep-1', [
      {
        entryId: 'char-1',
        presence: 'mentioned',
        declared: 0,
        presenceShot: 0,
        coarseHit: 1,
        planLinked: 0,
        coarseCount: 1,
        stateChanged: 0,
        source: 'conservative',
      },
    ]);

    const stale = await listStaleChaptersForProject(project);
    expect(stale).toHaveLength(1);
    expect(stale[0]).toMatchObject({
      chapterId: 'ch-0001',
      episodeId: 'ep-1',
      title: '第一章 风起',
      staleReasons: expect.arrayContaining(['summary-stale', 'mention-degraded']),
    });
    expect(stale[0]!.updatedAt).toBeGreaterThan(0);
  });

  it('WS-4: reviewExistingChapterForProject runs read-only Lint + compliance redline check without mutating disk', async () => {
    const project = makeTempProject('ws4-review-');
    mkdirSync(join(project, 'chapters'), { recursive: true });
    const chapterFile = join(project, 'chapters', 'ch-0001.md');
    const originalContent = '# 第一章\n\n他站在雨夜的廊下，深深吸了一口气，转身望向远处的灯火。';
    writeFileSync(chapterFile, originalContent, 'utf8');
    writeFileSync(
      join(project, 'project.yaml'),
      yaml.stringify({
        meta: {
          id: 'work-review-1',
          name: '独立重审测试',
          type: 'novel',
          version: 1,
          created_at: '2026-11-23T00:00:00Z',
          updated_at: '2026-11-23T00:00:00Z',
        },
        episode_outlines: [{ id: 'ep-1', index: 0, title: '第一集' }],
        novel: {
          chapters: [
            {
              id: 'ch-0001',
              sort_order: 0,
              title: '第一章 雨夜',
              sections: [
                { id: 's1', sort_order: 0, title: '正文', content_file: 'chapters/ch-0001.md' },
              ],
            },
          ],
        },
        storyboard: { shots: [] },
      }),
      'utf8',
    );

    const reviewed = await reviewExistingChapterForProject({
      projectPath: project,
      chapterId: 'ch-0001',
    });
    expect(reviewed.ok).toBe(true);
    expect(reviewed.chapterId).toBe('ch-0001');
    expect(reviewed.episodeId).toBe('ep-1');
    expect(reviewed.lintSummary).toBeDefined();
    expect(reviewed.output).toContain('章节独立重审报告');
    // Strictly read-only: disk file untouched
    expect(existsSync(chapterFile)).toBe(true);
    expect(readFileSync(chapterFile, 'utf8')).toBe(originalContent);
  });

  it('verifies toolExecution registers sync_chapter_state, review_existing_chapter and relationship_graph_apply', () => {
    const src = readFileSync(join(__dirname, '../main/ipc/toolExecution.ts'), 'utf8');
    expect(src).toContain("register('sync_chapter_state'");
    expect(src).toContain("register('review_existing_chapter'");
    expect(src).toContain("register('relationship_graph_apply', relationshipGraphApplyHandler)");
    expect(src).toContain("'sync_chapter_state'");
    expect(src).toContain("'relationship_graph_apply'");
    expect(src).toContain("'review_existing_chapter'");
  });

  it('verifies projectFileIpc delegates to emitChapterDiskWrittenEffects (which calls reportChapterFileWritten + markImportedChapterStaleNoLlm + scheduleBestEffortSdkNwmPostWriteRefresh)', () => {
    const src = readFileSync(join(__dirname, '../main/ipc/projectFileIpc.ts'), 'utf8');
    expect(src).toContain('emitChapterDiskWrittenEffects');
    expect(src).toContain('scheduleBestEffortSdkNwmPostWriteRefresh');
    const kernelSrc = readFileSync(join(__dirname, '../main/fs/chapterCommitKernel.ts'), 'utf8');
    expect(kernelSrc).toContain('reportChapterFileWritten');
    expect(kernelSrc).toContain('markImportedChapterStaleNoLlm');
    expect(kernelSrc).toContain('scheduleBestEffortSdkNwmPostWriteRefresh');
  });
});
