import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AtlasWorkspace as Workspace, Connection } from '@closure/shared-contracts/atlas';
import type {
  AtlasSourceNavigationResult,
  AtlasWorkspaceApi,
} from '@closure/shared-contracts/contracts/atlas-workspace';
import type { SourceRef } from '@closure/shared-contracts';
import {
  AtlasInspectorDrawer,
  atlasInspectorPaneStore,
  type AtlasRouteResult,
} from '../src/features/atlas/AtlasInspectorDrawer';
import {
  createAtlasWorkspaceHost,
  type AtlasWorkspaceHost,
} from '../src/features/atlas/atlasWorkspaceHost';
import { useAppStore } from '../src/shared/store/appStore';
import { useSettingStore } from '../src/shared/store/settingStore';
import { useWorldStateStore } from '../src/shared/store/worldStateStore';
import { runProjectResets } from '../src/shared/store/resetRegistry';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { translate } from '../src/shared/i18n/useI18n';
import { loadYamlDocument } from '../src/shared/utils/yaml';
import zhAtlasDetailYaml from '../src/shared/i18n/zh-CN/atlas.yaml?raw';
import enAtlasDetailYaml from '../src/shared/i18n/en-US/atlas.yaml?raw';
import { sharedUiChain, sharedUiWorkspace } from './atlasSharedUiFixture';

const project = {
  projectId: 'novel-a',
  path: '/private/atlas-ecosystem-detail',
  name: 'Atlas Detail Test',
  type: 'novel' as const,
};

function yamlLeaves(value: unknown, path = ''): Array<{ path: string; value: unknown }> {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return Object.entries(value).flatMap(([k, v]) => yamlLeaves(v, path ? `${path}.${k}` : k));
  }
  return [{ path, value }];
}

function buildRichWorkspace(): Workspace {
  const ws = sharedUiWorkspace(project.projectId);
  ws.objects.hall!.title = '寒霜城';
  ws.objects.hall!.locationId = 'loc-frosthold';
  ws.objects.hall!.properties = {
    storyState: 'intact',
    controllingFactionId: 'org-north-guard',
    controllingFactionName: '北境守卫军',
    controlStatus: 'controlled',
    presentCharacterIds: ['char-lin'],
  };
  ws.objects.kitchen!.title = '红枫桥';
  ws.objects.backdoor!.title = '黑松岭';
  const { duration: _hkDur, ...hallKitchenBase } = ws.connections['hall-kitchen']!;
  ws.connections['hall-kitchen'] = {
    ...hallKitchenBase,
    direction: 'bidirectional',
    passageKind: 'road',
    condition: { kind: 'constant', value: 'true' },
    distance: { value: 50, unit: 'km' },
  };
  const { duration: _kbDur, ...kitchenBackdoorBase } = ws.connections['kitchen-backdoor']!;
  ws.connections['kitchen-backdoor'] = {
    ...kitchenBackdoorBase,
    direction: 'bidirectional',
    passageKind: 'path',
    condition: { kind: 'constant', value: 'true' },
    distance: { value: 50, unit: 'km' },
  };
  return ws;
}

