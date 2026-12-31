import { useEffect, useMemo, useRef } from 'react';
import {
  FluentIcon,
  Menu,
  MenuDivider,
  MenuItem,
  MenuList,
  MenuPopover,
  makeStyles,
  mergeClasses,
  tokens,
  type FluentIconName,
} from '../../shared/components/fluent';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { getSessionProject } from '../../shared/store/agentEvents';
import type { NovelChapterMeta } from '../../shared/store/novelChapterSlice';
import { normalizeProjectPathForCompare, sameProjectPath } from '../../shared/store/projectRunBusy';
import { normalizePath } from '../../shared/utils/paths';
import { normalizeRelativePathForCompare } from '../../shared/store/canonicalProjectPath';
import { ensureSafeDeletePortalMounted, useSafeDeleteStore } from '../safe-delete';
import { isSandboxShowcaseMeta } from '../tour/sandboxGuard';

export type ProjectTreeMenuItem =
  | {
      type: 'item';
      label: string;
      icon?: FluentIconName;
      disabled?: boolean;
      danger?: boolean;
      testId?: string;
      onClick: () => void;
    }
  | { type: 'separator' };

type ProjectTreeContextMenuProps = {
  x: number;
  y: number;
  items: ProjectTreeMenuItem[];
  onClose: () => void;
  /** Optional explicit tree path (e.g. '/chapters/ch-01.md'); auto-detected from DOM contextmenu target when omitted. */
  entryPath?: string | null;
};

let lastCapturedTreeContextPath: string | null = null;
let listenerInstalled = false;

function ensureContextTreePathTracker(): void {
  if (listenerInstalled || typeof document === 'undefined') return;
  listenerInstalled = true;
  document.addEventListener(
    'contextmenu',
    (event) => {
      const target = event.target instanceof Element ? event.target : null;
      const treeNode = target?.closest('[data-tree-path]');
      lastCapturedTreeContextPath = treeNode?.getAttribute('data-tree-path') ?? null;
    },
    true,
  );
}

ensureContextTreePathTracker();

function resolveChapterFromTreePath(
  treePath: string | null,
  novelChapters: readonly NovelChapterMeta[],
  projectPath?: string,
): {
  chapterId: string;
  title: string;
  isLatest: boolean;
  isIntermediate: boolean;
} | null {
  if (!treePath) return null;
  const norm = normalizePath(treePath).replace(/^\/+/, '');
  const m = /^chapters\/([^/]+)\.md$/i.exec(norm);
  if (!m) return null;
  const stem = m[1];
  const relKey = normalizeRelativePathForCompare(norm, { basePath: projectPath });

  const matched =
    novelChapters.find((ch) => ch.id === stem) ??
    novelChapters.find((ch) =>
      (ch.sections ?? []).some(
        (sec) =>
          typeof sec.contentFile === 'string' &&
          normalizeRelativePathForCompare(sec.contentFile, { basePath: projectPath }) === relKey,
      ),
    );

  const mainlineChapters = novelChapters.filter(
    (ch) => ch.chapterKind !== 'interlude_bonus' && ch.chapterKind !== 'side_story',
  );
  const pool = mainlineChapters.length > 0 ? mainlineChapters : novelChapters;
  const maxOrder = pool.length > 0 ? Math.max(...pool.map((ch) => ch.sortOrder ?? 0)) : 0;

  if (matched) {
    const isLatest = pool.length <= 1 || (matched.sortOrder ?? 0) >= maxOrder;
    return {
      chapterId: matched.id,
      title: matched.title || stem,
      isLatest,
      isIntermediate: pool.length > 1 && !isLatest,
    };
  }

  return {
    chapterId: stem,
    title: stem,
    isLatest: novelChapters.length === 0,
    isIntermediate: novelChapters.length > 0,
  };
}

const DANGER_ITEM_CLASS = 'closure-menu-item--danger';
const useStyles = makeStyles({
  danger: {
    color: tokens.colorStatusDangerForeground1,
    ':hover': {
      color: tokens.colorStatusDangerForeground1,
      backgroundColor: tokens.colorStatusDangerBackground1,
    },
    ':active': {
      color: tokens.colorStatusDangerForeground1,
      backgroundColor: tokens.colorStatusDangerBackground1,
    },
  },
});

