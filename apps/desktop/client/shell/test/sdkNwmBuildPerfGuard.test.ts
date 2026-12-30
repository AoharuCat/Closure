import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  Json,
  SdkNwmChunk,
  SdkNwmOperationResult,
  SdkNwmProjection,
  SdkNwmViewBinding,
  SourceRef,
} from '@closure/shared-contracts';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import {
  getNativeProjectDocumentCacheStats,
  invalidateNativeProjectDocumentCache,
  resetNativeProjectDocumentCacheStats,
} from '@closure/storage-engine/fs/nativeProjectDocumentCache';
import {
  assembleSettingLinkBasis,
  assertSettingLinkSourceCurrent,
  readSettingLinkProject,
  readSettingLinkSource,
} from '@closure/storage-engine/db/settingLinkSource';
import {
  EmbeddedSqliteGraphRuntime,
  SdkNwmRuntimeError,
  type SdkNwmOperationAuthority,
} from '@closure/storage-engine/graphRag/embeddedSqliteRuntime';
import {
  acquireSdkNwmLease,
  activateSdkNwmGeneration,
  assertSdkNwmCandidate,
  assertSdkNwmGenerationActive,
  claimSdkNwmCleanup,
  initSdkNwmGenerationSchema,
  markSdkNwmGraphEffect,
  readSdkNwmGeneration,
  readSdkNwmGenerationMeta,
  retireSdkNwmGeneration,
  stageSdkNwmGeneration,
  type SdkNwmGenerationPayload,
} from '@closure/storage-engine/graphRag/generationRepository';
import { SdkNwmGenerations } from '../main/graphRag/generation';
import { prepareSdkNwmIndexView } from '../main/graphRag/indexProjection';
import type { NarrativeReadScope } from '../main/db/narrativeReadQualification';

vi.mock('../main/graphRag/indexProjection', () => ({ prepareSdkNwmIndexView: vi.fn() }));
vi.mock('../main/fs/sourceObserver', () => ({
  assertQualifiedSourceReadsCurrent: vi.fn(),
  observeSourceLive: vi.fn(),
  qualifySource: vi.fn(),
}));

