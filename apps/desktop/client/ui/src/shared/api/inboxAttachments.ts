import type {
  ImportFilesResult,
  ModelConfig,
  ModelRef,
  ResolveInboxAttachmentInput,
  ResolveInboxAttachmentResult,
  StoreAttachmentDescriptionInput,
  StoreAttachmentDescriptionResult,
} from '@closure/shared-contracts';
import type { ImportFileBufferEntry, PickedImportFile } from '../preload';
import { normalizePath } from '../utils/paths';
import { normalizeRelativePathForCompare } from '../store/canonicalProjectPath';
import type { DirEntry } from './assets';
import {
  callDesktop,
  callDesktopOptional,
  getDesktopBridge,
  hasDesktopMethod,
} from './callDesktop';

export const INBOX_UPLOAD_EXTENSIONS = ['.txt', '.md', '.markdown', '.docx', '.pdf'] as const;
export const INBOX_UPLOAD_ACCEPT = INBOX_UPLOAD_EXTENSIONS.join(',');
export const MAX_INBOX_UPLOAD_FILE_BYTES = 50 * 1024 * 1024;

export const hasPickImportFilesBridge = (): boolean => hasDesktopMethod('fs', 'pickImportFiles');
export const hasImportFileBuffersBridge = (): boolean =>
  hasDesktopMethod('fs', 'importFileBuffers');

export async function pickImportFilesForInbox(): Promise<PickedImportFile[]> {
  return (
    (await callDesktopOptional('fs', 'pickImportFiles', {
      allowedExtensions: [...INBOX_UPLOAD_EXTENSIONS],
      multiSelections: true,
    })) ?? []
  );
}

function stripLeadingSlash(rel: string): string {
  return rel.replace(/^\/+/, '');
}

function normalizeImportResult(result: string[] | ImportFilesResult): {
  imported: string[];
  rejected: string[];
} {
  if (Array.isArray(result)) return { imported: result.map(stripLeadingSlash), rejected: [] };
  return {
    imported: (result.imported ?? []).map(stripLeadingSlash),
    rejected: result.rejected ?? [],
  };
}

export async function importFilesToInbox(
  projectPath: string,
  sourcePaths: string[],
): Promise<{ imported: string[]; rejected: string[] }> {
  return normalizeImportResult(
    await callDesktop('fs', 'importFiles', projectPath, 'inbox', sourcePaths, [
      ...INBOX_UPLOAD_EXTENSIONS,
    ]),
  );
}

export async function importFileBuffersToInbox(
  projectPath: string,
  files: ImportFileBufferEntry[],
): Promise<{ imported: string[]; rejected: string[] }> {
  return normalizeImportResult(
    await callDesktop('fs', 'importFileBuffers', projectPath, 'inbox', files, [
      ...INBOX_UPLOAD_EXTENSIONS,
    ]),
  );
}

export const resolveInboxAttachment = (
  input: ResolveInboxAttachmentInput,
): Promise<ResolveInboxAttachmentResult> => callDesktop('fs', 'resolveInboxAttachment', input);
export const storeAttachmentDescription = (
  input: StoreAttachmentDescriptionInput,
): Promise<StoreAttachmentDescriptionResult> =>
  callDesktop('fs', 'storeAttachmentDescription', input);

export async function readInboxMaterialText(
  projectPath: string,
  derivedPath: string,
): Promise<string | null> {
  try {
    return await callDesktop(
      'fs',
      'readFile',
      normalizePath(`${projectPath}/${stripLeadingSlash(derivedPath)}`),
    );
  } catch {
    return null;
  }
}

export const pathForUploadFile = (file: File): string =>
  callDesktopOptional('fs', 'pathForFile', file) ?? '';

const INBOX_FILE_RE = /\.(txt|md|markdown|docx|pdf)$/i;

export function flattenInboxMaterials(
  entries: DirEntry[],
  projectPath?: string,
): { name: string; rel: string }[] {
  const files: { name: string; rel: string }[] = [];
  const walk = (items: DirEntry[]) => {
    for (const e of items) {
      if (e.isDir) {
        if (Array.isArray(e.children)) walk(e.children);
        continue;
      }
      if (!INBOX_FILE_RE.test(e.name)) continue;
      files.push({ name: e.name, rel: `inbox/${(e.path ?? `/${e.name}`).replace(/^\//, '')}` });
    }
  };
  walk(entries);
  const rels = new Set(
    files.map((f) =>
      normalizeRelativePathForCompare(f.rel, { basePath: projectPath }).replace(
        /\.(docx|pdf)$/i,
        (ext) => ext.toLowerCase(),
      ),
    ),
  );
  return files.filter((f) => {
    if (!f.name.toLowerCase().endsWith('.md')) return true;
    const stem = normalizeRelativePathForCompare(f.rel.slice(0, -3), { basePath: projectPath });
    return !(rels.has(`${stem}.docx`) || rels.has(`${stem}.pdf`));
  });
}

