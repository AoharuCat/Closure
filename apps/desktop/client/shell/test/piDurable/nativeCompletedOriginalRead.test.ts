import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import {
  episodeOutlinesSchema,
  type ModelRef,
  type NativeReadContext,
} from '@closure/shared-contracts';

vi.mock('electron', () => ({
  app: { getPath: () => process.env.APPDATA!, isPackaged: false },
  ipcMain: { handle: vi.fn() },
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: (ref: ModelRef) => ({
      ...ref,
      protocol: 'openai-compatible',
      baseUrl: 'http://owned.invalid',
      apiKey: 'offline',
      capability: 'text',
    }),
    resolveEmbeddingModel: () => null,
    resolveRerankModel: () => null,
    handleGenerateText: () => {
      throw new Error('unexpected provider');
    },
    handleGenerateTextStream: () => {
      throw new Error('unexpected provider');
    },
  })),
);
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import { closeDb } from '@closure/storage-engine/db';
import { reindexChapter } from '../../main/db/chapterChunkIndexer';
import { queryStoryHandler } from '../../main/ipc/toolHandlers/closureHandlers';
import { captureNativeAuthorOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { captureNativeOrdinarySource } from '../../main/runtime/piDurable/nativeOrdinarySource';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { rmBestEffort } from '../rmBestEffort';
import * as nativeSources from '../../main/runtime/nativeChapterSourceReceipt';

const hosts: ClosureDialogueHost[] = [];
const roots: string[] = [];
afterEach(async () => {
  while (hosts.length) await hosts.pop()!.close();
  closeDb();
  while (roots.length) {
    const root = roots.pop()!;
    revokePath(root);
    rmBestEffort(root);
  }
});

// Same native producer/question/source route as Task4's read-only failing fixture.
// Only the external model transport is synthetic; source qualification is real.
async function original(options: { holdLater?: boolean } = {}) {
  const projectPath = mkdtempSync(path.join(tmpdir(), 'original-read-'));
  roots.push(projectPath);
  allowPath(projectPath);
  const doc = createEmptyProjectDocument('Original reading');
  doc.episode_outlines = episodeOutlinesSchema.parse([
    { id: 'ep-a', index: 7, title: 'Earlier' },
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
  mkdirSync(path.join(projectPath, 'chapters'));
  writeFileSync(
    path.join(projectPath, 'chapters/first.md'),
    'The sealed letter contains needle evidence.',
  );
  writeFileSync(path.join(projectPath, 'chapters/target.md'), 'Future target secret.');
  ensureProject({
    name: 'Original reading',
    type: 'novel',
    localFingerprint: projectPath,
    path: projectPath,
  });
  await reindexChapter(getProject(projectPath)!.projectId, projectPath, 'first', {
    resolveModel: () => null,
  });
  const operation = { projectPath, sessionId: 'original-session', originalRequestId: 'original-A' };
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
  const question = { question: 'Choose exact reading scope', readContextChoices: choices };
  const tools = ['ask_author', 'query_story'].map((id) => ({
    id,
    description: id,
    parametersJson: { type: 'object' },
  }));
  let calls = 0,
    laterChecks = 0;
  let releaseLater!: () => void, enterLater!: () => void;
  const laterGate = new Promise<void>((resolve) => {
    releaseLater = resolve;
  });
  const laterEntered = new Promise<void>((resolve) => {
    enterLater = resolve;
  });
  const gateway = createGatewayModels({
    gatewayDispatch: async () => {
      calls++;
      if (options.holdLater && calls === 4) {
        enterLater();
        await laterGate;
      }
      return {
        model: calls > 3 ? 'later-model' : 'bounded',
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
                      ? question
                      : { query: 'needle', total_tokens: 8192, output_reserve: 128 },
                  ),
                },
              ],
            }
          : {}),
      };
    },
  });
  for (const modelId of ['bounded', 'later-model'])
    gateway.setModelHardLimits('owned', modelId, {
      version: 1,
      provenance: 'original-read-fixture',
      contextWindow: 32768,
      maxOutputTokens: 4096,
    });
  const host = await openClosureDialogueHost({
    projectPath,
    gateway,
    runBudgetPlans: { resolve: () => ({ ceilingTokens: 100000 }) },
  });
  hosts.push(host);
  const capture = captureNativeAuthorOperation(
    { projectPath, permissionMode: 'discussion', tools, roleToolCandidates: {} },
    { planId: 'owned' },
    () => ({ ceilingTokens: 100000 }),
  );
  if (!capture) throw new Error('genuine original capture required');
  captureNativeOrdinarySource(capture, projectPath);
  const resolve = async (): Promise<NativeReadContext> => {
    const result = await host.ports.readNativeReadContext!({ ...operation, source: 'ordinary' });
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'qualified' });
    if (result.status !== 'qualified') throw new Error(result.reason);
    return result.context;
  };
  const read = async () =>
    queryStoryHandler({
      projectDir: projectPath,
      sessionId: operation.sessionId,
      params: { query: 'needle', total_tokens: 8192, output_reserve: 128 },
      abort: new AbortController().signal,
      readContext: await resolve(),
      validateReadContext: async () => {
        await resolve();
      },
    });
  expect(
    await host.ports.runNativeTurn(
      {
        ...operation,
        requestId: operation.originalRequestId,
        userContent: 'Find prior evidence.',
        permissionMode: 'discussion',
        modelRef: { keyId: 'owned', modelId: 'bounded' },
        tools,
        operationCapture: capture,
        runPlan: { planId: 'owned' },
        maxRounds: 4,
        abort: new AbortController().signal,
        onEvent: () => {},
      },
      async (call) => {
        if (call.toolName === 'ask_author') {
          const published = await host.ports.publishNativeReadContextQuestion!({
            operation,
            toolOccurrence: {
              kind: 'live-tool',
              sourceMessageId: call.sourceMessageId,
              callIndex: call.callIndex,
              callId: call.callId,
              toolName: call.toolName,
            },
            params: call.args,
            questionId: 'read-context:original',
            choices,
          });
          const answer = {
            kind: 'candidate' as const,
            index: 0,
            text: published.candidates[0].headline,
          };
          await host.ports.answerNativeReadContextQuestion!({
            projectPath,
            sessionId: operation.sessionId,
            ref: published.ref,
            answer,
          });
          return { output: 'Selected exact host scope', metadata: { authorAnswer: answer } };
        }
        return read();
      },
    ),
  ).toMatchObject({ status: 'completed' });
  const bookend = host.captureOriginalRequestBookend(operation);
  const later = new AbortController();
  const createValidator = nativeSources.createNativeChapterSourceValidator;
  const observing = options.holdLater
    ? vi
        .spyOn(nativeSources, 'createNativeChapterSourceValidator')
        .mockImplementation(async (input) => {
          const validator = await createValidator(input);
          return {
            ...validator,
            validateSource: async () => {
              laterChecks++;
              await validator.validateSource();
            },
          };
        })
    : undefined;
  const startLater = () => {
    const laterCapture = options.holdLater
      ? captureNativeAuthorOperation(
          { projectPath, permissionMode: 'discussion', tools, roleToolCandidates: {} },
          { planId: 'owned' },
          () => ({ ceilingTokens: 100000 }),
        )
      : undefined;
    if (options.holdLater && !laterCapture) throw new Error('genuine B capture required');
    if (laterCapture) captureNativeOrdinarySource(laterCapture, projectPath);
    return host.ports.runNativeTurn(
      {
        ...operation,
        requestId: 'later-B',
        userContent: 'Later independent input',
        permissionMode: 'discussion',
        thinkingLevel: 'low',
        modelRef: { keyId: 'owned', modelId: 'later-model' },
        tools: laterCapture ? tools : [],
        maxRounds: 1,
        abort: later.signal,
        ...(laterCapture ? { operationCapture: laterCapture, runPlan: { planId: 'owned' } } : {}),
        onEvent: () => {},
      },
      async () => {
        throw new Error('no tools');
      },
    );
  };
  const next = async () => {
    expect(await startLater()).toMatchObject({ status: 'completed' });
    later.abort();
  };
  return {
    projectPath,
    operation,
    host,
    resolve,
    read,
    bookend,
    next,
    calls: () => calls,
    startLater,
    later,
    laterEntered,
    releaseLater,
    stopObserving: () => observing?.mockRestore(),
    laterChecks: () => laterChecks,
  };
}