export function ProjectTreeContextMenu({
  x,
  y,
  items,
  onClose,
  entryPath,
}: ProjectTreeContextMenuProps) {
  const styles = useStyles();
  const projectPath = useAppStore((s) => s.currentProject?.path ?? '');
  const isSandboxShowcase = useAppStore((s) => isSandboxShowcaseMeta(s.currentProject));
  const chainRunning = useAppStore((s) => {
    if (!projectPath) return false;
    const anchorSid = s.chainRunAnchorByProject?.[normalizeProjectPathForCompare(projectPath)];
    if (anchorSid && s.chainRunBySession?.[anchorSid]?.status === 'running') return true;
    for (const [sid, run] of Object.entries(s.chainRunBySession ?? {})) {
      if (run?.status === 'running' && sameProjectPath(getSessionProject(sid), projectPath)) {
        return true;
      }
    }
    return false;
  });
  const novelChapters = useAppStore((s) => s.novelChapters);
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);

  const previousFocus = useRef(
    document.activeElement instanceof HTMLElement ? document.activeElement : null,
  );
  const popoverRef = useRef<HTMLDivElement>(null);

  const resolvedTreePath = useMemo(() => {
    if (entryPath !== undefined) return entryPath;
    if (lastCapturedTreeContextPath) return lastCapturedTreeContextPath;
    const hitEl =
      typeof document.elementFromPoint === 'function' ? document.elementFromPoint(x, y) : null;
    const fromPoint = hitEl?.closest?.('[data-tree-path]')?.getAttribute('data-tree-path');
    if (fromPoint) return fromPoint;
    return (
      previousFocus.current?.closest?.('[data-tree-path]')?.getAttribute('data-tree-path') ?? null
    );
  }, [entryPath, x, y]);

  const target = useMemo(
    () => ({ getBoundingClientRect: () => DOMRect.fromRect({ x, y, width: 0, height: 0 }) }),
    [x, y],
  );

  const mergedItems = useMemo<ProjectTreeMenuItem[]>(() => {
    if (!projectPath) return items;

    const extra: ProjectTreeMenuItem[] = [];
    const chapterTarget = resolveChapterFromTreePath(resolvedTreePath, novelChapters, projectPath);
    const normalizedTreePath =
      resolvedTreePath !== null
        ? normalizeRelativePathForCompare(resolvedTreePath, { basePath: projectPath })
        : null;
    const isChaptersDir = normalizedTreePath === 'chapters';
    const isRootDir = normalizedTreePath === '' || resolvedTreePath === '/';

    const chapterActionDisabled = isSandboxShowcase || chainRunning;

    if (chapterTarget) {
      extra.push({
        type: 'item',
        label: t('overviewSetup.safeDelete_ctxSafeDeleteChapter'),
        icon: 'shield',
        danger: true,
        disabled: chapterActionDisabled,
        testId: 'ctx-safe-delete-chapter',
        onClick: () => {
          if (chapterActionDisabled) return;
          ensureSafeDeletePortalMounted();
          useSafeDeleteStore.getState().openSafeDelete({
            projectPath,
            target: {
              kind: 'chapter',
              id: chapterTarget.chapterId,
              label: chapterTarget.title,
            },
            isIntermediateChapter: chapterTarget.isIntermediate,
          });
        },
      });
      if (chapterTarget.isLatest) {
        extra.push({
          type: 'item',
          label: t('overviewSetup.safeDelete_ctxRollbackLatestChapter'),
          icon: 'undo',
          danger: true,
          disabled: chapterActionDisabled,
          testId: 'ctx-rollback-latest-chapter',
          onClick: () => {
            if (chapterActionDisabled) return;
            ensureSafeDeletePortalMounted();
            useSafeDeleteStore.getState().openChapterRollback({
              projectPath,
              chapterId: chapterTarget.chapterId,
            });
          },
        });
      }
    } else if (isChaptersDir && novelChapters.length > 0) {
      const latest = [...novelChapters].sort((a, b) => (b.sortOrder ?? 0) - (a.sortOrder ?? 0))[0];
      extra.push({
        type: 'item',
        label: t('overviewSetup.safeDelete_ctxRollbackLatestChapter'),
        icon: 'undo',
        danger: true,
        disabled: chapterActionDisabled,
        testId: 'ctx-rollback-latest-chapter',
        onClick: () => {
          if (chapterActionDisabled) return;
          ensureSafeDeletePortalMounted();
          useSafeDeleteStore.getState().openChapterRollback({
            projectPath,
            chapterId: latest?.id,
          });
        },
      });
    }

    if (chapterTarget || isChaptersDir || isRootDir || entryPath !== undefined) {
      extra.push({
        type: 'item',
        label: t('overviewSetup.safeDelete_ctxOpenTrashDrawer'),
        icon: 'history',
        disabled: isSandboxShowcase,
        testId: 'ctx-open-trash-drawer',
        onClick: () => {
          if (isSandboxShowcase) return;
          ensureSafeDeletePortalMounted();
          useSafeDeleteStore.getState().openTrashDrawer({ projectPath });
        },
      });
    }

    if (extra.length === 0) return items;
    if (items.length === 0) return extra;
    return [...items, { type: 'separator' }, ...extra];
  }, [
    items,
    projectPath,
    isSandboxShowcase,
    chainRunning,
    resolvedTreePath,
    entryPath,
    novelChapters,
    t,
  ]);

  useEffect(() => {
    const popover = popoverRef.current;
    const previousFocusElement = previousFocus.current;
    return () => {
      const active = document.activeElement;
      if (
        previousFocusElement?.isConnected &&
        (active === document.body || popover?.contains(active))
      ) {
        previousFocusElement.focus();
      }
    };
  }, []);

  return (
    <Menu
      open
      positioning={{
        target,
        position: 'below',
        align: 'start',
        fallbackPositions: ['above', 'before', 'after'],
      }}
      onOpenChange={(_, data) => {
        if (!data.open) onClose();
      }}
    >
      <MenuPopover ref={popoverRef}>
        <MenuList>
          {mergedItems.map((item, index) =>
            item.type === 'separator' ? (
              <MenuDivider key={index} />
            ) : (
              <MenuItem
                key={index}
                disabled={item.disabled}
                data-testid={item.testId}
                className={item.danger ? mergeClasses(styles.danger, DANGER_ITEM_CLASS) : undefined}
                icon={
                  item.icon ? <FluentIcon name={item.icon} data-menu-icon={item.icon} /> : undefined
                }
                onClick={() => {
                  if (!item.disabled) {
                    item.onClick();
                    onClose();
                  }
                }}
              >
                {item.label}
              </MenuItem>
            ),
          )}
        </MenuList>
      </MenuPopover>
    </Menu>
  );
}
