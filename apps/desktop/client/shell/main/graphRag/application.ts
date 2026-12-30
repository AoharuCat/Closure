import { randomUUID } from 'node:crypto';
import type {
  SdkNwmActiveGenerationSummary,
  SdkNwmCommand,
  SdkNwmOperationResult,
  SdkNwmProjectStatus,
  SdkNwmSettingsCommand,
  SdkNwmSettingsResult,
  SdkNwmSettingsStatus,
} from '@closure/shared-contracts';
import { sdkNwmSettingsCommandSchema } from '@closure/shared-contracts/server';
import type { VectorIntegrationOwner } from '../db/vectorIntegration';
import {
  assertNotShowcaseSandboxWrite,
  isShowcaseSandboxReadonlyError,
  isShowcaseSandboxTarget,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import type { SdkNwmGenerations } from './generation';
import {
  SdkNwmConfiguration,
  SdkNwmApplicationError,
} from '@closure/storage-engine/graphRag/configuration';
import type {
  EmbeddedSqliteGraphRuntime as SdkNwmRuntime,
  EmbeddedSqliteGraphRuntimeOptions as SdkNwmRuntimeOptions,
  SdkNwmOperationAuthority,
} from '@closure/storage-engine/graphRag/embeddedSqliteRuntime';

type Runtime = Pick<SdkNwmRuntime, 'start' | 'execute' | 'close' | 'status'> &
  Partial<Pick<SdkNwmRuntime, 'pruneGraphs'>>;

export interface SdkNwmProject {
  readonly projectId: string;
  readonly generations: SdkNwmGenerations;
  readonly embedding: Readonly<{
    provider: VectorIntegrationOwner['provider'];
    selectionRevision: string;
    recipeId: string;
    modelName: string;
    dimension: number;
  }>;
  readonly signal: AbortSignal;
  assertCurrent(): void;
}

export interface SdkNwmApplicationOptions {
  configuration: SdkNwmConfiguration;
  graphsDbPath: string;
  publishedEmbeddingOwner(): VectorIntegrationOwner | undefined;
  assertProject(projectId: string): void;
  createRuntime(options: SdkNwmRuntimeOptions): Runtime;
  createGenerations(input: {
    projectId: string;
    leaseOwnerId: string;
    runtime: Pick<SdkNwmRuntime, 'execute'> & Partial<Pick<SdkNwmRuntime, 'pruneGraphs'>>;
  }): SdkNwmGenerations;
  readActiveGeneration?: (projectId: string) => SdkNwmActiveGenerationSummary | null;
  onProjectReady?: (projectId: string) => void;
  onStatusError(): void;
}

interface ProjectOwner {
  project: SdkNwmProject;
  runtime: Runtime;
  embeddingOwner: VectorIntegrationOwner;
  stopping: AbortController;
  phase: SdkNwmProjectStatus['phase'];
  errorCode: SdkNwmProjectStatus['errorCode'];
  connected: boolean;
  explicitlyStopped: boolean;
  work: Set<Promise<unknown>>;
  retirement?: Promise<void>;
}

/** App owns embedded graph runtime and manager lifetimes, not native grants, model
 * operations or budgets. Only trusted Main callers receive withProject(). */
export class SdkNwmApplication {
  private readonly projects = new Map<string, ProjectOwner>();
  private readonly listeners = new Set<(status: SdkNwmSettingsStatus) => void>();
  private control: Promise<void> = Promise.resolve();
  private closing = false;
  private shutdown?: Promise<void>;

  constructor(private readonly options: SdkNwmApplicationOptions) {}

  read(): SdkNwmSettingsStatus {
    return {
      ...this.options.configuration.view(),
      closing: this.closing,
      projects: [...this.projects.values()].map((owner) => this.projectStatus(owner)),
    };
  }

  subscribe(listener: (status: SdkNwmSettingsStatus) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private publish(): void {
    if (!this.listeners.size) return;
    try {
      const status = this.read();
      for (const listener of this.listeners) listener(status);
    } catch {
      this.options.onStatusError();
    }
  }

  private projectStatus(owner: ProjectOwner): SdkNwmProjectStatus {
    const runtime = owner.runtime.status;
    let phase = owner.phase;
    let errorCode = owner.errorCode;
    if (phase === 'ready') {
      if (runtime.state === 'failed') {
        phase = 'failed';
        errorCode = 'runtime-failed';
      } else {
        try {
          owner.project.assertCurrent();
        } catch (error) {
          phase = 'failed';
          errorCode = error instanceof SdkNwmApplicationError ? error.code : 'embedding-changed';
        }
      }
    }
    const { modelName, recipeId, dimension, selectionRevision } = owner.project.embedding;
    let activeGeneration: SdkNwmActiveGenerationSummary | null | undefined;
    try {
      activeGeneration = this.options.readActiveGeneration?.(owner.project.projectId) ?? null;
    } catch {
      activeGeneration = null;
    }
    return {
      projectId: owner.project.projectId,
      phase,
      errorCode,
      ...('sdkVersion' in runtime ? { sdkVersion: runtime.sdkVersion } : {}),
      connection: owner.connected ? 'operation-succeeded' : 'not-checked',
      index: activeGeneration ? 'indexed' : 'scope-required',
      embedding: { modelName, recipeId, dimension, selectionRevision },
      ...(activeGeneration !== undefined ? { activeGeneration } : {}),
    };
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.control.then(work);
    this.control = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  private accepting(): void {
    if (this.closing) throw new SdkNwmApplicationError('closing');
  }

  private notifyProjectReady(projectId: string): void {
    try {
      this.options.onProjectReady?.(projectId);
    } catch (err) {
      void err;
    }
  }

  async ensureProjectReady(projectId: string): Promise<void> {
    if (this.closing || isShowcaseSandboxTarget({ projectId })) return;
    try {
      await this.serial(async () => {
        if (this.closing || !this.options.configuration.read().enabled) return;
        const existing = this.projects.get(projectId);
        if (existing?.explicitlyStopped) return;
        if (existing?.phase === 'ready' && existing.runtime.status.state === 'ready') {
          try {
            existing.project.assertCurrent();
            this.notifyProjectReady(projectId);
            return;
          } catch {
            await this.retire(existing, false);
          }
        }
        await this.startProject(projectId, true);
        this.notifyProjectReady(projectId);
      });
    } catch (err) {
      void err;
    }
  }

  /** Settings/startup never call an embedding model or issue a native action. */
  async command(
    raw: SdkNwmSettingsCommand,
    assertCallerCurrent: () => void,
  ): Promise<SdkNwmSettingsResult> {
    const parsed = sdkNwmSettingsCommandSchema.safeParse(raw);
    if (!parsed.success) return { ok: false, errorCode: 'invalid-input' };
    if (
      'projectId' in parsed.data &&
      isShowcaseSandboxTarget({ projectId: parsed.data.projectId })
    ) {
      return { ok: false, errorCode: 'disabled' };
    }
    try {
      await this.serial(async () => {
        this.accepting();
        assertCallerCurrent();
        const command = parsed.data;
        if (command.action === 'set-enabled') {
          const prepared = this.options.configuration.prepare(command);
          await this.retireAll(false);
          this.accepting();
          assertCallerCurrent();
          prepared.commit();
          this.publish();
          return;
        }
        assertNotShowcaseSandboxWrite({ projectId: command.projectId });
        this.options.assertProject(command.projectId);
        const old = this.projects.get(command.projectId);
        if (command.action === 'stop') {
          if (old) {
            await this.retire(old, true);
          }
          this.publish();
          return;
        }
        if (command.action === 'retry' && old) {
          await this.retire(old, false);
        }
        this.accepting();
        assertCallerCurrent();
        await this.startProject(command.projectId, true);
        assertCallerCurrent();
      });
      return { ok: true, status: this.read() };
    } catch (error) {
      return {
        ok: false,
        errorCode:
          error instanceof SdkNwmApplicationError
            ? error.code
            : isShowcaseSandboxReadonlyError(error)
              ? 'disabled'
              : 'operation-failed',
      };
    }
  }

  /** Native consumer holds this callback until lease/model work and final
   * qualification finish. No runtime/DB escapes to the renderer. */
  async withProject<T>(
    projectId: string,
    work: (project: SdkNwmProject) => Promise<T>,
  ): Promise<T> {
    assertNotShowcaseSandboxWrite({ projectId });
    const owner = await this.serial(() => this.startProject(projectId, false));
    owner.project.assertCurrent();
    const operation = Promise.resolve().then(() => {
      owner.project.assertCurrent();
      return work(owner.project);
    });
    owner.work.add(operation);
    try {
      const result = await operation;
      owner.project.assertCurrent();
      return result;
    } finally {
      owner.work.delete(operation);
    }
  }

  private async startProject(projectId: string, explicit: boolean): Promise<ProjectOwner> {
    this.accepting();
    assertNotShowcaseSandboxWrite({ projectId });
    this.options.assertProject(projectId);
    const configuration = this.options.configuration.read();
    if (!configuration.enabled) throw new SdkNwmApplicationError('disabled');

    const previous = this.projects.get(projectId);
    if (previous?.phase === 'stopped' && previous.explicitlyStopped && !explicit)
      throw new SdkNwmApplicationError('runtime-not-started');
    if (previous && previous.phase !== 'stopped') {
      if (previous.phase === 'failed' || previous.runtime.status.state === 'failed')
        throw new SdkNwmApplicationError('runtime-failed');
      const liveOwner = this.options.publishedEmbeddingOwner();
      if (
        !previous.explicitlyStopped &&
        liveOwner &&
        (previous.embeddingOwner !== liveOwner || previous.stopping.signal.aborted)
      ) {
        await this.retire(previous, false);
      } else {
        previous.project.assertCurrent();
        return previous;
      }
    }

    const embeddingOwner = this.options.publishedEmbeddingOwner();
    if (!embeddingOwner) throw new SdkNwmApplicationError('embedding-unavailable');
    try {
      embeddingOwner.assertCurrent();
    } catch {
      throw new SdkNwmApplicationError('embedding-unavailable');
    }

    const provider = embeddingOwner.provider;
    const descriptor = provider.descriptor;
    const embedding = Object.freeze({
      provider,
      selectionRevision: embeddingOwner.selectionRevision,
      recipeId: descriptor.recipeId,
      dimension: descriptor.dimension,
      modelName: descriptor.model,
    });

    const stopping = new AbortController();
    const assertCurrent = () => {
      this.accepting();
      stopping.signal.throwIfAborted();
      this.options.assertProject(projectId);
      if (
        this.projects.get(projectId) !== owner ||
        this.options.configuration.read().revision !== configuration.revision
      )
        throw new SdkNwmApplicationError('configuration-changed');
      if (
        this.options.publishedEmbeddingOwner() !== embeddingOwner ||
        embeddingOwner.provider !== provider ||
        embeddingOwner.selectionRevision !== embedding.selectionRevision ||
        provider.descriptor.recipeId !== embedding.recipeId
      )
        throw new SdkNwmApplicationError('embedding-changed');
      try {
        embeddingOwner.assertCurrent();
      } catch {
        throw new SdkNwmApplicationError('embedding-changed');
      }
    };

    const runtime = this.options.createRuntime({
      dbPath: this.options.graphsDbPath,
      config: {
        ownerId: projectId,
        embedding: {
          modelName: embedding.modelName,
          recipeId: embedding.recipeId,
          dimension: embedding.dimension,
        },
      },
    });

    const execute = async (
      command: SdkNwmCommand,
      authority: SdkNwmOperationAuthority,
    ): Promise<SdkNwmOperationResult> => {
      assertCurrent();
      const signal = AbortSignal.any([authority.signal, stopping.signal]);
      const result = await runtime.execute(command, {
        signal,
        async revalidate() {
          await authority.revalidate();
          assertCurrent();
        },
        assertCurrent() {
          authority.assertCurrent();
          assertCurrent();
        },
        async callback(request, context) {
          assertCurrent();
          const res = await authority.callback(request, context);
          assertCurrent();
          return res;
        },
      });
      assertCurrent();
      const wasConnected = owner.connected;
      owner.connected = true;
      if (!wasConnected || command.method === 'build' || command.method === 'drop') this.publish();
      return result;
    };

    const generations = this.options.createGenerations({
      projectId,
      leaseOwnerId: randomUUID(),
      runtime: {
        execute,
        ...(runtime.pruneGraphs ? { pruneGraphs: (names) => runtime.pruneGraphs!(names) } : {}),
      },
    });

    const owner: ProjectOwner = {
      project: Object.freeze({
        projectId,
        generations,
        embedding,
        signal: stopping.signal,
        assertCurrent,
      }),
      runtime,
      embeddingOwner,
      stopping,
      phase: 'starting',
      errorCode: null,
      connected: false,
      explicitlyStopped: false,
      work: new Set(),
    };
    this.projects.set(projectId, owner);
    this.publish();

    try {
      await runtime.start();
      assertCurrent();
      owner.phase = 'ready';
      this.publish();
      return owner;
    } catch {
      if (!owner.retirement) {
        owner.phase = 'failed';
        owner.errorCode = 'runtime-start-failed';
        this.publish();
      }
      throw new SdkNwmApplicationError('runtime-start-failed');
    }
  }

  /** Called on the existing embedding settings publication, including unload.
   * Retires only our runtimes/managers; the model remains its original owner's. */
  embeddingChanged(): Promise<void> {
    const current = this.options.publishedEmbeddingOwner();
    const changed = [...this.projects.values()].filter(
      (owner) =>
        owner.phase !== 'stopped' &&
        (!current ||
          owner.embeddingOwner !== current ||
          current.provider !== owner.project.embedding.provider ||
          current.selectionRevision !== owner.project.embedding.selectionRevision ||
          current.provider.descriptor.recipeId !== owner.project.embedding.recipeId),
    );
    for (const owner of changed) {
      owner.stopping.abort(new SdkNwmApplicationError('embedding-changed'));
    }
    return this.serial(async () => {
      const results = await Promise.allSettled(
        changed.map((owner) => this.retire(owner, owner.explicitlyStopped)),
      );
      if (results.some((result) => result.status === 'rejected')) {
        throw new SdkNwmApplicationError('shutdown-failed');
      }
      this.publish();
    });
  }

  private retire(owner: ProjectOwner, explicitlyStopped = false): Promise<void> {
    if (explicitlyStopped) owner.explicitlyStopped = true;
    if (owner.retirement) return owner.retirement;
    owner.stopping.abort(new SdkNwmApplicationError('closing'));
    owner.phase = 'stopping';
    this.publish();
    owner.retirement = (async () => {
      const ok = () => false,
        fail = () => true;
      const gFailed = await owner.project.generations.close().then(ok, fail);
      const rFailed = await owner.runtime.close().then(ok, fail);
      await Promise.allSettled([...owner.work]);
      if (gFailed || rFailed) {
        owner.phase = 'failed';
        owner.errorCode = 'shutdown-failed';
        this.publish();
        throw new SdkNwmApplicationError('shutdown-failed');
      }
      owner.phase = 'stopped';
      owner.errorCode = null;
      this.publish();
    })();
    return owner.retirement;
  }

  private async retireAll(explicitlyStopped = false): Promise<void> {
    const results = await Promise.allSettled(
      [...this.projects.values()].map((owner) => this.retire(owner, explicitlyStopped)),
    );
    if (results.some((result) => result.status === 'rejected')) {
      throw new SdkNwmApplicationError('shutdown-failed');
    }
  }

  stopAdmission(): void {
    this.closing = true;
    for (const owner of this.projects.values())
      owner.stopping.abort(new SdkNwmApplicationError('closing'));
  }
  close(): Promise<void> {
    if (this.shutdown) return this.shutdown;
    this.stopAdmission();
    const retirement = this.retireAll(false);
    this.shutdown = (async () => {
      try {
        await retirement;
      } finally {
        await this.control;
      }
    })();
    return this.shutdown;
  }
}
