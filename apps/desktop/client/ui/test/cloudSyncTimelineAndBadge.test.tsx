import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CloudSyncConflictItemDto,
  CloudSyncPushEvent,
  CloudSyncSnapshotSummaryDto,
  ProjectCloudSyncStatusDto,
} from '@closure/shared-contracts';
import { TimelineCloudSyncSection } from '../src/features/cloud-sync/TimelineCloudSyncSection';
import { CloudSyncConflictDrawer } from '../src/features/cloud-sync/CloudSyncConflictDrawer';
import { CloudSyncStatusBadge } from '../src/features/cloud-sync/CloudSyncStatusBadge';
import { useProjectCloudSync } from '../src/features/cloud-sync/useCloudSyncState';
import { translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';

const t = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);

function makeStatus(overrides: Partial<ProjectCloudSyncStatusDto> = {}): ProjectCloudSyncStatusDto {
  return {
    projectPath: '/books/novel-a',
    eligible: true,
    syncId: 'sync-a',
    state: 'idle',
    enabled: false,
    autoSync: true,
    includeHindsight: true,
    includeSwipes: true,
    localModelOnly: false,
    endpointClass: 'public-cloud',
    publicCloudBlocked: false,
    publicCloudOverrideGranted: false,
    pendingLocalChanges: 0,
    unresolvedConflictCount: 0,
    ...overrides,
  };
}

const sampleSnapshot: CloudSyncSnapshotSummaryDto = {
  snapshotId: 'snap-1',
  syncId: 'sync-a',
  createdAt: '2026-12-20T01:30:00.000Z',
  trigger: 'manual',
  label: '第三卷完成',
  deviceName: 'Desktop',
  fileCount: 15,
  totalBytes: 4096,
};

const sampleConflict: CloudSyncConflictItemDto = {
  conflictId: 'conf-1',
  path: 'chapters/001.md',
  kind: 'text',
  localPreview: '本地修改段落',
  remotePreview: '云端修改段落',
  localBytes: 120,
  remoteBytes: 140,
};

