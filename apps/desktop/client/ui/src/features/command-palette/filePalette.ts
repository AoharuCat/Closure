import { readDirectory, readFile, readFileBinary } from '../../shared/api/filesystem';
import type { FileTreeEntry } from '../../shared/api/filesystem';
import { fuzzyMatch } from './commandRegistry';

export type PaletteFile = { path: string; name: string; image: boolean };

const TEXT_FILE = /\.(md|markdown|txt|yaml|yml|json|csv|ts|tsx|js|jsx|css|html|xml|svg|log)$/i;
const IMAGE_FILE = /\.(png|jpe?g|gif|webp|bmp)$/i;

function safeRelativePath(value: string): string | null {
  const path = value.replace(/\\/g, '/');
  const segments = path.split('/').filter(Boolean);
  if (
    !segments.length ||
    path.startsWith('//') ||
    segments.some((segment) => segment === '.' || segment === '..' || segment.includes(':'))
  )
    return null;
  return `/${segments.join('/')}`;
}

export async function listPaletteFiles(projectPath: string): Promise<PaletteFile[]> {
  const tree = await readDirectory(projectPath, 8);
  const files: PaletteFile[] = [];
  const visit = (entries: FileTreeEntry[]) => {
    for (const entry of entries) {
      if (files.length >= 1500) return;
      if (entry.isDir) {
        if (entry.children) visit(entry.children);
        continue;
      }
      const path = safeRelativePath(entry.path);
      if (path && (TEXT_FILE.test(entry.name) || IMAGE_FILE.test(entry.name))) {
        files.push({ path, name: entry.name, image: IMAGE_FILE.test(entry.name) });
      }
    }
  };
  visit(tree);
  return files;
}

export function filterPaletteFiles(files: PaletteFile[], query: string): PaletteFile[] {
  const needle = query.trim();
  if (!needle) return files.slice(0, 100);
  return files
    .map((file) => ({ file, score: fuzzyMatch(needle, file.path) }))
    .filter(({ score }) => score >= 0)
    .sort((a, b) => a.score - b.score || a.file.path.localeCompare(b.file.path))
    .slice(0, 100)
    .map(({ file }) => file);
}

export async function readPaletteFile(
  projectPath: string,
  file: PaletteFile,
): Promise<{ path: string; content: string; kind?: 'image'; dataUrl?: string } | null> {
  const relativePath = safeRelativePath(file.path);
  if (!relativePath) return null;
  const path = `${projectPath.replace(/[\\/]+$/, '')}${relativePath}`.replace(/\\/g, '/');
  if (file.image) {
    const payload = await readFileBinary(path);
    return payload
      ? {
          path,
          content: '',
          kind: 'image',
          dataUrl: `data:${payload.mimeType};base64,${payload.base64}`,
        }
      : null;
  }
  const content = await readFile(path);
  return content === null ? null : { path, content };
}
