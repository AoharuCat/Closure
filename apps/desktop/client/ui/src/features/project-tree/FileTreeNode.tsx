import { useState, type KeyboardEvent } from 'react';
import { Tooltip } from '../../shared/components/Tooltip';
import { FluentIcon } from '../../shared/components/fluent';
import { SpringCollapse } from '../../shared/components/motion';
import { InlineInput } from './InlineInput';
import type { CreatingType, FileEntry } from './types';
import { getDisplayName, getFileIcon } from './treeUtils';

/** Above this threshold, folder expand/collapse skips spring height animation to avoid jank on large books. */
export const FILE_TREE_SPRING_MAX_CHILDREN = 50;

function exceedsSpringBudget(entry: FileEntry, expandedPaths: Set<string>, cap: number): boolean {
  const direct = entry.children;
  if (!direct || direct.length === 0) return false;
  if (direct.length > cap) return true;
  let count = direct.length;
  const stack: FileEntry[] = [...direct];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.isDir && expandedPaths.has(node.path) && node.children?.length) {
      count += node.children.length;
      if (count > cap) return true;
      for (const child of node.children) stack.push(child);
    }
  }
  return false;
}

type FileTreeNodeProps = {
  entry: FileEntry;
  depth?: number;
  isVisible?: boolean;
  expandedPaths: Set<string>;
  onToggle: (path: string) => void;
  selectedPath: string | null;
  onSelect: (entry: FileEntry) => void;
  dirtyPaths: Set<string>;
  onContextMenu: (event: React.MouseEvent, entry: FileEntry) => void;
  renamingPath: string | null;
  onRenameConfirm: (oldPath: string, newName: string) => void;
  onRenameCancel: () => void;
  creatingIn: string | null;
  creatingType: CreatingType;
  onCreateConfirm: (name: string) => void;
  onCreateCancel: () => void;
  displayNameMap: Record<string, string>;
  onDropToFolder: (event: React.DragEvent, folderPath: string) => void;
  t: (key: string) => string;
};

