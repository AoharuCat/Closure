import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import type {
  EpistemicAcquisitionTier,
  WorldEpistemicSummaryResult,
  WorldPatch,
} from '@closure/shared-contracts';
import {
  EpistemicTierBadge,
  WorldEpistemicBanner,
  WorldEpistemicTierStrip,
  findEpistemicEntryForPatch,
} from '../src/features/world-state/WorldEpistemicOverlay';
import { WorldSandboxPage } from '../src/features/world-state/WorldSandboxPage';
import { SocietyEcologySection } from '../src/features/overview/SocietyEcologySection';
import { SettingGateBadge } from '../src/features/setting/SettingGateBadge';
import { useAppStore } from '../src/shared/store/appStore';
import { useWorldStateStore } from '../src/shared/store/worldStateStore';

afterEach(() => {
  cleanup();
});

const t = (key: string, vars?: Record<string, string | number>) =>
  vars ? `${key}:${JSON.stringify(vars)}` : key;

const tOr = (_key: string, fallback: string, vars?: Record<string, string | number>) =>
  fallback.replace(/\{(\w+)\}/g, (_, k) => String(vars?.[k] ?? `{${k}}`));

function wrapFluent(ui: React.ReactElement) {
  return render(<FluentProvider theme={webLightTheme}>{ui}</FluentProvider>);
}

const sampleSummary: WorldEpistemicSummaryResult = {
  projectId: 'proj-1',
  allowAdult: false,
  asOfStoryTime: 10,
  tierCounts: {
    ACTOR: 1,
    WITNESS: 1,
    INFERRED: 1,
    HEARSAY: 1,
    RUMOR_FALSE: 1,
  },
  entriesByTier: {
    ACTOR: [
      {
        characterId: 'char-a',
        characterName: '林风',
        factPath: '/knows/secret_key',
        factKey: 'secret_key',
        valuePreview: '亲手取走铜钥',
        beliefStatus: 'believes_true',
        acquisitionTier: 'ACTOR',
        conflictRumorCount: 0,
      },
    ],
    WITNESS: [
      {
        characterId: 'char-b',
        characterName: '苏云',
        factPath: '/knows/duel',
        factKey: 'duel',
        valuePreview: '在演武场目睹交锋',
        beliefStatus: 'believes_true',
        acquisitionTier: 'WITNESS',
        conflictRumorCount: 0,
      },
    ],
    INFERRED: [
      {
        characterId: 'char-c',
        characterName: '周衡',
        factPath: '/suspects/traitor',
        factKey: 'traitor',
        valuePreview: '推测内奸在北堂',
        beliefStatus: 'suspects',
        acquisitionTier: 'INFERRED',
        conflictRumorCount: 0,
      },
    ],
    HEARSAY: [
      {
        characterId: 'char-d',
        characterName: '陈墨',
        factPath: '/believes/tax',
        factKey: 'tax',
        valuePreview: '听说税银加倍',
        beliefStatus: 'believes_true',
        acquisitionTier: 'HEARSAY',
        conflictRumorCount: 1,
      },
    ],
    RUMOR_FALSE: [
      {
        characterId: 'char-e',
        characterName: '阿七',
        factPath: '/misunderstands/master_dead',
        factKey: 'master_dead',
        valuePreview: '误传掌门已陨落',
        beliefStatus: 'believes_false',
        acquisitionTier: 'RUMOR_FALSE',
        conflictRumorCount: 1,
      },
    ],
  },
  entries: [],
  conflictRumors: [
    {
      rumorId: 'rumor-1',
      characterId: 'char-e',
      characterName: '阿七',
      factPath: '/knows/master_status',
      knownTruthSummary: '掌门闭关未死',
      rumorClaimSummary: '掌门昨夜遇刺身亡',
      claimedTier: 'RUMOR_FALSE',
      storyTime: 10,
    },
  ],
  outdatedNpcAwareness: [
    {
      characterId: 'char-d',
      characterName: '陈墨',
      subjectKey: 'sect_treasury',
      predicate: '守卫位置',
      staleFactId: 'fact-old',
      staleBeliefValue: '西库外围',
      currentFactId: 'fact-new',
      currentWorldValue: '已移至内殿',
      chainDepth: 1,
      sourceKind: 'temporal_ledger',
    },
  ],
};
(sampleSummary as { entries: WorldEpistemicSummaryResult['entries'] }).entries = Object.values(
  sampleSummary.entriesByTier,
).flat();

