import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import {
  narrowReadContext,
  readContextHSchema,
  readContextPovSchema,
  readContextTSchema,
  sameSourceIdentity,
  sameSourceRevision,
  type Json,
  type NativeReadContext,
  type SdkNwmCommand,
  type SdkNwmOperationResult,
  type SdkNwmViewBinding,
  type SourceRefIdentity,
} from '@closure/shared-contracts';
import { sdkNwmViewBindingSchema } from '@closure/shared-contracts/server';
import type { NarrativeReadScope } from '../db/narrativeReadQualification';
import { normalizeProjectKey } from '@closure/shell-core/core/pathGuard';
import { canonicalJsonString } from '@closure/shell-core/core/storeRuntimeCore';
import {
  SdkNwmRuntimeError,
  type EmbeddedSqliteGraphRuntime as SdkNwmRuntime,
  type SdkNwmOperationAuthority,
} from '@closure/storage-engine/graphRag/embeddedSqliteRuntime';
import {
  acquireSdkNwmLease,
  activateSdkNwmGeneration,
  activeSdkNwmGeneration,
  assertSdkNwmCandidate,
  assertSdkNwmGenerationActive,
  claimSdkNwmCleanup,
  failSdkNwmGeneration,
  invalidateSdkNwmSources,
  listSdkNwmGenerations,
  markSdkNwmGraphEffect,
  readSdkNwmGeneration,
  releaseSdkNwmLease,
  retireSdkNwmGeneration,
  sdkNwmGenerationForOperation,
  stageSdkNwmGeneration,
  type SdkNwmGenerationRecord,
} from '@closure/storage-engine/graphRag/generationRepository';
import { sdkNwmGenerationPayload, type SdkNwmRecipes, type SdkNwmScopeCapture } from './scopeView';
import { prepareSdkNwmIndexView } from './indexProjection';

