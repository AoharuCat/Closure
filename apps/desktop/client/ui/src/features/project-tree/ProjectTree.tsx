import { type DragEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { isMacosSystemJunkName } from '@closure/shared-contracts';
import { useShallow } from 'zustand/react/shallow';
import { FluentIcon } from '../../shared/components/fluent';
import {
  PanelBody,
  PanelHeader,
  PanelHeaderAction,
  PanelLoading,
  PanelShell,
} from '../../shared/components/panel';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useConfirmStore } from '../../shared/store/confirmStore';
import { useToastStore } from '../../shared/store/toastStore';
import { isImageFileName, isDocxFileName, getFileExtension } from '../../shared/utils/fileType';
import { normalizeRelativePathForCompare } from '../../shared/store/canonicalProjectPath';
import { normalizePath } from '../../shared/utils/paths';
import { isMacPlatform } from '../../shared/platform/macosShortcuts';
import type { ImportFileBufferEntry } from '../../shared/preload';
import { FileTreeNode, FlatFileTreeRow, flattenVisibleTree } from './FileTreeNode';
import { DEFAULT_VIRTUAL_THRESHOLD, VirtualList } from '../../shared/components/VirtualList';
import { ProjectTreeContextMenu, type ProjectTreeMenuItem } from './ProjectTreeContextMenu';
import type { CreatingType, CtxState, FileEntry } from './types';
import {
  buildInitialTree,
  filterProjectTreeEntries,
  findNode,
  insertChild,
  removeNode,
  renameNode,
  updateChildren,
} from './treeUtils';
import './ProjectTree.css';
import { callDesktop, callDesktopOptional, getDesktopNamespace, hasDesktopMethod } from '../../shared/api/callDesktop';

const MAX_TREE_DROP_FILES = 500;
const MAX_TREE_DROP_DEPTH = 16;
const MAX_TREE_DROP_FILE_BYTES = 50 * 1024 * 1024;
const MAX_TREE_DROP_TOTAL_BYTES = 100 * 1024 * 1024;

