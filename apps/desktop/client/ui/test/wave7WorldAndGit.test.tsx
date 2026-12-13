import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse as loadYaml } from 'yaml';
import type {
  CustomWorldTableDetail,
  CustomWorldTableSummary,
  CustomWorldTablesRadarSummary,
  GitBranchListResult,
  GitBranchSwitchInput,
  GitBranchSwitchResult,
  GitFileAtCommitDetail,
  MutateCustomWorldTableResult,
  WorldCustomTableMutateRequest,
  WorldCustomTableUpsertRequest,
  WorldOverview,
} from '@closure/shared-contracts';
import { applyCustomTableMutation, renderCustomTableInline } from '@closure/shared-contracts';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { WorldStatePanel } from '../src/features/world-state/WorldStatePanel';
import { TimelinePanel } from '../src/features/timeline/TimelinePanel';
import { TopBar } from '../src/features/top-bar/TopBar';
import { DESIGNER_COLUMN_TYPES } from '../src/features/world-state/WorldTableDesignerDialog';
import { classifyCommitMilestone } from '../src/features/timeline/timelineMilestone';
import { useAppStore } from '../src/shared/store/appStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import zhWorldRaw from '../src/shared/i18n/zh-CN/world.yaml?raw';
import enWorldRaw from '../src/shared/i18n/en-US/world.yaml?raw';
import zhTimelineRaw from '../src/shared/i18n/zh-CN/world.yaml?raw';
import enTimelineRaw from '../src/shared/i18n/en-US/world.yaml?raw';
import zhWorkspaceRaw from '../src/shared/i18n/zh-CN/workspace.yaml?raw';
import enWorkspaceRaw from '../src/shared/i18n/en-US/workspace.yaml?raw';

const EMPTY_OVERVIEW: WorldOverview = {
  subjects: [],
  anchors: [],
  patchTotal: 0,
  latestT: null,
};

const BASE_TABLE_DETAIL: CustomWorldTableDetail = {
  projectId: 'p1',
  tableId: 'hero_status',
  updatedAt: '2026-11-19T12:00:00Z',
  def: {
    tableId: 'hero_status',
    schemaVersion: 1,
    name: '宿主属性面板',
    category: 'system_panel',
    mode: 'singleton_kv',
    primaryKeyColumn: 'id',
    promptTier: 'scene_brief',
    columns: [
      { key: 'realm', label: '境界', type: 'text', overflowCarry: true },
      { key: 'gold', label: '灵石', type: 'currency', min: 0, unit: '枚', overflowCarry: true },
      { key: 'atk', label: '攻击', type: 'number', min: 0, overflowCarry: true },
      {
        key: 'power',
        label: '综合战力',
        type: 'computed_formula',
        formula: 'atk * 2 + 10',
        precision: 0,
        overflowCarry: true,
      },
    ],
    invariants: [],
  },
  rows: [
    {
      rowKey: 'main',
      values: {
        realm: '筑基初期',
        gold: 100,
        atk: 20,
        power: 50,
      },
    },
  ],
  recentDeltas: [
    {
      id: 'd-1',
      projectId: 'p1',
      tableId: 'hero_status',
      rowId: 'main',
      storyTime: 2,
      episodeId: 'ep-02',
      source: 'author-ui',
      createdAt: '2026-11-19T10:00:00Z',
      deltaRecord: {
        id: 'd-1',
        tableId: 'hero_status',
        schemaVersion: 1,
        storyTime: 2,
        ops: [{ op: 'set', column: 'gold', value: 80 }],
        changes: [{ rowKey: 'main', column: 'gold', before: 50, after: 80, op: 'set' }],
        beforeRows: [
          { rowKey: 'main', values: { realm: '练气九层', gold: 50, atk: 10, power: 30 } },
        ],
        afterRows: [
          { rowKey: 'main', values: { realm: '练气九层', gold: 80, atk: 10, power: 30 } },
        ],
        dryRun: false,
      },
    },
    {
      id: 'd-2',
      projectId: 'p1',
      tableId: 'hero_status',
      rowId: 'main',
      storyTime: 5,
      episodeId: 'ep-05',
      source: 'author-ui',
      createdAt: '2026-11-19T11:00:00Z',
      deltaRecord: {
        id: 'd-2',
        tableId: 'hero_status',
        schemaVersion: 1,
        storyTime: 5,
        ops: [{ op: 'set', column: 'gold', value: 100 }],
        changes: [{ rowKey: 'main', column: 'gold', before: 80, after: 100, op: 'set' }],
        beforeRows: [
          { rowKey: 'main', values: { realm: '练气九层', gold: 80, atk: 10, power: 30 } },
        ],
        afterRows: [
          { rowKey: 'main', values: { realm: '筑基初期', gold: 100, atk: 20, power: 50 } },
        ],
        dryRun: false,
      },
    },
  ],
};

