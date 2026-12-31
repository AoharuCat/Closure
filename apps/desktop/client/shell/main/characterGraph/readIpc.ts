import type { BrowserWindow, IpcMainInvokeEvent, WebContents } from 'electron';
import { z } from 'zod';
import type {
  GraphContext,
  GraphEvidence,
} from '@closure/shared-contracts/contracts/character-graph';
import type { CharacterGraphElectronAPI } from '@closure/shared-contracts/contracts/character-graph-bridge';
import { CARD_TEMPORAL_STATE_LIMITS } from '@closure/shared-contracts';
import { getProjectById } from '@closure/storage-engine/db/projectRepository';
import { createSceneAuthorCapture } from '../ipc/sceneAuthorContext';
import { defineGuardedIpcDomain } from '../security/guardedIpc';
import { graphContextSchema } from './commands';
import type { installCharacterGraphNativeHost } from './nativeOwner';

const id = z.string().min(1).max(256);
const readCall = z.object({ projectId: id, requestId: id }).strict();
const contextCall = readCall.extend({ mode: graphContextSchema.shape.mode });
const selectionOptionsCall = readCall.extend({
  mode: z.enum(['history', 'belief']),
  horizonId: id.optional(),
});
const selectionCall = readCall.extend({
  mode: z.enum(['history', 'belief']),
  sourceRevision: id,
  optionsRevision: id,
  horizonId: id,
  timeId: id,
  viewpointId: id,
});
const query = z
  .object({
    requestId: id,
    context: graphContextSchema,
    focusNodeIds: z.array(z.string().min(1).max(1024)).max(8),
    budget: z
      .object({
        maxNodes: z.number().int().min(1).max(60),
        maxEdges: z.number().int().min(0).max(160),
        maxDepth: z.number().int().min(0).max(2),
        maxWork: z.number().int().min(1).max(1200),
      })
      .strict(),
    direction: z.enum(['outgoing', 'incoming', 'both']),
    cursor: z.never().optional(),
  })
  .strict();
const scopedCall = z.object({ requestId: id, context: graphContextSchema }).strict();
const cardTemporalCall = scopedCall.extend({
  cardId: id,
  budget: z
    .object({
      maxWork: z.number().int().min(1).max(CARD_TEMPORAL_STATE_LIMITS.maxWork),
      maxAssertions: z.number().int().min(1).max(CARD_TEMPORAL_STATE_LIMITS.maxAssertions),
      maxTokens: z.number().int().min(1).max(CARD_TEMPORAL_STATE_LIMITS.maxTokens),
    })
    .strict(),
});
const evidence = z
  .object({
    id: z.string(),
    sourceRef: z.string(),
    sourceRevision: z.string(),
    qualificationKey: z.string(),
    role: z.enum(['support', 'counterevidence', 'context']),
    status: z.enum(['current', 'historical', 'stale', 'missing']),
    navigationRef: z.string().optional(),
    excerpt: z.string().optional(),
    reason: z.string().optional(),
  })
  .strict();
const evidenceCall = scopedCall.extend({ evidence });
const characterCall = scopedCall.extend({ assetCardId: id });
type Capture = ReturnType<ReturnType<typeof createSceneAuthorCapture>>;
type NativeGraph = ReturnType<typeof installCharacterGraphNativeHost>;
export interface CharacterGraphReadIpcDependencies {
  getMainWindow(): BrowserWindow | null;
  rendererDocumentUrl: string;
  /** Actual installed same-runtime facade. Reuse its producer for issued navigation handles. */
  captureNativeGraph(captured: Capture, event: IpcMainInvokeEvent): Promise<NativeGraph>;
}
type ActiveRead = {
  sender: WebContents;
  frame: IpcMainInvokeEvent['senderFrame'];
  projectId: string;
  requestId: string;
  controller: AbortController;
};

function isAbortError(err: unknown): boolean {
  if (err === null || typeof err !== 'object') return false;
  const candidate = err as { name?: unknown; code?: unknown };
  return candidate.name === 'AbortError' || candidate.code === 'ABORT_ERR';
}

/** Fixed read/cancel channels. Root owns central registration/preload.
 * This array contains only in-flight IPC cancellation, never native originals or receipts.
 */
