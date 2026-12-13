import { useEffect, type MutableRefObject, type RefObject } from 'react';
import { useConfirmStore } from '../../shared/store/confirmStore';
import {
  registerEditorHistoryHandler,
  type EditorHistoryAction,
} from '../../shared/store/editorCommandSlice';
import { hasActiveBlockingModal, useModalStackStore } from '../../shared/store/modalStackStore';
import { OUTLINE_UNDO_SCOPE } from './outlinePanelModel';

/**
 * 判断键盘事件目标是否处于原生文本输入/富文本可编辑区域内：
 * 页面级 Ctrl+Z / Ctrl+Y / Cmd+Z 必须向 `<input>`、`<textarea>`、`[contenteditable="true"]` 让出原生撤销栈。
 */
export function isOutlineEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA') return true;
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  return target.closest('input, textarea, [contenteditable="true"], [contenteditable=""]') !== null;
}

function isOutlineHistoryModalBlocked(): boolean {
  return (
    useModalStackStore.getState().hasAnyModal() ||
    useConfirmStore.getState().confirmOpen ||
    hasActiveBlockingModal()
  );
}

export interface OutlineHistoryBindingParams {
  hydrated: boolean;
  rootRef: RefObject<HTMLDivElement | null>;
  isSandboxRef: MutableRefObject<boolean>;
  canUndoRef: MutableRefObject<boolean>;
  canRedoRef: MutableRefObject<boolean>;
  flushRef: MutableRefObject<() => void>;
  undoFieldRef: MutableRefObject<(scope?: typeof OUTLINE_UNDO_SCOPE) => void>;
  redoFieldRef: MutableRefObject<(scope?: typeof OUTLINE_UNDO_SCOPE) => void>;
}

/**
 * 统一挂载大纲页的键盘撤销/重做（捕获期 keydown）与原生菜单/TopBar 历史处理器
 * (`registerEditorHistoryHandler`)，确保 macOS `Cmd+Z` / `Shift+Cmd+Z` 与 Windows
 * 路径共享完全一致的模态栈、沙盒、焦点守卫与 `OUTLINE_UNDO_SCOPE` 防抖冲刷逻辑。
 */
export function useOutlineHistoryBinding({
  hydrated,
  rootRef,
  isSandboxRef,
  canUndoRef,
  canRedoRef,
  flushRef,
  undoFieldRef,
  redoFieldRef,
}: OutlineHistoryBindingParams): void {
  useEffect(() => {
    if (!hydrated) return;

    const runScopedAction = (action: EditorHistoryAction): boolean => {
      if (isOutlineHistoryModalBlocked()) return false;
      if (isOutlineEditableTarget(typeof document !== 'undefined' ? document.activeElement : null))
        return false;
      if (isSandboxRef.current) return true;
      if (action === 'undo') {
        if (canUndoRef.current) {
          flushRef.current();
          undoFieldRef.current(OUTLINE_UNDO_SCOPE);
        }
        return true;
      }
      if (canRedoRef.current) {
        flushRef.current();
        redoFieldRef.current(OUTLINE_UNDO_SCOPE);
      }
      return true;
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey || e.isComposing) return;
      if (!(e.ctrlKey || e.metaKey)) return;
      const key = e.key.toLowerCase();
      const isUndo = key === 'z' && !e.shiftKey;
      const isRedo = (key === 'z' && e.shiftKey) || (key === 'y' && !e.shiftKey);
      if (!isUndo && !isRedo) return;
      if (isSandboxRef.current) return;
      if (isOutlineHistoryModalBlocked()) return;
      if (isOutlineEditableTarget(e.target) || isOutlineEditableTarget(document.activeElement))
        return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (isUndo && canUndoRef.current) {
        flushRef.current();
        undoFieldRef.current(OUTLINE_UNDO_SCOPE);
      } else if (isRedo && canRedoRef.current) {
        flushRef.current();
        redoFieldRef.current(OUTLINE_UNDO_SCOPE);
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    const unregisterHistory = registerEditorHistoryHandler({
      getContainer: () => rootRef.current,
      focusOnInvoke: false,
      respectReturnValue: true,
      canHandle: (_action, target) => {
        if (isOutlineHistoryModalBlocked()) return false;
        const checkEl = target ?? (typeof document !== 'undefined' ? document.activeElement : null);
        if (isOutlineEditableTarget(checkEl)) return false;
        return true;
      },
      undo: () => runScopedAction('undo'),
      redo: () => runScopedAction('redo'),
    });

    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      unregisterHistory();
    };
  }, [
    hydrated,
    rootRef,
    isSandboxRef,
    canUndoRef,
    canRedoRef,
    flushRef,
    undoFieldRef,
    redoFieldRef,
  ]);
}
