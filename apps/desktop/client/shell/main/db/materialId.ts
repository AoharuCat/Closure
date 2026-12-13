import { createHash } from 'node:crypto';
import path from 'node:path';
import { sanitizeDiskName } from '@closure/shared-contracts/fs/naming';

export const MATERIAL_ALLOWED_EXTENSIONS = [
  '.txt',
  '.md',
  '.markdown',
  '.docx',
  '.pdf',
  '.epub',
  '.pptx',
  '.xlsx',
  '.csv',
  '.tsv',
  '.html',
  '.htm',
  '.srt',
  '.ass',
  '.vtt',
] as const;

export function materialIdFor(scope: 'global', sourcePath: string): string;
export function materialIdFor(
  scope: 'project' | 'global',
  sourcePath: string,
  projectId: string,
): string;
export function materialIdFor(
  scope: 'project' | 'global',
  sourcePath: string,
  projectId?: string,
): string {
  if (scope === 'project') {
    if (projectId === undefined || projectId === null || projectId === '') {
      throw new Error(
        'materialIdFor: project lane requires registry projectId (S1/S2 cross-project material collision fix)',
      );
    }
    return `mat-${createHash('sha256')
      .update(`project\0${projectId}\0${sourcePath}`, 'utf-8')
      .digest('hex')
      .slice(0, 12)}`;
  }
  return `mat-${createHash('sha256').update(`global\0${sourcePath}`, 'utf-8').digest('hex').slice(0, 12)}`;
}

export function normalizeMaterialRelPath(input: string): string | null {
  const rel = input.replace(/^[\\]+/, '').replace(/\\/g, '/');
  if (rel.startsWith('/') || /^[a-zA-Z]:/.test(rel)) return null;
  if (!rel) return null;
  const normalized = path.posix.normalize(rel);
  if (normalized === '.' || normalized === '' || normalized.startsWith('../')) return null;
  if (normalized.split('/').some((seg) => seg.startsWith('.'))) return null;
  return normalized;
}

export function derivedRelPathFor(relInMaterials: string): string {
  const dir = path.posix.dirname(relInMaterials);
  const rawStem = path.posix.basename(relInMaterials, path.posix.extname(relInMaterials));
  const stem = sanitizeDiskName(rawStem) || 'untitled';
  return dir === '.' ? `.derived/${stem}.md` : `.derived/${dir}/${stem}.md`;
}