function seedProjectStore() {
  useAppStore.setState({ currentProject: project });
  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    activePage: 'world_map',
    mainView: 'page',
    atlasHostTarget: null,
    openFiles: [],
    activeFilePath: null,
    novelChapters: [
      { id: 'ch-1', title: '风雪抵城', sortOrder: 0, status: 'draft', sections: [] },
      { id: 'ch-12', title: '火烧红枫桥', sortOrder: 1, status: 'draft', sections: [] },
    ],
    creativeFields: {
      asset_cards: [
        {
          id: 'loc-frosthold',
          type: 'location',
          name: '寒霜城',
          summary: '北境咽喉重镇，常年积雪。',
          status: 'confirmed',
          tags: ['北境'],
          relationships: [],
          sourceRefs: [],
          progressionTier: {
            levelRange: '筑基–金丹',
            ceilingLimit: '元婴初期',
            localPowerRegime: '北境守卫军',
            coreResources: ['寒铁矿', '雪莲'],
          },
          environment: {
            moodKeywords: ['凛冽', '孤城'],
          },
        },
        {
          id: 'char-lin',
          type: 'character',
          name: '林渊',
          status: 'confirmed',
          tags: [],
          relationships: [],
          sourceRefs: [],
        },
        {
          id: 'org-north-guard',
          type: 'organization',
          name: '北境守卫军',
          status: 'confirmed',
          tags: [],
          relationships: [],
          sourceRefs: [],
          basics: { headquarters: 'loc-frosthold' },
        },
        {
          id: 'loc-alt',
          type: 'location',
          name: '荒废码头',
          status: 'draft',
          tags: [],
          relationships: [],
          sourceRefs: [],
        },
      ],
      outline: {
        phases: [
          {
            id: 'phase-1',
            title: '第一卷 · 寒霜起兵',
            map_location_refs: ['loc-frosthold'],
            story_units: [
              {
                id: 'unit-u1',
                title: '寒霜城夜袭',
                phase_ref: 'phase-1',
              },
            ],
          },
        ],
        major_turning_points: [],
        constraints: [],
      },
      episode_outlines: [
        {
          id: 'ch-1',
          index: 1,
          title: '风雪抵城',
          phase_ref: 'phase-1',
          unit_ref: 'unit-u1',
          status: 'planned',
          character_progressions: [],
          emotional_beats: [],
          pacing_beats: [],
          foreshadowing: [],
          payoffs: [],
          dependsOn: [],
        },
      ],
      scene_graph: {
        lines: [{ id: 'main', name: '主线', topology_role: 'converging', is_main_thread: true }],
        nodes: [
          {
            id: 'scene-gate',
            title: '城门对峙',
            lineTags: ['main'],
            episodeId: 'ch-1',
            storyTime: 1,
            role: 'normal',
            presentationOrder: { chapter: 1, pos: 0 },
            assetRefs: ['loc-frosthold', 'char-lin'],
          },
        ],
        edges: [],
      },
      promise_registry: {
        promises: [
          {
            id: 'prom-tunnel',
            title: '城主府暗道逃生',
            summary: '寒霜城地下藏有一条通往黑松岭的古暗道',
            status: 'open',
            statusOrigin: 'author',
            paused: false,
            importance: 0.8,
            tags: [],
            source_type: 'manual',
            related_asset_ids: ['loc-frosthold'],
            related_promise_ids: [],
            autoFulfill: true,
            sourceRefs: [],
          },
        ],
        beats: [],
        arrangements: [],
        occurrences: [],
        version: 1,
        updatedBy: 'user',
      },
    },
  });
  useWorldStateStore.setState({
    worldCustomTables: [
      {
        tableId: 'tbl-garrison',
        name: '北境城防表',
        category: 'faction_economy',
        mode: 'multi_row',
        ownerSubjectId: 'loc-frosthold',
        rowCount: 1,
        columnCount: 2,
      } as never,
    ],
    worldCustomTableDetail: {
      tableId: 'tbl-garrison',
      def: {
        tableId: 'tbl-garrison',
        schemaVersion: 1,
        name: '北境城防表',
        category: 'faction_economy',
        mode: 'multi_row',
        ownerSubjectId: 'loc-frosthold',
        primaryKeyColumn: 'id',
        columns: [
          {
            key: 'garrison',
            label: '守备兵力',
            type: 'bounded_meter',
            max: 5000,
            unit: '人',
            overflowCarry: true,
          },
        ],
        invariants: [],
        promptTier: 'scene_brief',
      },
      rows: [{ rowKey: 'loc-frosthold', values: { garrison: 3200 } }],
      recentDeltas: [],
    } as never,
  });
}

function makeHostFromChain(chain: ReturnType<typeof sharedUiChain>): AtlasWorkspaceHost {
  const openDetail = vi.fn(async (obj) => {
    const settingState = useSettingStore.getState();
    if (obj.locationId) {
      settingState.setSettingTab('cards');
      settingState.selectSettingCard(obj.locationId);
      settingState.requestSettingDetailOpen();
    }
    useAppStore.getState().navigateFromAtlas(project.path, {
      host: 'setting',
      ...(obj.locationId ? { assetCardId: obj.locationId } : {}),
      cardType: 'location',
      objectId: obj.objectId,
    });
  });
  return { port: { ...chain.port, openDetail } };
}

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  useAppStore.setState({ currentProject: null });
  runProjectResets();
  atlasInspectorPaneStore.reset();
  seedProjectStore();
});

afterEach(async () => {
  cleanup();
  await act(async () => {});
  vi.unstubAllGlobals();
});

