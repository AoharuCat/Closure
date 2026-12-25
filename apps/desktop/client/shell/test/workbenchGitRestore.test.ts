// Implementation integration: genuine retained-profile Git/SQLite effects. Historical success-only assertions are preserved in the task packet.
import fs from 'node:fs';
import path from 'node:path';
import git from 'isomorphic-git';
import Database from 'better-sqlite3';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { createModels } from '@earendil-works/pi-ai';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { IpcMainInvokeEvent } from 'electron';
import type { GitRestoreResult } from '../../../../../packages/shared-contracts/src/contracts/git-restore';
const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
}));
vi.mock('electron', () => ({
  ipcMain: {
    handle: (name: string, fn: (...args: unknown[]) => Promise<unknown>) =>
      mocks.handlers.set(name, fn),
  },
  BrowserWindow: { getAllWindows: () => [] },
  app: { getPath: () => process.env.USERPROFILE, isPackaged: false },
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: () => {
    throw new Error('provider forbidden');
  },
}));
import {
  registerGitIpc,
  setRestoreSourceReconciler,
  setRestoreProjectRunChecker,
  createNode,
} from '../main/ipc/gitIpc';
import { createGitRestoreCoordinator } from '../main/ipc/gitRestoreCoordinator';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import { getDb, closeDb } from '@closure/storage-engine/db';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import {
  reconcileProjectSources,
  captureWorkSourceManifest,
  observeSourceLive,
  validateExpectedSources,
} from '../main/fs/sourceObserver';
import * as restoreProtection from '@closure/storage-engine/fs/restoreProtection';
import {
  publishWorldGeneration,
  readChapterSummaryGeneration,
} from '../main/db/worldStateRepository';
import {
  materializeChapterSummaryCore,
  waitForSummaryIndexQueue,
} from '../main/db/worldStateMaterialize';
import { recordEpisodeMentionsCore } from '../main/db/mentionLedgerMaterialize';
import { isProjectLockHeld, withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { openClosurePiDurableRuntime } from '@closure/pi-runtime-host/runtime/piDurable/factory';
import { WorkbenchDraftStore } from '../main/runtime/piDurable/workbenchDrafts';
import {
  recordWorkbenchQuestion,
  recordWorkbenchAnswer,
  WORKBENCH_QUESTION_KIND,
  WORKBENCH_ANSWER_KIND,
} from '@closure/pi-runtime-host/runtime/piDurable/workbenchAuthority';
import { readNativeRestoreCheckpoint } from '@closure/pi-runtime-host/runtime/piDurable/nativeRestoreReceipt';
import type { NativeRestoreWriteOwner } from '@closure/pi-runtime-host/runtime/piDurable/nativeRestoreAuthorWrite';

const TEMP_ROOT = fs.realpathSync.native(path.resolve(process.env.TEMP!));
function assertFixture(dir: string): void {
  const temp = TEMP_ROOT;
  const resolved = path.resolve(dir),
    relative = path.relative(temp, resolved);
  if (
    !relative ||
    relative.startsWith('..') ||
    path.isAbsolute(relative) ||
    fs.realpathSync.native(resolved) !== resolved
  )
    throw new Error('Git fixture escaped owned retained TEMP');
}
const frame = {};
const event = {
  senderFrame: frame,
  sender: { id: 51, mainFrame: frame, isDestroyed: () => false },
} as unknown as IpcMainInvokeEvent;
function sealFixtureResources(owner: NativeRestoreWriteOwner): void {
  // The coordinator fixture isolates resource ports; D2 owns real queue/sink proofs. The project FIFO/native store/Git/archives/observer below are real.
  for (const kind of ['agent', 'native', 'materials', 'backup', 'transcripts', 'watchers'] as const)
    owner.attach(kind, { assertSealed() {}, async drain() {}, release() {} });
}
const execute = createGitRestoreCoordinator({ sealResources: sealFixtureResources });
async function assembleRealRestore() {
  const { sealAgentRunsForRestore } = await import('../main/ipc/agentIpc/runLeaseRegistry');
  const { sealNativeDialogueForRestore } = await import(
    '../main/runtime/piDurable/dialogueHostRegistry'
  );
  const { sealBackupSchedulerForRestore } = await import('../main/ipc/backupScheduler');
  const { sealMaterialResourcesForRestore } = await import('../main/db/materialIndexer');
  const { sealProjectWatchersForRestore, sealProjectTranscriptsForRestore } = await import(
    '../main/runtime/restoreResourceHolds'
  );
  const assembled = createGitRestoreCoordinator({
    sealResources(owner) {
      sealAgentRunsForRestore(owner);
      sealNativeDialogueForRestore(owner);
      sealBackupSchedulerForRestore(owner);
      sealProjectWatchersForRestore(owner);
      sealMaterialResourcesForRestore(owner);
      sealProjectTranscriptsForRestore(owner);
    },
  });
  registerGitIpc(
    (_event, project) => ({ projectPath: String(project), assertCurrent() {} }),
    assembled,
  );
}

const run = async (root: string, selected: string, actionId: string) => {
  const result = (await mocks.handlers.get('git:restore-version')!(event, {
    projectPath: root,
    targetOid: selected,
    actionId,
  })) as GitRestoreResult;
  fs.writeFileSync(
    path.join(process.env.TEMP!, `result-${actionId}.json`),
    JSON.stringify(result, null, 2),
  );
  return result;
};
async function fixture(withLaterChapter = true) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(TEMP_ROOT, 'restore-git-')));
  assertFixture(root);
  allowPath(root);
  const doc = createEmptyProjectDocument('Restore', 'novel');
  saveProject(root, doc);
  const registration = ensureProject({
    name: 'Restore',
    type: 'novel',
    localFingerprint: path.resolve(root),
    path: root,
  });
  fs.mkdirSync(path.join(root, 'chapters'));
  fs.writeFileSync(path.join(root, 'chapters/001.md'), 'old body\n');
  fs.mkdirSync(path.join(root, '.closure'));
  fs.writeFileSync(path.join(root, '.closure/.gitignore'), '*\n');
  assertFixture(root);
  await git.init({ fs, dir: root, defaultBranch: 'main' });
  const selected = (await createNode(root, 'selected old source')).oid;
  fs.writeFileSync(path.join(root, 'chapters/001.md'), 'current dirty body\n');
  if (withLaterChapter) fs.writeFileSync(path.join(root, 'chapters/002.md'), 'later source\n');
  fs.mkdirSync(path.join(root, '.closure/sessions'));
  fs.writeFileSync(path.join(root, '.closure/sessions/raw.jsonl'), 'raw current transcript\n');
  const nativeFile = path.join(root, '.closure/runtime/pi-durable.sqlite');
  fs.mkdirSync(path.dirname(nativeFile), { recursive: true });
  const runtime = await openClosurePiDurableRuntime({
    dbPath: nativeFile,
    openMode: 'create',
    ownerId: `desktop-main:${root}`,
    actor: 'fixture-author',
    projectPath: root,
    models: createModels(),
  });
  let conversationId: string;
  try {
    const conversation = await runtime.harness.createConversation(
      { ownership: { kind: 'ownerless' } },
      BACKGROUND_CONTEXT,
    );
    conversationId = String(conversation.id);
    runtime.authority.setAuthority({
      scope: 'conversation',
      scopeId: conversationId,
      actor: 'fixture-author',
      projectPath: root,
      permissions: ['execution'],
    });
    const nativeOwner = { workId: doc.meta.id, sessionId: 'author-session', conversationId };
    const scope = {
      taskId: 'old-task',
      goal: 'change owned chapter',
      targets: [{ domain: 'chapter' as const, id: '001' }],
      toolIds: ['chapter_write'],
      termination: { kind: 'continuing' as const, condition: 'finish owned chapter' },
    };
    const q = await conversation.submit(
      {
        type: 'write',
        requestId: 'old-author-question',
        entry: {
          kind: WORKBENCH_QUESTION_KIND,
          data: { ...nativeOwner, requestId: 'q', text: 'Allow this exact chapter task?', scope },
        },
      },
      BACKGROUND_CONTEXT,
    );
    const qstatus = await q.status(BACKGROUND_CONTEXT);
    await runtime.adapter.transactionSyncQueued((tx) =>
      recordWorkbenchQuestion(tx, runtime.authority, nativeOwner, {
        id: 'q',
        text: 'Allow this exact chapter task?',
        scope,
        entryId: String(qstatus.entry),
        expectedRevision: 0,
      }),
    );
    const a = await conversation.submit(
      {
        type: 'write',
        requestId: 'old-author-answer',
        entry: {
          kind: WORKBENCH_ANSWER_KIND,
          data: {
            ...nativeOwner,
            requestId: 'a',
            questionId: 'q',
            text: 'Yes, this exact task.',
            allow: true,
            scope,
          },
        },
      },
      BACKGROUND_CONTEXT,
    );
    const astatus = await a.status(BACKGROUND_CONTEXT);
    await runtime.adapter.transactionSyncQueued((tx) =>
      recordWorkbenchAnswer(
        tx,
        runtime.authority,
        nativeOwner,
        {
          id: 'a',
          questionId: 'q',
          text: 'Yes, this exact task.',
          allow: true,
          scope,
          entryId: String(astatus.entry),
          expectedRevision: 1,
        },
        1,
      ),
    );
    await runtime.adapter.transactionSyncQueued((tx) =>
      new WorkbenchDraftStore(doc.meta.id).write(tx, 'author-session', {
        expectedVersion: 0,
        draft: {
          id: 'draft',
          title: 'retained',
          body: 'exact draft body',
          status: 'confirmed',
          discussionRefs: [],
          excluded: false,
          deleted: false,
        },
      }),
    );
  } finally {
    await runtime.close();
  }
  reconcileProjectSources(root);
  return { root, selected, doc, registration, nativeFile, conversationId };
}
function reconcile(project: string): GitRestoreResult['reconcile'] {
  expect(isProjectLockHeld(project)).toBe(true);
  const outcome = reconcileProjectSources(project, { channel: 'git-restore' });
  if ('error' in outcome)
    return {
      state: 'failed',
      errorCode: 'reconcile-failed',
      totalFailures: 1,
      failures: [outcome.error],
    };
  return {
    state: outcome.failures.length ? 'failed' : 'completed',
    ...(outcome.failures.length
      ? {
          errorCode: 'reconcile-failed',
          totalFailures: outcome.failures.length,
          failures: outcome.failures.slice(0, 64).map((x) => x.slice(0, 256)),
        }
      : {}),
  };
}
const resourcesDescriptor = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
beforeEach(() => {
  vi.restoreAllMocks();
  const resources = fs.mkdtempSync(path.join(process.env.TEMP!, 'restore-resources-'));
  fs.mkdirSync(path.join(resources, 'craft-kb'));
  Object.defineProperty(process, 'resourcesPath', { configurable: true, value: resources });
  setRestoreProjectRunChecker(() => false);
  setRestoreSourceReconciler(async (p) => reconcile(p));
  registerGitIpc(
    (_event, project) => ({ projectPath: String(project), assertCurrent() {} }),
    execute,
  );
});
afterEach(async () => {
  await waitForSummaryIndexQueue();
  if (resourcesDescriptor) Object.defineProperty(process, 'resourcesPath', resourcesDescriptor);
  else Reflect.deleteProperty(process, 'resourcesPath');
});
afterAll(() => {
  setRestoreSourceReconciler(undefined);
  setRestoreProjectRunChecker(null);
  closeDb();
});

