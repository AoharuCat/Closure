import type { IpcMainInvokeEvent } from 'electron';
import {
  parseSourceUpdateCatalog,
  sameWorkIdentity,
  sourceProjectIdentitySchema,
  sourceUpdateCatalogInputSchema,
  type SourceUpdateCatalogWork,
  type SourceUpdateCatalogInput,
} from '@closure/shared-contracts';
import { SOURCE_UPDATE_UI_CHANNELS } from '@closure/shared-contracts/contracts/channels';
import { defineDomainAction } from '../security/domainAction';
import type { SourceUpdateUiServices } from './sourceUpdatesIpc';

export type SourceUpdateCatalogServices = Pick<
  SourceUpdateUiServices,
  'captureProject' | 'resolveWork'
> & {
  inspect?(input: SourceUpdateCatalogInput, work: SourceUpdateCatalogWork): Promise<unknown>;
};

export function registerSourceUpdateCatalogIpc(services: SourceUpdateCatalogServices): void {
  defineDomainAction<[unknown]>({
    channel: SOURCE_UPDATE_UI_CHANNELS.inspect,
    frame: 'main',
    auth: 'optional-project-bound',
    sandboxWrite: 'allow',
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
    handler: async ({ event }, raw: unknown) => {
      const input = sourceUpdateCatalogInputSchema.parse(raw);
      const scope = services.captureProject(event, input.projectPath);
      scope.assertCurrent();
      const work = sourceProjectIdentitySchema.parse(await services.resolveWork(input.projectPath));
      scope.assertCurrent();
      // Lazy source-only reader. No dialogue registry, storage lease or native host is loaded.
      const inspect =
        services.inspect ??
        (await import('../runtime/sourceUpdates/sourceUpdateCatalog')).inspectSourceUpdateCatalog;
      scope.assertCurrent();
      const current = sourceProjectIdentitySchema.parse(
        await services.resolveWork(input.projectPath),
      );
      scope.assertCurrent();
      if (!sameWorkIdentity(work, current)) throw new Error('source-update:work-changed');
      const rawResult = await inspect(input, work);
      scope.assertCurrent();
      const final = sourceProjectIdentitySchema.parse(
        await services.resolveWork(input.projectPath),
      );
      scope.assertCurrent();
      const result = parseSourceUpdateCatalog(input, rawResult);
      if (!sameWorkIdentity(work, final) || !sameWorkIdentity(work, result.work)) {
        throw new Error('source-update:response-work-mismatch');
      }
      return result;
    },
  });
}
