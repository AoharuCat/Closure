import type {
  BinaryFilePayload,
  FileTreeEntry,
  ProjectSearchResult,
  ReadFileChunkInput,
  ReadFileChunkResult,
  SaveBase64ImageInput,
  SavedImageFile,
} from '@closure/shared-contracts';
import { bindDesktop, callDesktopOptional } from './callDesktop';

export type {
  FileTreeEntry,
  BinaryFilePayload,
  SavedImageFile,
  ProjectSearchResult,
  ReadFileChunkInput,
  ReadFileChunkResult,
};

export const readDirectory = async (dir: string, depth?: number): Promise<FileTreeEntry[]> =>
  (await callDesktopOptional('fs', 'readDirectory', dir, depth)) ?? [];
export const readFile = async (fullPath: string): Promise<string | null> =>
  (await callDesktopOptional('fs', 'readFile', fullPath)) ?? null;
export const readFileChunk = async (
  input: ReadFileChunkInput,
): Promise<ReadFileChunkResult | null> =>
  (await callDesktopOptional('fs', 'readFileChunk', input)) ?? null;
export const importDocx = async (projectPath: string): Promise<string | null> =>
  (await callDesktopOptional('fs', 'importDocx', projectPath)) ?? null;
export const createEntry = bindDesktop('fs', 'createEntry');
export const writeFile = bindDesktop('fs', 'writeFile');
export const searchProject = async (
  projectDir: string,
  query: string,
  maxResults?: number,
): Promise<ProjectSearchResult[]> =>
  (await callDesktopOptional('fs', 'searchProject', projectDir, query, maxResults)) ?? [];
export const readFileBinary = async (filePath: string): Promise<BinaryFilePayload | null> =>
  (await callDesktopOptional('fs', 'readFileBinary', filePath)) ?? null;
export const saveBase64Image = bindDesktop('fs', 'saveBase64Image');
export const moveProjectFile = async (
  projectPath: string,
  src: string,
  dest: string,
): Promise<void> => {
  await callDesktopOptional('fs', 'moveProjectFile', projectPath, src, dest);
};
export const deleteProjectFile = async (
  projectPath: string,
  relativePath: string,
): Promise<void> => {
  await callDesktopOptional('fs', 'deleteProjectFile', projectPath, relativePath);
};