export function FileTreeNode({
  entry,
  depth = 0,
  isVisible = true,
  expandedPaths,
  onToggle,
  selectedPath,
  onSelect,
  dirtyPaths,
  onContextMenu,
  renamingPath,
  onRenameConfirm,
  onRenameCancel,
  creatingIn,
  creatingType,
  onCreateConfirm,
  onCreateCancel,
  displayNameMap,
  onDropToFolder,
  t,
}: FileTreeNodeProps) {
  const paddingLeft = 8 + depth * 16;
  const isExpanded = expandedPaths.has(entry.path);
  const isSelected = entry.path === selectedPath;
  const isDirty = dirtyPaths.has(entry.path);
  const isRenaming = renamingPath === entry.path;
  const isCreatingHere = creatingIn === entry.path;
  const [isDropHover, setIsDropHover] = useState(false);

  const rawName = getDisplayName(entry.name);
  const mappedName = displayNameMap[entry.name] ?? rawName;
  const showTooltip = mappedName !== rawName;

  const handleTreeItemKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) {
      return;
    }
    // Nested treeitems live inside folder treeitems in DOM; only handle events targeting this treeitem.
    if (event.currentTarget !== event.target) return;

    const currentItem = event.currentTarget;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      event.stopPropagation();
      if (entry.isDir) onToggle(entry.path);
      else onSelect(entry);
      return;
    }

    if (
      event.key === 'ArrowDown' ||
      event.key === 'ArrowUp' ||
      event.key === 'Home' ||
      event.key === 'End'
    ) {
      const tree = currentItem.closest('[role="tree"]');
      if (!tree) return;
      const visibleItems = Array.from(
        tree.querySelectorAll<HTMLElement>('[role="treeitem"][data-tree-visible="true"]'),
      );
      const currentIdx = visibleItems.indexOf(currentItem);
      if (currentIdx < 0) return;
      let targetIdx = -1;
      if (event.key === 'ArrowDown') {
        targetIdx = Math.min(visibleItems.length - 1, currentIdx + 1);
      } else if (event.key === 'ArrowUp') {
        targetIdx = Math.max(0, currentIdx - 1);
      } else if (event.key === 'Home') {
        targetIdx = 0;
      } else if (event.key === 'End') {
        targetIdx = visibleItems.length - 1;
      }
      if (targetIdx >= 0 && targetIdx !== currentIdx) {
        event.preventDefault();
        event.stopPropagation();
        visibleItems[targetIdx]?.focus();
      }
      return;
    }

    if (event.key === 'ArrowRight') {
      if (!entry.isDir) return;
      event.preventDefault();
      event.stopPropagation();
      if (!isExpanded) {
        onToggle(entry.path);
      } else {
        const firstChild = currentItem.querySelector<HTMLElement>(
          '[role="group"] [role="treeitem"][data-tree-visible="true"]',
        );
        firstChild?.focus();
      }
      return;
    }

    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      event.stopPropagation();
      if (entry.isDir && isExpanded) {
        onToggle(entry.path);
      } else {
        const parentItem = currentItem.parentElement?.closest<HTMLElement>(
          '[role="treeitem"][data-tree-visible="true"]',
        );
        parentItem?.focus();
      }
    }
  };

  if (entry.isDir) {
    const skipSpring = exceedsSpringBudget(entry, expandedPaths, FILE_TREE_SPRING_MAX_CHILDREN);
    const childrenContent = (
      <>
        {entry.children?.map((child) => (
          <FileTreeNode
            key={child.path}
            entry={child}
            depth={depth + 1}
            isVisible={isVisible && isExpanded}
            expandedPaths={expandedPaths}
            onToggle={onToggle}
            selectedPath={selectedPath}
            onSelect={onSelect}
            dirtyPaths={dirtyPaths}
            onContextMenu={onContextMenu}
            renamingPath={renamingPath}
            onRenameConfirm={onRenameConfirm}
            onRenameCancel={onRenameCancel}
            creatingIn={creatingIn}
            creatingType={creatingType}
            onCreateConfirm={onCreateConfirm}
            onCreateCancel={onCreateCancel}
            displayNameMap={displayNameMap}
            onDropToFolder={onDropToFolder}
            t={t}
          />
        ))}
        {isCreatingHere && (
          <div className="ptree-node ptree-file" style={{ paddingLeft: paddingLeft + 16 }}>
            <FluentIcon
              name={creatingType === 'folder' ? 'folder' : 'document'}
              className="ptree-icon"
            />
            <InlineInput defaultValue="" onConfirm={onCreateConfirm} onCancel={onCreateCancel} />
          </div>
        )}
        {!isCreatingHere && entry.children?.length === 0 && (
          <div className="ptree-node ptree-empty" style={{ paddingLeft: paddingLeft + 16 }}>
            <span className="ptree-label ptree-label-muted">{t('projectTree.empty')}</span>
          </div>
        )}
      </>
    );

    return (
      <div
        className="ptree-group"
        role="treeitem"
        aria-expanded={isExpanded}
        aria-selected={isSelected}
        tabIndex={isVisible ? 0 : -1}
        data-tree-visible={isVisible ? 'true' : 'false'}
        data-tree-path={entry.path}
        onKeyDown={handleTreeItemKeyDown}
      >
        <div
          className={`ptree-node ptree-folder${isSelected ? ' is-active' : ''}${isDropHover ? ' is-drop-target' : ''}`}
          style={{ paddingLeft }}
          onClick={() => onToggle(entry.path)}
          onContextMenu={(event) => onContextMenu(event, entry)}
          onDragEnter={(event) => {
            event.preventDefault();
            event.stopPropagation();
            setIsDropHover(true);
          }}
          onDragOver={(event) => {
            event.preventDefault();
            event.stopPropagation();
            event.dataTransfer.dropEffect = 'copy';
          }}
          onDragLeave={(event) => {
            event.stopPropagation();
            if (!event.currentTarget.contains(event.relatedTarget as Node)) {
              setIsDropHover(false);
            }
          }}
          onDrop={(event) => {
            setIsDropHover(false);
            onDropToFolder(event, entry.path);
          }}
        >
          <FluentIcon
            name="chevronRight"
            className={`ptree-chevron${isExpanded ? ' is-open' : ''}`}
          />
          <FluentIcon name={getFileIcon(entry.name, true, isExpanded)} className="ptree-icon" />
          {isRenaming ? (
            <InlineInput
              defaultValue={getDisplayName(entry.name)}
              onConfirm={(value) => onRenameConfirm(entry.path, value)}
              onCancel={onRenameCancel}
            />
          ) : showTooltip ? (
            <Tooltip label={rawName} placement="right">
              <span className="ptree-label">{mappedName}</span>
            </Tooltip>
          ) : (
            <span className="ptree-label">{mappedName}</span>
          )}
        </div>
        {skipSpring ? (
          isExpanded ? (
            <div className="ptree-children-static" role="group" data-ptree-motion="static">
              <div className="ptree-children-inner">{childrenContent}</div>
            </div>
          ) : null
        ) : (
          <SpringCollapse
            open={isExpanded}
            role="group"
            className="ptree-children-spring"
            contentClassName="ptree-children-inner"
            data-ptree-motion="spring"
          >
            {childrenContent}
          </SpringCollapse>
        )}
      </div>
    );
  }

  return (
    <div
      className={`ptree-node ptree-file${isSelected ? ' is-active' : ''}`}
      style={{ paddingLeft }}
      role="treeitem"
      aria-selected={isSelected}
      tabIndex={isVisible ? 0 : -1}
      data-tree-visible={isVisible ? 'true' : 'false'}
      data-tree-path={entry.path}
      onClick={() => onSelect(entry)}
      onKeyDown={handleTreeItemKeyDown}
      onContextMenu={(event) => onContextMenu(event, entry)}
    >
      <FluentIcon name={getFileIcon(entry.name, false, false)} className="ptree-icon" />
      {isRenaming ? (
        <InlineInput
          defaultValue={entry.name}
          onConfirm={(value) => onRenameConfirm(entry.path, value)}
          onCancel={onRenameCancel}
        />
      ) : showTooltip ? (
        <Tooltip label={rawName} placement="right">
          <span className="ptree-label">{mappedName}</span>
        </Tooltip>
      ) : (
        <span className="ptree-label">{mappedName}</span>
      )}
      {isDirty && !isRenaming && (
        <span className="ptree-dirty-dot" aria-label={t('projectTree.unsaved')}>
          •
        </span>
      )}
    </div>
  );
}

