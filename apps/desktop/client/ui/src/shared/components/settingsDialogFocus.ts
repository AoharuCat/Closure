let opener: HTMLElement | null = null;

/** Remember the stable control that opened the externally controlled settings dialog. */
export function rememberSettingsDialogOpener(element: HTMLElement | null) {
  opener = element?.isConnected ? element : null;
}

export function restoreSettingsDialogOpener() {
  const target = opener?.isConnected
    ? opener
    : document.querySelector<HTMLElement>('[data-settings-focus-trigger]');
  opener = null;
  requestAnimationFrame(() => target?.focus());
}

// 10-02 设置输入焦点缺陷（路径 C/D）：命令面板叠在设置对话框上方开启再关闭
// 时，Fluent 的关闭还原把焦点送到设置模态之外（顶栏视图钮 / 侧栏设置钮），
// 嵌套模态清扫还会在设置表面遗留孤儿 aria-hidden="true"——此后每次点击设置
// 内输入框都被 tabster _restoreModalizerFocus 程序化抢焦，文本输入全废
// （诊断全文见任务 research/）。与 confirmFocus.ts 同范式：面板开启（Fluent
// 接管焦点前）记下设置内部焦点，关闭时交还。
let paletteInvoking: HTMLElement | null = null;

/** 命令面板开启时记下设置内部的焦点元素；焦点不在设置内则不记（关闭时按设置表面回退）。 */
export function rememberPaletteSettingsFocus() {
  const el = document.activeElement;
  paletteInvoking = el instanceof HTMLElement && el.closest('.closure-settings-dialog') ? el : null;
}

/**
 * 命令面板关闭时的设置焦点交还（仅当设置对话框开着；closePalette 在
 * `set({ paletteOpen: false })` 之前调用——此刻面板表面仍挂载、退出动画未开始，
 * 即 §8.5 RUN2 验证时序）。
 *
 * **同步**交还（真机单变量红→绿实证）：此刻对设置内元素调用 focus() 是
 * programmatic 焦点，tabster `_onFocus` 走 `setActive(设置模态)` →
 * `hiddenUpdate()` 自动回收孤儿 aria-hidden 并纠正 activeId，100ms 抢焦计时器
 * 永不武装。旧实现「等一帧再纠正」落在面板退场动画**之内**（面板仍持焦），
 * 随后表面卸载时 Fluent/Restorer 把焦点裸还原到 rail 设置钮（非程序化路径），
 * 纠正被覆盖——用户真机复现的抢焦即此（RUN1 RED vs RUN2 GREEN 唯一变量）。
 *
 * 手动剥 aria-hidden 已移除：同步 setActive 后由 tabster 自愈（真机 RUN2/V3
 * 首采样即回收）；手动剥在面板仍开时剥的是活动模态的合法隔离状态，有误剥
 * 风险（CR-…-2 教训）。恢复目标断连（设置内部结构变化）时回退设置搜索框。
 *
 * 无记忆（面板开启时焦点不在设置内）→ 整体 no-op（CR-…-A2 轮2）：此刻焦点
 * 属于面板下方的其它对话框（面板命令开了新模态后再用全局快捷键叠开面板），
 * 强行落进设置会把焦点送进**非顶层**模态——交还给 Fluent 自己的还原（回到
 * 面板开启前的位置）。表面回退只服务「有记忆但目标断连」这一种情况。
 */
export function restorePaletteSettingsFocus() {
  const target = paletteInvoking;
  paletteInvoking = null;
  const surface = document.querySelector<HTMLElement>('.closure-settings-dialog');
  // 设置未开/已关（其自身的 opener 还原接管）：整体 no-op，普通面板关闭契约不变。
  if (!surface?.isConnected) return;
  // 无设置侧记忆：见上——不凭空把焦点送进设置层。
  if (!target) return;
  // 记忆目标断连（设置内部结构变化）时回退设置搜索框（§8.1 声明的落点）：按
  // 「input → button → tabindex」逐档优先级取第一个可用元素（真实设置表面里
  // 头部关闭钮排在导航搜索框**之前**，逗号单串按文档序会落到关闭钮上——
  // CR-…-E4 轮2；逐档查询与 confirmFocus.ts 的 defaultFocusableIn 同型，
  // 收敛为共享机制归 CR-…-5 defer）。跳过 disabled/hidden 控件与 tabster 的
  // data-tabster-dummy 哨兵（挂在表面内且 tabindex=0，会抢先命中）。
  const landing =
    target.isConnected && surface.contains(target) ? target : defaultFocusableIn(surface);
  if (!landing) return;
  // 面板命令新开的模态已合法持有焦点（执行序 close→handler 一般不达此处，
  // 防御性守卫）：不抢。面板自身与设置表面不算外部模态。
  const active = document.activeElement;
  if (
    active instanceof HTMLElement &&
    !active.closest('.cmd-palette') &&
    !surface.contains(active) &&
    active.closest('[role="dialog"], [role="alertdialog"]')
  ) {
    return;
  }
  landing.focus();
}

/** 与 confirmFocus.ts 的 defaultFocusableIn 同型的落点选择（逐档优先级；两处
 *  刻意保持局部副本，收敛为共享模态焦点机制属 CR-…-5 defer 的架构范围）。 */
const LANDING_SELECTORS = [
  'input:not([disabled]):not([type=hidden])',
  'button:not([disabled])',
  '[tabindex]:not([tabindex="-1"]):not([disabled]):not([data-tabster-dummy])',
];
function defaultFocusableIn(surface: HTMLElement): HTMLElement | null {
  for (const selector of LANDING_SELECTORS) {
    const el = surface.querySelector<HTMLElement>(selector);
    if (el) return el;
  }
  return null;
}
