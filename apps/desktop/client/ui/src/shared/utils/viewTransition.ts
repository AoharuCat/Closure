import { flushSync } from 'react-dom';

type ViewTransitionLike = {
  /** 伪元素树创建完成、动画即将开始时 resolve；跳过/中断/非法状态时 reject。 */
  ready?: Promise<unknown>;
  /** update 回调执行完毕时 resolve；回调抛错或超时中断时 reject。 */
  updateCallbackDone?: Promise<unknown>;
  /** 过渡结束时 resolve；异常或中断时 reject。 */
  finished?: Promise<unknown>;
  /** 中断在途过渡，释放伪元素快照。 */
  skipTransition?: () => void;
};

type ViewTransitionDocument = Document & {
  startViewTransition?: (update: () => void) => ViewTransitionLike;
};

const swallowTransitionRejection = (): void => {};

let activeTransition: ViewTransitionLike | null = null;
let switchingCleanupRaf: number | null = null;

function setThemeSwitching(doc: Document, active: boolean): void {
  if (active) {
    doc.documentElement.dataset.themeSwitching = '1';
  } else {
    delete doc.documentElement.dataset.themeSwitching;
  }
}

function scheduleImmediateSwitchingCleanup(doc: Document): void {
  if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
    if (switchingCleanupRaf !== null && typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(switchingCleanupRaf);
    }
    switchingCleanupRaf = window.requestAnimationFrame(() => {
      switchingCleanupRaf = null;
      if (activeTransition === null) {
        setThemeSwitching(doc, false);
      }
    });
    return;
  }
  setThemeSwitching(doc, false);
}

/**
 * 主题 / 预设切换的交叉淡化（09-29 UI 美化 W1，design §5.2；M-P1-15 根治）。
 * - `update` 内的 store 写入经 `flushSync` 同步提交，View Transition 才能在同一次快照前后对比新旧画面；
 * - 切换瞬间短暂挂 `html[data-theme-switching="1"]` 抑制局部 `transition: color/background-color`，防止快照截到旧色/白闪；
 * - 连续点击时主动跳过前序在途过渡，并对 `ready` / `updateCallbackDone` / `finished` 全部挂载 `.catch()`，彻底根除 `AbortError` / `InvalidStateError` / `TimeoutError` 未捕获异常 Toast。
 */
export function withViewTransition(update: () => void): void {
  const doc = typeof document === 'undefined' ? undefined : (document as ViewTransitionDocument);
  if (!doc) {
    update();
    return;
  }

  // 若已有在途 ViewTransition，先安全跳过避免连击阻塞或重叠异常。
  if (activeTransition) {
    const prev = activeTransition;
    activeTransition = null;
    try {
      prev.skipTransition?.();
    } catch {
      // Ignore already-finished / detached transition state
    }
  }

  if (!doc.startViewTransition || doc.documentElement.dataset.motion === 'reduced') {
    setThemeSwitching(doc, true);
    try {
      update();
    } finally {
      scheduleImmediateSwitchingCleanup(doc);
    }
    return;
  }

  let didRunUpdate = false;
  const runUpdate = () => {
    if (didRunUpdate) return;
    didRunUpdate = true;
    // 在旧帧快照已采集、新帧样式计算前临时关闭元素过渡，杜绝白闪与暗色按钮滞留旧色。
    setThemeSwitching(doc, true);
    flushSync(update);
  };

  let vt: ViewTransitionLike | undefined;
  try {
    vt = doc.startViewTransition(runUpdate);
  } catch {
    // 隐藏窗、后台页签或浏览器非法状态同步抛出 InvalidStateError 时静默直切。
    if (!didRunUpdate) {
      setThemeSwitching(doc, true);
      try {
        update();
      } finally {
        scheduleImmediateSwitchingCleanup(doc);
      }
    } else {
      scheduleImmediateSwitchingCleanup(doc);
    }
    return;
  }

  if (!vt) {
    scheduleImmediateSwitchingCleanup(doc);
    return;
  }

  activeTransition = vt;
  // ViewTransition 的三个 Promise 均可能在连击/隐藏窗/超时时 reject，必须全部吞吐防 unhandledrejection。
  vt.ready?.catch(swallowTransitionRejection);
  vt.updateCallbackDone?.catch(swallowTransitionRejection);
  const finishedPromise = vt.finished;
  if (finishedPromise && typeof finishedPromise.then === 'function') {
    finishedPromise.catch(swallowTransitionRejection).finally(() => {
      if (activeTransition === vt) {
        activeTransition = null;
        setThemeSwitching(doc, false);
      }
    });
  } else {
    if (activeTransition === vt) {
      activeTransition = null;
    }
    scheduleImmediateSwitchingCleanup(doc);
  }
}