const openedDbs: Database.Database[] = [],
  openedRuntimes: EmbeddedSqliteGraphRuntime[] = [],
  tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const rt of openedRuntimes.splice(0)) await rt.close().catch(() => undefined);
  for (const db of openedDbs.splice(0)) if (db.open) db.close();
  for (const dir of tempDirs.splice(0)) {
    invalidateNativeProjectDocumentCache(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

function openMemoryDb(): Database.Database {
  const db = new Database(':memory:');
  openedDbs.push(db);
  db.pragma('foreign_keys = ON');
  return db;
}
const makeSource = (sourceId = 'ch-01'): SourceRef => ({
  work: { namespace: 'project', registryId: '00001', workId: 'work-perf' },
  domain: 'chapter-file',
  sourceId,
  clock: 'chapter-file-sha',
  revision: 'a'.repeat(64),
});
const makeBinding = (id: string, shaChar = 'c'): SdkNwmViewBinding => ({
  projectId: '00001',
  viewId: `view-${id}`,
  generationId: `gen-${id}`,
  sourceSetSha256: shaChar.repeat(64),
  extractionRecipeId: 'extract-v1',
  embeddingRecipeId: 'embed-v1',
});
const backdateFiles = (paths: string[]) => {
  const past = new Date(Date.now() - 5_000);
  for (const filePath of paths) utimesSync(filePath, past, past);
};

function makePayload(id: string, branchId = 'main'): SdkNwmGenerationPayload {
  const source = makeSource();
  const projection: SdkNwmProjection = {
    chunks: [{ id: 'c-0', text: 'Alpha text', source, span: { start: 0, end: 10 } }],
    entities: [],
    relations: [],
  };
  const basis: Json = { sources: [source as Json] };
  const sourceSetSha256 = canonicalJsonHash(basis),
    projectionSha256 = canonicalJsonHash(projection as Json);
  const scopeKey = canonicalJsonHash({ branchId }),
    viewKey = canonicalJsonHash({ scopeKey, sourceSetSha256, projectionSha256 });
  return {
    version: 1,
    projectId: '00001',
    workId: 'work-perf',
    branchId,
    scopeKey,
    viewKey,
    basis,
    sources: [source],
    recipes: { extraction: 'extract-v1', embedding: 'embed-v1' },
    projection,
    projectionSha256,
    binding: { ...makeBinding(id), viewId: viewKey, generationId: id, sourceSetSha256 },
  };
}

describe('settingLinkSource readonly stat-verified cache and Fail-Closed guards', () => {
  it('hits cache >99% on sharded v2 projects and detects mutations inside the 100ms racy window', () => {
    const projectDir = mkdtempSync(path.join(os.tmpdir(), 'closure-setting-link-cache-'));
    tempDirs.push(projectDir);
    const canonDir = path.join(projectDir, 'canon');
    const settingsDir = path.join(projectDir, 'settings');
    mkdirSync(canonDir, { recursive: true });
    mkdirSync(settingsDir, { recursive: true });

    const projectYaml = path.join(projectDir, 'project.yaml');
    const cardsShard = path.join(canonDir, 'cards.yaml');
    const settingMd = path.join(settingsDir, 'faction.md');
    const writeRoot = (version: number) =>
      writeFileSync(
        projectYaml,
        `canon_layout_version: 2\ncanon_shards:\n  cards: canon/cards.yaml\nmeta:\n  id: work-sharded-1\n  version: ${version}\n`,
        'utf8',
      );
    const writeCards = (aliases: string[]) =>
      writeFileSync(
        cardsShard,
        `asset_cards:\n  - id: card-hero\n    name: Lin\n    basics:\n      aliases:\n${aliases.map((a) => `        - ${a}`).join('\n')}\n`,
        'utf8',
      );
    writeRoot(3);
    writeCards(['Silver']);
    writeFileSync(
      settingMd,
      '---\nid: faction-north\nlinked_entities:\n  - Silver\n---\nNorth guard.',
      'utf8',
    );
    backdateFiles([projectYaml, cardsShard, settingMd]);

    const db = openMemoryDb();
    db.exec(
      'CREATE TABLE projects (project_id TEXT PRIMARY KEY, project_path TEXT, local_fingerprint TEXT NOT NULL, deleted_at TEXT, identity_backfill_pending INTEGER NOT NULL DEFAULT 0)',
    );
    db.prepare('INSERT INTO projects VALUES (?,?,?,?,0)').run(
      '00001',
      projectDir,
      projectDir,
      null,
    );

    invalidateNativeProjectDocumentCache(projectDir);
    resetNativeProjectDocumentCacheStats();

    const first = readSettingLinkProject(db, projectDir, '00001');
    for (let i = 0; i < 149; i++) {
      const next = readSettingLinkProject(db, projectDir, '00001');
      expect(next.lookupHash).toBe(first.lookupHash);
      expect(next.lookup).toBe(first.lookup);
    }
    const stats = getNativeProjectDocumentCacheStats();
    expect(stats.misses).toBe(1);
    expect(stats.hits).toBe(149);
    expect(stats.hits / (stats.hits + stats.misses)).toBeGreaterThan(0.99);

    expect(() => first.lookup.set('injected', 'card-bad')).toThrow(TypeError);
    expect(first.lookup.has('injected')).toBe(false);

    const makeBasis = (proj: ReturnType<typeof readSettingLinkProject>) =>
      assembleSettingLinkBasis(readSettingLinkSource(db, projectDir, settingMd, '00001', proj), {
        work: { namespace: 'project', registryId: '00001', workId: proj.workId },
        domain: 'project-document',
        sourceId: 'project.yaml',
        clock: 'project-document-version',
        revision: String(proj.projectVersion),
        contentHash: proj.projectFile.sha256 ?? undefined,
        locator: { kind: 'project-document', key: 'project.yaml' },
      });

    const basis = makeBasis(first);
    expect(() => assertSettingLinkSourceCurrent(db, projectDir, basis)).not.toThrow();

    // Mutate canon/cards.yaml with fresh mtime (inside 100ms racy-write guard window).
    writeCards(['Silver', 'Iron']);
    expect(() => assertSettingLinkSourceCurrent(db, projectDir, basis)).toThrow(
      'setting-link-source-changed',
    );

    // Re-baseline after backdating, then mutate project.yaml inside the 100ms racy window.
    backdateFiles([projectYaml, cardsShard]);
    const refreshedBasis = makeBasis(readSettingLinkProject(db, projectDir, '00001'));
    expect(() => assertSettingLinkSourceCurrent(db, projectDir, refreshedBasis)).not.toThrow();
    writeRoot(4);
    expect(() => assertSettingLinkSourceCurrent(db, projectDir, refreshedBasis)).toThrow(
      'setting-link-source-changed',
    );
  });
});

describe('generationRepository lightweight metadata guards', () => {
  it('checks candidate/active/retire/cleanup without parsing payload_json and preserves error codes', () => {
    const db = openMemoryDb();
    initSdkNwmGenerationSchema(db);
    const noop = () => {};

    const pending = stageSdkNwmGeneration(db, {
      id: 'gen-pending',
      operationId: 'op-pending',
      payload: makePayload('gen-pending'),
      now: 1,
      assertCurrent: noop,
    });
    expect(readSdkNwmGenerationMeta(db, pending.id)).toMatchObject({
      id: 'gen-pending',
      projectId: '00001',
      workId: 'work-perf',
      branchId: 'main',
      scopeKey: pending.payload.scopeKey,
      viewKey: pending.payload.viewKey,
      operationId: 'op-pending',
      epoch: 1,
      revision: 1,
      state: 'pending',
      effect: 'none',
    });

    db.prepare('UPDATE closure_sdk_nwm_generation SET payload_json=? WHERE id=?').run(
      '{"corrupt":true}',
      pending.id,
    );
    expect(() => readSdkNwmGeneration(db, pending.id)).toThrow();

    const parseSpy = vi.spyOn(JSON, 'parse');
    expect(() => assertSdkNwmCandidate(db, pending)).not.toThrow();
    expect(() => assertSdkNwmCandidate(db, { ...pending, epoch: pending.epoch + 1 })).toThrow(
      'sdk-nwm/candidate-superseded',
    );
    expect(parseSpy).not.toHaveBeenCalled();

    const activeStage = stageSdkNwmGeneration(db, {
      id: 'gen-active',
      operationId: 'op-active',
      payload: makePayload('gen-active'),
      now: 2,
      assertCurrent: noop,
    });
    expect(() => assertSdkNwmCandidate(db, pending)).toThrow('sdk-nwm/candidate-superseded');
    const built = markSdkNwmGraphEffect(db, activeStage.id, 'built', 3);
    expect(activateSdkNwmGeneration(db, built, 4, noop)).toBe(true);

    db.prepare('UPDATE closure_sdk_nwm_generation SET payload_json=? WHERE id=?').run(
      '{"corrupt":true}',
      activeStage.id,
    );
    parseSpy.mockClear();
    expect(() => assertSdkNwmGenerationActive(db, activeStage.id)).not.toThrow();
    acquireSdkNwmLease(db, activeStage.id, 'lease-1', 'owner-1', 5, noop);
    expect(claimSdkNwmCleanup(db, activeStage.id, 6)).toBeUndefined();
    retireSdkNwmGeneration(db, activeStage.id, 7);
    expect(() => assertSdkNwmGenerationActive(db, activeStage.id)).toThrow(
      'sdk-nwm/generation-not-active',
    );
    expect(claimSdkNwmCleanup(db, activeStage.id, 8)).toBeUndefined();
    expect(parseSpy).not.toHaveBeenCalled();
  });
});

const embedOk = (texts: readonly string[]) => ({
  kind: 'embed' as const,
  recipeId: 'embed-v1',
  vectors: texts.map(() => [1, 0, 0, 0]),
});
function makeChunks(count: number, prefix = 'Chunk'): SdkNwmChunk[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `c-${idx}`,
    text: `${prefix} ${idx}`,
    source: makeSource(`ch-${idx}`),
    span: { start: 0, end: prefix.length + 4 },
  }));
}

