import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { projectDocumentSchema, WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import {
  CARD_RELATIONS_IPC,
  CHARACTER_GRAPH_IPC,
  type CardRelationsElectronAPI,
  type CharacterGraphElectronAPI,
} from '@closure/shared-contracts/contracts/character-graph-bridge';

const transport = vi.hoisted(() => ({
  home: process.env.APPDATA ?? '',
  handlers: new Map<string, (event: IpcMainInvokeEvent, ...input: unknown[]) => unknown>(),
}));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => transport.home,
    default: { ...actual, homedir: () => transport.home },
  };
});
vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    app: Object.assign(new EventEmitter(), {
      isPackaged: false,
      getPath: () => transport.home,
      getVersion: () => '0.5.0',
    }),
    ipcMain: {
      handle: vi.fn(
        (name: string, handler: (event: IpcMainInvokeEvent, ...input: unknown[]) => unknown) => {
          if (transport.handlers.has(name)) throw new Error(`duplicate-handler:${name}`);
          transport.handlers.set(name, handler);
        },
      ),
    },
    BrowserWindow: { getAllWindows: () => [] },
    dialog: {},
    shell: {},
  };
});

import { closeDb } from '@closure/storage-engine/db';
import { closeProjectSqliteDatabase } from '@closure/storage-engine/db/projectDatabase';
import { releaseProjectHandles } from '../main/ipc/projectLifecycle';
import { PiGatewayServices } from '@closure/pi-runtime-host/runtime/piDurable/gatewayServices';
import { openClosurePiStorage } from '@closure/pi-runtime-host/runtime/piDurable/storage';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { enrichFactsWithEpisodeRefs } from '../main/db/narrativeReadQualification';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import { registerProjectIpc } from '../main/ipc/projectIpc';
import { upgradeAuthorDomainBeforeEdit } from '../main/characterGraph/authorDomainUpgrade';
import { CHARACTER_GRAPH_ACTION_KIND } from '../main/characterGraph/nativeOwner';
import { registerCharacterGraphIpc } from '../main/characterGraph/registration';
import { readNativeChapterProjectDocumentWithShaReadonly } from '../main/runtime/nativeChapterSourceReceipt';
import {
  getNativeProjectDocumentCacheStats,
  invalidateNativeProjectDocumentCache,
  resetNativeProjectDocumentCacheStats,
} from '@closure/storage-engine/fs/nativeProjectDocumentCache';
import * as native from '../main/runtime/piDurable/dialogueHostRegistry';
import * as storageDb from '@closure/storage-engine/db';
import {
  closeNativeReadonlyPool,
  withNativeReadonlySnapshot,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import {
  assertNoPendingNativeRestore,
  getNativeRestoreLatchCacheStats,
  invalidateNativeRestoreLatchCache,
  resetNativeRestoreLatchCacheStats,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeRestoreReceipt';
import {
  DEFAULT_SINGLE_INSTANCE_LEASE_MS,
  OwnerFence,
} from '@closure/pi-runtime-host/runtime/piDurable/ownerFence';
import {
  invalidateReadContextProjectFactsCache,
  readReadContextProjectFacts,
} from '@closure/storage-engine/fs/readContextProjectFacts';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { rmBestEffort } from './rmBestEffort';

const tempDirs: string[] = [];
const hostProjectDirs: string[] = [];

function ageFilePastRacyGuard(filePath: string, secondsAgo = 5): void {
  const past = new Date(Date.now() - secondsAgo * 1000);
  utimesSync(filePath, past, past);
}

afterAll(() => native.closeAllDialogueHosts());

afterEach(async () => {
  while (hostProjectDirs.length > 0) {
    const dir = hostProjectDirs.pop();
    if (dir) await native.closeDialogueHostsForProject(dir);
  }
  closeNativeReadonlyPool();
  invalidateNativeRestoreLatchCache();
  resetNativeRestoreLatchCacheStats();
  closeDb();
  vi.restoreAllMocks();
  transport.handlers.clear();
  invalidateNativeProjectDocumentCache();
  invalidateReadContextProjectFactsCache();
  resetNativeProjectDocumentCacheStats();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmBestEffort(dir);
  }
});

describe('character-graph main-process readonly cache & racy-write guard', () => {
  it('bypasses cache within 100ms racy-write window, caches steady-state reads deeply frozen, and invalidates on modification/hardlink/symlink', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cg-perf-cache-'));
    tempDirs.push(dir);
    allowPath(dir);
    const projectFile = path.join(dir, 'project.yaml');
    const yamlV1 =
      'meta:\n  id: work-alpha\nepisode_outlines:\n  - id: ep-1\n    index: 0\nnovel:\n  chapters: []\nasset_cards:\n  - id: char-1\n    type: character\n';
    const yamlV2 =
      'meta:\n  id: work-bravo\nepisode_outlines:\n  - id: ep-1\n    index: 0\nnovel:\n  chapters: []\nasset_cards:\n  - id: char-1\n    type: character\n';

    // 1. Fresh write inside 100ms racy-write guard window MUST NOT serve stale cache.
    writeFileSync(projectFile, yamlV1, 'utf8');
    resetNativeProjectDocumentCacheStats();
    const hot1 = readNativeChapterProjectDocumentWithShaReadonly(dir);
    expect((hot1.doc.meta as { id: string }).id).toBe('work-alpha');
    // Same-length overwrite inside the 100ms window must read fresh bytes.
    writeFileSync(projectFile, yamlV2, 'utf8');
    const hot2 = readNativeChapterProjectDocumentWithShaReadonly(dir);
    expect((hot2.doc.meta as { id: string }).id).toBe('work-bravo');
    expect(getNativeProjectDocumentCacheStats().hits).toBe(0);

    // 2. Once outside the 100ms racy guard window, steady-state reads hit LRU cache and return deep-frozen values.
    ageFilePastRacyGuard(projectFile);
    resetNativeProjectDocumentCacheStats();
    const first = readNativeChapterProjectDocumentWithShaReadonly(dir);
    expect(getNativeProjectDocumentCacheStats()).toEqual({ hits: 0, misses: 1 });
    expect(Object.isFrozen(first.doc)).toBe(true);
    expect(Object.isFrozen(first.source)).toBe(true);
    expect(() => {
      (first.doc.meta as { id: string }).id = 'tampered';
    }).toThrow(TypeError);

    for (let i = 0; i < 10; i += 1) {
      const hit = readNativeChapterProjectDocumentWithShaReadonly(dir);
      expect(hit.sha256).toBe(first.sha256);
    }
    // readReadContextProjectFacts reuses cached doc (0 extra YAML parses) and caches facts too.
    const facts1 = readReadContextProjectFacts(dir);
    const facts2 = readReadContextProjectFacts(dir);
    expect(facts1?.workId).toBe('work-bravo');
    expect(facts2).toBe(facts1);
    expect(Object.isFrozen(facts1)).toBe(true);
    expect(getNativeProjectDocumentCacheStats().misses).toBe(1);
    expect(getNativeProjectDocumentCacheStats().hits).toBeGreaterThanOrEqual(11);

    // 3. enrichFactsWithEpisodeRefs short-circuits when novelChapters is empty OR came from
    //    readReadContextProjectFacts on a real multi-chapter book without explicit episodeRefs (0 misses).
    const beforeStats = getNativeProjectDocumentCacheStats();
    const enriched = enrichFactsWithEpisodeRefs(dir, {
      episodeOutlines: [{ id: 'ep-1', index: 0 }],
      novelChapters: [],
    });
    expect(enriched?.novelChapters).toEqual([]);
    expect(getNativeProjectDocumentCacheStats()).toEqual(beforeStats);

    const yaml48 = [
      'meta:',
      '  id: work-48ch',
      'episode_outlines:',
      ...Array.from({ length: 48 }, (_, i) => `  - id: ep-${i + 1}\n    index: ${i}`),
      'novel:',
      '  chapters:',
      ...Array.from({ length: 48 }, (_, i) => `    - id: ch-${i + 1}\n      sort_order: ${i}`),
      'asset_cards:',
      '  - id: char-1',
      '    type: character',
    ].join('\n');
    writeFileSync(projectFile, yaml48, 'utf8');
    ageFilePastRacyGuard(projectFile, 4);
    resetNativeProjectDocumentCacheStats();
    const facts48 = readReadContextProjectFacts(dir);
    expect(facts48?.novelChapters).toHaveLength(48);
    expect(getNativeProjectDocumentCacheStats()).toEqual({ hits: 0, misses: 1 });
    const enriched48 = enrichFactsWithEpisodeRefs(dir, facts48);
    expect(enriched48).toBe(facts48);
    expect(getNativeProjectDocumentCacheStats()).toEqual({ hits: 0, misses: 1 });

    // Restore yamlV2 so subsequent assertions remain exact.
    writeFileSync(projectFile, yamlV2, 'utf8');
    ageFilePastRacyGuard(projectFile, 4);
    expect(readNativeChapterProjectDocumentWithShaReadonly(dir).sha256).toBeTruthy();

    // 4. Subsequent file edit invalidates cache cleanly.
    writeFileSync(projectFile, yamlV1, 'utf8');
    ageFilePastRacyGuard(projectFile, 3);
    const afterEdit = readNativeChapterProjectDocumentWithShaReadonly(dir);
    expect((afterEdit.doc.meta as { id: string }).id).toBe('work-alpha');
    expect(readReadContextProjectFacts(dir)?.workId).toBe('work-alpha');

    // 5. Hardlink (nlink > 1) and symlink bypass cache and are rejected.
    const hardlinkPath = path.join(dir, 'hardlink.yaml');
    linkSync(projectFile, hardlinkPath);
    expect(() => readNativeChapterProjectDocumentWithShaReadonly(dir)).toThrow(
      'native-chapter-source-project-unreadable',
    );
    expect(readReadContextProjectFacts(dir)).toBeUndefined();

    const symDir = mkdtempSync(path.join(tmpdir(), 'cg-perf-sym-'));
    tempDirs.push(symDir);
    allowPath(symDir);
    const symFile = path.join(symDir, 'project.yaml');
    writeFileSync(symFile, yamlV1, 'utf8');
    ageFilePastRacyGuard(symFile);
    expect(readNativeChapterProjectDocumentWithShaReadonly(symDir).sha256).toBeTruthy();
    renameSync(symFile, path.join(symDir, 'real.yaml'));
    symlinkSync(path.join(symDir, 'real.yaml'), symFile, 'file');
    expect(() => readNativeChapterProjectDocumentWithShaReadonly(symDir)).toThrow(
      'native-chapter-source-project-unreadable',
    );
  });
});

