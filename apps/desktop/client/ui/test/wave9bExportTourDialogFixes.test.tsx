// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { ExportDialog, buildChapterHintMap } from '../src/shared/components/ExportDialog';
import { SettingsDialog } from '../src/shared/components/SettingsDialog';
import { SpotlightTourOverlay } from '../src/features/tour/SpotlightTourOverlay';
import { useTourStore } from '../src/features/tour/tourStore';
import { useAppStore } from '../src/shared/store/appStore';
import { useModalStackStore } from '../src/shared/store/modalStackStore';

describe('Wave 9B Batch 1：ExportDialog phase_ref 卷名 / 导览隔离 / Escape 与离项关闭', () => {
  const initialState = useAppStore.getState();

  beforeEach(() => {
    cleanup();
    document.documentElement.dataset.motion = 'reduced';
    useTourStore.setState({ active: false, stepIndex: 0, sandboxReplayData: null });
    useModalStackStore.setState({ entries: [] });
    useAppStore.setState(initialState, true);
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      animationEffects: false,
      currentProject: {
        path: 'C:/Projects/BookA',
        name: '测试小说',
        type: 'novel',
        projectId: '00002',
      } as never,
    });
  });

  afterEach(() => {
    cleanup();
    delete document.documentElement.dataset.motion;
    vi.restoreAllMocks();
  });

  it('BUG-W9B-P1-01：buildChapterHintMap 读取 episode_outlines.phase_ref 并按序回退匹配无 chapterId 的章节，保留 volumeTitle', () => {
    const novelChapters = [
      { id: 'ch-01', title: '第一章 觉醒' },
      { id: 'ch-02', title: '第二章 契约' },
      { id: 'ch-03', title: '第三章 远征' },
    ];
    const creativeFields = {
      outline: {
        phases: [
          { id: 'phase-1', title: '第一卷：星火初燃' },
          { id: 'phase-2', title: '第二卷：暗潮涌动' },
        ],
      },
      episode_outlines: [
        { id: 'ep-1', index: 0, title: '觉醒', phase_ref: 'phase-1' },
        { id: 'ep-2', index: 1, title: '契约', phase_ref: 'phase-1' },
        { id: 'ep-3', index: 2, title: '远征', phase_ref: 'phase-2' },
      ],
    };

    const hints = buildChapterHintMap(novelChapters, creativeFields, {});
    expect(hints.get('ch-01')?.volumeTitle).toBe('第一卷：星火初燃');
    expect(hints.get('ch-02')?.volumeTitle).toBe('第一卷：星火初燃');
    expect(hints.get('ch-03')?.volumeTitle).toBe('第二卷：暗潮涌动');
  });

  it('BUG-W9B-P1-02：退出 00000 示范书或切入普通项目时立即关闭 6 站聚光灯导览，绝不跨项目串台残留', async () => {
    useAppStore.setState({
      currentProject: {
        path: 'C:/Temp/showcase-sandbox/magical-girl-rice-shower',
        name: '魔法少女米浴',
        type: 'novel',
        projectId: '00000',
        isSandboxShowcase: true,
      } as never,
    });

    render(
      <ClosureFluentProvider>
        <div>
          <div data-tour-target="tour-overview-guardrails">Guardrails</div>
          <SpotlightTourOverlay />
        </div>
      </ClosureFluentProvider>,
    );

    act(() => {
      useTourStore.getState().startTour(0);
    });
    expect(await screen.findByTestId('spotlight-coachmark')).toBeInTheDocument();

    // 切入普通真实项目：导览自动清理，coachmark 立刻消失
    act(() => {
      useAppStore.setState({
        currentProject: {
          path: 'C:/Projects/RealBook',
          name: '真实作品',
          type: 'novel',
          projectId: '00002',
        } as never,
      });
    });
    await waitFor(() => {
      expect(useTourStore.getState().active).toBe(false);
      expect(screen.queryByTestId('spotlight-coachmark')).toBeNull();
    });

    // 普通项目中再次误调用 startTour 也会被直接拦截
    act(() => {
      useTourStore.getState().startTour(0);
    });
    expect(useTourStore.getState().active).toBe(false);
    expect(screen.queryByTestId('spotlight-coachmark')).toBeNull();

    // 无打开项目（currentProject === null）直接调用 startTour 同样拦截，绝不写入持久化进度
    const savePrefsSpy = vi.fn().mockResolvedValue({ ok: true });
    (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
      ...((window as unknown as { closureDesktop?: Record<string, unknown> }).closureDesktop ?? {}),
      settings: { saveUserPreferences: savePrefsSpy },
    };
    act(() => {
      useAppStore.setState({ currentProject: null });
      useTourStore.getState().startTour(0);
    });
    expect(useTourStore.getState().active).toBe(false);
    expect(savePrefsSpy).not.toHaveBeenCalled();
  });

  it('BUG-W9B-P2-02：SettingsDialog 与 ExportDialog 响应 Escape 关闭、严格遵守 modalStackStore 栈顶序且 ExportDialog 离项关闭', async () => {
    const onSettingsClose = vi.fn();
    const { unmount } = render(
      <ClosureFluentProvider>
        <SettingsDialog open onClose={onSettingsClose} />
      </ClosureFluentProvider>,
    );

    // 同级 dialog 子弹窗叠在 SettingsDialog 之上时，按 Escape 严禁越级关闭底层 SettingsDialog
    act(() => {
      useModalStackStore
        .getState()
        .pushModal({ id: 'child-settings-subdialog', priority: 'dialog' });
    });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onSettingsClose).not.toHaveBeenCalled();

    // 子弹窗移除后 SettingsDialog 回到栈顶，按 Escape 正常关闭
    act(() => {
      useModalStackStore.getState().removeModal('child-settings-subdialog');
    });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onSettingsClose).toHaveBeenCalledTimes(1);
    unmount();

    // ExportDialog 同样遵守栈顶序，并在栈顶时响应 Escape 关闭
    const onExportCloseEsc = vi.fn();
    const exp1 = render(
      <ClosureFluentProvider>
        <ExportDialog onClose={onExportCloseEsc} />
      </ClosureFluentProvider>,
    );
    act(() => {
      useModalStackStore.getState().pushModal({ id: 'child-export-subdialog', priority: 'dialog' });
    });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onExportCloseEsc).not.toHaveBeenCalled();
    act(() => {
      useModalStackStore.getState().removeModal('child-export-subdialog');
    });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onExportCloseEsc).toHaveBeenCalledTimes(1);
    exp1.unmount();

    // ExportDialog 在返回项目列表（currentProject 置 null）时自动卸载关闭
    const onExportCloseLeave = vi.fn();
    render(
      <ClosureFluentProvider>
        <ExportDialog onClose={onExportCloseLeave} />
      </ClosureFluentProvider>,
    );
    expect(onExportCloseLeave).not.toHaveBeenCalled();
    act(() => {
      useAppStore.setState({ currentProject: null });
    });
    await waitFor(() => expect(onExportCloseLeave).toHaveBeenCalledTimes(1));
  });

  it('Round 6：SpotlightTourOverlay 接入 modalStackStore，仅在栈顶响应 Escape 且切入沙盒时 effectiveActive 触发测量', async () => {
    const sandboxProject = {
      path: 'C:/Temp/showcase-sandbox/magical-girl-rice-shower',
      name: '魔法少女米浴',
      type: 'novel',
      projectId: '00000',
      isSandboxShowcase: true,
    } as never;

    useAppStore.setState({ currentProject: sandboxProject });
    const onSettingsClose = vi.fn();

    const { rerender } = render(
      <ClosureFluentProvider>
        <div>
          <div data-tour-target="tour-overview-guardrails">Guardrails</div>
          <SpotlightTourOverlay />
        </div>
      </ClosureFluentProvider>,
    );

    const target = screen.getByText('Guardrails');
    vi.spyOn(target, 'getBoundingClientRect').mockReturnValue(
      DOMRect.fromRect({ x: 80, y: 80, width: 320, height: 140 }),
    );

    act(() => {
      useTourStore.getState().startTour(0);
    });
    expect(await screen.findByTestId('spotlight-coachmark')).toBeInTheDocument();
    expect(useModalStackStore.getState().isTopModal('spotlight-tour-overlay')).toBe(true);

    // 导览期间打开更高优先级 SettingsDialog：按 Escape 只关弹窗，严禁误关导览
    rerender(
      <ClosureFluentProvider>
        <div>
          <div data-tour-target="tour-overview-guardrails">Guardrails</div>
          <SpotlightTourOverlay />
          <SettingsDialog open onClose={onSettingsClose} />
        </div>
      </ClosureFluentProvider>,
    );
    expect(useModalStackStore.getState().isTopModal('settings-dialog')).toBe(true);
    expect(useModalStackStore.getState().isTopModal('spotlight-tour-overlay')).toBe(false);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onSettingsClose).toHaveBeenCalledTimes(1);
    expect(useTourStore.getState().active).toBe(true);

    // 弹窗关闭后导览回到栈顶：再按 Escape 正常关闭导览
    rerender(
      <ClosureFluentProvider>
        <div>
          <div data-tour-target="tour-overview-guardrails">Guardrails</div>
          <SpotlightTourOverlay />
        </div>
      </ClosureFluentProvider>,
    );
    expect(useModalStackStore.getState().isTopModal('spotlight-tour-overlay')).toBe(true);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(useTourStore.getState().active).toBe(false);

    // effectiveActive 依赖验证：active=true 时从真实项目切入 00000 沙盒，useLayoutEffect 重新运行并测量出聚光灯裁切框
    act(() => {
      useAppStore.setState({
        currentProject: {
          path: 'C:/Projects/RealBook',
          name: '真实作品',
          type: 'novel',
          projectId: '00002',
        } as never,
      });
      useTourStore.setState({ active: true, stepIndex: 0 });
    });
    expect(screen.queryByTestId('spotlight-cutout-hole')).toBeNull();

    act(() => {
      useAppStore.setState({ currentProject: sandboxProject });
    });
    expect(await screen.findByTestId('spotlight-cutout-hole')).toBeInTheDocument();
  });
});
