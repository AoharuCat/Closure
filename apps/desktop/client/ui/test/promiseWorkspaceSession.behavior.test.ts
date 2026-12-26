// Renderer transport tests only. Native acceptance is exercised in shell's actual publisher fixture.
import { expect, it, vi } from 'vitest';
import {
  applyPromiseLifecycleActions,
  promiseRegistrySchema,
  type SourceRef,
} from '@closure/shared-contracts';
import type {
  PromiseAuthorCommitResult,
  PromiseWorkspaceSnapshot,
  PromiseWorkspaceDesktopApi,
} from '@closure/shared-contracts/contracts/promise-author-workspace';
import { createPromiseWorkspaceSession } from '../src/features/foreshadow/promiseWorkspaceSession';
import { buildPromiseUiModel } from '../src/features/foreshadow/promiseUiModel';
import { inputFixture } from './foreshadow.fixtures';
import { promiseWorkspaceApi } from '../src/shared/api/promiseWorkspace';

function snapshot(): PromiseWorkspaceSnapshot {
  const input = inputFixture();
  if (input.registry.status !== 'available') throw new Error('fixture registry');
  const registry = promiseRegistrySchema.parse(input.registry.value);
  return {
    source: input.registry.source.ref,
    graph: input.structure.graph,
    episodeOutlines: input.structure.episodes,
    promiseRegistry: registry,
    progress: {
      status: 'unknown',
      basisRefs: [input.registry.source.ref],
      gaps: ['actual-coverage-incomplete'],
      entries: registry.promises.map((subject) => ({
        subject,
        disposition: subject.status === 'fulfilled' ? 'legacy-closure-unverified' : 'active',
        arrangements: [],
        occurrences: [],
        arrangementLinks: [],
        progress: {
          stage: 'unknown',
          fulfillment: 'unknown',
          supportOccurrenceIds: [],
          extent: 'unknown',
          coverage: 'unknown',
        },
      })),
    },
  };
}
const labels = {
  source: (source: SourceRef) => `${source.revision}:${source.contentHash}`,
  scope: 'fixture author overview',
};
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it('joins one source snapshot, commits only author CAS actions and retains typing after the submitted preview', async () => {
  const initial = snapshot(),
    pending = deferred<PromiseAuthorCommitResult>();
  let latest = initial;
  const commit = vi.fn<PromiseWorkspaceDesktopApi['commit']>(() => pending.promise);
  const session = createPromiseWorkspaceSession(
    { read: async () => ({ ok: true, ...latest }), commit },
    { ...labels, source: () => 'Same display label' },
    () => 'actual-click-key',
  );
  await session.enterProject('A');
  const controller = session.controller;
  controller.select('p');
  controller.editSubject('p');
  controller.changeSubject('p', { title: 'Submitted intent' });
  controller.previewSubject('p');
  controller.previewControl('p', 'pause');
  controller.editArrangement('plan-a', 'p');
  controller.changeArrangement('plan-a', { note: 'Submitted scene intent' });
  controller.previewArrangement('plan-a');
  const applying = session.commit();
  const request = commit.mock.calls[0][0];
  expect(request).toMatchObject({
    projectDir: 'A',
    expectedSource: initial.source,
    actionKey: 'actual-click-key',
    actions: [
      { type: 'add_promise', promise: { id: 'p', title: 'Submitted intent' } },
      {
        type: 'author_control',
        promiseId: 'p',
        expected: { status: 'open', paused: false },
        operation: 'pause',
      },
      {
        type: 'set_arrangement',
        arrangementId: 'plan-a',
        expected: initial.promiseRegistry!.arrangements![0],
        next: { note: 'Submitted scene intent' },
      },
    ],
  });
  expect(JSON.stringify(request)).not.toContain('firstBeat');
  const next = {
    ...initial,
    source: { ...initial.source, revision: '8', contentHash: 'b'.repeat(64) },
    promiseRegistry: applyPromiseLifecycleActions(initial.promiseRegistry!, request.actions, {
      graph: initial.graph!,
      episodes: initial.episodeOutlines!,
    }),
  };
  controller.changeSubject('p', { title: 'Typing after submit' });
  pending.resolve({
    ...next,
    ok: true,
    status: 'committed',
    receipt: {
      actionKey: request.actionKey,
      proposalId: 'p1',
      version: 1,
      occurrenceKey: 'native-result-only',
    },
  });
  await applying;
  expect(controller.getSnapshot().project).toMatchObject({
    sourceChanged: false,
    inverses: [],
    subjects: { p: { value: { title: 'Typing after submit' } } },
  });
  expect(
    controller.getSnapshot().project!.canonical.promises.find((row) => row.id === 'p')!.title,
  ).toBe('Submitted intent');
  expect(
    buildPromiseUiModel(session.getSnapshot().read).rows.every(
      (row) => row.occurrences.length === 0 && row.progress.fulfillment === 'unknown',
    ),
  ).toBe(true);
  latest = { ...next, source: { ...next.source, contentHash: 'c'.repeat(64) } };
  await session.refresh();
  expect(controller.getSnapshot().project!.sourceChanged).toBe(true);
  expect(controller.getSnapshot().project!.subjects.p.value.title).toBe('Typing after submit');
});