describe('character-graph hot read IPCs: zero project lock, throttled lease renew, and SQLite partial indexes', () => {
  async function createRegisteredProject() {
    const home = mkdtempSync(path.join(tmpdir(), 'cg-perf-ipc-'));
    tempDirs.push(home);
    transport.home = home;
    mkdirSync(path.join(home, WORKSPACE_DIRECTORY_NAME, 'data'), { recursive: true });
    const root = mkdtempSync(path.join(home, 'work-'));
    hostProjectDirs.push(root);
    allowPath(root);
    const charIds = [randomUUID(), randomUUID()];
    const document = projectDocumentSchema.parse({
      ...createEmptyProjectDocument('Perf Guard Graph'),
      narrative_domain: { version: 1, cardNodes: [], issues: [] },
      episode_outlines: [],
      asset_cards: charIds.map((id, index) => ({
        id,
        name: `Character ${index}`,
        type: 'character',
        summary: '',
        status: 'active',
      })),
      relationship_graph: { version: 1, nodes: [], edges: [] },
      field_metadata: {
        relationship_graph: {
          version: 1,
          source: 'user',
          locked: false,
          stale: false,
          dependsOn: [],
        },
      },
    });
    saveProject(root, document);
    const { projectId } = ensureProject({
      name: document.meta.name,
      type: 'novel',
      path: root,
      localFingerprint: root,
    });
    document.meta.project_id = projectId;
    saveProject(root, document);
    ageFilePastRacyGuard(path.join(root, 'project.yaml'));

    const url = 'file:///cg-perf-guard/index.html';
    const frame = { url };
    const sender = Object.assign(new EventEmitter(), {
      id: 4242,
      mainFrame: frame,
      isDestroyed: () => false,
      getURL: () => frame.url,
      send: vi.fn(),
    });
    const win = { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow;
    const event = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
    registerProjectIpc();
    await transport.handlers.get('project:watch')!(event, root);
    const off = registerCharacterGraphIpc({ getMainWindow: () => win, rendererDocumentUrl: url });
    let seq = 0;
    const call = () => ({ projectId, requestId: `perf-read-${++seq}` });
    const invoke = async <K extends keyof CharacterGraphElectronAPI>(
      name: K,
      input: Parameters<CharacterGraphElectronAPI[K]>[0],
    ) =>
      (await transport.handlers.get(CHARACTER_GRAPH_IPC[name])!(event, input)) as Awaited<
        ReturnType<CharacterGraphElectronAPI[K]>
      >;
    const invokeCard = async <K extends keyof CardRelationsElectronAPI>(
      name: K,
      input: Parameters<CardRelationsElectronAPI[K]>[0],
    ) =>
      (await transport.handlers.get(CARD_RELATIONS_IPC[name])!(event, input)) as Awaited<
        ReturnType<CardRelationsElectronAPI[K]>
      >;
    return { root, projectId, off, call, invoke, invokeCard };
  }

  it('completes all 4 hot read IPCs while withProjectLock is externally held, with 0 lease renewals, 0 YAML cache misses, and indexed entries queries', async () => {
    let fakeNow = Date.now();
    const realNow = Date.now;
    Date.now = () => fakeNow;
    let f!: Awaited<ReturnType<typeof createRegisteredProject>>;
    try {
      f = await createRegisteredProject();
      await native.ensureDialogueHost(f.root);
    } finally {
      Date.now = realNow;
    }

    const renewSpy = vi.spyOn(OwnerFence.prototype, 'renew');
    try {
      // Cold warmup creates initial `author-read` entry and populates readonly cache.
      const warm = await f.invoke('bootstrapCharacterGraph', { ...f.call(), mode: 'authored' });
      if (warm.status !== 'available') throw new Error(warm.reason);

      // Reset counters after cold warmup.
      renewSpy.mockClear();
      resetNativeProjectDocumentCacheStats();

      // Hold the project write lock externally (simulating an active Agent write tool)
      // and prove ALL 4 hot read IPCs + upgradeAuthorDomainBeforeEdit complete without deadlocking!
      let releaseLock!: () => void;
      const lockHeld = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
      let lockEntered!: () => void;
      const entered = new Promise<void>((resolve) => {
        lockEntered = resolve;
      });
      const lockHolder = withProjectLock(f.root, async () => {
        lockEntered();
        await lockHeld;
      });
      await entered;

      try {
        await upgradeAuthorDomainBeforeEdit(f.root, () => undefined);
        const boot = await f.invoke('bootstrapCharacterGraph', { ...f.call(), mode: 'authored' });
        if (boot.status !== 'available') throw new Error(boot.reason);
        const [chars, layout, recovery, cardRelations] = await Promise.all([
          f.invoke('readCharacterGraphCharacters', {
            context: boot.context,
            requestId: f.call().requestId,
          }),
          f.invoke('readCharacterGraphLayout', f.call()),
          f.invoke('readCharacterGraphRecovery', f.call()),
          f.invokeCard('readCardRelations', f.call()),
        ]);
        expect(chars.unmappedCharacters).toHaveLength(2);
        expect(layout.revision).toBe(0);
        expect(recovery.operations).toEqual([]);
        expect(cardRelations.status).toBe('ready');
      } finally {
        releaseLock();
        await lockHolder;
      }

      // Hot state: 0 YAML cache misses, 0 synchronous lease renewals!
      expect(getNativeProjectDocumentCacheStats().misses).toBe(0);
      expect(getNativeProjectDocumentCacheStats().hits).toBeGreaterThan(0);
      expect(renewSpy).toHaveBeenCalledTimes(0);

      // Verify SQLite uses the partial expression indexes on `entries` (no full table SCAN).
      const plans = withNativeReadonlySnapshot(f.root, (tx) => {
        const authorReadPlan = tx.allSync<{ detail: string }>(
          `EXPLAIN QUERY PLAN SELECT record FROM entries WHERE json_extract(record,'$.kind')='${CHARACTER_GRAPH_ACTION_KIND}'
          AND json_extract(record,'$.data.packet.registryId')=? AND json_extract(record,'$.data.event.kind')='author-read'
          AND json_extract(record,'$.data.event.factsHash')=? AND json_extract(record,'$.data.packet.source.sha256')=? ORDER BY id DESC LIMIT 1`,
          f.projectId,
          'hash',
          'sha',
        );
        const recoveryPlan = tx.allSync<{ detail: string }>(
          `EXPLAIN QUERY PLAN SELECT record FROM entries WHERE json_extract(record,'$.kind')='${CHARACTER_GRAPH_ACTION_KIND}'
          AND json_extract(record,'$.data.packet.registryId')=? AND json_extract(record,'$.data.event.kind')='command'
          AND json_type(record,'$.data.event.command.surface') IS NULL ORDER BY id LIMIT 257`,
          f.projectId,
        );
        const restorePlan = tx.allSync<{ detail: string }>(
          `EXPLAIN QUERY PLAN SELECT e.record FROM entries e
          WHERE json_extract(e.record,'$.kind')='closure.git-restore-action'
            AND json_extract(e.record,'$.data.packet.projectPath')=? ORDER BY e.id DESC LIMIT 2`,
          f.root,
        );
        return {
          authorRead: authorReadPlan.map((r) => r.detail).join(' | '),
          recovery: recoveryPlan.map((r) => r.detail).join(' | '),
          restore: restorePlan.map((r) => r.detail).join(' | '),
        };
      });
      expect(plans.authorRead).toContain('closure_pi_entries_char_graph_author_read');
      expect(plans.recovery).toContain('closure_pi_entries_char_graph_command');
      expect(plans.restore).toContain('closure_pi_entries_git_restore');

      // Steady-state aged pi-durable.sqlite: restore latch hits stat cache (0 DB opens) and
      // 4 warm CharacterGraph IPCs + card-relations:read open <= 2 readonly SQLite handles total!
      closeNativeReadonlyPool(f.root);
      invalidateNativeRestoreLatchCache(f.root);
      const durableFile = path.join(
        f.root,
        WORKSPACE_DIRECTORY_NAME,
        'runtime',
        'pi-durable.sqlite',
      );
      ageFilePastRacyGuard(durableFile, 5);
      for (const sidecar of [`${durableFile}-wal`, `${durableFile}-shm`]) {
        try {
          ageFilePastRacyGuard(sidecar, 5);
        } catch {
          // optional sidecar
        }
      }
      // Prime restore-latch clean cache once, then assert subsequent IPC burst opens <= 2 DBs.
      assertNoPendingNativeRestore(f.root);
      resetNativeRestoreLatchCacheStats();
      const openDbSpy = vi.spyOn(storageDb, 'openManagedSqliteDatabase');
      const warmBoot = await f.invoke('bootstrapCharacterGraph', { ...f.call(), mode: 'authored' });
      if (warmBoot.status !== 'available') throw new Error(warmBoot.reason);
      const [, , , warmCards] = await Promise.all([
        f.invoke('readCharacterGraphCharacters', {
          context: warmBoot.context,
          requestId: f.call().requestId,
        }),
        f.invoke('readCharacterGraphLayout', f.call()),
        f.invoke('readCharacterGraphRecovery', f.call()),
        f.invokeCard('readCardRelations', f.call()),
      ]);
      expect(warmCards.status).toBe('ready');
      expect(getNativeRestoreLatchCacheStats().misses).toBe(0);
      expect(getNativeRestoreLatchCacheStats().hits).toBeGreaterThan(0);
      expect(openDbSpy.mock.calls.length).toBeLessThanOrEqual(2);

      // Even inside the <100ms racy-write window (fresh mtime, restore-latch cache bypassed),
      // a full `card-relations:read` flight must stay <= 2 SQLite opens via scoped handle reuse.
      closeNativeReadonlyPool(f.root);
      invalidateNativeRestoreLatchCache(f.root);
      const now = new Date();
      utimesSync(durableFile, now, now);
      openDbSpy.mockClear();
      const racyCards = await f.invokeCard('readCardRelations', f.call());
      expect(racyCards.status).toBe('ready');
      expect(openDbSpy.mock.calls.length).toBeLessThanOrEqual(2);
      openDbSpy.mockRestore();

      // Advance clock past 50% of lease duration: next read IPC renews ONCE, following call does not.
      fakeNow += Math.floor(DEFAULT_SINGLE_INSTANCE_LEASE_MS / 2) + 10_000;
      await f.invoke('readCharacterGraphRecovery', f.call());
      expect(renewSpy).toHaveBeenCalledTimes(1);
      await f.invoke('readCharacterGraphRecovery', f.call());
      expect(renewSpy).toHaveBeenCalledTimes(1);
    } finally {
      f.off();
    }
  });

  it('releases pooled pi-durable readonly handles immediately on project DB close / releaseProjectHandles and invalidates restore-latch cache on latchAdmission', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pi-durable-lock-latch-'));
    tempDirs.push(dir);
    allowPath(dir);
    const dbPath = path.join(dir, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite');
    mkdirSync(path.dirname(dbPath), { recursive: true });

    const opened = await openClosurePiStorage({
      dbPath,
      openMode: 'create',
      ownerId: `test-latch:${dir}`,
    });
    const services = new PiGatewayServices(opened.adapter, { projectPath: dir });
    try {
      // Age DB + sidecars past 100ms racy guard so restore-latch cache & idlePool activate.
      ageFilePastRacyGuard(dbPath, 5);
      for (const sidecar of [`${dbPath}-wal`, `${dbPath}-shm`]) {
        try {
          ageFilePastRacyGuard(sidecar, 5);
        } catch {
          // optional sidecar
        }
      }

      // 1. Prime restore-latch clean cache, then mutate latch via already-open GatewayServices.
      resetNativeRestoreLatchCacheStats();
      assertNoPendingNativeRestore(dir);
      assertNoPendingNativeRestore(dir);
      expect(getNativeRestoreLatchCacheStats().hits).toBe(1);

      services.latchAdmission('git-restore:test-r1-invalidation');
      expect(() => assertNoPendingNativeRestore(dir)).toThrow('native-restore-pending');

      services.unlatchAdmission();
      expect(() => assertNoPendingNativeRestore(dir)).not.toThrow();
    } finally {
      await opened.storage.close(BACKGROUND_CONTEXT);
    }

    // 2. Pool a steady-state readonly handle via withNativeReadonlySnapshot, then prove
    //    closeProjectSqliteDatabase (projectDbCloseHook) AND releaseProjectHandles release OS locks immediately.
    ageFilePastRacyGuard(dbPath, 5);
    withNativeReadonlySnapshot(dir, (tx) => {
      tx.getSync('SELECT 1 AS ok');
    });
    closeProjectSqliteDatabase(dir);
    const movedOnce = path.join(
      dir,
      WORKSPACE_DIRECTORY_NAME,
      'runtime',
      'pi-durable-renamed.sqlite',
    );
    renameSync(dbPath, movedOnce);
    renameSync(movedOnce, dbPath);

    ageFilePastRacyGuard(dbPath, 5);
    withNativeReadonlySnapshot(dir, (tx) => {
      tx.getSync('SELECT 1 AS ok');
    });
    await releaseProjectHandles(dir, 'delete');
    const renamedDir = `${dir}-renamed`;
    tempDirs.push(renamedDir);
    renameSync(dir, renamedDir);
  });
});
