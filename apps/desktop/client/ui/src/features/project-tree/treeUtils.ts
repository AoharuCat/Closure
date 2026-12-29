import { isMacosSystemJunkName } from '@closure/shared-contracts';
import type { FileEntry } from './types';
import type { FluentIconName } from '../../shared/components/fluent';

/** Recursively strip macOS Finder / AppleDouble system junk entries (`.DS_Store`, `._*`, `__MACOSX`, etc.). */
export function filterProjectTreeEntries(entries: FileEntry[]): FileEntry[] {
  const out: FileEntry[] = [];
  for (const entry of entries) {
    if (isMacosSystemJunkName(entry.name)) continue;
    if (entry.children) {
      out.push({ ...entry, children: filterProjectTreeEntries(entry.children) });
    } else {
      out.push(entry);
    }
  }
  return out;
}

export function getFileIcon(name: string, isDir: boolean, isOpen: boolean): FluentIconName {
  if (isDir) return isOpen ? 'openFolder' : 'folder';
  if (name.endsWith('.md')) return 'book';
  if (/\.(png|jpe?g|webp|gif)$/i.test(name)) return 'attach';
  if (/\.(mp4|mov|webm)$/i.test(name)) return 'play';
  return 'document';
}

export function getDisplayName(name: string): string {
  return name.endsWith('/') ? name.slice(0, -1) : name;
}

export function buildInitialTree(projectName: string): FileEntry[] {
  return [
    {
      name: projectName,
      path: '/',
      isDir: true,
      children: [
        { name: 'project.yaml', path: '/project.yaml', isDir: false },
        {
          name: 'chapters',
          path: '/chapters',
          isDir: true,
          children: [
            { name: 'ch-001.md', path: '/chapters/ch-001.md', isDir: false },
            { name: 'ch-002.md', path: '/chapters/ch-002.md', isDir: false },
          ],
        },
        {
          name: 'scenes',
          path: '/scenes',
          isDir: true,
          children: [
            { name: 'sc-001.md', path: '/scenes/sc-001.md', isDir: false },
            { name: 'sc-002.md', path: '/scenes/sc-002.md', isDir: false },
          ],
        },
        {
          name: 'assets',
          path: '/assets',
          isDir: true,
          children: [],
        },
      ],
    },
  ];
}

export function findNode(tree: FileEntry[] | null, targetPath: string): FileEntry | null {
  if (!tree) return null;
  for (const node of tree) {
    if (node.path === targetPath) return node;
    if (node.children) {
      const found = findNode(node.children, targetPath);
      if (found) return found;
    }
  }
  return null;
}

export function updateChildren(
  tree: FileEntry[],
  parentPath: string,
  children: FileEntry[],
): FileEntry[] {
  return tree.map((node) => {
    if (node.path === parentPath && node.isDir) {
      return { ...node, children };
    }
    if (node.children) {
      return { ...node, children: updateChildren(node.children, parentPath, children) };
    }
    return node;
  });
}

export function insertChild(tree: FileEntry[], parentPath: string, child: FileEntry): FileEntry[] {
  return tree.map((node) => {
    if (node.path === parentPath && node.isDir) {
      const children = [...(node.children ?? []), child];
      children.sort((a, b) => {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      return { ...node, children };
    }
    if (node.children) {
      return { ...node, children: insertChild(node.children, parentPath, child) };
    }
    return node;
  });
}

export function removeNode(tree: FileEntry[], targetPath: string): FileEntry[] {
  return tree
    .filter((n) => n.path !== targetPath)
    .map((n) => (n.children ? { ...n, children: removeNode(n.children, targetPath) } : n));
}

export function renameNode(tree: FileEntry[], targetPath: string, newName: string): FileEntry[] {
  return tree.map((node) => {
    if (node.path === targetPath) {
      const parentDir = targetPath.substring(0, targetPath.lastIndexOf('/')) || '/';
      const newPath = parentDir === '/' ? `/${newName}` : `${parentDir}/${newName}`;
      const updated: FileEntry = { ...node, name: newName, path: newPath };
      if (node.isDir && node.children) {
        updated.children = rebasePaths(node.children, node.path, newPath);
      }
      return updated;
    }
    if (node.children) {
      return { ...node, children: renameNode(node.children, targetPath, newName) };
    }
    return node;
  });
}

function rebasePaths(tree: FileEntry[], oldPrefix: string, newPrefix: string): FileEntry[] {
  return tree.map((node) => {
    const newPath = newPrefix + node.path.slice(oldPrefix.length);
    const updated: FileEntry = { ...node, path: newPath };
    if (node.children) {
      updated.children = rebasePaths(node.children, oldPrefix, newPrefix);
    }
    return updated;
  });
}

export const MAX_TREE_DROP_FILES = 500;
export const MAX_TREE_DROP_DEPTH = 16;
export const MAX_TREE_DROP_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_TREE_DROP_TOTAL_BYTES = 100 * 1024 * 1024;

export interface DropFsEntry {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  file?: (success: (file: File) => void, error?: (err: unknown) => void) => void;
  createReader?: () => {
    readEntries: (
      success: (entries: DropFsEntry[]) => void,
      error?: (err: unknown) => void,
    ) => void;
  };
}

export function shouldSkipDroppedName(name: string): boolean {
  return !name || name.startsWith('.') || name === 'node_modules' || isMacosSystemJunkName(name);
}

export async function readFileBytesSafe(file: File): Promise<Uint8Array> {
  const ab =
    typeof file.arrayBuffer === 'function'
      ? await file.arrayBuffer()
      : await new Response(file).arrayBuffer();
  return new Uint8Array(ab);
}

export async function readAllDirectoryEntries(entry: DropFsEntry): Promise<DropFsEntry[]> {
  if (!entry.createReader) return [];
  const reader = entry.createReader();
  const collected: DropFsEntry[] = [];
  for (;;) {
    const batch = await new Promise<DropFsEntry[]>((resolve) => {
      reader.readEntries(
        (items) => resolve(items),
        () => resolve([]),
      );
    });
    if (batch.length === 0) break;
    collected.push(...batch);
    if (collected.length >= MAX_TREE_DROP_FILES) break;
  }
  return collected;
}
