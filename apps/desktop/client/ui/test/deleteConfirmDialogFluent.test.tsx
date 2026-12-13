import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeleteConfirmDialog } from '../src/features/model-settings/DeleteConfirmDialog';
import { Button, Dialog, DialogSurface } from '../src/shared/components/fluent';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';

/**
 * F3 review R-2: the shared DeleteConfirmDialog migrated to a nested Fluent
 * alert dialog. Locks the trap-in-trap contract the implementation map asked
 * for: destructive dialogs start on the safe action (Cancel), and Escape
 * closes only the nested layer while the parent dialog stays open. This
 * initial focus is a disclosed cross-owner behavior change (F1 contract
 * "alert modality … starts on Cancel"; consumers include F4 AgentHistory and
 * F6 NarrativeTimelinePanel / W10 SceneDetailPane).
 */

function Harness({
  nestedOpen,
  onCancel,
  onConfirm,
}: {
  nestedOpen: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <ClosureFluentProvider>
      <Dialog open modalType="modal">
        <DialogSurface>
          <div data-testid="parent-dialog-content">Parent surface</div>
          <DeleteConfirmDialog
            open={nestedOpen}
            title="Delete provider"
            description="This cannot be undone."
            confirmLabel="Delete"
            cancelLabel="Cancel"
            onConfirm={onConfirm}
            onCancel={onCancel}
          />
        </DialogSurface>
      </Dialog>
      <Button>Outside</Button>
    </ClosureFluentProvider>
  );
}

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('DeleteConfirmDialog (nested Fluent alert dialog)', () => {
  it('starts focus on the safe action when opened inside a parent dialog', async () => {
    const onCancel = vi.fn();
    render(<Harness nestedOpen onConfirm={vi.fn()} onCancel={onCancel} />);
    const cancel = await screen
      .findByRole('alertdialog', { name: 'Delete provider' })
      .then((dialog) => (dialog as HTMLElement).querySelector('button'));
    await waitFor(() => expect(cancel).toHaveFocus());
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('Escape closes only the nested alert dialog; the parent dialog stays open', async () => {
    const onCancel = vi.fn();
    render(<Harness nestedOpen onConfirm={vi.fn()} onCancel={onCancel} />);
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete provider' });
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1));
    // the parent modal surface must survive the nested Escape
    expect(screen.getByTestId('parent-dialog-content')).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('confirm resolves through onConfirm, not onCancel', async () => {
    const onCancel = vi.fn();
    const onConfirm = vi.fn();
    render(<Harness nestedOpen onConfirm={onConfirm} onCancel={onCancel} />);
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete provider' });
    fireEvent.click(
      Array.from((dialog as HTMLElement).querySelectorAll('button')).find(
        (b) => b.textContent === 'Delete',
      )!,
    );
    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1));
    expect(onCancel).not.toHaveBeenCalled();
  });
});
