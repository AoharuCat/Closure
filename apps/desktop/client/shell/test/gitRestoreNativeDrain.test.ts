import { it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
vi.mock('electron', () => ({
  app: { getPath: () => process.env.USERPROFILE, isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  handleGenerateText: () => {
    throw new Error('real provider forbidden');
  },
  handleGenerateTextStream: () => {
    throw new Error('real provider forbidden');
  },
}));
import { openClosureDialogueHost } from '../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { finiteHttpModelResolver } from './piDurable/finiteModelResolver';
import { createNativeRestoreWriteOwner } from '@closure/pi-runtime-host/runtime/piDurable/nativeRestoreAuthorWrite';
import { sealProjectWritesForRestore } from '@closure/storage-engine/fs/projectWriteLock';
const model = { keyId: 'restore-test', modelId: 'bounded' };
function fixture() {
  const temp = path.resolve(process.env.TEMP!);
  return fs.mkdtempSync(path.join(temp, 'host-restore-'));
}
function deferred() {
  let resolve!: () => void;
  return {
    promise: new Promise<void>((r) => {
      resolve = r;
    }),
    resolve: () => resolve(),
  };
}
function input(projectPath: string, requestId: string) {
  return {
    projectPath,
    requestId,
    sessionId: 'preexisting-discussion',
    userContent: 'Discuss only',
    tools: [],
    modelRef: model,
    permissionMode: 'default' as const,
    abort: new AbortController().signal,
    onEvent: () => {},
  };
}
function makeOwner(root: string, host: Awaited<ReturnType<typeof openClosureDialogueHost>>) {
  const owner = createNativeRestoreWriteOwner(
    { projectPath: root, targetOid: 'a'.repeat(40), actionId: 'native-drain' },
    { projectPath: root, assertCurrent() {} },
    { namespace: 'project', workId: 'A', registryId: '10001' },
  );
  sealProjectWritesForRestore(owner);
  for (const kind of ['agent', 'materials', 'backup', 'transcripts', 'watchers'] as const)
    owner.attach(kind, { assertSealed() {}, async drain() {}, release() {} });
  owner.attach('native', {
    assertSealed() {},
    async drain() {
      await host.drainForRestore(owner);
      await host.close();
    },
    release() {},
  });
  return owner;
}
it('actual already-settled native conversation drains and strictly closes, never reopening old model/tool work', async () => {
  const root = fixture();
  let calls = 0;
  const host = await openClosureDialogueHost({
    projectPath: root,
    resolveExternalModel: finiteHttpModelResolver([model]),
    gateway: createGatewayModels({
      gatewayDispatch: async () => {
        calls++;
        return {
          model: model.modelId,
          text: 'finished discussion',
          finishReason: 'stop',
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        };
      },
    }),
  });
  try {
    expect(
      (
        await host.ports.runNativeTurn(input(root, 'old-complete'), async () => {
          throw new Error('no tools');
        })
      ).status,
    ).toBe('completed');
    const owner = makeOwner(root, host);
    await owner.drain();
    expect(calls).toBe(1);
    await expect(
      host.ports.runNativeTurn(input(root, 'after-seal'), async () => {
        throw new Error('no tools');
      }),
    ).rejects.toThrow('restore-sealed');
    expect(calls).toBe(1);
    const db = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'), {
      readonly: true,
    });
    try {
      expect(
        db
          .prepare(
            "SELECT COUNT(*) n FROM tasks WHERE json_extract(record,'$.state.status')<>'terminal'",
          )
          .get(),
      ).toEqual({ n: 0 });
      expect(
        db.prepare('SELECT latched FROM closure_pi_admission_latch WHERE singleton=1').get(),
      ).toEqual({ latched: 1 });
    } finally {
      db.close();
    }
  } finally {
    await host.close();
  }
});
it('actual live native dispatch is aborted and joined through owned cleanup; missing usage remains unknown without reopening', async () => {
  const root = fixture(),
    entered = deferred(),
    aborted = deferred(),
    cleanup = deferred();
  let calls = 0,
    drained = false;
  const host = await openClosureDialogueHost({
    projectPath: root,
    resolveExternalModel: finiteHttpModelResolver([model]),
    gateway: createGatewayModels({
      gatewayDispatch: async (call) => {
        calls++;
        entered.resolve();
        await new Promise<void>((resolve) => {
          if (call.signal?.aborted) {
            aborted.resolve();
            resolve();
          } else
            call.signal?.addEventListener(
              'abort',
              () => {
                aborted.resolve();
                resolve();
              },
              { once: true },
            );
        });
        await cleanup.promise;
        throw new Error('provider abort after actual cleanup; usage unknown');
      },
    }),
  });
  const turn = host.ports
    .runNativeTurn(input(root, 'old-inflight'), async () => {
      throw new Error('no tools');
    })
    .catch((error) => ({ status: 'error', error: String(error) }));
  await entered.promise;
  const owner = makeOwner(root, host),
    drain = owner.drain().then(
      () => {
        drained = true;
      },
      (error) => {
        throw error;
      },
    );
  try {
    await aborted.promise;
    expect(drained).toBe(false);
    await expect(
      host.ports.runNativeTurn(input(root, 'new-request'), async () => {
        throw new Error('no tools');
      }),
    ).rejects.toThrow('restore-sealed');
    expect(calls).toBe(1);
    cleanup.resolve();
    await turn;
    await drain;
    expect(drained).toBe(true);
    await host.close();
    const db = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'), {
      readonly: true,
    });
    try {
      expect(
        db.prepare('SELECT status,usage_json AS usage FROM closure_pi_attempts').get(),
      ).toEqual({ status: 'aborted', usage: null });
      expect(
        db
          .prepare(
            "SELECT COUNT(*) n FROM tasks WHERE json_extract(record,'$.state.status')<>'terminal'",
          )
          .get(),
      ).toEqual({ n: 0 });
      expect(
        db.prepare('SELECT latched FROM closure_pi_admission_latch WHERE singleton=1').get(),
      ).toEqual({ latched: 1 });
    } finally {
      db.close();
    }
  } finally {
    cleanup.resolve();
    await host.close();
  }
});
