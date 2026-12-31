import {
  LOCAL_VIDEO_FORMATS,
  LOCAL_VIDEO_MAX_FILE_BYTES,
  type GlobalMaterialLibraryInitializationResult,
  type MaterialDeleteResult,
  type MaterialDetail,
  type MaterialPromoteToGlobalInput,
  type MaterialPromoteToGlobalResult,
  type MaterialReingestResult,
  type MaterialsImportInput,
  type MaterialsImportResult,
  type TranscribeMediaIpcInput,
  type TranscribeMediaIpcResult,
} from '@closure/shared-contracts';
import type { ImportFileBufferEntry, PickedImportFile } from '../preload';
import { bindDesktop, callDesktop, callDesktopOptional, getDesktopNamespace } from './callDesktop';

export const MATERIALS_DOC_IMPORT_EXTENSIONS = [
  '.txt',
  '.md',
  '.markdown',
  '.docx',
  '.pdf',
  '.epub',
  '.srt',
  '.ass',
  '.vtt',
] as const;
export const MATERIALS_PROJECT_IMPORT_EXTENSIONS = [
  ...MATERIALS_DOC_IMPORT_EXTENSIONS,
  ...LOCAL_VIDEO_FORMATS.map((ext) => `.${ext}`),
] as const;
export const MATERIALS_DOC_IMPORT_ACCEPT = MATERIALS_DOC_IMPORT_EXTENSIONS.join(',');
export const MATERIALS_PROJECT_IMPORT_ACCEPT = MATERIALS_PROJECT_IMPORT_EXTENSIONS.join(',');
export const MATERIAL_DOC_MAX_FILE_BYTES = 50 * 1024 * 1024;
export const MATERIAL_IMPORT_MAX_BATCH_UI = 250;

const LOCAL_VIDEO_EXT_SET = new Set<string>(LOCAL_VIDEO_FORMATS);

export function isLocalVideoFileName(fileName: string): boolean {
  const dot = fileName.lastIndexOf('.');
  return (
    dot >= 0 &&
    dot < fileName.length - 1 &&
    LOCAL_VIDEO_EXT_SET.has(fileName.slice(dot + 1).toLowerCase())
  );
}

export function materialImportByteLimit(fileName: string, scope: 'project' | 'global'): number {
  return scope === 'project' && isLocalVideoFileName(fileName)
    ? LOCAL_VIDEO_MAX_FILE_BYTES
    : MATERIAL_DOC_MAX_FILE_BYTES;
}

export type MaterialsImportRequestInput = Omit<MaterialsImportInput, 'absolutePaths'> & {
  absolutePaths?: string[];
  buffers?: ImportFileBufferEntry[];
  ratingScope?: 'general' | 'adult_only';
  projectDir?: string;
  projectPath?: string;
};
export interface PreparedMaterialBuffers {
  buffers: ImportFileBufferEntry[];
  unreadableCount: number;
}
export type MaterialDetailWithTranscriptMapping = MaterialDetail & {
  transcriptMappingData?: Record<string, unknown> | null;
};

const UNAVAILABLE = 'desktop bridge unavailable';
const getMaterialRaw = bindDesktop('assets', 'getMaterial', UNAVAILABLE);
const deleteMaterialRaw = bindDesktop('assets', 'deleteMaterial', UNAVAILABLE);
const reingestMaterialRaw = bindDesktop('assets', 'reingestMaterial', UNAVAILABLE);

export const getGlobalMaterialLibraryStatus = bindDesktop(
  'assets',
  'getGlobalMaterialLibraryStatus',
  UNAVAILABLE,
);
export type GlobalMaterialLibraryInitInput = {
  snapshotKey: string;
  mode?: 'initialize' | 'recover';
};
export const initializeGlobalMaterialLibrary = bindDesktop(
  'assets',
  'initializeGlobalMaterialLibrary',
  UNAVAILABLE,
) as (input: GlobalMaterialLibraryInitInput) => Promise<GlobalMaterialLibraryInitializationResult>;
export const listMaterials = bindDesktop('assets', 'listMaterials', UNAVAILABLE);
export const getMaterialDetail = (
  materialId: string,
): Promise<MaterialDetailWithTranscriptMapping | null> =>
  getMaterialRaw({ materialId }) as Promise<MaterialDetailWithTranscriptMapping | null>;