const archivedBasisContextSchema = z.object({
  projectPath: z.string().min(1).max(32768),
  workId: z.string().min(1).max(256),
  target: z
    .object({
      episodeId: z.string().min(1).max(256).optional(),
      chapterId: z.string().min(1).max(256).optional(),
      targetOrdinal: z.number().int().nonnegative().optional(),
    })
    .strict(),
  presentationOrder: z
    .object({
      orderedEpisodeIds: z.array(z.string().min(1).max(256)),
      witnessSha256: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .strict(),
  h: readContextHSchema,
  t: readContextTSchema,
  pov: readContextPovSchema,
});

/**
 * Validate whether an active graph generation's archived `qualification.context`
 * represents an author-POV superset (either whole-book author plan or an equal/wider
 * chapter-bounded author scope) safely narrowable to `scopeContext` for non-character POVs.
 */
export function isCompatibleSupersetBasisContext(
  rawGraphContext: unknown,
  scopeContext: NativeReadContext,
): boolean {
  if (scopeContext.pov.kind === 'character' || scopeContext.pov.kind === 'unavailable')
    return false;
  if (scopeContext.h.kind === 'unavailable') return false;
  const parsed = archivedBasisContextSchema.safeParse(rawGraphContext);
  if (!parsed.success) return false;
  const graphContext = parsed.data;
  if (graphContext.pov.kind !== 'author' || graphContext.h.kind === 'unavailable') return false;
  const graphProject = normalizeProjectKey(graphContext.projectPath);
  const scopeProject = normalizeProjectKey(scopeContext.projectPath);
  if (
    graphContext.workId !== scopeContext.workId ||
    graphContext.presentationOrder.witnessSha256 !== scopeContext.presentationOrder.witnessSha256 ||
    graphProject !== scopeProject
  ) {
    return false;
  }
  const parentCtx: NativeReadContext = {
    ...scopeContext,
    ...graphContext,
    projectPath: graphProject,
  };
  const childCtx: NativeReadContext = { ...scopeContext, projectPath: scopeProject };
  if (graphContext.h.kind === 'whole-book-author-plan') {
    if (graphContext.t.kind === 'unknown') return true;
    return narrowReadContext(parentCtx, childCtx).ok;
  }
  return narrowReadContext(parentCtx, childCtx).ok;
}

const inspectionSchema = z.object({
  exists: z.boolean().optional(),
  nodeCount: z.number().int().nonnegative().optional(),
  edgeCount: z.number().int().nonnegative().optional(),
  state: z.enum(['absent', 'incomplete', 'built']),
  marker: z
    .object({
      token: z.string().optional(),
      binding: sdkNwmViewBindingSchema,
      projectionHash: z.string().regex(/^[a-f0-9]{64}$/),
      complete: z.boolean(),
    })
    .nullable(),
});
export interface SdkNwmGenerationOptions {
  db: Database.Database;
  runtime: Pick<SdkNwmRuntime, 'execute'>;
  /** Actual owning project host instance. This is a cache lease tag, not a
   * native authority/fence and never a replacement for its execution owner. */
  leaseOwnerId: string;
  projectId: string;
}
type ReadCommand =
  | Omit<Extract<SdkNwmCommand, { method: 'retrieve' }>, 'binding'>
  | Omit<Extract<SdkNwmCommand, { method: 'read' }>, 'binding'>;
export interface SdkNwmViewLease {
  readonly generationId: string;
  readonly binding: Readonly<SdkNwmViewBinding>;
  /** Call at final delivery, after ranking/model preparation and before release. */
  assertCurrent(): void;
  execute(
    command: ReadCommand,
    authority: SdkNwmOperationAuthority,
  ): Promise<SdkNwmOperationResult>;
  release(): void;
}
export type SdkNwmViewAvailability =
  | { state: 'ready'; lease: SdkNwmViewLease; superset?: boolean }
  | {
      state: 'index-required';
      reason: 'absent' | 'source-set-changed' | 'recipe-changed';
      capture: SdkNwmScopeCapture;
    };

/** Explicit graph-index jobs and read leases. There is no timer, job queue,
 * native operation issuer, LLM loop or implicit build on the query path. */
export class SdkNwmGenerations {
  private readonly stopping = new AbortController();
  private readonly inFlight = new Set<Promise<unknown>>();
  private readonly leases = new Map<string, () => void>();
  private closing?: Promise<void>;
  constructor(private readonly options: SdkNwmGenerationOptions) {
    if (!options.leaseOwnerId || !options.projectId)
      throw new Error('sdk-nwm/generation-owner-required');
  }
  private accepting(): void {
    this.stopping.signal.throwIfAborted();
  }
  private own(record: SdkNwmGenerationRecord): void {
    if (record.payload.projectId !== this.options.projectId)
      throw new Error('sdk-nwm/generation-owner-mismatch');
  }
  private track<T>(operation: Promise<T>): Promise<T> {
    this.inFlight.add(operation);
    void operation.then(
      () => this.inFlight.delete(operation),
      () => this.inFlight.delete(operation),
    );
    return operation;
  }
  private async current(
    scope: NarrativeReadScope,
    authority?: SdkNwmOperationAuthority,
  ): Promise<void> {
    this.accepting();
    await authority?.revalidate();
    await scope.revalidate();
    scope.assertSourcesCurrent();
    authority?.signal.throwIfAborted();
    authority?.assertCurrent();
    this.accepting();
  }
  private scopeOwned(scope: NarrativeReadScope): void {
    if (scope.projectId !== this.options.projectId) throw new Error('sdk-nwm/scope-owner-mismatch');
  }

  /** Caller already holds an explicit native indexing action. The factory only
   * adapts that action to this exact binding; it must not mint a grant or run a
   * dummy model to obtain a root operation. Embedding admission remains required. */
  build(input: {
    operationId: string;
    scope: NarrativeReadScope;
    branchId: string;
    recipes: SdkNwmRecipes;
    operationAuthority(binding: SdkNwmViewBinding): SdkNwmOperationAuthority;
  }): Promise<SdkNwmGenerationRecord> {
    return this.track(this.buildCandidate(input));
  }

  private async buildCandidate(
    input: Parameters<SdkNwmGenerations['build']>[0],
  ): Promise<SdkNwmGenerationRecord> {
    this.accepting();
    this.scopeOwned(input.scope);
    const { capture, projection } = await prepareSdkNwmIndexView({
      db: this.options.db,
      scope: input.scope,
      branchId: input.branchId,
    });
    this.accepting();
    const existing = sdkNwmGenerationForOperation(
      this.options.db,
      capture.projectId,
      capture.workId,
      input.operationId,
    );
    const id = existing?.id ?? randomUUID();
    const payload = sdkNwmGenerationPayload({
      capture,
      recipes: input.recipes,
      generationId: id,
      projection,
    });
    const authority = input.operationAuthority(payload.binding);
    await this.current(input.scope, authority);
    const assertCurrent = () => {
      this.accepting();
      authority.signal.throwIfAborted();
      authority.assertCurrent();
      capture.assertCurrent();
    };
    let candidate = stageSdkNwmGeneration(this.options.db, {
      id,
      operationId: input.operationId,
      payload,
      now: Date.now(),
      assertCurrent,
    });
    if (candidate.state === 'active') {
      assertSdkNwmGenerationActive(this.options.db, candidate.id);
      return candidate;
    }
    if (candidate.state !== 'pending') throw new Error(`sdk-nwm/generation-${candidate.state}`);
    if (candidate.effect === 'building' || candidate.effect === 'unknown')
      throw new Error('sdk-nwm/recovery-required');
    if (candidate.effect !== 'none' && candidate.effect !== 'built')
      throw new Error('sdk-nwm/candidate-effect-not-buildable');
    if (candidate.effect === 'none') {
      assertSdkNwmCandidate(this.options.db, candidate);
      markSdkNwmGraphEffect(this.options.db, candidate.id, 'building', Date.now());
      try {
        const signal = AbortSignal.any([authority.signal, this.stopping.signal]);
        const operation = this.wrapAuthority(
          authority,
          input.scope,
          () => {
            capture.assertCurrent();
            assertSdkNwmCandidate(this.options.db, candidate);
          },
          signal,
        );
        const result = await this.options.runtime.execute(
          {
            method: 'build',
            binding: candidate.payload.binding,
            projection: candidate.payload.projection,
          },
          operation,
        );
        // The remote effect is a fact even if the request/source is now revoked.
        candidate = markSdkNwmGraphEffect(this.options.db, candidate.id, 'built', Date.now(), {
          graphName: result.graphName,
        });
        await this.current(input.scope, authority);
      } catch (error) {
        const knownNone = error instanceof SdkNwmRuntimeError && error.effect === 'none';
        markSdkNwmGraphEffect(
          this.options.db,
          candidate.id,
          candidate.effect === 'built' ? 'built' : knownNone ? 'none' : 'unknown',
          Date.now(),
          { error: error instanceof Error ? error.message : String(error) },
        );
        failSdkNwmGeneration(
          this.options.db,
          candidate.id,
          error instanceof Error ? error.message : String(error),
          Date.now(),
        );
        throw error;
      }
    }
    try {
      await this.current(input.scope, authority);
      if (!activateSdkNwmGeneration(this.options.db, candidate, Date.now(), assertCurrent))
        throw new Error('sdk-nwm/publication-cas-lost');
      capture.assertCurrent();
      authority.signal.throwIfAborted();
      authority.assertCurrent();
      return readSdkNwmGeneration(this.options.db, candidate.id)!;
    } catch (error) {
      failSdkNwmGeneration(
        this.options.db,
        candidate.id,
        error instanceof Error ? error.message : String(error),
        Date.now(),
      );
      if (readSdkNwmGeneration(this.options.db, candidate.id)?.state === 'active')
        retireSdkNwmGeneration(this.options.db, candidate.id, Date.now());
      throw error;
    }
  }

  /** Read-only availability check. A missing view is a product indexing state,
   * never permission to build a persistent graph from a query tool. */
  acquire(input: {
    scope: NarrativeReadScope;
    branchId: string;
    recipes: SdkNwmRecipes;
  }): Promise<SdkNwmViewAvailability> {
    return this.track(this.acquireView(input));
  }
  acquireCompatibleSuperset(input: {
    scope: NarrativeReadScope;
    branchId: string;
    recipes: SdkNwmRecipes;
  }): Promise<SdkNwmViewAvailability> {
    return this.track(this.acquireSupersetView(input));
  }
  private createLease(
    current: SdkNwmGenerationRecord,
    capture: SdkNwmScopeCapture,
    scope: NarrativeReadScope,
    superset = false,
  ): SdkNwmViewAvailability {
    const leaseId = randomUUID();
    acquireSdkNwmLease(
      this.options.db,
      current.id,
      leaseId,
      this.options.leaseOwnerId,
      Date.now(),
      () => {
        this.accepting();
        capture.assertCurrent();
      },
    );
    let released = false,
      releaseRequested = false,
      readers = 0;
    const leaseStop = new AbortController();
    const finishRelease = () => {
      if (released || !releaseRequested || readers) return;
      releaseSdkNwmLease(this.options.db, leaseId, this.options.leaseOwnerId);
      released = true;
      this.leases.delete(leaseId);
    };
    const release = () => {
      releaseRequested = true;
      leaseStop.abort(new Error('sdk-nwm/lease-released'));
      finishRelease();
    };
    const assertCurrent = () => {
      this.accepting();
      if (releaseRequested) throw new Error('sdk-nwm/lease-released');
      capture.assertCurrent();
      assertSdkNwmGenerationActive(this.options.db, current.id);
    };
    const lease: SdkNwmViewLease = {
      generationId: current.id,
      binding: Object.freeze({ ...current.payload.binding }),
      assertCurrent,
      release,
      execute: (command, authority) =>
        this.track(
          (async () => {
            assertCurrent();
            readers++;
            try {
              const signal = AbortSignal.any([
                authority.signal,
                this.stopping.signal,
                leaseStop.signal,
              ]);
              const operation = this.wrapAuthority(authority, scope, assertCurrent, signal);
              const result = await this.options.runtime.execute(
                { ...command, binding: current.payload.binding },
                operation,
              );
              await this.current(scope, authority);
              assertCurrent();
              return result;
            } finally {
              readers--;
              finishRelease();
            }
          })(),
        ),
    };
    this.leases.set(leaseId, release);
    return { state: 'ready', lease, ...(superset ? { superset: true } : {}) };
  }
  private async acquireSupersetView(
    input: Parameters<SdkNwmGenerations['acquire']>[0],
  ): Promise<SdkNwmViewAvailability> {
    this.accepting();
    this.scopeOwned(input.scope);
    const { capture } = await prepareSdkNwmIndexView({
      db: this.options.db,
      scope: input.scope,
      branchId: input.branchId,
    });
    this.accepting();
    if (input.scope.context.pov.kind === 'character')
      return { state: 'index-required', reason: 'absent', capture };
    const candidates = listSdkNwmGenerations(this.options.db, this.options.projectId)
      .filter(
        (record) =>
          record.state === 'active' &&
          record.effect === 'built' &&
          record.payload.branchId === input.branchId &&
          record.payload.workId === capture.workId &&
          record.payload.recipes.extraction === input.recipes.extraction &&
          record.payload.recipes.embedding === input.recipes.embedding,
      )
      .sort(
        (a, b) =>
          b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || b.id.localeCompare(a.id),
      );
    for (const candidate of candidates) {
      const basis = candidate.payload.basis as
        | { qualification?: { context?: unknown } }
        | undefined;
      if (!isCompatibleSupersetBasisContext(basis?.qualification?.context, input.scope.context))
        continue;
      const hasCurrentOverlap = candidate.payload.projection.chunks.some((chunk) => {
        const proof = input.scope.proofs.get(chunk.id);
        return (
          !!proof?.sourceRef &&
          sameSourceIdentity(chunk.source, proof.sourceRef) &&
          sameSourceRevision(chunk.source, proof.sourceRef) &&
          proof.charStart === chunk.span.start &&
          proof.charEnd === chunk.span.end
        );
      });
      if (!hasCurrentOverlap) continue;
      await this.current(input.scope);
      return this.createLease(candidate, capture, input.scope, true);
    }
    return { state: 'index-required', reason: 'absent', capture };
  }
  private async acquireView(
    input: Parameters<SdkNwmGenerations['acquire']>[0],
  ): Promise<SdkNwmViewAvailability> {
    this.accepting();
    this.scopeOwned(input.scope);
    const { capture } = await prepareSdkNwmIndexView({
      db: this.options.db,
      scope: input.scope,
      branchId: input.branchId,
    });
    this.accepting();
    const current = activeSdkNwmGeneration(this.options.db, capture);
    if (!current) return { state: 'index-required', reason: 'absent', capture };
    if (
      current.payload.recipes.extraction !== input.recipes.extraction ||
      current.payload.recipes.embedding !== input.recipes.embedding
    ) {
      return { state: 'index-required', reason: 'recipe-changed', capture };
    }
    if (current.payload.binding.sourceSetSha256 !== capture.sourceSetSha256) {
      return { state: 'index-required', reason: 'source-set-changed', capture };
    }
    await this.current(input.scope);
    return this.createLease(current, capture, input.scope, false);
  }

  private wrapAuthority(
    authority: SdkNwmOperationAuthority,
    scope: NarrativeReadScope,
    assertState: () => void,
    signal: AbortSignal,
  ): SdkNwmOperationAuthority {
    return {
      signal,
      callback: authority.callback,
      revalidate: async () => {
        await this.current(scope, authority);
        signal.throwIfAborted();
        assertState();
      },
      assertCurrent: () => {
        signal.throwIfAborted();
        scope.assertSourcesCurrent();
        authority.assertCurrent();
        assertState();
      },
    };
  }

  /** Only inspect an unknown attempt. A fresh current scope plus the original
   * exact payload is still required by build() before any publication CAS. */
  recover(
    id: string,
    authority: SdkNwmOperationAuthority,
  ): Promise<'absent' | 'incomplete' | 'built'> {
    return this.track(this.inspectEffect(id, authority));
  }
  private async inspectEffect(
    id: string,
    authority: SdkNwmOperationAuthority,
  ): Promise<'absent' | 'incomplete' | 'built'> {
    this.accepting();
    const record = readSdkNwmGeneration(this.options.db, id);
    if (!record) throw new Error('sdk-nwm/generation-not-found');
    this.own(record);
    const result = await this.options.runtime.execute(
      { method: 'inspect', binding: record.payload.binding },
      this.lifecycleAuthority(authority),
    );
    const inspection = inspectionSchema.parse(result.data);
    if (
      inspection.marker &&
      (canonicalJsonString(inspection.marker.binding as Json) !==
        canonicalJsonString(record.payload.binding as Json) ||
        inspection.marker.projectionHash !== record.payload.projectionSha256)
    )
      throw new Error('sdk-nwm/recovery-marker-mismatch');
    if (inspection.state === 'built' && (!inspection.marker || !inspection.marker.complete))
      throw new Error('sdk-nwm/recovery-completion-unproved');
    if (inspection.state === 'absent') {
      markSdkNwmGraphEffect(
        this.options.db,
        id,
        record.state === 'cleanup' ? 'dropped' : 'none',
        Date.now(),
        { graphName: result.graphName },
      );
      if (record.state === 'pending')
        failSdkNwmGeneration(
          this.options.db,
          id,
          'sdk-nwm/graph-absent-after-dispatch',
          Date.now(),
        );
      if (record.state === 'active') retireSdkNwmGeneration(this.options.db, id, Date.now());
    } else if (inspection.state === 'incomplete') {
      markSdkNwmGraphEffect(this.options.db, id, 'unknown', Date.now(), {
        graphName: result.graphName,
        error: 'sdk-nwm/incomplete-graph',
      });
      if (record.state === 'pending')
        failSdkNwmGeneration(this.options.db, id, 'sdk-nwm/incomplete-graph', Date.now());
      if (record.state === 'active') retireSdkNwmGeneration(this.options.db, id, Date.now());
    } else
      markSdkNwmGraphEffect(this.options.db, id, 'built', Date.now(), {
        graphName: result.graphName,
      });
    return inspection.state;
  }

  invalidate(sources: readonly SourceRefIdentity[]): string[] {
    return invalidateSdkNwmSources(this.options.db, sources, Date.now(), this.options.projectId);
  }
  retire(id: string): void {
    const record = readSdkNwmGeneration(this.options.db, id);
    if (!record) return;
    this.own(record);
    retireSdkNwmGeneration(this.options.db, id, Date.now());
  }
  status(): SdkNwmGenerationRecord[] {
    return listSdkNwmGenerations(this.options.db, this.options.projectId);
  }

  collect(id: string, authority: SdkNwmOperationAuthority): Promise<'retained' | 'dropped'> {
    return this.track(this.collectGeneration(id, authority));
  }
  private async collectGeneration(
    id: string,
    authority: SdkNwmOperationAuthority,
  ): Promise<'retained' | 'dropped'> {
    this.accepting();
    const record = readSdkNwmGeneration(this.options.db, id);
    if (!record) throw new Error('sdk-nwm/generation-not-found');
    this.own(record);
    // Persistent transition excludes new readers; existing readers retain leases.
    if (!claimSdkNwmCleanup(this.options.db, id, Date.now()))
      return record.effect === 'dropped' ? 'dropped' : 'retained';
    const state = await this.inspectEffect(id, authority);
    if (state === 'absent') return 'dropped';
    this.accepting();
    authority.signal.throwIfAborted();
    authority.assertCurrent();
    markSdkNwmGraphEffect(this.options.db, id, 'dropping', Date.now());
    try {
      await this.options.runtime.execute(
        { method: 'drop', binding: record.payload.binding },
        this.lifecycleAuthority(authority),
      );
      markSdkNwmGraphEffect(this.options.db, id, 'dropped', Date.now());
      return 'dropped';
    } catch (error) {
      markSdkNwmGraphEffect(this.options.db, id, 'unknown', Date.now(), {
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  private lifecycleAuthority(authority: SdkNwmOperationAuthority): SdkNwmOperationAuthority {
    const signal = AbortSignal.any([authority.signal, this.stopping.signal]);
    return {
      ...authority,
      signal,
      revalidate: async () => {
        await authority.revalidate();
        signal.throwIfAborted();
        authority.assertCurrent();
      },
      assertCurrent: () => {
        signal.throwIfAborted();
        authority.assertCurrent();
      },
    };
  }

  /** Close these transient read leases only. The owning App separately joins
   * the shared S1 runtime and its physical callbacks/process; no DB/service exit. */
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.stopping.abort(new Error('sdk-nwm/generation-owner-closing'));
    this.closing = (async () => {
      await Promise.allSettled([...this.inFlight]);
      for (const release of [...this.leases.values()]) release();
    })();
    return this.closing;
  }
}