describe('atlasDetail.yaml bilingual symmetry and creator-language guard', () => {
  it('keeps 1:1 key parity between zh-CN and en-US with natural Chinese copy and zero engineering jargon', () => {
    const zhDoc = loadYamlDocument(zhAtlasDetailYaml) as { atlasDetail?: unknown };
    const enDoc = loadYamlDocument(enAtlasDetailYaml) as { atlasDetail?: unknown };
    const zh = yamlLeaves({ atlasDetail: zhDoc.atlasDetail ?? {} });
    const en = yamlLeaves({ atlasDetail: enDoc.atlasDetail ?? {} });
    expect(zh.map((l) => l.path).sort()).toEqual(en.map((l) => l.path).sort());
    expect(zh.length).toBeGreaterThan(80);

    const vars = {
      chapter: 12,
      from: '寒霜城',
      to: '红枫桥',
      arrow: '↔',
      hops: 2,
      distance: 50,
      duration: '2 小时',
      mode: '快马急行',
      index: 1,
      reason: '手绘城墙',
      revision: 3,
      value: 10,
    };

    for (const leaf of zh) {
      expect(typeof leaf.value, leaf.path).toBe('string');
      const text = String(leaf.value);
      expect(text.trim(), leaf.path).not.toBe('');
      expect(text, `No raw JSON/schema jargon in ${leaf.path}`).not.toMatch(
        /\b(JSON|schema|patchId|annotationId|episodeId|authority)\b/i,
      );
      const rendered = translate('zh-CN', leaf.path, vars);
      expect(rendered, leaf.path).not.toBe(leaf.path);
      expect(rendered, leaf.path).not.toMatch(/\{\w+\}/);
    }
    for (const leaf of en) {
      expect(typeof leaf.value, leaf.path).toBe('string');
      const rendered = translate('en-US', leaf.path, vars);
      expect(rendered, leaf.path).not.toBe(leaf.path);
      expect(rendered, leaf.path).not.toMatch(/\{\w+\}/);
    }
  });
});

