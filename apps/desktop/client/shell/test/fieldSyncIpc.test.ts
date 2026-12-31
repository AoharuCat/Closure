import path from 'node:path';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import * as yaml from 'yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';

const { handle, captureAuthor, captureCards } = vi.hoisted(() => ({
  handle: vi.fn(),
  captureAuthor: vi.fn(),
  captureCards: vi.fn(),
}));

vi.mock('electron', () => ({
  ipcMain: { handle },
}));
vi.mock('../main/ipc/sceneAuthorContext', () => ({
  createSceneAuthorCapture: () => captureAuthor,
}));
vi.mock('../main/atlas/locationCardAdmission', () => ({
  captureLocationCardAdmission: captureCards,
}));

import { registerFieldSyncIpc } from '../main/ipc/fieldSyncIpc';
import { allowPath, allowReadableStaticRoot } from '@closure/shell-core/core/pathGuard';
import { isProjectLockHeld } from '@closure/storage-engine/fs/projectWriteLock';
import { rmBestEffort } from './rmBestEffort';

let TEST_PROJECT_PATH: string;
const mainFrame = { isDestroyed: () => false };
const trustedEvent = {
  trusted: true,
  sender: { id: 1, mainFrame, isDestroyed: () => false },
  senderFrame: mainFrame,
};
const handlerFor = (channel: string) => handle.mock.calls.find((call) => call[0] === channel)![1];

