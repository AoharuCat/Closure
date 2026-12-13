// F10（09-27-fluent2-integration）：Material Symbols 字体已随最后一个字形消费者
// （OverviewPage / ErrorBoundary）迁 FluentIcon 而退役——本地打包与 node_modules
// 依赖一并移除（AC2 unused compatibility，bundle 省 ~3.5MB woff2）。
import '@desktop-ui/shared/styles/global.css';
import { lazy, StrictMode, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from '@desktop-ui/app/App';
import { ErrorBoundary } from '@desktop-ui/shared/components/ErrorBoundary';
import { installDevErrorRing } from '@desktop-ui/shared/dev/consoleRing';
import { ClosureFluentProvider } from '@desktop-ui/shared/themes/ClosureFluentProvider';
import { UI_FONT_FAMILY } from '@desktop-ui/shared/themes/fluentTheme';

// R9 Agent 自调试基建：dev 态错误环。renderer 近期错误落 window.__orisonErrors，
// 由 apps/desktop/e2e/src/attach.ts 的 GET /errors 路由读取（AI 附着自查用）。
// 生产构建零字节：define 把 import.meta.env.DEV 替换为 false → 分支消除 → 本模块
// 再无引用点即被 rollup 整包剔除（须先于 createRoot 挂载，早期异常才有记录）。
if (import.meta.env.DEV) {
  installDevErrorRing(window);
}

// Explicit developer URL only; eliminated from production, never author navigation.
const FluentSamples = import.meta.env.DEV
  ? lazy(() => import('@desktop-ui/dev/FluentSamples'))
  : null;
const showSamples = import.meta.env.DEV && window.location.hash === '#/dev/fluent';

// CSS --font-ui 与 Fluent fontFamilyBase 使用同一内置字体栈，平台字体仅用于缺字回退。
// 挂载前写一次：放进 Provider 的 layout effect 会在运行中改动 <html> 内联样式，打断 Fluent
// 焦点管理对根节点的时序（settingsShellFocus 回归实证）。
document.documentElement.style.setProperty('--font-ui', UI_FONT_FAMILY);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ClosureFluentProvider>
      <ErrorBoundary>
        {showSamples && FluentSamples ? (
          <Suspense fallback={null}>
            <FluentSamples />
          </Suspense>
        ) : (
          <App />
        )}
      </ErrorBoundary>
    </ClosureFluentProvider>
  </StrictMode>,
);
