import path from 'node:path';

const MANAGED_PROJECT_DOCUMENT = 'project.yaml';
const MANAGED_CANON_SHARD_FILES = [
  'canon/outline.yaml',
  'canon/scenes.yaml',
  'canon/cards.yaml',
  'canon/promises.yaml',
] as const;

export function isManagedProjectDocumentPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  if (path.posix.basename(normalized) === MANAGED_PROJECT_DOCUMENT) return true;
  return MANAGED_CANON_SHARD_FILES.some(
    (shard) => normalized === shard || normalized.endsWith(`/${shard}`),
  );
}

export function assertNotManagedProjectDocument(filePath: string): void {
  if (isManagedProjectDocumentPath(filePath)) {
    throw new Error('Managed project document must be changed through structured project APIs');
  }
}