describe('TimelineCloudSyncSection & CloudSyncConflictDrawer', () => {
  beforeEach(() => {
    document.documentElement.dataset.motion = 'reduced';
  });

  afterEach(() => {
    cleanup();
  });

  it('shows readonly disabled notice for 00000 showcase sandbox', () => {
    render(
      <TimelineCloudSyncSection
        projectPath="/books/00000"
        isSandboxShowcase={true}
        status={makeStatus({
          eligible: false,
          ineligibleReason: 'showcase-sandbox',
          state: 'disabled',
        })}
        snapshots={[]}
        conflicts={[]}
        loading={false}
        busyAction={null}
        error={null}
        locale="zh-CN"
        onExecuteCommand={vi.fn()}
        onOpenConflicts={vi.fn()}
        t={t}
      />,
    );

    expect(screen.getByTestId('timeline-cloud-sync-showcase-notice')).toBeTruthy();
    expect(screen.queryByTestId('timeline-cloud-sync-now-btn')).toBeNull();
  });

  it('requires explicit AppDialog confirmation before enabling public cloud on localModelOnly book', async () => {
    const onExecuteCommand = vi.fn().mockResolvedValue({ ok: true });
    render(
      <TimelineCloudSyncSection
        projectPath="/books/novel-a"
        isSandboxShowcase={false}
        status={makeStatus({
          localModelOnly: true,
          publicCloudBlocked: true,
          state: 'local-only-blocked',
        })}
        snapshots={[]}
        conflicts={[]}
        loading={false}
        busyAction={null}
        error={null}
        locale="zh-CN"
        onExecuteCommand={onExecuteCommand}
        onOpenConflicts={vi.fn()}
        t={t}
      />,
    );

    expect(screen.getByTestId('timeline-cloud-sync-local-only-warning')).toBeTruthy();
    fireEvent.click(screen.getByTestId('timeline-cloud-sync-enable-switch'));
    await screen.findByTestId('cloud-sync-local-only-dialog');
    expect(onExecuteCommand).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('cloud-sync-local-only-confirm-btn'));
    expect(onExecuteCommand).toHaveBeenCalledWith({
      action: 'set-policy',
      projectPath: '/books/novel-a',
      enabled: true,
      allowLocalModelOnlyPublicCloud: true,
      confirmToken: 'ALLOW_LOCAL_ONLY_PUBLIC_CLOUD',
    });
  });

  it('expands snapshots, confirms restore via AppDialog, and opens conflicts entry', async () => {
    const onExecuteCommand = vi.fn().mockResolvedValue({ ok: true });
    const onOpenConflicts = vi.fn();
    render(
      <TimelineCloudSyncSection
        projectPath="/books/novel-a"
        isSandboxShowcase={false}
        status={makeStatus({ enabled: true, state: 'conflict', unresolvedConflictCount: 1 })}
        snapshots={[sampleSnapshot]}
        conflicts={[sampleConflict]}
        loading={false}
        busyAction={null}
        error={null}
        locale="zh-CN"
        onExecuteCommand={onExecuteCommand}
        onOpenConflicts={onOpenConflicts}
        t={t}
      />,
    );

    fireEvent.click(screen.getByTestId('timeline-cloud-sync-conflicts-btn'));
    expect(onOpenConflicts).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('timeline-cloud-sync-snapshots-toggle'));
    fireEvent.click(await screen.findByTestId('timeline-cloud-sync-restore-snap-1'));
    await screen.findByTestId('cloud-sync-restore-dialog');
    fireEvent.click(screen.getByTestId('cloud-sync-restore-confirm-btn'));

    expect(onExecuteCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'restore-snapshot',
        projectPath: '/books/novel-a',
        snapshotId: 'snap-1',
        actionId: expect.stringMatching(/^restore-/),
      }),
    );
  });

  it('dispatches keep-local, take-remote, and save-copy from CloudSyncConflictDrawer', () => {
    const onResolve = vi.fn();
    render(
      <CloudSyncConflictDrawer
        open={true}
        onClose={vi.fn()}
        conflicts={[sampleConflict]}
        busyAction={null}
        errorMessage={null}
        locale="zh-CN"
        onResolve={onResolve}
        t={t}
      />,
    );

    expect(screen.getByText('本地修改段落')).toBeTruthy();
    expect(screen.getByText('云端修改段落')).toBeTruthy();

    fireEvent.click(screen.getByTestId('cloud-sync-resolve-local-conf-1'));
    fireEvent.click(screen.getByTestId('cloud-sync-resolve-remote-conf-1'));
    fireEvent.click(screen.getByTestId('cloud-sync-resolve-copy-conf-1'));

    expect(onResolve).toHaveBeenNthCalledWith(1, 'conf-1', 'keep-local');
    expect(onResolve).toHaveBeenNthCalledWith(2, 'conf-1', 'take-remote');
    expect(onResolve).toHaveBeenNthCalledWith(3, 'conf-1', 'save-copy');
  });

  it('renders error banner from status.lastErrorCode when error prop is null', () => {
    render(
      <TimelineCloudSyncSection
        projectPath="/books/novel-a"
        isSandboxShowcase={false}
        status={makeStatus({
          enabled: true,
          state: 'error',
          lastErrorCode: 'auth-failed',
          lastErrorMessage: 'invalid key',
        })}
        snapshots={[]}
        conflicts={[]}
        loading={false}
        busyAction={null}
        error={null}
        locale="zh-CN"
        onExecuteCommand={vi.fn()}
        onOpenConflicts={vi.fn()}
        t={t}
      />,
    );

    const banner = screen.getByTestId('timeline-cloud-sync-error');
    expect(banner.textContent).toContain(t('cloudSync.errors.auth-failed'));
  });

  it('omits duplicate trigger badge and uses trigger fallback in restore dialog when snapshot has no label', async () => {
    const unlabeledSnapshot: CloudSyncSnapshotSummaryDto = {
      snapshotId: 'snap-nolabel',
      syncId: 'sync-a',
      createdAt: '2026-12-20T01:30:00.000Z',
      trigger: 'manual',
      deviceName: 'Desktop',
      fileCount: 10,
      totalBytes: 6656,
    };
    render(
      <TimelineCloudSyncSection
        projectPath="/books/novel-a"
        isSandboxShowcase={false}
        status={makeStatus({ enabled: true, state: 'idle' })}
        snapshots={[unlabeledSnapshot, sampleSnapshot]}
        conflicts={[]}
        loading={false}
        busyAction={null}
        error={null}
        locale="zh-CN"
        onExecuteCommand={vi.fn()}
        onOpenConflicts={vi.fn()}
        t={t}
      />,
    );

    fireEvent.click(screen.getByTestId('timeline-cloud-sync-snapshots-toggle'));
    const unlabeledItem = await screen.findByTestId('timeline-cloud-sync-snapshot-snap-nolabel');
    const manualLabel = t('cloudSync.snapshot.trigger.manual');
    expect(unlabeledItem.textContent?.split(manualLabel).length).toBe(2);
    expect(unlabeledItem.querySelector('.timeline-cloud-sync__snapshot-size')?.textContent).toBe(
      '6.5 KB',
    );
    expect(unlabeledItem.querySelector('.timeline-cloud-sync__snapshot-top button')).toBeTruthy();

    fireEvent.click(screen.getByTestId('timeline-cloud-sync-restore-snap-nolabel'));
    const dialog = await screen.findByTestId('cloud-sync-restore-dialog');
    expect(dialog.textContent).toContain(manualLabel);
    expect(dialog.textContent).not.toContain('快照 （');
  });
});

