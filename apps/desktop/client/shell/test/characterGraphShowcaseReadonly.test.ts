import { cpSync, existsSync, mkdtempSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import * as yaml from 'yaml';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getIpcChannelPolicy } from '../../../../../packages/shared-contracts/src/ipc/channelRegistry';
import { rmBestEffort } from './rmBestEffort';

const harness = vi.hoisted(() => ({
  watchedDir: undefined as string | undefined,
  watchedAssociation: undefined as
    | { projectDir: string; sender: unknown; generation: number }
    | undefined,
  handlers: new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>>(),
  getDbSpy: vi.fn(() => {
    throw new Error('FORBIDDEN_SQLITE_OPEN_IN_SHOWCASE');
  }),
  installNativeSpy: vi.fn(async () => {
    throw new Error('FORBIDDEN_PI_DURABLE_HOST_IN_SHOWCASE');
  }),
  upgradeDomainSpy: vi.fn(async () => {
    throw new Error('FORBIDDEN_DOMAIN_UPGRADE_WRITE_IN_SHOWCASE');
  }),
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
        (
          channel: string,
          fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>,
        ) => {
          harness.handlers.set(channel, fn);
        },
      ),
      removeHandler: vi.fn((channel: string) => {
        harness.handlers.delete(channel);
      }),
    },
    BrowserWindow: { getAllWindows: () => [] },
    dialog: {},
    shell: {},
  };
});

vi.mock('@closure/storage-engine/db', () => ({
  getDb: harness.getDbSpy,
  isDbOpen: () => false,
  closeDb: vi.fn(),
  registerManagedDbCloser: vi.fn(),
}));

vi.mock('../main/runtime/piDurable/dialogueHostRegistry', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../main/runtime/piDurable/dialogueHostRegistry')>();
  return {
    ...actual,
    installNativeCharacterGraph: harness.installNativeSpy,
  };
});

vi.mock('../main/characterGraph/authorDomainUpgrade', () => ({
  upgradeAuthorDomainBeforeEdit: harness.upgradeDomainSpy,
}));

vi.mock('@closure/shell-core/core/watchedProjectRegistry', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@closure/shell-core/core/watchedProjectRegistry')>();
  return {
    ...actual,
    getSenderWatchedProjectDir: () => harness.watchedDir,
    getSenderWatchedProjectAssociation: () => harness.watchedAssociation,
  };
});

import { readFileSync, writeFileSync } from 'node:fs';
import {
  clearEphemeralShowcaseProject,
  registerEphemeralShowcaseProject,
  SHOWCASE_SANDBOX_PROJECT_ID,
} from '@closure/storage-engine/db/projectRepository';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import {
  registerShowcaseSenderProjectResolver,
  SHOWCASE_SANDBOX_READONLY_ERROR,
  ShowcaseSandboxReadonlyError,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { registerCharacterGraphIpc } from '../main/characterGraph/registration';
import { createShowcaseReadonlyNativeCharacterGraph } from '../main/characterGraph/showcaseReadonlyGraph';

const SHOWCASE_RESOURCE_DIR = path.resolve(__dirname, '../resources/showcase-project');
const RENDERER_URL = 'file:///closure-test-renderer/index.html';
const tempDirs: string[] = [];

function snapshotDirState(rootDir: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(`${path.relative(rootDir, full)}:${statSync(full).size}`);
    }
  };
  walk(rootDir);
  return out;
}

function makeFakeWindowAndEvent() {
  const mainFrame = { routingId: 1, url: RENDERER_URL, isDestroyed: () => false };
  const sender = {
    id: 42,
    mainFrame,
    isDestroyed: () => false,
    getURL: () => RENDERER_URL,
    on: vi.fn(),
    once: vi.fn(),
    removeListener: vi.fn(),
  };
  const win = {
    isDestroyed: () => false,
    webContents: sender,
    on: vi.fn(),
    removeListener: vi.fn(),
  } as unknown as BrowserWindow;
  const event = { sender, senderFrame: mainFrame } as unknown as IpcMainInvokeEvent;
  return { win, event };
}

