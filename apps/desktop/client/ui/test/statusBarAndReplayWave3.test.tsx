// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StatusBar } from '../src/features/status-bar/StatusBar';
import { SideNav } from '../src/features/side-nav/SideNav';
import { Step4LaunchShowcase } from '../src/features/onboarding/steps/Step4LaunchShowcase';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';

const uiRoot = resolve(__dirname, '..');
const readSrc = (rel: string) => readFileSync(resolve(uiRoot, 'src', rel), 'utf8');

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    locale: 'zh-CN',
    activePage: 'outline',
    mainView: 'page',
    activeFilePath: 'chapters/ch01.md',
    openFiles: [
      {
        path: 'chapters/ch01.md',
        name: 'ch01.md',
        content: '你好世界',
        savedContent: '你好世界',
        dirty: false,
      },
    ],
    currentProject: null,
    hydrationProgress: null,
    gitRepoStatus: null,
    activeSessionRunning: false,
    agentError: null,
    agentSessionId: null,
    pendingQuestionsBySession: {},
    pendingToolConfirmBySession: {},
    saveStatus: 'idle',
    lastSavedAt: null,
  } as never);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('StatusBar page indicator visibility', () => {
  it('shows active page name when mainView is page even if an open file is tracked', () => {
    const { container } = render(
      <ClosureFluentProvider>
        <StatusBar />
      </ClosureFluentProvider>,
    );
    const pageEl = container.querySelector('.status-bar-page');
    expect(pageEl).not.toBeNull();
    expect(pageEl?.textContent).toBe(translate('zh-CN', 'nav.outline'));
  });

  it('hides page name only when mainView is files with an active file', () => {
    useAppStore.setState({ mainView: 'files' });
    const { container } = render(
      <ClosureFluentProvider>
        <StatusBar />
      </ClosureFluentProvider>,
    );
    expect(container.querySelector('.status-bar-page')).toBeNull();
  });
});

describe('SideNav active extended group aria label', () => {
  it('uses nav.moreToolsActiveAria when an extended page is active', () => {
    useAppStore.setState({ activePage: 'assets', mainView: 'page' } as never);
    render(
      <ClosureFluentProvider>
        <SideNav labelled />
      </ClosureFluentProvider>,
    );
    const toggle = screen.getByTestId('sidenav-more-tools-toggle');
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const aria = toggle.getAttribute('aria-label') ?? '';
    expect(aria).not.toBe('');
    expect(aria).not.toBe(translate('zh-CN', 'nav.collapseMoreTools', { count: 5 }));
    expect(aria).not.toBe(translate('zh-CN', 'nav.expandMoreTools', { count: 5 }));
  });
});

describe('Step4LaunchShowcase quiet steady state', () => {
  it('hides readiness pills when model is already ready', () => {
    const t = (key: string) => key;
    render(
      <ClosureFluentProvider>
        <Step4LaunchShowcase
          t={t}
          hasModelReady
          launching={false}
          launchError={null}
          busy={false}
          onLaunchShowcase={vi.fn()}
          onCreateFirstProject={vi.fn()}
        />
      </ClosureFluentProvider>,
    );
    expect(screen.queryByTestId('onboarding-step4-model-pill')).toBeNull();
    expect(screen.queryByText('guide.v3.step4.pillAppearance')).toBeNull();
  });

  it('shows neutral offline notice when model is not ready', () => {
    const t = (key: string) => key;
    render(
      <ClosureFluentProvider>
        <Step4LaunchShowcase
          t={t}
          hasModelReady={false}
          launching={false}
          launchError={null}
          busy={false}
          onLaunchShowcase={vi.fn()}
          onCreateFirstProject={vi.fn()}
        />
      </ClosureFluentProvider>,
    );
    const pill = screen.getByTestId('onboarding-step4-model-pill');
    expect(pill.className).toContain('closure-onb-ready-pill--neutral');
    expect(pill.textContent).toContain('guide.v3.step4.pillModelOffline');
  });
});

describe('Theme tokens, sidebar motion, and replay layout invariants', () => {
  it('dark tokens use deepened chrome surface and opacity', () => {
    const tokens = readSrc('shared/styles/tokens.css');
    expect(tokens).toContain('--surface-container-low: #262928;');
    expect(tokens).toContain('--material-chrome-fill: rgba(32, 35, 34, 0.88);');
    expect(tokens).toContain('--material-layer-fill: rgba(25, 28, 27, 0.92);');
  });

  it('sidebar label fade uses duration token and replay locks 760px reading width', () => {
    const sidebarCss = readSrc('shared/styles/layout/sidebar.css');
    expect(sidebarCss).toContain('animation: closure-nav-label-fade-in var(--duration-faster)');

    const replayCss = readSrc('features/tour/SpotlightTourOverlay.css');
    expect(replayCss).toContain('max-width: var(--chat-reading-max-width, 760px);');

    const replaySrc = readSrc('features/tour/ShowcaseReplayPanel.tsx');
    expect(replaySrc).not.toContain('✓');
    expect(replaySrc).toContain('showcase-replay-panel__inner');
  });
});
