import {
  createNativeAxisCompletionFixture,
  disposeNativeAxisCompletionFixtures,
  nativeAxisFixtureState,
  type NativeAxisCompletionFixture,
} from './fixtures/nativeAxisCompletionFixture';
import { EventEmitter } from 'node:events';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';
import { SOURCE_UPDATE_UI_CHANNELS } from '@closure/shared-contracts/contracts/channels';
import { parseSourceUpdateView, type SourceUpdateReadView } from '@closure/shared-contracts';

// Only unrelated watch/index/backup/platform I/O is bounded. The real watch
// association map, main-frame guard, native originals and completion stay live.
vi.mock('../main/fs/projectWatcher', () => ({ watchProject: vi.fn(), unwatchProject: vi.fn() }));
vi.mock('../main/db/assetCardsWatcher', () => ({
  startAssetCardsWatcher: vi.fn(),
  stopAssetCardsWatcher: vi.fn(),
}));
vi.mock('../main/db/settingMdWatcher', () => ({
  startSettingMdWatcher: vi.fn(),
  stopSettingMdWatcher: vi.fn(),
}));
vi.mock('../main/db/chapterChunkWatcher', () => ({
  startChapterChunkWatcher: vi.fn(),
  stopChapterChunkWatcher: vi.fn(),
}));
vi.mock('../main/db/materialWatcher', () => ({
  startProjectMaterialWatcher: vi.fn(),
  stopProjectMaterialWatcher: vi.fn(),
}));
vi.mock('../main/db/assetCardsIndexer', async (original) => ({
  ...(await original<typeof import('../main/db/assetCardsIndexer')>()),
  reindexAssetCards: async () => ({ reindexed: 0 }),
}));
vi.mock('../main/db/settingMdIndexer', async (original) => ({
  ...(await original<typeof import('../main/db/settingMdIndexer')>()),
  reindexAllSettingMd: async () => ({}),
}));
vi.mock('../main/db/chapterChunkIndexer', async (original) => ({
  ...(await original<typeof import('../main/db/chapterChunkIndexer')>()),
  rebuildChapterChunks: async () => ({}),
}));
vi.mock('../main/db/materialIndexer', async (original) => ({
  ...(await original<typeof import('../main/db/materialIndexer')>()),
  backfillProjectMaterials: async () => [],
}));
vi.mock('../main/ipc/projectFileIpc', () => ({ registerProjectFileIpc: () => undefined }));
vi.mock('../main/ipc/projectMetaIpc', () => ({ registerProjectMetaIpc: () => undefined }));
vi.mock('../main/ipc/projectLifecycle', () => ({
  registerProjectLifecycleTeardownHook: vi.fn(() => () => {}),
  deleteProject: vi.fn(),
  duplicateProject: vi.fn(),
  renameProject: vi.fn(),
}));
vi.mock('../main/ipc/backupScheduler', () => ({
  noteProjectOpened: () => undefined,
  flushAllPendingForClose: async () => undefined,
}));
vi.mock('../main/core/toolNotify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/core/toolNotify')>()),
  notifyUI: () => undefined,
  notifyProjectQuarantined: () => undefined,
}));

import { registerProjectIpc, getSenderWatchedProjectAssociation } from '../main/ipc/projectIpc';
import { captureAuthorizedNativeProject } from '../main/core/nativeProjectAuthority';
import {
  registerSourceUpdatesIpc,
  type SourceUpdateUiServices,
} from '../main/ipc/sourceUpdatesIpc';
import { resolveProjectWorkIdentity } from '../main/fs/sourceObserver';
import { readDerivedAxisUsage } from '../main/db/derivedAxisUsage';
import { nativeDialoguePorts } from '../main/runtime/piDurable/dialogueHostRegistry';