describe('useProjectCloudSync error persistence across refresh', () => {
  function ProjectSyncHarness() {
    const state = useProjectCloudSync('/books/novel-a', 7);
    return (
      <TimelineCloudSyncSection
        projectPath="/books/novel-a"
        isSandboxShowcase={false}
        status={state.status}
        snapshots={state.snapshots}
        conflicts={state.conflicts}
        loading={state.loading}
        busyAction={state.busyAction}
        error={state.error}
        locale="zh-CN"
        onExecuteCommand={state.executeCommand}
        onOpenConflicts={vi.fn()}
        t={t}
      />
    );
  }

  afterEach(() => {
    cleanup();
    delete (window as unknown as { closureDesktop?: unknown }).closureDesktop;
  });

  it('keeps error banner visible after refresh when status remains error and clears on idle', async () => {
    let listener: ((event: CloudSyncPushEvent) => void) | null = null;
    let currentState: ProjectCloudSyncStatusDto = makeStatus({
      enabled: true,
      state: 'error',
      lastErrorCode: 'auth-failed',
      lastErrorMessage: '403 Forbidden',
    });
    const projectRead = vi.fn(async ({ query }: { query: string }) => {
      if (query === 'status')
        return { ok: true as const, query: 'status' as const, status: currentState };
      if (query === 'snapshots')
        return { ok: true as const, query: 'snapshots' as const, snapshots: [] };
      return { ok: true as const, query: 'conflicts' as const, conflicts: [] };
    });
    const onCloudSyncEvent = vi.fn((cb: (event: CloudSyncPushEvent) => void) => {
      listener = cb;
      return () => {
        listener = null;
      };
    });
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: { name: 'Book A', path: '/books/novel-a', type: 'novel' },
      projectOpenEpoch: 7,
    });
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      project: { cloudSyncRead: projectRead, cloudSyncCommand: vi.fn() },
      settings: { onCloudSyncEvent },
    };

    render(<ProjectSyncHarness />);
    const banner = await screen.findByTestId('timeline-cloud-sync-error');
    expect(banner.textContent).toContain(t('cloudSync.errors.auth-failed'));

    // Emitting an error push event triggers refresh(); error banner must persist.
    act(() => {
      listener?.({
        scope: 'project',
        projectPath: '/books/novel-a',
        state: 'error',
        errorCode: 'auth-failed',
        updatedAt: '2026-12-20T03:10:00.000Z',
      });
    });
    await waitFor(() => expect(projectRead).toHaveBeenCalledTimes(6));
    expect(screen.getByTestId('timeline-cloud-sync-error').textContent).toContain(
      t('cloudSync.errors.auth-failed'),
    );

    // Recovering to idle clears the error banner on refresh.
    currentState = makeStatus({ enabled: true, state: 'idle' });
    act(() => {
      listener?.({
        scope: 'project',
        projectPath: '/books/novel-a',
        state: 'idle',
        updatedAt: '2026-12-20T03:11:00.000Z',
      });
    });
    await waitFor(() => expect(screen.queryByTestId('timeline-cloud-sync-error')).toBeNull());
  });
});