describe('EmbeddedSqliteGraphRuntime batch yielding and prompt abort', () => {
  async function startRuntime() {
    const runtime = new EmbeddedSqliteGraphRuntime({
      dbPath: ':memory:',
      disableSqliteVec: true,
      config: {
        ownerId: '00001',
        embedding: { modelName: 'test-embed', recipeId: 'embed-v1', dimension: 4 },
      },
    });
    openedRuntimes.push(runtime);
    await runtime.start();
    return runtime;
  }

  it('yields to the event loop between batches and omits redundant pre-callback revalidation', async () => {
    const runtime = await startRuntime();
    let batchIndex = 0,
      immediateRan = false,
      observedYield = false,
      revalidateCalls = 0;

    await runtime.execute(
      {
        method: 'build',
        binding: makeBinding('yield', 'c'),
        projection: { chunks: makeChunks(25), entities: [], relations: [] },
      },
      {
        signal: new AbortController().signal,
        revalidate: async () => {
          revalidateCalls += 1;
        },
        assertCurrent: () => {},
        callback: async (req) => {
          if (req.kind !== 'embed') throw new Error('unexpected callback kind');
          const cur = batchIndex++;
          if (cur === 0) setImmediate(() => (immediateRan = true));
          else if (cur === 1) observedYield = immediateRan;
          return embedOk(req.texts);
        },
      },
    );

    expect(batchIndex).toBe(4);
    expect(observedYield).toBe(true);
    // 1 execute entry + 4 post-batch + 1 pre-commit + 1 execute exit = 7 (down from 11).
    expect(revalidateCalls).toBe(7);
  });

  it('aborts promptly between batches without dispatching subsequent embed callbacks', async () => {
    const runtime = await startRuntime();
    const controller = new AbortController();
    let callbacksDispatched = 0;

    const rejection = await runtime
      .execute(
        {
          method: 'build',
          binding: makeBinding('abort', 'd'),
          projection: { chunks: makeChunks(18, 'Abort'), entities: [], relations: [] },
        },
        {
          signal: controller.signal,
          revalidate: async () => {
            if (callbacksDispatched === 1) controller.abort(new Error('user-cancelled'));
          },
          assertCurrent: () => {},
          callback: async (req) => {
            if (req.kind !== 'embed') throw new Error('unexpected callback kind');
            callbacksDispatched += 1;
            return embedOk(req.texts);
          },
        },
      )
      .catch((error: unknown) => error);

    expect(rejection).toBeInstanceOf(SdkNwmRuntimeError);
    expect((rejection as SdkNwmRuntimeError).code).toBe('cancelled');
    expect(callbacksDispatched).toBe(1);
  });
});

