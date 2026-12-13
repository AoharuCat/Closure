/**
 * Round 9 UI & interaction regression fixes:
 * - [Micro P2-2] Right-side detail panes (`DetailPane`, `useAuxDrawerEscapeClose`,
 *   `SceneDetailPane`) must check `modalStackStore` before handling `Escape`, so
 *   pressing `Escape` while a modal is open (even with focus on `document.body`)
 *   never bleeds through to close the underlying detail pane.
 */
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sceneGraphSchema, type SceneGraph } from '@closure/shared-contracts';
import { DetailPane } from '../src/shared/components/detail-pane';
import { useAuxDrawerEscapeClose } from '../src/features/writing/WritingAuxDrawerHeader';
import { SceneDetailPane } from '../src/features/structure/SceneDetailPane';
import { NotificationCenter } from '../src/features/notifications/NotificationCenter';
import { resetSceneDetailPaneState } from '../src/features/structure/sceneDetailPaneState';
import { useAppStore } from '../src/shared/store/appStore';
import { useModalStackStore } from '../src/shared/store/modalStackStore';
import { runProjectResets } from '../src/shared/store/resetRegistry';

function clearModalStack(): void {
  useModalStackStore.setState({ entries: [] });
}

function dispatchBodyEscape(): void {
  if (document.activeElement instanceof HTMLElement && document.activeElement !== document.body) {
    document.activeElement.blur();
  }
  fireEvent.keyDown(document.body, { key: 'Escape', bubbles: true, cancelable: true });
}

function makeSceneGraph(): SceneGraph {
  return sceneGraphSchema.parse({
    lines: [{ id: 'l_main', name: '主线', topology_role: 'converging', is_main_thread: true }],
    nodes: [
      {
        id: 's1',
        title: '雨夜初遇',
        lineTags: ['l_main'],
        storyTime: 1,
        role: 'normal',
        presentationOrder: { chapter: 0, pos: 0 },
      },
    ],
    edges: [],
  });
}

function AuxDrawerHarness({ open, onClose }: { open: boolean; onClose: () => void }) {
  useAuxDrawerEscapeClose(open, onClose);
  return (
    <div data-testid="aux-drawer-host">
      <textarea aria-label="Aux note" defaultValue="" />
      <div role="listbox" tabIndex={-1} data-testid="aux-listbox" />
    </div>
  );
}

beforeEach(() => {
  clearModalStack();
  useAppStore.setState({ currentProject: null });
  runProjectResets();
  resetSceneDetailPaneState();
});

afterEach(() => {
  cleanup();
  clearModalStack();
});