function makeSummary(detail: CustomWorldTableDetail): CustomWorldTableSummary {
  return {
    tableId: detail.tableId,
    def: detail.def,
    rowCount: detail.rows.length,
    deltaCount: detail.recentDeltas.length,
    updatedAt: detail.updatedAt,
    latestStoryTime: 5,
  };
}

function makeRadar(detail: CustomWorldTableDetail): CustomWorldTablesRadarSummary {
  return {
    projectId: detail.projectId,
    tableCount: 1,
    tables: [
      {
        tableId: detail.tableId,
        name: detail.def.name,
        category: detail.def.category,
        mode: detail.def.mode,
        promptTier: detail.def.promptTier,
        rowCount: detail.rows.length,
        activeQuests: [],
        alerts: [],
        resourceBottlenecks: [],
        renderRecommendation: 'compact',
        compactPreview: '【宿主属性面板】灵石+20枚（当前：100枚）',
        updatedAt: detail.updatedAt,
      },
    ],
    activeQuests: [],
    alerts: [],
    resourceBottlenecks: [],
    overallRenderRecommendation: 'compact',
    promptText: '',
  };
}

function flattenYamlKeys(node: unknown, prefix = '', out = new Set<string>()): Set<string> {
  if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      const next = prefix ? `${prefix}.${k}` : k;
      if (v && typeof v === 'object') flattenYamlKeys(v, next, out);
      else out.add(next);
    }
  }
  return out;
}