describe('SdkNwmGenerations deduplicated revalidation and Fail-Closed enforcement', () => {
  function setupManager(id: string) {
    const db = openMemoryDb();
    initSdkNwmGenerationSchema(db);
    const p = makePayload(id);
    const scopeRevalidate = vi.fn(async () => {}),
      scopeAssertSources = vi.fn(() => {});
    const scope = {
      projectId: '00001',
      revalidate: scopeRevalidate,
      assertSourcesCurrent: scopeAssertSources,
    } as unknown as NarrativeReadScope;
    const { projectId, workId, branchId, scopeKey, basis, sources, projection, binding } = p;
    vi.mocked(prepareSdkNwmIndexView).mockResolvedValue({
      capture: {
        projectId,
        workId,
        branchId,
        scopeKey,
        sourceSetSha256: binding.sourceSetSha256,
        basis,
        sources,
        chunks: projection.chunks,
        gaps: [],
        assertCurrent: () => {},
      },
      projection,
      evidenceOnly: [],
    });
    const manager = new SdkNwmGenerations({
      db,
      projectId: '00001',
      leaseOwnerId: 'host-perf',
      runtime: {
        execute: vi.fn(
          async (cmd, op?: SdkNwmOperationAuthority): Promise<SdkNwmOperationResult> => {
            await op?.revalidate();
            return { binding: cmd.binding, graphName: 'sdk_nwm_perf_guard', chunks: [], data: {} };
          },
        ),
      },
    });
    const build = (op: string, auth: SdkNwmOperationAuthority) =>
      manager.build({
        operationId: op,
        scope,
        branchId: 'main',
        recipes: p.recipes,
        operationAuthority: () => auth,
      });
    return { scope, scopeRevalidate, scopeAssertSources, manager, build };
  }

  it('avoids duplicate scope.revalidate when revalidatedScope matches exact scope and removes consecutive pre-activation revalidation', async () => {
    const { scope, scopeRevalidate, scopeAssertSources, manager, build } =
      setupManager('gen-dedup');
    const authorityRevalidate = vi.fn(async () => {
      await scope.revalidate();
      scope.assertSourcesCurrent();
    });
    const activated = await build('op-dedup', {
      signal: new AbortController().signal,
      revalidatedScope: scope,
      revalidate: authorityRevalidate,
      assertCurrent: () => scope.assertSourcesCurrent(),
      callback: async () => embedOk(['x']),
    });
    expect(activated.state).toBe('active');
    expect(authorityRevalidate).toHaveBeenCalledTimes(3);
    expect(scopeRevalidate).toHaveBeenCalledTimes(3);
    expect(scopeAssertSources).toHaveBeenCalledTimes(6);
    await manager.close();
  });

  it('remains Fail-Closed when authority omits revalidatedScope or binds a different scope instance', async () => {
    const noopAuth = (revalidatedScope?: object): SdkNwmOperationAuthority => ({
      signal: new AbortController().signal,
      ...(revalidatedScope ? { revalidatedScope } : {}),
      revalidate: async () => {},
      assertCurrent: () => {},
      callback: async () => embedOk(['x']),
    });
    const omitted = setupManager('gen-fail-closed');
    omitted.scopeRevalidate.mockRejectedValueOnce(new Error('source-changed'));
    await expect(omitted.build('op-fail-closed', noopAuth())).rejects.toThrow('source-changed');
    expect(omitted.scopeRevalidate).toHaveBeenCalledTimes(1);
    await omitted.manager.close();

    const mismatch = setupManager('gen-scope-mismatch');
    const otherScope = { projectId: '00001' };
    mismatch.scopeRevalidate.mockRejectedValueOnce(new Error('mismatched-scope-drift'));
    await expect(mismatch.build('op-mismatch', noopAuth(otherScope))).rejects.toThrow(
      'mismatched-scope-drift',
    );
    expect(mismatch.scopeRevalidate).toHaveBeenCalledTimes(1);

    const activated = await mismatch.build('op-mismatch-ok', noopAuth(otherScope));
    expect(activated.state).toBe('active');
    expect(mismatch.scopeRevalidate).toHaveBeenCalledTimes(4);
    expect(mismatch.scopeAssertSources).toHaveBeenCalledTimes(3);
    await mismatch.manager.close();
  });
});