it('keeps failed drafts and unknown effects honest, and rejects a late cross-project read', async () => {
  const initial = snapshot(),
    late =
      deferred<
        ReturnType<PromiseWorkspaceDesktopApi['read']> extends Promise<infer R> ? R : never
      >();
  const read = vi
    .fn<PromiseWorkspaceDesktopApi['read']>()
    .mockImplementationOnce(() => late.promise)
    .mockResolvedValue({ ok: true, ...initial });
  const commit = vi.fn<PromiseWorkspaceDesktopApi['commit']>().mockResolvedValue({
    ok: false,
    code: 'native-unknown',
    message: 'Unresolved effect',
    effect: 'unknown',
  });
  const session = createPromiseWorkspaceSession({ read, commit }, labels);
  const enteringA = session.enterProject('A');
  await session.enterProject('B');
  late.resolve({
    ok: true,
    ...initial,
    promiseRegistry: promiseRegistrySchema.parse({
      promises: [{ id: 'other', title: 'A only', summary: 'A only' }],
    }),
  });
  await enteringA;
  expect(session.getSnapshot().projectKey).toBe('B');
  expect(
    session.controller.getSnapshot().project!.canonical.promises.some((row) => row.id === 'other'),
  ).toBe(false);
  session.controller.previewControl('p', 'close');
  await session.commit();
  expect(session.getSnapshot().commitState).toBe('unknown');
  expect(session.controller.getSnapshot().project!.inverses).toHaveLength(1);
  await session.commit();
  expect(commit).toHaveBeenCalledTimes(1);
});

it('uses the actual preload namespace and refuses a missing bridge or renderer approval field', async () => {
  const read = vi
    .fn<PromiseWorkspaceDesktopApi['read']>()
    .mockResolvedValue({ ok: true, ...snapshot() });
  const commit = vi.fn<PromiseWorkspaceDesktopApi['commit']>();
  vi.stubGlobal('window', {
    closureDesktop: { setting: { readPromiseWorkspace: read, commitPromiseWorkspace: commit } },
  });
  try {
    await promiseWorkspaceApi.read({ projectDir: 'A' });
    expect(read).toHaveBeenCalledExactlyOnceWith({ projectDir: 'A' });
    await expect(
      promiseWorkspaceApi.commit({
        projectDir: 'A',
        expectedSource: snapshot().source,
        actionKey: 'fake',
        actions: [],
        approved: true,
      } as never),
    ).rejects.toThrow();
    expect(commit).not.toHaveBeenCalled();
    vi.stubGlobal('window', {});
    await expect(promiseWorkspaceApi.read({ projectDir: 'A' })).rejects.toThrow(
      'promise-workspace-bridge-unavailable',
    );
  } finally {
    vi.unstubAllGlobals();
  }
});

it('resolves placement-based scene episodes and preserves verified/planning status with milestonesByPromise', async () => {
  const base = snapshot();
  const withPlacement: PromiseWorkspaceSnapshot = {
    ...base,
    graph: {
      version: 2,
      lines: [],
      edges: [],
      nodes: [
        {
          id: 's-placed',
          title: 'Placed scene',
          placement: { status: 'scheduled', episodeIds: ['ep1'] },
          lineTags: [],
          presentationOrder: { chapter: 0, pos: 0 },
          assetRefs: [],
        },
        {
          id: 's-unsched',
          title: 'Unscheduled scene',
          placement: { status: 'unscheduled' },
          episodeId: 'ep1',
          lineTags: [],
          presentationOrder: { chapter: 0, pos: 1 },
          assetRefs: [],
        },
      ],
    },
    progress: {
      ...base.progress,
      status: 'verified',
      milestonesByPromise: {
        p: [
          {
            id: 'ms-1',
            promiseId: 'p',
            beat: 'payoff',
            track: 'manuscript_verified',
            chapterIndex: 0,
            episodeId: 'ep1',
            summary: 'Paid off',
          },
        ],
      },
    },
  };
  const session = createPromiseWorkspaceSession(
    { read: async () => ({ ok: true, ...withPlacement }), commit: vi.fn() },
    labels,
  );
  await session.enterProject('A');
  const read = session.getSnapshot().read;
  expect(read.status).toBe('available');
  if (read.status !== 'available') return;
  expect(read.scenes.find((s) => s.id === 's-placed')?.episodeIds).toEqual(['ep1']);
  expect(read.scenes.find((s) => s.id === 's-unsched')?.episodeIds).toEqual([]);
  expect(read.authorProgress?.status).toBe('verified');
  expect(read.authorProgress?.milestonesByPromise?.p).toHaveLength(1);
});
