/** Derived registered-file assets have their own domain; settings and creative cards keep their IDs. */
export function registeredAssetEntryId(projectId: string, assetId: string): string {
  return `asset:${projectId}:${assetId}`;
}
