/**
 * outlineViewSlice（W11c，design §16.6）：大纲页视图态——选中阶段 / 详情栏开合 / 草稿块展开。
 *
 * 覆盖：交互 action 落内存 + 按项目路径持久化；水合（每项目一次、无项目 no-op）；
 * fail-soft 形态守卫（畸形快照逐字段回落；无选中不可能「开栏」）；未水合时外部先写
 * （审阅面板跳转先于页面挂载）以 storage 基线叠加；项目隔离（reset 清内存，他项目键不复活）。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { create } from 'zustand';
import {
  coerceSavedOutlineViewState,
  createOutlineViewSlice,
  type OutlineViewSlice,
  type OutlineViewState,
} from '../src/shared/store/outlineViewSlice';
import { runProjectResets } from '../src/shared/store/resetRegistry';
import { storage } from '../src/shared/store/storage';
import { normalizeProjectPathForCompare } from '../src/shared/store/projectRunBusy';

type TestState = OutlineViewSlice & { currentProject: { path: string } | null };

const useTestStore = create<TestState>()((...args) => ({
  currentProject: null,
  ...createOutlineViewSlice(...args),
}));

const DEFAULT_VIEW: OutlineViewState = {
  selectedPhaseId: null,
  detailOpen: false,
  draftsOpen: { characters: false, arc: false, pacing: false },
  viewMode: 'sandbox',
};

const PROJECT_A = { path: 'C:\\proj\\alpha' };
const PROJECT_B = { path: '/proj/beta' };

function seedProject(project: { path: string } | null) {
  useTestStore.setState({
    currentProject: project,
    outlineView: DEFAULT_VIEW,
    outlineViewHydratedPath: null,
    viewMode: 'sandbox',
    inspectorTarget: null,
    outlineJumpTarget: null,
  });
}

const stored = (projectPath: string) =>
  storage.get<unknown>(`outline_view_state:${normalizeProjectPathForCompare(projectPath)}`, null);

const s = () => useTestStore.getState();

beforeEach(() => {
  localStorage.clear();
  seedProject(PROJECT_A);
});

describe('outlineViewSlice actions + persistence', () => {
  it('select / open / close / drafts write memory and persist per project', () => {
    s().hydrateOutlineViewState();
    s().selectOutlinePhase('p2', { open: true });
    expect(s().outlineView).toMatchObject({ selectedPhaseId: 'p2', detailOpen: true });
    s().setOutlineDetailOpen(false);
    expect(s().outlineView).toMatchObject({ selectedPhaseId: 'p2', detailOpen: false }); // 收栏不丢选中
    s().selectOutlinePhase('p3'); // open 缺省 = 保持
    expect(s().outlineView.detailOpen).toBe(false);
    s().setOutlineDraftOpen('arc', true);
    expect(stored(PROJECT_A.path)).toEqual({
      selectedPhaseId: 'p3',
      detailOpen: false,
      draftsOpen: { characters: false, arc: true, pacing: false },
      viewMode: 'sandbox',
    });
  });

  it('deselect closes the pane; opening without a selection is refused', () => {
    s().selectOutlinePhase('p1', { open: true });
    s().selectOutlinePhase(null);
    expect(s().outlineView).toMatchObject({ selectedPhaseId: null, detailOpen: false });
    s().setOutlineDetailOpen(true);
    expect(s().outlineView.detailOpen).toBe(false);
  });

  it('hydrates once per project and restores the persisted snapshot', () => {
    storage.set(`outline_view_state:${normalizeProjectPathForCompare(PROJECT_A.path)}`, {
      selectedPhaseId: 'p9',
      detailOpen: true,
      draftsOpen: { characters: true },
    });
    s().hydrateOutlineViewState();
    expect(s().outlineView).toEqual({
      selectedPhaseId: 'p9',
      detailOpen: true,
      draftsOpen: { characters: true, arc: false, pacing: false },
      viewMode: 'sandbox',
    });
    expect(s().inspectorTarget).toEqual({ kind: 'phase', phaseId: 'p9' });
    expect(s().outlineViewHydratedPath).toBe(PROJECT_A.path);
    // 幂等：内存已改，不会被二次水合覆盖
    s().setOutlineDetailOpen(false);
    s().hydrateOutlineViewState();
    expect(s().outlineView.detailOpen).toBe(false);
  });

  it('no project path: hydrate is a no-op and actions do not persist', () => {
    seedProject(null);
    s().hydrateOutlineViewState();
    expect(s().outlineViewHydratedPath).toBeNull();
    s().selectOutlinePhase('p1', { open: true });
    expect(s().outlineView.selectedPhaseId).toBe('p1');
    expect(localStorage.length).toBe(0);
  });

  it('an action before hydration layers on the stored baseline (cross-page jump before mount)', () => {
    storage.set(`outline_view_state:${normalizeProjectPathForCompare(PROJECT_A.path)}`, {
      selectedPhaseId: 'p1',
      detailOpen: false,
      draftsOpen: { pacing: true },
    });
    s().selectOutlinePhase('p2', { open: true });
    expect(s().outlineView).toEqual({
      selectedPhaseId: 'p2',
      detailOpen: true,
      draftsOpen: { characters: false, arc: false, pacing: true },
      viewMode: 'sandbox',
    });
    expect(s().outlineViewHydratedPath).toBe(PROJECT_A.path);
  });

  it('coerceSavedOutlineViewState is fail-soft', () => {
    expect(coerceSavedOutlineViewState(null)).toBeNull();
    expect(coerceSavedOutlineViewState([])).toBeNull();
    expect(coerceSavedOutlineViewState('x')).toBeNull();
    expect(
      coerceSavedOutlineViewState({
        selectedPhaseId: 42,
        detailOpen: true,
        draftsOpen: [1],
        viewMode: 'invalid',
      }),
    ).toEqual(DEFAULT_VIEW);
    expect(coerceSavedOutlineViewState({ selectedPhaseId: '', detailOpen: true })).toEqual(
      DEFAULT_VIEW,
    );
    expect(
      coerceSavedOutlineViewState({
        selectedPhaseId: 'p1',
        detailOpen: 'yes',
        draftsOpen: { arc: 1, pacing: true, extra: true },
        viewMode: 'grid',
      }),
    ).toEqual({
      selectedPhaseId: 'p1',
      detailOpen: false,
      draftsOpen: { characters: false, arc: false, pacing: true },
      viewMode: 'grid',
    });
  });

  it("project switch resets memory; the other project never revives this one's state", () => {
    s().hydrateOutlineViewState();
    s().selectOutlinePhase('p-alpha', { open: true });
    s().setOutlineViewMode('grid');
    s().setOutlineJumpTarget({
      section: 'episode',
      phaseId: 'p-alpha',
      episodeId: 'ep-1',
      episodeIndex: 0,
    });
    runProjectResets();
    expect(s().outlineView).toEqual(DEFAULT_VIEW);
    expect(s().viewMode).toBe('sandbox');
    expect(s().inspectorTarget).toBeNull();
    expect(s().outlineJumpTarget).toBeNull();
    expect(s().outlineViewHydratedPath).toBeNull();
    useTestStore.setState({ currentProject: PROJECT_B });
    s().hydrateOutlineViewState();
    expect(s().outlineView).toEqual(DEFAULT_VIEW);
    expect(s().viewMode).toBe('sandbox');
    expect(s().inspectorTarget).toBeNull();
    // 切回 A：A 的快照仍在
    runProjectResets();
    useTestStore.setState({ currentProject: PROJECT_A });
    s().hydrateOutlineViewState();
    expect(s().outlineView).toMatchObject({
      selectedPhaseId: 'p-alpha',
      detailOpen: true,
      viewMode: 'grid',
    });
    expect(s().viewMode).toBe('grid');
    expect(s().inspectorTarget).toEqual({ kind: 'phase', phaseId: 'p-alpha' });
  });

  it('Wave 8A V3: viewMode / inspectorTarget / outlineJumpTarget lifecycle & reset', () => {
    expect(s().viewMode).toBe('sandbox');
    expect(s().inspectorTarget).toBeNull();
    expect(s().outlineJumpTarget).toBeNull();

    s().setOutlineViewMode('grid');
    expect(s().viewMode).toBe('grid');
    expect(s().outlineView.viewMode).toBe('grid');
    expect(stored(PROJECT_A.path)).toMatchObject({ viewMode: 'grid' });

    s().setOutlineInspectorTarget({ kind: 'storyUnit', phaseId: 'p1', unitId: 'u1' });
    expect(s().inspectorTarget).toEqual({ kind: 'storyUnit', phaseId: 'p1', unitId: 'u1' });
    expect(s().outlineView).toMatchObject({ selectedPhaseId: 'p1', detailOpen: false });

    s().setOutlineInspectorTarget({ kind: 'episode', phaseId: 'p1', episodeId: 'ep2' });
    expect(s().inspectorTarget).toEqual({ kind: 'episode', phaseId: 'p1', episodeId: 'ep2' });

    s().setOutlineInspectorTarget(null);
    expect(s().inspectorTarget).toBeNull();
    expect(s().outlineView.detailOpen).toBe(false);

    s().setOutlineJumpTarget({ section: 'storyUnit', phaseId: 'p2', unitId: 'u9' });
    expect(s().outlineJumpTarget).toEqual({ section: 'storyUnit', phaseId: 'p2', unitId: 'u9' });
    s().clearOutlineJumpTarget();
    expect(s().outlineJumpTarget).toBeNull();
  });
});
