import {
  createContext,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useContext,
  useEffect,
  useRef,
} from 'react';

/**
 * 设置分页的「离开前确认」（09-29 UI 美化 W9，design §14.4）。
 *
 * 分页用 `useSettingsLeaveGuard(guard)` 登记一个函数；`SettingsDialog` 在切换分页、
 * 关闭对话框前调用它，返回 `false` 即取消这次离开。典型用法：模型详情有未保存的更改时
 * 弹「放弃未保存的更改？」确认。同一时刻只有当前分页的守卫生效（分页切换即卸载）。
 */
export type SettingsLeaveGuard = () => boolean | Promise<boolean>;

type Register = (guard: SettingsLeaveGuard | null) => void;

export const SettingsLeaveGuardContext = createContext<Register>(() => {});

/** 登记当前分页的离开守卫；传 `null` 表示无需确认。卸载时自动撤销。 */
export function useSettingsLeaveGuard(guard: SettingsLeaveGuard | null): void {
  const register = useContext(SettingsLeaveGuardContext);
  useEffect(() => {
    register(guard);
    return () => register(null);
  }, [register, guard]);
}

type BackdropLike = {
  onMouseDown?: (event: ReactMouseEvent<HTMLDivElement>) => void;
  onPointerDown?: (event: ReactPointerEvent<HTMLDivElement>) => void;
  [key: string]: unknown;
};

/**
 * SettingsDialog 离开守卫控制面：防重复询问竞态、取消后恢复弹窗焦点，并把遮罩
 * `onMouseDown`/`onPointerDown` 与 `motion.surface.backdrop` 安全合并（绝不被覆盖）。
 */
export function useSettingsLeaveController() {
  const leaveGuard = useRef<SettingsLeaveGuard | null>(null);
  const leavePromptPending = useRef(false);
  const surfaceRef = useRef<HTMLDivElement>(null);

  const registerLeaveGuard = useCallback((guard: SettingsLeaveGuard | null) => {
    leaveGuard.current = guard;
  }, []);

  const clearLeaveGuard = useCallback(() => {
    leaveGuard.current = null;
  }, []);

  const restoreSurfaceFocus = useCallback(() => {
    const surface = surfaceRef.current;
    if (!surface || (document.activeElement && document.activeElement !== document.body)) return;
    surface.focus();
    if (document.activeElement !== surface)
      surface.querySelector<HTMLElement>('.settings-dialog-close')?.focus();
  }, []);

  const whenLeaveAllowed = useCallback(
    (proceed: () => void) => {
      const guard = leaveGuard.current;
      if (!guard) {
        proceed();
        return;
      }
      if (leavePromptPending.current) return;
      leavePromptPending.current = true;
      void Promise.resolve(guard())
        .then((ok) => {
          if (ok) proceed();
          else restoreSurfaceFocus();
        })
        .catch(() => {})
        .finally(() => {
          leavePromptPending.current = false;
        });
    },
    [restoreSurfaceFocus],
  );

  const mergeSurfaceBackdrop = useCallback((surfaceProps: object) => {
    const raw = (surfaceProps as { backdrop?: unknown }).backdrop;
    const existing = raw && typeof raw === 'object' ? (raw as BackdropLike) : undefined;
    return {
      ...existing,
      onMouseDown: (event: ReactMouseEvent<HTMLDivElement>) => {
        if (leaveGuard.current) event.preventDefault();
        existing?.onMouseDown?.(event);
      },
      onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => {
        if (leaveGuard.current) event.preventDefault();
        existing?.onPointerDown?.(event);
      },
    };
  }, []);

  return {
    surfaceRef,
    registerLeaveGuard,
    clearLeaveGuard,
    whenLeaveAllowed,
    mergeSurfaceBackdrop,
  };
}
