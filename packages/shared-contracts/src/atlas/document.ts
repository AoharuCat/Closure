import type { AtlasWorkspace, Diagnostic } from './types';
import { cloneJson, stableStringify, validateAtlasWorkspace } from './validation';
export const MAX_ATLAS_BYTES = 16 * 1024 * 1024;
export type AtlasDocumentRead =
  | { status: 'ok'; workspace: AtlasWorkspace; raw: string }
  | {
      status: 'corrupt' | 'future-version' | 'project-mismatch' | 'too-large';
      raw: string;
      diagnostics: Diagnostic[];
    };
export function readAtlasDocument(raw: string, projectId?: string): AtlasDocumentRead {
  if (raw.length > MAX_ATLAS_BYTES || new TextEncoder().encode(raw).length > MAX_ATLAS_BYTES)
    return {
      status: 'too-large',
      raw,
      diagnostics: [
        { code: 'document-too-large', message: 'Atlas exceeds the bounded document size.' },
      ],
    };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return {
      status: 'corrupt',
      raw,
      diagnostics: [
        { code: 'invalid-json', message: 'Atlas JSON is malformed; preserve the original.' },
      ],
    };
  }
  if (
    parsed &&
    typeof parsed === 'object' &&
    'schemaVersion' in parsed &&
    typeof parsed.schemaVersion === 'number' &&
    parsed.schemaVersion > 1
  )
    return {
      status: 'future-version',
      raw,
      diagnostics: [
        {
          code: 'future-version',
          message: 'A newer atlas schema requires a compatible reader; preserve the original.',
        },
      ],
    };
  const diagnostics = validateAtlasWorkspace(parsed);
  if (diagnostics.length) return { status: 'corrupt', raw, diagnostics };
  const workspace = parsed as AtlasWorkspace;
  if (projectId !== undefined && workspace.projectId !== projectId)
    return {
      status: 'project-mismatch',
      raw,
      diagnostics: [{ code: 'project-mismatch', message: 'Atlas belongs to a different project.' }],
    };
  return { status: 'ok', workspace: cloneJson(workspace), raw };
}
export function serializeAtlasDocument(workspace: AtlasWorkspace): string {
  const diagnostics = validateAtlasWorkspace(workspace);
  if (diagnostics.length)
    throw new Error(`Invalid atlas: ${diagnostics[0].code} ${diagnostics[0].path ?? ''}`);
  const raw = stableStringify(workspace) + '\n';
  if (raw.length > MAX_ATLAS_BYTES || new TextEncoder().encode(raw).length > MAX_ATLAS_BYTES)
    throw new Error('Atlas document exceeds bounded size.');
  return raw;
}