let senderId = 700;
const senders: EventEmitter[] = [];
function frameEvent(): IpcMainInvokeEvent {
  const mainFrame = {};
  const sender = Object.assign(new EventEmitter(), {
    id: ++senderId,
    mainFrame,
    isDestroyed: () => false,
    send: () => undefined,
  });
  senders.push(sender);
  nativeAxisFixtureState.windows.push({ webContents: sender });
  return { sender, senderFrame: mainFrame } as unknown as IpcMainInvokeEvent;
}
async function install(
  f: NativeAxisCompletionFixture,
  event: IpcMainInvokeEvent,
  extra: Partial<SourceUpdateUiServices> = {},
  watch = true,
) {
  registerProjectIpc();
  if (watch) await nativeAxisFixtureState.ipcHandlers.get('project:watch')!(event, f.root);
  registerSourceUpdatesIpc({
    captureProject: captureAuthorizedNativeProject,
    resolveWork(projectPath) {
      const work = resolveProjectWorkIdentity(projectPath);
      if (!work.ok) throw new Error(work.errorKind);
      return work.identity;
    },
    ports: () => f.ports,
    ...extra,
  });
}
async function read(f: NativeAxisCompletionFixture, event: IpcMainInvokeEvent) {
  const input = { operation: f.operation, axisChapterId: f.chapterId, limit: 1 };
  return parseSourceUpdateView(
    input,
    await nativeAxisFixtureState.ipcHandlers.get(SOURCE_UPDATE_UI_CHANNELS.read)!(event, input),
  );
}
function stripBudgetUnits<T>(value: T): T {
  const clone = structuredClone(value) as Record<string, unknown>;
  delete clone.budgetUnits;
  if (Array.isArray(clone.byCallKey)) {
    for (const g of clone.byCallKey as Array<Record<string, unknown>>) {
      delete g.budgetUnits;
      if (Array.isArray(g.attempts)) {
        for (const a of g.attempts as Array<Record<string, unknown>>) delete a.budgetUnits;
      }
    }
  }
  return clone as T;
}
function nativeStorage(f: NativeAxisCompletionFixture) {
  return f.withNativeDb((db) =>
    Object.fromEntries(
      (
        db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as {
          name: string;
        }[]
      ).map(({ name }) => [
        name,
        db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all(),
      ]),
    ),
  );
}
afterEach(async () => {
  const unwatch = nativeAxisFixtureState.ipcHandlers.get('project:unwatch');
  if (unwatch) await unwatch(frameEvent());
  for (const sender of senders.splice(0)) sender.emit('destroyed');
  await disposeNativeAxisCompletionFixtures();
});

it('normal associated source-update read delivers five actual native current axes and unchanged original charges', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.start();
  const event = frameEvent();
  await install(f, event);
  const association = getSenderWatchedProjectAssociation(event.sender.id);
  expect(association?.sender).toBe(event.sender);
  expect(association?.projectDir).toBe(f.root);
  const usage = await f.readUsage(),
    proof = await f.readCompletions();
  const result = await read(f, event);
  expect(result.axisUsage?.coverage).toBe('qualified');
  expect(result.axisUsage?.rows).toHaveLength(5);
  expect(
    result.axisUsage?.rows.every(
      (row) => row.qualification === 'current' && row.accounting === 'settled',
    ),
  ).toBe(true);
  expect(result.axisUsage?.rows.map((row) => row.completedAnswer)).toEqual(proof.steps);
  expect(result.axisUsage?.nativeUsage).toEqual(stripBudgetUnits(usage));
  expect(usage.calls).toBe(5);
  expect(usage.totalTokens).toBe(15);
  expect(f.calls).toBe(5);
});

it('an operation locator without a real watched-project association cannot load native capabilities', async () => {
  const f = await createNativeAxisCompletionFixture(),
    event = frameEvent();
  const ports = vi.fn(() => f.ports);
  await install(f, event, { ports }, false);
  expect(getSenderWatchedProjectAssociation(event.sender.id)).toBeUndefined();
  await expect(read(f, event)).rejects.toThrow('project-unassociated');
  expect(ports).not.toHaveBeenCalled();
  expect(f.calls).toBe(0);
});

it('a subframe cannot turn the actual watched-project association into read permission', async () => {
  const f = await createNativeAxisCompletionFixture(),
    event = frameEvent();
  const ports = vi.fn(() => f.ports);
  await install(f, event, { ports });
  await expect(read(f, { ...event, senderFrame: {} } as IpcMainInvokeEvent)).rejects.toThrow(
    'untrusted-frame',
  );
  expect(ports).not.toHaveBeenCalled();
  expect(f.calls).toBe(0);
});

it('actual A to B to A association replacement during capability loading refuses without replay', async () => {
  const f = await createNativeAxisCompletionFixture(),
    other = await createNativeAxisCompletionFixture(),
    event = frameEvent();
  await install(f, event, {
    ports: async () => {
      const watch = nativeAxisFixtureState.ipcHandlers.get('project:watch')!;
      await watch(event, other.root);
      await watch(event, f.root);
      return f.ports;
    },
  });
  const original = getSenderWatchedProjectAssociation(event.sender.id);
  expect(original).toBeDefined();
  await expect(read(f, event)).rejects.toThrow('project-association-changed');
  expect(getSenderWatchedProjectAssociation(event.sender.id)).not.toBe(original);
  expect(f.calls).toBe(0);
  expect(other.calls).toBe(0);
});

