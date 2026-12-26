// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  episodeOutlinesSchema,
  sceneGraphSchema,
  type SceneGraph,
} from '@closure/shared-contracts';
import { StructurePage } from '../src/features/structure/StructurePage';
import { UNASSIGNED_LINE_ID } from '../src/features/structure/stream/sceneGraphGuards';
import { useTourStore } from '../src/features/tour/tourStore';
import { useAppStore } from '../src/shared/store/appStore';
import { useModalStackStore } from '../src/shared/store/modalStackStore';
import { useStructureStore } from '../src/shared/store/structureStore';
import { runProjectResets } from '../src/shared/store/resetRegistry';

const EPISODES = () =>
  episodeOutlinesSchema.parse([
    { id: 'ep-1', index: 0, title: '开学第一日' },
    { id: 'ep-2', index: 1, title: '放学后的天台' },
  ]);

describe('BUG-BLOCKER-01：结构页手动新建场景入口 + nodes>0 & lines=[] 兼容显示', () => {
  const initialState = useAppStore.getState();

  beforeEach(() => {
    cleanup();
    runProjectResets();
    useTourStore.setState({ active: false, stepIndex: 0 });
    useAppStore.setState(initialState, true);
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: null,
      creativeFields: {
        episode_outlines: EPISODES(),
      },
    } as never);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('scene_graph 有 nodes 但 lines=[] 时不回退空态，正确渲染结构画布与未分配叙事线场景', () => {
    const graphWithoutLines: SceneGraph = sceneGraphSchema.parse({
      version: 2,
      lines: [],
      edges: [],
      nodes: [
        {
          id: 'sc-1',
          title: '操场试跑',
          lineTags: ['main'],
          storyTime: 1,
          role: 'normal',
          episodeId: 'ep-1',
          presentationOrder: { chapter: 0, pos: 0 },
        },
        {
          id: 'sc-2',
          title: '天台约定',
          lineTags: [],
          storyTime: 2,
          role: 'core-anchor',
          episodeId: 'ep-2',
          presentationOrder: { chapter: 1, pos: 0 },
        },
      ],
    });
    useAppStore.setState({
      creativeFields: {
        episode_outlines: EPISODES(),
        scene_graph: graphWithoutLines,
      },
    } as never);

    const { container } = render(<StructurePage />);
    expect(container.querySelector('.structure-empty')).toBeNull();
    expect(container.querySelector('[data-testid="stream-score-view"]')).not.toBeNull();
    expect(
      container.querySelector(`[data-stream-col-line="${UNASSIGNED_LINE_ID}"]`),
    ).not.toBeNull();
    expect(container.querySelector('[data-node-id="sc-1"]')).not.toBeNull();
    expect(container.querySelector('[data-node-id="sc-2"]')).not.toBeNull();
  });

  it('空图时 + 新建菜单与空态均提供「新建场景」入口，填表提交经合法 scene_graph 通道落盘并注册 modalStack', async () => {
    const saveSceneGraph = vi.fn(async (next: SceneGraph) => {
      useAppStore.setState((s) => ({
        creativeFields: { ...s.creativeFields, scene_graph: next },
      }));
      return true;
    });
    useAppStore.setState({ saveSceneGraph } as never);

    const { container } = render(<StructurePage />);

    // 空态包含新建场景主按钮
    const emptyCreateBtn = container.querySelector(
      '[data-empty-action="create-scene"]',
    ) as HTMLButtonElement | null;
    expect(emptyCreateBtn).not.toBeNull();

    // 工具栏 + 新建 菜单即使在空图时也包含「新建场景」项
    const createMenuTrigger = container.querySelector(
      '[data-toolbar-action="create"]',
    ) as HTMLButtonElement | null;
    expect(createMenuTrigger).not.toBeNull();
    fireEvent.click(createMenuTrigger!);
    const sceneMenuItem = await waitFor(() => {
      const item = document.body.querySelector('[data-create-kind="scene"]') as HTMLElement | null;
      expect(item).not.toBeNull();
      return item!;
    });

    // 点选「新建场景」打开弹窗并进入 modalStackStore
    fireEvent.click(sceneMenuItem);
    const dialog = await waitFor(() => {
      const el = document.body.querySelector(
        '[data-dialog="structure-create-scene"]',
      ) as HTMLElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    expect(
      useModalStackStore.getState().entries.some((e) => e.id === 'structure-create-scene-dialog'),
    ).toBe(true);

    // 填写标题、选择第 2 集、填写简要说明（空图默认自动新建主线）
    const titleInput = dialog.querySelector(
      '[data-field="create-scene-title"] input, input[data-field="create-scene-title"]',
    ) as HTMLInputElement;
    const episodeSelect = dialog.querySelector(
      '[data-field="create-scene-episode"] select, select[data-field="create-scene-episode"]',
    ) as HTMLSelectElement;
    const summaryTextarea = dialog.querySelector(
      '[data-field="create-scene-summary"] textarea, textarea[data-field="create-scene-summary"]',
    ) as HTMLTextAreaElement;
    expect(titleInput).not.toBeNull();
    expect(episodeSelect).not.toBeNull();
    expect(summaryTextarea).not.toBeNull();

    fireEvent.change(titleInput, { target: { value: '雨夜钟楼变身' } });
    expect(useAppStore.getState().creativeFields.episode_outlines).toHaveLength(2);
    expect(Array.from(episodeSelect.options).map((o) => o.value)).toEqual([
      'ep-1',
      'ep-2',
      '__pending__',
    ]);
    fireEvent.change(episodeSelect, { target: { value: 'ep-2' } });
    expect(episodeSelect.value).toBe('ep-2');
    fireEvent.change(summaryTextarea, { target: { value: '主角首次觉醒魔法力量' } });

    const submitBtn = dialog.querySelector(
      '[data-action="create-scene-submit"]',
    ) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(false);
    await act(async () => {
      fireEvent.click(submitBtn);
    });

    await waitFor(() => expect(saveSceneGraph).toHaveBeenCalledTimes(1));
    const savedGraph = saveSceneGraph.mock.calls[0]![0] as SceneGraph;
    expect(savedGraph.lines).toHaveLength(1);
    expect(savedGraph.lines[0]!.is_main_thread).toBe(true);
    expect(savedGraph.nodes).toHaveLength(1);
    expect(savedGraph.nodes[0]).toMatchObject({
      title: '雨夜钟楼变身',
      summary: '主角首次觉醒魔法力量',
      episodeId: 'ep-2',
      lineTags: [savedGraph.lines[0]!.id],
      presentationOrder: { chapter: 1, pos: 0 },
    });
    expect(useStructureStore.getState().selectedNodeId).toBe(savedGraph.nodes[0]!.id);
  });

  it('P1-1：弹窗打开期间后台刷新不清空表单、IME 选词回车不误提交、已有线续建新线用「新线」且保存失败展示可读报错', async () => {
    const existingGraph: SceneGraph = {
      version: 2,
      lines: [{ id: 'line-1', name: '主线', color: '#4f7cff', is_main_thread: true }],
      nodes: [
        {
          id: 'sc-existing',
          title: '已有开场',
          storyTime: 100,
          lineTags: ['line-1'],
          presentationOrder: { chapter: 0, pos: 0 },
        },
      ],
      edges: [],
    };
    const saveSceneGraph = vi
      .fn()
      .mockResolvedValueOnce(false)
      .mockImplementationOnce(async (next: SceneGraph) => {
        useAppStore.setState((s) => ({
          creativeFields: { ...s.creativeFields, scene_graph: next },
        }));
        return true;
      });
    useAppStore.setState(
      (s) =>
        ({
          saveSceneGraph,
          creativeFields: { ...s.creativeFields, scene_graph: existingGraph },
        }) as never,
    );

    const { container } = render(<StructurePage />);
    const createMenuTrigger = container.querySelector(
      '[data-toolbar-action="create"]',
    ) as HTMLButtonElement;
    fireEvent.click(createMenuTrigger);
    const sceneMenuItem = await waitFor(() => {
      const item = document.body.querySelector('[data-create-kind="scene"]') as HTMLElement | null;
      expect(item).not.toBeNull();
      return item!;
    });
    fireEvent.click(sceneMenuItem);

    const dialog = await waitFor(() => {
      const el = document.body.querySelector(
        '[data-dialog="structure-create-scene"]',
      ) as HTMLElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    const titleInput = dialog.querySelector(
      '[data-field="create-scene-title"] input, input[data-field="create-scene-title"]',
    ) as HTMLInputElement;
    const summaryTextarea = dialog.querySelector(
      '[data-field="create-scene-summary"] textarea, textarea[data-field="create-scene-summary"]',
    ) as HTMLTextAreaElement;
    const lineSelect = dialog.querySelector(
      '[data-field="create-scene-line"] select, select[data-field="create-scene-line"]',
    ) as HTMLSelectElement;

    fireEvent.change(titleInput, { target: { value: '暗线伏笔密谈' } });
    fireEvent.change(summaryTextarea, { target: { value: '不可被后台刷新清空' } });
    fireEvent.change(lineSelect, { target: { value: '__auto_main_line__' } });

    // 模拟弹窗打开期间后台刷新 scene_graph / episode_outlines 引用
    act(() => {
      useAppStore.setState((s) => ({
        creativeFields: {
          ...s.creativeFields,
          scene_graph: { ...existingGraph, nodes: [...existingGraph.nodes] },
        },
      }));
    });
    expect(titleInput.value).toBe('暗线伏笔密谈');
    expect(summaryTextarea.value).toBe('不可被后台刷新清空');

    // IME 组合输入态 Enter（keyCode 229 / isComposing）严禁误提交
    fireEvent.keyDown(titleInput, { key: 'Enter', keyCode: 229, isComposing: true });
    expect(saveSceneGraph).not.toHaveBeenCalled();

    // 首次保存返回 false：不关弹窗且显示明确可读错误条
    const submitBtn = dialog.querySelector(
      '[data-action="create-scene-submit"]',
    ) as HTMLButtonElement;
    await act(async () => {
      fireEvent.click(submitBtn);
    });
    await waitFor(() => {
      expect(dialog.querySelector('[data-testid="create-scene-save-error"]')).not.toBeNull();
    });

    // 再次提交成功：已有线时新建线名称为「新线」（而非「主线」）且 is_main_thread === false
    await act(async () => {
      fireEvent.click(submitBtn);
    });
    await waitFor(() => expect(saveSceneGraph).toHaveBeenCalledTimes(2));
    const savedGraph = saveSceneGraph.mock.calls[1]![0] as SceneGraph;
    const createdLine = savedGraph.lines.find((l) => l.id !== 'line-1');
    expect(createdLine).toBeTruthy();
    expect(createdLine?.name).toBe('新线');
    expect(Boolean(createdLine?.is_main_thread)).toBe(false);
  });
});
