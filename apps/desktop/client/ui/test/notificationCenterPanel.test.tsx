/**
 * W7b（09-29 UI 美化，R5.7 / R9）：通知中心下拉面迁到统一面板族。
 *
 * - 下拉面 = PanelShell floating（共享亚克力），保留 role="dialog" + 可达名 + 根类
 *   notification-dropdown（TopBar 外部点击关闭判定与既有锚点不变）。
 * - 空态 = 共享 EmptyState，且不加星芒（浮层是安静表面，design §10 星芒预算）。
 * - 有通知时：头部计数 + 「全部清空」仍是真实 clearNotifications；列表语义 list/listitem 不变。
 */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NotificationCenter } from '../src/features/notifications/NotificationCenter';
import { useAppStore } from '../src/shared/store/appStore';

beforeEach(() => {
  useAppStore.setState({
    notifications: [],
    unreadCount: 0,
    notificationPanelOpen: true,
    observabilitySnapshot: null,
    resolvedLocale: 'en-US',
  } as never);
});

afterEach(() => {
  cleanup();
});

describe('notification center floating panel', () => {
  it('empty: acrylic floating panel named as a dialog, quiet empty state without sparkles', () => {
    render(<NotificationCenter />);
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveClass(
      'notification-dropdown',
      'closure-panel--floating',
      'closure-acrylic',
    );
    expect(dialog).toHaveAccessibleName();
    const empty = dialog.querySelector('.closure-empty-state');
    expect(empty).not.toBeNull();
    expect(empty!.querySelector('[data-sparkle]')).toBeNull();
    expect(within(dialog).queryByRole('list')).toBeNull();
  });

  it('with items: list semantics kept, header count, clear-all clears the store', () => {
    useAppStore.setState({
      notifications: [
        {
          id: 'n1',
          title: 'Index rebuilt',
          body: 'All entries indexed',
          icon: 'check',
          timestamp: Date.now(),
          read: false,
        },
        { id: 'n2', title: 'Sync warning', timestamp: Date.now(), read: false },
      ],
      unreadCount: 2,
    } as never);
    render(<NotificationCenter />);
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getAllByRole('listitem')).toHaveLength(2);
    expect(dialog.querySelector('.closure-panel__count')).toHaveTextContent('2');
    const clear = dialog.querySelector('.notification-clear-btn') as HTMLButtonElement;
    expect(clear).not.toBeNull();
    act(() => {
      fireEvent.click(clear);
    });
    expect(useAppStore.getState().notifications).toHaveLength(0);
  });

  it('clears mixed observability snapshot items in standalone fallback mode when desktop IPC bridge is absent', async () => {
    delete (window as unknown as { closureDesktop?: unknown }).closureDesktop;
    useAppStore.setState({
      notifications: [{ id: 'n1', title: 'Session item', timestamp: Date.now(), read: true }],
      unreadCount: 0,
      observabilitySnapshot: {
        preferences: { basicEnabled: true, diagnosticsEnabled: false, noticeSeenVersion: 1 },
        policyVersion: 1,
        noticeRequired: false,
        connection: 'unconfigured',
        incidents: [
          {
            incidentId: '11111111-1111-4111-8111-111111111111',
            firstAt: '2026-11-12T08:00:00.000Z',
            at: '2026-11-12T08:00:00.000Z',
            code: 'renderer_error',
            source: 'renderer',
            severity: 'error',
            outcome: 'failed',
            count: 1,
            read: true,
          },
        ],
        uploads: [
          {
            objectId: '22222222-2222-4222-8222-222222222222',
            purpose: 'basic',
            state: 'queued',
            attempts: 0,
            nextAttemptAt: null,
            reason: 'unconfigured',
            createdAt: '2026-11-12T08:00:00.000Z',
            expiresAt: '2026-11-19T08:00:00.000Z',
            trigger: 'automatic',
            attachmentCount: 0,
            attachmentBytes: 0,
          },
          {
            objectId: '33333333-3333-4333-8333-333333333333',
            purpose: 'diagnostics',
            state: 'available',
            attempts: 1,
            nextAttemptAt: null,
            reason: null,
            createdAt: '2026-11-12T08:05:00.000Z',
            expiresAt: '2026-11-19T08:05:00.000Z',
            trigger: 'manual',
            code: 'renderer_error',
            attachmentCount: 0,
            attachmentBytes: 0,
          },
        ],
        stagedAttachments: [],
        localFault: null,
      },
    } as never);

    render(<NotificationCenter />);
    const dialog = screen.getByRole('dialog');
    // Silent basic telemetry is excluded from the bell feed (1 session + 1 incident + 1 diagnostics upload = 3)
    expect(within(dialog).getAllByRole('listitem')).toHaveLength(3);
    expect(dialog.textContent ?? '').not.toContain('Usage stats');

    // Switch to Transfers tab and clear only transfers first
    act(() => {
      fireEvent.click(within(dialog).getByRole('tab', { name: /Transfers \(1\)/ }));
    });
    const clearTransfers = dialog.querySelector('.notification-clear-btn') as HTMLButtonElement;
    expect(clearTransfers).not.toBeNull();
    await act(async () => {
      fireEvent.click(clearTransfers);
    });
    expect(useAppStore.getState().observabilitySnapshot?.uploads[1]?.dismissed).toBe(true);
    expect(useAppStore.getState().observabilitySnapshot?.incidents).toHaveLength(1);
    expect(useAppStore.getState().notifications).toHaveLength(1);

    // Switch back to All tab and clear remaining read incident + session notification
    act(() => {
      fireEvent.click(within(dialog).getByRole('tab', { name: 'All' }));
    });
    const clearAll = dialog.querySelector('.notification-clear-btn') as HTMLButtonElement;
    expect(clearAll).not.toBeNull();
    await act(async () => {
      fireEvent.click(clearAll);
    });
    expect(useAppStore.getState().notifications).toHaveLength(0);
    expect(useAppStore.getState().observabilitySnapshot?.incidents).toHaveLength(0);
    expect(within(dialog).queryByRole('list')).toBeNull();
  });
});