interface DropFsEntry {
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

async function readFileBytesSafe(file: File): Promise<Uint8Array> {
  const ab =
    typeof file.arrayBuffer === 'function'
      ? await file.arrayBuffer()
      : await new Response(file).arrayBuffer();
  return new Uint8Array(ab);
}

async function readAllDirectoryEntries(entry: DropFsEntry): Promise<DropFsEntry[]> {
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

async function collectDroppedFileBuffers(
  dataTransfer: DataTransfer,
): Promise<ImportFileBufferEntry[]> {
  const out: ImportFileBufferEntry[] = [];
  const budget = { remainingFiles: MAX_TREE_DROP_FILES, remainingBytes: MAX_TREE_DROP_TOTAL_BYTES };

  const pushFile = async (file: File, relName: string) => {
    if (budget.remainingFiles <= 0 || budget.remainingBytes <= 0) return;
    if (file.size > MAX_TREE_DROP_FILE_BYTES || file.size > budget.remainingBytes) return;
    try {
      const bytes = await readFileBytesSafe(file);
      if (bytes.byteLength > MAX_TREE_DROP_FILE_BYTES || bytes.byteLength > budget.remainingBytes) {
        return;
      }
      out.push({ name: relName, bytes, declaredSize: file.size });
      budget.remainingFiles -= 1;
      budget.remainingBytes -= bytes.byteLength;
    } catch {
      // Skip unreadable entries (e.g. OS directory stubs).
    }
  };

  const walkEntry = async (entry: DropFsEntry, prefix: string, depth: number): Promise<void> => {
    if (depth > MAX_TREE_DROP_DEPTH || budget.remainingFiles <= 0 || budget.remainingBytes <= 0) {
      return;
    }
    if (shouldSkipDroppedName(entry.name)) return;
    const relName = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory) {
      const children = await readAllDirectoryEntries(entry);
      for (const child of children) {
        if (budget.remainingFiles <= 0 || budget.remainingBytes <= 0) break;
        await walkEntry(child, relName, depth + 1);
      }
    } else if (entry.isFile && entry.file) {
      const file = await new Promise<File | null>((resolve) => {
        entry.file!(
          (f) => resolve(f),
          () => resolve(null),
        );
      });
      if (file) await pushFile(file, relName);
    }
  };

  const rawItems = Array.from(dataTransfer.items ?? []);
  const entries = rawItems
    .map((item) => {
      const getter = (item as DataTransferItem & { webkitGetAsEntry?: () => DropFsEntry | null })
        .webkitGetAsEntry;
      return typeof getter === 'function' ? getter.call(item) : null;
    })
    .filter((entry): entry is DropFsEntry => entry !== null);

  if (entries.length > 0) {
    for (const entry of entries) {
      await walkEntry(entry, '', 0);
    }
    return out;
  }

  for (const file of Array.from(dataTransfer.files ?? []).slice(0, MAX_TREE_DROP_FILES)) {
    if (shouldSkipDroppedName(file.name)) continue;
    await pushFile(file, file.name);
  }
  return out;
}

export function ProjectTree() {
  const { currentProject, resolvedLocale, openFile, openFiles, renameOpenFile, closeFilesUnder } =
    useAppStore(
      useShallow((state) => ({
        currentProject: state.currentProject,
        resolvedLocale: state.resolvedLocale,
        openFile: state.openFile,
        openFiles: state.openFiles,
        renameOpenFile: state.renameOpenFile,
        closeFilesUnder: state.closeFilesUnder,
      })),
    );
  const activeFilePath = useAppStore((state) => state.activeFilePath);
  const mainView = useAppStore((state) => state.mainView);
  const { t } = useI18n(resolvedLocale);

  const displayNameMap = useMemo<Record<string, string>>(
    () => ({
      chapters: t('projectTree.chapters'),
      scenes: t('projectTree.scenes'),
      assets: t('projectTree.assetsDir'),
      maps: t('projectTree.mapsDir'),
      materials: t('projectTree.materials'),
      settings: t('projectTree.settingsDir'),
      'project.yaml': t('projectTree.projectConfig'),
    }),
    [t],
  );
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(new Set(['/']));
  const [fileTree, setFileTree] = useState<FileEntry[] | null>(null);
  const [ctxMenu, setCtxMenu] = useState<CtxState>(null);
  const [renamingPath, setRenamingPath] = useState<string | null>(null);
  const [creatingIn, setCreatingIn] = useState<string | null>(null);
  const [creatingType, setCreatingType] = useState<CreatingType>(null);
  const [dragActive, setDragActive] = useState(false);
  const treeRequestEpochRef = useRef(0);
  const treeBodyRef = useRef<HTMLDivElement | null>(null);

  const projectPath = currentProject?.path;

  const isCurrentProject = useCallback(
    (capturedPath: string) => useAppStore.getState().currentProject?.path === capturedPath,
    [],
  );

  useEffect(() => {
    setCtxMenu(null);
    setRenamingPath(null);
    setCreatingIn(null);
    setCreatingType(null);
    setDragActive(false);
  }, [projectPath]);

  const dirtyPaths = useMemo(() => {
    const base = projectPath ? normalizePath(projectPath) : '';
    return new Set(
      openFiles
        .filter((file) => file.content !== file.savedContent)
        .map((file) => {
          const np = normalizePath(file.path);
          return base && np.startsWith(base) ? np.slice(base.length) : np;
        }),
    );
  }, [openFiles, projectPath]);

  useEffect(() => {
    const requestEpoch = ++treeRequestEpochRef.current;
    if (!currentProject) return;
    const capturedPath = projectPath;
    const isCurrentRequest = () =>
      requestEpoch === treeRequestEpochRef.current &&
      useAppStore.getState().currentProject?.path === capturedPath;

    const loadTree = async () => {
      if (capturedPath && getDesktopNamespace('fs')?.readDirectory) {
        try {
          const entries = await callDesktop('fs', 'readDirectory', capturedPath, 1);
          if (!isCurrentRequest()) return;
          if (entries !== null && entries !== undefined) {
            setFileTree([
              {
                name: currentProject.name,
                path: '/',
                isDir: true,
                children: filterProjectTreeEntries(entries),
              },
            ]);
            return;
          }
        } catch {
          if (isCurrentRequest()) {
            setFileTree([{ name: currentProject.name, path: '/', isDir: true, children: [] }]);
          }
          return;
        }
        if (isCurrentRequest()) {
          setFileTree([{ name: currentProject.name, path: '/', isDir: true, children: [] }]);
        }
        return;
      }
      // Only fall back to standalone dev preview mock tree when no desktop bridge / project path exists.
      if (isCurrentRequest()) setFileTree(buildInitialTree(currentProject.name));
    };

    void loadTree();
    return () => {
      if (treeRequestEpochRef.current === requestEpoch) treeRequestEpochRef.current += 1;
    };
  }, [currentProject, projectPath]);

  // Re-read the project tree (depth 3) and re-hydrate any directories the user
  // had expanded beyond that depth, so an external change / manual refresh
  // doesn't collapse lazily-loaded deep subtrees.
  const refreshTree = useCallback(async () => {
    if (!projectPath || !currentProject) return;
    const requestEpoch = ++treeRequestEpochRef.current;
    const capturedPath = projectPath;
    const projectName = currentProject.name;
    const isCurrentRequest = () =>
      requestEpoch === treeRequestEpochRef.current &&
      useAppStore.getState().currentProject?.path === capturedPath;
    const entries = await callDesktopOptional('fs', 'readDirectory', capturedPath, 3);
    if (!isCurrentRequest()) return;
    if (!entries) return;
    let tree: FileEntry[] = [
      { name: projectName, path: '/', isDir: true, children: filterProjectTreeEntries(entries) },
    ];

    // For each expanded directory whose children weren't included in the shallow
    // read (depth > 3), fetch one more level so it stays open after refresh.
    const expanded = [...expandedPaths].filter((p) => p !== '/');
    for (const dirPath of expanded) {
      const node = findNode(tree, dirPath);
      if (!node || !node.isDir || (node.children && node.children.length > 0)) continue;
      try {
        const children = await callDesktopOptional('fs', 'readDirectory', `${capturedPath}${dirPath}`, 1);
        if (!isCurrentRequest()) return;
        if (!children) continue;
        const remapped = filterProjectTreeEntries(children).map((child: FileEntry) => ({
          ...child,
          path: dirPath === '/' ? `/${child.name}` : `${dirPath}/${child.name}`,
          children: child.isDir ? (child.children ?? []) : undefined,
        }));
        tree = updateChildren(tree, dirPath, remapped);
      } catch {
        // Best-effort re-hydration; a failed deep dir simply shows collapsed.
      }
    }
    if (isCurrentRequest()) setFileTree(tree);
  }, [projectPath, currentProject, expandedPaths]);

  // External changes (watcher `file:changed`, agent `image:created`) refresh the
  // tree through the same path-preserving refresh used by the manual button.
  useEffect(() => {
    if (!projectPath || !currentProject) return;
    const handler = (e: Event) => {
      const { type } = (e as CustomEvent).detail ?? {};
      if (type === 'file:changed' || type === 'image:created') {
        void refreshTree();
      }
    };
    window.addEventListener('closure:tool-event', handler);
    return () => window.removeEventListener('closure:tool-event', handler);
  }, [projectPath, currentProject, refreshTree]);

  const handleDrop = useCallback(
    async (event: DragEvent, targetDir: string) => {
      event.preventDefault();
      event.stopPropagation();
      setDragActive(false);
      if (!projectPath) return;
      if (hasDesktopMethod('fs', 'importFileBuffers')) {
        const buffered = await collectDroppedFileBuffers(event.dataTransfer);
        if (buffered.length === 0) return;
        try {
          await callDesktop('fs', 'importFileBuffers', projectPath, targetDir, buffered);
          if (targetDir && targetDir !== '/') {
            setExpandedPaths((prev) => new Set(prev).add(targetDir));
          }
          await refreshTree();
        } catch {
          useToastStore.getState().showToast(t('projectTree.importFailed'), 'error');
        }
        return;
      }
      const files = Array.from(event.dataTransfer.files).filter(
        (file) => !shouldSkipDroppedName(file.name),
      );
      if (files.length === 0) return;
      const sourcePaths = files
        .map((file) => callDesktopOptional('fs', 'pathForFile', file) ?? '')
        .filter((p) => p.length > 0);
      if (sourcePaths.length === 0) return;
      try {
        await callDesktopOptional('fs', 'importFiles', projectPath, targetDir, sourcePaths);
        if (targetDir && targetDir !== '/') {
          setExpandedPaths((prev) => new Set(prev).add(targetDir));
        }
        await refreshTree();
      } catch {
        useToastStore.getState().showToast(t('projectTree.importFailed'), 'error');
      }
    },
    [projectPath, refreshTree],
  );

  const loadChildrenIfNeeded = useCallback(
    async (entry: FileEntry) => {
      if (!projectPath || !entry.isDir || (entry.children && entry.children.length > 0)) return;
      const requestEpoch = treeRequestEpochRef.current;
      const capturedPath = projectPath;
      const isCurrentRequest = () =>
        requestEpoch === treeRequestEpochRef.current &&
        useAppStore.getState().currentProject?.path === capturedPath;
      const fullDir = `${capturedPath}${entry.path}`;
      try {
        const children = await callDesktopOptional('fs', 'readDirectory', fullDir, 1);
        if (!isCurrentRequest()) return;
        if (!children) return;
        const remapped = filterProjectTreeEntries(children).map((child: FileEntry) => ({
          ...child,
          path: entry.path === '/' ? `/${child.name}` : `${entry.path}/${child.name}`,
          children: child.isDir ? (child.children ?? []) : undefined,
        }));
        if (isCurrentRequest()) {
          setFileTree((prev) => (prev ? updateChildren(prev, entry.path, remapped) : prev));
        }
      } catch {
        // Ignore lazy-load failures; users can retry by expanding again.
      }
    },
    [projectPath],
  );

  const handleToggle = useCallback(
    (path: string) => {
      setExpandedPaths((prev) => {
        const next = new Set(prev);
        if (next.has(path)) {
          next.delete(path);
        } else {
          next.add(path);
          const entry = findNode(fileTree, path);
          if (entry) void loadChildrenIfNeeded(entry);
        }
        return next;
      });
    },
    [fileTree, loadChildrenIfNeeded],
  );

  const handleSelect = useCallback(
    async (entry: FileEntry) => {
      if (entry.isDir) return;

      if (!projectPath) {
        useToastStore.getState().showToast(t('projectTree.noProjectPath'), 'error');
        return;
      }

      const capturedPath = projectPath;
      const fullPath = normalizePath(`${capturedPath}${entry.path}`);
      // pdf 无文本直读路径：落到下方文本分支会把二进制按 UTF-8 读成乱码 tab。拦截为
      // 友好提示——内容由 Agent 经对话框附件/拖入后解析读取（09-01-agent-chat-attachments R1.4）。
      if (getFileExtension(entry.name) === 'pdf') {
        useToastStore.getState().showToast(t('projectTree.pdfNoPreview'), 'info');
        return;
      }

      const proceedOpen = async () => {
        if (!isCurrentProject(capturedPath)) return;
        if (isImageFileName(entry.name)) {
          try {
            const payload = await callDesktopOptional('fs', 'readFileBinary', fullPath);
            if (!isCurrentProject(capturedPath)) return;
            if (payload) {
              const dataUrl = `data:${payload.mimeType};base64,${payload.base64}`;
              openFile(fullPath, entry.name, '', { kind: 'image', dataUrl });
              return;
            }
          } catch {
            // Fall through to placeholder text below.
          }
          if (!isCurrentProject(capturedPath)) return;
          openFile(fullPath, entry.name, '', { kind: 'image' });
          return;
        }

        if (isDocxFileName(entry.name)) {
          try {
            const html = await callDesktopOptional('fs', 'docxToHtml', fullPath);
            if (!isCurrentProject(capturedPath)) return;
            openFile(fullPath, entry.name, html ?? '', { kind: 'docx' });
          } catch {
            if (!isCurrentProject(capturedPath)) return;
            openFile(fullPath, entry.name, '', { kind: 'docx' });
          }
          return;
        }

        try {
          const content = await callDesktopOptional('fs', 'readFile', fullPath);
          if (!isCurrentProject(capturedPath)) return;
          openFile(fullPath, entry.name, content ?? '');
        } catch {
          if (!isCurrentProject(capturedPath)) return;
          openFile(fullPath, entry.name, '');
        }
      };

      const guard = useAppStore.getState().guardStaleChapterLeave;
      if (typeof guard === 'function') {
        guard(
          () => {
            void proceedOpen();
          },
          { targetMainView: 'files' },
        );
      } else {
        await proceedOpen();
      }
    },
    [isCurrentProject, openFile, projectPath, t],
  );

  const handleContextMenu = useCallback((event: React.MouseEvent, entry: FileEntry) => {
    event.preventDefault();
    event.stopPropagation();
    setCtxMenu({ x: event.clientX, y: event.clientY, entry });
  }, []);

  const closeCtxMenu = useCallback(() => setCtxMenu(null), []);

  const macPlatform = isMacPlatform();
  const revealLabel = t(macPlatform ? 'contextMenu.openInFinder' : 'contextMenu.openInExplorer');

  const ctxItems: ProjectTreeMenuItem[] = useMemo(() => {
    if (!ctxMenu) return [];
    const { entry } = ctxMenu;
    const items: ProjectTreeMenuItem[] = [];

    if (!entry) {
      items.push({
        type: 'item',
        label: t('contextMenu.newFile'),
        icon: 'newDocument',
        onClick: () => {
          setCreatingIn('/');
          setCreatingType('file');
          setExpandedPaths((prev) => new Set(prev).add('/'));
        },
      });
      items.push({
        type: 'item',
        label: t('contextMenu.newFolder'),
        icon: 'newFolder',
        onClick: () => {
          setCreatingIn('/');
          setCreatingType('folder');
          setExpandedPaths((prev) => new Set(prev).add('/'));
        },
      });
      items.push({ type: 'separator' });
      items.push({
        type: 'item',
        label: revealLabel,
        icon: 'openFolder',
        onClick: () => {
          const dir = currentProject?.path;
          if (dir) callDesktopOptional('system', 'openPath', dir);
        },
      });
      return items;
    }

    if (entry.isDir) {
      items.push({
        type: 'item',
        label: t('contextMenu.newFile'),
        icon: 'newDocument',
        onClick: () => {
          setCreatingIn(entry.path);
          setCreatingType('file');
          setExpandedPaths((prev) => new Set(prev).add(entry.path));
        },
      });
      items.push({
        type: 'item',
        label: t('contextMenu.newFolder'),
        icon: 'newFolder',
        onClick: () => {
          setCreatingIn(entry.path);
          setCreatingType('folder');
          setExpandedPaths((prev) => new Set(prev).add(entry.path));
        },
      });
      items.push({ type: 'separator' });
    }

    if (entry.path !== '/') {
      items.push({
        type: 'item',
        label: t('contextMenu.rename'),
        icon: 'edit',
        onClick: () => setRenamingPath(entry.path),
      });
      const relPath = normalizeRelativePathForCompare(entry.path, { basePath: projectPath });
      const isChapterEntry = entry.isDir
        ? /^chapters$/i.test(relPath)
        : /^chapters\/.+\.md$/i.test(relPath);
      if (!isChapterEntry) {
        items.push({
          type: 'item',
          label: t('contextMenu.delete'),
          icon: 'delete',
          danger: true,
          onClick: async () => {
            const capturedPath = projectPath;
            const confirmed = await useConfirmStore.getState().requestConfirm({
              title: entry.isDir
                ? t('projectTree.deleteDirTitle')
                : t('projectTree.deleteFileTitle'),
              message: entry.isDir
                ? t('projectTree.deleteConfirmDir', { name: entry.name })
                : t('projectTree.deleteConfirmFile', { name: entry.name }),
              confirmLabel: t('common.delete'),
              variant: 'danger',
            });
            if (!confirmed || !capturedPath || !isCurrentProject(capturedPath)) return;
            const fullPath = normalizePath(`${capturedPath}${entry.path}`);
            const ok = await callDesktopOptional('fs', 'deleteEntry', `${capturedPath}${entry.path}`);
            if (!isCurrentProject(capturedPath)) return;
            if (ok === false) {
              useToastStore.getState().showToast(t('projectTree.deleteFailed'), 'error');
              return;
            }
            // Close open tabs under deleted path so a ghost tab cannot re-create it on save.
            closeFilesUnder(fullPath);
            setFileTree((prev) => (prev ? removeNode(prev, entry.path) : prev));
          },
        });
      }
      items.push({ type: 'separator' });
    }

    items.push({
      type: 'item',
      label: revealLabel,
      icon: 'openFolder',
      onClick: () => {
        const dir = currentProject?.path;
        if (!dir) return;
        const fullPath = entry.path === '/' ? dir : `${dir}${entry.path}`;
        if (entry.isDir) callDesktopOptional('system', 'openPath', fullPath);
        else callDesktopOptional('system', 'showItemInFolder', fullPath);
      },
    });

    return items;
  }, [ctxMenu, t, revealLabel, currentProject, projectPath, closeFilesUnder, isCurrentProject]);

  const handleRenameConfirm = useCallback(
    async (oldPath: string, newName: string) => {
      const capturedPath = projectPath;
      const trimmed = newName.trim();
      const parentDir = oldPath.substring(0, oldPath.lastIndexOf('/')) || '/';
      const newRelative = parentDir === '/' ? `/${trimmed}` : `${parentDir}/${trimmed}`;
      // No-op rename (same name) — just close the editor.
      if (newRelative === oldPath) {
        setRenamingPath(null);
        return;
      }
      // Reject invalid names and collisions with an existing sibling.
      if (!trimmed || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) {
        useToastStore.getState().showToast(t('projectTree.invalidName'), 'error');
        return;
      }
      if (findNode(fileTree, newRelative)) {
        useToastStore.getState().showToast(t('projectTree.nameExists', { name: trimmed }), 'error');
        return;
      }
      if (capturedPath) {
        const oldFull = normalizePath(`${capturedPath}${oldPath}`);
        const newFull = normalizePath(`${capturedPath}${newRelative}`);
        const ok = await callDesktopOptional('fs', 'renameEntry', oldFull, newFull);
        if (!isCurrentProject(capturedPath)) return;
        if (ok === false) {
          useToastStore.getState().showToast(t('projectTree.renameFailed'), 'error');
          setRenamingPath(null);
          return;
        }
        // Rebase open tabs (incl. files nested under a renamed directory) and split.
        renameOpenFile(oldFull, newFull, trimmed);
      }
      setFileTree((prev) => (prev ? renameNode(prev, oldPath, trimmed) : prev));
      setRenamingPath(null);
    },
    [projectPath, fileTree, renameOpenFile, t, isCurrentProject],
  );

  const handleCreateConfirm = useCallback(
    async (name: string) => {
      const capturedPath = projectPath;
      if (!creatingIn || !creatingType) return;
      const trimmed = name.trim();
      const isDir = creatingType === 'folder';
      // Reject invalid names (separators / traversal) before touching disk.
      if (!trimmed || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) {
        useToastStore.getState().showToast(t('projectTree.invalidName'), 'error');
        return;
      }
      const newPath = creatingIn === '/' ? `/${trimmed}` : `${creatingIn}/${trimmed}`;
      // Pre-check for an existing sibling so we never silently overwrite a file.
      if (findNode(fileTree, newPath)) {
        useToastStore.getState().showToast(t('projectTree.nameExists', { name: trimmed }), 'error');
        return;
      }
      if (capturedPath) {
        const ok = await callDesktopOptional('fs', 'createEntry', `${capturedPath}${newPath}`, isDir);
        if (!isCurrentProject(capturedPath)) return;
        if (ok === false) {
          // Main rejected it (collision/invalid that slipped past the UI check).
          useToastStore.getState().showToast(t('projectTree.createFailed'), 'error');
          setCreatingIn(null);
          setCreatingType(null);
          return;
        }
      }
      const child: FileEntry = {
        name: trimmed,
        path: newPath,
        isDir,
        children: isDir ? [] : undefined,
      };
      setFileTree((prev) => (prev ? insertChild(prev, creatingIn, child) : prev));
      setCreatingIn(null);
      setCreatingType(null);
      // Open the freshly created file so the user can start editing immediately.
      if (!isDir && capturedPath) {
        const fullPath = normalizePath(`${capturedPath}${newPath}`);
        openFile(fullPath, trimmed, '');
      }
    },
    [creatingIn, creatingType, projectPath, fileTree, openFile, t, isCurrentProject],
  );

  const handleCreateCancel = useCallback(() => {
    setCreatingIn(null);
    setCreatingType(null);
  }, []);

  const flatRows = useMemo(
    () => (fileTree ? flattenVisibleTree(fileTree, expandedPaths, creatingIn, creatingType) : []),
    [fileTree, expandedPaths, creatingIn, creatingType],
  );

  if (!currentProject) return null;

  const header = (
    <PanelHeader
      icon={<FluentIcon name="folder" />}
      title={t('projectTree.title')}
      titleAs="div"
      extra={
        <PanelHeaderAction
          className="ptree-header-btn"
          icon={<FluentIcon name="refresh" />}
          label={t('projectTree.refresh')}
          disabled={!fileTree}
          onClick={() => void refreshTree()}
        />
      }
    />
  );

  return (
    <PanelShell as="aside" className="project-tree-panel" aria-label={t('projectTree.ariaLabel')}>
      {header}
      <PanelBody
        ref={treeBodyRef}
        flush
        stateKey={fileTree ? 'ready' : 'loading'}
        className={
          fileTree ? `ptree-list${dragActive ? ' ptree-list--drag-active' : ''}` : undefined
        }
        role={fileTree ? 'tree' : undefined}
        aria-label={fileTree ? t('projectTree.ariaLabel') : undefined}
        onContextMenu={
          fileTree
            ? (event) => {
                event.preventDefault();
                setCtxMenu({ x: event.clientX, y: event.clientY, entry: null });
              }
            : undefined
        }
        onDragOver={
          fileTree
            ? (event) => {
                if (!projectPath) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = 'copy';
                if (!dragActive) setDragActive(true);
              }
            : undefined
        }
        onDragLeave={
          fileTree
            ? (event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node)) {
                  setDragActive(false);
                }
              }
            : undefined
        }
        onDrop={fileTree ? (event) => void handleDrop(event, '/') : undefined}
      >
        {!fileTree ? (
          <PanelLoading rows={6} />
        ) : flatRows.length >= DEFAULT_VIRTUAL_THRESHOLD ? (
          <VirtualList
            as="none"
            items={flatRows}
            scrollElementRef={treeBodyRef}
            estimateSize={26}
            overscan={10}
            threshold={DEFAULT_VIRTUAL_THRESHOLD}
            getItemKey={(row) => row.key}
            renderItem={(row) => (
              <FlatFileTreeRow
                key={row.key}
                row={row}
                expandedPaths={expandedPaths}
                onToggle={handleToggle}
                selectedPath={mainView === 'files' ? activeFilePath : null}
                onSelect={handleSelect}
                dirtyPaths={dirtyPaths}
                onContextMenu={handleContextMenu}
                renamingPath={renamingPath}
                onRenameConfirm={handleRenameConfirm}
                onRenameCancel={() => setRenamingPath(null)}
                onCreateConfirm={handleCreateConfirm}
                onCreateCancel={handleCreateCancel}
                displayNameMap={displayNameMap}
                onDropToFolder={(event, folderPath) => void handleDrop(event, folderPath)}
                t={t}
              />
            )}
          />
        ) : (
          fileTree.map((entry) => (
            <FileTreeNode
              key={entry.path}
              entry={entry}
              expandedPaths={expandedPaths}
              onToggle={handleToggle}
              selectedPath={mainView === 'files' ? activeFilePath : null}
              onSelect={handleSelect}
              dirtyPaths={dirtyPaths}
              onContextMenu={handleContextMenu}
              renamingPath={renamingPath}
              onRenameConfirm={handleRenameConfirm}
              onRenameCancel={() => setRenamingPath(null)}
              creatingIn={creatingIn}
              creatingType={creatingType}
              onCreateConfirm={handleCreateConfirm}
              onCreateCancel={handleCreateCancel}
              displayNameMap={displayNameMap}
              onDropToFolder={(event, folderPath) => void handleDrop(event, folderPath)}
              t={t}
            />
          ))
        )}
      </PanelBody>

      {ctxMenu && (
        <ProjectTreeContextMenu
          x={ctxMenu.x}
          y={ctxMenu.y}
          items={ctxItems}
          onClose={closeCtxMenu}
        />
      )}
    </PanelShell>
  );
}
