import path from 'node:path';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { assertWithinProject, normalizeProjectKey } from '@closure/shell-core/core/pathGuard';
import { registerMediaToolHandlers } from './media/mediaToolHandlers';
import type { MediaObservation } from '@closure/shared-contracts/contracts/media-evidence';
import type {
  BrowserObservationResult,
  BrowserOwner,
} from '@closure/shared-contracts/contracts/browser-research';
import type {
  BrowserResearchControlRequest,
  BrowserResearchUiSession,
} from '@closure/shared-contracts/contracts/browser-research-ui';
import type {
  ToolHandler,
  ToolHandlerContext,
  ToolExecuteResponse,
} from '../ipc/toolHandlers/types';
import { captureToolImages } from '../ipc/toolImageReferences';
import { effectApplied } from '../ipc/toolHandlers/effectEvidence';
import {
  recordResearchImageObservation,
  submitResearchMediaCandidate,
} from './researchMediaAnalysis';
import type { captureResearchToolParentForProject as CaptureResearchToolParentFn } from '../runtime/piDurable/dialogueHostRegistry';
import { captureResearchToolParentForProject as captureResearchToolParentViaPort } from '@closure/shell-core/core/nativeDialoguePorts';
const captureResearchToolParentForProject = ((
  ...args: Parameters<typeof CaptureResearchToolParentFn>
) => captureResearchToolParentViaPort(...args)) as typeof CaptureResearchToolParentFn;
import { BrowserResearchRuntime } from '@closure/media-research/research/browser/runtime';
import { registerBrowserToolHandlers } from './browser/toolHandlers';
import { readBrowserArtifact, RegisteredBrowserSnapshotRegistry } from './browserSnapshotRegistry';

export type ResearchToolParent = Awaited<ReturnType<typeof captureResearchToolParentForProject>>;
export class BrowserResearchHost {
  private readonly parents = new WeakMap<ToolHandlerContext, ResearchToolParent>();
  private readonly sessions = new Map<
    string,
    { owner: BrowserOwner; signal: AbortSignal; snapshot?: BrowserObservationResult['snapshot'] }
  >();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly handoffs = new Map<
    string,
    { resolve(result: BrowserObservationResult): void; reject(error: unknown): void }
  >();
  private readonly lifetime = new AbortController();
  private closing = false;
  constructor(
    readonly runtime = new BrowserResearchRuntime({
      // The material domain imports the tool aggregate; construct its sink only after module initialization.
      registerSnapshot: (input, signal) =>
        new RegisteredBrowserSnapshotRegistry().registerSnapshot(input, signal),
      failSnapshot: (input, registered, error) =>
        new RegisteredBrowserSnapshotRegistry().failSnapshot(input, registered, error),
    }),
    private readonly captureParent = captureResearchToolParentForProject,
  ) {}