export type FlatTreeRow =
  | { kind: 'node'; key: string; entry: FileEntry; depth: number; parentPath: string | null }
  | { kind: 'create'; key: string; parentPath: string; depth: number; creatingType: CreatingType }
  | { kind: 'empty'; key: string; parentPath: string; depth: number };

/** Flatten expanded tree entries in pre-order for `<VirtualList>` on large books. */
export function flattenVisibleTree(
  entries: readonly FileEntry[],
  expandedPaths: ReadonlySet<string>,
  creatingIn: string | null,
  creatingType: CreatingType,
): FlatTreeRow[] {
  const out: FlatTreeRow[] = [];
  const walk = (list: readonly FileEntry[], depth: number, parentPath: string | null) => {
    for (const entry of list) {
      out.push({ kind: 'node', key: `node:${entry.path}`, entry, depth, parentPath });
      if (entry.isDir && expandedPaths.has(entry.path)) {
        if (entry.children && entry.children.length > 0) {
          walk(entry.children, depth + 1, entry.path);
        }
        if (creatingIn === entry.path) {
          out.push({
            kind: 'create',
            key: `create:${entry.path}`,
            parentPath: entry.path,
            depth: depth + 1,
            creatingType,
          });
        } else if (entry.children?.length === 0) {
          out.push({
            kind: 'empty',
            key: `empty:${entry.path}`,
            parentPath: entry.path,
            depth: depth + 1,
          });
        }
      }
    }
  };
  walk(entries, 0, null);
  return out;
}

