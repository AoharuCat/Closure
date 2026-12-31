import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ImageRegular } from '@fluentui/react-icons';
import { useAppStore } from '../../shared/store/appStore';
import { useShallow } from 'zustand/react/shallow';
import { useI18n } from '../../shared/i18n/useI18n';
import { ContextMenu, type ContextMenuItem } from '../../shared/components/ContextMenu';
import { Button, FluentIcon, Tooltip, type FluentIconName } from '../../shared/components/fluent';
import { NavIndicator } from '../../shared/components/NavIndicator';
import { isMacPlatform } from '../../shared/platform/macosShortcuts';
import { useRetainedOpenValue } from '../../shared/hooks/useDialogExitLifecycle';
import { ConfirmCloseDialog } from './ConfirmCloseDialog';
import type { FileTab } from '../../shared/store/fileTabsSlice';
import './file-editor/editor-overhaul.css';
import { callDesktopOptional } from '../../shared/api/callDesktop';

/**
 * F5（09-27-fluent2）：tab 类型图标——旧 Material ligature（data_object/article/draft）的
 * Fluent 等价映射；图片类直取 @fluentui/react-icons Regular 态（barrel 无 image 语义名）。
 */
function renderTabIcon(tab: FileTab): ReactNode {
  // CR-5（F5 三层 CR）：嗅探小写化（.PNG 大写此前落 document 误分类）+ 补 .jpeg/.gif/.avif。
  const lower = tab.name.toLowerCase();
  if (/\.(png|jpe?g|gif|webp|avif)$/.test(lower)) {
    return <ImageRegular aria-hidden="true" />;
  }
  const semantic: FluentIconName =
    lower.endsWith('.yaml') || lower.endsWith('.yml') ? 'code' : 'document';
  return <FluentIcon name={semantic} />;
}

type CtxMenuState = { x: number; y: number; tab: FileTab } | null;

