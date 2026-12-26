import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import {
  renderCustomTableInline,
  type CustomWorldTableDef,
  type WorldEpistemicSummaryResult,
} from '@closure/shared-contracts';
import { ensureI18nDomains } from '../src/shared/i18n/useI18n';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { useAppStore } from '../src/shared/store/appStore';
import { useWorldStateStore } from '../src/shared/store/worldStateStore';
import { WorldSandboxPage } from '../src/features/world-state/WorldSandboxPage';
import { parseShorthandPreview } from '../src/features/world-state/tables/shorthandPreview';
import {
  dedupeRenderedInlineUnits,
  sanitizeInlineDefUnits,
} from '../src/features/world-state/tables/CompactSystemDataTable';
import { resolveEpistemicFactTitle } from '../src/features/world-state/worldEpistemicModel';

function wrap(ui: ReactNode) {
  return render(<ClosureFluentProvider>{ui}</ClosureFluentProvider>);
}

const SAMPLE_MULTI_ROW_DEF: CustomWorldTableDef = {
  tableId: 'tbl-mist-sync',
  schemaVersion: 1,
  name: '夜雾结界同步率表',
  category: 'rule_tracker',
  mode: 'multi_row',
  primaryKeyColumn: 'location_id',
  promptTier: 'scene_brief',
  columns: [
    { key: 'location_id', label: '节点 ID', type: 'text', required: true, locked: true },
    { key: 'node_name', label: '结界地标', type: 'text', required: true },
    {
      key: 'mist_reading',
      label: '残响读数',
      type: 'number',
      min: 0,
      max: 1,
      precision: 2,
      unit: 'μR',
    },
    { key: 'sync_rate', label: '结界同步率', type: 'bounded_meter', min: 0, max: 100, unit: '%' },
    {
      key: 'stability_margin',
      label: '安全冗余',
      type: 'computed_formula',
      formula: '100 - mist_reading * 100',
      precision: 0,
      unit: '%',
    },
    {
      key: 'alert_level',
      label: '警戒状态',
      type: 'enum',
      enumValues: ['安全', '观测预警', '双层临界'],
      defaultValue: '安全',
    },
  ],
  invariants: [],
  inlineRender: {
    fullTemplate:
      '{{node_name}}：读数 {{mist_reading}}μR｜同步 {{sync_rate}}%｜安全冗余 {{stability_margin}}%｜{{alert_level}}',
    compactDeltaTemplate: '{{node_name}} 残响 {{mist_reading}}μR（{{alert_level}}）',
    omitZeroOrEmpty: false,
  },
};

beforeEach(async () => {
  cleanup();
  await ensureI18nDomains(['world']);
  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    currentProject: {
      projectId: 'proj-sandbox',
      name: '魔法少女米浴',
      path: 'C:/tmp/showcase',
      type: 'novel',
      isSandboxShowcase: false,
    },
    creativeFields: {},
    novelChapters: [],
  });
  useWorldStateStore.setState({
    worldActiveTab: 'undercurrent',
    worldOverview: {
      subjects: [
        {
          id: 'char-rice',
          type: 'character',
          name: '米浴',
          firstSeenStoryTime: 1,
          lastStoryTime: 2,
          patchCount: 2,
          axes: ['physical'],
        },
      ],
      anchors: [
        {
          t: 1,
          label: '第1章',
          subjectCount: 1,
          patchCount: 1,
          axisCounts: { physical: 1, cognitive: 0, emotional: 0, relational: 0, factional: 0 },
        },
        {
          t: 2,
          label: '第2章',
          subjectCount: 1,
          patchCount: 1,
          axisCounts: { physical: 1, cognitive: 0, emotional: 0, relational: 0, factional: 0 },
        },
      ],
      patchTotal: 2,
      latestT: 2,
    },
    worldOverviewProjectId: 'proj-sandbox',
    worldOverviewLoading: false,
    worldSubjectDetail: {
      patches: [
        {
          id: 'p1',
          sliceId: 's1',
          subjectId: 'char-rice',
          axis: 'physical',
          path: '/location',
          op: 'replace',
          value: '第三玻璃温室',
          summary: '初入温室',
          storyTime: 1,
          source: 'derived',
        },
        {
          id: 'p2',
          sliceId: 's2',
          subjectId: 'char-rice',
          axis: 'physical',
          path: '/location',
          op: 'replace',
          value: '旧钟楼',
          summary: '抵达钟楼',
          storyTime: 2,
          source: 'derived',
        },
      ],
    },
    worldSubjectDetailSubjectId: 'char-rice',
    worldSubjectDetailProjectId: 'proj-sandbox',
    worldCustomTables: [],
    selectedCustomTableId: null,
    worldCustomTableDetail: null,
    worldCustomTableDetailTableId: null,
    worldCustomTableAsOfT: null,
    worldCustomTableDetailAsOfT: null,
    worldCustomTableDryRunResult: null,
    loadWorldCustomTables: vi.fn().mockResolvedValue(undefined),
    loadWorldCustomTableDetail: vi.fn().mockResolvedValue(undefined),
    worldSimDashboard: {
      projectId: 'proj-sandbox',
      effectiveAutonomyMode: 'undercurrent_auto',
      isLegacySilentFallback: false,
      activeActorClocks: [],
      factionClocks: [],
      ripples: [],
      recentPatches: [],
      atlasOverlays: [],
      recentAuditLogs: [],
      promotionRecommendations: [],
      canRollbackLastTick: false,
      updatedAt: '2026-12-26T00:00:00Z',
    },
    worldSimDashboardProjectPath: 'C:/tmp/showcase',
    worldSimDashboardLoading: false,
  });
});

