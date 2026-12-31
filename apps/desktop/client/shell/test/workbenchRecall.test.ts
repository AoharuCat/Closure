import {
  WORKSPACE_DIRECTORY_NAME,
  LEGACY_WORKSPACE_DIRECTORY_NAME,
} from '../../../../../packages/shared-contracts/src/contracts/workspace-paths';
import { captureNativeOrdinarySource } from '../main/runtime/piDurable/nativeOrdinarySource';
import type { WorldFieldEvidenceProjection } from '../../../../../packages/shared-contracts/src/contracts/world-field-evidence';
import { afterEach, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import {
  chapterStateSummarySchema,
  episodeOutlinesSchema,
  type NativeDialoguePorts,
  type ModelRef,
  type NativeReadContext,
} from '@closure/shared-contracts';
const injected = vi.hoisted(() => ({ ports: {} as NativeDialoguePorts }));
vi.mock('electron', () => ({
  app: { getPath: () => process.env.APPDATA!, isPackaged: false },
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../main/runtime/piDurable/dialogueHostRegistry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/runtime/piDurable/dialogueHostRegistry')>()),
  nativeDialoguePorts: new Proxy(
    {},
    { get: (_, key) => injected.ports[key as keyof NativeDialoguePorts] },
  ),
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({}),
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: (ref: ModelRef) => ({
    ...ref,
    protocol: 'openai-compatible',
    baseUrl: 'http://owned.invalid',
    apiKey: 'offline',
    capability: 'text',
  }),
  handleGenerateText: () => {
    throw new Error('unexpected provider');
  },
  handleGenerateTextStream: () => {
    throw new Error('unexpected provider');
  },
}));
import { allowPath } from '@closure/shell-core/core/pathGuard';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { upsertChapterSummary } from '../main/db/worldStateRepository';
import { reindexChapterSummaryEntry } from '../main/db/chapterSummaryIndexer';
import { reindexChapter } from '../main/db/chapterChunkIndexer';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../main/runtime/piDurable/dialogueHost';
import { captureNativeOriginalRequestBookendForProject } from '../main/runtime/piDurable/dialogueHostRegistry';
import { captureNativeAuthorOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import {
  readWorkbenchRecallSnapshot,
  readRetainedWorkbenchRecallEvidence,
} from '../main/runtime/piDurable/workbenchRecallRead';
import {
  createWorkbenchRecallService,
  narrowWorkbenchRecallContext,
} from '../main/ipc/workbenchRecallService';
import * as materialOwnerLane from '../main/db/materialIndexer';
import {
  boot as bootGlobal,
  fixture as globalFixture,
  mainFrame,
} from './piDurable/globalMaterialOwnerFixture';
import { openGlobalMaterialOwner } from '../main/runtime/piDurable/globalMaterialOwner';
import { observeSourceLive, qualifySource } from '../main/fs/sourceObserver';
import { queryStoryHandler, queryRelationsHandler } from '../main/ipc/toolHandlers/closureHandlers';
import { queryWorldStateHandler } from '../main/ipc/toolHandlers/worldStateHandlers';
import * as evidenceAssembly from '../main/db/retrievalEvidenceAssembly';
import {
  workbenchRecallQueryInputSchema,
  workbenchRecallReadResultSchema,
} from '../../../../../packages/shared-contracts/src/contracts/workbench-recall';
const hosts: ClosureDialogueHost[] = [];
afterEach(async () => {
  while (hosts.length) await hosts.pop()!.close();
  injected.ports = {} as NativeDialoguePorts;
  closeDb();
});
async function fixture(
  longPath = false,
  sourceText = 'The sealed letter contains needle evidence. Parent context remains here.',
  summaryTruncated?: boolean,
) {
  const basePath = mkdtempSync(path.join(tmpdir(), 'ui6b-recall-'));
  const projectPath = longPath
    ? path.join(basePath, ...Array.from({ length: 1 }, (_, i) => `legal-${i}-${'p'.repeat(4)}`))
    : basePath;
  mkdirSync(projectPath, { recursive: true });
  allowPath(projectPath);
  mkdirSync(path.join(projectPath, 'chapters'));
  const doc = createEmptyProjectDocument('Qualified recall');
  doc.episode_outlines = episodeOutlinesSchema.parse([
    { id: 'ep-a', index: 7, title: 'Before' },
    { id: 'ep-b', index: 20, title: 'Target' },
  ]);
  doc.novel = {
    chapters: ['first', 'target'].map((id, index) => ({
      id,
      title: id,
      sort_order: index,
      sections: [{ id: `s-${index}`, sort_order: 0, content_file: `chapters/${id}.md` }],
    })),
  };
  saveProject(projectPath, doc);
  writeFileSync(path.join(projectPath, 'chapters/first.md'), sourceText);
  writeFileSync(path.join(projectPath, 'chapters/target.md'), 'Future target secret.');
  ensureProject({
    name: 'Qualified recall',
    type: 'novel',
    localFingerprint: path.resolve(projectPath),
    path: path.resolve(projectPath),
  });
  const projectId = getProject(path.resolve(projectPath))!.projectId;
  await reindexChapter(projectId, projectPath, 'first', { resolveModel: () => null });
  if (summaryTruncated !== undefined) {
    const observed = observeSourceLive(projectPath, {
      work: { namespace: 'project', registryId: projectId, workId: doc.meta.id },
      domain: 'chapter-file',
      sourceId: 'first',
    });
    if (!observed.ok) throw new Error(observed.message);
    const summary = chapterStateSummarySchema.parse({
      episodeId: 'ep-a',
      episodeIndex: 7,
      storyTimeStart: 1,
      storyTimeEnd: 2,
      synopsis: 'needle qualified derived summary',
      truncated: summaryTruncated,
    });
    upsertChapterSummary(projectId, {
      episodeId: 'ep-a',
      episodeIndex: 7,
      storyTimeEnd: 2,
      summary,
      tokenEstimate: 10,
      truncated: summaryTruncated,
      patchRowidHigh: 0,
      basis: { sourceRefs: [observed.observation.ref] },
    });
    await reindexChapterSummaryEntry(projectId, projectPath, 'ep-a', { resolveModel: () => null });
  }
  const operation = {
    projectPath,
    sessionId: longPath ? 'session-' + 's'.repeat(220) : 'owned-session',
    originalRequestId: longPath ? 'request-' + 'r'.repeat(220) : 'owned-original',
  };
  const choices = [
    {
      episodeId: 'ep-b',
      selection: {
        version: 1 as const,
        hBoundary: 'target-chapter' as const,
        pov: 'reader' as const,
        storyTime: 4,
      },
    },
  ];
  const questionParams = { question: 'Choose exact reading scope', readContextChoices: choices };
  const tools = [
    { id: 'ask_author', description: 'Choose scope', parametersJson: { type: 'object' } },
    { id: 'query_story', description: 'Find qualified prose', parametersJson: { type: 'object' } },
  ];
  let calls = 0;
  // Positive retained-evidence setup must fit the full text, handle, proof and diagnostics envelope.
  const gateway = createGatewayModels({
    gatewayDispatch: async () => {
      calls++;
      return {
        model: 'bounded',
        text: 'Bounded response',
        finishReason: calls < 3 ? 'tool_use' : 'stop',
        usage: { promptTokens: 3, completionTokens: 1, totalTokens: 4 },
        ...(calls < 3
          ? {
              toolCalls: [
                {
                  id: `call-${calls}`,
                  name: calls === 1 ? 'ask_author' : 'query_story',
                  arguments: JSON.stringify(
                    calls === 1
                      ? questionParams
                      : { query: 'needle', total_tokens: 8192, output_reserve: 128 },
                  ),
                },
              ],
            }
          : {}),
      };
    },
  });
  gateway.setModelHardLimits('owned', 'bounded', {
    version: 1,
    provenance: 'ui6b-fixture',
    contextWindow: 32768,
    maxOutputTokens: 4096,
  });
  const host = await openClosureDialogueHost({
    projectPath,
    gateway,
    runBudgetPlans: { resolve: () => ({ ceilingTokens: 100000 }) },
  });
  hosts.push(host);
  injected.ports = host.ports;
  const capture = captureNativeAuthorOperation(
    { projectPath, permissionMode: 'discussion', tools, roleToolCandidates: {} },
    { planId: 'owned' },
    () => ({ ceilingTokens: 100000 }),
  );
  if (!capture) throw new Error('genuine author operation capture required');
  captureNativeOrdinarySource(capture, projectPath);
  const run = await host.ports.runNativeTurn(
    {
      projectPath,
      sessionId: operation.sessionId,
      requestId: operation.originalRequestId,
      userContent: 'Find prior evidence within the selected scope.',
      permissionMode: 'discussion',
      modelRef: { keyId: 'owned', modelId: 'bounded' },
      tools,
      operationCapture: capture,
      runPlan: { planId: 'owned' },
      maxRounds: 4,
      abort: new AbortController().signal,
      onEvent: () => undefined,
    },
    async (call) => {
      if (call.toolName === 'ask_author') {
        const question = await host.ports.publishNativeReadContextQuestion!({
          operation,
          toolOccurrence: {
            kind: 'live-tool',
            sourceMessageId: call.sourceMessageId,
            callIndex: call.callIndex,
            callId: call.callId,
            toolName: call.toolName,
          },
          params: call.args,
          questionId: 'read-context:recall',
          choices,
        });
        const answer = {
          kind: 'candidate' as const,
          index: 0,
          text: question.candidates[0].headline,
        };
        await host.ports.answerNativeReadContextQuestion!({
          projectPath,
          sessionId: operation.sessionId,
          ref: question.ref,
          answer,
        });
        return { output: 'Selected exact host scope', metadata: { authorAnswer: answer } };
      }
      const resolve = async () => {
        const result = await host.ports.readNativeReadContext!({
          ...operation,
          source: 'ordinary',
        });
        if (result.status !== 'qualified') throw new Error(result.reason);
        return result.context;
      };
      const readContext = await resolve();
      return queryStoryHandler({
        projectDir: projectPath,
        sessionId: operation.sessionId,
        params: call.args as Record<string, unknown>,
        abort: new AbortController().signal,
        readContext,
        validateReadContext: async () => {
          await resolve();
        },
      });
    },
  );
  expect(run.status, JSON.stringify(run)).toBe('completed');
  if (run.status !== 'completed') throw new Error('fixture failed');
  const basis = { projectPath, sessionId: operation.sessionId, entryId: run.answerEntryId };
  const service = createWorkbenchRecallService({
    read: readWorkbenchRecallSnapshot,
    resolve: (input) => host.ports.readNativeReadContext!(input),
    story: queryStoryHandler,
    relations: queryRelationsHandler,
    world: queryWorldStateHandler,
  });
  return { host, projectPath, operation, basis, service, calls: () => calls };
}
it('keeps completed original A readable after legitimate B without adopting B cancellation', async () => {
  const f = await fixture();
  const original = await captureNativeOriginalRequestBookendForProject(f.operation);
  const newer = new AbortController();
  expect(
    await f.host.ports.runNativeTurn(
      {
        projectPath: f.projectPath,
        sessionId: f.operation.sessionId,
        requestId: 'later-B',
        userContent: 'Later independent input',
        permissionMode: 'discussion',
        modelRef: { keyId: 'owned', modelId: 'bounded' },
        tools: [],
        maxRounds: 1,
        abort: newer.signal,
        onEvent: () => {},
      },
      async () => {
        throw new Error('no tools');
      },
    ),
  ).toMatchObject({ status: 'completed' });
  newer.abort();
  original.assertCurrent();
  const result = await f.service.query(
    { basis: f.basis, requestId: 'completed-A', question: 'needle', totalTokens: 8192 },
    new AbortController().signal,
    () => {},
  );
  expect(result, JSON.stringify(result)).toMatchObject({
    status: 'partial',
    identity: { operation: f.operation },
  });
  if (!('rows' in result)) throw new Error(JSON.stringify(result));
  const handle = result.rows.find((row) => row.handle)!.handle!;
  expect(
    await f.service.evidence(
      { basis: f.basis, handle, mode: 'current', totalTokens: 8192 },
      new AbortController().signal,
      () => {},
    ),
  ).toMatchObject({ status: 'ok' });
  expect(
    await f.service.attachments(
      f.projectPath,
      f.basis.sessionId,
      [{ type: 'selection', recallEvidence: { basis: f.basis, handle } }],
      new AbortController().signal,
      () => {},
    ),
  ).toMatchObject([{ type: 'selection', text: expect.stringContaining('needle') }]);
  expect(f.calls()).toBe(4);
}, 30000);
it.each(['query', 'evidence', 'attachments'] as const)(
  'retains original identity through the final Workbench %s await',
  async (mode) => {
    const f = await fixture();
    const retained = readWorkbenchRecallSnapshot(f.basis);
    if (retained.status !== 'ok') throw new Error(JSON.stringify(retained));
    const handle = retained.sources.find((row) => row.handle)!.handle!;
    const db = new Database(
      path.join(f.projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
    );
    const prior = db
      .prepare('SELECT record FROM entries WHERE id=?')
      .get(Number(retained.identity.inputEntryId)) as { record: string };
    let armed = false,
      validations = 0;
    const expand = evidenceAssembly.expandEvidence;
    const expansion = vi
      .spyOn(evidenceAssembly, 'expandEvidence')
      .mockImplementation(async (...args) => {
        const result = await expand(...args);
        armed = true;
        return result;
      });
    const service = createWorkbenchRecallService({
      read: readWorkbenchRecallSnapshot,
      resolve: async (input) => {
        const result = await f.host.ports.readNativeReadContext!(input);
        if (armed && ++validations === (mode === 'query' ? 2 : mode === 'evidence' ? 1 : 3)) {
          const original = JSON.parse(prior.record);
          original.data = { ...original.data, changedDuringFinalConsumerAwait: true };
          db.prepare('UPDATE entries SET record=? WHERE id=?').run(
            JSON.stringify(original),
            Number(retained.identity.inputEntryId),
          );
        }
        return result;
      },
      story: async (ctx) => {
        const result = await queryStoryHandler(ctx);
        armed = true;
        return result;
      },
      relations: queryRelationsHandler,
      world: queryWorldStateHandler,
    });
    try {
      if (mode === 'query')
        expect(
          await service.query(
            { basis: f.basis, requestId: 'original-await', question: 'needle' },
            new AbortController().signal,
            () => {},
          ),
        ).toMatchObject({
          status: 'unavailable',
          reason: 'native-original-request-bookend-changed',
        });
      else if (mode === 'evidence')
        expect(
          await service.evidence(
            { basis: f.basis, handle, mode: 'current', totalTokens: 8192 },
            new AbortController().signal,
            () => {},
          ),
        ).toMatchObject({
          status: 'unavailable',
          reason: 'native-original-request-bookend-changed',
        });
      else
        await expect(
          service.attachments(
            f.projectPath,
            f.basis.sessionId,
            [{ type: 'selection', recallEvidence: { basis: f.basis, handle } }],
            new AbortController().signal,
            () => {},
          ),
        ).rejects.toThrow('native-original-request-bookend-changed');
      expect(validations).toBe(mode === 'query' ? 2 : mode === 'evidence' ? 1 : 3);
    } finally {
      db.prepare('UPDATE entries SET record=? WHERE id=?').run(
        prior.record,
        Number(retained.identity.inputEntryId),
      );
      db.close();
      expansion.mockRestore();
    }
  },
  30000,
);
it('refuses completed original delivery when current readonly permission changes after the final Workbench await', async () => {
  const f = await fixture();
  const original = await captureNativeOriginalRequestBookendForProject(f.operation);
  const db = new Database(
    path.join(f.projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
  );
  const prior = db
    .prepare(
      "SELECT permissions_json FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
    )
    .get(original.original.conversationId) as { permissions_json: string };
  let armed = false,
    validations = 0;
  const service = createWorkbenchRecallService({
    read: readWorkbenchRecallSnapshot,
    resolve: async (input) => {
      const result = await f.host.ports.readNativeReadContext!(input);
      if (armed && ++validations === 2)
        db.prepare(
          "UPDATE closure_pi_authority SET permissions_json='[]' WHERE scope='conversation' AND scope_id=?",
        ).run(original.original.conversationId);
      return result;
    },
    story: async (ctx) => {
      const result = await queryStoryHandler(ctx);
      armed = true;
      return result;
    },
    relations: queryRelationsHandler,
    world: queryWorldStateHandler,
  });
  try {
    const result = await service.query(
      { basis: f.basis, requestId: 'readonly-final-await', question: 'needle', totalTokens: 8192 },
      new AbortController().signal,
      () => {},
    );
    expect(validations).toBe(2);
    expect(
      await f.host.ports.readNativeReadContext!({ ...f.operation, source: 'ordinary' }),
    ).toMatchObject({ status: 'unavailable' });
    expect(result).toMatchObject({ status: 'unavailable' });
  } finally {
    db.prepare(
      "UPDATE closure_pi_authority SET permissions_json=? WHERE scope='conversation' AND scope_id=?",
    ).run(prior.permissions_json, original.original.conversationId);
    db.close();
  }
}, 30000);
it('projects exact retained native query evidence and current qualified query/expansion without another model turn', async () => {
  const f = await fixture();
  const before = readFileSync(
    path.join(f.projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
  );
  expect(existsSync(path.join(f.projectPath, LEGACY_WORKSPACE_DIRECTORY_NAME))).toBe(false);
  const read = readWorkbenchRecallSnapshot(f.basis);
  expect(read, JSON.stringify(read)).toMatchObject({
    status: 'ok',
    identity: { operation: f.operation },
    sentCount: 0,
    delivery: 'unknown',
  });
  if (read.status !== 'ok') return;
  const row = read.sources.find((item) => item.handle);
  expect(row, JSON.stringify(read)).toBeDefined();
  expect(row?.fragment).toContain('needle');
  expect(row?.state).toBe('lead');
  expect(read.gaps).toContain('fragment-model-delivery-not-recorded');
  expect(
    readFileSync(
      path.join(f.projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
    ),
  ).toEqual(before);
  const retained = readRetainedWorkbenchRecallEvidence({
    basis: f.basis,
    handle: row!.handle!,
    mode: 'historical',
    nativeToolEntryId: row!.nativeToolEntryId,
  });
  expect(retained).toMatchObject({
    status: 'ok',
    stage: 'retained-fragment',
    modelDelivery: 'not-observed',
  });
  const result = await f.service.query(
    { basis: f.basis, requestId: 'query-1', question: 'needle' },
    new AbortController().signal,
    () => {},
  );
  expect(result, JSON.stringify(result)).toMatchObject({
    status: 'partial',
    question: 'needle',
    counterevidenceStatus: 'not-evaluated',
  });
  if (!('rows' in result)) return;
  expect(result.rows[0].fragment).toContain('needle');
  expect(result.degradation).toContain('vector-runtime-unavailable:fts-only');
  expect(
    await f.service.evidence(
      { basis: f.basis, handle: result.rows[0].handle!, mode: 'current' },
      new AbortController().signal,
      () => {},
    ),
  ).toMatchObject({ status: 'ok', stage: 'expanded' });
  expect(f.calls()).toBe(3);
}, 30000);
it.each(['query', 'evidence', 'attachments'] as const)(
  'refuses index drift after the final Workbench %s context await',
  async (mode) => {
    const f = await fixture();
    const retained = readWorkbenchRecallSnapshot(f.basis);
    if (retained.status !== 'ok') throw new Error(JSON.stringify(retained));
    const handle = retained.sources.find((row) => row.handle)!.handle!;
    let armed = false,
      validations = 0;
    const actualExpand = evidenceAssembly.expandEvidence;
    const expansion = vi
      .spyOn(evidenceAssembly, 'expandEvidence')
      .mockImplementation(async (...args) => {
        const result = await actualExpand(...args);
        armed = true;
        return result;
      });
    const service = createWorkbenchRecallService({
      read: readWorkbenchRecallSnapshot,
      resolve: async (input) => {
        const result = await f.host.ports.readNativeReadContext!(input);
        if (armed && ++validations === (mode === 'query' ? 2 : mode === 'evidence' ? 1 : 3))
          getDb()
            .prepare('UPDATE closure_entry SET body_text = ? WHERE entry_id = ?')
            .run('changed after captured evidence', handle.entryId);
        return result;
      },
      story: async (ctx) => {
        const result = await queryStoryHandler(ctx);
        armed = true;
        return result;
      },
      relations: queryRelationsHandler,
      world: queryWorldStateHandler,
    });
    try {
      if (mode === 'query')
        expect(
          await service.query(
            { basis: f.basis, requestId: 'final-drift', question: 'needle' },
            new AbortController().signal,
            () => {},
          ),
        ).toMatchObject({ status: 'unavailable' });
      else if (mode === 'evidence')
        expect(
          await service.evidence(
            { basis: f.basis, handle, mode: 'current', totalTokens: 8192 },
            new AbortController().signal,
            () => {},
          ),
        ).toMatchObject({ status: 'unavailable' });
      else
        await expect(
          service.attachments(
            f.projectPath,
            f.basis.sessionId,
            [{ type: 'selection', id: 'drift', recallEvidence: { basis: f.basis, handle } }],
            new AbortController().signal,
            () => {},
          ),
        ).rejects.toThrow('read-index-changed');
      expect(validations).toBe(mode === 'query' ? 2 : mode === 'evidence' ? 1 : 3);
      expect(f.calls()).toBe(3);
    } finally {
      expansion.mockRestore();
    }
  },
  30000,
);
it('retains historical text after source drift, refuses old offsets on current source, and never changes the old count', async () => {
  const f = await fixture();
  const read = readWorkbenchRecallSnapshot(f.basis);
  if (read.status !== 'ok') throw new Error(JSON.stringify(read));
  const row = read.sources.find((item) => item.handle)!;
  writeFileSync(
    path.join(f.projectPath, 'chapters/first.md'),
    'New bytes must not be sliced with old offsets.',
  );
  expect(readWorkbenchRecallSnapshot(f.basis)).toEqual(read);
  expect(
    readRetainedWorkbenchRecallEvidence({
      basis: f.basis,
      handle: row.handle!,
      mode: 'historical',
      nativeToolEntryId: row.nativeToolEntryId,
    }),
  ).toMatchObject({ status: 'ok', text: row.fragment });
  expect(
    await f.service.evidence(
      { basis: f.basis, handle: row.handle!, mode: 'current' },
      new AbortController().signal,
      () => {},
    ),
  ).toMatchObject({ status: 'unavailable' });
  const result = await f.service.query(
    { basis: f.basis, requestId: 'query-stale', question: 'preserve original question' },
    new AbortController().signal,
    () => {},
  );
  const current = await f.host.ports.readNativeReadContext!({ ...f.operation, source: 'ordinary' });
  expect(current.status).toBe('unavailable');
  if (current.status === 'qualified')
    throw new Error('physical drift unexpectedly retained current native context');
  expect(current.reason.length).toBeGreaterThan(0);
  expect(result).toMatchObject({
    status: 'unavailable',
    reason: `read-context-unavailable:${current.reason}`,
    requestId: 'query-stale',
    question: 'preserve original question',
  });
  expect(readWorkbenchRecallSnapshot(f.basis)).toEqual(read);
  expect(
    readRetainedWorkbenchRecallEvidence({
      basis: f.basis,
      handle: row.handle!,
      mode: 'historical',
      nativeToolEntryId: row.nativeToolEntryId,
    }),
  ).toMatchObject({ status: 'ok', text: row.fragment });
}, 30000);
it('host replaces only the evidence attachment quote, rejects foreign scope and does not trust renderer source/anchor', async () => {
  const f = await fixture();
  const read = readWorkbenchRecallSnapshot(f.basis);
  if (read.status !== 'ok') throw new Error(JSON.stringify(read));
  const row = read.sources.find((item) => item.handle)!;
  const attachment = {
    type: 'selection',
    id: 'chip',
    label: 'forged title',
    text: 'forged secret',
    sourceType: 'file',
    filePath: 'outside',
    anchor: { quote: 'forged' },
    recallEvidence: { basis: f.basis, handle: row.handle },
  };
  const result = await f.service.attachments(
    f.projectPath,
    f.basis.sessionId,
    [{ type: 'file', id: 'unrelated', label: 'keep' }, attachment],
    new AbortController().signal,
    () => {},
  );
  expect(result?.[0]).toEqual({ type: 'file', id: 'unrelated', label: 'keep' });
  expect(result?.[1]).toMatchObject({
    type: 'selection',
    id: 'chip',
    sourceType: 'chapter',
    chapterId: 'first',
    text: row.fragment,
    anchor: { quote: row.fragment },
  });
  expect(result?.[1]).not.toHaveProperty('filePath');
  await expect(
    f.service.attachments(
      f.projectPath,
      'foreign-session',
      [attachment],
      new AbortController().signal,
      () => {},
    ),
  ).rejects.toThrow('foreign-session');
  writeFileSync(path.join(f.projectPath, 'chapters/first.md'), 'Changed source');
  await expect(
    f.service.attachments(
      f.projectPath,
      f.basis.sessionId,
      [attachment],
      new AbortController().signal,
      () => {},
    ),
  ).rejects.toThrow();
}, 30000);
it('rejects cross-session/entry and malformed schema instead of accepting supplied reports/context', async () => {
  const f = await fixture();
  expect(readWorkbenchRecallSnapshot({ ...f.basis, sessionId: 'foreign' })).toMatchObject({
    status: 'unavailable',
  });
  expect(readWorkbenchRecallSnapshot({ ...f.basis, entryId: '1' })).toMatchObject({
    status: 'unavailable',
  });
  expect(
    workbenchRecallQueryInputSchema.safeParse({
      basis: f.basis,
      requestId: 'q',
      question: 'needle',
      context: { pov: 'author' },
    }).success,
  ).toBe(false);
  expect(workbenchRecallReadResultSchema.safeParse({ status: 'ok', sentCount: 5 }).success).toBe(
    false,
  );
}, 30000);
it('only narrows host H/T, preserves fixed POV, and rejects turning unknown T into latest', async () => {
  const f = await fixture();
  const resolved = await f.host.ports.readNativeReadContext!({
    ...f.operation,
    source: 'ordinary',
  });
  if (resolved.status !== 'qualified') throw new Error(resolved.reason);
  const context = resolved.context;
  expect(
    narrowWorkbenchRecallContext(context, { beforeOrdinal: 0, storyTimeCeiling: 2 }),
  ).toMatchObject({
    h: { targetOrdinal: 0, includeTargetPreEdit: false },
    t: { ceiling: 2 },
    pov: context.pov,
  });
  expect(() => narrowWorkbenchRecallContext(context, { beforeOrdinal: 2 })).toThrow('widened');
  expect(() => narrowWorkbenchRecallContext(context, { storyTimeCeiling: 5 })).toThrow('widened');
  expect(() =>
    narrowWorkbenchRecallContext(
      { ...context, t: { kind: 'unknown', reason: 'not-known' } } as NativeReadContext,
      { storyTimeCeiling: 2 },
    ),
  ).toThrow('widened');
  const result = await f.service.query(
    { basis: f.basis, requestId: 'q-narrow', question: 'needle', narrow: { beforeOrdinal: 0 } },
    new AbortController().signal,
    () => {},
  );
  expect('rows' in result ? result.rows : []).toEqual([]);
}, 30000);
it('cancels the actual handler signal and rejects a late source/caller callback', async () => {
  const f = await fixture();
  const controller = new AbortController();
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const service = createWorkbenchRecallService({
    read: readWorkbenchRecallSnapshot,
    resolve: (input) => f.host.ports.readNativeReadContext!(input),
    story: async (ctx) => {
      entered();
      await new Promise<void>((resolve) =>
        ctx.abort.addEventListener('abort', () => resolve(), { once: true }),
      );
      ctx.abort.throwIfAborted();
      throw new Error('unreachable');
    },
    relations: queryRelationsHandler,
    world: queryWorldStateHandler,
  });
  const pending = service.query(
    { basis: f.basis, requestId: 'q-cancel', question: 'keep this question' },
    controller.signal,
    () => {},
  );
  await started;
  controller.abort();
  expect(await pending).toMatchObject({
    status: 'cancelled',
    requestId: 'q-cancel',
    question: 'keep this question',
  });
  let checks = 0;
  const late = await f.service.query(
    { basis: f.basis, requestId: 'late', question: 'needle' },
    new AbortController().signal,
    () => {
      if (++checks >= 3) throw new Error('caller-changed');
    },
  );
  expect(late).toMatchObject({ status: 'unavailable', reason: 'caller-changed' });
}, 30000);

it('forwards strict qualified field statuses and makes structured proof budget omissions explicit', async () => {
  const f = await fixture();
  const projection = {
    version: 1 as const,
    counterevidenceStatus: 'not-evaluated' as const,
    semanticVerification: 'unverified' as const,
    truncated: false,
    fields: [
      { field: 'location', status: 'absent' as const, reasons: [], claims: [] },
      {
        field: 'intention',
        status: 'unknown' as const,
        reasons: ['no-qualified-claim'],
        claims: [],
      },
    ],
  };
  const make = (fieldEvidence: WorldFieldEvidenceProjection) =>
    createWorkbenchRecallService({
      read: readWorkbenchRecallSnapshot,
      resolve: (input) => f.host.ports.readNativeReadContext!(input),
      story: queryStoryHandler,
      relations: queryRelationsHandler,
      world: async () => ({
        title: 'Qualified world projection',
        output: 'Qualified world projection',
        metadata: {
          ok: true,
          state: { intention: 'state-alone-does-not-prove-support' },
          fieldEvidence,
        },
      }),
    });
  const input = {
    basis: f.basis,
    requestId: 'field-proof',
    question: 'needle',
    world: { subjectId: 'traveler', attrs: ['location', 'intention'] },
    totalTokens: 8192,
  };
  const result = await make(projection).query(input, new AbortController().signal, () => {});
  expect(result).toMatchObject({
    worldFieldEvidence: projection,
    unknownFields: ['intention'],
    counterevidenceStatus: 'not-evaluated',
  });
  const large = {
    ...projection,
    fields: Array.from({ length: 100 }, (_, i) => ({
      field: `field-${i}-${'x'.repeat(400)}`,
      status: 'supported' as const,
      reasons: ['no-qualified-claim'],
      claims: [],
    })),
  };
  const omitted = await make(large).query(
    { ...input, requestId: 'field-budget' },
    new AbortController().signal,
    () => {},
  );
  expect(omitted).toMatchObject({
    status: 'partial',
    gaps: expect.arrayContaining(['world-field-evidence-wire-budget-omission']),
  });
  expect('worldFieldEvidence' in omitted).toBe(false);
}, 30000);

it.each(['current', 'historical'] as const)(
  'budgets the complete %s evidence envelope with genuine long project paths',
  async (mode) => {
    const normal = await fixture();
    const normalRead = readWorkbenchRecallSnapshot(normal.basis);
    if (normalRead.status !== 'ok') throw new Error(JSON.stringify(normalRead));
    const normalRow = normalRead.sources.find((row) => row.handle)!;
    const request = (basis: typeof normal.basis, row: typeof normalRow, totalTokens: number) => ({
      basis,
      handle: row.handle!,
      nativeToolEntryId: row.nativeToolEntryId,
      mode,
      totalTokens,
    });
    const positive = await normal.service.evidence(
      request(normal.basis, normalRow, 8192),
      new AbortController().signal,
      () => {},
    );
    expect(positive).toMatchObject({ status: 'ok', mode });
    const deep = await fixture(true);
    const deepRead = readWorkbenchRecallSnapshot(deep.basis);
    if (deepRead.status !== 'ok') throw new Error(JSON.stringify(deepRead));
    const deepRow = deepRead.sources.find((row) => row.handle)!;
    expect(deep.basis.projectPath.length).toBeGreaterThan(normal.basis.projectPath.length);
    expect(
      await deep.service.evidence(
        request(deep.basis, deepRow, 512),
        new AbortController().signal,
        () => {},
      ),
    ).toMatchObject({ status: 'unavailable', reason: 'recall-evidence-response-budget-exceeded' });
    expect(
      await deep.service.evidence(
        request(deep.basis, deepRow, 8192),
        new AbortController().signal,
        () => {},
      ),
    ).toMatchObject({ status: 'ok', mode });
  },
  60000,
);

it('CR163 identifiable async consumers are refused before invocation and callable/object thenables retain CR140 refusal', async () => {
  const f = await fixture();
  const read = readWorkbenchRecallSnapshot(f.basis);
  if (read.status !== 'ok') throw new Error('missing retained recall identity');
  const resolved = await f.host.ports.readNativeReadContext!({
    ...f.operation,
    source: 'ordinary',
  });
  if (resolved.status !== 'qualified') throw new Error('missing qualified context');
  const items = [{ identity: read.identity, context: resolved.context, sourceQualifications: [] }];
  let invoked = 0;
  const asyncConsumer = async () => {
    invoked++;
    return 'provider-started';
  };
  const compileTimeSynchronousConsumerContract = () => {
    // @ts-expect-error Public main seam rejects a Promise-returning consumer statically.
    return f.host.withCurrentRecallReadSet(items, asyncConsumer);
  };
  void compileTimeSynchronousConsumerContract;
  await expect(
    f.host.withCurrentRecallReadSet(items, asyncConsumer as unknown as () => unknown),
  ).rejects.toThrow('consume-async-refused');
  expect(invoked).toBe(0);
  for (const outcome of [
    { then: (ok: () => void) => ok() },
    Object.assign(() => undefined, { then: (ok: () => void) => ok() }),
  ]) {
    await expect(
      f.host.withCurrentRecallReadSet(items, () => {
        invoked++;
        return outcome as unknown;
      }),
    ).rejects.toThrow('consume-async-refused');
  }
  expect(invoked).toBe(2);
}, 30_000);

it('CR152 the collective seam refuses physical drift after async qualification before consuming any item', async () => {
  const f = await fixture(),
    read = readWorkbenchRecallSnapshot(f.basis);
  if (read.status !== 'ok') throw new Error('missing retained identity');
  const resolved = await f.host.ports.readNativeReadContext!({
    ...f.operation,
    source: 'ordinary',
  });
  if (resolved.status !== 'qualified') throw new Error('missing qualified context');
  const items = [{ identity: read.identity, context: resolved.context, sourceQualifications: [] }];
  expect(await f.host.withCurrentRecallReadSet(items, () => 'current')).toBe('current');
  writeFileSync(
    path.join(f.projectPath, 'chapters/first.md'),
    'External bytes after qualification',
  );
  const consume = vi.fn(() => 'must not consume');
  await expect(f.host.withCurrentRecallReadSet(items, consume)).rejects.toThrow(
    'native-chapter-source-prior-chapter-drift',
  );
  expect(consume).not.toHaveBeenCalled();
}, 30_000);

async function qualifiedGlobalRead(projectPath: string) {
  const allocated = globalFixture(),
    owner = await bootGlobal(allocated.roots);
  materialOwnerLane.bindGlobalMaterialOwner(owner);
  allowPath(allocated.home);
  const raw = '第一章 回忆来源\n' + '已准入的全局来源保持真实归属。'.repeat(200);
  writeFileSync(path.join(allocated.roots.materialsRoot, 'recall-source.txt'), raw);
  const registered = await materialOwnerLane.registerMaterial(
    { scope: 'global' },
    'recall-source.txt',
    {
      globalCapture: owner.captureAuthorizationForMainFrame(mainFrame().event),
    },
  );
  if (!registered.materialId) throw new Error('missing global recall source');
  const observed = observeSourceLive(projectPath, {
    work: { namespace: 'global' },
    domain: 'material',
    sourceId: registered.materialId,
  });
  if (!observed.ok) throw new Error(observed.message);
  const qualification = await qualifySource({
    projectPath,
    ref: observed.observation.ref,
    signal: new AbortController().signal,
  });
  if (qualification.status !== 'current') throw new Error('global source did not qualify');
  return { ...allocated, owner, qualification, ref: observed.observation.ref };
}

it('CR152 final whole-set consumption rechecks a real global owner captured before the queued native transaction', async () => {
  const f = await fixture(),
    read = readWorkbenchRecallSnapshot(f.basis);
  if (read.status !== 'ok') throw new Error('missing retained identity');
  const resolved = await f.host.ports.readNativeReadContext!({
    ...f.operation,
    source: 'ordinary',
  });
  if (resolved.status !== 'qualified') throw new Error('missing qualified context');
  const global = await qualifiedGlobalRead(f.projectPath);
  try {
    global.owner.sealForMaintenance();
    const consume = vi.fn(() => 'must not consume');
    await expect(
      f.host.withCurrentRecallReadSet(
        [
          {
            identity: read.identity,
            context: resolved.context,
            sourceQualifications: [global.qualification],
          },
        ],
        consume,
      ),
    ).rejects.toThrow('owner-sealed');
    expect(consume).not.toHaveBeenCalled();
  } finally {
    await global.owner.closeForMaintenance();
  }
}, 30_000);

it('H-C4 collective consume retains the asynchronously qualified global incarnation across detach and same-binding reopen even when context refs omit it', async () => {
  const f = await fixture(),
    read = readWorkbenchRecallSnapshot(f.basis);
  if (read.status !== 'ok') throw new Error('missing retained identity');
  const resolved = await f.host.ports.readNativeReadContext!({
    ...f.operation,
    source: 'ordinary',
  });
  if (resolved.status !== 'qualified') throw new Error('missing qualified context');
  const global = await qualifiedGlobalRead(f.projectPath);
  let reopened: Awaited<ReturnType<typeof openGlobalMaterialOwner>> | undefined;
  // This context was rebuilt from the project producer and contains no global ref;
  // the successful observer record is retained independently by the main caller.
  const items = [
    {
      identity: read.identity,
      context: resolved.context,
      sourceQualifications: [global.qualification],
    },
  ];
  try {
    expect(await f.host.withCurrentRecallReadSet(items, () => 'qualified-A')).toBe('qualified-A');
    await global.owner.closeForMaintenance();
    expect(materialOwnerLane.currentGlobalMaterialOwnerBinding()).toBeUndefined();
    const consume = vi.fn(() => 'must not consume');
    await expect(f.host.withCurrentRecallReadSet(items, consume)).rejects.toThrow('owner-sealed');
    expect(consume).not.toHaveBeenCalled();
    expect(
      await f.host.withCurrentRecallReadSet(
        [{ identity: read.identity, context: resolved.context, sourceQualifications: [] }],
        () => 'project-only',
      ),
    ).toBe('project-only');
    reopened = await openGlobalMaterialOwner(global.owner.binding, { roots: global.roots });
    materialOwnerLane.bindGlobalMaterialOwner(reopened);
    expect(reopened.binding).toEqual(global.owner.binding); // Same DTO is still a different incarnation.
    await expect(f.host.withCurrentRecallReadSet(items, consume)).rejects.toThrow('owner-sealed');
    expect(consume).not.toHaveBeenCalled();
    const fresh = await qualifySource({
      projectPath: f.projectPath,
      ref: global.ref,
      signal: new AbortController().signal,
    });
    expect(fresh.status).toBe('current');
    expect(
      await f.host.withCurrentRecallReadSet(
        [{ identity: read.identity, context: resolved.context, sourceQualifications: [fresh] }],
        () => 'qualified-B',
      ),
    ).toBe('qualified-B');
  } finally {
    await reopened?.closeForMaintenance();
    await global.owner.closeForMaintenance();
  }
}, 30_000);

it('R6 current qualified context returns partial gaps when only a derived retrieval candidate is stale', async () => {
  const f = await fixture(),
    historical = readWorkbenchRecallSnapshot(f.basis);
  if (historical.status !== 'ok') throw new Error('missing historical fixture');
  // Stale derived index bytes, with unchanged physical source/native context.
  getDb()
    .prepare(
      "UPDATE closure_entry SET body_text=?,index_text=? WHERE project_id=? AND source_kind='chapter'",
    )
    .run(
      'needle from a stale derived index',
      'needle from a stale derived index',
      getProject(f.projectPath)!.projectId,
    );
  const current = await f.host.ports.readNativeReadContext!({ ...f.operation, source: 'ordinary' });
  expect(current.status).toBe('qualified');
  const result = await f.service.query(
    { basis: f.basis, requestId: 'qualified-stale-index', question: 'needle', totalTokens: 8192 },
    new AbortController().signal,
    () => {},
  );
  expect(result).toMatchObject({
    status: 'partial',
    requestId: 'qualified-stale-index',
    question: 'needle',
    rows: [],
  });
  if (!('gaps' in result)) throw new Error('qualified partial result missing gaps');
  expect(result.gaps.length).toBeGreaterThan(0);
  expect(readWorkbenchRecallSnapshot(f.basis)).toEqual(historical);
  expect(f.calls()).toBe(3);
}, 30000);

it('retains the actual parent preview with its smaller qualified anchor after a source-captured ordinary reply', async () => {
  const text = '开'.repeat(485) + 'needle PARENT ACROSS CHUNK ' + '后'.repeat(200);
  const f = await fixture(false, text);
  const snapshot = readWorkbenchRecallSnapshot(f.basis);
  expect(snapshot.status).toBe('ok');
  if (snapshot.status !== 'ok') throw new Error(JSON.stringify(snapshot));
  const row = snapshot.sources.find((item) => item.handle);
  expect(row, JSON.stringify(snapshot)).toBeDefined();
  const handle = row!.handle!;
  expect(row!.fragment).toContain('needle PARENT ACROSS CHUNK');
  expect(row!.fragment!.length).toBeGreaterThan(handle.charEnd - handle.charStart);
  expect(
    readRetainedWorkbenchRecallEvidence({
      basis: f.basis,
      handle,
      mode: 'historical',
      nativeToolEntryId: row!.nativeToolEntryId,
    }),
  ).toMatchObject({ status: 'ok', text: row!.fragment });
  const current = await f.service.query(
    { basis: f.basis, requestId: 'postturn-parent', question: 'needle', totalTokens: 8192 },
    new AbortController().signal,
    () => {},
  );
  expect(
    'rows' in current &&
      current.rows.some((item) => item.fragment?.includes('needle PARENT ACROSS CHUNK')),
  ).toBe(true);
  expect(
    await f.service.evidence(
      { basis: f.basis, handle, mode: 'current', totalTokens: 8192 },
      new AbortController().signal,
      () => {},
    ),
  ).toMatchObject({ status: 'ok', stage: 'expanded' });
  const attachments = await f.service.attachments(
    f.projectPath,
    f.basis.sessionId,
    [
      {
        type: 'selection',
        id: 'parent',
        label: 'untrusted',
        text: 'forged',
        recallEvidence: { basis: f.basis, handle },
      },
    ],
    new AbortController().signal,
    () => {},
  );
  expect(attachments?.[0]).toMatchObject({
    text: text.slice(handle.charStart, handle.charEnd),
    anchor: { quote: text.slice(handle.charStart, handle.charEnd) },
  });
  expect(f.calls()).toBe(3);
  writeFileSync(
    path.join(f.projectPath, 'chapters/first.md'),
    'replacement source must not receive old offsets',
  );
  expect(
    readRetainedWorkbenchRecallEvidence({
      basis: f.basis,
      handle,
      mode: 'historical',
      nativeToolEntryId: row!.nativeToolEntryId,
    }),
  ).toMatchObject({ status: 'ok', text: row!.fragment });
  expect(
    await f.service.evidence(
      { basis: f.basis, handle, mode: 'current' },
      new AbortController().signal,
      () => {},
    ),
  ).toMatchObject({ status: 'unavailable' });
}, 30000);

it.each([false, true])(
  'retains actual summary revision and partial state through post-turn recall: truncated=%s',
  async (truncated) => {
    const f = await fixture(false, undefined, truncated);
    const result = await f.service.query(
      { basis: f.basis, requestId: 'summary-postturn', question: 'needle', totalTokens: 8192 },
      new AbortController().signal,
      () => {},
    );
    expect('rows' in result, JSON.stringify(result)).toBe(true);
    if (!('rows' in result)) throw new Error(JSON.stringify(result));
    const row = result.rows.find((item) => item.domain === 'derived-chapter-summary');
    if (truncated) {
      expect(row).toBeUndefined();
      expect(result.gaps).toContain('summary-producer-partial:1');
    } else {
      const resolved = await f.host.ports.readNativeReadContext!({
        ...f.operation,
        source: 'ordinary',
      });
      if (resolved.status !== 'qualified') throw new Error(resolved.reason);
      const projectId = getProject(path.resolve(f.projectPath))!.projectId;
      const observed = observeSourceLive(f.projectPath, {
        work: { namespace: 'project', registryId: projectId, workId: resolved.context.workId },
        domain: 'chapter-summary',
        sourceId: 'ep-a',
      });
      if (!observed.ok) throw new Error(observed.message);
      expect(row?.revision).toBe(observed.observation.ref.revision);
      expect(row?.revision).toBeDefined();
      expect(row?.fragment).toContain('qualified derived summary');
    }
    expect(f.calls()).toBe(3);
  },
  30000,
);