export async function listInboxFiles(
  projectPath: string,
): Promise<{ name: string; rel: string }[]> {
  try {
    const entries =
      (await callDesktopOptional('fs', 'readDirectory', normalizePath(`${projectPath}/inbox`))) ??
      [];
    return flattenInboxMaterials(entries, projectPath);
  } catch {
    return [];
  }
}

export const ATTACHMENT_DESCRIPTION_INPUT_MAX_CHARS = 8000;
export const ATTACHMENT_DESCRIPTION_TIMEOUT_MS = 10_000;
export const NON_UTF8_ATTACHMENT_ADVISORY =
  '是非 UTF-8 编码文件（如 GBK）——请先转码为 UTF-8 再上传，或让 Agent 用 parse_document 尝试。';
export const ATTACHMENT_DESCRIPTION_UFFFD_RATIO = 0.03;

export function ufffdReplacementRatio(text: string): number {
  if (text.length === 0) return 0;
  let count = 0;
  for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 0xfffd) count += 1;
  return count / text.length;
}

export const shouldSkipAttachmentDescription = (content: string): boolean =>
  ufffdReplacementRatio(content.slice(0, ATTACHMENT_DESCRIPTION_INPUT_MAX_CHARS)) >=
  ATTACHMENT_DESCRIPTION_UFFFD_RATIO;

export const ATTACHMENT_DESCRIPTION_MAX_INFLIGHT = 2;
let descriptionInflight = 0;
const descriptionWaiters: Array<() => void> = [];

async function acquireDescriptionSlot(): Promise<void> {
  if (descriptionInflight < ATTACHMENT_DESCRIPTION_MAX_INFLIGHT) {
    descriptionInflight += 1;
    return;
  }
  await new Promise<void>((resolve) => {
    descriptionWaiters.push(resolve);
  });
  descriptionInflight += 1;
}
function releaseDescriptionSlot(): void {
  descriptionInflight -= 1;
  descriptionWaiters.shift()?.();
}
export const __attachmentDescriptionInflightForTest = (): number => descriptionInflight;

const ATTACHMENT_DESCRIPTION_PROMPT =
  '依据以下文件内容，用一句话说明这是什么材料、涵盖什么（不超过 50 字）。只依据内容，不得编造。\n\n';

export function dialogueModelRefFromConfig(modelConfig: ModelConfig | undefined): ModelRef {
  const assignment = modelConfig?.taskModels?.dialogue;
  return assignment && assignment.keyId && assignment.modelId
    ? { keyId: assignment.keyId, modelId: assignment.modelId }
    : { keyId: 'default', modelId: 'default' };
}

export async function generateAttachmentDescription(input: {
  modelRef: ModelRef;
  content: string;
}): Promise<string | null> {
  const text = input.content.slice(0, ATTACHMENT_DESCRIPTION_INPUT_MAX_CHARS).trim();
  if (!text) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await acquireDescriptionSlot();
    let invokePromise: Promise<{ text?: string }>;
    try {
      invokePromise = getDesktopBridge()!.models.generateText({
        ref: input.modelRef,
        request: {
          model: input.modelRef.modelId,
          messages: [{ role: 'user', content: `${ATTACHMENT_DESCRIPTION_PROMPT}${text}` }],
        },
      });
    } catch {
      releaseDescriptionSlot();
      return null;
    }
    void invokePromise.finally(releaseDescriptionSlot).catch(() => {});
    const result = await Promise.race([
      invokePromise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ATTACHMENT_DESCRIPTION_TIMEOUT_MS);
      }),
    ]);
    if (result === null) return null;
    const description = (result.text ?? '').trim();
    return description.length > 0 ? description : null;
  } catch {
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

// Must stay verbatim in sync with shell projectFileIpc.ts rejection suffixes.
const REJECT_SUFFIX_TOO_LARGE = '(超过 50MB 上限)';
const REJECT_SUFFIX_BATCH = '(超过单批 100 个上限)';

export type ImportRejectionTiers = { format: string[]; tooLarge: string[]; batchLimit: string[] };

export function classifyImportRejections(rejected: string[]): ImportRejectionTiers {
  const tiers: ImportRejectionTiers = { format: [], tooLarge: [], batchLimit: [] };
  for (const entry of rejected) {
    if (typeof entry !== 'string' || entry.length === 0) continue;
    if (entry.endsWith(REJECT_SUFFIX_TOO_LARGE))
      tiers.tooLarge.push(entry.slice(0, -REJECT_SUFFIX_TOO_LARGE.length).trim());
    else if (entry.endsWith(REJECT_SUFFIX_BATCH))
      tiers.batchLimit.push(entry.slice(0, -REJECT_SUFFIX_BATCH.length).trim());
    else tiers.format.push(entry);
  }
  return tiers;
}
