import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import { getProjectById } from '@closure/storage-engine/db/projectRepository';
import { runWithPathGuardFlightMemo } from '@closure/shell-core/core/pathGuard';
import { runWithNativeReadonlyScope } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import { createSceneAuthorCapture } from '../ipc/sceneAuthorContext';
import { canonicalDocumentUrl } from '../ipc/rendererDocumentUrl';
import { defineGuardedIpcDomain } from '../security/guardedIpc';
import {
  createCharacterGraphWritePort,
  createCharacterGraphCharacterAdmissionPort,
  graphCharacterAdmissionSchema,
  graphLayoutCommandSchema,
  graphLockCommandSchema,
  graphSemanticCommandSchema,
  graphUndoCommandSchema,
  type NativeCharacterGraphOwner,
} from './commands';
import {
  createCardRelationsPort,
  cardRelationCommandSchema,
  cardRelationUndoCommandSchema,
} from './commands';

const locatorSchema = z
  .object({ projectId: z.string().min(1).max(256), operationId: z.string().min(1).max(256) })
  .strict();
type CapturedAuthor = ReturnType<ReturnType<typeof createSceneAuthorCapture>>;
type CommandPorts = ReturnType<typeof createCharacterGraphWritePort> & {
  characterAdmission: ReturnType<typeof createCharacterGraphCharacterAdmissionPort>;
  cardRelations: ReturnType<typeof createCardRelationsPort>;
};

/** This is a required native owner, not a renderer-supplied flag or a new context issuer.
 * Root must bind the existing actual original/source/read-context producers before mounting. */
export interface CharacterGraphIpcDependencies {
  getMainWindow(): BrowserWindow | null;
  rendererDocumentUrl: string;
  captureNativeOwner(
    captured: CapturedAuthor,
    event: IpcMainInvokeEvent,
    forWrite?: boolean,
  ): Promise<NativeCharacterGraphOwner>;
}

