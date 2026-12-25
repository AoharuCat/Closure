import { randomUUID } from 'node:crypto';
import type { LocalResources } from '@closure/shell-core/core/localResources';
import {
  createSharedFlight,
  type SharedFlight,
} from '@closure/shell-core/research/searchBoostFlight';
import {
  LocalRerankCleanupError,
  waitForRerank as waitFor,
  type LocalRerankBackend,
  type LocalRerankSession,
  type RerankIdentity,
} from '@closure/shell-core/model/localReranker/types';

/** Main-side adapter over Task9's worker backend and existing shared physical resource lanes. */
export class LocalRerankerProvider {
  private readonly id = randomUUID();
  private session?: LocalRerankSession;
  private pendingSession?: LocalRerankSession;
  private disposalFailure?: { error: unknown };
  private loading?: SharedFlight<LocalRerankSession>;
  private sequence = 0;
  private accepting = true;
  private readonly lifetime = new AbortController();
  private readonly physical = new Set<Promise<unknown>>();
  private readonly orphanedSessions = new Set<LocalRerankSession>();
  private readonly sessionScores = new WeakMap<LocalRerankSession, Set<Promise<unknown>>>();
  private retirement?: Promise<void>;
  constructor(
    private readonly backend: LocalRerankBackend,
    private readonly resources: LocalResources,
    readonly selectionRevision: string,
  ) {}
  private track<T>(promise: Promise<T>): Promise<T> {
    this.physical.add(promise);
    void promise.then(
      () => this.physical.delete(promise),
      () => this.physical.delete(promise),
    );
    return promise;
  }
  private trackSessionOperation<T>(session: LocalRerankSession, promise: Promise<T>): Promise<T> {
    let active = this.sessionScores.get(session);
    if (!active) {
      active = new Set();
      this.sessionScores.set(session, active);
    }
    active.add(promise);
    void promise.then(
      () => active!.delete(promise),
      () => active!.delete(promise),
    );
    return promise;
  }
  private scheduleAbortedSessionDispose(session: LocalRerankSession): void {
    const others = [...(this.sessionScores.get(session) ?? [])];
    void this.track(
      (async () => {
        if (others.length) await Promise.allSettled(others);
        if (this.retirement || this.lifetime.signal.aborted) return;
        try {
          await this.resources.runPhysical(
            {
              requestId: `${this.id}:abort-dispose:${++this.sequence}`,
              resource: 'load',
              priority: 'foreground',
            },
            async () => {
              if (this.retirement || this.lifetime.signal.aborted) return;
              await session.dispose();
              this.orphanedSessions.delete(session);
              if (this.pendingSession === session) this.pendingSession = undefined;
            },
          );
        } catch (cleanupErr) {
          if (cleanupErr instanceof LocalRerankCleanupError) {
            this.accepting = false;
            this.disposalFailure = { error: cleanupErr };
          }
        }
      })(),
    );
  }
  private assertCurrent(context: RerankIdentity): void {
    if (!this.accepting || context.selectionRevision !== this.selectionRevision)
      throw new Error('Reranker selection changed');
    context.signal?.throwIfAborted();
  }
  async prepare(context: RerankIdentity): Promise<LocalRerankSession> {
    this.assertCurrent(context);
    const signal = AbortSignal.any([
      this.lifetime.signal,
      ...(context.signal ? [context.signal] : []),
    ]);
    if (this.session) return this.session;
    if (!this.loading) {
      const flight = createSharedFlight<LocalRerankSession>((controller) => {
        let physicalLoad: Promise<LocalRerankSession> | undefined;
        const sharedSignal = AbortSignal.any([this.lifetime.signal, controller.signal]);
        return Promise.resolve()
          .then(() =>
            this.resources.runPhysical(
              {
                requestId: `${this.id}:load:${++this.sequence}`,
                resource: 'load',
                priority: context.priority,
                signal: sharedSignal,
              },
              (ownedSignal) =>
                (physicalLoad = this.track(
                  (async () => {
                    ownedSignal.throwIfAborted();
                    let session: LocalRerankSession;
                    try {
                      session = await this.backend.load(ownedSignal);
                    } catch (error) {
                      if (this.lifetime.signal.aborted || !ownedSignal.aborted) {
                        this.accepting = false;
                      }
                      if (error instanceof LocalRerankCleanupError)
                        this.disposalFailure = { error };
                      throw error;
                    }
                    // Retain the physical handle before testing an abandoned load.
                    this.pendingSession = session;
                    if (ownedSignal.aborted) {
                      try {
                        await session.dispose(ownedSignal);
                        this.pendingSession = undefined;
                      } catch (error) {
                        this.accepting = false;
                        this.disposalFailure = { error };
                        throw error;
                      }
                      ownedSignal.throwIfAborted();
                    }
                    this.session = session;
                    this.pendingSession = undefined;
                    return session;
                  })(),
                )),
            ),
          )
          .catch(async (error) => {
            // Logical admission cancellation cannot end physical single-flight ownership.
            await physicalLoad?.catch(() => {});
            throw error;
          })
          .finally(() => {
            if (this.loading === flight) this.loading = undefined;
          });
      });
      this.loading = flight;
    }
    const ticket = this.loading.join();
    try {
      const session = await waitFor(ticket.promise, signal);
      signal.throwIfAborted();
      this.assertCurrent(context);
      return session;
    } finally {
      ticket.release();
    }
  }
  async score(
    context: RerankIdentity,
    query: string,
    documents: readonly string[],
    onDispatch?: () => void,
    onReturned?: (count: number) => void,
  ): Promise<number[]> {
    this.assertCurrent(context);
    const session = await this.prepare(context);
    const signal = AbortSignal.any([
      this.lifetime.signal,
      ...(context.signal ? [context.signal] : []),
    ]);
    let physicalScore: Promise<number[]> | undefined;
    let abortedOnSession = false;
    const work = this.resources.runPhysical(
      {
        requestId: `${this.id}:${context.requestId}:${++this.sequence}`,
        resource: 'execute',
        priority: context.priority,
        signal,
      },
      (ownedSignal) =>
        (physicalScore = this.track(
          this.trackSessionOperation(
            session,
            (async () => {
              this.assertCurrent(context);
              ownedSignal.throwIfAborted();
              try {
                const scores = await session.score(query, documents, ownedSignal, {
                  onDispatch,
                  onReturned,
                });
                ownedSignal.throwIfAborted();
                this.assertCurrent(context);
                return scores;
              } catch (error) {
                if (error instanceof LocalRerankCleanupError) {
                  this.accepting = false;
                  this.disposalFailure = { error };
                } else if (this.lifetime.signal.aborted) {
                  this.accepting = false;
                } else if (ownedSignal.aborted && !this.retirement && this.session === session) {
                  // Detach invalidated session without blocking execute lane; dispose waits for peers on load lane.
                  this.session = undefined;
                  this.orphanedSessions.add(session);
                  this.pendingSession ??= session;
                  abortedOnSession = true;
                }
                throw error;
              }
            })(),
          ),
        )),
    );
    try {
      return await waitFor(work, signal);
    } catch (error) {
      await physicalScore?.catch(() => {});
      if (abortedOnSession && !this.retirement) this.scheduleAbortedSessionDispose(session);
      throw error;
    }
  }
  async withSession<T>(
    context: RerankIdentity,
    work: (session: LocalRerankSession, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const session = await this.prepare(context);
    const signal = AbortSignal.any([
      this.lifetime.signal,
      ...(context.signal ? [context.signal] : []),
    ]);
    return waitFor(
      this.resources.runPhysical(
        {
          requestId: `${this.id}:prepare:${++this.sequence}`,
          resource: 'execute',
          priority: context.priority,
          signal,
        },
        (ownedSignal) =>
          this.track(
            this.trackSessionOperation(
              session,
              (async () => {
                this.assertCurrent(context);
                const result = await work(session, ownedSignal);
                ownedSignal.throwIfAborted();
                this.assertCurrent(context);
                return result;
              })(),
            ),
          ),
      ),
      signal,
    );
  }
  unload(): Promise<void> {
    return (this.retirement ??= this.retire());
  }
  private async retire(): Promise<void> {
    this.accepting = false;
    this.lifetime.abort(new Error('Reranker unloaded'));
    while (this.physical.size) await Promise.allSettled([...this.physical]);
    const sessions = new Set<LocalRerankSession>(
      [this.session, this.pendingSession, ...this.orphanedSessions].filter(
        (s): s is LocalRerankSession => Boolean(s),
      ),
    );
    for (const session of sessions) {
      await this.resources.runPhysical(
        {
          requestId: `${this.id}:dispose:${++this.sequence}`,
          resource: 'load',
          priority: 'foreground',
        },
        () => session.dispose(),
      );
    }
    this.session = undefined;
    this.pendingSession = undefined;
    this.orphanedSessions.clear();
    if (this.disposalFailure) throw this.disposalFailure.error;
  }
}
