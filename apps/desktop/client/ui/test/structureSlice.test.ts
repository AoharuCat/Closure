import { beforeEach, describe, expect, it } from 'vitest';
import { create } from 'zustand';
import {
  CANVAS_ZOOM_DEFAULT,
  CANVAS_ZOOM_MAX,
  CANVAS_ZOOM_MIN,
  DEFAULT_BAND_TOGGLES,
  createStructureSlice,
  type StructureSlice,
} from '../src/shared/store/structureSlice';
import { runProjectResets } from '../src/shared/store/resetRegistry';

type TestState = StructureSlice;

const useTestStore = create<TestState>()((...args) => ({
  ...createStructureSlice(...args),
}));

describe('structureSlice', () => {
  beforeEach(() => {
    // Restore canonical defaults (also what project-switch reset must converge to).
    // F6（09-27-fluent2-outline-structure，获批方案 §7.4「常规首次进入不要全部铺开」）：
    // 三视觉叠层 validation/emotion/pacing 首入默认关（取代 08-26 批 1 的 emotion-on）；
    // displacement/visibility 为线级编码门控维持默认开；canvasZoom 默认 1（会话级镜头）。
    useTestStore.setState({
      selectedNodeId: null,
      focusedLineId: null,
      drillLevel: 'overview',
      overlayToggles: {
        validation: false,
        displacement: true,
        visibility: true,
        emotion: false,
        pacing: false,
      },
      // dogfood R2 批次 A/D2：新增 UI-local 态回默认。
      highlightNodeIds: [],
      editingLineId: null,
      drawerTitleFocus: false,
      canvasZoom: CANVAS_ZOOM_DEFAULT,
      // W10（design §15.4）：两区收起态回默认（都展开）。
      structureZonesCollapsed: { causal: false, workbench: false },
      // Wave 8A V3：五族分组 / 横带开关 / 章列聚焦回默认。
      lineGroupingMode: 'topology',
      bandToggles: { ...DEFAULT_BAND_TOGGLES },
      structureChapterFocus: null,
    });
  });

  it('exposes the documented defaults (quiet first entry per F6 §7.4: visual overlays off, encoding gates on, drill overview, no selection)', () => {
    const s = useTestStore.getState();
    expect(s.selectedNodeId).toBeNull();
    expect(s.focusedLineId).toBeNull();
    expect(s.drillLevel).toBe('overview');
    expect(s.overlayToggles).toEqual({
      validation: false,
      displacement: true,
      visibility: true,
      emotion: false,
      pacing: false,
    });
    expect(s.canvasZoom).toBe(1);
  });

  it('setters update selection, focus, and drill level independently', () => {
    useTestStore.getState().setSelectedNodeId('scene-3');
    useTestStore.getState().setFocusedLineId('line-main');
    useTestStore.getState().setDrillLevel('scene');

    const s = useTestStore.getState();
    expect(s.selectedNodeId).toBe('scene-3');
    expect(s.focusedLineId).toBe('line-main');
    expect(s.drillLevel).toBe('scene');
  });

  // ── dogfood R2 批次 A/D2 新增态：高亮集 / 线改名 / 抽屉标题聚焦旗标 ──

  it('dogfood R2: highlightNodeIds / editingLineId / drawerTitleFocus default empty and set independently', () => {
    const s0 = useTestStore.getState();
    expect(s0.highlightNodeIds).toEqual([]);
    expect(s0.editingLineId).toBeNull();
    expect(s0.drawerTitleFocus).toBe(false);

    useTestStore.getState().setHighlightNodeIds(['S-1', 'S-2']);
    useTestStore.getState().setEditingLineId('L-1');
    useTestStore.getState().setDrawerTitleFocus(true);

    const s1 = useTestStore.getState();
    expect(s1.highlightNodeIds).toEqual(['S-1', 'S-2']);
    expect(s1.editingLineId).toBe('L-1');
    expect(s1.drawerTitleFocus).toBe(true);

    // 消费语义：清回（高亮 TTL 到点 / Enter 提交改名 / 抽屉聚焦完成后）。
    useTestStore.getState().setHighlightNodeIds([]);
    useTestStore.getState().setEditingLineId(null);
    useTestStore.getState().setDrawerTitleFocus(false);
    const s2 = useTestStore.getState();
    expect(s2.highlightNodeIds).toEqual([]);
    expect(s2.editingLineId).toBeNull();
    expect(s2.drawerTitleFocus).toBe(false);
  });

  it('toggleOverlay flips a single overlay without touching the others', () => {
    useTestStore.getState().toggleOverlay('validation');
    expect(useTestStore.getState().overlayToggles).toEqual({
      validation: true,
      displacement: true,
      visibility: true,
      emotion: false,
      pacing: false,
    });

    useTestStore.getState().toggleOverlay('visibility');
    expect(useTestStore.getState().overlayToggles).toEqual({
      validation: true,
      displacement: true,
      visibility: false,
      emotion: false,
      pacing: false,
    });
  });

  it('F6 §7.4: visual overlays (validation/emotion/pacing) default off and flip independently of the encoding gates', () => {
    useTestStore.getState().toggleOverlay('emotion');
    expect(useTestStore.getState().overlayToggles).toEqual({
      validation: false,
      displacement: true,
      visibility: true,
      emotion: true,
      pacing: false,
    });
    useTestStore.getState().toggleOverlay('pacing');
    expect(useTestStore.getState().overlayToggles.emotion).toBe(true);
    expect(useTestStore.getState().overlayToggles.pacing).toBe(true);
    // 编码门控不动。
    expect(useTestStore.getState().overlayToggles.displacement).toBe(true);
    expect(useTestStore.getState().overlayToggles.visibility).toBe(true);
  });

  it('setOverlayToggles merges a partial without dropping untouched keys', () => {
    useTestStore.getState().setOverlayToggles({ displacement: false });
    expect(useTestStore.getState().overlayToggles).toEqual({
      validation: false,
      displacement: false,
      visibility: true,
      emotion: false,
      pacing: false,
    });
  });

  // ── 08-26 结构页重构 批 1（implement 1.3）：canvasZoom ──

  it('08-26 批 1: canvasZoom 默认 1；setCanvasZoom 钳进 [MIN, MAX]（#78 后 MIN=0.05；NaN 防御回落 1）；resetCanvasZoom 复位', () => {
    useTestStore.getState().setCanvasZoom(0.9);
    expect(useTestStore.getState().canvasZoom).toBe(0.9);
    useTestStore.getState().setCanvasZoom(99);
    expect(useTestStore.getState().canvasZoom).toBe(CANVAS_ZOOM_MAX);
    useTestStore.getState().setCanvasZoom(0.01);
    expect(useTestStore.getState().canvasZoom).toBe(CANVAS_ZOOM_MIN);
    useTestStore.getState().setCanvasZoom(Number.NaN);
    expect(useTestStore.getState().canvasZoom).toBe(CANVAS_ZOOM_DEFAULT);
    useTestStore.getState().resetCanvasZoom();
    expect(useTestStore.getState().canvasZoom).toBe(1);
  });

  it('08-26 批 1: canvasZoom 不随项目切换重置（会话级镜头偏好，design §7——同窗口尺寸语义）', () => {
    useTestStore.getState().setCanvasZoom(0.6);
    runProjectResets();
    expect(useTestStore.getState().canvasZoom).toBe(0.6);
  });

  // ── W10（design §15.4）：两区收起态（会话级——同 canvasZoom 语义，不随项目切换重置）──
  // 图例折叠态 legendExpanded 随图例改 Popover 退役（W10 design §15.2）。

  it('W10: 两区默认展开；toggle 翻转单区、互不影响', () => {
    expect(useTestStore.getState().structureZonesCollapsed).toEqual({
      causal: false,
      workbench: false,
    });
    useTestStore.getState().toggleStructureZone('causal');
    expect(useTestStore.getState().structureZonesCollapsed).toEqual({
      causal: true,
      workbench: false,
    });
    useTestStore.getState().toggleStructureZone('workbench');
    expect(useTestStore.getState().structureZonesCollapsed).toEqual({
      causal: true,
      workbench: true,
    });
    useTestStore.getState().toggleStructureZone('causal');
    expect(useTestStore.getState().structureZonesCollapsed).toEqual({
      causal: false,
      workbench: true,
    });
  });

  it('W10: setStructureZoneCollapsed 幂等（同值不产新状态对象）', () => {
    const before = useTestStore.getState().structureZonesCollapsed;
    useTestStore.getState().setStructureZoneCollapsed('workbench', false);
    expect(useTestStore.getState().structureZonesCollapsed).toBe(before);
    useTestStore.getState().setStructureZoneCollapsed('workbench', true);
    expect(useTestStore.getState().structureZonesCollapsed.workbench).toBe(true);
  });

  it('W10: 两区收起态不随项目切换重置（会话内记忆）', () => {
    useTestStore.getState().setStructureZoneCollapsed('causal', true);
    runProjectResets();
    expect(useTestStore.getState().structureZonesCollapsed.causal).toBe(true); // 会话级，非项目级
  });

  it('W10: legendExpanded 折叠态已退役（slice 不再暴露）', () => {
    expect('legendExpanded' in useTestStore.getState()).toBe(false);
    expect('toggleLegendExpanded' in useTestStore.getState()).toBe(false);
  });

  it('clears selection, focus, drill, and overlays on project-switch reset', () => {
    // Dirty the slice as if the author drilled into project A's structure.
    useTestStore.setState({
      selectedNodeId: 'scene-9',
      focusedLineId: 'line-side',
      drillLevel: 'scene',
      overlayToggles: {
        validation: false,
        displacement: false,
        visibility: false,
        emotion: false,
        pacing: true,
      },
      highlightNodeIds: ['S-9'],
      editingLineId: 'L-2',
      drawerTitleFocus: true,
    });

    runProjectResets();

    const s = useTestStore.getState();
    expect(s.selectedNodeId).toBeNull();
    expect(s.focusedLineId).toBeNull();
    expect(s.drillLevel).toBe('overview');
    // 叠层随项目切换回落 F6 §7.4 默认（首入安静：视觉叠层关、编码门控开）。
    expect(s.overlayToggles).toEqual({
      validation: false,
      displacement: true,
      visibility: true,
      emotion: false,
      pacing: false,
    });
    // 批次 A/D2 新增态同样随项目切换清（脉冲/改名/聚焦旗标跨项目无意义）。
    expect(s.highlightNodeIds).toEqual([]);
    expect(s.editingLineId).toBeNull();
    expect(s.drawerTitleFocus).toBe(false);
  });

  // ── Wave 8A V3：五族分组 / 可折叠横带开关 / 大纲→结构章列聚焦 ──

  it('Wave 8A: lineGroupingMode / bandToggles / structureChapterFocus default quiet and mutate independently', () => {
    const s0 = useTestStore.getState();
    expect(s0.lineGroupingMode).toBe('topology');
    expect(s0.bandToggles).toEqual({
      storyUnits: false,
      reservoir: false,
      foreshadowRadar: false,
      supplyEdges: false,
    });
    expect(s0.structureChapterFocus).toBeNull();

    useTestStore.getState().setLineGroupingMode('five-families');
    expect(useTestStore.getState().lineGroupingMode).toBe('five-families');

    useTestStore.getState().toggleBand('reservoir');
    expect(useTestStore.getState().bandToggles).toEqual({
      storyUnits: false,
      reservoir: true,
      foreshadowRadar: false,
      supplyEdges: false,
    });

    useTestStore.getState().setBandToggles({ storyUnits: true, supplyEdges: true });
    expect(useTestStore.getState().bandToggles).toEqual({
      storyUnits: true,
      reservoir: true,
      foreshadowRadar: false,
      supplyEdges: true,
    });

    useTestStore.getState().setStructureChapterFocus({
      phaseId: 'ph-1',
      unitId: 'u-1',
      chapterFrom: 2,
      chapterTo: 4,
      label: '宗门试炼',
    });
    expect(useTestStore.getState().structureChapterFocus).toEqual({
      phaseId: 'ph-1',
      unitId: 'u-1',
      chapterFrom: 2,
      chapterTo: 4,
      label: '宗门试炼',
    });

    useTestStore.getState().clearStructureChapterFocus();
    expect(useTestStore.getState().structureChapterFocus).toBeNull();
  });

  it('Wave 8A: lineGroupingMode, bandToggles, and structureChapterFocus reset via registerProjectReset', () => {
    useTestStore.getState().setLineGroupingMode('five-families');
    useTestStore.getState().setBandToggles({
      storyUnits: true,
      reservoir: true,
      foreshadowRadar: true,
      supplyEdges: true,
    });
    useTestStore.getState().setStructureChapterFocus({
      phaseId: 'ph-1',
      chapterFrom: 1,
      chapterTo: 3,
      episodeId: 'ep-1',
    });

    runProjectResets();

    const s = useTestStore.getState();
    expect(s.lineGroupingMode).toBe('topology');
    expect(s.bandToggles).toEqual(DEFAULT_BAND_TOGGLES);
    expect(s.structureChapterFocus).toBeNull();
  });
});
