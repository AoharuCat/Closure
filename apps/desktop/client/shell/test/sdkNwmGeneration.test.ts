import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Json, SdkNwmOperationResult, SourceRef } from '@closure/shared-contracts';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import {
  acquireSdkNwmLease,
  activateSdkNwmGeneration,
  activeSdkNwmGeneration,
  claimSdkNwmCleanup,
  failSdkNwmGeneration,
  initSdkNwmGenerationSchema,
  invalidateSdkNwmSources,
  markSdkNwmGraphEffect,
  readSdkNwmGeneration,
  reconcileSdkNwmObservation,
  releaseSdkNwmLease,
  stageSdkNwmGeneration,
  type SdkNwmGenerationPayload,
} from '@closure/storage-engine/graphRag/generationRepository';
import { SdkNwmGenerations } from '../main/graphRag/generation';
import { prepareSdkNwmIndexView } from '../main/graphRag/indexProjection';
import type { NarrativeReadScope } from '../main/db/narrativeReadQualification';

// Recovery does not read sources or create a query/index authority.
vi.mock('../main/graphRag/indexProjection', () => ({ prepareSdkNwmIndexView: vi.fn() }));
vi.mock('../main/fs/sourceObserver', () => ({
  assertQualifiedSourceReadsCurrent: vi.fn(),
  observeSourceLive: vi.fn(),
  qualifySource: vi.fn(),
}));

const opened: Database.Database[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) db.close();
});
const current = () => {};
const source: SourceRef = {
  work: { namespace: 'project', registryId: '00001', workId: 'synthetic-book' },
  domain: 'chapter-file',
  sourceId: 'synthetic-chapter',
  clock: 'chapter-file-sha',
  revision: 'a'.repeat(64),
};
function fixture() {
  const db = new Database(':memory:');
  opened.push(db);
  db.pragma('foreign_keys=ON');
  initSdkNwmGenerationSchema(db);
  return db;
}
function payload(id: string, branchId = 'main'): SdkNwmGenerationPayload {
  const projection = {
    chunks: [{ id: 'chunk', text: 'Alpha', source, span: { start: 0, end: 5 } }],
    entities: [],
    relations: [],
  };
  const basis: Json = {
    sources: [source as Json],
    fullDependency: 'retained past the display budget',
  };
  const sourceSetSha256 = canonicalJsonHash(basis),
    projectionSha256 = canonicalJsonHash(projection as Json);
  const scopeKey = canonicalJsonHash({ branchId }),
    viewKey = canonicalJsonHash({ scopeKey, sourceSetSha256, projectionSha256 });
  return {
    version: 1,
    projectId: '00001',
    workId: 'synthetic-book',
    branchId,
    scopeKey,
    viewKey,
    basis,
    sources: [source],
    recipes: { extraction: 'extract-v1', embedding: 'embed-v1' },
    projection,
    projectionSha256,
    binding: {
      projectId: '00001',
      viewId: viewKey,
      generationId: id,
      sourceSetSha256,
      extractionRecipeId: 'extract-v1',
      embeddingRecipeId: 'embed-v1',
    },
  };
}
function stage(db: Database.Database, id: string, branch = 'main') {
  return stageSdkNwmGeneration(db, {
    id,
    operationId: `operation:${id}`,
    payload: payload(id, branch),
    now: 1,
    assertCurrent: current,
  });
}
function activate(db: Database.Database, id: string, branch = 'main') {
  stage(db, id, branch);
  const candidate = markSdkNwmGraphEffect(db, id, 'built', 2);
  expect(activateSdkNwmGeneration(db, candidate, 3, current)).toBe(true);
  return readSdkNwmGeneration(db, id)!;
}

describe('persistent SDK generation publication and readers', () => {
  it('publishes only a built CAS winner and stores the full source/projection basis', () => {
    const db = fixture(),
      old = stage(db, 'old');
    expect(activateSdkNwmGeneration(db, old, 2, current)).toBe(false);
    const next = stage(db, 'new');
    markSdkNwmGraphEffect(db, old.id, 'built', 3);
    expect(activateSdkNwmGeneration(db, old, 4, current)).toBe(false);
    markSdkNwmGraphEffect(db, next.id, 'built', 4);
    expect(activateSdkNwmGeneration(db, next, 5, current)).toBe(true);
    expect(activeSdkNwmGeneration(db, next.payload)?.id).toBe('new');
    expect(readSdkNwmGeneration(db, 'new')?.payload).toEqual(payload('new'));
    expect(
      db
        .prepare('SELECT source_json FROM closure_sdk_nwm_dependency WHERE generation_id=?')
        .all('new'),
    ).toHaveLength(1);
  });

  it('retains identical observations and revokes the whole view without falling back to an old generation', () => {
    const db = fixture();
    activate(db, 'old');
    const latest = activate(db, 'new');
    expect(
      reconcileSdkNwmObservation(
        db,
        { ref: source, channel: 'reopen-reconcile', present: true, observedAtMs: 5 },
        5,
      ),
    ).toEqual([]);
    expect(
      reconcileSdkNwmObservation(
        db,
        {
          ref: { ...source, revision: 'b'.repeat(64) },
          channel: 'external-change',
          present: true,
          observedAtMs: 6,
        },
        6,
      ),
    ).toEqual(['new']);
    expect(activeSdkNwmGeneration(db, latest.payload)).toBeUndefined();
    expect(readSdkNwmGeneration(db, 'old')?.state).toBe('superseded');
    expect(readSdkNwmGeneration(db, 'new')?.state).toBe('superseded');
  });

  it('isolates branch publication and retains a retired graph until its exact reader releases', () => {
    const db = fixture(),
      active = activate(db, 'main');
    activate(db, 'branch', 'branch');
    acquireSdkNwmLease(db, active.id, 'reader', 'host-1', 4, current);
    invalidateSdkNwmSources(db, [source], 5);
    expect(claimSdkNwmCleanup(db, active.id, 6)).toBeUndefined();
    releaseSdkNwmLease(db, 'reader', 'other-host');
    expect(claimSdkNwmCleanup(db, active.id, 7)).toBeUndefined();
    releaseSdkNwmLease(db, 'reader', 'host-1');
    expect(claimSdkNwmCleanup(db, active.id, 8)?.state).toBe('cleanup');
    expect(readSdkNwmGeneration(db, 'branch')?.payload.branchId).toBe('branch');
  });

  it('never resurrects a failed/dropped generation from a late build result', () => {
    const db = fixture(),
      candidate = stage(db, 'cancelled');
    markSdkNwmGraphEffect(db, candidate.id, 'unknown', 2);
    failSdkNwmGeneration(db, candidate.id, 'original-cancelled', 3);
    markSdkNwmGraphEffect(db, candidate.id, 'built', 4);
    expect(activateSdkNwmGeneration(db, candidate, 5, current)).toBe(false);
    expect(claimSdkNwmCleanup(db, candidate.id, 6)?.state).toBe('cleanup');
    markSdkNwmGraphEffect(db, candidate.id, 'dropped', 7);
    expect(markSdkNwmGraphEffect(db, candidate.id, 'built', 8).effect).toBe('dropped');
  });

  it('keeps an admitted operation idempotent and rejects changed input', () => {
    const db = fixture();
    const original = stage(db, 'one');
    expect(stage(db, 'one')).toEqual(original);
    expect(() =>
      stageSdkNwmGeneration(db, {
        id: 'one',
        operationId: original.operationId,
        payload: { ...original.payload, basis: { changed: true } },
        now: 4,
        assertCurrent: current,
      }),
    ).toThrow('operation-payload-conflict');
  });
});