it('completed original A executes real ordinary context and source reads after independent B completes and aborts', async () => {
  const f = await original();
  const before = await f.resolve();
  await f.next();
  f.bookend.assertCurrent();
  expect(await f.resolve()).toEqual(before);
  const result = await f.read();
  f.bookend.assertCurrent();
  expect(result.output).toContain('needle');
  expect(f.calls()).toBe(4);
}, 30000);

it.each(['source', 'permission', 'input-identity', 'producer'] as const)(
  'completed original still refuses actual %s drift after B',
  async (change) => {
    const f = await original();
    await f.next();
    const db = new Database(path.join(f.projectPath, '.closure/runtime/pi-durable.sqlite'));
    try {
      if (change === 'source')
        writeFileSync(path.join(f.projectPath, 'chapters/first.md'), 'Changed original source.');
      else if (change === 'permission')
        db.prepare(
          "UPDATE closure_pi_authority SET permissions_json='[]' WHERE scope='conversation' AND scope_id=?",
        ).run(f.bookend.original.conversationId);
      else {
        const table = change === 'producer' ? 'tasks' : 'entries';
        const id =
          change === 'producer' ? f.bookend.original.taskId : f.bookend.original.inputEntryId;
        const row = db.prepare(`SELECT record FROM ${table} WHERE id=?`).get(id) as {
          record: string;
        };
        const value = JSON.parse(row.record);
        if (change === 'producer') value.abortRequested = true;
        else value.id++;
        db.prepare(`UPDATE ${table} SET record=? WHERE id=?`).run(JSON.stringify(value), id);
      }
      expect(
        await f.host.ports.readNativeReadContext!({ ...f.operation, source: 'ordinary' }),
      ).toMatchObject({ status: 'unavailable' });
      expect(f.calls()).toBe(4);
    } finally {
      db.close();
    }
  },
  30000,
);