describe('WorldSandboxPage (Wave A1)', () => {
  it('renders 4 plain-language tabs and keeps readonly badge hidden on ordinary projects', () => {
    wrap(<WorldSandboxPage />);
    expect(screen.getByRole('tab', { name: '幕后动向' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: '人物信息差' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: '数值与规则表' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: '变化记录' })).toBeTruthy();
    expect(screen.queryByTestId('world-sandbox-readonly-badge')).toBeNull();
  });

  it('shows gentle readonly badge on 00000 showcase sandbox projects', () => {
    useAppStore.setState({
      currentProject: {
        projectId: '00000',
        name: '魔法少女米浴',
        path: 'C:/tmp/showcase',
        type: 'novel',
        isSandboxShowcase: true,
      },
    });
    wrap(<WorldSandboxPage />);
    expect(screen.getByTestId('world-sandbox-readonly-badge')).toBeTruthy();
  });

  it('parses all 6 shorthand primitives and rejects malformed syntax with line errors', () => {
    const ok = parseShorthandPreview(
      'hp:num(0..100)[点] 生命 | name:str 姓名 | alive:bool 存活 | realm:enum(炼气|筑基) 境界 | tags:list 词条 | exp:prog(lv->level;100,300) 经验',
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.columns).toHaveLength(6);

    const bad = parseShorthandPreview('__proto__:str 坏 | broken_col');
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.errors).toHaveLength(2);
    const cur = parseShorthandPreview('treasury:num>=0[万两] 财库');
    expect(cur.ok).toBe(true);
    if (cur.ok) expect(cur.columns[0]?.type).toBe('currency');
  });

  it('consumes Atlas reverse navigation target (tableId & subjectId+asOfStoryTime) and clears it', async () => {
    useAppStore.setState({
      atlasHostTarget: {
        requestId: 77,
        projectPath: 'C:/tmp/showcase',
        target: { host: 'worldState', tableId: 'tbl-garrison' },
      },
    });
    wrap(<WorldSandboxPage />);
    expect(useWorldStateStore.getState().worldActiveTab).toBe('tables');
    expect(useWorldStateStore.getState().selectedCustomTableId).toBe('tbl-garrison');
    expect(useAppStore.getState().atlasHostTarget).toBeNull();
  });

  it('switches to Tables tab, opens QuickShorthandTableDialog, and renders live column preview', async () => {
    wrap(<WorldSandboxPage />);
    fireEvent.click(
      screen.getByTestId('world-sandbox-page').querySelector('[data-world-sandbox-tab="tables"]')!,
    );
    expect(await screen.findByTestId('world-sandbox-tables')).toBeTruthy();

    fireEvent.click(screen.getByTestId('world-tables-quick-shorthand-btn'));
    expect(await screen.findByTestId('quick-shorthand-table-dialog')).toBeTruthy();
    expect(screen.getByRole('table')).toBeTruthy();
  });

  it('switches to History tab and displays master-detail snapshot with rewind slider', async () => {
    useWorldStateStore.setState((s) => ({
      worldView: { ...s.worldView, segment: 'subject', selectedSubjectId: 'char-rice' },
    }));
    wrap(<WorldSandboxPage />);
    fireEvent.click(
      screen.getByTestId('world-sandbox-page').querySelector('[data-world-sandbox-tab="state"]')!,
    );
    expect(await screen.findByTestId('world-sandbox-history')).toBeTruthy();
    expect(screen.getByText('当时状态')).toBeTruthy();
    expect(document.querySelector('[data-ws-rewind-slider="true"]')).toBeTruthy();
  });

  it('keeps add-row bar, commit toolbar, and compact table for non-readonly multi_row tables in Tab 3', async () => {
    useWorldStateStore.setState({
      worldActiveTab: 'tables',
      worldCustomTables: [
        {
          tableId: SAMPLE_MULTI_ROW_DEF.tableId,
          def: SAMPLE_MULTI_ROW_DEF,
          rowCount: 1,
          latestStoryTime: 3,
          updatedAt: '2026-12-26T00:00:00Z',
        },
      ],
      selectedCustomTableId: SAMPLE_MULTI_ROW_DEF.tableId,
      worldCustomTableDetailTableId: SAMPLE_MULTI_ROW_DEF.tableId,
      worldCustomTableDetailAsOfT: null,
      worldCustomTableDetail: {
        def: SAMPLE_MULTI_ROW_DEF,
        rows: [
          {
            rowKey: 'loc-belltower',
            values: {
              location_id: 'loc-belltower',
              node_name: '旧钟楼（停摆震中）',
              mist_reading: 0.34,
              sync_rate: 42,
              alert_level: '双层临界',
            },
          },
        ],
        recentDeltas: [],
      },
    });
    wrap(<WorldSandboxPage />);

    expect(await screen.findByTestId('world-sys-compact-table')).toBeTruthy();
    expect(screen.getByTestId('world-sys-row-loc-belltower')).toBeTruthy();
    expect(screen.getByTestId('world-sys-new-row-key')).toBeTruthy();
    expect(screen.getByTestId('world-sys-add-row-btn')).toBeTruthy();

    // Human-readable name column promoted to front, technical slug ID column folded
    const headers = [...document.querySelectorAll('.ws-compact-table thead th')].map(
      (th) => th.textContent?.trim() ?? '',
    );
    expect(headers[0]).toContain('结界地标');
    expect(headers.some((h) => h.includes('节点 ID'))).toBe(false);

    // Inline preview must never emit duplicated units (μRμR / %%)
    const fullHud = screen.getByTestId('world-hud-preview-full').textContent ?? '';
    expect(fullHud).toContain('0.34μR');
    expect(fullHud).toContain('42%');
    expect(fullHud).toContain('66%');
    expect(fullHud).not.toContain('μRμR');
    expect(fullHud).not.toContain('%%');

    // Commit button starts disabled, becomes enabled after adding a row
    const commitBtn = screen.getByTestId('world-sys-commit-btn') as HTMLButtonElement;
    expect(commitBtn.disabled).toBe(true);
    fireEvent.change(screen.getByTestId('world-sys-new-row-key'), {
      target: { value: 'loc-garden' },
    });
    fireEvent.click(screen.getByTestId('world-sys-add-row-btn'));
    expect(commitBtn.disabled).toBe(false);
    expect(screen.getByTestId('world-sys-dryrun-btn')).toBeTruthy();
  });

  it('prevents duplicate unit interpolation in full and dry-run inline previews', () => {
    const sanitized = sanitizeInlineDefUnits(SAMPLE_MULTI_ROW_DEF);
    const rendered = renderCustomTableInline(
      sanitized,
      [
        {
          rowKey: 'loc-belltower',
          values: {
            location_id: 'loc-belltower',
            node_name: '旧钟楼',
            mist_reading: 0.34,
            sync_rate: 42,
            stability_margin: 66,
            alert_level: '双层临界',
          },
        },
      ],
      undefined,
      'full',
    );
    expect(rendered).toContain('0.34μR');
    expect(rendered).toContain('42%');
    expect(rendered).toContain('66%');
    expect(rendered).not.toContain('μRμR');
    expect(rendered).not.toContain('%%');

    const deduped = dedupeRenderedInlineUnits(
      '旧钟楼：读数 0.34μRμR｜同步 42%%｜安全冗余 66%%｜双层临界',
      SAMPLE_MULTI_ROW_DEF,
    );
    expect(deduped).toBe('旧钟楼：读数 0.34μR｜同步 42%｜安全冗余 66%｜双层临界');
  });

  it('resolves epistemic fact titles across non-CJK locales via i18n keys and summary fallback', () => {
    const enMap: Record<string, string> = {
      'worldSandbox.epistemic.factTitles.rumor_belltower_13th_chime': '13th Belltower Chime Rumor',
    };
    const tEn = (key: string, fallback: string) => enMap[key] ?? fallback;
    expect(
      resolveEpistemicFactTitle(
        'rumor.belltower_13th_chime',
        'rumor.belltower_13th_chime',
        null,
        tEn,
      ),
    ).toBe('13th Belltower Chime Rumor');

    const summary = {
      projectId: 'p1',
      allowAdult: false,
      asOfStoryTime: 1,
      tierCounts: { ACTOR: 0, WITNESS: 0, INFERRED: 0, HEARSAY: 0, RUMOR_FALSE: 1 },
      entriesByTier: { ACTOR: [], WITNESS: [], INFERRED: [], HEARSAY: [], RUMOR_FALSE: [] },
      entries: [],
      conflictRumors: [
        {
          rumorId: 'r1',
          characterId: 'c1',
          characterName: 'Alice',
          factPath: 'secret.vault_code',
          knownTruthSummary: 'Vault opens at noon',
          rumorClaimSummary: 'Vault opens at midnight',
          claimedTier: 'RUMOR_FALSE',
          storyTime: 1,
        },
      ],
      outdatedNpcAwareness: [],
    } as WorldEpistemicSummaryResult;

    expect(resolveEpistemicFactTitle('secret.vault_code', 'secret.vault_code', summary, tEn)).toBe(
      'Vault opens at noon',
    );
  });
});
