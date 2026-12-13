import { createHash } from 'node:crypto';
import { beforeEach, expect, it, vi } from 'vitest';
import {
  buildNativeReadContext,
  type NativeDialoguePorts,
  type NativeReadContext,
} from '@closure/shared-contracts';
const spy = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock('../src/gateway', () => ({ executeChainToolCall: spy.execute }));
import { registry } from '../src/tool/registry';
import { z } from 'zod';
import {
  createNativeChapterOperation,
  runWithNativeChapterOperation,
} from '../src/nodes/native-chapter-operation';
import { fetchWorldStateSnapshotViaTool } from '../src/nodes/world-state-query';
function context(
  pov: 'author' | 'reader' = 'reader',
  time: number | undefined = 4,
): NativeReadContext {
  const built = buildNativeReadContext({
    selection: {
      version: 1,
      hBoundary: 'target-chapter',
      pov,
      ...(time === undefined ? {} : { storyTime: time }),
    },
    projectPath: '/owned',
    sessionId: 'parent',
    workId: 'work',
    originalRequestId: 'original',
    targetEpisodeId: 'b',
    episodeOutlines: [
      { id: 'a', index: 0 },
      { id: 'b', index: 1 },
    ],
    novelChapters: [
      { id: 'a', sort_order: 0 },
      { id: 'b', sort_order: 1 },
    ],
    characterCardIds: [],
    storyTimeEndByEpisode: [],
    provenance: { source: 'native-question', questionEntryId: '1', answerEntryId: '2' },
    hash: (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex'),
  });
  if (!built.ok) throw new Error(built.reason);
  return built.context;
}
function operation(readContext: NativeReadContext, abort: AbortSignal) {
  return createNativeChapterOperation({
    projectPath: '/owned',
    parentSessionId: 'parent',
    ports: {} as NativeDialoguePorts,
    control: {
      original: { projectPath: '/owned', sessionId: 'parent', originalRequestId: 'original' },
      readContext,
      abort,
    },
    artifacts: { read_context: { context: readContext } },
    resuming: false,
  });
}
beforeEach(() => {
  spy.execute.mockReset();
  registry.register({
    id: 'build_world_snapshot',
    description: 'Bounded fixture',
    parameters: z.object({}),
    execute: async () => {
      throw new Error('unexpected tool');
    },
  });
});
it('nested world consumer inherits the exact scope, T cap and parent cancellation after checkpoint binding', async () => {
  const parent = new AbortController(),
    checkpoint = new AbortController();
  const ctx = context();
  const op = operation(ctx, parent.signal);
  op.bindCheckpointAbort(checkpoint.signal);
  let entered!: () => void;
  const started = new Promise<void>((r) => {
    entered = r;
  });
  spy.execute.mockImplementation(async (input) => {
    expect(input.ctx.readContext).toBe(ctx);
    expect(input.ctx.nativeTurnReference.originalRequestId).toBe('original');
    expect(input.params.at).toBe(4);
    entered();
    await new Promise<void>((_, reject) =>
      input.ctx.abort.addEventListener('abort', () => reject(input.ctx.abort.reason), {
        once: true,
      }),
    );
  });
  const reading = runWithNativeChapterOperation(op, () =>
    fetchWorldStateSnapshotViaTool('/owned', 90),
  );
  await started;
  parent.abort(new Error('actual parent stopped'));
  await expect(reading).rejects.toThrow('actual parent stopped');
  expect(spy.execute).toHaveBeenCalledTimes(1);
});
it('unknown time withholds nested projection before fetching', async () => {
  const ctx = structuredClone(context());
  ctx.t = { kind: 'unknown', reason: 'author-story-time-unspecified' };
  await expect(
    runWithNativeChapterOperation(operation(ctx, new AbortController().signal), () =>
      fetchWorldStateSnapshotViaTool('/owned'),
    ),
  ).resolves.toBeUndefined();
  expect(spy.execute).not.toHaveBeenCalled();
});
it('unverified native world result remains unavailable instead of empty history', async () => {
  spy.execute.mockResolvedValue({ metadata: { ok: false, reason: 'dependency-proof-missing' } });
  await expect(
    runWithNativeChapterOperation(operation(context(), new AbortController().signal), () =>
      fetchWorldStateSnapshotViaTool('/owned'),
    ),
  ).rejects.toThrow('dependency-proof-missing');
});
it('resume refuses broader or narrower scopes over already prepared artifacts', () => {
  for (const [before, after] of [
    ['reader', 'author'],
    ['author', 'reader'],
  ] as const)
    expect(() =>
      createNativeChapterOperation({
        projectPath: '/owned',
        parentSessionId: 'parent',
        ports: {} as NativeDialoguePorts,
        control: { readContext: context(after) },
        artifacts: { read_context: { context: context(before) } },
        resuming: true,
      }),
    ).toThrow('checkpoint-scope-changed');
});
