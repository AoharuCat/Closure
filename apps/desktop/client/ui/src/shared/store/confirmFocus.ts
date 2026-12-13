let invoking: HTMLElement | null = null;
// 10-02 放弃更改路径（无命令面板，真机 D1/V3 实证）：resolveConfirm 的微任务
// `.then(ok => backToList())` 会先于 restore 的 rAF 卸载发起元素（面包屑随详情
// 视图卸载）。旧实现在 `!target.isConnected` 处整体 bail，焦点交接被竞态吃掉，
// 确认表面卸载时持焦 → Restorer 裸 .focus() 还原到设置之外的 rail 按钮 →
// tabster 活跃模态滞留死去的确认模态 + 设置表面孤儿 aria-hidden → 此后每次
// 点击设置内输入框都被 100ms 抢焦（诊断见任务 research/）。回退：发起元素
// 断连但其所在的对话框表面仍挂载时，把焦点交给表面内默认可聚焦元素——
// programmatic 焦点让 tabster setActive(该表面模态) → hiddenUpdate 自愈孤儿
// aria-hidden 与 activeId（V3 单变量红→绿，evidence/acc-diag-discard-
// intervention-timeline.json）。
let invokingSurface: HTMLElement | null = null;
// CR-PC-E3/B3（Phase C 增量审核）：restore 已排队待执行时若又有新的
// requestConfirm（resolve 后同帧微任务里链开下一帧确认），旧 restore 的一帧
// 回调会闯进新确认的合法模态清扫——用单调 token 使旧回调整体作废；新的
// remember 同时使任何在途 restore 失效（防误摘新表面的合法 aria-hidden /
// 把焦点送出模态陷阱）。链开场景当前无调用点，此为防御闭合。
let restoreEpoch = 0;

/**
 * 确认框开启时记下发起元素（10-02 真机发现 #3 修复）。
 *
 * 发起时焦点在发起方**或用户最后聚焦处**——多数调用点在发起控件的事件处理器
 * 内同步调用（此刻焦点即发起方）；少数异步路径（TimelinePanel/DeconJobPanel
 * 先 await IPC 再确认）等待期用户可合法移焦，记下的即最后焦点（CR-PC-E4：行为
 * 等价「焦点回最后位置」，勿据「必在发起方」推断时序）。上一帧确认框仍开着时
 * 的重叠发起沿用首发起元素，不把确认框内部元素错记为发起方；resolve 之后微
 * 任务里的续发（此刻焦点可能在 Fluent 错误还原的框外元素上）没有可区分的信
 * 号，按最后焦点记——该形态的关闭行为退回修复前基线，不劣化（CR-PC-B3/E6，
 * 当前无链式调用点）。
 */
export function rememberConfirmInvokingFocus() {
  restoreEpoch++; // 在途 restore（若有）作废：新确认开启后旧回调不得再动焦点/aria-hidden。
  const el = document.activeElement;
  if (el instanceof HTMLElement && el.closest('.closure-confirm-dialog')) return;
  invoking = el instanceof HTMLElement && el !== document.body ? el : null;
  invokingSurface = invoking?.closest<HTMLElement>('[role="dialog"], [role="alertdialog"]') ?? null;
}

/** 表面内默认可聚焦落点（回退用），按「input → button → tabindex」逐档优先级取
 *  第一个可用元素（各档内部按文档序）；跳过 disabled / hidden 控件与 tabster 注入
 *  的 data-tabster-dummy 哨兵（挂在表面内且 tabindex=0，会抢先命中）。逐档查询而
 *  非逗号单串：逗号列表只按文档序返回、不按列表序（首按钮排在搜索框前时会赢——
 *  与注释宣称的优先级相反，CR-…-E5 轮2）。
 *  刻意不含「aria-hidden 祖先内排除」：孤儿态正是**设置表面自身**带 aria-hidden，
 *  排除其后代会令回退落点永远选不中、自愈永不触发（CR-…-E4 轮2 建议未采纳）。 */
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

