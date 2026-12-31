import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, fireEvent } from '@testing-library/react';
import { useAppStore } from '../src/shared/store/appStore';
import { useOutlineViewStore } from '../src/shared/store/outlineViewStore';
import { OutlineEditor } from '../src/features/editor/OutlineEditor';

vi.mock('../src/features/editor/TiptapEditor', () => ({
  TiptapEditor: ({
    content = '',
    onChange,
  }: {
    content?: string;
    onChange?: (value: string) => void;
  }) => (
    <textarea
      aria-label="Mock Tiptap"
      value={content}
      onChange={(e) => onChange?.(e.target.value)}
    />
  ),
}));

declare global {
  interface Window {
    closureDesktop: any;
  }
}

describe('OutlineEditor regressions', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    useAppStore.setState({
      currentProject: { name: 'Demo', path: '/demo', type: 'novel' },
      projectDocumentHydrated: false,
      creativeFields: {},
      fieldMetadata: {},
      resolvedLocale: 'en-US',
    } as any);
    useOutlineViewStore.setState({
      outlineView: {
        selectedPhaseId: null,
        detailOpen: false,
        draftsOpen: { characters: false, arc: false, pacing: false },
        viewMode: 'grid',
      },
      outlineViewHydratedPath: '/demo',
      viewMode: 'grid',
      inspectorTarget: null,
      outlineJumpTarget: null,
    });
    (globalThis.window as any) = globalThis.window ?? {};
    (window as any).closureDesktop = { setting: { syncField: vi.fn(async () => undefined) } };
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('首次渲染且 store 尚未 hydrate 时，不应立即把空 outline 落盘', async () => {
    const { container, unmount } = render(<OutlineEditor />);

    // 未 hydrate 时只渲染骨架屏，不挂载表单（W7a：骨架屏迁共享 PanelLoading——探针随之改为其根类）
    expect(container.querySelector('.closure-panel-loading')).toBeInTheDocument();
    expect(container.querySelector('.outline-core')).toBeNull();
    await vi.advanceTimersByTimeAsync(600);

    expect(window.closureDesktop.setting.syncField).not.toHaveBeenCalled();

    unmount();
    await vi.runOnlyPendingTimersAsync();
  });

  it('连续手动输入：本地值不被回灌覆盖，且只 debounce 落盘一次', async () => {
    useAppStore.setState({
      projectDocumentHydrated: true,
      // updateField writes a new object into store.creativeFields.outline;
      // the editor must NOT re-hydrate from its own write and clobber typing.
      updateField: (field: string, data: unknown) => {
        useAppStore.setState(
          (s) => ({ creativeFields: { ...s.creativeFields, [field]: data } }) as any,
        );
        if (field === 'outline') {
          void window.closureDesktop.setting.syncField('/demo', field, data);
        }
      },
    } as any);

    const { container, unmount } = render(<OutlineEditor />);
    const input = container.querySelector('.outline-tag-input') as HTMLInputElement;
    expect(input).toBeTruthy();

    // Type three characters with re-renders between (store updates round-trip).
    fireEvent.change(input, { target: { value: 'a' } });
    await vi.advanceTimersByTimeAsync(100);
    fireEvent.change(input, { target: { value: 'ab' } });
    await vi.advanceTimersByTimeAsync(100);
    fireEvent.change(input, { target: { value: 'abc' } });

    // Mid-burst the input keeps the latest value (not reverted to a stale one).
    expect((container.querySelector('.outline-tag-input') as HTMLInputElement).value).toBe('abc');

    // Debounce not yet elapsed → no write.
    expect(window.closureDesktop.setting.syncField).not.toHaveBeenCalled();

    // After the debounce window, exactly one write with the final value.
    await vi.advanceTimersByTimeAsync(600);
    expect(window.closureDesktop.setting.syncField).toHaveBeenCalledTimes(1);
    const [, field, data] = (window.closureDesktop.setting.syncField as any).mock.calls[0];
    expect(field).toBe('outline');
    expect((data as { story_type?: string }).story_type).toBe('abc');
    // Input still shows what was typed — no clobber from the self-write echo.
    expect((container.querySelector('.outline-tag-input') as HTMLInputElement).value).toBe('abc');

    unmount();
    await vi.runOnlyPendingTimersAsync();
  });

  it('P0-03：大纲页打字自动保存时完整保留根级 story_units 与 V3 可选扩展键，绝不静默抹空', async () => {
    const rootUnits = [
      {
        id: 'root-unit-1',
        title: '黑市夺丹小闭环',
        estimated_episodes: 6,
        plot_mode: '求生破局',
        six_steps: {
          incident: '丹药告急被迫夜入黑市',
          desire: '换到筑基残方并全身而退',
          obstacle: '执法堂暗桩封锁出口',
          solution: '借拍卖行暗道反嫁祸宿敌',
          climax_twist: '当场掀翻幕后黑手并截胡灵丹',
          harvest_hook: '丹瓶夹层掉出内门秘境残图',
        },
      },
    ];
    useAppStore.setState({
      projectDocumentHydrated: true,
      creativeFields: {
        outline: {
          story_type: '修仙',
          phases: [{ id: 'p1', title: '第一卷 青牛镇' }],
          story_units: rootUnits,
          v3_plot_extension_note: 'keep-v3-optional-key',
        },
      },
      updateField: (field: string, data: unknown) => {
        useAppStore.setState(
          (s) => ({ creativeFields: { ...s.creativeFields, [field]: data } }) as any,
        );
        if (field === 'outline') {
          void window.closureDesktop.setting.syncField('/demo', field, data);
        }
      },
    } as any);

    const { container, unmount } = render(<OutlineEditor />);
    const input = container.querySelector('.outline-tag-input') as HTMLTextAreaElement;
    expect(input).toBeTruthy();

    fireEvent.change(input, { target: { value: '修仙·苟道' } });
    await vi.advanceTimersByTimeAsync(600);

    expect(window.closureDesktop.setting.syncField).toHaveBeenCalledTimes(1);
    const [, firstField, firstSaved] = (window.closureDesktop.setting.syncField as any).mock
      .calls[0];
    expect(firstField).toBe('outline');
    expect((firstSaved as any).story_type).toBe('修仙·苟道');
    expect((firstSaved as any).story_units).toEqual(rootUnits);
    expect((firstSaved as any).v3_plot_extension_note).toBe('keep-v3-optional-key');

    // Second consecutive edit still preserves root story_units and V3 optional keys across echo round-trip
    fireEvent.change(input, { target: { value: '修仙·苟道稳健流' } });
    await vi.advanceTimersByTimeAsync(600);

    expect(window.closureDesktop.setting.syncField).toHaveBeenCalledTimes(2);
    const [, , secondSaved] = (window.closureDesktop.setting.syncField as any).mock.calls[1];
    expect((secondSaved as any).story_units).toEqual(rootUnits);
    expect((secondSaved as any).v3_plot_extension_note).toBe('keep-v3-optional-key');

    unmount();
    await vi.runOnlyPendingTimersAsync();
  });
});
