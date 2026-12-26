import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  reduceSubject,
  type WorldOverview,
  type WorldSliceDetail,
  type WorldSubjectDetail,
} from '@closure/shared-contracts';
import {
  worldOverviewSchema,
  worldSliceDetailSchema,
  worldSubjectDetailSchema,
} from '@closure/shared-contracts/server';
import {
  clearEphemeralShowcaseProject,
  registerEphemeralShowcaseProject,
  SHOWCASE_SANDBOX_PROJECT_ID,
} from '@closure/storage-engine/db/projectRepository';
import {
  isProjectSqliteDatabaseOpen,
  resolveProjectSqlitePath,
} from '@closure/storage-engine/db/projectDatabase';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { registerShowcaseSenderProjectResolver } from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  clearShowcaseWorldLedgerSeedCache,
  loadShowcaseWorldLedgerSeed,
  SHOWCASE_WORLD_SEED_FILENAME,
  SHOWCASE_WORLD_SEED_MAX_BYTES,
} from '../main/ipc/showcaseWorldLedgerSeed';
import { registerWorldIpc } from '../main/ipc/worldIpc';
import { runLifecycleTeardownHooks } from '../main/ipc/projectLifecycle';
import { rmBestEffort } from './rmBestEffort';

const harness = vi.hoisted(() => ({
  handlers: new Map<string, (e: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>>(),
}));

vi.mock('electron', async () => {
  const { EventEmitter: EE } = await import('node:events');
  return {
    app: Object.assign(new EE(), {
      isPackaged: false,
      getPath: () => tmpdir(),
      getVersion: () => '0.5.0',
    }),
    ipcMain: {
      handle: vi.fn(
        (ch: string, fn: (e: IpcMainInvokeEvent, ...a: unknown[]) => Promise<unknown>) =>
          harness.handlers.set(ch, fn),
      ),
      removeHandler: vi.fn((ch: string) => harness.handlers.delete(ch)),
    },
    BrowserWindow: { getAllWindows: () => [] },
    dialog: {},
    shell: {},
  };
});

const SHOWCASE_RESOURCE_DIR = path.resolve(__dirname, '../resources/showcase-project');
const tempDirs: string[] = [];

function snapshotDirState(rootDir: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const ent of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) out.push(`${path.relative(rootDir, full)}:${statSync(full).size}`);
    }
  };
  walk(rootDir);
  return out;
}

function makeFakeMainEvent(): IpcMainInvokeEvent {
  const mainFrame = {
    routingId: 1,
    url: 'file:///closure-test/index.html',
    isDestroyed: () => false,
  };
  const sender = { id: 88, mainFrame, isDestroyed: () => false, getURL: () => mainFrame.url };
  return { sender, senderFrame: mainFrame } as unknown as IpcMainInvokeEvent;
}

function mountShowcaseCopy(prefix: string, registerActive = true): string {
  const sandboxDir = mkdtempSync(path.join(tmpdir(), `${prefix}-`));
  tempDirs.push(sandboxDir);
  cpSync(SHOWCASE_RESOURCE_DIR, sandboxDir, { recursive: true });
  allowPath(sandboxDir);
  if (registerActive) {
    const now = new Date().toISOString();
    registerEphemeralShowcaseProject({
      projectId: SHOWCASE_SANDBOX_PROJECT_ID,
      name: '魔法少女米浴',
      type: 'novel',
      localFingerprint: sandboxDir,
      path: sandboxDir,
      identityBackfillPending: false,
      createdAt: now,
      updatedAt: now,
    });
  }
  return sandboxDir;
}