describe('CloudSyncStatusBadge', () => {
  let listener: ((event: CloudSyncPushEvent) => void) | null = null;
  const projectRead = vi.fn();
  const onCloudSyncEvent = vi.fn((cb: (event: CloudSyncPushEvent) => void) => {
    listener = cb;
    return () => {
      listener = null;
    };
  });

  beforeEach(() => {
    listener = null;
    projectRead.mockReset();
    onCloudSyncEvent.mockClear();
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: { name: 'Book A', path: '/books/novel-a', type: 'novel' },
      projectOpenEpoch: 5,
    });
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      project: { cloudSyncRead: projectRead },
      settings: { onCloudSyncEvent },
    };
  });

  afterEach(() => {
    cleanup();
    delete (window as unknown as { closureDesktop?: unknown }).closureDesktop;
  });

  it('stays hidden on idle/disabled and renders on syncing/conflict/error/local-only-blocked', async () => {
    projectRead.mockResolvedValue({
      ok: true,
      query: 'status',
      status: makeStatus({ state: 'idle' }),
    });
    render(<CloudSyncStatusBadge />);
    await waitFor(() => expect(projectRead).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('status-bar-cloud-sync-badge')).toBeNull();

    act(() => {
      listener?.({
        scope: 'project',
        projectPath: '/books/other-book',
        state: 'error',
        updatedAt: '2026-12-20T03:00:00.000Z',
      });
    });
    expect(screen.queryByTestId('status-bar-cloud-sync-badge')).toBeNull();

    act(() => {
      listener?.({
        scope: 'project',
        projectPath: '/books/novel-a',
        state: 'conflict',
        conflictCount: 2,
        updatedAt: '2026-12-20T03:01:00.000Z',
      });
    });

    const badge = await screen.findByTestId('status-bar-cloud-sync-badge');
    expect(badge.getAttribute('data-cloud-sync-state')).toBe('conflict');
    expect(badge.textContent).toContain('2');
  });

  it('does not let global idle or lower-priority events mask project conflict/error badges', async () => {
    projectRead.mockResolvedValue({
      ok: true,
      query: 'status',
      status: makeStatus({ state: 'conflict', unresolvedConflictCount: 3 }),
    });
    render(<CloudSyncStatusBadge />);
    const badge = await screen.findByTestId('status-bar-cloud-sync-badge');
    expect(badge.getAttribute('data-cloud-sync-state')).toBe('conflict');
    expect(badge.textContent).toContain('3');

    // Global syncing & idle must not overwrite project conflict.
    act(() => {
      listener?.({ scope: 'global', state: 'syncing', updatedAt: '2026-12-20T03:02:00.000Z' });
    });
    expect(
      screen.getByTestId('status-bar-cloud-sync-badge').getAttribute('data-cloud-sync-state'),
    ).toBe('conflict');
    act(() => {
      listener?.({ scope: 'global', state: 'idle', updatedAt: '2026-12-20T03:03:00.000Z' });
    });
    expect(
      screen.getByTestId('status-bar-cloud-sync-badge').getAttribute('data-cloud-sync-state'),
    ).toBe('conflict');

    // Project error must also survive global idle.
    act(() => {
      listener?.({
        scope: 'project',
        projectPath: '/books/novel-a',
        state: 'error',
        updatedAt: '2026-12-20T03:04:00.000Z',
      });
      listener?.({ scope: 'global', state: 'idle', updatedAt: '2026-12-20T03:05:00.000Z' });
    });
    expect(
      screen.getByTestId('status-bar-cloud-sync-badge').getAttribute('data-cloud-sync-state'),
    ).toBe('error');

    // Higher-severity global error wins over project syncing, then clears to silent when both idle.
    act(() => {
      listener?.({
        scope: 'project',
        projectPath: '/books/novel-a',
        state: 'syncing',
        updatedAt: '2026-12-20T03:06:00.000Z',
      });
      listener?.({ scope: 'global', state: 'error', updatedAt: '2026-12-20T03:07:00.000Z' });
    });
    expect(
      screen.getByTestId('status-bar-cloud-sync-badge').getAttribute('data-cloud-sync-state'),
    ).toBe('error');

    act(() => {
      listener?.({
        scope: 'project',
        projectPath: '/books/novel-a',
        state: 'idle',
        updatedAt: '2026-12-20T03:08:00.000Z',
      });
      listener?.({ scope: 'global', state: 'idle', updatedAt: '2026-12-20T03:09:00.000Z' });
    });
    expect(screen.queryByTestId('status-bar-cloud-sync-badge')).toBeNull();
  });
});
