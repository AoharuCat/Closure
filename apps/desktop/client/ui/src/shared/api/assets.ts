import type { AssetRecord, SaveBase64ImageInput, SavedImageFile } from '@closure/shared-contracts';
import { bindDesktop, callDesktopOptional } from './callDesktop';

export type DirEntry = { name: string; isDir: boolean; path?: string; children?: DirEntry[] };

export const readAssetsDirectory = async (dir: string): Promise<DirEntry[]> =>
  (await callDesktopOptional('fs', 'readDirectory', dir)) ?? [];
export const listAssets = async (projectId: string): Promise<AssetRecord[]> =>
  (await callDesktopOptional('assets', 'listAssets', projectId)) ?? [];
export const upsertAsset = async (
  record: Partial<AssetRecord> & { assetId: string; projectId: string },
): Promise<void> => {
  await callDesktopOptional('assets', 'upsertAsset', record as never);
};
export const updateAsset = async (
  projectId: string,
  assetId: string,
  patch: { assetName?: string; assetGroup?: string; summary?: string },
): Promise<void> => {
  await callDesktopOptional('assets', 'updateAsset', projectId, assetId, patch);
};
export const deleteAsset = async (projectId: string, assetId: string): Promise<void> => {
  await callDesktopOptional('assets', 'deleteAsset', projectId, assetId);
};
export const importAssets = async (projectDir: string, projectId: string): Promise<string[]> =>
  (await callDesktopOptional('assets', 'importAssets', projectDir, projectId)) ?? [];
export const deleteEntry = async (path: string): Promise<void> => {
  await callDesktopOptional('fs', 'deleteEntry', path);
};
export const pathExists = async (path: string): Promise<boolean> =>
  Boolean(await callDesktopOptional('fs', 'pathExists', path));
export const saveBase64Image: (
  projectPath: string,
  opts: SaveBase64ImageInput,
) => Promise<SavedImageFile> = bindDesktop('fs', 'saveBase64Image');
export const showItemInFolder = (path: string): void => {
  callDesktopOptional('system', 'showItemInFolder', path);
};