describe('unknown remote effects', () => {
  it('only inspects recovery and requires an exact binding/hash before recording completion', async () => {
    const db = fixture(),
      candidate = stage(db, 'unknown');
    markSdkNwmGraphEffect(db, candidate.id, 'unknown', 2);
    const execute = vi.fn(
      async (): Promise<SdkNwmOperationResult> => ({
        binding: candidate.payload.binding,
        graphName: 'owned-synthetic',
        chunks: [],
        data: {
          state: 'built',
          marker: {
            binding: candidate.payload.binding as Json,
            projectionHash: candidate.payload.projectionSha256,
            complete: true,
          },
        },
      }),
    );
    const manager = new SdkNwmGenerations({
      db,
      runtime: { execute },
      projectId: '00001',
      leaseOwnerId: 'host-1',
    });
    const authority = {
      signal: new AbortController().signal,
      revalidate: async () => {},
      assertCurrent: current,
      callback: vi.fn(async () => ({ kind: 'llm' as const, content: 'must not run' })),
    };
    expect(await manager.recover(candidate.id, authority)).toBe('built');
    expect(execute).toHaveBeenCalledExactlyOnceWith(
      { method: 'inspect', binding: candidate.payload.binding },
      expect.objectContaining({ callback: authority.callback }),
    );
    expect(authority.callback).not.toHaveBeenCalled();
    expect(readSdkNwmGeneration(db, candidate.id)?.state).toBe('pending');
    execute.mockResolvedValueOnce({
      binding: candidate.payload.binding,
      graphName: 'owned-synthetic',
      chunks: [],
      data: {
        state: 'built',
        marker: {
          binding: candidate.payload.binding as Json,
          projectionHash: 'f'.repeat(64),
          complete: true,
        },
      },
    });
    await expect(manager.recover(candidate.id, authority)).rejects.toThrow(
      'recovery-marker-mismatch',
    );
    await manager.close();
  });
});

it('keeps query-only missing views index-required and refuses a result retired during its await', async () => {
  const db = fixture(),
    p = payload('view');
  const scope = {
    projectId: '00001',
    revalidate: vi.fn(async () => {}),
    assertSourcesCurrent: current,
  } as unknown as NarrativeReadScope;
  const capture = {
    projectId: p.projectId,
    workId: p.workId,
    branchId: p.branchId,
    scopeKey: p.scopeKey,
    sourceSetSha256: p.binding.sourceSetSha256,
    basis: p.basis,
    sources: p.sources,
    chunks: p.projection.chunks,
    gaps: [],
    assertCurrent: current,
  };
  vi.mocked(prepareSdkNwmIndexView).mockResolvedValue({
    capture,
    projection: p.projection,
    evidenceOnly: [],
  });
  const execute = vi.fn(async (): Promise<SdkNwmOperationResult> => {
    manager.retire('view');
    return { binding: p.binding, graphName: 'owned-synthetic', chunks: [], data: {} };
  });
  const manager = new SdkNwmGenerations({
    db,
    runtime: { execute },
    projectId: '00001',
    leaseOwnerId: 'host',
  });
  const input = { scope, branchId: 'main', recipes: p.recipes };
  expect((await manager.acquire(input)).state).toBe('index-required');
  expect(execute).not.toHaveBeenCalled();
  activate(db, 'view');
  const ready = await manager.acquire(input);
  if (ready.state !== 'ready') throw new Error('expected ready view');
  await expect(
    ready.lease.execute(
      { method: 'retrieve', query: 'Alpha', topK: 1 },
      {
        signal: new AbortController().signal,
        revalidate: async () => {},
        assertCurrent: current,
        callback: vi.fn(async () => ({ kind: 'llm' as const, content: 'must not run' })),
      },
    ),
  ).rejects.toThrow('generation-not-active');
  ready.lease.release();
  await manager.close();
});