function mountShowcaseCopy(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `${prefix}-`));
  tempDirs.push(dir);
  cpSync(SHOWCASE_RESOURCE_DIR, dir, { recursive: true });
  allowPath(dir);
  const now = new Date().toISOString();
  registerEphemeralShowcaseProject({
    projectId: SHOWCASE_SANDBOX_PROJECT_ID,
    name: '魔法少女米浴',
    type: 'novel',
    localFingerprint: dir,
    path: dir,
    identityBackfillPending: false,
    createdAt: now,
    updatedAt: now,
  });
  return dir;
}

describe('characterGraph 00000 showcase pure-memory readonly loop', () => {
  let disposeIpc: (() => void) | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    harness.handlers.clear();
  });

  afterEach(() => {
    disposeIpc?.();
    disposeIpc = undefined;
    harness.watchedDir = undefined;
    harness.watchedAssociation = undefined;
    registerShowcaseSenderProjectResolver(null);
    clearEphemeralShowcaseProject();
  });

  afterAll(() => {
    for (const dir of tempDirs) rmBestEffort(dir);
  });

  it('allows character-graph:bootstrap in channelRegistry while keeping all write channels deny-showcase-write', () => {
    expect(getIpcChannelPolicy('character-graph:bootstrap')).toMatchObject({
      channel: 'character-graph:bootstrap',
      mainFrameOnly: true,
      sandboxPolicy: 'allow',
    });
    const mustDeny = [
      'character-graph:select-context',
      'character-graph:apply',
      'character-graph:undo',
      'character-graph:reconcile',
      'character-graph:layout',
      'character-graph:reconcile-layout',
      'character-graph:admit-characters',
      'character-graph:reconcile-character-admission',
      'card-relations:apply',
      'card-relations:undo',
      'card-relations:reconcile',
    ];
    for (const channel of mustDeny) {
      expect(
        getIpcChannelPolicy(channel)?.sandboxPolicy,
        `${channel} must stay deny-showcase-write`,
      ).toBe('deny-showcase-write');
    }
  });

  it('serves real 00000 showcase characters, edges, layout, recovery, and selection-options with 0 SQLite and 0 disk writes', async () => {
    const dir = mountShowcaseCopy('cg-showcase-ro');
    const beforeSnapshot = snapshotDirState(dir);
    const { win, event } = makeFakeWindowAndEvent();
    harness.watchedDir = dir;
    harness.watchedAssociation = { projectDir: dir, sender: event.sender, generation: 1 };
    registerShowcaseSenderProjectResolver(() => dir);
    disposeIpc = registerCharacterGraphIpc({
      getMainWindow: () => win,
      rendererDocumentUrl: RENDERER_URL,
    });

    const invoke = (ch: string, payload: unknown) => {
      const fn = harness.handlers.get(ch);
      if (!fn) throw new Error(`missing channel ${ch}`);
      return fn(event, payload);
    };

    const boot = (await invoke('character-graph:bootstrap', {
      projectId: '00000',
      requestId: 'req-boot',
      mode: 'authored',
    })) as { status: string; projectId: string; context: Record<string, unknown> };
    expect(boot.status).toBe('available');
    expect(boot.projectId).toBe('00000');

    const choices = (await invoke('character-graph:read-characters', {
      requestId: 'req-chars',
      context: boot.context,
    })) as {
      projectId: string;
      characters: Array<{ nodeId: string; card: { id: string; name: string } }>;
    };
    expect(choices.projectId).toBe('00000');
    expect(choices.characters.map((c) => c.card.id)).toEqual(
      expect.arrayContaining([
        'char-rice-shower',
        'char-hoshino-aoi',
        'char-mihono-bourbon',
        'char-stardust-remnant',
      ]),
    );

    const queried = (await invoke('character-graph:query', {
      requestId: 'req-query',
      context: boot.context,
      focusNodeIds: ['card-node:char-rice-shower'],
      budget: { maxNodes: 30, maxEdges: 60, maxDepth: 2, maxWork: 600 },
      direction: 'both',
    })) as {
      nodes: Array<{ assetCardId: string }>;
      edges: Array<{ id: string }>;
      completeness: string;
    };
    expect(queried.completeness).toBe('complete');
    expect(queried.nodes.map((n) => n.assetCardId)).toEqual(
      expect.arrayContaining([
        'char-rice-shower',
        'char-hoshino-aoi',
        'char-mihono-bourbon',
        'char-stardust-remnant',
      ]),
    );
    expect(queried.edges.map((e) => e.id)).toEqual(
      expect.arrayContaining([
        'rel-rice-aoi-roommate',
        'rel-bourbon-rice-secret',
        'rel-rice-remnant-rivalry',
      ]),
    );

    const layout = (await invoke('character-graph:read-layout', {
      projectId: '00000',
      requestId: 'req-layout',
    })) as { projectId: string; revision: number };
    expect(layout).toMatchObject({ projectId: '00000', revision: 0 });

    const recovery = (await invoke('character-graph:read-recovery', {
      projectId: '00000',
      requestId: 'req-recovery',
    })) as { operations: unknown[]; layouts: unknown[] };
    expect(recovery.operations).toEqual([]);
    expect(recovery.layouts).toEqual([]);

    const historyOpts = (await invoke('character-graph:selection-options', {
      projectId: '00000',
      requestId: 'req-opts-h',
      mode: 'history',
    })) as {
      projectId: string;
      mode: string;
      horizons: Array<{ chapterId: string }>;
      viewpoints: Array<{ kind: string }>;
      times: unknown[];
    };
    expect(historyOpts.projectId).toBe('00000');
    expect(historyOpts.mode).toBe('history');
    expect(historyOpts.horizons.map((h) => h.chapterId)).toEqual(['ch01', 'ch02', 'ch03']);
    expect(historyOpts.horizons.some((h) => h.chapterId === 'sp01')).toBe(false);
    expect(historyOpts.viewpoints).toHaveLength(1);
    expect(historyOpts.times).toEqual([]);

    const beliefOpts = (await invoke('character-graph:selection-options', {
      projectId: '00000',
      requestId: 'req-opts-b',
      mode: 'belief',
    })) as { viewpoints: Array<{ kind: string; cardId?: string }> };
    expect(beliefOpts.viewpoints.map((v) => v.cardId)).toEqual(
      expect.arrayContaining(['char-rice-shower', 'char-hoshino-aoi', 'char-mihono-bourbon']),
    );

    // All write IPC channels remain strictly blocked with showcase-sandbox-readonly.
    await expect(
      invoke('character-graph:select-context', {
        projectId: '00000',
        requestId: 'req-sel',
        mode: 'history',
        sourceRevision: 's',
        optionsRevision: 'o',
        horizonId: 'h',
        timeId: 't',
        viewpointId: 'v',
      }),
    ).rejects.toThrow(SHOWCASE_SANDBOX_READONLY_ERROR);
    await expect(
      invoke('character-graph:layout', {
        operationId: 'op-layout',
        projectId: '00000',
        expectedLayoutRevision: 0,
        delta: {},
      }),
    ).rejects.toThrow(SHOWCASE_SANDBOX_READONLY_ERROR);
    await expect(
      invoke('character-graph:apply', {
        operationId: 'op-apply',
        context: boot.context,
        expectedSemanticRevision: 0,
        authority: { kind: 'user', actionId: 'act-1' },
        delta: { op: 'remove-edge', edgeId: 'rel-rice-aoi-roommate' },
      }),
    ).rejects.toThrow(SHOWCASE_SANDBOX_READONLY_ERROR);

    expect(harness.getDbSpy).not.toHaveBeenCalled();
    expect(harness.installNativeSpy).not.toHaveBeenCalled();
    expect(harness.upgradeDomainSpy).not.toHaveBeenCalled();
    expect(existsSync(path.join(dir, '.closure', 'pi-durable.sqlite'))).toBe(false);
    expect(existsSync(path.join(dir, '.closure', 'project.sqlite'))).toBe(false);
    expect(snapshotDirState(dir)).toEqual(beforeSnapshot);
  });

  it('enforces all-ages Fail-Closed filtering (allowAdult=false) and rejects direct write port calls', async () => {
    const dir = mountShowcaseCopy('cg-showcase-adult-filter');
    const yamlPath = path.join(dir, 'project.yaml');
    const doc = yaml.parse(readFileSync(yamlPath, 'utf8')) as Record<string, unknown>;
    (doc.asset_cards as unknown[]).push({
      id: 'char-adult-hidden',
      type: 'character',
      name: '成人轨隐藏角色',
      tags: ['R18'],
      rating_scope: 'adult_only',
      relationships: [],
      sourceRefs: [],
      status: 'active',
    });
    const relGraph = doc.relationship_graph as { nodes: unknown[]; edges: unknown[] };
    relGraph.nodes.push({
      id: 'card-node:char-adult-hidden',
      assetCardId: 'char-adult-hidden',
      label: '成人轨隐藏角色',
      type: 'character',
      locked: false,
    });
    relGraph.edges.push({
      id: 'rel-adult-secret-edge',
      from: 'card-node:char-rice-shower',
      to: 'card-node:char-adult-hidden',
      relationType: 'secret',
      label: '仅成人轨可见边',
      visibility: 'secret',
      actuality: 'established',
      locked: false,
      sourceRefs: [],
    });
    writeFileSync(yamlPath, yaml.stringify(doc), 'utf8');

    const controller = new AbortController();
    const host = createShowcaseReadonlyNativeCharacterGraph({
      projectId: '00000',
      workId: 'work-showcase-rice-shower',
      projectPath: dir,
      signal: controller.signal,
      assertCurrent: () => {},
    });

    const boot = await host.bootstrap('authored', { signal: controller.signal });
    expect(boot.status).toBe('available');
    if (boot.status !== 'available') throw new Error('expected available bootstrap');

    const chars = await host.readCharacters(boot.context, { signal: controller.signal });
    expect(chars.characters.some((c) => c.card.id === 'char-adult-hidden')).toBe(false);
    expect(chars.unmappedCharacters.some((c) => c.id === 'char-adult-hidden')).toBe(false);

    const queried = await host.producer.query(
      {
        requestId: 'q-adult',
        context: boot.context,
        focusNodeIds: ['card-node:char-rice-shower'],
        budget: { maxNodes: 30, maxEdges: 60, maxDepth: 2, maxWork: 600 },
        direction: 'both',
      },
      { signal: controller.signal },
    );
    expect(queried.nodes.some((n) => n.assetCardId === 'char-adult-hidden')).toBe(false);
    expect(queried.edges.some((e) => e.id === 'rel-adult-secret-edge')).toBe(false);

    const beliefOpts = await host.readSelectionOptions(
      { mode: 'belief' },
      { signal: controller.signal },
    );
    expect(
      beliefOpts.viewpoints.some((v) => v.kind === 'character' && v.cardId === 'char-adult-hidden'),
    ).toBe(false);

    await expect(host.writes.apply({} as never)).rejects.toThrow(ShowcaseSandboxReadonlyError);
    await expect(host.writes.saveLayout({} as never)).rejects.toThrow(ShowcaseSandboxReadonlyError);
    await expect(host.characterAdmission.admit({} as never)).rejects.toThrow(
      ShowcaseSandboxReadonlyError,
    );
    await expect(
      host.owner.run('relationship_graph_apply', {} as never, async () => {}),
    ).rejects.toThrow(ShowcaseSandboxReadonlyError);
    expect(harness.getDbSpy).not.toHaveBeenCalled();
  });
});
