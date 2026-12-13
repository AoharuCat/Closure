/** CR49: a delayed save may acknowledge only the conflict it actually saved.
 * Exercise the real banner and file-tabs actions through deferred preload IPC.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileTabsSlice } from '../src/shared/store/fileTabsSlice';
import { FileConflictBanner } from '../src/features/editor/FileConflictBanner';
import { useAppStore } from '../src/shared/store/appStore';

vi.mock('../src/shared/store/appStore', async () => {
  const { create } = await import('zustand');
  const { createFileTabsSlice } = await import('../src/shared/store/fileTabsSlice');
  return { useAppStore: create<FileTabsSlice>()(createFileTabsSlice) };
});
vi.mock('../src/shared/i18n/useI18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));

const filePath = '/project/chapters/one.md';
const readFile = vi.fn(async (): Promise<string | null> => null);
const writeFile = vi.fn(async () => true);
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function Banner() {
  const file = useAppStore((state) => state.openFiles.find((tab) => tab.path === filePath));
  return file ? <FileConflictBanner file={file} /> : null;
}
function openDirtyDeletedFile() {
  useAppStore.getState().openFile(filePath, 'one.md', 'original');
  useAppStore.getState().updateFileContent(filePath, 'my draft');
  useAppStore.getState().markExternalChange(filePath, 'deleted');
}
beforeEach(() => {
  readFile.mockReset().mockResolvedValue(null);
  writeFile.mockReset().mockResolvedValue(true);
  Object.defineProperty(window, 'closureDesktop', {
    configurable: true,
    writable: true,
    value: { fs: { readFile, writeFile } },
  });
  useAppStore.setState({
    openFiles: [],
    activeFilePath: null,
    recentlyClosed: [],
    pinnedPaths: new Set(),
    pendingCloseConfirm: null,
    pendingBulkClose: null,
  });
});
afterEach(() => cleanup());

describe('FileConflictBanner save receipts', () => {
  it('retains a failed save and clears the same conflict after a successful retry', async () => {
    openDirtyDeletedFile();
    writeFile.mockResolvedValueOnce(false);
    render(<Banner />);
    fireEvent.click(screen.getByText('fileEditor.saveAnyway'));
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));
    expect(useAppStore.getState().openFiles[0].externalState).toBe('deleted');
    expect(screen.getByRole('alert')).toBeTruthy();
    fireEvent.click(screen.getByText('fileEditor.saveAnyway'));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(writeFile).toHaveBeenLastCalledWith(filePath, 'my draft', null);
    expect(useAppStore.getState().openFiles[0].externalOverwriteId).toBeUndefined();
  });

  it.each(['changed', 'deleted', 'reconciled'] as const)(
    'retains a newer %s conflict delivered while the accepted save is in flight',
    async (kind) => {
      openDirtyDeletedFile();
      const pending = deferred<boolean>();
      writeFile.mockImplementationOnce(() => pending.promise);
      render(<Banner />);
      fireEvent.click(screen.getByText('fileEditor.saveAnyway'));
      await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));
      act(() => {
        if (kind === 'reconciled') {
          useAppStore.getState().reconcileExternalFile(filePath, 'new disk version', 'original');
        } else {
          useAppStore.getState().markExternalChange(filePath, kind);
        }
      });
      await act(async () => {
        pending.resolve(true);
      });
      expect(useAppStore.getState().openFiles[0].externalState).toBe(
        kind === 'reconciled' ? 'changed' : kind,
      );
      expect(screen.getByRole('alert')).toBeTruthy();
      expect(useAppStore.getState().openFiles[0].externalOverwriteId).toBeUndefined();
    },
  );

  it('keeps a newer local edit and its unresolved banner after the earlier write', async () => {
    openDirtyDeletedFile();
    const pending = deferred<boolean>();
    writeFile.mockImplementationOnce(() => pending.promise);
    render(<Banner />);
    fireEvent.click(screen.getByText('fileEditor.saveAnyway'));
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));
    act(() => useAppStore.getState().updateFileContent(filePath, 'later local edit'));
    await act(async () => {
      pending.resolve(true);
    });
    const file = useAppStore.getState().openFiles[0];
    expect(file.content).toBe('later local edit');
    expect(file.savedContent).toBe('my draft');
    expect(screen.getByRole('alert')).toBeTruthy();
  });

  it('does not acknowledge a reopened tab with the same path', async () => {
    openDirtyDeletedFile();
    const oldId = useAppStore.getState().openFiles[0].id;
    const pending = deferred<boolean>();
    writeFile.mockImplementationOnce(() => pending.promise);
    render(<Banner />);
    fireEvent.click(screen.getByText('fileEditor.saveAnyway'));
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));
    act(() => {
      useAppStore.getState().closeFile(filePath);
      openDirtyDeletedFile();
    });
    await act(async () => {
      pending.resolve(true);
    });
    expect(useAppStore.getState().openFiles[0].id).not.toBe(oldId);
    expect(useAppStore.getState().openFiles[0].externalState).toBe('deleted');
    expect(screen.getByRole('alert')).toBeTruthy();
  });

  it('reloads a changed file through the existing action', async () => {
    openDirtyDeletedFile();
    useAppStore.getState().markExternalChange(filePath, 'changed');
    readFile.mockResolvedValue('fresh disk text');
    render(<Banner />);
    fireEvent.click(screen.getByText('fileEditor.reloadFromDisk'));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(useAppStore.getState().openFiles[0].content).toBe('fresh disk text');
    expect(writeFile).not.toHaveBeenCalled();
  });

  it('renders no banner without an external conflict', () => {
    useAppStore.getState().openFile(filePath, 'one.md', 'original');
    render(<Banner />);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
