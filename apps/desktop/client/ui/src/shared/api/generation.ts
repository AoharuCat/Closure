import type { ListRemoteModelsRequest, RemoteModel } from '@closure/shared-contracts';
import { callDesktop, getDesktopNamespace } from './callDesktop';

export type { RemoteModel };

export async function loadRemoteModels(request: ListRemoteModelsRequest): Promise<RemoteModel[]> {
  if (getDesktopNamespace('models')?.listRemoteModels) {
    return callDesktop('models', 'listRemoteModels', request);
  }
  throw new Error('Desktop model provider bridge is unavailable');
}