describe('Round 9 Micro P2-2: DetailPane Escape respects modalStackStore', () => {
  it('ignores body Escape while a modalStackStore modal is open and resumes after modal closes', () => {
    const onClose = vi.fn();
    render(
      <DetailPane
        open
        onClose={onClose}
        label="Details"
        closeLabel="Close"
        resizeLabel="Resize"
        width={400}
        onResize={vi.fn()}
        title={<input aria-label="Pane title" defaultValue="Title" />}
      >
        <p>Body</p>
      </DetailPane>,
    );

    act(() => {
      useModalStackStore.getState().pushModal({ id: 'settings-dialog', priority: 'dialog' });
    });

    dispatchBodyEscape();
    expect(onClose).not.toHaveBeenCalled();

    act(() => {
      useModalStackStore.getState().removeModal('settings-dialog');
    });

    dispatchBodyEscape();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('ignores body Escape when an unregistered DOM dialog is mounted and preserves selector guard', () => {
    const onClose = vi.fn();
    const renderTree = (showExternalDialog: boolean) => (
      <>
        <DetailPane
          open
          onClose={onClose}
          label="Details"
          closeLabel="Close"
          resizeLabel="Resize"
          width={400}
          onResize={vi.fn()}
          title={<input aria-label="Pane title" defaultValue="Title" />}
        >
          <div role="menu" data-testid="pane-menu" />
        </DetailPane>
        {showExternalDialog && (
          <div role="dialog" data-testid="external-dialog">
            Modal
          </div>
        )}
      </>
    );
    const { container, rerender } = render(renderTree(true));

    dispatchBodyEscape();
    expect(onClose).not.toHaveBeenCalled();

    rerender(renderTree(false));

    fireEvent.keyDown(container.querySelector('input[aria-label="Pane title"]')!, {
      key: 'Escape',
    });
    fireEvent.keyDown(container.querySelector('[data-testid="pane-menu"]')!, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();

    dispatchBodyEscape();
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('Round 9 Micro P2-2: useAuxDrawerEscapeClose respects modalStackStore', () => {
  it('ignores body Escape while a modalStackStore modal is open and resumes after modal closes', () => {
    const onClose = vi.fn();
    const { container } = render(<AuxDrawerHarness open onClose={onClose} />);

    act(() => {
      useModalStackStore.getState().pushModal({ id: 'command-palette', priority: 'palette' });
    });

    dispatchBodyEscape();
    expect(onClose).not.toHaveBeenCalled();

    act(() => {
      useModalStackStore.getState().removeModal('command-palette');
    });

    // Existing selector protection remains intact as double insurance.
    fireEvent.keyDown(container.querySelector('textarea[aria-label="Aux note"]')!, {
      key: 'Escape',
    });
    fireEvent.keyDown(container.querySelector('[data-testid="aux-listbox"]')!, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();

    dispatchBodyEscape();
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('Round 9 Micro P2-2: SceneDetailPane Escape respects modalStackStore', () => {
  it('keeps selectedNodeId open on body Escape while a modal is active and closes after modal dismissal', () => {
    const graph = makeSceneGraph();
    useAppStore.setState({
      currentProject: { path: 'C:/fixture/round9-ui', name: 'Round 9 UI', type: 'novel' },
    });
    useAppStore.setState({
      creativeFields: { scene_graph: graph },
      selectedNodeId: 's1',
      resolvedLocale: 'en-US',
      currentProject: { path: 'C:/fixture/round9-ui', name: 'Round 9 UI', type: 'novel' },
    } as never);

    const { container } = render(<SceneDetailPane />);
    expect(container.querySelector('[data-scene-detail="pane"]')).not.toBeNull();

    act(() => {
      useModalStackStore.getState().pushModal({ id: 'export-dialog', priority: 'dialog' });
    });

    dispatchBodyEscape();
    expect(useAppStore.getState().selectedNodeId).toBe('s1');

    act(() => {
      useModalStackStore.getState().removeModal('export-dialog');
    });

    // Preserved selector protection: Escape inside title input does not close SceneDetailPane.
    const titleInput = container.querySelector('input') as HTMLInputElement | null;
    expect(titleInput).not.toBeNull();
    fireEvent.keyDown(titleInput!, { key: 'Escape' });
    expect(useAppStore.getState().selectedNodeId).toBe('s1');

    dispatchBodyEscape();
    expect(useAppStore.getState().selectedNodeId).toBeNull();
  });
});

describe('Round 9 Micro P2-2: NotificationCenter Escape respects modalStackStore', () => {
  it('ignores body Escape while a modalStackStore modal is open and closes after modal dismissal', () => {
    useAppStore.setState({
      notifications: [],
      unreadCount: 0,
      notificationPanelOpen: true,
      observabilitySnapshot: null,
      resolvedLocale: 'en-US',
    } as never);

    render(<NotificationCenter />);
    expect(useAppStore.getState().notificationPanelOpen).toBe(true);

    act(() => {
      useModalStackStore.getState().pushModal({ id: 'settings-dialog', priority: 'dialog' });
    });

    dispatchBodyEscape();
    expect(useAppStore.getState().notificationPanelOpen).toBe(true);

    act(() => {
      useModalStackStore.getState().removeModal('settings-dialog');
    });

    dispatchBodyEscape();
    expect(useAppStore.getState().notificationPanelOpen).toBe(false);
  });
});