it('completed original final delivery refuses readonly revocation after the last actual ordinary context await', async () => {
  const f = await original();
  const db = new Database(path.join(f.projectPath, '.closure/runtime/pi-durable.sqlite'));
  const prior = db
    .prepare(
      "SELECT permissions_json FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
    )
    .get(f.bookend.original.conversationId) as { permissions_json: string };
  let validations = 0,
    published = false;
  try {
    const sourceResult = await f.read();
    expect(sourceResult.output).toContain('needle');
    // Same two actual final context validations as the Task4 consumer. Revoke
    // synchronously after the final native read resolves, before final delivery.
    const validate = async () => {
      const result = await f.host.ports.readNativeReadContext!({
        ...f.operation,
        source: 'ordinary',
      });
      expect(result).toMatchObject({ status: 'qualified' });
      if (++validations === 2)
        db.prepare(
          "UPDATE closure_pi_authority SET permissions_json='[]' WHERE scope='conversation' AND scope_id=?",
        ).run(f.bookend.original.conversationId);
    };
    await validate();
    await validate();
    expect(validations).toBe(2);
    expect(
      await f.host.ports.readNativeReadContext!({ ...f.operation, source: 'ordinary' }),
    ).toMatchObject({ status: 'unavailable' });
    expect(() => {
      f.bookend.assertCurrent();
      published = true;
    }).toThrow('admission-authority(policy-denied)');
    expect(published).toBe(false);
    expect(() => f.host.captureOriginalRequestBookend(f.operation)).toThrow(
      'admission-authority(policy-denied)',
    );
    expect(f.calls()).toBe(3);
  } finally {
    db.prepare(
      "UPDATE closure_pi_authority SET permissions_json=? WHERE scope='conversation' AND scope_id=?",
    ).run(prior.permissions_json, f.bookend.original.conversationId);
    db.close();
  }
}, 30000);