export const deleteMaterial = (materialId: string): Promise<MaterialDeleteResult> =>
  deleteMaterialRaw({ materialId });
export type MaterialSourceReplacement = {
  grantToken?: string;
  bufferBase64?: string;
  fileName?: string;
};
export const reingestMaterial = (
  materialId: string,
  replacement?: MaterialSourceReplacement,
): Promise<MaterialReingestResult> =>
  reingestMaterialRaw(replacement ? { materialId, replacement } : { materialId });
export const promoteMaterialToGlobal = (
  input: MaterialPromoteToGlobalInput,
): Promise<MaterialPromoteToGlobalResult> =>
  callDesktop('assets', 'promoteMaterialToGlobal', input);
export const transcribeMedia = (
  input: TranscribeMediaIpcInput,
): Promise<TranscribeMediaIpcResult> => callDesktop('assets', 'transcribeMedia', input);
export const importMaterials = bindDesktop('assets', 'importMaterials', UNAVAILABLE) as unknown as (
  input: MaterialsImportRequestInput,
) => Promise<MaterialsImportResult>;
export const updateMaterialProvenance = bindDesktop(
  'assets',
  'updateMaterialProvenance',
  UNAVAILABLE,
);
export const updateMaterialName = bindDesktop('assets', 'updateMaterialName', UNAVAILABLE);
export const importOnlineMaterial = bindDesktop('assets', 'importOnlineMaterial', UNAVAILABLE);
export const searchOnlineSources = bindDesktop('assets', 'searchOnlineSources', UNAVAILABLE);

export const hasPickImportFilesBridge = (): boolean =>
  typeof getDesktopNamespace('fs')?.pickImportFiles === 'function';

export async function pickMaterialImportFiles(
  scope: 'project' | 'global',
): Promise<PickedImportFile[]> {
  const picker = getDesktopNamespace('fs')?.pickImportFiles;
  if (typeof picker !== 'function') return [];
  const allowedExtensions =
    scope === 'global'
      ? [...MATERIALS_DOC_IMPORT_EXTENSIONS]
      : [...MATERIALS_PROJECT_IMPORT_EXTENSIONS];
  return picker({ allowedExtensions, multiSelections: true });
}

export async function readMaterialImportBuffers(
  files: readonly File[],
  scope: 'project' | 'global',
): Promise<PreparedMaterialBuffers> {
  const buffers: ImportFileBufferEntry[] = [];
  let unreadableCount = 0;
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i]!;
    const limit = materialImportByteLimit(file.name, scope);
    if (i >= MATERIAL_IMPORT_MAX_BATCH_UI || (typeof file.size === 'number' && file.size > limit)) {
      buffers.push({
        name: file.name,
        bytes: new Uint8Array(0),
        declaredSize: typeof file.size === 'number' ? file.size : undefined,
      });
      continue;
    }
    try {
      const ab =
        typeof file.arrayBuffer === 'function'
          ? await file.arrayBuffer()
          : await new Response(file).arrayBuffer();
      const bytes = new Uint8Array(ab);
      buffers.push({
        name: file.name,
        bytes,
        declaredSize:
          typeof file.size === 'number' && file.size >= bytes.byteLength
            ? file.size
            : bytes.byteLength,
      });
    } catch {
      unreadableCount += 1;
    }
  }
  return { buffers, unreadableCount };
}

export function revealInFolder(fullPath: string): void {
  callDesktopOptional('system', 'showItemInFolder', fullPath);
}

export async function copyMaterialPath(fullPath: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(fullPath);
    return true;
  } catch {
    return false;
  }
}