export function FlatFileTreeRow({
  row,
  expandedPaths,
  onToggle,
  selectedPath,
  onSelect,
  dirtyPaths,
  onContextMenu,
  renamingPath,
  onRenameConfirm,
  onRenameCancel,
  onCreateConfirm,
  onCreateCancel,
  displayNameMap,
  onDropToFolder,
  t,
}: Omit<FileTreeNodeProps, 'entry' | 'depth' | 'isVisible' | 'creatingIn' | 'creatingType'> & {
  row: FlatTreeRow;
}) {
  const [isDropHover, setIsDropHover] = useState(false);
  const paddingLeft = 8 + row.depth * 16;

  if (row.kind === 'create') {
    return (
      <div className="ptree-node ptree-file" style={{ paddingLeft }}>
        <FluentIcon
          name={row.creatingType === 'folder' ? 'folder' : 'document'}
          className="ptree-icon"
        />
        <InlineInput defaultValue="" onConfirm={onCreateConfirm} onCancel={onCreateCancel} />
      </div>
    );
  }
  if (row.kind === 'empty') {
    return (
      <div className="ptree-node ptree-empty" style={{ paddingLeft }}>
        <span className="ptree-label ptree-label-muted">{t('projectTree.empty')}</span>
      </div>
    );
  }

  const { entry } = row;
  const isExpanded = expandedPaths.has(entry.path);
  const isSelected = entry.path === selectedPath;
  const isDirty = dirtyPaths.has(entry.path);
  const isRenaming = renamingPath === entry.path;
  const rawName = getDisplayName(entry.name);
  const mappedName = displayNameMap[entry.name] ?? rawName;
  const showTooltip = mappedName !== rawName;

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement)
      return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (entry.isDir) onToggle(entry.path);
      else onSelect(entry);
      return;
    }
    if (event.key === 'ArrowRight' && entry.isDir && !isExpanded) {
      event.preventDefault();
      onToggle(entry.path);
      return;
    }
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      if (entry.isDir && isExpanded) {
        onToggle(entry.path);
      } else if (row.parentPath) {
        const tree = event.currentTarget.closest('[role="tree"]');
        tree
          ?.querySelector<HTMLElement>(
            `[role="treeitem"][data-tree-path="${CSS.escape(row.parentPath)}"]`,
          )
          ?.focus();
      }
      return;
    }
    if (
      event.key === 'ArrowDown' ||
      event.key === 'ArrowUp' ||
      event.key === 'Home' ||
      event.key === 'End'
    ) {
      const tree = event.currentTarget.closest('[role="tree"]');
      if (!tree) return;
      const visible = Array.from(
        tree.querySelectorAll<HTMLElement>('[role="treeitem"][data-tree-visible="true"]'),
      );
      const idx = visible.indexOf(event.currentTarget);
      if (idx < 0) return;
      const nextIdx =
        event.key === 'ArrowDown'
          ? Math.min(visible.length - 1, idx + 1)
          : event.key === 'ArrowUp'
            ? Math.max(0, idx - 1)
            : event.key === 'Home'
              ? 0
              : visible.length - 1;
      if (nextIdx !== idx) {
        event.preventDefault();
        visible[nextIdx]?.focus();
      }
    }
  };

  return (
    <div
      className={`ptree-node ${entry.isDir ? 'ptree-folder' : 'ptree-file'}${isSelected ? ' is-active' : ''}${isDropHover ? ' is-drop-target' : ''}`}
      style={{ paddingLeft }}
      role="treeitem"
      aria-level={row.depth + 1}
      aria-expanded={entry.isDir ? isExpanded : undefined}
      aria-selected={isSelected}
      tabIndex={0}
      data-tree-visible="true"
      data-tree-path={entry.path}
      onClick={() => (entry.isDir ? onToggle(entry.path) : onSelect(entry))}
      onKeyDown={handleKeyDown}
      onContextMenu={(event) => onContextMenu(event, entry)}
      onDragEnter={
        entry.isDir
          ? (e) => {
              e.preventDefault();
              e.stopPropagation();
              setIsDropHover(true);
            }
          : undefined
      }
      onDragOver={
        entry.isDir
          ? (e) => {
              e.preventDefault();
              e.stopPropagation();
              e.dataTransfer.dropEffect = 'copy';
            }
          : undefined
      }
      onDragLeave={
        entry.isDir
          ? (e) => {
              e.stopPropagation();
              if (!e.currentTarget.contains(e.relatedTarget as Node)) setIsDropHover(false);
            }
          : undefined
      }
      onDrop={
        entry.isDir
          ? (e) => {
              setIsDropHover(false);
              onDropToFolder(e, entry.path);
            }
          : undefined
      }
    >
      {entry.isDir && (
        <FluentIcon
          name="chevronRight"
          className={`ptree-chevron${isExpanded ? ' is-open' : ''}`}
        />
      )}
      <FluentIcon name={getFileIcon(entry.name, entry.isDir, isExpanded)} className="ptree-icon" />
      {isRenaming ? (
        <InlineInput
          defaultValue={entry.isDir ? getDisplayName(entry.name) : entry.name}
          onConfirm={(value) => onRenameConfirm(entry.path, value)}
          onCancel={onRenameCancel}
        />
      ) : showTooltip ? (
        <Tooltip label={rawName} placement="right">
          <span className="ptree-label">{mappedName}</span>
        </Tooltip>
      ) : (
        <span className="ptree-label">{mappedName}</span>
      )}
      {!entry.isDir && isDirty && !isRenaming && (
        <span className="ptree-dirty-dot" aria-label={t('projectTree.unsaved')}>
          •
        </span>
      )}
    </div>
  );
}