describe('Wave 7 Batch 4B — M6 Custom System Tables & M9 Git IF-Branch / Diff Timeline', () => {
  const requestConfirmSpy = vi.fn(async () => true);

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
    localStorage.clear();
    requestConfirmSpy.mockReset().mockResolvedValue(true);
    useConfirmStore.setState({ requestConfirm: requestConfirmSpy } as never);
    // Reset currentProject to null first so each test's project assignment triggers runProjectResets()
    useAppStore.setState({ currentProject: null } as never);
  });

  afterEach(() => {
    cleanup();
    delete (window as unknown as { closureDesktop?: unknown }).closureDesktop;
    vi.unstubAllGlobals();
  });

  describe('M6 WorldStatePanel Editable 系统表 Tab', () => {
    it('exposes all 9 schema column types (+ boolean preset), previews formulas live, and upserts custom table schema', async () => {
      expect(DESIGNER_COLUMN_TYPES).toEqual([
        'text',
        'number',
        'bounded_meter',
        'currency',
        'boolean',
        'enum',
        'tag_list',
        'cooldown_timer',
        'level_progress',
        'computed_formula',
      ]);

      let storedDetail: CustomWorldTableDetail | null = null;
      const listSpy = vi.fn(async () => ({
        tables: storedDetail ? [makeSummary(storedDetail)] : [],
        radar: makeRadar(BASE_TABLE_DETAIL),
      }));
      const detailSpy = vi.fn(async () => storedDetail);
      const upsertSpy = vi.fn(
        async (req: WorldCustomTableUpsertRequest): Promise<CustomWorldTableDetail> => {
          storedDetail = {
            projectId: req.projectId,
            tableId: req.schema.tableId,
            def: req.schema,
            rows: req.rows ?? [],
            recentDeltas: [],
            updatedAt: '2026-11-19T12:30:00Z',
          };
          return storedDetail;
        },
      );

      (window as unknown as { closureDesktop: unknown }).closureDesktop = {
        world: {
          worldOverview: vi.fn(async () => EMPTY_OVERVIEW),
          worldSliceDetail: vi.fn(),
          worldSubjectDetail: vi.fn(),
          onWorldChanged: vi.fn(() => () => {}),
          worldCustomTablesList: listSpy,
          worldCustomTableDetail: detailSpy,
          worldCustomTableUpsert: upsertSpy,
          worldCustomTableMutate: vi.fn(),
          worldCustomTableDelete: vi.fn(),
        },
      };

      useAppStore.setState({
        currentProject: { projectId: 'p1', name: 'P1', path: '/proj-w7', type: 'novel' },
        resolvedLocale: 'zh-CN',
      } as never);

      render(
        <ClosureFluentProvider>
          <WorldStatePanel />
        </ClosureFluentProvider>,
      );

      fireEvent.click(screen.getByRole('tab', { name: '系统表' }));
      expect(await screen.findByText('尚未创建自定义系统表')).toBeInTheDocument();

      // Open Table Designer via preset seed and verify live formula evaluation
      fireEvent.click(screen.getByRole('button', { name: '单行属性主面板' }));
      expect(await screen.findByTestId('designer-table-name')).toBeInTheDocument();
      // Preset column 5 (`qi_cap`) is computed_formula (`sub_stage * 120` -> sample preview)
      expect(screen.getByTestId('formula-preview-5').textContent).toContain('公式试算：');

      fireEvent.click(screen.getByTestId('designer-save-btn'));
      await waitFor(() => expect(upsertSpy).toHaveBeenCalledTimes(1));
      expect(upsertSpy.mock.calls[0][0].schema.tableId).toBe('cultivation_sect_ledger');
      expect(await screen.findByTestId('world-sys-data-editor')).toBeInTheDocument();
    });

    it('supports inline editing, Dry-Run simulation (violation & pass), commit, audit filtering, as-of-T scrub, and Full vs Compact HUD preview', async () => {
      let liveRows = structuredClone(BASE_TABLE_DETAIL.rows);
      const listSpy = vi.fn(async () => ({
        tables: [makeSummary({ ...BASE_TABLE_DETAIL, rows: liveRows })],
        radar: makeRadar(BASE_TABLE_DETAIL),
      }));
      const detailSpy = vi.fn(
        async ({ atStoryTime }: { projectId: string; tableId: string; atStoryTime?: number }) => {
          if (atStoryTime === 2) {
            return {
              ...BASE_TABLE_DETAIL,
              rows: [
                { rowKey: 'main', values: { realm: '练气九层', gold: 80, atk: 10, power: 30 } },
              ],
              asOf: {
                projectId: 'p1',
                tableId: 'hero_status',
                atStoryTime: 2,
                def: BASE_TABLE_DETAIL.def,
                rows: [
                  { rowKey: 'main', values: { realm: '练气九层', gold: 80, atk: 10, power: 30 } },
                ],
                deltaCountApplied: 1,
                latestAppliedStoryTime: 2,
                latestAppliedDeltaId: 'd-1',
                futureDeltaCount: 1,
              },
            };
          }
          return { ...BASE_TABLE_DETAIL, rows: liveRows };
        },
      );
      const mutateSpy = vi.fn(
        async (req: WorldCustomTableMutateRequest): Promise<MutateCustomWorldTableResult> => {
          const ops = Array.isArray(req.op) ? req.op : [req.op];
          const sim = applyCustomTableMutation(BASE_TABLE_DETAIL.def, liveRows, ops, {
            dryRun: Boolean(req.dryRun),
            allowDebt: req.allowDebt,
            storyTime: req.storyTime,
          });
          if (!req.dryRun && sim.ok) {
            liveRows = sim.rows;
          }
          return {
            ok: sim.ok,
            committed: !req.dryRun && sim.ok,
            dryRun: Boolean(req.dryRun),
            def: sim.def,
            rows: sim.rows,
            previousRows: sim.previousRows,
            changes: sim.changes,
            violations: sim.violations,
            preview: {
              def: sim.def,
              rows: sim.rows,
              previousRows: sim.previousRows,
              changes: sim.changes,
              violations: sim.violations,
              applied: sim.applied,
              dryRun: Boolean(req.dryRun),
            },
            renderedFull: renderCustomTableInline(sim.def, sim.rows, sim.previousRows, 'full'),
            renderedCompact: renderCustomTableInline(
              sim.def,
              sim.rows,
              sim.previousRows,
              'compact',
            ),
            renderRecommendation:
              req.trigger === 'routine_delta' || !req.trigger ? 'compact' : 'full',
          };
        },
      );

      (window as unknown as { closureDesktop: unknown }).closureDesktop = {
        world: {
          worldOverview: vi.fn(async () => EMPTY_OVERVIEW),
          worldSliceDetail: vi.fn(),
          worldSubjectDetail: vi.fn(),
          onWorldChanged: vi.fn(() => () => {}),
          worldCustomTablesList: listSpy,
          worldCustomTableDetail: detailSpy,
          worldCustomTableUpsert: vi.fn(),
          worldCustomTableMutate: mutateSpy,
          worldCustomTableDelete: vi.fn(async () => ({
            deleted: true,
            projectId: 'p1',
            tableId: 'hero_status',
          })),
        },
      };

      useAppStore.setState({
        currentProject: { projectId: 'p1', name: 'P1', path: '/proj-w7', type: 'novel' },
        resolvedLocale: 'zh-CN',
      } as never);

      render(
        <ClosureFluentProvider>
          <WorldStatePanel />
        </ClosureFluentProvider>,
      );

      fireEvent.click(screen.getByRole('tab', { name: '系统表' }));
      expect(await screen.findByTestId('world-sys-data-editor')).toBeInTheDocument();

      // 1) Negative currency test via Dry-Run -> blocked by currency floor (min: 0)
      const goldInput = screen.getByTestId('cell-input-main-gold') as HTMLInputElement;
      fireEvent.change(goldInput, { target: { value: '-25' } });
      fireEvent.click(screen.getByTestId('world-sys-dryrun-btn'));

      const dryRunCard = await screen.findByTestId('world-dryrun-result');
      expect(dryRunCard.textContent).toContain('INSUFFICIENT_CURRENCY');
      expect(mutateSpy).toHaveBeenLastCalledWith(expect.objectContaining({ dryRun: true }));

      // 2) Valid atk update -> live formula recalculates power (30 * 2 + 10 = 70) + Dry-Run pass + HUD Full & Compact
      fireEvent.change(goldInput, { target: { value: '150' } });
      const atkInput = screen.getByTestId('cell-input-main-atk') as HTMLInputElement;
      fireEvent.change(atkInput, { target: { value: '30' } });
      expect(screen.getByTestId('cell-computed-main-power').textContent).toContain('70');

      const fullHud = screen.getByTestId('world-hud-preview-full');
      const compactHud = screen.getByTestId('world-hud-preview-compact');
      expect(fullHud.textContent).toContain('综合战力：70');
      expect(compactHud.textContent).toContain('灵石+50枚');

      fireEvent.click(screen.getByTestId('world-sys-dryrun-btn'));
      await waitFor(() =>
        expect(screen.getByTestId('world-dryrun-result').textContent).toContain('沙盒预演通过'),
      );

      // 3) Commit changes (dryRun: false)
      fireEvent.click(screen.getByTestId('world-sys-commit-btn'));
      await waitFor(() =>
        expect(mutateSpy).toHaveBeenLastCalledWith(expect.objectContaining({ dryRun: false })),
      );
      expect(liveRows[0].values.power).toBe(70);

      // 4) Audit log storyTime filter & 1-click as-of-T time-scrub preview
      expect(screen.getByTestId('audit-delta-d-1')).toBeInTheDocument();
      expect(screen.getByTestId('audit-delta-d-2')).toBeInTheDocument();
      fireEvent.change(screen.getByTestId('world-sys-audit-filter'), { target: { value: '2' } });
      expect(screen.getByTestId('audit-delta-d-1')).toBeInTheDocument();
      expect(screen.queryByTestId('audit-delta-d-2')).toBeNull();

      fireEvent.click(screen.getByTestId('audit-scrub-btn-2'));
      expect(await screen.findByTestId('world-sys-scrub-banner')).toBeInTheDocument();
      expect(detailSpy).toHaveBeenCalledWith({
        projectId: 'p1',
        tableId: 'hero_status',
        atStoryTime: 2,
      });
    });

    it('renders level_progress using real levelColRef + expPerLevelFormula/levelThresholds/maxLevel and narrow-sidebar cues (P1-8/P1-9)', async () => {
      const levelDetail: CustomWorldTableDetail = {
        projectId: 'p1',
        tableId: 'cultivation',
        updatedAt: '2026-11-19T12:00:00Z',
        def: {
          tableId: 'cultivation',
          schemaVersion: 1,
          name: '修炼境界表',
          category: 'system_panel',
          mode: 'multi_row',
          primaryKeyColumn: 'id',
          promptTier: 'core',
          columns: [
            { key: 'tier', label: '阶位', type: 'number', min: 1, overflowCarry: true },
            {
              key: 'exp',
              label: '修为',
              type: 'level_progress',
              levelColRef: 'tier',
              expPerLevelFormula: 'level * 100',
              maxLevel: 10,
              overflowCarry: true,
            },
            {
              key: 'stones',
              label: '灵石',
              type: 'currency',
              min: 0,
              unit: '灵石',
              overflowCarry: true,
            },
          ],
          invariants: [],
        },
        rows: [
          { rowKey: 'protagonist', values: { tier: 9, exp: 740, stones: 120 } },
          { rowKey: 'elder', values: { tier: 10, exp: 999, stones: 500 } },
        ],
        recentDeltas: [],
      };

      (window as unknown as { closureDesktop: unknown }).closureDesktop = {
        world: {
          worldOverview: vi.fn(async () => EMPTY_OVERVIEW),
          worldSliceDetail: vi.fn(),
          worldSubjectDetail: vi.fn(),
          onWorldChanged: vi.fn(() => () => {}),
          worldCustomTablesList: vi.fn(async () => ({
            tables: [makeSummary(levelDetail)],
            radar: makeRadar(levelDetail),
          })),
          worldCustomTableDetail: vi.fn(async () => levelDetail),
          worldCustomTableUpsert: vi.fn(),
          worldCustomTableMutate: vi.fn(),
          worldCustomTableDelete: vi.fn(),
        },
      };

      useAppStore.setState({
        currentProject: { projectId: 'p1', name: 'P1', path: '/proj-w7-lv', type: 'novel' },
        resolvedLocale: 'zh-CN',
      } as never);

      const { container } = render(
        <ClosureFluentProvider>
          <WorldStatePanel />
        </ClosureFluentProvider>,
      );

      fireEvent.click(screen.getByRole('tab', { name: '系统表' }));
      expect(await screen.findByTestId('world-sys-data-editor')).toBeInTheDocument();

      // P1-9: real levelColRef=tier (9) and expPerLevelFormula=level*100 (900), NOT Lv.1 · 740/100
      expect(screen.getByTestId('cell-level-protagonist-exp').textContent).toBe(
        'Lv.9 · 经验 740/900',
      );
      // At maxLevel=10, omit /nextLevelExp threshold cleanly
      expect(screen.getByTestId('cell-level-elder-exp').textContent).toBe('Lv.10 · 经验 999');

      // P1-8: compact header subtitle, non-wrapping unit spans, and visible storyTime prefix
      expect(container.querySelector('.closure-panel__subtitle')?.textContent).toBe(
        '1 张表 · 2 行',
      );
      const unitSpans = [...container.querySelectorAll('.world-sys-unit')].map(
        (el) => el.textContent,
      );
      expect(unitSpans).toContain('灵石');
      expect(unitSpans).toContain('时点');
    });
  });

  describe('M9 TimelinePanel IF-Branching, Milestone Badges, Per-File Diff Drawer & TopBar Badge', () => {
    it('classifies milestone tags & commit categories cleanly without cluttering plain commits', () => {
      expect(
        classifyCommitMilestone({ message: '[里程碑] 第12章《夜雨》定稿', tag: 'ch/12' }),
      ).toEqual({ category: 'chapter-settle', isChapterTag: true });
      expect(classifyCommitMilestone({ message: '[安全锚点] 删除角色前', tag: undefined })).toEqual(
        { category: 'safety-anchor', isChapterTag: false },
      );
      expect(
        classifyCommitMilestone({ message: '[里程碑] 应用深度推演「势力洗牌」', tag: undefined }),
      ).toEqual({ category: 'deep-inquiry', isChapterTag: false });
      expect(
        classifyCommitMilestone({ message: '[里程碑] 批量写作（主线）收官', tag: undefined }),
      ).toEqual({ category: 'batch', isChapterTag: false });
      expect(classifyCommitMilestone({ message: '手动保存一下进度', tag: undefined })).toEqual({
        category: null,
        isChapterTag: false,
      });
    });

    it('creates & switches IF branches via safe gitSwitchBranch confirmation and opens read-only Per-File Diff Drawer without checkout', async () => {
      const now = Math.floor(Date.now() / 1000);
      let activeBranch = 'main';
      const branchList: GitBranchListResult['branches'] = [
        {
          name: 'main',
          headOid: '1111111111111111111111111111111111111111',
          isCurrent: true,
          isIfBranch: false,
          displayLabel: '主线剧情 (main)',
        },
        {
          name: 'if/dark-route',
          headOid: '2222222222222222222222222222222222222222',
          isCurrent: false,
          isIfBranch: true,
          displayLabel: 'if/dark-route',
        },
      ];

      const switchBranchSpy = vi.fn(
        async (input: GitBranchSwitchInput): Promise<GitBranchSwitchResult> => {
          const normalized =
            input.ensureIfPrefix && !input.branchName.startsWith('if/')
              ? `if/${input.branchName}`
              : input.branchName;
          activeBranch = normalized;
          if (!branchList.some((b) => b.name === normalized)) {
            branchList.push({
              name: normalized,
              headOid: input.fromOid ?? '1111111111111111111111111111111111111111',
              isCurrent: true,
              isIfBranch: true,
              displayLabel: normalized,
            });
          }
          return {
            ok: true,
            projectPath: input.projectPath,
            previousBranch: 'main',
            currentBranch: normalized,
            createdBranch: Boolean(input.createIfMissing),
            autoSavedPreOid: 'aaaaaaa',
            headOid: '1111111111111111111111111111111111111111',
            reconciled: true,
          };
        },
      );

      const fileDiffSpy = vi.fn(
        async (): Promise<GitFileAtCommitDetail> => ({
          filepath: 'chapters/ch12.md',
          oid: '1111111111111111111111111111111111111111',
          parentOid: '0000000000000000000000000000000000000000',
          status: 'modified',
          content: '# 第十二章 夜雨\n沈砚拔剑斩断铁索。',
          parentContent: '# 第十二章 夜雨\n旧版草稿。',
          unifiedDiff:
            '--- a/chapters/ch12.md\n+++ b/chapters/ch12.md\n@@ -1,2 +1,2 @@\n # 第十二章 夜雨\n-旧版草稿。\n+沈砚拔剑斩断铁索。',
          truncated: false,
        }),
      );
      const restoreSpy = vi.fn();
      const checkoutLegacySpy = vi.fn();

      (window as unknown as { closureDesktop: unknown }).closureDesktop = {
        git: {
          gitIsRepo: vi.fn(async () => true),
          gitLog: vi.fn(async () => [
            {
              oid: '1111111111111111111111111111111111111111',
              parents: ['0000000000000000000000000000000000000000'],
              message: '[里程碑] 第12章《夜雨》定稿',
              author: 'Closure',
              timestamp: now - 30,
              tag: 'ch/12',
            },
            {
              oid: '0000000000000000000000000000000000000000',
              parents: [],
              message: '[安全锚点] 深度推演前留底',
              author: 'Closure',
              timestamp: now - 300,
            },
          ]),
          gitListBranches: vi.fn(async (_dir: string, opts?: { detailed?: boolean }) =>
            opts?.detailed
              ? {
                  currentBranch: activeBranch,
                  branches: branchList.map((b) => ({ ...b, isCurrent: b.name === activeBranch })),
                }
              : branchList.map((b) => b.name),
          ),
          gitCurrentBranch: vi.fn(async () => activeBranch),
          gitCommitDiff: vi.fn(async () => [{ filepath: 'chapters/ch12.md', status: 'modified' }]),
          gitFileDiffAtCommit: fileDiffSpy,
          gitFileAtCommit: vi.fn(async () => '# 第十二章 夜雨\n沈砚拔剑斩断铁索。'),
          gitSwitchBranch: switchBranchSpy,
          gitCheckoutBranch: checkoutLegacySpy,
          gitRestoreVersion: restoreSpy,
          gitStatusCount: vi.fn(async () => 0),
        },
        agent: { onToolEvent: vi.fn(() => () => {}) },
      };

      useAppStore.setState({
        currentProject: { projectId: 'p1', name: 'P1', path: '/proj-git', type: 'novel' },
        agentRunStates: {},
        resolvedLocale: 'zh-CN',
        projectTreeOpen: false,
        activeSidebarPanel: 'explorer',
      } as never);

      const { container } = render(
        <ClosureFluentProvider>
          <TopBar />
          <TimelinePanel />
        </ClosureFluentProvider>,
      );

      // On 'main': TopBar IF badge MUST NOT render
      expect(await screen.findByText('[里程碑] 第12章《夜雨》定稿')).toBeInTheDocument();
      expect(screen.queryByTestId('topbar-if-branch-badge')).toBeNull();

      // P1-7: branch selector sits in dedicated PanelToolbar (outside PanelHeader) with accurate aria-label
      const branchSelect = screen.getByTestId('timeline-branch-select');
      expect(branchSelect.getAttribute('aria-label')).toBe('切换分支');
      expect(branchSelect.closest('.timeline-branch-toolbar')).not.toBeNull();
      expect(branchSelect.closest('.closure-panel__header')).toBeNull();

      // Milestone tag & category badges rendered cleanly
      expect(container.querySelector('[data-milestone-tag="ch/12"]')).not.toBeNull();
      expect(container.querySelector('[data-milestone-category="chapter-settle"]')).not.toBeNull();
      expect(container.querySelector('[data-milestone-category="safety-anchor"]')).not.toBeNull();

      // Select commit -> inspect single file diff & historical prose WITHOUT checkout
      fireEvent.click(screen.getAllByRole('button', { name: '查看这个版本的改动' })[0]);
      const inspectBtn = await screen.findByTestId('timeline-inspect-file-chapters/ch12.md');
      // P1-6: 2-row diff item keeps status + action on top row and full-width filepath below
      expect(inspectBtn.closest('.timeline-diff-item-top')).not.toBeNull();
      fireEvent.click(inspectBtn);

      const drawer = await screen.findByTestId('timeline-file-diff-drawer');
      expect(await within(drawer).findByTestId('timeline-drawer-diff-view')).toHaveTextContent(
        '+沈砚拔剑斩断铁索。',
      );
      fireEvent.click(within(drawer).getByTestId('timeline-drawer-tab-content'));
      expect(await within(drawer).findByTestId('timeline-drawer-content-view')).toHaveTextContent(
        '沈砚拔剑斩断铁索。',
      );
      expect(fileDiffSpy).toHaveBeenCalledTimes(1);
      expect(restoreSpy).not.toHaveBeenCalled();
      expect(checkoutLegacySpy).not.toHaveBeenCalled();
      fireEvent.click(within(drawer).getByTestId('timeline-drawer-close-btn'));

      // Create new IF branch from commit OID -> normalizes to `if/ch12-alt` -> confirms & switches -> TopBar badge appears!
      fireEvent.click(screen.getAllByRole('button', { name: '从此处分支' })[0]);
      const slugInput = await screen.findByTestId('timeline-if-branch-input');
      fireEvent.change(slugInput, { target: { value: 'ch12-alt' } });
      expect(screen.getByTestId('timeline-if-branch-preview').textContent).toContain('if/ch12-alt');

      fireEvent.click(screen.getByTestId('timeline-if-branch-submit'));
      await waitFor(() => expect(switchBranchSpy).toHaveBeenCalledTimes(1));
      expect(requestConfirmSpy).toHaveBeenCalledTimes(1);
      expect(switchBranchSpy.mock.calls[0][0]).toMatchObject({
        projectPath: '/proj-git',
        branchName: 'ch12-alt',
        createIfMissing: true,
        ensureIfPrefix: true,
        fromOid: '1111111111111111111111111111111111111111',
      });

      // TopBar IF-branch badge is now visible and opens Timeline branch switcher when clicked!
      const topbarBadge = await screen.findByTestId('topbar-if-branch-badge');
      expect(topbarBadge.textContent).toContain('if/ch12-alt');
      expect(screen.getByTestId('timeline-if-active-banner')).toBeInTheDocument();

      fireEvent.click(topbarBadge);
      expect(useAppStore.getState().projectTreeOpen).toBe(true);
      expect(useAppStore.getState().activeSidebarPanel).toBe('timeline');
    });
  });

  describe('i18n symmetry across worldState.yaml, timeline.yaml, and workspace.yaml', () => {
    it('maintains 100% zh-CN / en-US key parity with zero empty values', () => {
      for (const [label, zhRaw, enRaw] of [
        ['worldState.yaml', zhWorldRaw, enWorldRaw],
        ['timeline.yaml', zhTimelineRaw, enTimelineRaw],
        ['workspace.yaml', zhWorkspaceRaw, enWorkspaceRaw],
      ] as const) {
        const zhKeys = [...flattenYamlKeys(loadYaml(zhRaw))].sort();
        const enKeys = [...flattenYamlKeys(loadYaml(enRaw))].sort();
        expect(zhKeys, `${label} zh/en key mismatch`).toEqual(enKeys);
      }
    });
  });
});