describe('AtlasInspectorDrawer single-layer shell and 3 creator tabs', () => {
  it('renders a single-layer DetailPane with zero nested PanelShell and closes on Esc or close button', () => {
    const ws = buildRichWorkspace();
    const chain = sharedUiChain(ws);
    const host = makeHostFromChain(chain);
    const onClose = vi.fn();

    const { container } = render(
      <ClosureFluentProvider>
        <div className="atlas-editor closure-detail-host">
          <AtlasInspectorDrawer
            open
            onClose={onClose}
            workspace={ws}
            selectedObjectId="hall"
            selectedConnectionId={null}
            projectPath={project.path}
            host={host}
            onSelectObject={vi.fn()}
            onSelectConnection={vi.fn()}
          />
        </div>
      </ClosureFluentProvider>,
    );

    expect(container.querySelector('.closure-detail-pane')).not.toBeNull();
    // Strictly one PanelShell (owned by DetailPane itself) — zero nested PanelShell!
    expect(container.querySelectorAll('.closure-panel')).toHaveLength(1);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: '关闭详情栏' }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('displays all 5 ecosystem cards, triggers cross-page jumps, and saves fog + surface facade settings', async () => {
    const ws = buildRichWorkspace();
    const chain = sharedUiChain(ws);
    const host = makeHostFromChain(chain);
    const onWorkspaceUpdated = vi.fn();

    const { container } = render(
      <ClosureFluentProvider>
        <AtlasInspectorDrawer
          open
          onClose={vi.fn()}
          workspace={ws}
          selectedObjectId="hall"
          selectedConnectionId={null}
          asOfChapterOrdinal={12}
          horizonMode="author"
          projectPath={project.path}
          host={host}
          onSelectObject={vi.fn()}
          onSelectConnection={vi.fn()}
          onWorkspaceUpdated={onWorkspaceUpdated}
        />
      </ClosureFluentProvider>,
    );

    // Verify 5 ecosystem cards present
    expect(container.querySelector('[data-ecosystem-card="setting-card"]')).not.toBeNull();
    expect(container.querySelector('[data-ecosystem-card="story-units"]')).not.toBeNull();
    expect(container.querySelector('[data-ecosystem-card="fog-promises"]')).not.toBeNull();
    expect(container.querySelector('[data-ecosystem-card="system-metrics"]')).not.toBeNull();
    expect(container.querySelector('[data-ecosystem-card="cast-faction"]')).not.toBeNull();

    // Rich data rendered in cards
    expect(screen.getByText('筑基–金丹')).toBeVisible();
    expect(screen.getByText('寒霜城夜袭')).toBeVisible();
    expect(screen.getByText('城主府暗道逃生 · 待回收')).toBeVisible();
    expect(screen.getByText('3200 人 / 5000')).toBeVisible();
    expect(screen.getByRole('button', { name: '林渊' })).toBeVisible();

    // Cross-page jumps
    fireEvent.click(screen.getByRole('button', { name: '去写作' }));
    expect(useAppStore.getState().atlasHostTarget?.target).toMatchObject({
      host: 'writing',
      chapterId: 'ch-1',
      locationCardId: 'loc-frosthold',
      objectId: 'hall',
    });

    fireEvent.click(screen.getByRole('button', { name: '看大纲' }));
    expect(useAppStore.getState().atlasHostTarget?.target).toMatchObject({
      host: 'outline',
      phaseId: 'phase-1',
      unitId: 'unit-u1',
      objectId: 'hall',
    });

    fireEvent.click(screen.getByRole('button', { name: '看结构' }));
    expect(useAppStore.getState().atlasHostTarget?.target).toMatchObject({
      host: 'structure',
      sceneId: 'scene-gate',
      objectId: 'hall',
    });

    fireEvent.click(screen.getByRole('button', { name: '生成此地标概念图' }));
    expect(useAppStore.getState().atlasHostTarget?.target).toMatchObject({
      host: 'imageStudio',
      locationCardId: 'loc-frosthold',
      objectId: 'hall',
      objectTitle: '寒霜城',
      intent: 'generate-landmark',
    });

    fireEvent.click(screen.getByRole('button', { name: '设定卡' }));
    expect(useAppStore.getState().activePage).toBe('setting');
    expect(useSettingStore.getState().settingView.selectedCardId).toBe('loc-frosthold');

    // Fog visibility + surface facade + promise binding save
    fireEvent.click(screen.getByRole('switch', { name: '纳入迷雾隐藏' }));
    fireEvent.change(screen.getByLabelText('读者视角表面伪装名'), {
      target: { value: '荒废冰堡' },
    });
    fireEvent.change(screen.getByLabelText('绑定揭晓伏笔'), { target: { value: 'prom-tunnel' } });
    fireEvent.click(screen.getByRole('button', { name: '保存迷雾设置' }));

    await waitFor(() => expect(onWorkspaceUpdated).toHaveBeenCalledTimes(1));
    const saved = await chain.repository.read(project.projectId);
    const fogExt = saved.objects.hall!.extensions?.find(
      (e) => e.namespace === 'closure:spatial-fog',
    );
    expect(fogExt?.payload).toMatchObject({
      defaultVisibility: 'hidden',
      surfaceFacadeTitle: '荒废冰堡',
      linkedPromiseId: 'prom-tunnel',
    });
  });

  it('configures passage conditions with creator capsules and highlights route with calibrated duration on canvas', async () => {
    const ws = buildRichWorkspace();
    const chain = sharedUiChain(ws);
    const host = makeHostFromChain(chain);
    const onRouteResultChange = vi.fn<(route: AtlasRouteResult | null) => void>();
    const onWorkspaceUpdated = vi.fn();

    render(
      <ClosureFluentProvider>
        <AtlasInspectorDrawer
          open
          onClose={vi.fn()}
          workspace={ws}
          selectedObjectId="hall"
          selectedConnectionId={null}
          onRouteResultChange={onRouteResultChange}
          projectPath={project.path}
          host={host}
          onSelectObject={vi.fn()}
          onSelectConnection={vi.fn()}
          onWorkspaceUpdated={onWorkspaceUpdated}
        />
      </ClosureFluentProvider>,
    );

    // Switch to Passages & routes tab
    fireEvent.click(screen.getByRole('tab', { name: '通路与推演' }));

    // Zero raw JSON foreground inputs
    expect(
      screen.queryByLabelText(/权威范围|Authority scope|几何提案|Geometry proposal/i),
    ).toBeNull();
    expect(screen.queryByText(/{"kind":"constant"/)).toBeNull();

    // Create a hidden secret passage via creator capsules
    fireEvent.change(screen.getByLabelText('通向地点'), { target: { value: 'backdoor' } });
    fireEvent.click(screen.getByRole('radio', { name: '隐藏暗道' }));
    fireEvent.change(screen.getByLabelText('通行条件说明'), { target: { value: '密室机关开启' } });
    fireEvent.change(screen.getByLabelText('通行数值'), { target: { value: '30' } });
    fireEvent.change(screen.getByLabelText('计量单位'), { target: { value: 'min' } });
    fireEvent.click(screen.getByRole('button', { name: '新建直连通路' }));

    await waitFor(() => expect(onWorkspaceUpdated).toHaveBeenCalledTimes(1));
    const saved = await chain.repository.read(project.projectId);
    const created = Object.values(saved.connections).find(
      (c: Connection) =>
        c.from.objectId === 'hall' &&
        c.destination.kind === 'object' &&
        c.destination.objectId === 'backdoor',
    );
    expect(created).toBeDefined();
    expect(created?.condition).toEqual({
      kind: 'predicate',
      key: 'secret_passage',
      expected: '密室机关开启',
    });
    expect(created?.duration).toEqual({ value: 30, unit: 'min' });

    // Run live route planner with fast horse speed profile (~25 km/h over 100 km = 4 hours)
    fireEvent.change(screen.getByLabelText('推演终点'), { target: { value: 'backdoor' } });
    fireEvent.change(screen.getByLabelText('行进方式与速率'), { target: { value: 'horse' } });
    fireEvent.click(screen.getByRole('button', { name: '在画布高亮最短路' }));

    await waitFor(() => expect(onRouteResultChange).toHaveBeenCalled());
    const lastRoute = onRouteResultChange.mock.calls.at(-1)?.[0];
    expect(lastRoute).toMatchObject({
      objectIds: ['hall', 'kitchen', 'backdoor'],
      connectionIds: ['hall-kitchen', 'kitchen-backdoor'],
    });
    expect(lastRoute?.durationSummary).toContain('4 小时');

    // Send route to Deep Inquiry
    fireEvent.click(screen.getByRole('button', { name: '送去深度探询做战局或逃亡推演' }));
    expect(useAppStore.getState().atlasHostTarget?.target).toMatchObject({
      host: 'deepInquiry',
      scenarioId: 'spatial-tactics',
      fromObjectId: 'hall',
      toObjectId: 'backdoor',
    });

    // Clear highlight
    fireEvent.click(screen.getByRole('button', { name: '清除路线高亮' }));
    expect(onRouteResultChange).toHaveBeenLastCalledWith(null);
  });

  it('stays honest when distance is unset and detects sealed blockades in projectedWorkspace', async () => {
    const ws = buildRichWorkspace();
    delete ws.connections['hall-kitchen']!.distance;
    delete ws.connections['hall-kitchen']!.duration;
    delete ws.connections['kitchen-backdoor']!.distance;
    delete ws.connections['kitchen-backdoor']!.duration;
    const projected = structuredClone(ws);
    projected.connections['hall-kitchen']!.condition = { kind: 'constant', value: 'false' };

    const chain = sharedUiChain(ws);
    const host = makeHostFromChain(chain);
    const onRouteResultChange = vi.fn<(route: AtlasRouteResult | null) => void>();

    const { rerender } = render(
      <ClosureFluentProvider>
        <AtlasInspectorDrawer
          open
          onClose={vi.fn()}
          workspace={ws}
          selectedObjectId="hall"
          selectedConnectionId={null}
          onRouteResultChange={onRouteResultChange}
          projectPath={project.path}
          host={host}
          onSelectObject={vi.fn()}
          onSelectConnection={vi.fn()}
        />
      </ClosureFluentProvider>,
    );

    fireEvent.click(screen.getByRole('tab', { name: '通路与推演' }));
    fireEvent.change(screen.getByLabelText('推演终点'), { target: { value: 'backdoor' } });
    fireEvent.change(screen.getByLabelText('行进方式与速率'), { target: { value: 'foot' } });
    fireEvent.click(screen.getByRole('button', { name: '在画布高亮最短路' }));

    await waitFor(() =>
      expect(screen.getByText('未标明物理距离，仅按步数计，不虚构耗时。')).toBeVisible(),
    );
    expect(onRouteResultChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        objectIds: ['hall', 'kitchen', 'backdoor'],
        durationSummary: '共经 2 段通路',
      }),
    );

    // Switch to projectedWorkspace where hall-kitchen is sealed at Ch. 12
    rerender(
      <ClosureFluentProvider>
        <AtlasInspectorDrawer
          open
          onClose={vi.fn()}
          workspace={ws}
          projectedWorkspace={projected}
          selectedObjectId="hall"
          selectedConnectionId={null}
          asOfChapterOrdinal={12}
          onRouteResultChange={onRouteResultChange}
          projectPath={project.path}
          host={host}
          onSelectObject={vi.fn()}
          onSelectConnection={vi.fn()}
        />
      </ClosureFluentProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: '在画布高亮最短路' }));
    await waitFor(() => expect(screen.getByText('当前时刻无法抵达')).toBeVisible());
    expect(onRouteResultChange).toHaveBeenLastCalledWith(null);
  });

  it('guides AuthorLock unlock, records zero-JSON story evolutions, and supports timeline chapter jump & rollback', async () => {
    const ws = buildRichWorkspace();
    ws.objects.hall!.locks = [{ ownerId: 'lock-author-1', reason: '手绘城墙保护' }];
    const chain = sharedUiChain(ws);
    const host = makeHostFromChain(chain);
    let currentWs = ws;
    const onEnterCornerAlign = vi.fn();

    const { rerender } = render(
      <ClosureFluentProvider>
        <AtlasInspectorDrawer
          open
          onClose={vi.fn()}
          workspace={currentWs}
          selectedObjectId="hall"
          selectedConnectionId={null}
          asOfChapterOrdinal={12}
          projectPath={project.path}
          host={host}
          onSelectObject={vi.fn()}
          onSelectConnection={vi.fn()}
          onWorkspaceUpdated={(next) => {
            currentWs = next;
          }}
          onEnterCornerAlign={onEnterCornerAlign}
        />
      </ClosureFluentProvider>,
    );

    fireEvent.click(screen.getByRole('tab', { name: '外观与演变' }));

    // Zero raw JSON story value input
    expect(screen.queryByLabelText(/变更后的故事值|JSON/i)).toBeNull();

    // Corner align trigger
    fireEvent.click(screen.getByRole('button', { name: '在画布上拖拽对齐底图' }));
    expect(onEnterCornerAlign).toHaveBeenCalledTimes(1);

    // AuthorLock warning & one-click unlock
    expect(screen.getByText(/手绘城墙保护/)).toBeVisible();
    expect(screen.getByRole('button', { name: '提交剧情演变' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '解除手绘保护锁' }));

    await waitFor(async () => {
      const latest = await chain.repository.read(project.projectId);
      expect(latest.objects.hall!.locks).toBeUndefined();
    });
    currentWs = await chain.repository.read(project.projectId);
    rerender(
      <ClosureFluentProvider>
        <AtlasInspectorDrawer
          open
          onClose={vi.fn()}
          workspace={currentWs}
          selectedObjectId="hall"
          selectedConnectionId={null}
          asOfChapterOrdinal={12}
          projectPath={project.path}
          host={host}
          onSelectObject={vi.fn()}
          onSelectConnection={vi.fn()}
          onWorkspaceUpdated={(next) => {
            currentWs = next;
          }}
        />
      </ClosureFluentProvider>,
    );

    // Record "势力易主" evolution without any JSON
    fireEvent.click(screen.getByRole('radio', { name: '势力易主' }));
    fireEvent.change(screen.getByLabelText('接管势力'), { target: { value: 'org-north-guard' } });
    fireEvent.change(screen.getByLabelText('控制态势'), { target: { value: 'besieged' } });
    fireEvent.change(screen.getByLabelText('第二步 · 绑定章节与故事时间'), {
      target: { value: 'ch-12' },
    });
    fireEvent.change(screen.getByLabelText('第三步 · 填写白话原因'), {
      target: { value: '第十二章夜战敌军合围寒霜城' },
    });
    fireEvent.click(screen.getByRole('button', { name: '提交剧情演变' }));

    await waitFor(async () => {
      const latest = await chain.repository.read(project.projectId);
      expect(latest.objects.hall!.properties?.controlStatus).toBe('besieged');
      expect(Array.isArray(latest.objects.hall!.properties?.evolutionLog)).toBe(true);
    });

    currentWs = await chain.repository.read(project.projectId);
    rerender(
      <ClosureFluentProvider>
        <AtlasInspectorDrawer
          open
          onClose={vi.fn()}
          workspace={currentWs}
          selectedObjectId="hall"
          selectedConnectionId={null}
          asOfChapterOrdinal={12}
          projectPath={project.path}
          host={host}
          onSelectObject={vi.fn()}
          onSelectConnection={vi.fn()}
          onWorkspaceUpdated={(next) => {
            currentWs = next;
          }}
        />
      </ClosureFluentProvider>,
    );

    // Timeline renders entry with jump to chapter & rollback
    expect(screen.getByText('第十二章夜战敌军合围寒霜城')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '跳转来源章节' }));
    expect(useAppStore.getState().activePage).toBe('writing');
    expect(useAppStore.getState().activeChapterId).toBe('ch-12');
    expect(useAppStore.getState().atlasHostTarget?.target).toMatchObject({
      host: 'writing',
      chapterId: 'ch-12',
      objectId: 'hall',
    });

    // Rollback entry restores previous controlStatus
    fireEvent.click(screen.getByRole('button', { name: '一键回退' }));
    await waitFor(async () => {
      const latest = await chain.repository.read(project.projectId);
      expect(latest.objects.hall!.properties?.controlStatus).toBe('controlled');
      expect(latest.objects.hall!.properties?.evolutionLog).toEqual([]);
    });
  });
});

