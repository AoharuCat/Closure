import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { Toast } from '../src/shared/components/Toast';
import { useToastStore } from '../src/shared/store/toastStore';
import {
  PreWriteReadinessModal,
  humanizeValveAuthorHint,
} from '../src/features/outline/PreWriteReadinessModal';
import { usePreWriteReadinessStore } from '../src/features/outline/preWriteReadinessStore';
import { WritingAuxDrawerHeader } from '../src/features/writing/WritingAuxDrawerHeader';
import { StatusBar } from '../src/features/status-bar/StatusBar';
import { useAppStore } from '../src/shared/store/appStore';
import { loadLocale, translate } from '../src/shared/i18n/useI18n';

const UI_ROOT = resolve(__dirname, '..');

function readUiCss(relPath: string): string {
  return readFileSync(resolve(UI_ROOT, relPath), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
}

afterEach(() => {
  cleanup();
  useToastStore.setState({ toasts: [] });
  usePreWriteReadinessStore.getState().closeValveModal();
  vi.restoreAllMocks();
});

describe('Wave 10 Core UI Visual Audit fixes (#157)', () => {
  it('VIS-P1-1: keeps .agent-side-tab below sticky/modal scrim layers', () => {
    const css = readUiCss('src/shared/styles/layout/workspace.css');
    const tabRuleMatch = css.match(/\.agent-side-tab\s*\{[\s\S]*?\}/);
    expect(tabRuleMatch?.[0]).toBeTruthy();
    expect(tabRuleMatch?.[0]).toContain('z-index: calc(var(--z-base) + 1);');
    expect(tabRuleMatch?.[0]).not.toContain('var(--z-sticky)');
    expect(css).toContain('body:has([role="dialog"], [role="alertdialog"]) .agent-side-tab');
  });

  it('VIS-P1-2 & VIS-P2-3: Toast uses Fluent ToastFooter with primary/secondary actions and StatusBar protects right-edge P keycap', async () => {
    const notificationsCss = readUiCss('src/shared/styles/layout/notifications.css');
    expect(notificationsCss).toContain('.closure-toast-actions');
    expect(notificationsCss).toContain('grid-column: 2 / -1;');

    const statusBarCss = readUiCss('src/shared/styles/layout/statusbar.css');
    expect(statusBarCss).toContain('.status-bar-hydration');
    expect(statusBarCss).toContain('.status-bar-hydration .closure-status-indicator__label');
    expect(statusBarCss).not.toContain('.status-bar-hydration .fui-Button__content');
    expect(statusBarCss).toContain('background: transparent;');
    expect(statusBarCss).toContain('border: none;');
    expect(statusBarCss).toContain('text-overflow: ellipsis;');
    expect(statusBarCss).toContain('.status-bar-palette');
    expect(statusBarCss).toContain('flex-shrink: 0;');

    // StatusBar renders frameless <StatusIndicator> (not grey <Badge>) and degrades to static ring when another loop runs
    const prevProject = useAppStore.getState().currentProject;
    const prevHydration = useAppStore.getState().hydrationProgress;
    const prevRunning = useAppStore.getState().activeSessionRunning;
    try {
      useAppStore.setState({
        resolvedLocale: 'zh-CN',
        currentProject: {
          projectId: '00999',
          name: '状态栏视觉验证',
          path: 'C:/tmp/status-vis',
          type: 'novel',
        },
        activeSessionRunning: false,
      } as never);
      useAppStore.getState().applyHydrationProgress({
        projectPath: 'C:/tmp/status-vis',
        epoch: 1,
        phase: 'shell',
      });
      const { rerender } = render(
        <ClosureFluentProvider>
          <StatusBar />
        </ClosureFluentProvider>,
      );
      const pill = screen.getByTestId('status-bar-hydration-pill');
      expect(pill.classList.contains('closure-status-indicator')).toBe(true);
      expect(pill.classList.contains('fui-Badge')).toBe(false);
      expect(pill).toHaveAttribute('role', 'status');
      expect(pill).toHaveAttribute('aria-live', 'polite');
      expect(pill).toHaveAttribute('title', translate('zh-CN', 'statusBar.hydrationShell'));
      expect(pill.querySelector('.closure-status-indicator__label')).toHaveTextContent(
        translate('zh-CN', 'statusBar.hydrationShell'),
      );

      act(() => {
        useAppStore.setState({ activeSessionRunning: true } as never);
      });
      rerender(
        <ClosureFluentProvider>
          <StatusBar />
        </ClosureFluentProvider>,
      );
      expect(
        screen
          .getByTestId('status-bar-hydration-pill')
          .querySelector('.closure-status-indicator__presence'),
      ).toBeTruthy();
      expect(
        screen
          .getByTestId('status-bar-hydration-pill')
          .querySelector('.closure-status-indicator__spinner'),
      ).toBeNull();
    } finally {
      cleanup();
      useAppStore.setState({
        currentProject: prevProject,
        hydrationProgress: prevHydration,
        activeSessionRunning: prevRunning,
      } as never);
    }

    render(
      <ClosureFluentProvider>
        <Toast />
      </ClosureFluentProvider>,
    );

    act(() => {
      useToastStore
        .getState()
        .showToast(
          '冷启动记忆待同步',
          'info',
          60_000,
          { label: '立即同步记忆', onClick: () => {} },
          { label: '稍后处理', onClick: () => {} },
        );
    });

    const footer = await waitFor(() => {
      const node = document.querySelector('.closure-toast-actions');
      expect(node).toBeTruthy();
      return node;
    });
    const buttons = footer?.querySelectorAll('button') ?? [];
    expect(buttons.length).toBe(2);
    expect(buttons[0]?.textContent).toContain('立即同步记忆');
    expect(buttons[1]?.textContent).toContain('稍后处理');
  });

  it('VIS-P1-3 & VIS-P2-2: PreWriteReadinessModal uses unified dialog chrome and humanizes author hints', () => {
    expect(
      humanizeValveAuthorHint(
        '请先与作者明确核心创作方向或一句话核心卖点（rawRequirement）与题材（genre/genre_tags）。',
      ),
    ).toBe('请先确认核心创作方向或一句话核心卖点与题材。');
    // P2-3：保留合法大写缩写与真实草稿标识，仅清洗 schema 字段与第三人称代理提示
    expect(
      humanizeValveAuthorHint(
        '工作台尚有未确认方案草稿（draft-01），且需核对视角 (POV) 与分级 (R18) / (AI)，请作者确认应用。',
      ),
    ).toBe(
      '工作台尚有未确认方案草稿（draft-01），且需核对视角 (POV) 与分级 (R18) / (AI)，请确认应用。',
    );
    expect(
      humanizeValveAuthorHint(
        '无影响本章的未决创作决策（open story_decisions）。项目尚无任何人物设定卡，请调用 character-architect 与作者共创主角卡。',
      ),
    ).toBe('无影响本章的未决创作决策。项目尚无任何人物设定卡，请先创建主角卡。');
    expect(humanizeValveAuthorHint('当前仅有次要角色卡，请与作者共建或升格核心 S 级主角卡。')).toBe(
      '当前仅有次要角色卡，请先补充或升格核心 S 级主角卡。',
    );

    const outlineCss = readUiCss('src/features/outline/outlineMirrorPrecheck.css');
    expect(outlineCss).toContain('.outline-valve-content.outline-valve-content');
    expect(outlineCss).toContain('padding-bottom: var(--space-lg);');
    expect(outlineCss).toContain('.outline-valve-item__badge.outline-valve-item__badge');
    expect(outlineCss).toContain('font-size: var(--fontSizeBase200, 12px);');
    // P2-1：阀门条目卡使用 100% 不透明 Fluent 中性底色（严禁壁纸态半透明 --surface-container-low）
    const valveItemBlock = outlineCss.match(/\.outline-valve-item\s*\{[\s\S]*?\}/)?.[0] ?? '';
    expect(valveItemBlock).toContain('background: var(--colorNeutralBackground2);');
    expect(valveItemBlock).not.toContain('--surface-container-low');

    act(() => {
      usePreWriteReadinessStore.getState().openValveModal({
        projectPath: '/tmp/book',
        episode: {
          id: 'ep-3',
          episodeNumber: 3,
          title: '第3集',
          summary: '',
        } as never,
        action: 'write',
        result: {
          ready: false,
          failedChecks: [
            {
              checkId: 'project-spec-missing',
              domain: 'foundation',
              summaryZh: '缺少核心立项设定（rawRequirement）',
              remediationTrack: 'requires_author_input',
              suggestedTools: [],
              authorQuestionHint:
                '请与作者明确本书核心方向（rawRequirement）与题材（genre/genre_tags）。',
            },
          ],
          autoRemediableChecks: [],
          authorInputChecks: [
            {
              checkId: 'project-spec-missing',
              domain: 'foundation',
              summaryZh: '缺少核心立项设定（rawRequirement）',
              remediationTrack: 'requires_author_input',
              suggestedTools: [],
              authorQuestionHint:
                '请与作者明确本书核心方向（rawRequirement）与题材（genre/genre_tags）。',
            },
          ],
        } as never,
      });
    });

    render(
      <ClosureFluentProvider>
        <PreWriteReadinessModal />
      </ClosureFluentProvider>,
    );

    const dialogSurface = document.querySelector('.outline-valve-dialog');
    expect(dialogSurface?.classList.contains('closure-global-dialog')).toBe(true);
    expect(screen.getByText('请先确认本书核心方向与题材。')).toBeTruthy();
    expect(screen.queryByText(/rawRequirement/)).toBeNull();
    expect(screen.queryByText(/genre_tags/)).toBeNull();
  });

  it('VIS-P2-1: unified global dialog footer band and sticky action bars use 100% opaque Fluent tokens', () => {
    const topbarCss = readUiCss('src/shared/styles/layout/topbar.css');
    const dialogActionsBlock =
      topbarCss.match(
        /\.closure-global-dialog \.fui-DialogActions\.fui-DialogActions\s*\{[\s\S]*?\}/,
      )?.[0] ?? '';
    expect(dialogActionsBlock).toContain(
      'border-top: 1px solid var(--border-subtle, var(--colorNeutralStroke2));',
    );
    expect(dialogActionsBlock).toContain('background-color: var(--colorNeutralBackground3);');
    expect(dialogActionsBlock).not.toContain('--surface-container');

    const visualStudioCss = readUiCss('src/features/editor/visualAssets/studio/visualStudio.css');
    const stickyBarBlock =
      visualStudioCss.match(/\.vs-compose-sticky-bar\s*\{[\s\S]*?\}/)?.[0] ?? '';
    expect(stickyBarBlock).toContain('background: var(--colorNeutralBackground1);');
    expect(stickyBarBlock).not.toContain('--card-bg');
  });

  it('VIS-P2-5 & VIS-P2-8: widens settings left rail, fixes ja-JP label, and adds SideNav compact fade', async () => {
    await loadLocale('ja-JP');
    expect(translate('ja-JP', 'settings.studioDictionary')).toBe('辞書・プライバシーぼかし');

    const settingsCss = readUiCss('src/shared/styles/layout/settings.css');
    expect(settingsCss).toContain(
      'grid-template-columns: clamp(216px, 21vw, 232px) minmax(0, 1fr);',
    );

    const sidebarCss = readUiCss('src/shared/styles/layout/sidebar.css');
    expect(sidebarCss).toContain('mask-image: linear-gradient(');
    expect(sidebarCss).toContain('height: 32px;');
  });

  it('VIS-P1-4 & VIS-P2-4: Writing aux drawer overlays below 900px, widens platform select, fades locked preview, and centers close button', () => {
    const writingCss = readUiCss('src/features/writing/writing.css');
    expect(writingCss).toContain('@container closure-detail-host (max-width: 899.98px)');
    expect(writingCss).toContain('grid-template-columns: minmax(0, 1fr) minmax(144px, 1.15fr);');
    expect(writingCss).toContain('.audit-rescue-locked-body');
    expect(writingCss).toContain('mask-image: linear-gradient(');
    expect(writingCss).toContain(
      '.writing-aux-unified-header__close.writing-aux-unified-header__close',
    );

    render(
      <ClosureFluentProvider>
        <WritingAuxDrawerHeader
          activeTab="rescue"
          canSwitchTab={true}
          canRescue={true}
          onSelectTab={() => {}}
          fallbackTitle="审校抢救"
          fallbackIcon="shield"
          closeLabel="关闭抽屉"
          onClose={() => {}}
        />
      </ClosureFluentProvider>,
    );

    const closeBtn = screen.getByRole('button', { name: '关闭抽屉' });
    expect(closeBtn.classList.contains('writing-aux-unified-header__close')).toBe(true);
  });
});
