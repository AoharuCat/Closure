// Native SQLite + actual host/HTTP carrier. Providers/process/auth/Electron fully mocked.
// Files are only under a fresh root of the owned wrapper's six-key TMP profile.
import { copyFileSync, existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import type {
  PiNativeToolSpec,
  TextGenerationResponse,
  WorkbenchMessageInput,
} from '@closure/shared-contracts';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  nativeImage: {
    createFromBuffer: () => {
      throw new Error('unexpected image');
    },
  },
}));
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    handleGenerateText: () => {
      throw new Error('unexpected provider');
    },
    handleGenerateTextStream: () => {
      throw new Error('unexpected provider');
    },
    resolveModel: () => {
      throw new Error('fixture must inject model');
    },
  })),
);
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import {
  createGatewayModels,
  type GatewayDispatchCall,
  type GatewayDispatchFn,
} from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { finiteHttpModelResolver } from './finiteModelResolver';
import { rmBestEffort } from './piDurableFixture';
const roots: string[] = [],
  hosts: ClosureDialogueHost[] = [],
  cleanups: Array<() => void> = [];
afterEach(async () => {
  for (const release of cleanups.splice(0)) release();
  while (hosts.length) await hosts.pop()!.close();
  for (const root of roots.splice(0)) {
    if (path.dirname(root) !== path.resolve(tmpdir())) throw new Error('unowned cleanup');
    rmBestEffort(root);
  }
});
function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  cleanups.push(() => resolve());
  return { promise, resolve };
}
const ref = { keyId: 'offline', modelId: 'fixture' };
const spec: PiNativeToolSpec = {
  id: 'read_note',
  description: 'Read controlled note',
  parametersJson: { type: 'object', properties: {} },
};
function response(text: string): TextGenerationResponse {
  return {
    model: ref.modelId,
    text,
    finishReason: 'stop',
    usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
  };
}
function tools(): TextGenerationResponse {
  return {
    ...response('Read the pair.'),
    finishReason: 'tool_use',
    toolCalls: [
      { id: 'a', name: spec.id, arguments: '{}' },
      { id: 'b', name: spec.id, arguments: '{}' },
    ],
  };
}
async function fixture(dispatch: GatewayDispatchFn) {
  const root = mkdtempSync(path.join(tmpdir(), 'workbench-native-'));
  roots.push(root);
  saveProject(root, createEmptyProjectDocument('Synthetic native boundary fixture'));
  const host = await openClosureDialogueHost({
    projectPath: root,
    gateway: createGatewayModels({ gatewayDispatch: dispatch }),
    resolveExternalModel: finiteHttpModelResolver([ref]),
  });
  hosts.push(host);
  return { root, host };
}
function afterAssistant(call: GatewayDispatchCall) {
  const messages = call.payload.request.messages;
  let last = messages.length - 1;
  while (last >= 0 && messages[last].role !== 'assistant') last--;
  return messages
    .slice(last + 1)
    .filter((message) => message.role === 'user')
    .map((message) => message.content);
}
async function input(
  host: ClosureDialogueHost,
  root: string,
  sessionId: string,
  id: string,
  text: string,
) {
  const target = await host.ports.readNativeWorkbenchTarget!({ projectPath: root, sessionId });
  expect(target).toBeDefined();
  const value: WorkbenchMessageInput = { id, target: target!, text };
  expect(await host.ports.sendNativeWorkbenchMessage!(value)).toMatchObject({ state: 'queued' });
  return value;
}
it.each(['natural-final', 'parallel-tools', 'model-result-tools'] as const)(
  'HTTP %s boundary admits consecutive FIFO inputs before the next request and never interrupts issued work',
  async (boundary) => {
    const first = barrier(),
      second = barrier(),
      batchRelease = barrier(),
      entered = barrier(),
      toolsEntered = barrier(),
      nextEntered = barrier();
    const calls: GatewayDispatchCall[] = [];
    let toolCalls = 0;
    const toolSignals: AbortSignal[] = [];
    const f = await fixture(async (call) => {
      calls.push(call);
      if (calls.length === 1) {
        entered.resolve();
        await first.promise;
        expect(call.signal?.aborted).toBe(false);
        return boundary !== 'natural-final' ? tools() : response('Original natural answer.');
      }
      if (calls.length === 2) {
        nextEntered.resolve();
        await second.promise;
        return response('Applied the first pair.');
      }
      if (calls.length === 3) {
        expect(afterAssistant(call)).toEqual(['Third condition.']);
        return response('Applied the final condition.');
      }
      throw new Error('unexpected fourth provider call');
    });
    const abort = new AbortController();
    cleanups.push(() => abort.abort());
    const run = f.host.ports.runNativeTurn(
      {
        projectPath: f.root,
        sessionId: 'main',
        requestId: 'root-request',
        userContent: 'START main',
        permissionMode: 'discussion',
        modelRef: ref,
        tools: [spec],
        maxRounds: 5,
        abort: abort.signal,
        onEvent: () => undefined,
      },
      async (call) => {
        toolCalls++;
        toolSignals.push(call.abort!);
        if (toolCalls === 2) toolsEntered.resolve();
        await first.promise;
        await batchRelease.promise;
        return { output: 'Readonly batch result.' };
      },
    );
    void run.catch(() => undefined);
    await entered.promise;
    if (boundary === 'parallel-tools') {
      first.resolve();
      await toolsEntered.promise;
    }
    const a = await input(f.host, f.root, 'main', 'one', 'First condition.');
    const b = await input(f.host, f.root, 'main', 'two', 'Second condition.');
    expect(calls).toHaveLength(1);
    expect(toolSignals.every((signal) => !signal?.aborted)).toBe(true);
    if (boundary === 'parallel-tools') batchRelease.resolve();
    else first.resolve();
    await nextEntered.promise;
    expect(afterAssistant(calls[1])).toEqual(['First condition.', 'Second condition.']);
    if (boundary !== 'natural-final') {
      expect(toolCalls).toBe(boundary === 'parallel-tools' ? 2 : 0);
      expect(calls[1].payload.request.messages.filter((m) => m.role === 'tool')).toHaveLength(2);
    }
    const c = await input(f.host, f.root, 'main', 'three', 'Third condition.');
    expect(calls).toHaveLength(2);
    second.resolve();
    const result = await run;
    expect(result).toMatchObject({ status: 'completed' });
    expect(calls).toHaveLength(3);
    for (const message of [a, b, c]) {
      expect(await f.host.ports.readNativeWorkbenchMessage!(message)).toMatchObject({
        state: 'responded',
        parentNotification: 'not-required',
      });
      await f.host.ports.sendNativeWorkbenchMessage!(message);
    }
    expect(calls).toHaveLength(3);
  },
  30_000,
);
async function waitCurrent(call: GatewayDispatchCall, waiting: ReturnType<typeof barrier>) {
  const signal = call.signal;
  if (!signal) throw new Error('native request has no cancellation signal');
  signal.throwIfAborted();
  let rejectAbort!: (reason: unknown) => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
  });
  const onAbort = () => rejectAbort(signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    await Promise.race([waiting.promise, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}
it('targets a grandchild Stop exactly and repairs only failed parent notification, preserving A/B identity and next parent input', async () => {
  const gates = { A: barrier(), B: barrier(), G: barrier() },
    entered = { A: barrier(), B: barrier(), G: barrier() };
  const calls = new Map<string, GatewayDispatchCall[]>();
  const f = await fixture(async (call) => {
    const marker = call.payload.request.messages.find(
      (message) =>
        message.role === 'user' &&
        typeof message.content === 'string' &&
        message.content.startsWith('START '),
    )?.content as string;
    const id = marker?.slice(6);
    if (!id) throw new Error('missing exact fixture marker');
    const own = calls.get(id) ?? [];
    own.push(call);
    calls.set(id, own);
    if (id === 'R') {
      if (own.length === 2)
        expect(
          call.payload.request.messages.some(
            (message) =>
              typeof message.content === 'string' && message.content.includes('Supplement A.'),
          ),
        ).toBe(true);
      return response('Parent response.');
    }
    if (!['A', 'B', 'G'].includes(id)) throw new Error('foreign fixture target');
    if (own.length === 1) {
      entered[id as keyof typeof entered].resolve();
      await waitCurrent(call, gates[id as keyof typeof gates]);
      return response(`Initial ${id} answer.`);
    }
    if (id === 'A' && own.length === 2) {
      expect(afterAssistant(call)).toEqual(['Supplement A.']);
      return response('A precise supplemental answer.');
    }
    throw new Error('unexpected child re-execution');
  });
  const execute = async () => ({ output: 'unused' });
  const parentAbort = new AbortController();
  cleanups.push(() => parentAbort.abort());
  const parent = (requestId: string, text: string) =>
    f.host.ports.runNativeTurn(
      {
        projectPath: f.root,
        sessionId: 'R',
        requestId,
        userContent: text,
        permissionMode: 'discussion',
        modelRef: ref,
        tools: [],
        abort: parentAbort.signal,
        onEvent: () => undefined,
      },
      execute,
    );
  expect(await parent('parent-seed', 'START R')).toMatchObject({ status: 'completed' });
  const child = (id: 'A' | 'B' | 'G', parentSessionId: string) => {
    const abort = new AbortController();
    cleanups.push(() => abort.abort());
    return f.host.ports.runNativeChild(
      {
        projectPath: f.root,
        childSessionId: id,
        parentSessionId,
        requestId: `child:${id}`,
        role: 'same-role',
        systemPrompt: 'Same model and role; exact identity matters.',
        taskPrompt: `START ${id}`,
        permissionMode: 'discussion',
        modelRef: ref,
        tools: [],
        abort: abort.signal,
      },
      execute,
    );
  };
  const a = child('A', 'R'),
    b = child('B', 'R');
  void a.catch(() => undefined);
  void b.catch(() => undefined);
  await Promise.all([entered.A.promise, entered.B.promise]);
  const grandchild = child('G', 'A');
  void grandchild.catch(() => undefined);
  await entered.G.promise;
  const targetA = await f.host.ports.readNativeWorkbenchTarget!({
      projectPath: f.root,
      sessionId: 'A',
    }),
    targetB = await f.host.ports.readNativeWorkbenchTarget!({
      projectPath: f.root,
      sessionId: 'B',
    }),
    targetG = await f.host.ports.readNativeWorkbenchTarget!({
      projectPath: f.root,
      sessionId: 'G',
    });
  expect(targetA?.parentSessionId).toBe('R');
  expect(targetG?.parentSessionId).toBe('A');
  expect(
    new Set([targetA?.conversationId, targetB?.conversationId, targetG?.conversationId]).size,
  ).toBe(3);
  await expect(
    f.host.ports.controlNativeWorkbenchTask!({
      command: 'stop',
      target: { ...targetG!, operation: targetB!.operation },
    }),
  ).rejects.toThrow('target-mismatch');
  expect(calls.get('A')![0].signal?.aborted).toBe(false);
  expect(calls.get('B')![0].signal?.aborted).toBe(false);
  const message = await input(f.host, f.root, 'A', 'A-input', 'Supplement A.');
  expect(await f.host.ports.readNativeWorkbenchMessage!(message)).toMatchObject({
    parentNotification: 'recorded',
  });
  expect(await f.host.ports.readNativeWorkbenchMessage!(message)).toMatchObject({
    parentNotification: 'recorded',
  });
  const db = new Database(path.join(f.root, '.closure/runtime/pi-durable.sqlite'));
  let saved: Record<string, unknown>;
  try {
    saved = db
      .prepare("SELECT * FROM closure_pi_session_map WHERE business_id='R' AND map_kind='session'")
      .get() as Record<string, unknown>;
    expect(saved).toBeDefined();
    db.prepare(
      "DELETE FROM closure_pi_session_map WHERE business_id='R' AND map_kind='session'",
    ).run();
  } finally {
    db.close();
  }
  gates.A.resolve();
  expect(await a).toMatchObject({ status: 'completed' });
  expect(await f.host.ports.readNativeWorkbenchMessage!(message)).toMatchObject({
    state: 'responded',
    parentNotification: 'recovery',
  });
  expect(calls.get('A')).toHaveLength(2);
  expect(calls.get('B')).toHaveLength(1);
  const restored = new Database(path.join(f.root, '.closure/runtime/pi-durable.sqlite'));
  try {
    restored
      .prepare(
        'INSERT INTO closure_pi_session_map(project_path,map_kind,business_id,conversation_id,created_at_ms,parent_business_id) VALUES(?,?,?,?,?,?)',
      )
      .run(
        saved!.project_path,
        saved!.map_kind,
        saved!.business_id,
        saved!.conversation_id,
        saved!.created_at_ms,
        saved!.parent_business_id,
      );
  } finally {
    restored.close();
  }
  expect(await f.host.ports.readNativeWorkbenchMessage!(message)).toMatchObject({
    state: 'responded',
    parentNotification: 'recorded',
  });
  expect(await f.host.ports.readNativeWorkbenchMessage!(message)).toMatchObject({
    parentNotification: 'recorded',
  });
  expect(calls.get('A')).toHaveLength(2);
  expect(calls.get('R')).toHaveLength(1);
  const stopped = await f.host.ports.controlNativeWorkbenchTask!({
    command: 'stop',
    target: targetG!,
  });
  expect(['requested', 'cancelled']).toContain(stopped.status);
  const grandchildResult = await grandchild;
  if (grandchildResult.status !== 'aborted') throw new Error(JSON.stringify(grandchildResult));
  expect(calls.get('B')![0].signal?.aborted).toBe(false);
  await expect(
    f.host.ports.controlNativeWorkbenchTask!({ command: 'stop', target: targetG! }),
  ).rejects.toThrow('stale-instance');
  gates.B.resolve();
  expect(await b).toMatchObject({ status: 'completed' });
  expect(await parent('parent-next', 'Use the exact child result.')).toMatchObject({
    status: 'completed',
  });
  expect(calls.get('R')).toHaveLength(2);
  expect(calls.get('A')).toHaveLength(2);
  expect(calls.get('B')).toHaveLength(1);
  expect(calls.get('G')).toHaveLength(1);
  const page = await f.host.ports.listNativeWorkbenchMessages!({
    projectPath: f.root,
    sessionId: 'A',
    limit: 1,
  });
  expect(page.messages).toHaveLength(1);
  expect(page.messages[0].input).toEqual(message);
  expect(page.messages[0].receipt).toMatchObject({
    state: 'responded',
    parentNotification: 'recorded',
  });
  expect(
    (await f.host.ports.listNativeWorkbenchMessages!({ projectPath: f.root, sessionId: 'B' }))
      .messages,
  ).toEqual([]);
}, 30_000);
it('reopens an in-flight SQLite crash image with exact intake evidence and uncertain effects, without automatic provider/effect replay', async () => {
  const entered = barrier(),
    release = barrier();
  let providerCalls = 0,
    effectCalls = 0;
  const f = await fixture(async () => {
    providerCalls++;
    if (providerCalls > 1) throw new Error('unowned recovery must not dispatch a model');
    return tools();
  });
  const dbPath = path.join(f.root, '.closure/runtime/pi-durable.sqlite');
  const abort = new AbortController();
  cleanups.push(() => abort.abort());
  const run = f.host.ports.runNativeTurn(
    {
      projectPath: f.root,
      sessionId: 'recover',
      requestId: 'crashed-root',
      userContent: 'START recover',
      permissionMode: 'discussion',
      modelRef: ref,
      tools: [spec],
      abort: abort.signal,
      onEvent: () => undefined,
    },
    async () => {
      effectCalls++;
      const effects = new Database(dbPath);
      try {
        effects.exec(
          'CREATE TABLE IF NOT EXISTS fixture_effects(id INTEGER PRIMARY KEY,value TEXT)',
        );
        effects
          .prepare('INSERT INTO fixture_effects VALUES(?,?)')
          .run(effectCalls, 'Actual synthetic effect before the crash');
      } finally {
        effects.close();
      }
      if (effectCalls === 2) entered.resolve();
      await release.promise;
      return { output: 'Synthetic effect finished.' };
    },
  );
  void run.catch(() => undefined);
  await entered.promise;
  const message = await input(
    f.host,
    f.root,
    'recover',
    'recovery-message',
    'Keep this exact text after restart.',
  );
  const snapshot = path.join(f.root, 'owned-crash-image.sqlite');
  const source = new Database(dbPath, { readonly: true });
  try {
    await source.backup(snapshot);
  } finally {
    source.close();
  }
  abort.abort();
  release.resolve();
  await run;
  await f.host.close();
  hosts.splice(hosts.indexOf(f.host), 1);
  expect(path.dirname(path.resolve(snapshot))).toBe(path.resolve(f.root));
  expect(path.dirname(path.resolve(dbPath))).toBe(
    path.join(path.resolve(f.root), '.closure/runtime'),
  );
  // The readonly backup handle can leave quiescent WAL sidecars on Windows.
  // A fresh RW close checkpoints only this owned fixture before image restoration.
  const quiesced = new Database(dbPath);
  try {
    expect(quiesced.pragma('wal_checkpoint(TRUNCATE)')).toMatchObject([{ busy: 0 }]);
    quiesced.pragma('journal_mode = DELETE');
  } finally {
    quiesced.close();
  }
  expect(existsSync(`${dbPath}-wal`)).toBe(false);
  expect(existsSync(`${dbPath}-shm`)).toBe(false);
  copyFileSync(snapshot, dbPath);
  const snapshotCheck = new Database(dbPath, { readonly: true });
  try {
    const row = snapshotCheck
      .prepare(
        "SELECT record FROM tasks WHERE json_extract(record,'$.kind')='pi.tool' AND json_extract(record,'$.state.status')='running' LIMIT 1",
      )
      .get() as { record: string };
    expect(row).toBeDefined();
    expect(JSON.parse(row.record).state.checkpoint.replay).toBe('unsafe');
    expect(snapshotCheck.prepare('SELECT COUNT(*) AS count FROM fixture_effects').get()).toEqual({
      count: 2,
    });
  } finally {
    snapshotCheck.close();
  }
  const gateway = createGatewayModels({
    gatewayDispatch: async () => {
      providerCalls++;
      throw new Error('automatic recovery provider dispatch');
    },
  });
  gateway.ensureModel({ ...ref, background: false });
  const reopened = await openClosureDialogueHost({
    projectPath: f.root,
    gateway,
    resolveExternalModel: finiteHttpModelResolver([ref]),
  });
  hosts.push(reopened);
  const page = await reopened.ports.listNativeWorkbenchMessages!({
    projectPath: f.root,
    sessionId: 'recover',
    limit: 1,
  });
  expect(page.messages).toHaveLength(1);
  expect(page.messages[0].input).toEqual(message);
  expect(page.messages[0].receipt).toMatchObject({
    state: 'recovery',
    reason: 'workbench-owner-unavailable-explicit-continuation-required',
  });
  expect(await reopened.ports.sendNativeWorkbenchMessage!(message)).toMatchObject({
    state: 'recovery',
  });
  expect(
    await reopened.ports.readNativeWorkbenchTarget!({ projectPath: f.root, sessionId: 'recover' }),
  ).toBeUndefined();
  const raw = JSON.parse(
    await reopened.ports.readNativeWorkbenchDiscussion!({
      projectPath: f.root,
      sessionId: 'recover',
      ref: {
        conversationId: message.target.conversationId,
        entryId: page.messages[0].intakeEntryId,
      },
    }),
  );
  expect(raw.data.input).toEqual(message);
  await reopened.close();
  hosts.splice(hosts.indexOf(reopened), 1);
  expect(providerCalls).toBe(1);
  expect(effectCalls).toBe(2);
  const final = new Database(dbPath, { readonly: true });
  try {
    expect(final.prepare('SELECT COUNT(*) AS count FROM fixture_effects').get()).toEqual({
      count: 2,
    });
    expect(
      final
        .prepare("SELECT COUNT(*) AS count FROM closure_pi_attempts WHERE status='dispatching'")
        .get(),
    ).toEqual({ count: 0 });
  } finally {
    final.close();
  }
}, 30_000);

it('archives a legacy producer into a real durable excluded draft with idempotence and entry-before-draft crash recovery', async () => {
  const f = await fixture(async () => {
    throw new Error('archive must not invoke a provider');
  });
  const value = {
    projectPath: f.root,
    originSessionId: 'transient-reextract-stub',
    runId: 'actual-extractor-run',
    chapterId: 'actual-chapter',
    content: {
      patches: [
        { field: 'world_setting', action: 'merge', data: { raw: 'Exact unprojected output.' } },
      ],
      permissionMode: 'auto',
    },
  };
  const archived = await f.host.ports.archiveNativeWorkbenchLegacyReview!(value);
  expect(await f.host.ports.archiveNativeWorkbenchLegacyReview!(value)).toEqual(archived);
  await expect(
    f.host.ports.archiveNativeWorkbenchLegacyReview!({ ...value, content: { changed: true } }),
  ).rejects.toThrow();
  const read = () =>
    f.host.ports.readNativeWorkbenchDraft!({
      projectPath: f.root,
      sessionId: archived.sessionId,
      ref: archived,
    });
  const draft = await read();
  expect(draft).toMatchObject({ status: 'unverified', excluded: true, deleted: false, version: 1 });
  expect(JSON.parse(draft!.body)).toEqual({
    producer: 'closure-chain:story-sync',
    originSessionId: value.originSessionId,
    runId: value.runId,
    chapterId: value.chapterId,
    content: value.content,
  });
  const raw = JSON.parse(
    await f.host.ports.readNativeWorkbenchDiscussion!({
      projectPath: f.root,
      sessionId: archived.sessionId,
      ref: draft!.discussionRefs[0],
    }),
  );
  expect(raw.kind).toBe('closure.workbench-legacy-review');
  expect(raw.data.content).toEqual(value.content);
  expect(
    (
      await f.host.ports.discoverNativeWorkbenchDrafts!({
        projectPath: f.root,
        sessionId: archived.sessionId,
        query: '',
      })
    ).drafts,
  ).toEqual([]);
  // Model the actual durable gap: immutable native entry committed, draft transaction absent.
  const dbPath = path.join(f.root, '.closure/runtime/pi-durable.sqlite');
  const db = new Database(dbPath);
  try {
    expect(
      db
        .prepare(
          'SELECT COUNT(*) AS count FROM closure_pi_authority WHERE workbench_json IS NOT NULL',
        )
        .get(),
    ).toEqual({ count: 0 });
    db.prepare('DELETE FROM closure_pi_workbench_drafts WHERE session_id=? AND draft_id=?').run(
      archived.sessionId,
      archived.draftId,
    );
    db.prepare('DELETE FROM closure_pi_workbench_history WHERE session_id=?').run(
      archived.sessionId,
    );
  } finally {
    db.close();
  }
  await f.host.close();
  hosts.splice(hosts.indexOf(f.host), 1);
  const reopened = await openClosureDialogueHost({
    projectPath: f.root,
    gateway: createGatewayModels({
      gatewayDispatch: async () => {
        throw new Error('archive recovery must not invoke a provider');
      },
    }),
    resolveExternalModel: finiteHttpModelResolver([ref]),
  });
  hosts.push(reopened);
  const page = await reopened.ports.browseNativeWorkbenchDrafts!({
    projectPath: f.root,
    sessionId: archived.sessionId,
    query: '',
  });
  expect(page.drafts).toHaveLength(1);
  expect(page.drafts[0]).toMatchObject({
    id: archived.draftId,
    status: 'unverified',
    excluded: true,
    discussionRefs: draft!.discussionRefs,
  });
  expect(await reopened.ports.archiveNativeWorkbenchLegacyReview!(value)).toEqual(archived);
  expect(
    (
      await reopened.ports.readNativeWorkbenchDraft!({
        projectPath: f.root,
        sessionId: archived.sessionId,
        ref: archived,
      })
    )?.body,
  ).toBe(draft!.body);
}, 30_000);