/**
 * 确认框关闭后的焦点与 aria-hidden 修复。
 *
 * 嵌套 Fluent 对话框（如设置内的离开确认）关闭时，Fluent 的关闭焦点还原会
 * 解析到对话框开启链外层的还原标记（顶栏入口钮），焦点逃出仍然打开的外层对
 * 话框；逃逸焦点随即触发 tabster 隐藏簿记的级联失灵——应用根被取消隐藏、外
 * 层对话框表面遗留孤儿 `aria-hidden="true"`，读屏 / 无障碍树里对话框隐形而
 * 工作区可达（真机 sky 树实测复现，CDP 全量 MutationObserver 定位）。修复限定
 * 在确认框关闭之后的一帧，且该帧内没有新的确认开启（token 作废）：不影响嵌套
 * modal 清扫本身的正确行为。三条路径的 aria-hidden 政策（CR-…-E1 轮2 统一）：
 *
 * 1. 发起元素仍连接且可用、无外来模态持焦：把焦点还给它；其所属表面带孤儿
 *    aria-hidden 时移除之——tabster 对非自身登记的属性值不再管理
 *    （augmentAttribute 的 origValue===value 短路），这类孤儿不会自愈（真机
 *    #3 实证），必须手剥。
 * 2. 发起元素已卸载/被禁用但其所在表面仍挂载（放弃更改路径：resolveConfirm
 *    的微任务 `backToList()` 卸载详情视图）：回退聚焦表面内默认可聚焦元素，
 *    **不剥** aria-hidden——programmatic 落点触发 tabster hiddenUpdate 自愈
 *    （真机 V3 首采样即愈）；此态孤儿/合法难辨，手剥有误剥风险。
 * 3. 任何路径上外来新模态已合法持有焦点（确认方在微任务里开了别的对话框）：
 *    整体让位——不抢焦点、不剥隔离。守卫对 1/2 两条路径一致生效（此前只在
 *    回退分支，CR-…-E1 轮2）；垂死中的确认表面自身不算外来模态，焦点还在
 *    它内部时正是要接回来的时刻。
 */
export function restoreConfirmInvokingFocus() {
  const target = invoking;
  const surface = invokingSurface;
  invoking = null;
  invokingSurface = null;
  if (!target && !surface) return;
  // 等一帧：让 Fluent 自己的关闭还原（错也罢对也罢）先落地，再纠正。
  const epoch = restoreEpoch;
  requestAnimationFrame(() => {
    if (epoch !== restoreEpoch) return; // 期间又有 requestConfirm：旧纠正整体放弃。
    // 发起元素已禁用（disabled 上 focus() 静默 no-op，CR-…-E6 轮2）视同不可用，
    // 与已卸载一起走表面回退。
    if (target && target.isConnected && !target.matches(':disabled')) {
      const targetSurface = target.closest<HTMLElement>('[role="dialog"], [role="alertdialog"]');
      const active = document.activeElement;
      if (
        active instanceof HTMLElement &&
        active !== target &&
        !active.closest('.closure-confirm-dialog') &&
        !(targetSurface && targetSurface.contains(active)) &&
        active.closest('[role="dialog"], [role="alertdialog"]')
      ) {
        return;
      }
      if (targetSurface?.getAttribute('aria-hidden') === 'true')
        targetSurface.removeAttribute('aria-hidden');
      if (document.activeElement !== target) target.focus();
      return;
    }
    // 发起元素已卸载/禁用（放弃更改路径）：表面存活才回退，否则（连表面一起
    // 没了）整体 no-op，不与外层还原链竞争。
    if (!surface || !surface.isConnected) return;
    const active = document.activeElement;
    if (
      active instanceof HTMLElement &&
      !surface.contains(active) &&
      !active.closest('.closure-confirm-dialog') &&
      active.closest('[role="dialog"], [role="alertdialog"]')
    ) {
      return;
    }
    defaultFocusableIn(surface)?.focus();
  });
}