describe('atlasWorkspaceHost openDetail and sourceNavigation wiring', () => {
  it('wires port.openDetail to setting card selection and sourceNavigation to Writing page via navigateFromAtlas', async () => {
    const ws = buildRichWorkspace();
    const source: SourceRef = {
      work: { namespace: 'project', registryId: project.projectId, workId: 'work-1' },
      domain: 'chapter-file',
      sourceId: 'ch-12',
      clock: 'chapter-file-sha',
      revision: 'sha-12',
    };
    const navResult: AtlasSourceNavigationResult = {
      status: 'ready',
      target: {
        kind: 'chapter',
        projectId: project.projectId,
        chapterId: 'ch-12',
        source,
        filePath: `${project.path}/chapters/ch-12.md`,
        content: 'Chapter 12 body',
      },
    };
    const session = {
      sessionId: 'slot-1',
      projectId: project.projectId,
      projectPath: project.path,
      actorId: 'author-1',
    };
    const api = {
      open: vi.fn(async () => ({ session, workspace: ws, sourceRevision: 'rev-1' })),
      read: vi.fn(async () => ({ session, workspace: ws, sourceRevision: 'rev-1' })),
      sourceNavigation: vi.fn(async () => navResult),
      cancel: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    } as unknown as AtlasWorkspaceApi;

    const host = createAtlasWorkspaceHost(project.path, api, vi.fn());
    await host.open(new AbortController().signal);

    // 1. port.openDetail navigates to SettingPage + selects location card
    await host.port.openDetail!(
      ws.objects.hall!,
      { projectId: project.projectId, revision: ws.revision },
      new AbortController().signal,
    );
    expect(useAppStore.getState().activePage).toBe('setting');
    expect(useSettingStore.getState().settingView.selectedCardId).toBe('loc-frosthold');
    expect(useSettingStore.getState().settingDetailOpenPending).toBe(true);
    expect(useAppStore.getState().atlasHostTarget?.target).toMatchObject({
      host: 'setting',
      assetCardId: 'loc-frosthold',
      objectId: 'hall',
    });

    // 2. port.sourceNavigation navigates into Writing page (NOT raw file tab)
    const outcome = await host.port.sourceNavigation!(
      {
        mapRevision: ws.revision,
        collection: 'objects',
        entityId: 'hall',
        entityVersion: ws.objects.hall!.version,
        sourceIndex: 0,
      },
      new AbortController().signal,
    );
    expect(outcome).toEqual({ status: 'opened' });
    expect(useAppStore.getState().mainView).toBe('page');
    expect(useAppStore.getState().activePage).toBe('writing');
    expect(useAppStore.getState().activeChapterId).toBe('ch-12');
    expect(useAppStore.getState().openFiles).toEqual([]);
    expect(useAppStore.getState().atlasHostTarget?.target).toMatchObject({
      host: 'writing',
      chapterId: 'ch-12',
      objectId: 'hall',
    });

    await host.close();
  });
});