describe('WorldEpistemicOverlay (3C)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('maps all 5 epistemic tiers to natural Chinese labels without raw enum text', () => {
    const expected: Array<[EpistemicAcquisitionTier, string]> = [
      ['ACTOR', '亲历'],
      ['WITNESS', '目击'],
      ['INFERRED', '推断'],
      ['HEARSAY', '传闻'],
      ['RUMOR_FALSE', '失真谣言'],
    ];

    for (const [tier, label] of expected) {
      const { unmount } = wrapFluent(<EpistemicTierBadge tier={tier} tOr={tOr} />);
      const badge = screen.getByText(label);
      expect(badge).toBeTruthy();
      expect(badge.textContent).not.toContain(tier);
      unmount();
    }
  });

  it('hides banner when there are no conflict rumors or outdated awareness', () => {
    const empty: WorldEpistemicSummaryResult = {
      ...sampleSummary,
      conflictRumors: [],
      outdatedNpcAwareness: [],
    };
    const { container } = wrapFluent(
      <WorldEpistemicBanner summary={empty} resolveSubjectName={() => undefined} t={t} tOr={tOr} />,
    );
    expect(container.querySelector('[data-world-epistemic-banner]')).toBeNull();
  });

  it('shows collapsible conflict & outdated awareness banner and jumps to character', () => {
    const onJump = vi.fn();
    wrapFluent(
      <WorldEpistemicBanner
        summary={sampleSummary}
        onJumpSubject={onJump}
        resolveSubjectName={() => undefined}
        t={t}
        tOr={tOr}
      />,
    );

    expect(screen.getByText('谣言冲突 1 · 过期认知 1')).toBeTruthy();
    const toggle = screen.getByText('展开明细');
    fireEvent.click(toggle);

    expect(screen.getByText(/掌门闭关未死/)).toBeTruthy();
    expect(screen.getByText(/掌门昨夜遇刺身亡/)).toBeTruthy();
    expect(screen.getByText(/西库外围/)).toBeTruthy();
    expect(screen.getByText(/已移至内殿/)).toBeTruthy();

    fireEvent.click(screen.getByText('阿七'));
    expect(onJump).toHaveBeenCalledWith('char-e');
  });

  it('filters entries in WorldEpistemicTierStrip and matches patch tiers', () => {
    const onJump = vi.fn();
    wrapFluent(
      <WorldEpistemicTierStrip summary={sampleSummary} onJumpSubject={onJump} tOr={tOr} />,
    );

    fireEvent.click(screen.getByRole('button', { name: /传闻/ }));
    expect(screen.getByText(/听说税银加倍/)).toBeTruthy();

    const matchedPatch: WorldPatch = {
      id: 'p1',
      sliceId: 's1',
      subjectId: 'char-a',
      axis: 'cognitive',
      path: '/knows/secret_key',
      op: 'replace',
      value: true,
      summary: '取走铜钥',
      storyTime: 10,
      source: 'derived',
    };
    expect(findEpistemicEntryForPatch(sampleSummary, matchedPatch)?.acquisitionTier).toBe('ACTOR');

    const fallbackPatch: WorldPatch = {
      ...matchedPatch,
      subjectId: 'char-x',
      path: '/knows/other',
      epistemicMeta: { acquisitionTier: 'INFERRED' },
    };
    expect(findEpistemicEntryForPatch(null, fallbackPatch)?.acquisitionTier).toBe('INFERRED');
  });

  it('keeps strictly 4 top-level mode tabs in WorldSandboxPage', async () => {
    useAppStore.setState({
      currentProject: {
        projectId: 'proj-1',
        name: '测试作品',
        path: 'C:/tmp/proj-1',
      } as never,
      resolvedLocale: 'zh-CN',
    });
    useWorldStateStore.setState({
      worldActiveTab: 'state',
    });
    const { container } = wrapFluent(<WorldSandboxPage />);
    await waitFor(() => {
      const modeTabs = container.querySelectorAll('[data-world-sandbox-tab]');
      expect(modeTabs.length).toBe(4);
    });
  });
});