export function registerCharacterGraphReadIpc(
  dependencies: CharacterGraphReadIpcDependencies,
): void {
  const capture = createSceneAuthorCapture(
    dependencies.getMainWindow,
    dependencies.rendererDocumentUrl,
  );
  const domain = defineGuardedIpcDomain({
    domain: 'character-graph',
    idempotent: false,
  });
  const active: ActiveRead[] = [];
  const admit = (event: IpcMainInvokeEvent, projectId: string) => {
    const project = getProjectById(projectId);
    if (!project?.path || project.deletedAt || project.identityBackfillPending)
      throw new Error('character-graph:registered-project-unavailable');
    return capture(event, project.path);
  };
  const handle = <T, R>(
    channel: string,
    schema: z.ZodType<T>,
    locator: (input: T) => { projectId: string; requestId: string },
    invoke: (graph: NativeGraph, input: T, signal: AbortSignal) => Promise<R>,
  ) => {
    domain.handle(channel, async (event, raw: unknown): Promise<R> => {
      const input = schema.parse(raw),
        call = locator(input);
      const captured = admit(event, call.projectId);
      const controller = new AbortController();
      const read: ActiveRead = {
        sender: event.sender,
        frame: event.senderFrame,
        ...call,
        controller,
      };
      try {
        if (
          active.some(
            (item) =>
              item.sender === read.sender &&
              item.frame === read.frame &&
              item.projectId === read.projectId &&
              item.requestId === read.requestId,
          )
        )
          throw new Error('character-graph:duplicate-active-read');
        active.push(read);
        const signal = AbortSignal.any([captured.signal, controller.signal]);
        const graph = await dependencies.captureNativeGraph(captured, event);
        await captured.assertCurrent();
        signal.throwIfAborted();
        if (graph.projectId !== call.projectId || graph.projectPath !== captured.projectPath)
          throw new Error('character-graph:native-owner-project-mismatch');
        const result = await invoke(graph, input, signal);
        // Each native read performs its own final source/original bookend. Do
        // not add another async step after that decisive delivery qualification.
        signal.throwIfAborted();
        return result;
      } catch (err) {
        if ((controller.signal.aborted || captured.signal.aborted) && isAbortError(err)) {
          return undefined as unknown as R;
        }
        throw err;
      } finally {
        const index = active.indexOf(read);
        if (index >= 0) active.splice(index, 1);
        captured.dispose();
      }
    });
  };
  const scoped = (input: { requestId: string; context: GraphContext }) => ({
    projectId: input.context.projectId,
    requestId: input.requestId,
  });
  handle(
    'character-graph:bootstrap',
    contextCall,
    (input) => input,
    (graph, input, signal) => graph.bootstrap(input.mode, { signal }),
  );
  handle(
    'character-graph:context',
    contextCall,
    (input) => input,
    (graph, input, signal) =>
      graph.producer.resolveContext(input.projectId, input.mode, { signal }),
  );
  handle(
    'character-graph:selection-options',
    selectionOptionsCall,
    (input) => input,
    (graph, input, signal) => graph.readSelectionOptions(input, { signal }),
  );
  handle(
    'character-graph:select-context',
    selectionCall,
    (input) => input,
    (graph, input, signal) => graph.selectContext(input, { signal }),
  );
  handle('character-graph:query', query, scoped, (graph, input, signal) =>
    graph.producer.query(input, { signal }),
  );
  handle('character-graph:card-temporal-state', cardTemporalCall, scoped, (graph, input, signal) =>
    graph.producer.readCardTemporalState(input, { signal }),
  );
  handle('character-graph:open-evidence', evidenceCall, scoped, (graph, input, signal) =>
    graph.producer.navigation.openEvidence(input.context, input.evidence satisfies GraphEvidence, {
      signal,
    }),
  );
  handle('character-graph:open-character', characterCall, scoped, (graph, input, signal) =>
    graph.producer.navigation.openCharacter(input.context, input.assetCardId, { signal }),
  );
  handle('character-graph:read-characters', scopedCall, scoped, (graph, input, signal) =>
    graph.readCharacters(input.context, { signal }),
  );
  handle(
    'character-graph:read-layout',
    readCall,
    (input) => input,
    (graph, _input, signal) => graph.readLayout({ signal }),
  );
  handle(
    'character-graph:read-recovery',
    readCall,
    (input) => input,
    (graph) => graph.readRecovery(),
  );
  domain.handle(
    'character-graph:cancel-read',
    async (
      event,
      raw: unknown,
    ): ReturnType<CharacterGraphElectronAPI['cancelCharacterGraphRead']> => {
      const input = readCall.parse(raw),
        captured = admit(event, input.projectId);
      try {
        await captured.assertCurrent();
        const read = active.find(
          (item) =>
            item.sender === event.sender &&
            item.frame === event.senderFrame &&
            item.projectId === input.projectId &&
            item.requestId === input.requestId,
        );
        read?.controller.abort();
      } finally {
        captured.dispose();
      }
    },
  );
}
