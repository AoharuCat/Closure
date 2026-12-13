import type { StateCreator } from 'zustand';
import { registerProjectReset } from './resetRegistry';

export type NotificationScope = 'global' | 'project';

export type NotificationItem = {
  id: string;
  /**
   * 去重身份（quarantine-notify，2026-08-27）：同 key 的通知仍在列表中时，后续同 key 的
   * push 被忽略（防重）。用户「清除全部」后视为已读历史，同 key 新事实可再次出现。
   */
  key?: string;
  /** 区分全局通知与项目级通知（P2-02）：切项目时仅清理项目级告警，保留全局通知。 */
  scope: NotificationScope;
  title: string;
  body?: string;
  icon?: string;
  timestamp: number;
  read: boolean;
};

export type NotificationSlice = {
  notifications: NotificationItem[];
  unreadCount: number;
  notificationPanelOpen: boolean;
  toggleNotificationPanel: () => void;
  pushNotification: (
    title: string,
    body?: string,
    icon?: string,
    key?: string,
    scope?: NotificationScope,
  ) => void;
  markAllRead: () => void;
  clearNotifications: () => void;
};

export const createNotificationSlice: StateCreator<NotificationSlice, [], [], NotificationSlice> = (
  set,
  get,
) => {
  registerProjectReset(() => {
    const remaining = get().notifications.filter((n) => n.scope === 'global');
    set({
      notifications: remaining,
      unreadCount: remaining.filter((n) => !n.read).length,
    });
  });

  return {
    notifications: [],
    unreadCount: 0,
    notificationPanelOpen: false,
    toggleNotificationPanel: () => {
      const opening = !get().notificationPanelOpen;
      if (opening) {
        set({
          notificationPanelOpen: true,
          notifications: get().notifications.map((n) => ({ ...n, read: true })),
          unreadCount: 0,
        });
      } else {
        set({ notificationPanelOpen: false });
      }
    },
    pushNotification: (title, body, icon, key, scope) => {
      // key 去重（quarantine-notify AC2 防重）：同 key 通知未清空前不重复追加。
      if (key && get().notifications.some((n) => n.key === key)) return;
      const inferredScope: NotificationScope =
        scope ??
        (key?.startsWith('project-') ||
        Boolean((get() as { currentProject?: unknown }).currentProject)
          ? 'project'
          : 'global');
      const item: NotificationItem = {
        id: `n-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        key,
        scope: inferredScope,
        title,
        body,
        icon,
        timestamp: Date.now(),
        read: false,
      };
      const next = [item, ...get().notifications].slice(0, 50);
      set({ notifications: next, unreadCount: next.filter((n) => !n.read).length });
    },
    markAllRead: () =>
      set({
        notifications: get().notifications.map((n) => ({ ...n, read: true })),
        unreadCount: 0,
      }),
    clearNotifications: () => set({ notifications: [], unreadCount: 0 }),
  };
};