describe('SocietyEcologySection (T2)', () => {
  it('starts collapsed, renders summary pills, expands and saves edits', () => {
    const onUpdate = vi.fn();
    wrapFluent(
      <SocietyEcologySection
        societyEcology={{
          power_regime: '宗门割据',
          social_hierarchy: '核心长老\n内门弟子',
          functional_professions: ['炼丹师'],
          resource_currencies: ['下品灵石'],
        }}
        projectPath="C:/tmp/book-a"
        isReadOnly={false}
        resolvedLocale="zh-CN"
        onUpdateSocietyEcology={onUpdate}
      />,
    );

    expect(screen.getByTestId('overview-society-regime-badge').textContent).toBe('宗门割据');
    const toggle = screen.getByTestId('overview-society-ecology-toggle-btn');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');

    const regimeInput = screen.getByTestId('overview-society-power-regime-input');
    fireEvent.change(regimeInput, { target: { value: '中央集权帝国' } });
    fireEvent.blur(regimeInput);
    expect(onUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ power_regime: '中央集权帝国' }),
    );

    const profInput = screen.getByTestId('overview-society-professions-input');
    fireEvent.change(profInput, { target: { value: '阵法师' } });
    fireEvent.click(screen.getByTestId('overview-society-professions-add-btn'));
    expect(onUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ functional_professions: ['炼丹师', '阵法师'] }),
    );
  });

  it('preserves unsaved power_regime draft when clicking list add or collapse without prior blur', () => {
    const onUpdate = vi.fn();
    wrapFluent(
      <SocietyEcologySection
        societyEcology={{
          power_regime: '宗门割据',
          social_hierarchy: ['长老'],
        }}
        projectPath="C:/tmp/book-race"
        isReadOnly={false}
        resolvedLocale="zh-CN"
        onUpdateSocietyEcology={onUpdate}
      />,
    );

    fireEvent.click(screen.getByTestId('overview-society-ecology-toggle-btn'));
    const regimeInput = screen.getByTestId('overview-society-power-regime-input');
    fireEvent.change(regimeInput, { target: { value: '联邦议会制' } });
    // Simulate blur firing right before click in the same render closure before parent prop updates
    fireEvent.blur(regimeInput);
    const hierarchyInput = screen.getByTestId('overview-society-hierarchy-input');
    fireEvent.change(hierarchyInput, { target: { value: '内门弟子' } });
    fireEvent.click(screen.getByTestId('overview-society-hierarchy-add-btn'));

    expect(onUpdate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        power_regime: '联邦议会制',
        social_hierarchy: ['长老', '内门弟子'],
      }),
    );

    // Direct draft edit then collapse without blur should still flush power_regime
    fireEvent.change(regimeInput, { target: { value: '星际城邦同盟' } });
    fireEvent.click(screen.getByTestId('overview-society-ecology-toggle-btn'));
    expect(onUpdate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        power_regime: '星际城邦同盟',
      }),
    );
  });

  it('hides inputs and add buttons in read-only sandbox mode', () => {
    wrapFluent(
      <SocietyEcologySection
        societyEcology={{ power_regime: '城邦议会' }}
        projectPath="C:/tmp/book-ro"
        isReadOnly
        resolvedLocale="zh-CN"
        onUpdateSocietyEcology={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTestId('overview-society-ecology-toggle-btn'));
    expect(screen.queryByTestId('overview-society-power-regime-input')).toBeNull();
    expect(screen.queryByTestId('overview-society-currencies-add-btn')).toBeNull();
    expect(screen.getByText('城邦议会')).toBeTruthy();
  });
});

describe('SettingGateBadge (T2)', () => {
  it('renders nothing when setting card has no activation condition or gates', () => {
    const { container } = wrapFluent(<SettingGateBadge target={{}} tOr={tOr} />);
    expect(container.querySelector('[data-setting-card-gate-badge]')).toBeNull();
  });

  it('renders 1-line plain-language summary badge and compact count variant', () => {
    const target = {
      activationCondition: 'realm >= 3 && exists(token)',
      activationGates: [
        {
          id: 'g1',
          when: 'city == "north"',
          effect: 'suppress' as const,
          label: '北方封印期间屏蔽',
          defaultTableId: 'factions',
          defaultRowKey: 'north_gate',
        },
      ],
    };

    const { container, rerender } = wrapFluent(
      <SettingGateBadge target={target} variant="line" tOr={tOr} />,
    );
    const lineBadge = container.querySelector('[data-setting-card-gates-count="2"]');
    expect(lineBadge).not.toBeNull();
    expect(lineBadge?.textContent).toContain('启用:');
    expect(lineBadge?.textContent).toContain('屏蔽: 北方封印期间屏蔽');
    expect(lineBadge?.textContent).toContain('factions.north_gate');

    rerender(
      <FluentProvider theme={webLightTheme}>
        <SettingGateBadge target={target} variant="compact" tOr={tOr} />
      </FluentProvider>,
    );
    expect(screen.getByText('2条条件')).toBeTruthy();
  });

  it('passes localized operator labels so non-Chinese locales contain no hardcoded Chinese operators', () => {
    const enDict: Record<string, string> = {
      'settingPage.gateBadge.activatePrefix': 'Enable',
      'settingPage.gateBadge.suppressPrefix': 'Hide',
      'settingPage.gateBadge.linePrefix': 'Active when',
      'settingPage.gateBadge.compactLabel': '{count} rule(s)',
      'settingPage.gateBadge.tooltipTitle': 'Active conditions ({count})',
      'settingPage.gateBadge.op.and': 'and',
      'settingPage.gateBadge.op.or': 'or',
      'settingPage.gateBadge.op.not': 'not',
      'settingPage.gateBadge.op.exists': 'exists',
      'settingPage.gateBadge.op.contains': 'contains',
      'settingPage.gateBadge.op.length': 'length',
    };
    const tEn = (key: string, fallback: string, vars?: Record<string, string | number>) =>
      (enDict[key] ?? fallback).replace(/\{(\w+)\}/g, (_, k) => String(vars?.[k] ?? `{${k}}`));

    const { container } = wrapFluent(
      <SettingGateBadge
        target={{ activationCondition: 'exists(token) && !sealed' }}
        variant="line"
        tOr={tEn}
      />,
    );
    const text = container.textContent ?? '';
    expect(text).toContain('token exists');
    expect(text).toContain(' and ');
    expect(text).toContain('not sealed');
    expect(text).not.toMatch(/[且或非存在包含长度]/);
  });
});