it('normal read finalizer rejects same-byte chapter replacement after real proof while retaining all charges', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.start();
  const event = frameEvent(),
    usage = await f.readUsage();
  await install(f, event, {
    readAxisUsage: async (...args) => {
      const result = await readDerivedAxisUsage(...args);
      expect(result.coverage).toBe('qualified');
      const file = path.join(f.root, 'chapters', `${f.chapterId}.md`),
        bytes = readFileSync(file);
      renameSync(file, `${file}.kept-original`);
      writeFileSync(file, bytes);
      return result;
    },
  });
  const result = await read(f, event);
  expect(result.axisUsage?.coverage).toBe('incomplete');
  expect(result.axisUsage?.gaps).toContain('source-not-current');
  expect(result.axisUsage?.rows.every((row) => row.qualification === 'stale')).toBe(true);
  expect(result.axisUsage?.nativeUsage).toEqual(stripBudgetUnits(usage));
  expect(f.calls).toBe(5);
});

it('normal read finalizer rejects work identity replacement after real native proof', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.start();
  const event = frameEvent();
  await install(f, event, {
    readAxisUsage: async (...args) => {
      const result = await readDerivedAxisUsage(...args);
      expect(result.coverage).toBe('qualified');
      const file = path.join(f.root, 'project.yaml');
      const yaml = await import('yaml'),
        doc = yaml.parse(readFileSync(file, 'utf8')) as { meta: { id: string } };
      doc.meta.id = '00000000-0000-4000-8000-000000000123';
      writeFileSync(file, yaml.stringify(doc));
      return result;
    },
  });
  await expect(read(f, event)).rejects.toThrow('axis-usage-work-mismatch');
  expect(f.calls).toBe(5);
});

it('normal read preserves unknown native usage and never replays the blocked paid attempt', async () => {
  const f = await createNativeAxisCompletionFixture();
  f.control.unknownUsageAt = 1;
  await f.start();
  const event = frameEvent();
  await install(f, event);
  const calls = f.calls,
    usage = await f.readUsage();
  const result: SourceUpdateReadView = await read(f, event);
  expect(result.axisUsage?.nativeUsage).toEqual(stripBudgetUnits(usage));
  expect(usage.hasUnknown).toBe(true);
  // Settled/unknown attempts release in-flight heldTokens to 0 (aligned to in-flight only)
  expect(usage.heldTokens).toBe(0);
  expect(result.axisUsage?.coverage).toBe('incomplete');
  expect(result.axisUsage?.rows.every((row) => row.qualification !== 'current')).toBe(true);
  expect(f.calls).toBe(calls);
});

it('normal associated cold read uses real registry readonly originals after the author host closes', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.start();
  const event = frameEvent();
  await install(f, event, { ports: () => nativeDialoguePorts });
  const proof = await f.readCompletions(),
    usage = await f.readUsage();
  await f.host.close();
  const before = nativeStorage(f),
    calls = f.calls;
  const result = await read(f, event);
  expect(result.axisUsage?.coverage).toBe('qualified');
  expect(result.axisUsage?.rows.every((row) => row.qualification === 'current')).toBe(true);
  expect(result.axisUsage?.rows.map((row) => row.completedAnswer)).toEqual(proof.steps);
  expect(result.axisUsage?.nativeUsage).toEqual(stripBudgetUnits(usage));
  expect(nativeStorage(f)).toEqual(before);
  expect(f.calls).toBe(calls);
  expect(calls).toBe(5);
});

it('normal read refuses actual cancellation after real proof instead of returning captured current axes', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.start();
  const event = frameEvent();
  await install(f, event, {
    readAxisUsage: async (...args) => {
      const result = await readDerivedAxisUsage(...args);
      expect(result.coverage).toBe('qualified');
      await f.ports.cancelNativeSourceUpdate!(f.action);
      return result;
    },
  });
  await expect(read(f, event)).rejects.toThrow();
  expect(await f.readUsage()).toMatchObject({ calls: 5, totalTokens: 15 });
  expect(f.calls).toBe(5);
});

