import { createContext, useContext, useEffect } from 'react';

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
