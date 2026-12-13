import type { AtlasWorkspaceApi } from '@closure/shared-contracts';
import { createDesktopNamespaceProxy } from './callDesktop';

export const atlasWorkspaceApi: AtlasWorkspaceApi = createDesktopNamespaceProxy(
  'atlas',
  'atlas:bridge-unavailable',
);