  async capture(context: ToolHandlerContext): Promise<ResearchToolParent> {
    if (this.closing) throw new Error('browser-host-closing');
    const parent = await this.captureParent(context);
    parent.assertCurrent();
    parent.signal.throwIfAborted();
    context.abort.throwIfAborted();
    if (normalizeProjectKey(parent.projectPath) !== normalizeProjectKey(context.projectDir))
      throw new Error('browser-parent-project-mismatch');
    const scoped = { ...parent, signal: AbortSignal.any([parent.signal, this.lifetime.signal]) };
    this.parents.set(context, scoped);
    return scoped;
  }
  register(handlers: Map<string, ToolHandler>): void {
    const tools = new Map<string, ToolHandler>();
    registerBrowserToolHandlers(tools, {
      runtime: this.runtime,
      resolveOwner: async (context) => {
        const parent = await this.capture(context);
        return {
          projectId: parent.projectId,
          projectDir: parent.projectPath,
          parentId: parent.parentId,
        };
      },
      parentSignal: (context) => {
        const parent = this.parents.get(context);
        if (!parent) throw new Error('browser-parent-not-captured');
        return parent.signal;
      },
      packageObservation: (context, observation, response) =>
        this.packageObservation(context, observation, response),
    });
    registerMediaToolHandlers(
      (id, handler) => {
        if (tools.has(id)) throw new Error('research-tool-already-registered: ' + id);
        tools.set(id, async (context) => {
          await this.capture(context);
          return handler(context);
        });
      },
      (context) => {
        const parent = this.parents.get(context);
        if (!parent) throw new Error('media-parent-not-captured');
        return {
          ...parent,
          packageObservation: (observation, current) =>
            this.packageMediaObservation(observation, current),
        };
      },
    );
    tools.set('research_media_candidate', async (context) =>
      submitResearchMediaCandidate(context, await this.capture(context)),
    );
    for (const [id, handler] of tools) {
      if (handlers.has(id)) throw new Error('browser-tool-already-registered: ' + id);
      handlers.set(id, (context) => {
        const operation = handler(context);
        this.pending.add(operation);
        void operation.finally(() => this.pending.delete(operation)).catch(() => undefined);
        return operation;
      });
    }
  }
  private async packageObservation(
    context: ToolHandlerContext,
    observation: BrowserObservationResult,
    response: ToolExecuteResponse,
  ) {
    const parent = this.parents.get(context);
    if (!parent) throw new Error('browser-parent-not-captured');
    const owner = {
      projectId: parent.projectId,
      projectDir: parent.projectPath,
      parentId: parent.parentId,
    };
    this.sessions.set(observation.session.sessionId, {
      owner,
      signal: parent.signal,
      snapshot: observation.snapshot,
    });
    if (observation.session.state === 'waiting_user') {
      // Like ask_author, the original native ToolTask stays pending until trusted UI answers or its parent stops.
      observation = await this.waitForUserReturn(context, parent, observation.session.sessionId);
      response = {
        ...response,
        metadata: {
          ...response.metadata,
          browser: observation.session,
          webSnapshot: observation.snapshot,
        },
      };
    }
    const images = await Promise.all(
      observation.snapshot.screenshots.map(async (shot) => ({
        bytes: await readBrowserArtifact(context.projectDir, shot),
        mimeType: shot.mimeType,
      })),
    );
    parent.assertCurrent();
    parent.signal.throwIfAborted();
    context.abort.throwIfAborted();
    const modelImages = captureToolImages(context, images);
    const observationReceipt = await recordResearchImageObservation(
      context,
      parent,
      {
        kind: 'web',
        materialId: observation.snapshot.materialId,
        revisionId: observation.snapshot.revisionId,
        observationId: observation.snapshot.observationId,
      },
      modelImages,
    );
    return {
      ...response,
      output: JSON.stringify({ ...observation, ...observationReceipt }),
      metadata: { ...response.metadata, ...observationReceipt },
      modelImages,
      ...effectApplied('browser-research:registered-snapshot'),
    };
  }
  private waitForUserReturn(
    context: ToolHandlerContext,
    parent: ResearchToolParent,
    sessionId: string,
  ): Promise<BrowserObservationResult> {
    if (this.handoffs.has(sessionId)) throw new Error('browser-user-wait-already-pending');
    const signal = AbortSignal.any([parent.signal, context.abort]);
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const finish = (result?: BrowserObservationResult, error?: unknown) => {
        signal.removeEventListener('abort', cancelled);
        this.handoffs.delete(sessionId);
        if (result) resolve(result);
        else reject(error);
      };
      const cancelled = () => finish(undefined, signal.reason);
      this.handoffs.set(sessionId, {
        resolve: (result) => finish(result),
        reject: (error) => finish(undefined, error),
      });
      signal.addEventListener('abort', cancelled, { once: true });
      if (signal.aborted) cancelled();
    });
  }
  private async packageMediaObservation(
    observation: MediaObservation,
    context: ToolHandlerContext,
  ): Promise<ToolExecuteResponse> {
    const parent = this.parents.get(context);
    if (!parent) throw new Error('media-parent-not-captured');
    const artifacts = observation.overview
      ? [{ path: observation.overview.imagePath, hash: observation.overview.imageHash }]
      : observation.frames.map((frame) => ({ path: frame.imagePath, hash: frame.imageHash }));
    if (!artifacts.length) throw new Error('media-observation-has-no-images');
    const images = await Promise.all(
      artifacts.map(async (artifact) => {
        const file = path.resolve(context.projectDir, artifact.path);
        assertWithinProject(context.projectDir, file);
        const bytes = await readFile(file);
        if ('sha256:' + createHash('sha256').update(bytes).digest('hex') !== artifact.hash)
          throw new Error('media-image-changed');
        return { bytes, mimeType: 'image/png' };
      }),
    );
    parent.assertCurrent();
    parent.signal.throwIfAborted();
    context.abort.throwIfAborted();
    const researchRange =
      !observation.overview && observation.frames.length
        ? {
            kind: 'media-frames' as const,
            materialId: observation.source.materialId,
            revisionId: observation.source.revisionId,
            frameIds: observation.frames.map((frame) => frame.frameId),
            observationPath: path.posix.join(
              path.posix.dirname(observation.frames[0].imagePath),
              'observation.json',
            ),
            observationHash: '',
          }
        : undefined;
    if (researchRange) {
      const file = path.resolve(context.projectDir, researchRange.observationPath);
      assertWithinProject(context.projectDir, file);
      const raw = await readFile(file);
      const persisted = JSON.parse(raw.toString('utf8'));
      if (
        JSON.stringify(persisted.frames) !== JSON.stringify(observation.frames) ||
        JSON.stringify(persisted.source) !== JSON.stringify(observation.source)
      )
        throw new Error('media-observation-artifact-mismatch');
      researchRange.observationHash = 'sha256:' + createHash('sha256').update(raw).digest('hex');
    }
    parent.assertCurrent();
    parent.signal.throwIfAborted();
    context.abort.throwIfAborted();
    const modelImages = captureToolImages(context, images);
    const observationReceipt = researchRange
      ? await recordResearchImageObservation(
          context,
          parent,
          { kind: 'video', materialId: observation.source.materialId, range: researchRange },
          modelImages,
        )
      : undefined;
    const analysis = { ...(researchRange ? { researchRange } : {}), ...observationReceipt };
    return {
      title: 'media_observe',
      output: JSON.stringify({ ...observation, ...analysis }),
      metadata: { mediaObservation: observation, ...analysis },
      modelImages,
      ...effectApplied('media-research:managed-frames'),
    };
  }
  list(projectPath: string): BrowserResearchUiSession[] {
    const result: BrowserResearchUiSession[] = [];
    for (const [id, entry] of this.sessions) {
      if (normalizeProjectKey(entry.owner.projectDir) !== normalizeProjectKey(projectPath))
        continue;
      const session = this.runtime.list(entry.owner).find((session) => session.sessionId === id);
      if (session)
        result.push({ session, ...(entry.snapshot ? { snapshot: entry.snapshot } : {}) });
    }
    return result;
  }
  async control(
    input: BrowserResearchControlRequest,
    assertCurrent: () => void,
  ): Promise<BrowserResearchUiSession> {
    assertCurrent();
    const entry = this.sessions.get(input.sessionId);
    if (
      !entry ||
      normalizeProjectKey(entry.owner.projectDir) !== normalizeProjectKey(input.projectPath)
    )
      throw new Error('browser-ui-session-unavailable');
    if (input.command === 'close') {
      try {
        const session = await this.runtime.close(entry.owner, input.sessionId);
        assertCurrent();
        return { session, snapshot: entry.snapshot };
      } finally {
        this.handoffs.get(input.sessionId)?.reject(new Error('browser-user-closed'));
      }
    }
    entry.signal.throwIfAborted();
    const assertTrustedUi = () => {
      assertCurrent();
      entry.signal.throwIfAborted();
    };
    if (input.command === 'takeover') {
      const session = await this.runtime.takeover(entry.owner, input.sessionId, assertTrustedUi);
      assertTrustedUi();
      return { session, snapshot: entry.snapshot };
    }
    const observation = await this.runtime.resume(
      entry.owner,
      input.sessionId,
      assertTrustedUi,
      entry.signal,
    );
    assertTrustedUi();
    entry.snapshot = observation.snapshot;
    if (observation.session.state === 'running')
      this.handoffs.get(input.sessionId)?.resolve(observation);
    return observation;
  }
  async closeAll(): Promise<void> {
    this.closing = true;
    this.lifetime.abort(new Error('browser-host-closing'));
    const [runtimeClose, tools] = await Promise.all([
      Promise.allSettled([this.runtime.closeAll()]),
      Promise.allSettled([...this.pending]),
    ]);
    const failures = tools.flatMap((result) =>
      result.status === 'rejected' && String(result.reason).includes('tree-stop-failed')
        ? [result.reason]
        : [],
    );
    for (const result of runtimeClose)
      if (result.status === 'rejected') failures.push(result.reason);
    if (failures.length) throw new AggregateError(failures, 'browser-host-close-failed');
  }
}
export const browserResearchHost = new BrowserResearchHost();
