/** R5 F-507: status-bar retry must reach project/chapter metadata even with no dirty text tab. */
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../src/shared/store/appStore';
import { AUTOSAVE_RETRY_EVENT, useAutoSave } from '../src/shared/hooks/useAutoSave';

describe('workspace save retry', () => {
  const original = useAppStore.getState();
  afterEach(() => {
    useAppStore.setState(original, true);
  });

  it('forces unified flush for metadata while automatic saves are disabled', async () => {
    const flushDirty = vi.fn(async () => ({ failed: [] }));
    useAppStore.setState({
      currentProject: { name: 'Novel', path: '/novel', type: 'novel' },
      autoSaveEnabled: false,
      chaptersMetaPending: true,
      openFiles: [],
      flushDirty,
    });
    const hook = renderHook(() => useAutoSave());
    act(() => window.dispatchEvent(new Event(AUTOSAVE_RETRY_EVENT)));
    await waitFor(() => expect(flushDirty).toHaveBeenCalledTimes(1));
    hook.unmount();
  });

  it('queues a new-project retry while an old-project save is in flight', async () => {
    let finishOld!: (value: { failed: string[] }) => void;
    const oldSave = new Promise<{ failed: string[] }>((resolve) => {
      finishOld = resolve;
    });
    const paths: Array<string | undefined> = [];
    const flushDirty = vi.fn(() => {
      paths.push(useAppStore.getState().currentProject?.path);
      return paths.length === 1 ? oldSave : Promise.resolve({ failed: [] });
    });
    useAppStore.setState({
      currentProject: { name: 'A', path: '/a', type: 'novel' },
      autoSaveEnabled: false,
      openFiles: [],
      flushDirty,
    });
    const hook = renderHook(() => useAutoSave());
    act(() => window.dispatchEvent(new Event(AUTOSAVE_RETRY_EVENT)));
    await waitFor(() => expect(paths).toEqual(['/a']));
    act(() => {
      useAppStore.setState({ currentProject: { name: 'B', path: '/b', type: 'novel' } });
      window.dispatchEvent(new Event(AUTOSAVE_RETRY_EVENT));
    });
    finishOld({ failed: [] });
    await waitFor(() => expect(paths).toEqual(['/a', '/b']));
    hook.unmount();
  });
});
