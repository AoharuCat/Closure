import {
  Component,
  Fragment,
  Suspense,
  lazy,
  type ErrorInfo,
  type MouseEvent,
  type ReactNode,
} from 'react';
import { Button, FluentIcon } from './fluent';
import { translate } from '../i18n/useI18n';
import { useAppStore } from '../store/appStore';
import { rememberDiagnosticInvokingFocus } from '../../features/observability/diagnosticDialogFocus';
import { callDesktopOptional } from '../api/callDesktop';

const LazyErrorBoundaryDiagnosticHost = lazy(() =>
  import('../../features/observability/DiagnosticReportDialog').then((mod) => ({
    default: mod.ErrorBoundaryDiagnosticHost,
  })),
);

type Props = {
  children: ReactNode;
  /** Optional values that automatically clear a tripped error state when changed (e.g. activePage). */
  resetKeys?: readonly unknown[];
  /** Optional surface identifier written to diagnostic logs. */
  surfaceName?: string;
};
type State = { hasError: boolean; error: Error | null; resetKey: number };

function resetKeysChanged(prev?: readonly unknown[], next?: readonly unknown[]): boolean {
  if (prev === next) return false;
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

export class ErrorBoundary extends Component<Props, State> {
  constructor(props: Props) {
    super(props);
    this.state = { hasError: false, error: null, resetKey: 0 };
  }

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { hasError: true, error };
  }

  componentDidUpdate(prevProps: Props) {
    if (this.state.hasError && resetKeysChanged(prevProps.resetKeys, this.props.resetKeys)) {
      this.setState((s) => ({ hasError: false, error: null, resetKey: s.resetKey + 1 }));
    }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    void callDesktopOptional('observability', 'writeLog', {
      level: 'error',
      message: error.message || 'Unhandled renderer error',
      meta: {
        surface: this.props.surfaceName,
        stack: error.stack,
        componentStack: info.componentStack ?? undefined,
      },
    });
  }

  // Bump resetKey so the child subtree is forced to remount with fresh state.
  // Just clearing hasError kept the same element tree, so a deterministic render
  // error re-threw immediately and the user was stuck on this screen.
  private handleReset = () => {
    this.setState((s) => ({ hasError: false, error: null, resetKey: s.resetKey + 1 }));
  };

  private handleReload = () => {
    window.location.reload();
  };

  private handleReport = (e: MouseEvent<HTMLButtonElement>) => {
    try {
      rememberDiagnosticInvokingFocus(e.currentTarget);
      useAppStore.getState().openDiagnosticReport();
    } catch {
      /* store unavailable */
    }
  };

  private t(key: string): string {
    let locale = 'en-US';
    try {
      locale = useAppStore.getState().resolvedLocale ?? 'en-US';
    } catch {
      /* store not ready */
    }
    return translate(locale, `errorBoundary.${key}`);
  }

  render() {
    if (this.state.hasError) {
      // CR-09-27-fluent2-integration-4：纵深防御二级闸。主 fallback 走 Fluent（Button /
      // FluentIcon）——若被捕获错误恰源于 Fluent/Griffel/theme 栈自身，fallback 再抛错
      // 会冲出本边界（main.tsx 中本边界之上无父边界）→ 级联 unmount 白窗。provider 安置
      // 已审计安全（本边界位于 ClosureFluentProvider 内部），此闸只覆盖 fallback 构建
      // （i18n 查表 / 图标解析等 render 同步段）抛错的低概率场景；命中时降级为无任何
      // Fluent 依赖的最小 plain-DOM 重载钮（应急路径，复用既有恢复回调与文案键，
      // 不受 §5 视觉规范约束；translate 为纯查表无抛错面，应急路径可安全复用）。
      try {
        return (
          <div className="error-boundary">
            <FluentIcon name="error" className="error-boundary-icon" />
            <h2 className="error-boundary-title">{this.t('title')}</h2>
            <p className="error-boundary-message">
              {this.state.error?.message || this.t('message')}
            </p>
            <div className="error-boundary-actions">
              <Button appearance="secondary" onClick={this.handleReset}>
                {this.t('tryAgain')}
              </Button>
              <Button appearance="secondary" onClick={this.handleReport}>
                {this.t('report')}
              </Button>
              <Button appearance="secondary" onClick={this.handleReload}>
                {this.t('reload')}
              </Button>
            </div>
            <Suspense fallback={null}>
              <LazyErrorBoundaryDiagnosticHost />
            </Suspense>
          </div>
        );
      } catch {
        return (
          <div className="error-boundary">
            <h2 className="error-boundary-title">{this.t('title')}</h2>
            <p className="error-boundary-message">
              {this.state.error?.message || this.t('message')}
            </p>
            <div className="error-boundary-actions">
              <button type="button" onClick={this.handleReload}>
                {this.t('reload')}
              </button>
            </div>
          </div>
        );
      }
    }
    return <Fragment key={this.state.resetKey}>{this.props.children}</Fragment>;
  }
}