describe('actual protected restore coordinator', () => {
  it('CR55 real protection and source validation refuse same-generation summary drift before checkout', async () => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(TEMP_ROOT, 'summary-restore-')));
    assertFixture(root);
    allowPath(root);
    const doc = createEmptyProjectDocument('Summary restore', 'novel');
    doc.novel = {
      chapters: [
        {
          id: 'chapter-1',
          title: 'Opening',
          sort_order: 0,
          sections: [
            {
              id: 'section-1',
              sort_order: 0,
              content_file: path.posix.join('chapters', 'chapter-1.md'),
            },
          ],
        },
      ],
      story_decisions: [],
    };
    Object.assign(doc, { episode_outlines: [{ id: 'episode-1', index: 0, title: 'Opening' }] });
    saveProject(root, doc);
    const registration = ensureProject({
      name: 'Summary restore',
      type: 'novel',
      localFingerprint: root,
      path: root,
    });
    fs.mkdirSync(path.join(root, 'chapters'));
    fs.writeFileSync(path.join(root, 'chapters', 'chapter-1.md'), 'Original current chapter\n');
    fs.mkdirSync(path.join(root, '.closure'));
    fs.writeFileSync(path.join(root, '.closure/.gitignore'), '*\n');
    fs.writeFileSync(path.join(root, 'manual-notes.md'), 'Retain original manual prose\n');
    await git.init({ fs, dir: root, defaultBranch: 'main' });
    const selected = (await createNode(root, 'selected summary source')).oid;
    const other = fs.mkdtempSync(path.join(process.env.TEMP!, 'summary-restore-other-'));
    allowPath(other);
    saveProject(other, createEmptyProjectDocument('Other work'));
    const otherRegistration = ensureProject({
      name: 'Other work',
      type: 'novel',
      localFingerprint: other,
      path: other,
    });
    fs.writeFileSync(path.join(other, 'manual.md'), 'Other work retained');
    const source = observeSourceLive(root, {
      work: { namespace: 'project', workId: doc.meta.id, registryId: registration.projectId },
      domain: 'chapter-file',
      sourceId: 'chapter-1',
    });
    if (!source.ok) throw new Error(source.message);
    publishWorldGeneration(
      registration.projectId,
      'episode-1',
      [
        {
          slice: { id: 'episode-1:1', episodeId: 'episode-1', storyTime: 1, title: 'Opening' },
          patches: [],
          subjects: [],
        },
      ],
      {
        physical: { outcome: 'succeeded' },
        cognitive: { outcome: 'succeeded' },
        emotional: { outcome: 'succeeded' },
        relational: { outcome: 'succeeded' },
        factional: { outcome: 'succeeded' },
      },
      { basis: { sourceRefs: [source.observation.ref] } },
    );
    await materializeChapterSummaryCore(registration.projectId, root, 'episode-1', {
      resolveModel: () => null,
    });
    await waitForSummaryIndexQueue();
    const before = await captureWorkSourceManifest(root);
    if ('error' in before) throw new Error(before.message);
    const beforeRow = readChapterSummaryGeneration(registration.projectId, 'episode-1');
    expect(before.chapterSummaries).toHaveLength(1);
    const sourceFiles = [
      path.join(root, 'project.yaml'),
      path.join(root, 'chapters', 'chapter-1.md'),
      path.join(root, 'manual-notes.md'),
      path.join(other, 'project.yaml'),
      path.join(other, 'manual.md'),
    ];
    const bytesBefore = sourceFiles.map((file) => fs.readFileSync(file)),
      otherBefore = getProject(other);
    const original = restoreProtection.assertRestoreProtectionCurrent;
    let actualProtectionCalls = 0;
    vi.spyOn(restoreProtection, 'assertRestoreProtectionCurrent').mockImplementation(
      async (protection) => {
        await original(protection);
        actualProtectionCalls++;
        if (actualProtectionCalls === 1) {
          const result = await recordEpisodeMentionsCore(
            registration.projectId,
            root,
            'episode-1',
            {
              draftText: fs.readFileSync(path.join(root, 'chapters', 'chapter-1.md'), 'utf8'),
              declaration: {
                synopsis: 'TEST summary changed after real protection validation',
                present: [],
                mentioned: [],
              },
            },
          );
          if (result.synopsis === 'skipped') {
            getDb()
              .prepare(
                "UPDATE closure_chapter_summary SET summary = json_set(summary, '$.synopsis', ?) WHERE project_id = ? AND episode_id = ?",
              )
              .run(
                'TEST summary changed after real protection validation',
                registration.projectId,
                'episode-1',
              );
          } else {
            expect(result.synopsis).toBe('applied');
          }
        }
      },
    );
    const checkout = vi.spyOn(git, 'checkout');
    await assembleRealRestore();
    const result = await run(root, selected, 'summary-proof-drift');
    const after = await captureWorkSourceManifest(root);
    if ('error' in after) throw new Error(after.message);
    const afterRow = readChapterSummaryGeneration(registration.projectId, 'episode-1'),
      validation = await validateExpectedSources({
        projectPath: root,
        expected: before.chapterSummaries!,
      });
    expect(actualProtectionCalls).toBe(1);
    expect(result).toMatchObject({
      state: 'protection-failed',
      effect: 'none',
      phase: 'prepared',
      error: { code: 'source-changed', detail: 'restore-source-qualification-changed' },
    });
    expect(checkout).not.toHaveBeenCalled();
    expect(result.native).toBeDefined();
    expect(result.protection).toBeDefined();
    expect(after.worldGenerations).toEqual(before.worldGenerations);
    expect(afterRow?.generation).toBe(beforeRow?.generation);
    expect(afterRow?.summaryJson).not.toBe(beforeRow?.summaryJson);
    expect(validation).toEqual([
      expect.objectContaining({
        ok: false,
        drift: 'revision-changed',
        expected: before.chapterSummaries![0],
        observed: after.chapterSummaries![0],
      }),
    ]);
    expect(sourceFiles.map((file) => fs.readFileSync(file))).toEqual(bytesBefore);
    expect(getProject(other)).toEqual(otherBefore);
    expect(otherRegistration.projectId).not.toBe(registration.projectId);
    const image = new Database(
      path.toNamespacedPath(
        path.join(path.dirname(result.protection!.manifestPath), 'sqlite/projects.db'),
      ),
      { readonly: true },
    );
    let archivedSummary: unknown;
    try {
      archivedSummary = image
        .prepare(
          'SELECT generation,basis_json,summary FROM closure_chapter_summary WHERE project_id=? AND episode_id=?',
        )
        .get(registration.projectId, 'episode-1');
      expect(archivedSummary).toEqual({
        generation: beforeRow!.generation,
        basis_json: beforeRow!.basisJson,
        summary: beforeRow!.summaryJson,
      });
    } finally {
      image.close();
    }
    const cold = readNativeRestoreCheckpoint(root, 'summary-proof-drift');
    expect(cold?.terminal).toBe(true);
    expect(cold?.result).toEqual(result);
    await expect(withProjectLock(root, async () => {})).resolves.toBeUndefined();
    const directory = process.env.HANDOFF_EVIDENCE ?? path.join(root, 'test-evidence');
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(
      path.join(directory, 'CR55-real-coordinator.json'),
      JSON.stringify(
        {
          root,
          other,
          registration,
          otherRegistration,
          before,
          after,
          beforeRow,
          afterRow,
          result,
          validation,
          archivedSummary,
          cold,
          actualProtectionCalls,
          checkoutCalls: checkout.mock.calls.length,
          sourceFiles,
          bytesBefore: bytesBefore.map((bytes) => bytes.toString('base64')),
        },
        null,
        2,
      ),
    );
  }, 30000);
  it('all real resource holds support a genuine completed restore with durable native origin, protection and cold no-replay', async () => {
    const fx = await fixture(false);
    await assembleRealRestore();
    const other = fs.mkdtempSync(path.join(process.env.TEMP!, 'unrewound-project-'));
    const otherRecord = ensureProject({
      name: 'Other initial',
      type: 'novel',
      localFingerprint: other,
      path: other,
    });
    const original = git.checkout,
      checkout = vi.spyOn(git, 'checkout').mockImplementation(async (options) => {
        assertFixture(options.dir!);
        getDb()
          .prepare('UPDATE projects SET project_name=? WHERE project_id=?')
          .run('Other advanced', otherRecord.projectId);
        return original(options);
      });
    const result = await run(fx.root, fx.selected, 'all-real-success');
    expect(result).toMatchObject({
      state: 'restored',
      phase: 'complete',
      effect: 'confirmed',
      invalidation: { state: 'completed', drafts: 1 },
      reconcile: { state: 'completed' },
    });
    expect(checkout).toHaveBeenCalledTimes(1);
    expect(result.native).toBeDefined();
    expect(result.protection).toBeDefined();
    expect(fs.readFileSync(path.join(fx.root, 'chapters/001.md'), 'utf8')).toBe('old body\n');
    const protectedBody = await git.readBlob({
      fs,
      dir: fx.root,
      oid: result.preOid!,
      filepath: 'chapters/001.md',
    });
    expect(new TextDecoder().decode(protectedBody.blob)).toBe('current dirty body\n');
    expect(getProject(other)?.name).toBe('Other advanced');
    const cold = readNativeRestoreCheckpoint(fx.root, 'all-real-success')!;
    expect(cold.terminal).toBe(true);
    expect(cold.result).toEqual(result);
    expect(await run(fx.root, fx.selected, 'all-real-success')).toEqual(result);
    expect(checkout).toHaveBeenCalledTimes(1);
    await expect(withProjectLock(fx.root, async () => {})).resolves.toBeUndefined();
  });
  it('protects dirty Git/source, machine SQLite and raw/native history, restores once, revokes same-byte old grant and CAS-excludes draft, reconciles real deletions', async () => {
    const fx = await fixture();
    assertFixture(fx.root);
    const other = fs.mkdtempSync(path.join(process.env.TEMP!, 'other-project-'));
    const otherRecord = ensureProject({
      name: 'Other initial',
      type: 'novel',
      localFingerprint: other,
      path: other,
    });
    const original = git.checkout;
    const checkout = vi.spyOn(git, 'checkout').mockImplementation(async (options) => {
      assertFixture(options.dir!);
      getDb()
        .prepare('UPDATE projects SET project_name=? WHERE project_id=?')
        .run('Other advanced', otherRecord.projectId);
      return original(options);
    });
    const result = await run(fx.root, fx.selected, 'real-success');
    expect(result).toMatchObject({
      state: 'restored',
      phase: 'complete',
      effect: 'confirmed',
      invalidation: { state: 'completed', drafts: 1 },
      reconcile: { state: 'completed' },
    });
    expect(checkout).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(path.join(fx.root, 'chapters/001.md'), 'utf8')).toBe('old body\n');
    expect(fs.existsSync(path.join(fx.root, 'chapters/002.md'))).toBe(false);
    const protectedBody = await git.readBlob({
      fs,
      dir: fx.root,
      oid: result.preOid!,
      filepath: 'chapters/001.md',
    });
    expect(new TextDecoder().decode(protectedBody.blob)).toBe('current dirty body\n');
    expect(result.protection?.preOid).toBe(result.preOid);
    const manifest = JSON.parse(fs.readFileSync(result.protection!.manifestPath, 'utf8'));
    expect(
      manifest.files.find(
        (x: { relative: string }) => x.relative === '.closure/sessions/raw.jsonl',
      ),
    ).toBeTruthy();
    expect(
      manifest.sqlite.some(
        (x: { relative: string }) => x.relative === '.closure/runtime/pi-durable.sqlite',
      ),
    ).toBe(true);
    const archive = new Database(
      path.toNamespacedPath(
        path.join(path.dirname(result.protection!.manifestPath), 'sqlite/projects.db'),
      ),
      { readonly: true },
    );
    try {
      expect(
        archive
          .prepare('SELECT project_path FROM projects WHERE project_id=?')
          .get(fx.registration.projectId),
      ).toEqual({ project_path: fx.root });
    } finally {
      archive.close();
    }
    expect(getProject(other)?.name).toBe('Other advanced');
    expect(fs.readFileSync(path.join(fx.root, '.closure/sessions/raw.jsonl'), 'utf8')).toBe(
      'raw current transcript\n',
    );
    const db = new Database(fx.nativeFile, { readonly: true });
    try {
      const authority = db
        .prepare(
          "SELECT cancel_generation,workbench_json FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
        )
        .get(fx.conversationId) as { cancel_generation: number; workbench_json: string };
      expect(authority.cancel_generation).toBeGreaterThan(0);
      expect(JSON.parse(authority.workbench_json).state).toBe('discussion');
      expect(JSON.parse(authority.workbench_json).grant.revokedAtMs).toBeTruthy();
      const drafts = db
        .prepare(
          'SELECT version,record_json FROM closure_pi_workbench_drafts WHERE work_id=? ORDER BY version',
        )
        .all(fx.doc.meta.id) as { version: number; record_json: string }[];
      expect(drafts).toHaveLength(2);
      expect(drafts.map((x) => JSON.parse(x.record_json).body)).toEqual([
        'exact draft body',
        'exact draft body',
      ]);
      expect(JSON.parse(drafts[1].record_json)).toMatchObject({
        status: 'unverified',
        excluded: true,
      });
    } finally {
      db.close();
    }
    const observations = getDb()
      .prepare(
        "SELECT channel,present FROM closure_source_observation WHERE registry_id=? AND domain='chapter-file' AND source_id='002' ORDER BY observation_id DESC",
      )
      .all(fx.registration.projectId);
    expect(observations).toContainEqual(
      expect.objectContaining({ channel: 'git-restore', present: 0 }),
    );
    const cold = readNativeRestoreCheckpoint(fx.root, 'real-success')!;
    expect(cold.terminal).toBe(true);
    expect(cold.phases.map((x) => x.phase)).toContain('checkout');
    expect(cold.result).toEqual(result);
    expect(await run(fx.root, fx.selected, 'real-success')).toEqual(result);
    expect(checkout).toHaveBeenCalledTimes(1);
  });
  it('all actual resource seals drain before raw/SQLite protection failure, with zero checkout and the protective Git preimage retained', async () => {
    await assembleRealRestore();
    const fx = await fixture(),
      original = getDb().backup;
    const checkout = vi.spyOn(git, 'checkout');
    vi.spyOn(getDb(), 'backup').mockRejectedValueOnce(new Error('online backup denied'));
    const result = await run(fx.root, fx.selected, 'backup-failure');
    expect(result).toMatchObject({
      state: 'protection-failed',
      effect: 'none',
      error: { code: 'sqlite-backup-failed' },
    });
    expect(checkout).not.toHaveBeenCalled();
    expect(result.preOid).toMatch(/^[a-f0-9]{40}$/);
    expect(fs.readFileSync(path.join(fx.root, 'chapters/001.md'), 'utf8')).toBe(
      'current dirty body\n',
    );
    expect(getDb().backup).not.toBe(original);
  });
  it.each(['checkout', 'status', 'commit'] as const)(
    'after actual/possible %s failure still invalidates and reconciles the actual remaining source, with no replay',
    async (failure) => {
      const fx = await fixture(),
        actualCheckout = git.checkout;
      let started = false;
      const checkout = vi.spyOn(git, 'checkout').mockImplementation(async (options) => {
        started = true;
        if (failure === 'checkout') {
          fs.writeFileSync(path.join(fx.root, 'chapters/001.md'), 'partial observed body\n');
          throw new Error('partial checkout failure');
        }
        return actualCheckout(options);
      });
      if (failure === 'status') {
        const actual = git.statusMatrix;
        vi.spyOn(git, 'statusMatrix').mockImplementation(async (options) => {
          if (started) throw new Error('post checkout status failure');
          return actual(options);
        });
      }
      if (failure === 'commit') {
        const actual = git.commit;
        vi.spyOn(git, 'commit').mockImplementation(async (options) => {
          if (started) throw new Error('restore commit failure');
          return actual(options);
        });
      }
      const result = await run(fx.root, fx.selected, `partial-${failure}`);
      expect(result).toMatchObject({
        state: 'partial-or-unknown',
        effect: failure === 'checkout' ? 'possible' : 'confirmed',
        invalidation: { state: 'completed' },
        reconcile: { state: 'completed' },
      });
      expect(checkout).toHaveBeenCalledTimes(1);
      expect(
        getDb()
          .prepare(
            "SELECT COUNT(*) n FROM closure_source_observation WHERE registry_id=? AND channel='git-restore'",
          )
          .get(fx.registration.projectId),
      ).toEqual(expect.objectContaining({ n: expect.any(Number) }));
      const repeat = await run(fx.root, fx.selected, `partial-${failure}`);
      expect(repeat.error?.code).toBe('pending-restore');
      expect(checkout).toHaveBeenCalledTimes(1);
    },
  );
  it('successful Git effects plus reconcile failure remain partial and held rather than throwing an uneffected error', async () => {
    const fx = await fixture();
    setRestoreSourceReconciler(async () => {
      throw new Error('observer failed');
    });
    const checkout = vi.spyOn(git, 'checkout');
    const result = await run(fx.root, fx.selected, 'reconcile-failure');
    expect(result).toMatchObject({
      state: 'partial-or-unknown',
      effect: 'confirmed',
      reconcile: { state: 'failed' },
      error: { code: 'reconcile-failed' },
    });
    expect(checkout).toHaveBeenCalledTimes(1);
    await expect(withProjectLock(fx.root, async () => {})).rejects.toThrow('restore');
  });
  it('a completed reconcile claim without actual chapter observation facts remains partial and never replays checkout', async () => {
    const fx = await fixture();
    setRestoreSourceReconciler(async () => ({ state: 'completed' }));
    const checkout = vi.spyOn(git, 'checkout'),
      result = await run(fx.root, fx.selected, 'unproved-reconcile');
    expect(result).toMatchObject({
      state: 'partial-or-unknown',
      effect: 'confirmed',
      reconcile: { state: 'failed' },
      error: { code: 'reconcile-failed' },
    });
    expect(result.reconcile.failures).toContain('chapter:002: anchored absence not proved');
    expect(checkout).toHaveBeenCalledTimes(1);
    expect((await run(fx.root, fx.selected, 'unproved-reconcile')).error?.code).toBe(
      'pending-restore',
    );
    expect(checkout).toHaveBeenCalledTimes(1);
  });
  it('legacy no-actionId and missing assembly refuse with no repository access', async () => {
    const checkout = vi.spyOn(git, 'checkout'),
      find = vi.spyOn(git, 'findRoot');
    expect(
      await mocks.handlers.get('git:restore-version')!(event, 'legacy', 'oid', 'text'),
    ).toMatchObject({
      state: 'refused-before-checkout',
      effect: 'none',
      error: { code: 'invalid-request' },
    });
    registerGitIpc();
    expect(await run('ignored', 'a'.repeat(40), 'missing')).toMatchObject({
      state: 'refused-before-checkout',
      effect: 'none',
      error: { code: 'assembly-unavailable' },
    });
    expect(find).not.toHaveBeenCalled();
    expect(checkout).not.toHaveBeenCalled();
  });
  it.each(['current', 'target'] as const)(
    'rejects %s tracked SQLite footprint before original/protective Git/checkout',
    async (where) => {
      const fx = await fixture();
      assertFixture(fx.root);
      fs.writeFileSync(path.join(fx.root, 'unsafe.sqlite'), 'tracked forbidden runtime data');
      const forbidden = (await createNode(fx.root, 'forbidden SQLite tree')).oid;
      let selected = fx.selected;
      if (where === 'target') {
        selected = forbidden;
        fs.unlinkSync(path.join(fx.root, 'unsafe.sqlite'));
        await createNode(fx.root, 'safe current tree');
      }
      const checkout = vi.spyOn(git, 'checkout');
      const result = await run(fx.root, selected, `forbidden-${where}`);
      expect(result).toMatchObject({
        state: 'refused-before-checkout',
        effect: 'none',
        error: { code: 'unsupported-footprint' },
      });
      expect(result.error?.detail).toContain('tracked-runtime-or-sqlite');
      expect(checkout).not.toHaveBeenCalled();
      expect(result.native).toBeUndefined();
    },
  );
  it('rejects current escaping junction without traversing or checking out the foreign fixture', async () => {
    const fx = await fixture(),
      outside = fs.mkdtempSync(path.join(process.env.TEMP!, 'outside-'));
    fs.writeFileSync(path.join(outside, 'foreign.txt'), 'never touched');
    fs.symlinkSync(
      path.toNamespacedPath(outside),
      path.toNamespacedPath(path.join(fx.root, 'external')),
      'junction',
    );
    const checkout = vi.spyOn(git, 'checkout');
    const result = await run(fx.root, fx.selected, 'escaping-link');
    expect(result.effect).toBe('none');
    expect(result.error?.detail).toContain('footprint-link');
    expect(checkout).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(outside, 'foreign.txt'), 'utf8')).toBe('never touched');
  });
  it('source change during real online archive refuses before checkout even when a complete raw image can be written', async () => {
    const fx = await fixture(),
      actual = getDb().backup;
    vi.spyOn(getDb(), 'backup').mockImplementationOnce(async function (
      this: Database.Database,
      ...args: Parameters<Database.Database['backup']>
    ) {
      const result = await actual.apply(this, args);
      fs.writeFileSync(path.join(fx.root, 'chapters/001.md'), 'external changed source\n');
      return result;
    });
    const checkout = vi.spyOn(git, 'checkout');
    const result = await run(fx.root, fx.selected, 'source-drift');
    expect(result).toMatchObject({
      state: 'protection-failed',
      effect: 'none',
      error: { code: 'source-changed' },
    });
    expect(result.protection).toBeDefined();
    expect(checkout).not.toHaveBeenCalled();
  });
  it('failed producer release retains a nonterminal native result and project admission instead of inventing completed cleanup', async () => {
    const fx = await fixture();
    const failing = createGitRestoreCoordinator({
      sealResources(owner) {
        for (const kind of [
          'agent',
          'native',
          'materials',
          'backup',
          'transcripts',
          'watchers',
        ] as const)
          owner.attach(kind, {
            assertSealed() {},
            async drain() {},
            release() {
              if (kind === 'materials') throw new Error('material release failed');
            },
          });
      },
    });
    registerGitIpc(
      (_event, project) => ({ projectPath: String(project), assertCurrent() {} }),
      failing,
    );
    const checkout = vi.spyOn(git, 'checkout');
    const result = await run(fx.root, fx.selected, 'release-failure');
    expect(result).toMatchObject({
      state: 'partial-or-unknown',
      effect: 'confirmed',
      error: { code: 'unquiesced' },
    });
    expect(result.error?.detail).toContain('material release failed');
    expect(readNativeRestoreCheckpoint(fx.root, 'release-failure')?.terminal).toBe(false);
    await expect(withProjectLock(fx.root, async () => {})).rejects.toThrow('restore');
    expect(checkout).toHaveBeenCalledTimes(1);
  });
  it.each(['current', 'target'] as const)(
    'detects %s tracked SQLite by real header despite a nonstandard extension',
    async (where) => {
      const fx = await fixture(),
        file = path.join(fx.root, 'database.payload');
      const data = new Database(file);
      try {
        data.exec("CREATE TABLE actual(value TEXT); INSERT INTO actual VALUES('current database')");
      } finally {
        data.close();
      }
      const forbidden = (await createNode(fx.root, 'actual SQLite with nonstandard extension')).oid;
      let selected = fx.selected;
      if (where === 'target') {
        selected = forbidden;
        fs.unlinkSync(file);
        await createNode(fx.root, 'safe current tree');
      }
      const checkout = vi.spyOn(git, 'checkout'),
        result = await run(fx.root, selected, `header-${where}`);
      expect(result).toMatchObject({
        state: 'refused-before-checkout',
        effect: 'none',
        error: { code: 'unsupported-footprint' },
      });
      expect(result.error?.detail).toContain('sqlite-header');
      expect(checkout).not.toHaveBeenCalled();
      expect(result.native).toBeUndefined();
    },
  );
  it('unowned live-WAL SQLite with nonstandard extension refuses before backup or checkout', async () => {
    const fx = await fixture(),
      relative = '.closure/runtime/actual.state',
      file = path.join(fx.root, relative),
      live = new Database(path.toNamespacedPath(file));
    live.pragma('journal_mode=WAL');
    live.exec("CREATE TABLE actual(value TEXT); INSERT INTO actual VALUES('unowned source')");
    try {
      expect(fs.existsSync(file + '-wal')).toBe(true);
      const checkout = vi.spyOn(git, 'checkout'),
        backup = vi.spyOn(getDb(), 'backup'),
        result = await run(fx.root, fx.selected, 'unowned-wal');
      expect(result).toMatchObject({
        state: 'refused-before-checkout',
        effect: 'none',
        error: { code: 'unsupported-footprint' },
      });
      expect(result.error?.detail).toContain('unsupported-sqlite-owner');
      expect(result.native).toBeUndefined();
      expect(backup).not.toHaveBeenCalled();
      expect(checkout).not.toHaveBeenCalled();
      expect(live.prepare('SELECT value FROM actual').get()).toEqual({ value: 'unowned source' });
    } finally {
      live.close();
    }
  });
  it('actual online images preserve known native and WAL-backed machine SQLite without raw DB or WAL copies', async () => {
    const fx = await fixture();
    expect(getDb().pragma('journal_mode', { simple: true })).toBe('wal');
    setRestoreProjectRunChecker(() => true);
    const checkout = vi.spyOn(git, 'checkout'),
      result = await run(fx.root, fx.selected, 'known-online-images');
    expect(result.state).toBe('protection-failed');
    expect(result.effect).toBe('none');
    expect(result.protection).toBeDefined();
    expect(result.error?.detail).toContain('有正在进行的任务');
    expect(checkout).not.toHaveBeenCalled();
    const manifest = JSON.parse(fs.readFileSync(result.protection!.manifestPath, 'utf8')) as {
      files: Array<{ relative: string }>;
      sqlite: Array<{ relative: string; archive: string }>;
    };
    expect(manifest.files.some((x) => /\.(sqlite|db)(-(wal|shm|journal))?$/.test(x.relative))).toBe(
      false,
    );
    const native = manifest.sqlite.find(
      (x) => x.relative === '.closure/runtime/pi-durable.sqlite',
    )!;
    expect(native).toBeDefined();
    const image = new Database(
      path.toNamespacedPath(
        path.join(path.dirname(result.protection!.manifestPath), native.archive),
      ),
      { readonly: true },
    );
    try {
      expect(image.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(
        image
          .prepare(
            "SELECT COUNT(*) n FROM entries WHERE json_extract(record,'$.kind')='closure.git-restore-action'",
          )
          .get(),
      ).toEqual({ n: 1 });
    } finally {
      image.close();
    }
    const machine = new Database(
      path.toNamespacedPath(
        path.join(path.dirname(result.protection!.manifestPath), 'sqlite/projects.db'),
      ),
      { readonly: true },
    );
    try {
      expect(
        machine
          .prepare('SELECT project_path FROM projects WHERE project_id=?')
          .get(fx.registration.projectId),
      ).toEqual({ project_path: fx.root });
    } finally {
      machine.close();
    }
  });
  it('index change after the protective node is detected before checkout', async () => {
    const fx = await fixture(),
      actual = getDb().backup;
    vi.spyOn(getDb(), 'backup').mockImplementationOnce(async function (
      this: Database.Database,
      ...args: Parameters<Database.Database['backup']>
    ) {
      const result = await actual.apply(this, args);
      fs.appendFileSync(path.join(fx.root, '.git/index'), 'foreign index change');
      return result;
    });
    const checkout = vi.spyOn(git, 'checkout'),
      result = await run(fx.root, fx.selected, 'index-drift');
    expect(result).toMatchObject({
      state: 'protection-failed',
      effect: 'none',
      error: { code: 'protection-unverified' },
    });
    expect(result.error?.detail).toContain('protected-index-changed');
    expect(checkout).not.toHaveBeenCalled();
  });
  it('active Git metadata lock refuses before native original or protective writes', async () => {
    const fx = await fixture();
    fs.writeFileSync(path.join(fx.root, '.git/index.lock'), 'foreign existing Git lock');
    const checkout = vi.spyOn(git, 'checkout'),
      result = await run(fx.root, fx.selected, 'git-lock');
    expect(result).toMatchObject({
      state: 'refused-before-checkout',
      effect: 'none',
      error: { code: 'unsupported-footprint' },
    });
    expect(result.error?.detail).toContain('gitdir-active-lock');
    expect(result.native).toBeUndefined();
    expect(checkout).not.toHaveBeenCalled();
  });
  it('new active run at async Git-root boundary is refused immediately before checkout', async () => {
    const fx = await fixture();
    let active = false;
    setRestoreProjectRunChecker(() => active);
    const original = git.findRoot;
    let roots = 0;
    vi.spyOn(git, 'findRoot').mockImplementation(async (options) => {
      const value = await original(options);
      if (++roots === 3) active = true;
      return value;
    });
    const checkout = vi.spyOn(git, 'checkout');
    const result = await run(fx.root, fx.selected, 'active-after-protection');
    expect(result.effect).toBe('none');
    expect(result.state).toBe('protection-failed');
    expect(result.protection).toBeDefined();
    expect(result.error?.detail).toContain('有正在进行的任务');
    expect(checkout).not.toHaveBeenCalled();
  });
  it('all real holds include a settled legacy runs.sqlite owner and preserve its actual online image', async () => {
    const fx = await fixture();
    await assembleRealRestore();
    const facade = await import('../main/runtime/durableGatewayFacade');
    facade.installDurableGatewayFacade('record', {
      resolveProjectIdentity: () => ({ projectId: fx.registration.projectId }),
    });
    try {
      const record = {
        projectPath: fx.root,
        sessionId: 'actual-legacy-before-restore',
        toolId: 'write_file',
        origin: 'model' as const,
        params: { path: 'owned.md', content: 'settled' },
        effects: ['write' as const],
        manifestRevision: 'builtin-registry-sha256:restore@1',
      };
      const begun = await facade.durableBeginInvocation({
        ...record,
        occurrenceKey: 'settled-legacy',
      });
      if (begun.status !== 'started') throw new Error('legacy original refused');
      await facade.durableRecordEffectIntent({ ...record, invocationId: begun.invocationId });
      await facade.durableSettleEffect({
        invocationId: begun.invocationId,
        projectPath: fx.root,
        ok: true,
        detail: 'actual completed legacy effect',
      });
      await facade.durableRunBridgeImpl.sealDialogueRun({
        projectPath: fx.root,
        sessionId: record.sessionId,
      });
      const actualHandle = facade.durableGatewayOpenProjects().get(fx.root)!;
      const checkout = vi.spyOn(git, 'checkout'),
        result = await run(fx.root, fx.selected, 'all-real-legacy-success');
      expect(result).toMatchObject({
        state: 'restored',
        effect: 'confirmed',
        reconcile: { state: 'completed' },
      });
      expect(checkout).toHaveBeenCalledTimes(1);
      expect(actualHandle.db.open).toBe(false);
      const manifest = JSON.parse(fs.readFileSync(result.protection!.manifestPath, 'utf8')) as {
        files: Array<{ relative: string }>;
        sqlite: Array<{ relative: string; archive: string }>;
      };
      const protectedDurable = manifest.sqlite.find(
        (row) => row.relative === '.closure/runtime/pi-durable.sqlite',
      );
      expect(protectedDurable).toBeDefined();
      expect(
        manifest.files.some((row) => row.relative.startsWith('.closure/runtime/pi-durable.sqlite')),
      ).toBe(false);
      const archived = new Database(
        path.toNamespacedPath(
          path.join(path.dirname(result.protection!.manifestPath), protectedDurable!.archive),
        ),
        { readonly: true },
      );
      try {
        expect(archived.pragma('integrity_check', { simple: true })).toBe('ok');
        expect(
          archived
            .prepare(
              'SELECT state, effect_state FROM closure_pi_gateway_invocations WHERE invocation_id=?',
            )
            .get(begun.invocationId),
        ).toEqual({ state: 'confirmed', effect_state: 'confirmed' });
      } finally {
        archived.close();
      }
      expect(fs.existsSync(path.join(fx.root, 'chapters/002.md'))).toBe(false);
      expect(await run(fx.root, fx.selected, 'all-real-legacy-success')).toEqual(result);
      expect(checkout).toHaveBeenCalledTimes(1);
    } finally {
      facade.__resetDurableGatewayFacadeForTest();
    }
  });
  it('a new main SQLite file appearing during archive still refuses before checkout', async () => {
    const fx = await fixture(),
      actual = getDb().backup;
    vi.spyOn(getDb(), 'backup').mockImplementationOnce(async function (
      this: Database.Database,
      ...args: Parameters<Database.Database['backup']>
    ) {
      const value = await actual.apply(this, args),
        late = new Database(
          path.toNamespacedPath(path.join(fx.root, '.closure/runtime/late.sqlite')),
        );
      try {
        late.exec('CREATE TABLE unexpected(value TEXT)');
      } finally {
        late.close();
      }
      return value;
    });
    const checkout = vi.spyOn(git, 'checkout'),
      result = await run(fx.root, fx.selected, 'late-main-sqlite');
    expect(result).toMatchObject({
      state: 'protection-failed',
      effect: 'none',
      error: { code: 'protection-unverified' },
    });
    expect(result.error?.detail).toContain('sqlite-footprint-changed');
    expect(checkout).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(fx.root, 'chapters/001.md'), 'utf8')).toBe(
      'current dirty body\n',
    );
  });
});