export function FileTabBar() {
  const {
    openFiles,
    activeFilePath,
    openFile,
    closeFile: _closeFile,
    requestCloseFile,
    cancelCloseConfirm,
    closeOtherFiles,
    closeFilesToRight,
    reopenLastClosedFile,
    pendingCloseConfirm,
    hasRecentlyClosed,
    locale,
    pinnedPaths,
    togglePinTab,
    reorderTabs,
    setSplit,
    splitDirection,
  } = useAppStore(
    useShallow((s) => ({
      openFiles: s.openFiles,
      activeFilePath: s.activeFilePath,
      openFile: s.openFile,
      closeFile: s.closeFile,
      requestCloseFile: s.requestCloseFile,
      cancelCloseConfirm: s.cancelCloseConfirm,
      closeOtherFiles: s.closeOtherFiles,
      closeFilesToRight: s.closeFilesToRight,
      reopenLastClosedFile: s.reopenLastClosedFile,
      pendingCloseConfirm: s.pendingCloseConfirm,
      hasRecentlyClosed: s.recentlyClosed.length > 0,
      locale: s.resolvedLocale,
      pinnedPaths: s.pinnedPaths,
      togglePinTab: s.togglePinTab,
      reorderTabs: s.reorderTabs,
      setSplit: s.setSplit,
      splitDirection: s.splitDirection,
    })),
  );
  const { t } = useI18n(locale);

  const [ctx, setCtx] = useState<CtxMenuState>(null);
  const dragIndexRef = useRef<number | null>(null);
  const [dropTarget, setDropTarget] = useState<number | null>(null);
  const tabBarRef = useRef<HTMLElement | null>(null);
  const [overflowEnd, setOverflowEnd] = useState(false);

  const syncOverflow = useCallback(() => {
    const el = tabBarRef.current;
    setOverflowEnd(Boolean(el && el.scrollWidth - el.clientWidth - el.scrollLeft > 2));
  }, []);

  useEffect(() => {
    syncOverflow();
    const el = tabBarRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(syncOverflow);
    ro.observe(el);
    return () => ro.disconnect();
  }, [openFiles, syncOverflow]);

  if (openFiles.length === 0 && !pendingCloseConfirm) return null;

  const handleCloseClick = (e: React.MouseEvent, tab: FileTab) => {
    e.stopPropagation();
    requestCloseFile(tab.path);
  };

  const handleContextMenu = (e: React.MouseEvent, tab: FileTab) => {
    e.preventDefault();
    setCtx({ x: e.clientX, y: e.clientY, tab });
  };

  const buildCtxItems = (tab: FileTab): ContextMenuItem[] => [
    {
      type: 'item',
      label: pinnedPaths.has(tab.path) ? t('writing.fileTab.unpin') : t('writing.fileTab.pin'),
      icon: 'push_pin',
      onClick: () => togglePinTab(tab.path),
    },
    { type: 'separator' },
    {
      type: 'item',
      label: t('fileEditor.close'),
      icon: 'close',
      onClick: () => requestCloseFile(tab.path),
    },
    {
      type: 'item',
      label: t('fileEditor.closeOthers'),
      icon: 'tab',
      disabled: openFiles.length <= 1,
      onClick: () => closeOtherFiles(tab.path),
    },
    {
      type: 'item',
      label: t('fileEditor.closeToRight'),
      icon: 'last_page',
      disabled: openFiles[openFiles.length - 1]?.path === tab.path,
      onClick: () => closeFilesToRight(tab.path),
    },
    { type: 'separator' },
    {
      type: 'item',
      label: t('fileEditor.reopenClosed'),
      icon: 'history',
      disabled: !hasRecentlyClosed,
      onClick: () => {
        void reopenLastClosedFile();
      },
    },
    { type: 'separator' },
    {
      type: 'item',
      label: t('fileEditor.copyPath'),
      icon: 'content_copy',
      onClick: () => {
        void navigator.clipboard?.writeText?.(tab.path);
      },
    },
    {
      type: 'item',
      label: t(isMacPlatform() ? 'fileEditor.showInFinder' : 'fileEditor.showInExplorer'),
      icon: 'folder_open',
      onClick: () => {
        callDesktopOptional('system', 'showItemInFolder', tab.path);
      },
    },
    { type: 'separator' },
    {
      type: 'item',
      label: t('writing.fileTab.splitRight'),
      icon: 'vertical_split',
      onClick: () => setSplit('horizontal', tab.path),
    },
    {
      type: 'item',
      label: t('writing.fileTab.splitDown'),
      icon: 'horizontal_split',
      onClick: () => setSplit('vertical', tab.path),
    },
    { type: 'separator' },
    {
      type: 'item',
      label: t('writing.fileTab.splitOutline'),
      icon: 'view_sidebar',
      onClick: () => setSplit('outline'),
    },
  ];

  // W2（design §7.1 / R5.3）：选中标签的横向滑动指示条。前序标签的宽度会随脏标记 / 固定 /
  // 重排变化而推动选中标签位移（选中标签自身尺寸不变，ResizeObserver 看不到），所以键里
  // 带上全部标签的顺序与这些会改宽度的标记。
  const indicatorKey = `${activeFilePath ?? ''}|${openFiles.map((f) => `${f.path}:${f.kind === 'text' && f.content !== f.savedContent ? 1 : 0}${pinnedPaths.has(f.path) ? 'p' : ''}`).join(',')}`;

  const confirmTab = pendingCloseConfirm
    ? openFiles.find((f) => f.path === pendingCloseConfirm)
    : null;
  const confirmTabRetained = useRetainedOpenValue(confirmTab);

  return (
    <>
      {openFiles.length > 0 && (
        <div className="file-tab-bar-wrapper">
          <nav
            ref={tabBarRef}
            className={`file-tab-bar${overflowEnd ? ' has-overflow-end' : ''}`}
            data-overflow-end={overflowEnd ? 'true' : undefined}
            role="tablist"
            aria-label={t('editor.openFiles')}
            onScroll={syncOverflow}
            onWheel={(e) => {
              // Translate vertical wheel into horizontal scroll so the mouse
              // wheel can reveal off-screen tabs. Only intercept when the row
              // actually overflows and the gesture has no native horizontal
              // intent (trackpad / Shift+wheel already scroll sideways).
              const el = e.currentTarget;
              if (el.scrollWidth <= el.clientWidth) return;
              if (e.deltaX !== 0) return;
              el.scrollLeft += e.deltaY;
            }}
          >
            {openFiles.map((file, index) => {
              const isActive = file.path === activeFilePath;
              const isDirty = file.kind === 'text' && file.content !== file.savedContent;
              const isPinned = pinnedPaths.has(file.path);
              return (
                <div
                  key={file.path}
                  className={`file-tab${isActive ? ' file-tab-active' : ''}${isPinned ? ' file-tab-pinned' : ''}${dropTarget === index ? ' file-tab-drop-target' : ''}`}
                  role="tab"
                  aria-selected={isActive}
                  tabIndex={isActive ? 0 : -1}
                  draggable
                  onDragStart={() => {
                    dragIndexRef.current = index;
                  }}
                  onDragOver={(e) => {
                    e.preventDefault();
                    setDropTarget(index);
                  }}
                  onDragLeave={() => setDropTarget(null)}
                  onDrop={() => {
                    if (dragIndexRef.current !== null && dragIndexRef.current !== index) {
                      reorderTabs(dragIndexRef.current, index);
                    }
                    dragIndexRef.current = null;
                    setDropTarget(null);
                  }}
                  onDragEnd={() => {
                    dragIndexRef.current = null;
                    setDropTarget(null);
                  }}
                  onClick={() =>
                    openFile(file.path, file.name, file.content, {
                      kind: file.kind,
                      dataUrl: file.dataUrl,
                    })
                  }
                  onContextMenu={(e) => handleContextMenu(e, file)}
                  onAuxClick={(e) => {
                    if (e.button === 1) handleCloseClick(e, file);
                  }}
                >
                  {isPinned && <FluentIcon name="pin" className="file-tab-pin-icon" />}
                  <span className="file-tab-icon" aria-hidden="true">
                    {renderTabIcon(file)}
                  </span>
                  <span className="file-tab-name">{file.name}</span>
                  {isDirty && (
                    <span className="file-tab-dirty" aria-label={t('editor.unsaved')}>
                      ●
                    </span>
                  )}
                  {!isPinned && (
                    <Button
                      appearance="transparent"
                      size="small"
                      type="button"
                      className="file-tab-close"
                      aria-label={t('editor.closeTab', { name: file.name })}
                      onClick={(e) => handleCloseClick(e, file)}
                    >
                      <FluentIcon name="close" />
                    </Button>
                  )}
                </div>
              );
            })}
            <NavIndicator
              className="file-tab-indicator"
              orientation="horizontal"
              length="fill"
              selector='[role="tab"][aria-selected="true"]'
              selectionKey={indicatorKey}
            />
          </nav>
          <div className="file-tab-bar-actions">
            {splitDirection === 'none' && (
              <>
                <Tooltip label={t('writing.fileTab.splitRight')}>
                  <Button
                    size="small"
                    appearance="subtle"
                    className="file-tab-bar-fluent-btn"
                    icon={<FluentIcon name="splitVertical" />}
                    aria-label={t('writing.fileTab.splitRight')}
                    data-split-action="split-right"
                    data-icon-name="splitVertical"
                    onClick={() => setSplit('horizontal', activeFilePath ?? openFiles[0]?.path)}
                  />
                </Tooltip>
                <Tooltip label={t('writing.fileTab.splitDown')}>
                  <Button
                    size="small"
                    appearance="subtle"
                    className="file-tab-bar-fluent-btn"
                    icon={<FluentIcon name="splitHorizontal" />}
                    aria-label={t('writing.fileTab.splitDown')}
                    data-split-action="split-down"
                    data-icon-name="splitHorizontal"
                    onClick={() => setSplit('vertical', activeFilePath ?? openFiles[0]?.path)}
                  />
                </Tooltip>
                <Tooltip label={t('writing.fileTab.splitOutline')}>
                  <Button
                    size="small"
                    appearance="subtle"
                    className="file-tab-bar-fluent-btn"
                    icon={<FluentIcon name="book" />}
                    aria-label={t('writing.fileTab.splitOutline')}
                    data-split-action="split-outline"
                    data-icon-name="book"
                    onClick={() => setSplit('outline')}
                  />
                </Tooltip>
              </>
            )}
            {splitDirection === 'outline' && (
              <Tooltip label={t('writing.fileTab.closeOutlineSplit')}>
                <Button
                  size="small"
                  appearance="subtle"
                  className="file-tab-bar-fluent-btn"
                  icon={<FluentIcon name="sidebar" />}
                  aria-label={t('writing.fileTab.closeOutlineSplit')}
                  data-split-action="close-outline"
                  data-icon-name="sidebar"
                  onClick={() => setSplit('none')}
                />
              </Tooltip>
            )}
            {splitDirection !== 'none' && splitDirection !== 'outline' && (
              <Tooltip label={t('writing.fileTab.closeSplit')}>
                <Button
                  size="small"
                  appearance="subtle"
                  className="file-tab-bar-fluent-btn"
                  icon={<FluentIcon name="close" />}
                  aria-label={t('writing.fileTab.closeSplit')}
                  data-split-action="close-split"
                  data-icon-name="close"
                  onClick={() => setSplit('none')}
                />
              </Tooltip>
            )}
          </div>
        </div>
      )}

      {ctx && (
        <ContextMenu
          x={ctx.x}
          y={ctx.y}
          items={buildCtxItems(ctx.tab)}
          onClose={() => setCtx(null)}
        />
      )}

      {confirmTabRetained.mounted && confirmTabRetained.value && (
        <ConfirmCloseDialog
          open={confirmTabRetained.open}
          fileName={confirmTabRetained.value.name}
          filePath={confirmTabRetained.value.path}
          onClose={cancelCloseConfirm}
        />
      )}
    </>
  );
}
