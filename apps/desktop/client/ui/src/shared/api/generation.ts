import type { ListRemoteModelsRequest, RemoteModel } from '@closure/shared-contracts';

export type { RemoteModel };

export async function loadRemoteModels(request: ListRemoteModelsRequest): Promise<RemoteModel[]> {
  if (window.closureDesktop?.models?.listRemoteModels) {
    return window.closureDesktop.models.listRemoteModels(request);
  }
  throw new Error('Desktop model provider bridge is unavailable');
}
