import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { PiNativeToolCall, PiNativeTurnInput } from '@closure/shared-contracts';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
const transport = vi.hoisted(() => ({ generate: undefined as (() => unknown) | undefined }));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: (ref: { keyId: string; modelId: string }) => ({
      ...ref,
      protocol: 'openai-compatible',
    }),
    handleGenerateText: () => {
      throw new Error('unexpected physical transport');
    },
    handleGenerateTextStream: () => {
      if (!transport.generate) throw new Error('unexpected physical transport');
      return transport.generate();
    },
  })),
);
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import * as factory from '@closure/pi-runtime-host/runtime/piDurable/factory';
import {
  captureNativeOriginalRequestBookendForProject,
  captureResearchToolParentForProject,
  ensureDialogueHost,
  closeDialogueHostsForProject,
} from '../../main/runtime/piDurable/dialogueHostRegistry';
import {
  captureNativeOriginalRequestBookend,
  type NativeOriginalRequestBookend,
  type NativeOriginalRequestParent,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestBookend';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import { closeDb } from '@closure/storage-engine/db';
import { rmBestEffort } from '../rmBestEffort';
const root = mkdtempSync(
  join(process.env.NATIVE_ORIGINAL_BOOKEND_FIXTURE_ROOT ?? tmpdir(), 'original-cancel-bookend-'),
);
allowPath(root);
const hosts: ClosureDialogueHost[] = [];
const registeredProjects: string[] = [];
const modelRef = { keyId: 'original-bookend', modelId: 'synthetic-model' };
afterEach(async () => {
  while (hosts.length) await hosts.pop()!.close();
  while (registeredProjects.length) await closeDialogueHostsForProject(registeredProjects.pop()!);
  transport.generate = undefined;
  vi.restoreAllMocks();
});
afterAll(() => {
  closeDb();
  revokePath(root);
  rmBestEffort(root);
});
function turn(projectPath: string, requestId: string): PiNativeTurnInput {
  return {
    projectPath,
    sessionId: 'original-session',
    requestId,
    modelRef,
    userContent: 'synthetic native original',
    // Read-bookend fixture: explicit native discussion permission mode.
    tools: [],
    maxRounds: 2,
    permissionMode: 'discussion',
    abort: new AbortController().signal,
    onEvent: () => {},
  };
}
it('old completed original stays current after a newer legitimate request without acquiring its generation', async () => {
  const projectPath = join(root, 'completed');
  let calls = 0;
  const gateway = createGatewayModels({
    gatewayDispatch: async () => {
      calls++;
      return {
        model: modelRef.modelId,
        text: 'completed',
        finishReason: 'stop',
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      };
    },
  });
  const host = await openClosureDialogueHost({ projectPath, gateway });
  hosts.push(host);
  expect(
    await host.ports.runNativeTurn(turn(projectPath, 'A'), async () => {
      throw new Error('no tools');
    }),
  ).toMatchObject({ status: 'completed' });
  const bookend = captureNativeOriginalRequestBookend({
    projectPath,
    sessionId: 'original-session',
    originalRequestId: 'A',
  });
  bookend.assertCurrent();
  expect(
    await host.ports.runNativeTurn(
      {
        ...turn(projectPath, 'B'),
        modelRef: { ...modelRef, modelId: 'later-different-model' },
        userContent: 'later different input',
        thinkingLevel: 'low',
      },
      async () => {
        throw new Error('no tools');
      },
    ),
  ).toMatchObject({ status: 'completed' });
  await Promise.resolve(); // Consumer's final asynchronous step.
  bookend.assertCurrent();
  expect(bookend.original.originalRequestId).toBe('A');
  expect(calls).toBe(2);
  expect(() =>
    captureNativeOriginalRequestBookend({
      projectPath,
      sessionId: 'original-session',
      originalRequestId: 'A',
      actor: 'foreign-author',
    }),
  ).toThrow();
});
function gate() {
  let release!: () => void;
  return {
    waiting: new Promise<void>((resolve) => {
      release = resolve;
    }),
    release: () => release(),
  };
}
async function liveOriginal(
  name: string,
  failure?: 'capture' | 'model',
  registry = false,
  options: { parent?: boolean; card?: boolean } = {},
) {
  const projectPath = join(root, name);
  let calls = 0,
    runtime!: factory.ClosurePiDurableRuntime;
  const actual = factory.openClosurePiDurableRuntime;
  vi.spyOn(factory, 'openClosurePiDurableRuntime').mockImplementation(async (options) => {
    runtime = await actual(options);
    return runtime;
  });
  const lastAwait = gate();
  const nextModel = gate(),
    finishModel = gate(),
    toolAbort = new AbortController();
  let parent: NativeOriginalRequestParent | undefined;
  let browserParent: Awaited<ReturnType<typeof captureResearchToolParentForProject>> | undefined;
  let entered!: (bookend: NativeOriginalRequestBookend) => void,
    rejectCapture!: (error: unknown) => void;
  const captured = new Promise<NativeOriginalRequestBookend>((resolve, reject) => {
    entered = resolve;
    rejectCapture = reject;
  });
  const dispatch = async () => {
    calls++;
    if (failure === 'model') throw new Error('synthetic-original-model-failure');
    if (calls > 1) {
      if (options.parent) {
        nextModel.release();
        await finishModel.waiting;
      }
      return {
        model: modelRef.modelId,
        text: 'fixture stops after one tool',
        finishReason: 'stop' as const,
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      };
    }
    return {
      model: modelRef.modelId,
      text: '',
      finishReason: 'tool_use' as const,
      toolCalls: [{ id: 'read-call', name: 'read_file', arguments: '{}' }],
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    };
  };
  const gateway = createGatewayModels({ gatewayDispatch: dispatch });
  if (registry) {
    transport.generate = dispatch;
    mkdirSync(projectPath);
    saveProject(projectPath, createEmptyProjectDocument(name, 'novel'));
    ensureProject({ name, type: 'novel', localFingerprint: projectPath, path: projectPath });
  }
  const host = registry
    ? await ensureDialogueHost(projectPath)
    : await openClosureDialogueHost({ projectPath, gateway });
  hosts.push(host);
  if (registry) registeredProjects.push(projectPath);
  const origin = new AbortController();
  const input = {
    ...turn(projectPath, options.card ? 'card:research-card:inspect' : 'source-B'),
    ...(options.card ? { sessionId: 'research-card' } : {}),
    abort: origin.signal,
    tools: [
      {
        id: 'read_file',
        description: 'Synthetic source read',
        parametersJson: { type: 'object', properties: {} },
      },
    ],
  };
  const execute = async (call: PiNativeToolCall) => {
    try {
      if (failure === 'capture') throw new Error('synthetic-original-capture-failure');
      const locator = {
        projectPath,
        sessionId: input.sessionId,
        originalRequestId: input.requestId,
        toolOccurrence: {
          kind: 'live-tool' as const,
          sourceMessageId: call.sourceMessageId,
          callId: call.callId,
          callIndex: call.callIndex,
          toolName: call.toolName,
        },
      };
      const bookend = registry
        ? await captureNativeOriginalRequestBookendForProject(locator)
        : host.captureOriginalRequestBookend(locator);
      if (options.parent) {
        parent = await host.captureOriginalRequestParentQueued(locator);
        if (registry)
          browserParent = await captureResearchToolParentForProject({
            projectDir: projectPath,
            sessionId: 'outer-ui-session',
            params: {},
            abort: toolAbort.signal,
            nativeTurnReference: {
              sessionId: input.sessionId,
              originalRequestId: input.requestId,
              toolOccurrence: locator.toolOccurrence,
            },
          });
      }
      bookend.assertCurrent();
      entered(bookend);
      await lastAwait.waiting;
      return { output: 'fixture released; no publication', isError: false };
    } catch (error) {
      rejectCapture(error);
      return { output: 'fixture refused', isError: true };
    }
  };
  const pending = options.card
    ? host.ports.runNativeCard(
        {
          projectPath,
          cardId: input.sessionId,
          commandId: 'inspect',
          content: input.userContent as string,
          inputRevision: 1,
          budgetLineage: 'synthetic-lineage',
          modelRef,
          permissionMode: input.permissionMode,
          tools: input.tools,
          abort: origin.signal,
        },
        execute,
      )
    : host.ports.runNativeTurn(input, execute);
  // A run ending before the callback settles capture too. No unresolved setup gate.
  const joined = pending.then(
    (result) => {
      rejectCapture(new Error('native-original-fixture-ended: ' + JSON.stringify(result)));
      return result;
    },
    (error) => {
      rejectCapture(error);
      throw error;
    },
  );
  const settled = Promise.allSettled([joined]);
  const finish = async () => {
    lastAwait.release();
    finishModel.release();
    origin.abort();
    await settled;
    return await pending;
  };
  try {
    const bookend = await captured;
    return {
      projectPath,
      host,
      input,
      origin,
      bookend,
      runtime,
      calls: () => calls,
      finish,
      parent,
      browserParent,
      toolAbort,
      releaseTool: lastAwait.release,
      waitNextModel: () =>
        Promise.race([
          nextModel.waiting,
          pending.then(() => {
            throw new Error('parent ended before next model');
          }),
        ]),
      releaseModel: finishModel.release,
      pending,
    };
  } catch (error) {
    await finish();
    throw error;
  }
}
it('originating B signal during reader final await refuses before any persisted task abort', async () => {
  const f = await liveOriginal('origin-signal'),
    readerA = new AbortController(),
    finalAwait = gate(),
    writer = gate(),
    entered = gate();
  const held = f.runtime.adapter.transaction(async () => {
    entered.release();
    await writer.waiting;
  });
  await entered.waiting;
  const db = new Database(
    join(f.projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'),
    { readonly: true },
  );
  let published = false;
  const consumer = (async () => {
    await finalAwait.waiting;
    f.bookend.assertCurrent();
    published = true;
  })();
  const rejected = consumer.then(
    () => undefined,
    (error) => error as unknown,
  );
  try {
    readerA.abort();
    f.bookend.assertCurrent(); // Reader A does not own source B.
    f.origin.abort(new Error('synthetic originating B Stop'));
    finalAwait.release();
    expect(await rejected).toMatchObject({ message: 'native-original-request-cancelled' });
    for (const id of [f.bookend.original.taskId, f.bookend.original.toolTaskId]) {
      const row = db.prepare('SELECT record FROM tasks WHERE id=?').get(id) as { record: string };
      expect(JSON.parse(row.record).abortRequested).toBe(false);
    }
    expect(f.input.abort).toBe(f.origin.signal);
    expect(f.input.abort.aborted).toBe(true);
    expect(published).toBe(false);
  } finally {
    finalAwait.release();
    writer.release();
    db.close();
    await held;
    await rejected;
    expect(await f.finish()).toMatchObject({ status: 'aborted' });
  }
  expect(f.calls()).toBe(1);
});
it('Main registry resolves the existing exact original owner without creating another runtime', async () => {
  const f = await liveOriginal('registry-owner', undefined, true);
  try {
    expect(await ensureDialogueHost(f.projectPath)).toBe(f.host);
    f.bookend.assertCurrent();
    expect(f.bookend.original).toMatchObject({
      originalRequestId: 'source-B',
      sessionId: f.input.sessionId,
    });
    expect(factory.openClosurePiDurableRuntime).toHaveBeenCalledTimes(1);
    f.origin.abort();
    expect(() => f.bookend.assertCurrent()).toThrow('native-original-request-cancelled');
  } finally {
    expect(await f.finish()).toMatchObject({ status: 'aborted' });
  }
});
it.each([false, true])(
  'research parent survives its opening tool completing (card=%s)',
  async (card) => {
    const f = await liveOriginal('parent-across-tools-' + card, undefined, true, {
      parent: true,
      card,
    });
    try {
      expect(f.browserParent!.parentId).toBe(
        JSON.stringify([f.bookend.original.conversationId, f.input.requestId]),
      );
      expect(f.browserParent!.projectId).toBeTruthy();
      f.toolAbort.abort(new Error('opening tool completed'));
      f.releaseTool();
      await f.waitNextModel();
      expect(() => f.bookend.assertCurrent()).toThrow(); // The old per-tool proof correctly expires.
      f.parent!.assertCurrent();
      f.browserParent!.assertCurrent();
      expect(f.browserParent!.signal.aborted).toBe(false);
      f.origin.abort(new Error('parent Stop'));
      expect(f.browserParent!.signal.aborted).toBe(true);
      expect(() => f.browserParent!.assertCurrent()).toThrow();
    } finally {
      await f.finish();
    }
  },
);
it('normal parent completion ends the held browser lifetime without aborting the author input', async () => {
  const f = await liveOriginal('parent-normal-end', undefined, false, { parent: true });
  try {
    f.releaseTool();
    await f.waitNextModel();
    f.parent!.assertCurrent();
    f.releaseModel();
    expect(await f.pending).toMatchObject({ status: 'completed' });
    expect(f.origin.signal.aborted).toBe(false);
    expect(f.parent!.signal.aborted).toBe(true);
    expect(() => f.parent!.assertCurrent()).toThrow();
  } finally {
    await f.finish();
  }
});
it('host close aborts the browser lifetime before waiting for runtime drain', async () => {
  const f = await liveOriginal('parent-host-close', undefined, false, { parent: true });
  let closing: Promise<void> | undefined;
  try {
    closing = f.host.close();
    expect(f.origin.signal.aborted).toBe(false);
    expect(f.parent!.signal.aborted).toBe(true);
    expect(() => f.parent!.assertCurrent()).toThrow();
  } finally {
    await f.finish();
    await closing;
  }
});
it.each([false, true])(
  'native cancellation aborts the browser parent independently of the input signal (card=%s)',
  async (card) => {
    const f = await liveOriginal('parent-native-cancel-' + card, undefined, false, {
      parent: true,
      card,
    });
    const aborted = gate();
    f.parent!.signal.addEventListener('abort', aborted.release, { once: true });
    const cancelling = card
      ? f.host.ports.cancelCardRuns({
          projectPath: f.projectPath,
          cardId: f.input.sessionId,
          ownerEpoch: 1,
        })
      : f.host.ports.cancelNativeRun!({ projectPath: f.projectPath, sessionId: f.input.sessionId });
    const cancellation = Promise.allSettled([cancelling]);
    try {
      await Promise.race([aborted.waiting, cancelling]);
      expect(f.parent!.signal.aborted).toBe(true);
      expect(f.origin.signal.aborted).toBe(false);
      expect(() => f.parent!.assertCurrent()).toThrow();
    } finally {
      await f.finish();
      expect((await cancellation)[0].status).toBe('fulfilled');
    }
  },
);
it.each(['expired', 'replaced'] as const)(
  'live original rejects a %s runtime owner with the original token still active',
  async (change) => {
    const f = await liveOriginal('owner-' + change),
      db = new Database(join(f.projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'));
    const prior = db
      .prepare(
        'SELECT owner_id,owner_epoch,lease_expires_at_ms FROM closure_pi_owner WHERE singleton=1',
      )
      .get() as {
      owner_id: string;
      owner_epoch: number;
      lease_expires_at_ms: number;
    };
    try {
      f.bookend.assertCurrent();
      expect(f.origin.signal.aborted).toBe(false);
      if (change === 'expired')
        db.prepare('UPDATE closure_pi_owner SET lease_expires_at_ms=0 WHERE singleton=1').run();
      else
        db.prepare('UPDATE closure_pi_owner SET owner_epoch=owner_epoch+1 WHERE singleton=1').run();
      expect(() => f.bookend.assertCurrent()).toThrow();
      const recapture = () =>
        f.host.captureOriginalRequestBookend({
          projectPath: f.projectPath,
          sessionId: f.input.sessionId,
          originalRequestId: f.input.requestId,
          toolOccurrence: f.bookend.original.toolOccurrence,
        });
      // A fresh capture may renew the same still-active owner, but never replace
      // another owner's epoch. The already-held expired bookend above stays invalid.
      if (change === 'expired') recapture().assertCurrent();
      else expect(recapture).toThrow();
      expect(f.origin.signal.aborted).toBe(false);
      expect(f.calls()).toBe(1);
    } finally {
      db.prepare(
        'UPDATE closure_pi_owner SET owner_id=?,owner_epoch=?,lease_expires_at_ms=? WHERE singleton=1',
      ).run(prior.owner_id, prior.owner_epoch, prior.lease_expires_at_ms);
      db.close();
      await f.finish();
    }
  },
);
it('completed original remains readable without a runtime owner after the host closes', async () => {
  const projectPath = join(root, 'completed-ownerless');
  const gateway = createGatewayModels({
    gatewayDispatch: async () => ({
      model: modelRef.modelId,
      text: 'completed',
      finishReason: 'stop',
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    }),
  });
  const host = await openClosureDialogueHost({ projectPath, gateway });
  hosts.push(host);
  expect(
    await host.ports.runNativeTurn(turn(projectPath, 'history-A'), async () => {
      throw new Error('no tools');
    }),
  ).toMatchObject({ status: 'completed' });
  const locator = { projectPath, sessionId: 'original-session', originalRequestId: 'history-A' };
  const bookend = host.captureOriginalRequestBookend(locator);
  await host.close();
  bookend.assertCurrent();
  host.captureOriginalRequestBookend(locator).assertCurrent();
  captureNativeOriginalRequestBookend(locator).assertCurrent();
});
it.each([
  ['permissions', 'policy-denied'],
  ['input', 'stale-input'],
  ['controls', 'revision-mismatch'],
] as const)(
  'live original rejects actual %s drift using existing authority semantics',
  async (change, code) => {
    const f = await liveOriginal('live-' + change),
      db = new Database(join(f.projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'));
    const id = f.bookend.original.conversationId;
    const prior = db
      .prepare(
        "SELECT permissions_json,input_revision,revisions_json FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
      )
      .get(id) as { permissions_json: string; input_revision: number; revisions_json: string };
    try {
      if (change === 'permissions')
        db.prepare(
          "UPDATE closure_pi_authority SET permissions_json='[]' WHERE scope='conversation' AND scope_id=?",
        ).run(id);
      if (change === 'input')
        db.prepare(
          "UPDATE closure_pi_authority SET input_revision=input_revision+1 WHERE scope='conversation' AND scope_id=?",
        ).run(id);
      if (change === 'controls') {
        const revisions = JSON.parse(prior.revisions_json),
          controls = JSON.parse(revisions['closure.turn-controls']);
        controls.thinkingLevel = 'high';
        revisions['closure.turn-controls'] = JSON.stringify(controls);
        db.prepare(
          "UPDATE closure_pi_authority SET revisions_json=? WHERE scope='conversation' AND scope_id=?",
        ).run(JSON.stringify(revisions), id);
      }
      let refused: unknown;
      try {
        f.bookend.assertCurrent();
      } catch (error) {
        refused = error;
      }
      expect(refused).toMatchObject({ name: 'PiAdmissionAuthorityError', code });
    } finally {
      db.prepare(
        "UPDATE closure_pi_authority SET permissions_json=?,input_revision=?,revisions_json=? WHERE scope='conversation' AND scope_id=?",
      ).run(prior.permissions_json, prior.input_revision, prior.revisions_json, id);
      db.close();
      await f.finish();
    }
  },
);
it.each(['capture', 'model'] as const)(
  'live fixture joins an early %s failure without stranding capture or final await',
  async (failure) => {
    await expect(liveOriginal('early-' + failure, failure)).rejects.toThrow(
      failure === 'capture'
        ? 'synthetic-original-capture-failure'
        : 'synthetic-original-model-failure',
    );
  },
);
it.each(['id', 'fingerprint'] as const)(
  'completed original validates its persisted input %s',
  async (change) => {
    const projectPath = join(root, 'completed-' + change);
    const gateway = createGatewayModels({
      gatewayDispatch: async () => ({
        model: modelRef.modelId,
        text: 'completed',
        finishReason: 'stop',
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      }),
    });
    const host = await openClosureDialogueHost({ projectPath, gateway });
    hosts.push(host);
    expect(
      await host.ports.runNativeTurn(turn(projectPath, 'completed-A'), async () => {
        throw new Error('no tools');
      }),
    ).toMatchObject({ status: 'completed' });
    const locator = {
      projectPath,
      sessionId: 'original-session',
      originalRequestId: 'completed-A',
    };
    const bookend = captureNativeOriginalRequestBookend(locator),
      db = new Database(join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'));
    const prior = db
      .prepare('SELECT record FROM entries WHERE id=?')
      .get(bookend.original.inputEntryId) as { record: string };
    try {
      const input = JSON.parse(prior.record);
      if (change === 'id') input.id += 100000;
      else
        input.data = { ...input.data, syntheticFingerprintMarker: 'still individually qualifying' };
      db.prepare('UPDATE entries SET record=? WHERE id=?').run(
        JSON.stringify(input),
        bookend.original.inputEntryId,
      );
      if (change === 'id')
        expect(() => captureNativeOriginalRequestBookend(locator)).toThrow(
          'native-original-request-bookend-unavailable',
        );
      else {
        captureNativeOriginalRequestBookend(locator).assertCurrent();
        expect(() => bookend.assertCurrent()).toThrow('native-original-request-bookend-changed');
      }
    } finally {
      db.prepare('UPDATE entries SET record=? WHERE id=?').run(
        prior.record,
        bookend.original.inputEntryId,
      );
      db.close();
    }
  },
);