it('normal read refuses late actual usage mutation after proof and preserves every original charge', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.start();
  const event = frameEvent();
  await install(f, event, {
    readAxisUsage: async (...args) => {
      const result = await readDerivedAxisUsage(...args);
      expect(result.coverage).toBe('qualified');
      f.withNativeDb((db) => {
        const row = db
          .prepare('SELECT attempt_id,outcome_json FROM closure_pi_attempts ORDER BY rowid LIMIT 1')
          .get() as { attempt_id: string; outcome_json: string };
        const outcome = JSON.parse(row.outcome_json);
        outcome.reason = 'usage-unknown:TEST final delivery mutation';
        db.prepare(
          "UPDATE closure_pi_attempts SET status='unknown',outcome_json=? WHERE attempt_id=?",
        ).run(JSON.stringify(outcome), row.attempt_id);
      });
      return result;
    },
  });
  await expect(read(f, event)).rejects.toThrow();
  expect(await f.readUsage()).toMatchObject({ calls: 5, totalTokens: 15, hasUnknown: true });
  expect(f.calls).toBe(5);
});

it('normal read refuses effective configuration drift after real proof in its final delivery window', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.start();
  const event = frameEvent();
  await install(f, event, {
    readAxisUsage: async (...args) => {
      const result = await readDerivedAxisUsage(...args);
      expect(result.coverage).toBe('qualified');
      nativeAxisFixtureState.configPatch = { baseUrl: 'http://TEST-final-config.invalid' };
      return result;
    },
  });
  await expect(read(f, event)).rejects.toThrow();
  expect(f.calls).toBe(5);
});

it('normal read rejects an older outer action head when completion arrives before the diagnostic starts', async () => {
  const f = await createNativeAxisCompletionFixture(),
    event = frameEvent();
  await install(f, event, {
    readAxisUsage: async (...args) => {
      expect(args[0].expectedNativeView?.state).toBe('prepared');
      expect((await f.start()).state).toBe('completed');
      return readDerivedAxisUsage(...args);
    },
  });
  await expect(read(f, event)).rejects.toThrow('axis-usage-native-head-mismatch');
  expect(f.calls).toBe(5);
});

it('normal read binds returned charges to the actual completion snapshot after a settled correction', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.start();
  const event = frameEvent();
  const before = await f.readUsage();
  let corrected = false;
  await install(f, event, {
    ports: () => ({
      ...f.ports,
      readNativeSourceUpdateAxisCompletions: async (input, capture) => {
        f.withNativeDb((db) => {
          const row = db
            .prepare(
              'SELECT attempt_id,outcome_json,usage_json FROM closure_pi_attempts ORDER BY rowid LIMIT 1',
            )
            .get() as { attempt_id: string; outcome_json: string; usage_json: string };
          const outcome = JSON.parse(row.outcome_json),
            usage = JSON.parse(row.usage_json);
          expect(outcome.runBudget.settledTokens).toBe(3);
          outcome.runBudget.settledTokens = 4;
          usage.input += 1;
          usage.totalTokens += 1;
          db.prepare(
            'UPDATE closure_pi_attempts SET outcome_json=?,usage_json=? WHERE attempt_id=?',
          ).run(JSON.stringify(outcome), JSON.stringify(usage), row.attempt_id);
        });
        corrected = true;
        return f.ports.readNativeSourceUpdateAxisCompletions(input, capture);
      },
    }),
  });
  await expect(read(f, event)).rejects.toThrow('axis-usage-native-usage-changed');
  expect(corrected).toBe(true);
  expect(before.totalTokens).toBe(15);
  expect(await f.readUsage()).toMatchObject({ totalTokens: 16, calls: 5, hasUnknown: false });
  expect(f.calls).toBe(5);
});

it('normal read refuses cancellation observed in its later native action head', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.start();
  const event = frameEvent();
  let reads = 0;
  await install(f, event, {
    ports: () => ({
      ...f.ports,
      readNativeSourceUpdate: async (input) => {
        if (++reads === 3) await f.ports.cancelNativeSourceUpdate!(f.action);
        return f.ports.readNativeSourceUpdate!(input);
      },
    }),
  });
  await expect(read(f, event)).rejects.toThrow('axis-usage-native-head-mismatch');
  expect(reads).toBe(3);
  expect(await f.readUsage()).toMatchObject({ calls: 5, totalTokens: 15 });
  expect(f.calls).toBe(5);
});

it('normal read refuses a changed action head even when completion rejects before delivering a witness', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.start();
  const event = frameEvent();
  await install(f, event, {
    ports: () => ({
      ...f.ports,
      readNativeSourceUpdateAxisCompletions: async (input, capture) => {
        await f.ports.cancelNativeSourceUpdate!(f.action);
        return f.ports.readNativeSourceUpdateAxisCompletions(input, capture);
      },
    }),
  });
  await expect(read(f, event)).rejects.toThrow('axis-usage-native-head-mismatch');
  expect(await f.readUsage()).toMatchObject({ calls: 5, totalTokens: 15 });
  expect(f.calls).toBe(5);
});
