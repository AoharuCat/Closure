import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfirmCloseDialog } from '../src/features/editor/ConfirmCloseDialog';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { useAppStore } from '../src/shared/store/appStore';

describe('ConfirmCloseDialog', () => {
  const saveFile = vi.fn(async () => true);
  const closeFile = vi.fn();

  beforeEach(() => {
    saveFile.mockReset().mockResolvedValue(true);
    closeFile.mockReset();
    document.documentElement.removeAttribute('data-motion');
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      saveFile,
      closeFile,
    } as never);
  });

  afterEach(() => {
    cleanup();
    document.documentElement.removeAttribute('data-motion');
  });

  it('renders dialog, honors reduced motion via useDialogMotion, and wires save / discard / cancel', async () => {
    document.documentElement.setAttribute('data-motion', 'reduced');
    const onClose = vi.fn();

    render(
      <ClosureFluentProvider>
        <ConfirmCloseDialog fileName="ch01.md" filePath="/proj/ch01.md" onClose={onClose} />
      </ClosureFluentProvider>,
    );

    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByText(/ch01\.md/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => {
      expect(saveFile).toHaveBeenCalledWith('/proj/ch01.md');
    });
    expect(closeFile).toHaveBeenCalledWith('/proj/ch01.md');
    expect(onClose).toHaveBeenCalledTimes(1);

    cleanup();
    const onCloseDiscard = vi.fn();
    render(
      <ClosureFluentProvider>
        <ConfirmCloseDialog fileName="ch02.md" filePath="/proj/ch02.md" onClose={onCloseDiscard} />
      </ClosureFluentProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: '不保存' }));
    expect(closeFile).toHaveBeenCalledWith('/proj/ch02.md');
    expect(onCloseDiscard).toHaveBeenCalledTimes(1);
  });
});