it('completed original pins current read policy without borrowing later input model or cancellation state', async () => {
  const f = await original();
  await f.next();
  f.bookend.assertCurrent();
  const db = new Database(path.join(f.projectPath, '.closure/runtime/pi-durable.sqlite'));
  const prior = db
    .prepare(
      "SELECT permissions_json FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
    )
    .get(f.bookend.original.conversationId) as { permissions_json: string };
  try {
    await f.read();
    db.prepare(
      "UPDATE closure_pi_authority SET permissions_json='[\"readonly\"]' WHERE scope='conversation' AND scope_id=?",
    ).run(f.bookend.original.conversationId);
    // The new policy still permits a fresh read/capture of the SAME original A;
    // it cannot silently replace the policy captured before this consumer await.
    await f.resolve();
    f.host.captureOriginalRequestBookend(f.operation).assertCurrent();
    expect(() => f.bookend.assertCurrent()).toThrow('native-original-request-bookend-changed');
    expect(f.calls()).toBe(4);
  } finally {
    db.prepare(
      "UPDATE closure_pi_authority SET permissions_json=? WHERE scope='conversation' AND scope_id=?",
    ).run(prior.permissions_json, f.bookend.original.conversationId);
    db.close();
  }
}, 30000);

it('native review repair keeps completed A qualified while genuine B owns an active source validator', async () => {
  const f = await original({ holdLater: true });
  const before = await f.resolve();
  const running = f.startLater();
  const settled = running.then(
    (value) => ({ value }),
    (error) => ({ error: error as unknown }),
  );
  try {
    await Promise.race([
      f.laterEntered,
      settled.then((result) => {
        throw new Error('B ended before controlled model hold: ' + JSON.stringify(result));
      }),
    ]);
    f.stopObserving();
    expect(f.calls()).toBe(4);
    expect(f.laterChecks()).toBeGreaterThan(0);
    const checks = f.laterChecks();
    expect(await f.resolve()).toEqual(before);
    expect((await f.read()).output).toContain('needle');
    f.bookend.assertCurrent();
    expect(f.laterChecks()).toBe(checks);
    // B is still held in its real model dispatch when its actual originating
    // signal aborts. A's completed identity must never adopt B's cancellation.
    f.later.abort(new Error('owned active B stop'));
    f.bookend.assertCurrent();
    expect(await f.resolve()).toEqual(before);
    expect((await f.read()).output).toContain('needle');
    f.bookend.assertCurrent();
    expect(f.laterChecks()).toBe(checks);
  } finally {
    f.stopObserving();
    f.releaseLater();
    await settled;
  }
  expect(await settled).toMatchObject({ value: { status: 'aborted' } });
  expect(f.calls()).toBe(4);
});
it('native review repair distinguishes malformed persisted read policy and still denies final delivery', async () => {
  const f = await original();
  const db = new Database(path.join(f.projectPath, '.closure/runtime/pi-durable.sqlite'));
  const prior = db
    .prepare(
      "SELECT permissions_json FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
    )
    .get(f.bookend.original.conversationId) as { permissions_json: string };
  try {
    db.prepare(
      "UPDATE closure_pi_authority SET permissions_json='{' WHERE scope='conversation' AND scope_id=?",
    ).run(f.bookend.original.conversationId);
    let failure: unknown;
    try {
      f.bookend.assertCurrent();
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({
      code: 'policy-denied',
      detail: 'native-original-request-read-policy-malformed',
    });
    expect(() => f.host.captureOriginalRequestBookend(f.operation)).toThrow(
      'native-original-request-read-policy-malformed',
    );
    expect(f.calls()).toBe(3);
  } finally {
    db.prepare(
      "UPDATE closure_pi_authority SET permissions_json=? WHERE scope='conversation' AND scope_id=?",
    ).run(prior.permissions_json, f.bookend.original.conversationId);
    db.close();
  }
});
