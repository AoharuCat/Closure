import type { IpcMainInvokeEvent } from 'electron';
import {
  sourceDetailsInputSchema,
  sourceDetailsResultSchema,
  sourceRecoveryInputSchema,
  sourceRecoveryResultSchema,
} from '@closure/shared-contracts';
import { SOURCE_LIFECYCLE_UI_CHANNELS } from '@closure/shared-contracts/contracts/channels';
import {
  SOURCE_DOMAIN_KINDS,
  sameWorkIdentity,
  sourceProjectIdentitySchema,
  type SourceLifecycleReadPort,
  type SourceRecoveryInventory,
} from '@closure/shared-contracts';
import { defineGuardedIpcDomain } from '../security/guardedIpc';
import { authorizedNativeProject } from '../core/nativeProjectAuthority';

export interface SourceLifecycleUiServices {
  sources: Pick<SourceLifecycleReadPort, 'qualifySource' | 'qualifyDerived'>;
  resolveWork(projectPath: string): unknown;
  readRecovery(projectPath: string): SourceRecoveryInventory | Promise<SourceRecoveryInventory>;
  withProjectLock<T>(projectPath: string, action: () => Promise<T>): Promise<T>;
}

function requireMainFrame(event: IpcMainInvokeEvent): void {
  if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame) {
    throw new Error('source-lifecycle:untrusted-frame');
  }
}

async function defaultServices(): Promise<SourceLifecycleUiServices> {
  const [producer, locking] = await Promise.all([
    import('../fs/sourceObserver'),
    import('@closure/storage-engine/fs/projectWriteLock'),
  ]);
  return {
    sources: producer.sourceLifecycleReadPort,
    resolveWork(projectPath) {
      const result = producer.resolveProjectWorkIdentity(projectPath);
      if (!result.ok) throw new Error(`source-lifecycle:${result.errorKind}`);
      return result.identity;
    },
    readRecovery: async (projectPath) => {
      const result = await producer.buildSourceRecoveryInventory(projectPath);
      if ('error' in result) throw new Error(`source-lifecycle:${result.error}`);
      return result;
    },
    withProjectLock: locking.withProjectLock,
  };
}

/** Pure reader registration; producers load only after a qualified author read. */
export function registerSourceLifecycleIpc(injected?: SourceLifecycleUiServices): void {
  const domain = defineGuardedIpcDomain({
    domain: 'source-lifecycle',
    idempotent: false,
    assertSender: requireMainFrame,
  });
  domain.handle(SOURCE_LIFECYCLE_UI_CHANNELS.details, async (event, raw: unknown) => {
    const input = sourceDetailsInputSchema.parse(raw);
    authorizedNativeProject(event, input.projectPath);
    const services = injected ?? (await defaultServices());
    return services.withProjectLock(input.projectPath, async () => {
      const work = sourceProjectIdentitySchema.parse(services.resolveWork(input.projectPath));
      if (input.refs.some((ref) => !sameWorkIdentity(work, ref.work))) {
        throw new Error('source-lifecycle:work-mismatch');
      }
      const items = [];
      for (const expected of input.refs) {
        const qualification = await services.sources.qualifySource({
          projectPath: input.projectPath,
          ref: expected,
        });
        const derived =
          SOURCE_DOMAIN_KINDS[expected.domain] === 'derived'
            ? await services.sources.qualifyDerived({
                projectPath: input.projectPath,
                product: expected,
              })
            : undefined;
        items.push({ expected, qualification, ...(derived ? { derived } : {}) });
      }
      const finalWork = sourceProjectIdentitySchema.parse(services.resolveWork(input.projectPath));
      if (!sameWorkIdentity(work, finalWork)) throw new Error('source-lifecycle:work-changed');
      // A sender may switch projects while the asynchronous read is in progress.
      authorizedNativeProject(event, input.projectPath);
      return sourceDetailsResultSchema.parse({
        projectPath: input.projectPath,
        work,
        checkedAtMs: Date.now(),
        items,
      });
    });
  });
  domain.handle(SOURCE_LIFECYCLE_UI_CHANNELS.recovery, async (event, raw: unknown) => {
    const input = sourceRecoveryInputSchema.parse(raw);
    authorizedNativeProject(event, input.projectPath);
    const services = injected ?? (await defaultServices());
    return services.withProjectLock(input.projectPath, async () => {
      const work = sourceProjectIdentitySchema.parse(services.resolveWork(input.projectPath));
      const result = sourceRecoveryResultSchema.parse(
        await services.readRecovery(input.projectPath),
      );
      const finalWork = sourceProjectIdentitySchema.parse(services.resolveWork(input.projectPath));
      if (
        result.projectPath !== input.projectPath ||
        !sameWorkIdentity(work, result.work) ||
        !sameWorkIdentity(work, finalWork)
      )
        throw new Error('source-lifecycle:recovery-owner-mismatch');
      authorizedNativeProject(event, input.projectPath);
      return result;
    });
  });
}
