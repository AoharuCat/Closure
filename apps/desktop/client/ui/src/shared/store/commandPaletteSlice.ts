import type { StateCreator } from 'zustand';
import {
  rememberPaletteSettingsFocus,
  restorePaletteSettingsFocus,
} from '../components/settingsDialogFocus';

export type PaletteMode = 'commands' | 'files';

export type CommandPaletteSlice = {
  paletteOpen: boolean;
  paletteMode: PaletteMode;
  openPalette: (mode?: PaletteMode) => void;
  closePalette: () => void;
};

export const createCommandPaletteSlice: StateCreator<
  CommandPaletteSlice,
  [],
  [],
  CommandPaletteSlice
> = (set, get) => ({
  paletteOpen: false,
  paletteMode: 'commands',

  openPalette(mode = 'commands') {
    // 面板可能叠在设置对话框上方开启：此刻（Fluent 接管焦点前）记下设置内部
    // 焦点，供关闭恢复（10-02 设置焦点缺陷路径 C/D，见 settingsDialogFocus.ts）。
    // 只在关→开边沿记（CR-…-1）：已开时全局快捷键仍会重入（TopBar Shift+p/'p'
    // 在面板持有焦点时照常触发），此刻 activeElement 已在面板内，重算会把设置
    // 焦点记忆覆写成 null，关闭恢复 no-op，路径 D 缺陷复发。模式切换同理保留
    // 首次开启时的记忆。
    if (!get().paletteOpen) rememberPaletteSettingsFocus();
    set({ paletteOpen: true, paletteMode: mode });
  },

  closePalette() {
    // 幂等（CR-…-E7 轮2）：已关状态下重放关闭不再重放交还——记忆已被上次关闭
    // 消费，重放会走表面回退凭空把焦点抢进设置。
    if (!get().paletteOpen) return;
    // 设置退出窗口守卫（CR-…-E2 轮2）：setSettingsDialogOpen(false) 后表面仍在
    // 退场动画中挂载 ~250ms，此刻交还会把焦点送进垂死表面，卸载瞬间 Restorer
    // 裸还原即复现路径 D。标志明确为 false 时不交还；未知/缺省（最小组合
    // store 的测试形态）按原行为放行。跨 slice 读经 get() 断言展开是
    // state-management spec 的既有惯例（panelsSlice 同款）。
    const { settingsDialogOpen } = get() as unknown as { settingsDialogOpen?: boolean };
    // Esc 与命令执行两个关闭口都汇到这里：**同步**（在 set 之前、面板表面仍挂载
    // 仍持焦时）把焦点交还给仍开着的设置——programmatic 焦点令 tabster setActive
    // 自愈孤儿 aria-hidden/activeId（真机 RUN2 单变量红→绿，详见
    // settingsDialogFocus.ts）；设置未开时整体 no-op，普通面板关闭还原契约不变。
    if (settingsDialogOpen !== false) restorePaletteSettingsFocus();
    set({ paletteOpen: false });
  },
});
