import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook } from '@testing-library/react';
import { OutlineEditor } from '../src/features/editor/OutlineEditor';
import {
  OUTLINE_UNDO_SCOPE,
  resetActivePhaseTracking,
} from '../src/features/editor/outlinePanelModel';
import { useGlobalShortcuts } from '../src/shared/hooks/useGlobalShortcuts';
import { useAppStore } from '../src/shared/store/appStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import { useModalStackStore } from '../src/shared/store/modalStackStore';

vi.mock('../src/features/editor/TiptapEditor', () => ({
  TiptapEditor: ({
    content = '',
    onChange,
  }: {
    content?: string;
    onChange?: (value: string) => void;
  }) => (
    <textarea
      aria-label="Mock Tiptap"
      value={content}
      onChange={(e) => onChange?.(e.target.value)}
    />
  ),
}));

function dispatchBodyKey(init: KeyboardEventInit) {
  const event = new KeyboardEvent('keydown', {
    bubbles: true,
    cancelable: true,
    ...init,
  });
  const stopImmediateSpy = vi.spyOn(event, 'stopImmediatePropagation');
  document.body.dispatchEvent(event);
  return { event, stopImmediateSpy };
}

describe('Round 13 Micro P2-1: OutlineEditor capture-phase Ctrl+Z/Ctrl+Y modal stack gating', () => {
  const initialAppState = useAppStore.getState();
  let undoFieldMock: ReturnType<typeof vi.fn>;
  let redoFieldMock: ReturnType<typeof vi.fn>;
  let updateFieldMock: ReturnType<typeof vi.fn>;
  const appendedDialogs: HTMLElement[] = [];

  beforeEach(() => {
    resetActivePhaseTracking();
    useModalStackStore.setState({ entries: [] });
    useConfirmStore.setState({
      confirmOpen: false,
      confirmOptions: null,
      confirmResolve: null,
      confirmChoiceResolve: null,
    });

    undoFieldMock = vi.fn();
    redoFieldMock = vi.fn();
    updateFieldMock = vi.fn((field: string, data: unknown) => {
      useAppStore.setState(
        (s) => ({ creativeFields: { ...s.creativeFields, [field]: data } }) as never,
      );
    });

    // Set currentProject first so projectSubscription's synchronous reset runs before hydrating test state.
    useAppStore.setState({
      currentProject: { name: 'Demo', path: '/demo-r13', type: 'novel' },
    } as never);

    useAppStore.setState({
      projectDocumentHydrated: true,
      resolvedLocale: 'zh-CN',
      creativeFields: {
        outline: {
          story_type: '奇幻',
          phases: [{ id: 'p1', title: '第一卷' }],
        },
        episode_outlines: [],
      },
      fieldMetadata: {},
      fieldUndoStack: [{ field: 'outline', data: { phases: [] } }],
      fieldRedoStack: [{ field: 'outline', data: { phases: [] } }],
      outlineView: {
        selectedPhaseId: null,
        detailOpen: false,
        draftsOpen: { characters: false, arc: false, pacing: false },
        viewMode: 'grid',
      },
      outlineViewHydratedPath: '/demo-r13',
      viewMode: 'grid',
      inspectorTarget: null,
      outlineFocusTarget: null,
      outlineJumpTarget: null,
      updateField: updateFieldMock,
      undoField: undoFieldMock,
      redoField: redoFieldMock,
    } as never);

    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      setting: { syncField: vi.fn(async () => undefined) },
    };
  });

  afterEach(() => {
    cleanup();
    for (const el of appendedDialogs.splice(0)) {
      el.remove();
    }
    useModalStackStore.setState({ entries: [] });
    useConfirmStore.setState({
      confirmOpen: false,
      confirmOptions: null,
      confirmResolve: null,
      confirmChoiceResolve: null,
    });
    useAppStore.setState(initialAppState, true);
    vi.useRealTimers();
  });

  it('blocks Ctrl+Z / Cmd+Z / Ctrl+Y / Cmd+Shift+Z on document.body while modalStackStore has an active modal and resumes after close', () => {
    render(<OutlineEditor />);
    const downstreamCaptureSpy = vi.fn();
    window.addEventListener('keydown', downstreamCaptureSpy, true);

    try {
      act(() => {
        useModalStackStore.getState().pushModal({ id: 'settings-dialog', priority: 'dialog' });
      });

      const combos: KeyboardEventInit[] = [
        { key: 'z', ctrlKey: true },
        { key: 'z', metaKey: true },
        { key: 'y', ctrlKey: true },
        { key: 'Z', metaKey: true, shiftKey: true },
      ];

      for (const combo of combos) {
        const { event, stopImmediateSpy } = dispatchBodyKey(combo);
        expect(event.defaultPrevented).toBe(false);
        expect(stopImmediateSpy).not.toHaveBeenCalled();
      }
      expect(undoFieldMock).not.toHaveBeenCalled();
      expect(redoFieldMock).not.toHaveBeenCalled();
      expect(downstreamCaptureSpy).toHaveBeenCalledTimes(combos.length);

      // Closing the modal restores normal outline undo/redo
      act(() => {
        useModalStackStore.getState().removeModal('settings-dialog');
      });

      const undoRes = dispatchBodyKey({ key: 'z', ctrlKey: true });
      expect(undoRes.event.defaultPrevented).toBe(true);
      expect(undoRes.stopImmediateSpy).toHaveBeenCalledTimes(1);
      expect(undoFieldMock).toHaveBeenCalledTimes(1);
      expect(undoFieldMock).toHaveBeenCalledWith(OUTLINE_UNDO_SCOPE);

      const redoRes = dispatchBodyKey({ key: 'y', ctrlKey: true });
      expect(redoRes.event.defaultPrevented).toBe(true);
      expect(redoRes.stopImmediateSpy).toHaveBeenCalledTimes(1);
      expect(redoFieldMock).toHaveBeenCalledTimes(1);
      expect(redoFieldMock).toHaveBeenCalledWith(OUTLINE_UNDO_SCOPE);
    } finally {
      window.removeEventListener('keydown', downstreamCaptureSpy, true);
    }
  });

  it('blocks Ctrl+Z / Ctrl+Y on document.body while confirmOpen is true and resumes after confirmation resolves', () => {
    render(<OutlineEditor />);
    const downstreamCaptureSpy = vi.fn();
    window.addEventListener('keydown', downstreamCaptureSpy, true);

    try {
      act(() => {
        void useConfirmStore.getState().requestConfirm({
          title: 'Confirm delete',
          message: 'Delete item?',
        });
      });
      expect(useConfirmStore.getState().confirmOpen).toBe(true);

      const undoAttempt = dispatchBodyKey({ key: 'z', ctrlKey: true });
      const redoAttempt = dispatchBodyKey({ key: 'y', ctrlKey: true });
      expect(undoAttempt.event.defaultPrevented).toBe(false);
      expect(undoAttempt.stopImmediateSpy).not.toHaveBeenCalled();
      expect(redoAttempt.event.defaultPrevented).toBe(false);
      expect(redoAttempt.stopImmediateSpy).not.toHaveBeenCalled();
      expect(undoFieldMock).not.toHaveBeenCalled();
      expect(redoFieldMock).not.toHaveBeenCalled();
      expect(downstreamCaptureSpy).toHaveBeenCalledTimes(2);

      act(() => {
        useConfirmStore.getState().resolveConfirm(false);
      });
      expect(useConfirmStore.getState().confirmOpen).toBe(false);

      const resumedUndo = dispatchBodyKey({ key: 'z', ctrlKey: true });
      const resumedRedo = dispatchBodyKey({ key: 'Z', ctrlKey: true, shiftKey: true });
      expect(resumedUndo.event.defaultPrevented).toBe(true);
      expect(resumedRedo.event.defaultPrevented).toBe(true);
      expect(undoFieldMock).toHaveBeenCalledWith(OUTLINE_UNDO_SCOPE);
      expect(redoFieldMock).toHaveBeenCalledWith(OUTLINE_UNDO_SCOPE);
    } finally {
      window.removeEventListener('keydown', downstreamCaptureSpy, true);
    }
  });

  it('blocks Ctrl+Z / Ctrl+Y on document.body when an unregistered [role="dialog"] is mounted and resumes after removal', () => {
    render(<OutlineEditor />);
    const downstreamCaptureSpy = vi.fn();
    window.addEventListener('keydown', downstreamCaptureSpy, true);

    try {
      const dialog = document.createElement('div');
      dialog.setAttribute('role', 'dialog');
      document.body.appendChild(dialog);
      appendedDialogs.push(dialog);

      const undoAttempt = dispatchBodyKey({ key: 'z', ctrlKey: true });
      const redoAttempt = dispatchBodyKey({ key: 'y', ctrlKey: true });
      expect(undoAttempt.event.defaultPrevented).toBe(false);
      expect(undoAttempt.stopImmediateSpy).not.toHaveBeenCalled();
      expect(redoAttempt.event.defaultPrevented).toBe(false);
      expect(redoAttempt.stopImmediateSpy).not.toHaveBeenCalled();
      expect(undoFieldMock).not.toHaveBeenCalled();
      expect(redoFieldMock).not.toHaveBeenCalled();
      expect(downstreamCaptureSpy).toHaveBeenCalledTimes(2);

      // Removing the unregistered dialog restores normal outline undo/redo
      dialog.remove();

      const resumedUndo = dispatchBodyKey({ key: 'z', ctrlKey: true });
      const resumedRedo = dispatchBodyKey({ key: 'y', ctrlKey: true });
      expect(resumedUndo.event.defaultPrevented).toBe(true);
      expect(resumedUndo.stopImmediateSpy).toHaveBeenCalledTimes(1);
      expect(resumedRedo.event.defaultPrevented).toBe(true);
      expect(resumedRedo.stopImmediateSpy).toHaveBeenCalledTimes(1);
      expect(undoFieldMock).toHaveBeenCalledTimes(1);
      expect(redoFieldMock).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('keydown', downstreamCaptureSpy, true);
    }
  });

  it('does not flush pending debounced outline edits when Ctrl+Z is pressed under an active modal', () => {
    vi.useFakeTimers();
    const { container } = render(<OutlineEditor />);
    const input = container.querySelector('.outline-tag-input') as HTMLInputElement;
    expect(input).toBeTruthy();

    fireEvent.change(input, { target: { value: '奇幻·更新' } });
    input.blur();

    act(() => {
      useModalStackStore.getState().pushModal({ id: 'export-dialog', priority: 'dialog' });
    });

    const { event, stopImmediateSpy } = dispatchBodyKey({ key: 'z', ctrlKey: true });
    expect(event.defaultPrevented).toBe(false);
    expect(stopImmediateSpy).not.toHaveBeenCalled();
    expect(updateFieldMock).not.toHaveBeenCalled();
    expect(undoFieldMock).not.toHaveBeenCalled();
  });

  it('blocks global useGlobalShortcuts Ctrl+Z / Ctrl+Y / Ctrl+Shift+Z across modalStackStore, confirmOpen, and [role="dialog"]', () => {
    const onUndo = vi.fn();
    const onRedo = vi.fn();
    renderHook(() =>
      useGlobalShortcuts({
        z: onUndo,
        y: onRedo,
        'Shift+z': onRedo,
      }),
    );

    // 1. Registered modal in modalStackStore
    act(() => {
      useModalStackStore.getState().pushModal({ id: 'safe-delete-dialog', priority: 'dialog' });
    });
    expect(dispatchBodyKey({ key: 'z', ctrlKey: true }).event.defaultPrevented).toBe(false);
    expect(dispatchBodyKey({ key: 'y', ctrlKey: true }).event.defaultPrevented).toBe(false);
    expect(
      dispatchBodyKey({ key: 'Z', ctrlKey: true, shiftKey: true }).event.defaultPrevented,
    ).toBe(false);
    expect(onUndo).not.toHaveBeenCalled();
    expect(onRedo).not.toHaveBeenCalled();

    act(() => {
      useModalStackStore.getState().removeModal('safe-delete-dialog');
    });

    // 2. Confirm store open without mounted ConfirmDialog
    act(() => {
      useConfirmStore.setState({ confirmOpen: true });
    });
    expect(dispatchBodyKey({ key: 'z', ctrlKey: true }).event.defaultPrevented).toBe(false);
    expect(dispatchBodyKey({ key: 'y', ctrlKey: true }).event.defaultPrevented).toBe(false);
    expect(onUndo).not.toHaveBeenCalled();
    expect(onRedo).not.toHaveBeenCalled();

    act(() => {
      useConfirmStore.setState({ confirmOpen: false });
    });

    // 3. Unregistered DOM [role="dialog"]
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    document.body.appendChild(dialog);
    appendedDialogs.push(dialog);
    expect(dispatchBodyKey({ key: 'z', ctrlKey: true }).event.defaultPrevented).toBe(false);
    expect(dispatchBodyKey({ key: 'y', ctrlKey: true }).event.defaultPrevented).toBe(false);
    expect(onUndo).not.toHaveBeenCalled();
    expect(onRedo).not.toHaveBeenCalled();

    // 4. Closing all modals restores normal global shortcuts
    dialog.remove();
    expect(dispatchBodyKey({ key: 'z', ctrlKey: true }).event.defaultPrevented).toBe(true);
    expect(dispatchBodyKey({ key: 'y', ctrlKey: true }).event.defaultPrevented).toBe(true);
    expect(
      dispatchBodyKey({ key: 'Z', ctrlKey: true, shiftKey: true }).event.defaultPrevented,
    ).toBe(true);
    expect(onUndo).toHaveBeenCalledTimes(1);
    expect(onRedo).toHaveBeenCalledTimes(2);
  });
});
