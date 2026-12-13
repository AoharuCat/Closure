import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NarrativeReadScope } from '../main/db/narrativeReadQualification';
import type { SdkNwmStoryChannel } from '../main/graphRag/query';

const f = vi.hoisted(() => ({
  application: undefined as any,
  generationActive: vi.fn(),
  acquire: vi.fn(),
  retrieve: vi.fn(),
  authority: vi.fn(),
  basisCurrent: vi.fn(),
  projectCurrent: vi.fn(),
}));
vi.mock('../main/db/index', () => ({ getDb: () => ({}) }));
vi.mock('../main/graphRag/generationRepository', () => ({
  assertSdkNwmGenerationActive: (...args: unknown[]) => f.generationActive(...args),
}));
vi.mock('../main/graphRag/applicationProduction', () => ({
  getSdkNwmApplication: () => f.application,
}));
vi.mock('../main/graphRag/configuration', () => ({
  SdkNwmApplicationError: class extends Error {
    constructor(readonly code: string) {
      super(`sdk-nwm/${code}`);
    }
  },
}));
vi.mock('../main/graphRag/nativeAuthority', () => ({
  captureSdkNwmProjectBasis: () => ({
    branchId: 'main',
    recipes: { extraction: 'e', embedding: 'v' },
    assertCurrent: f.basisCurrent,
  }),
  withSdkNwmQueryAuthority: (...args: unknown[]) => f.authority(...args),
}));
vi.mock('../main/graphRag/retrieval', () => ({
  retrieveSdkNwmEvidence: (input: unknown) => f.retrieve(input),
}));
import { SdkNwmApplicationError } from '../main/graphRag/configuration';
import { withSdkNwmStoryChannel } from '../main/graphRag/query';

function scope(native = true) {
  return {
    projectId: '00001',
    host: {
      projectDir: 'synthetic-project',
      abort: new AbortController().signal,
      ...(native ? { nativeTurnReference: {} } : {}),
    },
    proofs: new Map(),
    assertSourcesCurrent: vi.fn(),
  } as unknown as NarrativeReadScope;
}
function setup() {
  const release = vi.fn(),
    leaseCurrent = vi.fn();
  const lease = { generationId: 'g', binding: {}, assertCurrent: leaseCurrent, release };
  const project = {
    signal: new AbortController().signal,
    embedding: { recipeId: 'v' },
    generations: { acquire: f.acquire },
    assertCurrent: f.projectCurrent,
  };
  f.application = {
    read: vi.fn(() => ({ enabled: true })),
    withProject: vi.fn(async (_id: string, work: any) => work(project)),
  };
  f.acquire.mockResolvedValue({ state: 'ready', lease });
  f.authority.mockImplementation(async (_input, work) => work({}));
  f.retrieve.mockImplementation(async (input) => ({
    binding: lease.binding,
    channels: [{ kind: 'multipath', chunks: [{}] }],
    assertCurrent: input.assertCurrent,
  }));
  return { lease, release, leaseCurrent };
}

describe('SDK/NWM story consumer lifecycle', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('keeps disabled and non-native baseline reads independent of SDK operation grants', async () => {
    setup();
    f.application.read.mockReturnValue({ enabled: false });
    const consume = vi.fn(async (channel) => channel.status);
    await expect(
      withSdkNwmStoryChannel({ scope: scope(), query: '玉佩', topK: 8 }, consume),
    ).resolves.toEqual({ state: 'disabled' });
    f.application.read.mockReturnValue({ enabled: true });
    await expect(
      withSdkNwmStoryChannel({ scope: scope(false), query: '玉佩', topK: 8 }, consume),
    ).resolves.toEqual({ state: 'unavailable', reason: 'native-read-authority-required' });
    expect(f.application.withProject).not.toHaveBeenCalled();
    expect(f.authority).not.toHaveBeenCalled();
  });

  it('reports startup refusal and consumes the already-qualified baseline exactly once', async () => {
    setup();
    f.application.withProject.mockRejectedValue(new SdkNwmApplicationError('runtime-not-started'));
    const consume = vi.fn(async (channel) => channel.status);
    await expect(
      withSdkNwmStoryChannel({ scope: scope(), query: '玉佩', topK: 8 }, consume),
    ).resolves.toEqual({ state: 'unavailable', reason: 'runtime-not-started' });
    expect(consume).toHaveBeenCalledOnce();
    expect(f.retrieve).not.toHaveBeenCalled();
  });

  it('reports a missing scoped index without issuing an SDK query or building a graph', async () => {
    const { release } = setup(),
      capture = { assertCurrent: vi.fn() };
    f.acquire.mockResolvedValue({ state: 'index-required', reason: 'source-set-changed', capture });
    const status = await withSdkNwmStoryChannel(
      { scope: scope(), query: '玉佩', topK: 8 },
      async (channel) => channel.status,
    );
    expect(status).toEqual({ state: 'index-required', reason: 'source-set-changed' });
    expect(f.authority).not.toHaveBeenCalled();
    expect(f.retrieve).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    expect(capture.assertCurrent).toHaveBeenCalledOnce();
  });

  it('holds the lease through assembly and retains a current-source delivery witness after release', async () => {
    const { release, leaseCurrent } = setup(),
      reading = scope();
    const channel = await withSdkNwmStoryChannel(
      { scope: reading, query: '玉佩', topK: 8 },
      async (selected) => {
        expect(release).not.toHaveBeenCalled();
        expect(selected.status).toEqual({
          state: 'ready',
          generationId: 'g',
          candidates: { multipath: 1, neighbors: 0 },
        });
        return selected;
      },
    );
    expect(release).toHaveBeenCalledOnce();
    expect(leaseCurrent).toHaveBeenCalledOnce();
    leaseCurrent.mockImplementation(() => {
      throw new Error('lease-released');
    });
    expect(() => channel.selection!.assertCurrent()).not.toThrow();
    f.generationActive.mockImplementation(() => {
      throw new Error('generation-superseded');
    });
    expect(() => channel.selection!.assertCurrent()).toThrow('generation-superseded');
  });

  it('releases after a consumer error and never repeats the consumer as a baseline fallback', async () => {
    const { release } = setup(),
      consume = vi.fn(async (_channel: SdkNwmStoryChannel) => {
        throw new SdkNwmApplicationError('runtime-failed');
      });
    await expect(
      withSdkNwmStoryChannel({ scope: scope(), query: '玉佩', topK: 8 }, consume),
    ).rejects.toThrow('runtime-failed');
    expect(consume).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
  });
});
