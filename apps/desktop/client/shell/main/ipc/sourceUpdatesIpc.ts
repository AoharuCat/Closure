import type { IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import {
  parseSourceUpdateView,
  parseSourceUpdateFindResult,
  sameWorkIdentity,
  sourceProjectIdentitySchema,
  workbenchSourceUpdatePrepareInputSchema,
  workbenchSourceUpdateFindInputSchema,
  workbenchSourceUpdateActionInputSchema,
  workbenchSourceUpdateStartInputSchema,
  sourceUpdateReadInputSchema,
  type SourceUpdateDesktopApi,
  type SourceUpdateNativeDesktopApi,
  type SourceWorkIdentity,
  type SourceUpdateAxisUsageDiagnostic,
} from '@closure/shared-contracts';
import { getLogger } from '@closure/shell-core/logger';
import { SOURCE_UPDATE_UI_CHANNELS } from '@closure/shared-contracts/contracts/channels';
import { defineGuardedIpcDomain } from '../security/guardedIpc';
import {
  captureAuthorizedNativeProject,
  type CapturedNativeProjectAuthorization,
} from '../core/nativeProjectAuthority';
import { registerSourceUpdateCatalogIpc } from './sourceUpdateCatalogIpc';
import type { DerivedAxisUsageNativePorts, readDerivedAxisUsage } from '../db/derivedAxisUsage';

type SourceUpdateReadPorts = Partial<SourceUpdateNativeDesktopApi> & DerivedAxisUsageNativePorts;
async function defaultAxisUsage(...args: Parameters<typeof readDerivedAxisUsage>) {
  return (await import('../db/derivedAxisUsage')).readDerivedAxisUsage(...args);
}

export interface SourceUpdateUiServices {
  captureProject(
    event: IpcMainInvokeEvent,
    projectPath: string,
  ): CapturedNativeProjectAuthorization;
  resolveWork(projectPath: string): unknown | Promise<unknown>;
  ports(): SourceUpdateReadPorts | Promise<SourceUpdateReadPorts>;
  readAxisUsage?: typeof readDerivedAxisUsage;
}
const defaults: SourceUpdateUiServices = {
  captureProject: captureAuthorizedNativeProject,
  async resolveWork(projectPath) {
    const { resolveProjectWorkIdentity } = await import('../fs/sourceObserver');
    const result = resolveProjectWorkIdentity(projectPath);
    if (!result.ok) throw new Error(`source-update:${result.errorKind}`);
    return result.identity;
  },
  async ports() {
    return (await import('../runtime/piDurable/dialogueHostRegistry')).nativeDialoguePorts;
  },
};
function required<T>(port: T | undefined): T {
  if (typeof port !== 'function') throw new Error('source-update:host-unavailable');
  return port;
}
function isAxisAuthorityError(message: string): boolean {
  return (
    message.includes('axis-usage-work-mismatch') ||
    message.includes('axis-usage-native-work-mismatch') ||
    message.includes('source-update:work-changed') ||
    message.includes('source-update:untrusted-frame') ||
    message.includes('source-update:response-project-mismatch') ||
    message.includes('source-update:response-operation-mismatch') ||
    message.includes('source-update:response-work-mismatch')
  );
}

/** Registration is inert. Only a synchronously captured genuine main-frame
 * association may reach the existing native purpose-specific ports. */
export function registerSourceUpdatesIpc(services: SourceUpdateUiServices = defaults): void {
  registerSourceUpdateCatalogIpc(services);
  const domain = defineGuardedIpcDomain({
    domain: 'source-lifecycle',
    idempotent: false,
    assertSender: (event: IpcMainInvokeEvent) => {
      if (
        !event?.sender ||
        event.sender.isDestroyed?.() ||
        !event.senderFrame ||
        event.senderFrame !== event.sender.mainFrame
      ) {
        throw new Error('source-update:untrusted-frame');
      }
    },
  });
  function register<S extends z.ZodType, Result>(
    channel: string,
    schema: S,
    path: (input: z.output<S>) => string,
    invoke: (ports: SourceUpdateReadPorts, input: z.output<S>) => Promise<Result>,
    parse: (input: z.output<S>, value: unknown) => Result,
    works: (value: Result) => SourceWorkIdentity[],
    decorate?: (
      value: Result,
      input: z.output<S>,
      ports: SourceUpdateReadPorts,
      work: z.infer<typeof sourceProjectIdentitySchema>,
      scope: CapturedNativeProjectAuthorization,
    ) => Promise<() => Result>,
  ) {
    domain.handle<[unknown]>(channel, {
      extractSandboxTarget(raw) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
        const rec = raw as Record<string, unknown>;
        const op =
          rec.operation && typeof rec.operation === 'object'
            ? (rec.operation as Record<string, unknown>)
            : undefined;
        const projectPath = rec.projectPath ?? op?.projectPath;
        return typeof projectPath === 'string' ? { projectPath } : undefined;
      },
      handler: async (event: IpcMainInvokeEvent, raw: unknown) => {
        const input = schema.parse(raw);
        const projectPath = path(input);
        const scope = services.captureProject(event, projectPath);
        scope.assertCurrent();
        const work = sourceProjectIdentitySchema.parse(await services.resolveWork(projectPath));
        scope.assertCurrent();
        const ports = await services.ports();
        scope.assertCurrent();
        const beforeDispatch = sourceProjectIdentitySchema.parse(
          await services.resolveWork(projectPath),
        );
        scope.assertCurrent();
        if (!sameWorkIdentity(work, beforeDispatch)) throw new Error('source-update:work-changed');
        // No project lock here: native prepare/effect ports acquire their own real lock.
        const value = await invoke(ports, input);
        scope.assertCurrent();
        const finalWork = sourceProjectIdentitySchema.parse(
          await services.resolveWork(projectPath),
        );
        scope.assertCurrent();
        const result = parse(input, value);
        if (
          !sameWorkIdentity(work, finalWork) ||
          works(result).some((owner) => !sameWorkIdentity(work, owner))
        ) {
          throw new Error('source-update:response-work-mismatch');
        }
        if (decorate) {
          const finalize = await decorate(result, input, ports, work, scope);
          scope.assertCurrent();
          return finalize();
        }
        return result;
      },
    });
  }
  const viewWork = (
    view: Awaited<ReturnType<SourceUpdateDesktopApi['readNativeSourceUpdate']>>,
  ) => [view.packet.work];
  register(
    SOURCE_UPDATE_UI_CHANNELS.prepare,
    workbenchSourceUpdatePrepareInputSchema,
    (input) => input.projectPath,
    (ports, input) => required(ports.prepareNativeSourceUpdate)(input),
    parseSourceUpdateView,
    viewWork,
  );
  register(
    SOURCE_UPDATE_UI_CHANNELS.read,
    sourceUpdateReadInputSchema,
    (input) => input.operation.projectPath,
    (ports, input) =>
      required(ports.readNativeSourceUpdate)({
        operation: input.operation,
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
        ...(input.limit === undefined ? {} : { limit: input.limit }),
      }),
    parseSourceUpdateView,
    viewWork,
    async (view, input, ports, work, scope) => {
      const chapterId = input.axisChapterId ?? view.packet.selections[0]?.chapterId;
      if (!chapterId || !view.packet.selections.some((item) => item.chapterId === chapterId))
        throw new Error('source-update:axis-chapter-not-selected');
      let finalize: (() => SourceUpdateAxisUsageDiagnostic) | undefined;
      try {
        await (services.readAxisUsage ?? defaultAxisUsage)(
          {
            projectId: work.registryId,
            operation: input.operation,
            chapterId,
            expectedWork: work,
            expectedNativeView: view,
            assertReadScope: () => scope.assertCurrent(),
          },
          ports,
          (read) => {
            finalize = read;
          },
        );
      } catch (err) {
        scope.assertCurrent();
        const freshWork = sourceProjectIdentitySchema.parse(
          await services.resolveWork(input.operation.projectPath),
        );
        if (!sameWorkIdentity(work, freshWork)) throw new Error('source-update:work-changed');
        const msg = err instanceof Error ? err.message : String(err);
        if (isAxisAuthorityError(msg)) throw err;
        getLogger().warn(
          { chapterId, err: msg },
          'source-update:read optional axisUsage decoration failed; returning core view',
        );
        return () => view;
      }
      if (!finalize) {
        getLogger().warn(
          { chapterId },
          'source-update:read optional axisUsage finalizer unavailable; returning core view',
        );
        return () => view;
      }
      const finish = finalize;
      return () => {
        try {
          return parseSourceUpdateView(input, { ...view, axisUsage: finish() });
        } catch (err) {
          scope.assertCurrent();
          const msg = err instanceof Error ? err.message : String(err);
          if (isAxisAuthorityError(msg)) throw err;
          getLogger().warn(
            { chapterId, err: msg },
            'source-update:read optional axisUsage parse failed; returning core view',
          );
          return view;
        }
      };
    },
  );
  register(
    SOURCE_UPDATE_UI_CHANNELS.find,
    workbenchSourceUpdateFindInputSchema,
    (input) => input.projectPath,
    (ports, input) => required(ports.findNativeSourceUpdates)(input),
    parseSourceUpdateFindResult,
    (result) => result.items.map((item) => item.packet.work),
  );
  register(
    SOURCE_UPDATE_UI_CHANNELS.start,
    workbenchSourceUpdateStartInputSchema,
    (input) => input.operation.projectPath,
    (ports, input) => required(ports.startNativeSourceUpdate)(input),
    parseSourceUpdateView,
    viewWork,
  );
  register(
    SOURCE_UPDATE_UI_CHANNELS.cancel,
    workbenchSourceUpdateActionInputSchema,
    (input) => input.operation.projectPath,
    (ports, input) => required(ports.cancelNativeSourceUpdate)(input),
    parseSourceUpdateView,
    viewWork,
  );
  register(
    SOURCE_UPDATE_UI_CHANNELS.reconcile,
    workbenchSourceUpdateActionInputSchema,
    (input) => input.operation.projectPath,
    (ports, input) => required(ports.reconcileNativeSourceUpdate)(input),
    parseSourceUpdateView,
    viewWork,
  );
}