/** Proposed fixed registration; main/index, shared IPC declarations and preload remain Root-owned. */
export function registerCharacterGraphCommandIpc(
  dependencies: CharacterGraphIpcDependencies,
): void {
  const capture = createSceneAuthorCapture(
    dependencies.getMainWindow,
    dependencies.rendererDocumentUrl,
  );
  const trustedDocument =
    canonicalDocumentUrl(dependencies.rendererDocumentUrl) ??
    'file:///scene-author-capture-unavailable/index.html';
  const domain = defineGuardedIpcDomain({
    domain: 'character-graph',
    idempotent: false,
    assertSender(event) {
      const win = dependencies.getMainWindow();
      const sender = event?.sender;
      const frame = event?.senderFrame;
      if (
        !win ||
        win.isDestroyed() ||
        dependencies.getMainWindow() !== win ||
        win.webContents !== sender ||
        !sender ||
        sender.isDestroyed() ||
        !frame ||
        frame !== sender.mainFrame ||
        canonicalDocumentUrl(frame.url) !== trustedDocument ||
        canonicalDocumentUrl(sender.getURL()) !== trustedDocument
      ) {
        throw new Error('scene-plan: untrusted-renderer');
      }
    },
  });
  const handle = (
    channel: string,
    parse: (raw: unknown) => { projectId: string; operationId: string; request: unknown },
    invoke: (port: CommandPorts, request: unknown) => Promise<unknown>,
  ) => {
    domain.handle<[unknown]>(channel, {
      extractSandboxTarget(raw) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
        const rec = raw as Record<string, unknown>;
        const ctx =
          rec.context && typeof rec.context === 'object'
            ? (rec.context as Record<string, unknown>)
            : undefined;
        const projectId = rec.projectId ?? ctx?.projectId;
        return projectId !== undefined ? { projectId } : undefined;
      },
      handler: async (event, raw: unknown) => {
        // IPC admission failures throw before native dispatch; a caller cannot mistake them for success.
        const input = parse(raw);
        const project = getProjectById(input.projectId);
        if (!project?.path || project.deletedAt || project.identityBackfillPending)
          throw new Error('character-graph:registered-project-unavailable');
        const projectPath = project.path;
        const isReadOnlyChannel =
          channel === 'card-relations:read' ||
          channel === 'character-graph:inspect' ||
          channel.includes(':reconcile');
        const execute = async () => {
          const captured = capture(event, projectPath);
          let dispatched = false;
          const runHandler = async () => {
            const owner = await dependencies.captureNativeOwner(
              captured,
              event,
              !isReadOnlyChannel,
            );
            const capturedOwner: NativeCharacterGraphOwner = {
              signal: captured.signal,
              resolveContext: (projectId) => owner.resolveContext(projectId),
              inspectAuthority: (request) => owner.inspectAuthority(request),
              run: (toolId, request, effect) => owner.run(toolId, request, effect),
              qualifyOriginalInTx: (tx, producer) => owner.qualifyOriginalInTx(tx, producer),
              assertNotStartedInTx: (tx, projectId, operationId, kind) =>
                owner.assertNotStartedInTx(tx, projectId, operationId, kind),
              async assertCurrent() {
                await captured.assertCurrent();
                await owner.assertCurrent();
              },
            };
            const port: CommandPorts = {
              ...createCharacterGraphWritePort(capturedOwner),
              characterAdmission: createCharacterGraphCharacterAdmissionPort(capturedOwner),
              cardRelations: createCardRelationsPort(capturedOwner),
            };
            dispatched = true;
            const result = await invoke(port, input.request);
            await captured.assertCurrent();
            return result;
          };
          try {
            return isReadOnlyChannel && captured.projectPath !== projectPath
              ? await runWithNativeReadonlyScope(captured.projectPath, runHandler)
              : await runHandler();
          } catch (error) {
            if (channel === 'card-relations:read')
              return {
                status: 'unavailable',
                projectId: input.projectId,
                reason: error instanceof Error ? error.message : String(error),
              };
            if (!dispatched || channel.endsWith(':inspect')) throw error;
            // Losing the document/transport after dispatch does not prove failed-no-effect/not-found.
            return {
              status: 'unknown',
              projectId: input.projectId,
              operationId: input.operationId,
              message: error instanceof Error ? error.message : String(error),
            };
          } finally {
            captured.dispose();
          }
        };
        return isReadOnlyChannel
          ? await runWithNativeReadonlyScope(projectPath, () => runWithPathGuardFlightMemo(execute))
          : await execute();
      },
    });
  };
  const applyOrLockSchema = z.union([graphSemanticCommandSchema, graphLockCommandSchema]);
  handle(
    'character-graph:apply',
    (raw) => {
      const request = applyOrLockSchema.parse(raw);
      return { projectId: request.context.projectId, operationId: request.operationId, request };
    },
    (port, raw) => port.apply(applyOrLockSchema.parse(raw) as Parameters<typeof port.apply>[0]),
  );
  handle(
    'character-graph:undo',
    (raw) => {
      const request = graphUndoCommandSchema.parse(raw);
      return { ...request, request };
    },
    (port, raw) => port.undo(graphUndoCommandSchema.parse(raw)),
  );
  handle(
    'character-graph:inspect',
    (raw) => {
      const request = z
        .union([graphSemanticCommandSchema, graphLockCommandSchema, graphUndoCommandSchema])
        .parse(raw);
      return {
        projectId: 'context' in request ? request.context.projectId : request.projectId,
        operationId: request.operationId,
        request,
      };
    },
    (port, raw) =>
      port.inspect(
        z
          .union([graphSemanticCommandSchema, graphLockCommandSchema, graphUndoCommandSchema])
          .parse(raw) as Parameters<typeof port.inspect>[0],
      ),
  );
  handle(
    'character-graph:layout',
    (raw) => {
      const request = graphLayoutCommandSchema.parse(raw);
      return { ...request, request };
    },
    (port, raw) => port.saveLayout(graphLayoutCommandSchema.parse(raw)),
  );
  handle(
    'character-graph:reconcile',
    (raw) => {
      const request = locatorSchema.parse(raw);
      return { ...request, request };
    },
    (port, raw) => port.reconcile(locatorSchema.parse(raw)),
  );
  handle(
    'character-graph:reconcile-layout',
    (raw) => {
      const request = locatorSchema.parse(raw);
      return { ...request, request };
    },
    (port, raw) => port.reconcileLayout(locatorSchema.parse(raw)),
  );
  handle(
    'character-graph:admit-characters',
    (raw) => {
      const request = graphCharacterAdmissionSchema.parse(raw);
      return { projectId: request.context.projectId, operationId: request.operationId, request };
    },
    (port, raw) => port.characterAdmission.admit(graphCharacterAdmissionSchema.parse(raw)),
  );
  handle(
    'character-graph:reconcile-character-admission',
    (raw) => {
      const request = locatorSchema.parse(raw);
      return { ...request, request };
    },
    (port, raw) => port.characterAdmission.reconcile(locatorSchema.parse(raw)),
  );
  handle(
    'card-relations:read',
    (raw) => {
      const request = z
        .object({ projectId: z.string().min(1).max(256), requestId: z.string().min(1).max(256) })
        .strict()
        .parse(raw);
      return { projectId: request.projectId, operationId: request.requestId, request };
    },
    (port, raw) => port.cardRelations.read((raw as { projectId: string }).projectId),
  );
  handle(
    'card-relations:apply',
    (raw) => {
      const request = cardRelationCommandSchema.parse(raw);
      return { projectId: request.context.projectId, operationId: request.operationId, request };
    },
    (port, raw) => port.cardRelations.apply(cardRelationCommandSchema.parse(raw)),
  );
  handle(
    'card-relations:undo',
    (raw) => {
      const request = cardRelationUndoCommandSchema.parse(raw);
      return { ...request, request };
    },
    (port, raw) => port.cardRelations.undo(cardRelationUndoCommandSchema.parse(raw)),
  );
  handle(
    'card-relations:reconcile',
    (raw) => {
      const request = locatorSchema.parse(raw);
      return { ...request, request };
    },
    (port, raw) => port.cardRelations.reconcile(locatorSchema.parse(raw)),
  );
}