describe('field sync IPC', () => {
  beforeEach(() => {
    handle.mockReset();
    captureAuthor.mockReset();
    captureCards.mockReset();
    TEST_PROJECT_PATH = mkdtempSync(path.join(os.tmpdir(), 'field-sync-'));
    allowPath(TEST_PROJECT_PATH);
    // Only the existing renderer/native admission is a test seam. Upgrade,
    // FIFO, storage, field locks/versions and reopen use their real implementations.
    captureAuthor.mockImplementation((event: typeof trustedEvent, projectPath: string) => {
      if (!event.trusted) throw new Error('untrusted-renderer');
      return {
        projectPath,
        signal: new AbortController().signal,
        assertCurrent: async () => undefined,
        dispose: vi.fn(),
      };
    });
    captureCards.mockImplementation(async (_event: unknown, projectPath: string) => {
      expect(loadProject(projectPath)?.narrative_domain?.version).toBe(1);
      const assertWrite = () => {
        expect(isProjectLockHeld(projectPath)).toBe(true);
      };
      return {
        projectPath,
        signal: new AbortController().signal,
        assertCurrent: assertWrite,
        dispose: vi.fn(),
        native: {
          assertLocationCardWriteAllowed: assertWrite,
          assertLocationCardPatchAllowed: assertWrite,
        },
      };
    });
  });
  afterEach(() => {
    rmBestEffort(TEST_PROJECT_PATH);
  });

  it('registers a field sync handler that forwards edits to the local BFF', async () => {
    saveProject(TEST_PROJECT_PATH, createEmptyProjectDocument('Field Sync Test'));

    registerFieldSyncIpc(() => null, 'file:///fixture/index.html');

    expect(handle).toHaveBeenCalledWith('field:sync', expect.any(Function));

    const [, handler] = handle.mock.calls[0]!;
    const payload = { rawRequirement: 'Make the opening darker.' };

    allowPath(TEST_PROJECT_PATH);
    await expect(
      handler(trustedEvent, TEST_PROJECT_PATH, 'creative_brief', payload),
    ).resolves.toBeUndefined();

    const project = loadProject(TEST_PROJECT_PATH);
    expect(project?.creative_brief).toMatchObject(payload);
    expect(project?.creative_brief?.taboos).toEqual([]);
    expect(project?.creative_brief?.userConstraints).toEqual([]);
    expect(project?.field_metadata?.creative_brief?.version).toBe(1);
    expect(project?.narrative_domain?.version).toBe(1);
  });

  it('publishes a locked cross-field upgrade before native card admission and preserves originals on later edits', async () => {
    const legacy = {
      ...createEmptyProjectDocument('Migration at edit'),
      asset_cards: [
        {
          id: 'a',
          type: 'character',
          name: 'A',
          details: { free: 'kept' },
          customFields: { old: 'kept' },
          unknownValue: [false, 0],
          relationships: [{ targetId: 'b', relationType: '旧关系' }],
        },
        { id: 'b', type: 'prop', name: 'B' },
      ],
      field_metadata: {
        asset_cards: { version: 5, source: 'user', locked: false, dependsOn: [], stale: false },
        relationship_graph: {
          version: 7,
          source: 'user',
          locked: true,
          dependsOn: [],
          stale: false,
        },
      },
    };
    const original = yaml.stringify(legacy);
    writeFileSync(path.join(TEST_PROJECT_PATH, 'project.yaml'), original);
    registerFieldSyncIpc(() => null, 'file:///fixture/index.html');
    await expect(
      handlerFor('field:sync')(trustedEvent, TEST_PROJECT_PATH, 'asset_cards', [
        { id: 'a', type: 'character', name: 'A edited' },
        { id: 'b', type: 'prop', name: 'B' },
      ]),
    ).resolves.toMatchObject({ status: 'written' });
    expect(captureCards).toHaveBeenCalledTimes(1);
    const first = loadProject(TEST_PROJECT_PATH)!;
    expect(first.field_metadata?.asset_cards?.version).toBe(7);
    expect(first.field_metadata?.relationship_graph).toMatchObject({ version: 8, locked: true });
    expect(first.asset_cards![0]).toMatchObject({
      name: 'A edited',
      details: { free: 'kept' },
      legacyFields: expect.arrayContaining([
        { path: '/customFields', value: { old: 'kept' } },
        { path: '/unknownValue', value: [false, 0] },
      ]),
    });
    expect(first.relationship_graph?.edges[0]).toMatchObject({
      relationType: 'custom',
      originalRelationType: '旧关系',
    });
    const backup = readdirSync(TEST_PROJECT_PATH).find((name) =>
      name.startsWith('project.yaml.pre-nwm-v1-'),
    )!;
    expect(readFileSync(path.join(TEST_PROJECT_PATH, backup), 'utf8')).toBe(original);
    await handlerFor('field:sync')(
      trustedEvent,
      TEST_PROJECT_PATH,
      'asset_cards',
      first.asset_cards,
    );
    const second = loadProject(TEST_PROJECT_PATH)!;
    expect(second.field_metadata?.asset_cards?.version).toBe(8);
    expect(second.field_metadata?.relationship_graph).toEqual(
      first.field_metadata?.relationship_graph,
    );
    expect(second.asset_cards).toEqual(first.asset_cards);
    expect(second.relationship_graph).toEqual(first.relationship_graph);
    expect(
      readdirSync(TEST_PROJECT_PATH).filter((name) => name.startsWith('project.yaml.pre-nwm-v1-')),
    ).toHaveLength(1);
  });

  it('upgrading invalidates an old patch version and lock toggling retains the published versions', async () => {
    const project = createEmptyProjectDocument('Patch upgrade');
    project.field_metadata = {
      asset_cards: { version: 5, source: 'user', locked: false, dependsOn: [], stale: false },
    };
    saveProject(TEST_PROJECT_PATH, project);
    registerFieldSyncIpc(() => null, 'file:///fixture/index.html');
    await handlerFor('field:apply-agent-patch')(trustedEvent, TEST_PROJECT_PATH, {
      runId: 'before-upgrade',
      createdAt: new Date().toISOString(),
      patches: [
        {
          field: 'asset_cards',
          action: 'set',
          fieldVersion: 5,
          generatedBy: 'synthetic',
          data: [{ id: 'stale', type: 'character', name: 'stale' }],
        },
      ],
    });
    expect(loadProject(TEST_PROJECT_PATH)?.asset_cards ?? []).toEqual([]);
    expect(loadProject(TEST_PROJECT_PATH)?.field_metadata?.asset_cards?.version).toBe(6);
    await handlerFor('field:toggle-lock')(trustedEvent, TEST_PROJECT_PATH, 'asset_cards');
    expect(loadProject(TEST_PROJECT_PATH)?.field_metadata?.asset_cards).toMatchObject({
      version: 6,
      locked: true,
    });
    await expect(
      handlerFor('field:sync')(trustedEvent, TEST_PROJECT_PATH, 'asset_cards', []),
    ).rejects.toThrow('locked');
    expect(loadProject(TEST_PROJECT_PATH)?.field_metadata?.asset_cards).toMatchObject({
      version: 6,
      locked: true,
    });
  });

  it('refuses raw relation replacement and mixed patches before any other field can be written', async () => {
    saveProject(TEST_PROJECT_PATH, createEmptyProjectDocument('Native relations only'));
    const file = path.join(TEST_PROJECT_PATH, 'project.yaml'),
      original = readFileSync(file, 'utf8');
    registerFieldSyncIpc(() => null, 'file:///fixture/index.html');
    await expect(
      handlerFor('field:sync')(trustedEvent, TEST_PROJECT_PATH, 'relationship_graph', {
        nodes: [],
        edges: [],
      }),
    ).rejects.toThrow('card-relations:native-command-required');
    await expect(
      handlerFor('field:apply-agent-patch')(trustedEvent, TEST_PROJECT_PATH, {
        runId: 'mixed',
        createdAt: new Date().toISOString(),
        patches: [
          {
            field: 'creative_brief',
            action: 'set',
            fieldVersion: 1,
            generatedBy: 'synthetic',
            data: { rawRequirement: 'must not land' },
          },
          {
            field: 'relationship_graph',
            action: 'delete',
            fieldVersion: 1,
            generatedBy: 'synthetic',
            data: null,
          },
        ],
      }),
    ).rejects.toThrow('card-relations:native-command-required');
    expect(readFileSync(file, 'utf8')).toBe(original);
    expect(captureAuthor).not.toHaveBeenCalled();
  });

  it('refuses unauthorized or failed migrations without native admission, quarantine or empty bootstrap', async () => {
    const original = yaml.stringify({
      ...createEmptyProjectDocument('Bad domain'),
      narrative_domain: { version: 999 },
      asset_cards: [{ id: 'bad', type: 'unsupported' }],
    });
    const file = path.join(TEST_PROJECT_PATH, 'project.yaml');
    writeFileSync(file, original);
    registerFieldSyncIpc(() => null, 'file:///fixture/index.html');
    await expect(
      handlerFor('field:sync')({}, TEST_PROJECT_PATH, 'asset_cards', []),
    ).rejects.toThrow(/untrusted-frame|untrusted-renderer/);
    for (let i = 0; i < 2; i++) {
      await expect(
        handlerFor('field:sync')(trustedEvent, TEST_PROJECT_PATH, 'asset_cards', []),
      ).rejects.toThrow(/domain-data-unreadable|project-edit\/recovery-required/);
      await expect(
        handlerFor('field:toggle-lock')(trustedEvent, TEST_PROJECT_PATH, 'asset_cards'),
      ).rejects.toThrow(/domain-data-unreadable|project-edit\/recovery-required/);
      expect(readFileSync(file, 'utf8')).toBe(original);
    }
    expect(captureCards).not.toHaveBeenCalled();
    expect(readdirSync(TEST_PROJECT_PATH)).toEqual(['project.yaml']);
  });

  it('registration survives a malformed renderer document URL instead of aborting later IPC registration', () => {
    // A broken ELECTRON_RENDERER_URL must not throw at registration: that would abort
    // the main/index.ts registration loop and every later registerXxxIpc never runs.
    expect(() => registerFieldSyncIpc(() => null, 'not a valid url')).not.toThrow();
  });

  it('typed scene graph requests with extra positional arguments fail inside the typed envelope', async () => {
    registerFieldSyncIpc(() => null, 'file:///fixture/index.html');

    const [, handler] = handle.mock.calls[0]!;

    // Typed (options present): the refusal must be a ScenePlanUiFailure object, not a raw
    // throw the renderer would misclassify as a transport failure.
    const refused = await handler(
      trustedEvent,
      TEST_PROJECT_PATH,
      'scene_graph',
      {},
      { expectedSource: {} },
      'extra',
    );
    expect(refused).toMatchObject({
      ok: false,
      status: 'failed',
      code: 'invalid-input',
      effect: 'none',
    });
    // Legacy (untyped) scene_graph keeps the raw-throw discipline on the same channel.
    await expect(
      handler(trustedEvent, TEST_PROJECT_PATH, 'scene_graph', {}, undefined, 'extra'),
    ).rejects.toThrow('Invalid field:sync options');
  });

  it('enforces optional expectedVersion CAS conflict envelope on field:sync and assertWritableSafePath across all 3 handlers', async () => {
    saveProject(TEST_PROJECT_PATH, createEmptyProjectDocument('CAS IPC'));
    registerFieldSyncIpc(() => null, 'file:///fixture/index.html');

    await expect(
      handlerFor('field:sync')(
        trustedEvent,
        TEST_PROJECT_PATH,
        'creative_brief',
        { rawRequirement: 'v1' },
        { expectedVersion: 0 },
      ),
    ).resolves.toBeUndefined();

    const conflict = await handlerFor('field:sync')(
      trustedEvent,
      TEST_PROJECT_PATH,
      'creative_brief',
      { rawRequirement: 'stale-v0' },
      { expectedVersion: 0 },
    );
    expect(conflict).toMatchObject({
      ok: false,
      status: 'conflict',
      code: 'field-version-conflict',
      field: 'creative_brief',
      expectedVersion: 0,
      actualVersion: 1,
    });
    expect(loadProject(TEST_PROJECT_PATH)?.creative_brief?.rawRequirement).toBe('v1');

    // Read-only static root must be rejected by assertWritableSafePath on all 3 field handlers
    const roDir = mkdtempSync(path.join(os.tmpdir(), 'field-sync-ro-'));
    allowReadableStaticRoot(roDir);
    try {
      await expect(
        handlerFor('field:sync')(trustedEvent, roDir, 'creative_brief', { rawRequirement: 'x' }),
      ).rejects.toThrow();
      await expect(
        handlerFor('field:apply-agent-patch')(trustedEvent, roDir, {
          runId: 'r',
          createdAt: new Date().toISOString(),
          patches: [],
        }),
      ).rejects.toThrow();
      await expect(
        handlerFor('field:toggle-lock')(trustedEvent, roDir, 'creative_brief'),
      ).rejects.toThrow();
    } finally {
      rmBestEffort(roDir);
    }
  });
});
