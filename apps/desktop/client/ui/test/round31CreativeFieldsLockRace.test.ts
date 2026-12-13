// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';
import {
  createCreativeFieldsSlice,
  type CreativeFieldsSlice,
} from '../src/shared/store/creativeFieldsSlice';
import { createProjectSlice, type ProjectSlice } from '../src/shared/store/projectSlice';
import { runProjectResets } from '../src/shared/store/resetRegistry';
import { useToastStore } from '../src/shared/store/toastStore';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type TestState = CreativeFieldsSlice & ProjectSlice;

describe('Round 31 [Micro P2-3]: creativeFieldsSlice.toggleFieldLock scope & seq race guards', () => {
  let useTestStore: ReturnType<typeof create<TestState>>;

  beforeEach(() => {
    useToastStore.setState({ toasts: [] } as any);
    useTestStore = create<TestState>()((...a) => ({
      ...createProjectSlice(...a),
      ...createCreativeFieldsSlice(...a),
    }));
  });

  afterEach(() => {
    delete (window as { closureDesktop?: unknown }).closureDesktop;
  });

  it('does not roll back Project B lock state when Project A toggleFieldLock rejects after project switch', async () => {
    const reqA = deferred<void>();
    const toggleFieldLock = vi.fn(() => reqA.promise);
    (window as any).closureDesktop = {
      setting: { syncField: vi.fn(), toggleFieldLock },
    };

    useTestStore.setState({
      currentProject: { projectId: 'p-a', path: '/proj-a', name: 'A', type: 'novel' } as any,
      fieldMetadata: {
        outline: { version: 1, source: 'user', locked: false, dependsOn: [], stale: false },
      },
    });

    useTestStore.getState().toggleFieldLock('outline');
    expect(useTestStore.getState().fieldMetadata.outline?.locked).toBe(true);

    // Switch to Project B where outline is locked: true
    useTestStore.setState({
      currentProject: { projectId: 'p-b', path: '/proj-b', name: 'B', type: 'novel' } as any,
    });
    runProjectResets();
    useTestStore.setState({
      fieldMetadata: {
        outline: { version: 4, source: 'user', locked: true, dependsOn: [], stale: false },
      },
    });

    // Project A's in-flight IPC now fails
    reqA.reject(new Error('disk-io-failed'));
    await Promise.resolve();
    await Promise.resolve();

    // Project B lock state must stay untouched and no stale Project A error toast leaks
    expect(useTestStore.getState().fieldMetadata.outline?.locked).toBe(true);
    expect(useTestStore.getState().fieldMetadata.outline?.version).toBe(4);
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it('ignores stale failure from A after same-path reopen via runProjectResets (A -> reset -> A)', async () => {
    const reqOld = deferred<void>();
    const toggleFieldLock = vi.fn(() => reqOld.promise);
    (window as any).closureDesktop = {
      setting: { syncField: vi.fn(), toggleFieldLock },
    };

    useTestStore.setState({
      currentProject: { projectId: 'p-a', path: '/proj-a', name: 'A', type: 'novel' } as any,
      fieldMetadata: {
        world_setting: { version: 2, source: 'user', locked: false, dependsOn: [], stale: false },
      },
    });

    useTestStore.getState().toggleFieldLock('world_setting');
    expect(useTestStore.getState().fieldMetadata.world_setting?.locked).toBe(true);

    // Same-path reopen triggers registerProjectReset (bumps epoch and clears lockToggleSeq)
    runProjectResets();
    useTestStore.setState({
      fieldMetadata: {
        world_setting: { version: 3, source: 'user', locked: true, dependsOn: [], stale: false },
      },
    });

    reqOld.reject(new Error('stale-reopen-error'));
    await Promise.resolve();
    await Promise.resolve();

    expect(useTestStore.getState().fieldMetadata.world_setting?.locked).toBe(true);
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it('prevents an older failed click from clobbering a newer toggle during rapid double-click, while still rolling back the latest failure', async () => {
    const req1 = deferred<void>();
    const req2 = deferred<void>();
    const toggleFieldLock = vi
      .fn()
      .mockImplementationOnce(() => req1.promise)
      .mockImplementationOnce(() => req2.promise);
    (window as any).closureDesktop = {
      setting: { syncField: vi.fn(), toggleFieldLock },
    };

    useTestStore.setState({
      currentProject: { projectId: 'p-a', path: '/proj-a', name: 'A', type: 'novel' } as any,
      fieldMetadata: {
        outline: { version: 1, source: 'user', locked: false, dependsOn: [], stale: false },
      },
    });

    // Click 1: false -> true (seq 1)
    useTestStore.getState().toggleFieldLock('outline');
    expect(useTestStore.getState().fieldMetadata.outline?.locked).toBe(true);

    // Click 2: true -> false (seq 2)
    useTestStore.getState().toggleFieldLock('outline');
    expect(useTestStore.getState().fieldMetadata.outline?.locked).toBe(false);

    // Request 1 fails late: must NOT roll back seq 2's state (false) to seq 1's prevLocked (false -> harmless here, test opposite case next!)
    req1.reject(new Error('req1-failed'));
    await Promise.resolve();
    await Promise.resolve();
    expect(useTestStore.getState().fieldMetadata.outline?.locked).toBe(false);
    expect(useToastStore.getState().toasts).toHaveLength(0);

    // Now test triple-click where req1 prevLocked (false) differs from latest optimistic state (true)
    const rA = deferred<void>();
    const rB = deferred<void>();
    const rC = deferred<void>();
    const toggleTriple = vi
      .fn()
      .mockImplementationOnce(() => rA.promise)
      .mockImplementationOnce(() => rB.promise)
      .mockImplementationOnce(() => rC.promise);
    (window as any).closureDesktop.setting.toggleFieldLock = toggleTriple;

    useTestStore.getState().toggleFieldLock('outline'); // false -> true (seq 3, prevLocked=false)
    useTestStore.getState().toggleFieldLock('outline'); // true -> false (seq 4, prevLocked=true)
    useTestStore.getState().toggleFieldLock('outline'); // false -> true (seq 5, prevLocked=false)
    expect(useTestStore.getState().fieldMetadata.outline?.locked).toBe(true);

    // rA fails late (prevLocked=false) -> must NOT flip current true back to false
    rA.reject(new Error('stale-click-a'));
    await Promise.resolve();
    await Promise.resolve();
    expect(useTestStore.getState().fieldMetadata.outline?.locked).toBe(true);

    // rC (latest, seq 5) fails -> MUST roll back to its prevLocked (false) and surface toast
    rC.reject(new Error('latest-click-c'));
    await Promise.resolve();
    await Promise.resolve();
    expect(useTestStore.getState().fieldMetadata.outline?.locked).toBe(false);
    expect(useToastStore.getState().toasts.length).toBeGreaterThan(0);
  });

  it('tracks lockToggleSeq independently per field so another field toggle does not suppress rollback', async () => {
    const reqOutline = deferred<void>();
    const reqWorld = deferred<void>();
    const toggleFieldLock = vi.fn((_path: string, field: string) =>
      field === 'outline' ? reqOutline.promise : reqWorld.promise,
    );
    (window as any).closureDesktop = {
      setting: { syncField: vi.fn(), toggleFieldLock },
    };

    useTestStore.setState({
      currentProject: { projectId: 'p-a', path: '/proj-a', name: 'A', type: 'novel' } as any,
      fieldMetadata: {
        outline: { version: 1, source: 'user', locked: false, dependsOn: [], stale: false },
        world_setting: { version: 1, source: 'user', locked: false, dependsOn: [], stale: false },
      },
    });

    useTestStore.getState().toggleFieldLock('outline');
    useTestStore.getState().toggleFieldLock('world_setting');
    expect(useTestStore.getState().fieldMetadata.outline?.locked).toBe(true);
    expect(useTestStore.getState().fieldMetadata.world_setting?.locked).toBe(true);

    reqOutline.reject(new Error('outline-failed'));
    reqWorld.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(useTestStore.getState().fieldMetadata.outline?.locked).toBe(false);
    expect(useTestStore.getState().fieldMetadata.world_setting?.locked).toBe(true);
  });
});
