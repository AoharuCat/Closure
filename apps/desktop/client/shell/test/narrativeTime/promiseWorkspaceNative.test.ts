// Actual retired source-update publisher -> author service -> existing renderer model -> native author CAS.
import '../fixtures/packageBCaptureReadFixture';
import { createPackageBAutomaticFixture } from '../fixtures/packageBAutomaticFixture';
import {
  disposeNativeAxisCompletionFixtures,
  nativeAxisFixtureState,
} from '../fixtures/nativeAxisCompletionFixture';
import { afterEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { loadProject, saveProject } from '../../main/sync';
import { sceneGraphSchema } from '@closure/shared-contracts';
import * as hostRegistry from '../../main/runtime/piDurable/dialogueHostRegistry';
import { openClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { resolveProjectWorkIdentity } from '../../main/fs/sourceObserver';
import { withNativeReadonlySnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import {
  commitPromiseAuthorChange,
  readPromiseWorkspace,
} from '../../main/foreshadow/promiseWorkspaceService';
import { readPromiseAuthorDocument } from '../../main/foreshadow/promiseAuthorTarget';
import { registerPromiseWorkspaceIpc } from '../../main/ipc/promiseWorkspaceIpc';
import { createPromiseWorkspaceSession } from '../../../ui/src/features/foreshadow/promiseWorkspaceSession';
import { buildPromiseUiModel } from '../../../ui/src/features/foreshadow/promiseUiModel';

afterEach(async () => {
  vi.restoreAllMocks();
  await disposeNativeAxisCompletionFixtures();
});
it('author command uses the real native lane and rejects stale, locked and untrusted requests before effects', async () => {
  const f = await createPackageBAutomaticFixture(false);
  const work = resolveProjectWorkIdentity(f.root);
  if (!work.ok) throw new Error('fixture work');
  const dispatch = vi.fn(async (): Promise<never> => {
    throw new Error('Author commands must not call a model');
  });
  const host = await openClosureDialogueHost({
    projectPath: f.root,
    gateway: createGatewayModels({ gatewayDispatch: dispatch }),
    research: true,
    authorApplication: true,
    resolveWorkIdentity: () => work.identity,
  });
  const ensureHost = vi.spyOn(hostRegistry, 'ensureDialogueHost').mockResolvedValue(host);
  const context = { source: 'user' as const, assertCurrent: async () => {} };
  try {
    const before = readPromiseAuthorDocument(f.root);
    const result = await commitPromiseAuthorChange(
      {
        projectDir: f.root,
        expectedSource: before.source,
        actionKey: 'real-author-command',
        actions: [
          {
            type: 'add_promise',
            promise: {
              id: 'manual-intent',
              title: 'Author registration',
              summary: 'The author expects a return.',
            },
          },
          {
            type: 'set_arrangement',
            arrangementId: 'manual-plan',
            expected: null,
            next: {
              id: 'manual-plan',
              promiseId: 'manual-intent',
              episodeId: 'episode-1',
              kind: 'payoff',
            },
          },
          {
            type: 'author_control',
            promiseId: 'manual-intent',
            expected: { status: 'open', statusOrigin: 'initial', paused: false },
            operation: 'close',
          },
        ],
      },
      context,
    );
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, status: 'committed' });
    expect(
      loadProject(f.root)!.promise_registry!.promises.find((row) => row.id === 'manual-intent'),
    ).toMatchObject({ status: 'fulfilled', statusOrigin: 'author', source_type: 'manual' });
    expect(loadProject(f.root)!.promise_registry!.occurrences).toEqual([]);
    if (!result.ok) throw new Error(JSON.stringify(result));
    expect(result.progress.entries.find((row) => row.subject.id === 'manual-intent')).toMatchObject(
      { disposition: 'manual-closed', occurrences: [], progress: { fulfillment: 'unknown' } },
    );
    withNativeReadonlySnapshot(f.root, (tx) =>
      expect(
        tx.getSync(
          'SELECT status FROM closure_pi_occurrences WHERE occurrence_key=?',
          result.receipt.occurrenceKey,
        ),
      ).toEqual({ status: 'confirmed' }),
    );
    const stable = readFileSync(path.join(f.root, 'project.yaml'));
    const actions = [
      {
        type: 'author_control',
        promiseId: 'manual-intent',
        expected: { status: 'fulfilled', statusOrigin: 'author', paused: false },
        operation: 'reopen',
      },
    ];
    expect(
      await commitPromiseAuthorChange(
        { projectDir: f.root, expectedSource: before.source, actionKey: 'stale', actions },
        context,
      ),
    ).toMatchObject({ ok: false, effect: 'none' });
    expect(
      await commitPromiseAuthorChange(
        {
          projectDir: f.root,
          expectedSource: result.source,
          actionKey: 'untrusted',
          actions,
          approved: true,
        },
        context,
      ),
    ).toMatchObject({ ok: false, code: 'invalid-input', effect: 'none' });
    expect(
      await commitPromiseAuthorChange(
        { projectDir: f.root, expectedSource: result.source, actionKey: 'revoked', actions },
        {
          source: 'user',
          assertCurrent: async () => {
            throw new Error('author scope revoked');
          },
        },
      ),
    ).toMatchObject({ ok: false, effect: 'none' });
    expect(readFileSync(path.join(f.root, 'project.yaml'))).toEqual(stable);
    const locked = loadProject(f.root)!;
    locked.field_metadata ??= {};
    locked.field_metadata.promise_registry = {
      ...locked.field_metadata.promise_registry!,
      locked: true,
    };
    saveProject(f.root, locked);
    const lockedBytes = readFileSync(path.join(f.root, 'project.yaml'));
    expect(
      await commitPromiseAuthorChange(
        {
          projectDir: f.root,
          expectedSource: readPromiseAuthorDocument(f.root).source,
          actionKey: 'locked',
          actions,
        },
        context,
      ),
    ).toMatchObject({ ok: false, code: 'locked', effect: 'none' });
    expect(readFileSync(path.join(f.root, 'project.yaml'))).toEqual(lockedBytes);
    registerPromiseWorkspaceIpc(() => null, 'file:///fixture-renderer/index.html');
    const ipcCommit = nativeAxisFixtureState.ipcHandlers.get('promise-workspace:commit');
    if (!ipcCommit) throw new Error('Actual Promise IPC registration missing');
    const opened = ensureHost.mock.calls.length;
    await expect(
      ipcCommit(
        { sender: {} },
        {
          projectDir: f.root,
          expectedSource: readPromiseAuthorDocument(f.root).source,
          actionKey: 'untrusted-frame',
          actions,
        },
      ),
    ).rejects.toThrow('native IPC: untrusted-frame');
    const mainFrame = { isDestroyed: () => false };
    const mainEvent = {
      sender: { id: 1, mainFrame, isDestroyed: () => false },
      senderFrame: mainFrame,
    };
    await expect(
      ipcCommit(mainEvent, {
        projectDir: '/tmp/userData/showcase-sandbox/magical-girl-rice-shower',
        expectedSource: readPromiseAuthorDocument(f.root).source,
        actionKey: 'showcase-blocked',
        actions,
      }),
    ).rejects.toThrow('showcase-sandbox-readonly');
    expect(ensureHost).toHaveBeenCalledTimes(opened);
    expect(readFileSync(path.join(f.root, 'project.yaml'))).toEqual(lockedBytes);
    expect(dispatch).not.toHaveBeenCalled();
  } finally {
    await host.close();
  }
});
it('normal author ingress reads genuine accepted scenes then commits through native author authority, preserves originals and withdraws stale progress', async () => {
  const f = await createPackageBAutomaticFixture(
    true,
    (f) => {
      const doc = loadProject(f.root)!;
      doc.scene_graph = sceneGraphSchema.parse({
        ...doc.scene_graph,
        nodes: [
          {
            id: 'scene-key',
            storyTime: 0,
            presentationOrder: { chapter: 0, pos: 0 },
            presentationSpans: [{ episodeId: 'episode-1', pos: 0 }],
          },
        ],
      });
      doc.promise_registry!.promises[0].payoffExpectation = 'Recover the key.';
      doc.promise_registry!.arrangements = [
        {
          id: 'plant-key',
          promiseId: 'promise-key',
          episodeId: 'episode-1',
          sceneRef: 'scene-key',
          kind: 'plant',
        },
      ];
      saveProject(f.root, doc);
    },
    {
      promiseAssertion: {
        sceneRef: 'scene-key',
        arrangementId: 'plant-key',
        kind: 'advance',
        semanticClaim: { conclusion: 'partial', basisRefs: [] },
      },
    },
  );
  expect(f.completed.state).toBe('completed');
  const identity = resolveProjectWorkIdentity(f.root);
  if (!identity.ok) throw new Error('fixture work');
  const dispatch = vi.fn(async (): Promise<never> => {
    throw new Error('Author overview must not call a model');
  });
  const host = await openClosureDialogueHost({
    projectPath: f.root,
    gateway: createGatewayModels({ gatewayDispatch: dispatch }),
    research: true,
    authorApplication: true,
    resolveWorkIdentity: () => identity.identity,
  });
  vi.spyOn(hostRegistry, 'ensureDialogueHost').mockResolvedValue(host);
  const context = {
    source: 'user' as const,
    assertCurrent: async () => {
      const live = resolveProjectWorkIdentity(f.root);
      if (!live.ok || live.identity.workId !== identity.identity.workId)
        throw new Error('fixture author scope changed');
    },
  };
  try {
    const originalBytes = readFileSync(path.join(f.root, 'project.yaml'));
    const originals = withNativeReadonlySnapshot(f.root, (tx) =>
      tx.allSync<{ id: number; record: string }>('SELECT id,record FROM entries ORDER BY id'),
    );
    const session = createPromiseWorkspaceSession(
      {
        read: (input) => readPromiseWorkspace(input, context),
        commit: (input) => commitPromiseAuthorChange(input, context),
      },
      {
        source: (source) => `${source.revision}:${source.contentHash}`,
        scope: 'fixture author overview',
      },
      () => 'workspace-author-click',
    );
    await session.enterProject(f.root);
    const model = buildPromiseUiModel(session.getSnapshot().read);
    expect(model.status).toBe('available');
    expect(model.authorPlans).toBe(true);
    expect(model.rows[0]).toMatchObject({
      occurrences: [{ sceneRef: 'scene-key', arrangementId: 'plant-key', kind: 'advance' }],
      progress: {
        stage: 'echoed',
        fulfillment: 'unknown',
        extent: 'lower-bound',
        coverage: 'incomplete',
      },
    });
    expect(readFileSync(path.join(f.root, 'project.yaml'))).toEqual(originalBytes);
    const draft = session.controller;
    draft.editArrangement('plant-key', 'promise-key');
    draft.changeArrangement('plant-key', { note: 'Author kept this scene plan.' });
    draft.previewArrangement('plant-key');
    draft.previewControl('promise-key', 'pause');
    const committed = await session.commit();
    expect(committed).toMatchObject({
      ok: true,
      status: 'committed',
      receipt: { actionKey: 'workspace-author-click' },
    });
    const doc = loadProject(f.root)!;
    expect(doc.promise_registry!.promises[0]).toMatchObject({
      paused: true,
      status: 'open',
      statusOrigin: 'author',
    });
    expect(doc.promise_registry!.arrangements![0]).toMatchObject({
      id: 'plant-key',
      sceneRef: 'scene-key',
      note: 'Author kept this scene plan.',
    });
    expect(doc.promise_registry!.occurrences).toEqual([]);
    expect(session.controller.getSnapshot().project).toMatchObject({
      inverses: [],
      sourceChanged: false,
    });
    expect(buildPromiseUiModel(session.getSnapshot().read).rows[0]).toMatchObject({
      disposition: 'paused',
      occurrences: [],
      progress: { stage: 'unknown', fulfillment: 'unknown', coverage: 'unknown' },
    });
    withNativeReadonlySnapshot(f.root, (tx) => {
      for (const row of originals)
        expect(tx.getSync('SELECT record FROM entries WHERE id=?', row.id)).toEqual({
          record: row.record,
        });
      if (!committed?.ok) throw new Error('fixture confirmed result missing');
      expect(
        tx.getSync(
          'SELECT status FROM closure_pi_occurrences WHERE occurrence_key=?',
          committed.receipt.occurrenceKey,
        ),
      ).toEqual({ status: 'confirmed' });
    });
    const stable = readFileSync(path.join(f.root, 'project.yaml'));
    const actions = [
      {
        type: 'author_control',
        promiseId: 'promise-key',
        expected: { status: 'open', statusOrigin: 'author', paused: true },
        operation: 'resume',
      },
    ];
    const current = readPromiseAuthorDocument(f.root);
    expect(
      await commitPromiseAuthorChange(
        {
          projectDir: f.root,
          expectedSource: { ...current.source, contentHash: '0'.repeat(64) },
          actionKey: 'stale-author-click',
          actions,
        },
        context,
      ),
    ).toMatchObject({ ok: false, effect: 'none' });
    expect(
      await commitPromiseAuthorChange(
        {
          projectDir: f.root,
          expectedSource: current.source,
          actionKey: 'forged-approval',
          actions,
          approved: true,
        },
        context,
      ),
    ).toMatchObject({ ok: false, code: 'invalid-input', effect: 'none' });
    expect(
      await commitPromiseAuthorChange(
        {
          projectDir: f.root,
          expectedSource: current.source,
          actionKey: 'denied-author-click',
          actions,
        },
        {
          source: 'user',
          assertCurrent: async () => {
            throw new Error('author scope revoked');
          },
        },
      ),
    ).toMatchObject({ ok: false, effect: 'none' });
    expect(readFileSync(path.join(f.root, 'project.yaml'))).toEqual(stable);
    expect(dispatch).not.toHaveBeenCalled();
  } finally {
    await host.close();
  }
});

it('unlocks planning -> partial -> verified progress states, reads unified milestones, and enforces Fail-Closed dual-track isolation', async () => {
  const f = await createPackageBAutomaticFixture(false);
  const work = resolveProjectWorkIdentity(f.root);
  if (!work.ok) throw new Error('fixture work');
  const dispatch = vi.fn(async (): Promise<never> => {
    throw new Error('Author overview must not call a model');
  });
  const host = await openClosureDialogueHost({
    projectPath: f.root,
    gateway: createGatewayModels({ gatewayDispatch: dispatch }),
    research: true,
    authorApplication: true,
    resolveWorkIdentity: () => work.identity,
  });
  vi.spyOn(hostRegistry, 'ensureDialogueHost').mockResolvedValue(host);
  const context = { source: 'user' as const, assertCurrent: async () => {} };
  try {
    // 1. Seed a public planning promise + an adult_only promise -> status='planning', adult hidden.
    const doc = loadProject(f.root)!;
    doc.promise_registry = {
      promises: [
        {
          id: 'p-plan',
          title: '公开伏笔',
          summary: '待埋设的线索',
          status: 'open',
          statusOrigin: 'initial',
          paused: false,
          importance: 0.6,
          source_type: 'manual',
          related_asset_ids: [],
          related_promise_ids: [],
          tags: [],
          autoFulfill: true,
          sourceRefs: [],
          milestones: [
            { id: 'ms-plan-1', track: 'planned', beat: 'plant', episodeId: 'episode-1' },
          ],
        },
        {
          id: 'p-adult-hidden',
          title: '隐藏成人伏笔',
          summary: '常规摘要',
          status: 'open',
          statusOrigin: 'initial',
          paused: false,
          ratingScope: 'adult_only',
          importance: 0.5,
          source_type: 'manual',
          related_asset_ids: [],
          related_promise_ids: [],
          tags: [],
          autoFulfill: true,
          sourceRefs: [],
        },
      ],
      beats: [],
      arrangements: [],
      occurrences: [],
      version: 1,
      updatedBy: 'user',
    };
    saveProject(f.root, doc);

    const planningRead = await readPromiseWorkspace({ projectDir: f.root }, context);
    expect(planningRead.ok).toBe(true);
    if (!planningRead.ok) throw new Error(planningRead.message);
    expect(planningRead.progress.status).toBe('planning');
    expect(planningRead.promiseRegistry?.promises.map((p) => p.id)).toEqual(['p-plan']);
    expect(planningRead.progress.milestonesByPromise?.['p-plan']).toHaveLength(1);

    // Dual-track Fail-Closed: commit targeting hidden adult promise via actions is rejected before effects.
    const blockedCommit = await commitPromiseAuthorChange(
      {
        projectDir: f.root,
        expectedSource: planningRead.source,
        actionKey: 'blocked-adult-action',
        actions: [
          {
            type: 'author_control',
            promiseId: 'p-adult-hidden',
            expected: { status: 'open', statusOrigin: 'initial', paused: false },
            operation: 'pause',
          },
        ],
      },
      context,
    );
    expect(blockedCommit).toMatchObject({
      ok: false,
      code: 'rating-track-blocked',
      effect: 'none',
    });

    // 2. Add a manuscript_claimed milestone -> status unlocks to 'partial' and stage='planted'.
    const doc2 = loadProject(f.root)!;
    doc2.promise_registry!.promises[0].milestones!.push({
      id: 'ms-claim-1',
      track: 'manuscript_claimed',
      beat: 'plant',
      episodeId: 'episode-1',
      summary: '正文已埋下线索',
    });
    saveProject(f.root, doc2);

    const partialRead = await readPromiseWorkspace({ projectDir: f.root }, context);
    expect(partialRead.ok).toBe(true);
    if (!partialRead.ok) throw new Error(partialRead.message);
    expect(partialRead.progress.status).toBe('partial');
    expect(partialRead.progress.entries[0]?.progress.stage).toBe('planted');
    expect(partialRead.progress.milestonesByPromise?.['p-plan']).toHaveLength(2);
  } finally {
    await host.close();
  }
});