describe('showcase world ledger seed (00000 pure-memory readonly projection)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    harness.handlers.clear();
    clearShowcaseWorldLedgerSeedCache();
  });
  afterEach(() => {
    clearShowcaseWorldLedgerSeedCache();
    registerShowcaseSenderProjectResolver(null);
    clearEphemeralShowcaseProject();
  });
  afterAll(() => {
    for (const dir of tempDirs) {
      revokePath(dir);
      rmBestEffort(dir);
    }
  });

  it('validates schema, size, project.yaml ID alignment, all-ages, 5 axes, and zero sp01', () => {
    const sandboxDir = mountShowcaseCopy('sc-world-ledger-schema');
    const seedPath = path.join(sandboxDir, '.closure', SHOWCASE_WORLD_SEED_FILENAME);
    expect(statSync(seedPath).size).toBeLessThanOrEqual(SHOWCASE_WORLD_SEED_MAX_BYTES);
    const projectYaml = readFileSync(path.join(sandboxDir, 'project.yaml'), 'utf8');
    const bundle = loadShowcaseWorldLedgerSeed(sandboxDir)!;
    expect(bundle).not.toBeNull();
    const sp =
      'char-rice-shower char-mihono-bourbon char-hoshino-aoi char-stardust-remnant loc-belltower gf-blue-rose-dagger';
    expect(bundle.subjects.map((s) => s.id)).toEqual(sp.split(' '));
    for (const s of bundle.subjects) expect(projectYaml).toContain(`id: ${s.id}`);
    expect(bundle.slices.map((s) => s.storyTime)).toEqual([1, 2, 3]);
    expect(bundle.patches.length).toBeGreaterThanOrEqual(14);
    expect(bundle.patches.length).toBeLessThanOrEqual(16);
    expect(new Set(bundle.patches.map((p) => p.axis))).toEqual(
      new Set(['physical', 'cognitive', 'emotional', 'relational', 'factional']),
    );
    expect(
      bundle.patches.every((p) => ['ch01', 'ch02', 'ch03'].includes(p.evidenceSceneId ?? '')),
    ).toBe(true);
    expect(JSON.stringify(bundle)).not.toMatch(/sp01|adult_only|internal_unlocked|r18/i);
  });

  it('rejects tampered sp01/adult payloads, mismatched project paths, and symlinks', () => {
    const sandboxDir = mountShowcaseCopy('sc-world-ledger-tamper');
    const seedPath = path.join(sandboxDir, '.closure', SHOWCASE_WORLD_SEED_FILENAME);
    const baseObj = JSON.parse(readFileSync(seedPath, 'utf8')) as {
      worldLedger: { patches: Array<{ evidenceSceneId?: string; value?: unknown }> };
    };
    const spTampered = structuredClone(baseObj);
    spTampered.worldLedger.patches[0]!.evidenceSceneId = 'sp01';
    writeFileSync(seedPath, JSON.stringify(spTampered), 'utf8');
    clearShowcaseWorldLedgerSeedCache();
    expect(loadShowcaseWorldLedgerSeed(sandboxDir)).toBeNull();

    const adultTampered = structuredClone(baseObj);
    adultTampered.worldLedger.patches[0]!.value = { ratingScope: 'adult_only', note: 'blocked' };
    writeFileSync(seedPath, JSON.stringify(adultTampered), 'utf8');
    clearShowcaseWorldLedgerSeedCache();
    expect(loadShowcaseWorldLedgerSeed(sandboxDir)).toBeNull();

    expect(
      loadShowcaseWorldLedgerSeed(mountShowcaseCopy('sc-world-ledger-other', false)),
    ).toBeNull();

    const outsidePath = path.join(tmpdir(), `sc-world-symlink-${Date.now()}.json`);
    writeFileSync(outsidePath, JSON.stringify(baseObj), 'utf8');
    rmSync(seedPath, { force: true });
    let linked = false;
    try {
      symlinkSync(outsidePath, seedPath, 'file');
      linked = true;
    } catch {}
    try {
      if (linked) {
        clearShowcaseWorldLedgerSeedCache();
        expect(loadShowcaseWorldLedgerSeed(sandboxDir)).toBeNull();
      }
    } finally {
      rmSync(outsidePath, { force: true });
    }
  });

  it('serves world:overview/slice-detail/subject-detail in memory with zero SQLite open or writes', async () => {
    const sandboxDir = mountShowcaseCopy('sc-world-ledger-ipc');
    const before = snapshotDirState(sandboxDir);
    const event = makeFakeMainEvent();
    registerShowcaseSenderProjectResolver(() => sandboxDir);
    registerWorldIpc();

    const overview = (await harness.handlers.get('world:overview')!(event, {
      projectId: SHOWCASE_SANDBOX_PROJECT_ID,
    })) as WorldOverview;
    expect(worldOverviewSchema.safeParse(overview).success).toBe(true);
    expect(overview.subjects).toHaveLength(6);
    expect(overview.anchors.map((a) => a.t)).toEqual([1, 2, 3]);
    expect(overview.patchTotal).toBe(16);
    expect(overview.latestT).toBe(3);

    for (const t of [1, 2, 3]) {
      const slice = (await harness.handlers.get('world:slice-detail')!(event, {
        projectId: SHOWCASE_SANDBOX_PROJECT_ID,
        t,
      })) as WorldSliceDetail;
      expect(worldSliceDetailSchema.safeParse(slice).success).toBe(true);
      expect(slice.groups.length).toBeGreaterThanOrEqual(3);
    }

    const rice = (await harness.handlers.get('world:subject-detail')!(event, {
      projectId: SHOWCASE_SANDBOX_PROJECT_ID,
      subjectId: 'char-rice-shower',
    })) as WorldSubjectDetail;
    expect(worldSubjectDetailSchema.safeParse(rice).success).toBe(true);
    const s1 = reduceSubject(rice.patches, 'char-rice-shower', 1);
    const s2 = reduceSubject(rice.patches, 'char-rice-shower', 2);
    const s3 = reduceSubject(rice.patches, 'char-rice-shower', 3);
    expect([s1.issues, s2.issues, s3.issues]).toEqual([[], [], []]);
    expect(s1.state).not.toEqual(s2.state);
    expect(s2.state).not.toEqual(s3.state);

    expect(isProjectSqliteDatabaseOpen(sandboxDir)).toBe(false);
    expect(existsSync(resolveProjectSqlitePath(sandboxDir))).toBe(false);
    expect(snapshotDirState(sandboxDir)).toEqual(before);

    rmSync(path.join(sandboxDir, '.closure', SHOWCASE_WORLD_SEED_FILENAME), { force: true });
    expect(loadShowcaseWorldLedgerSeed(sandboxDir)).not.toBeNull();
    await runLifecycleTeardownHooks(sandboxDir, 'delete');
    expect(loadShowcaseWorldLedgerSeed(sandboxDir)).toBeNull();
  });
});
