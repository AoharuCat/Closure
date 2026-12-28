// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { MacroDepictionDriftStrip } from '../src/features/macro-review/MacroDepictionDriftStrip';
import { MacroReviewActionBar } from '../src/features/macro-review/MacroReviewActionBar';
import { parseMacroAutoFactForDisplay } from '../src/features/macro-review/macroAutoFactParser';
import enCocreationRaw from '../src/shared/i18n/en-US/cocreation.yaml?raw';
import { _seedI18nMessagesForTest, translate } from '../src/shared/i18n/useI18n';
import zhCocreationRaw from '../src/shared/i18n/zh-CN/cocreation.yaml?raw';
import { useAppStore } from '../src/shared/store/appStore';
import { loadYamlDocument } from '../src/shared/utils/yaml';

const tZh = (key: string, params?: Record<string, string | number>) =>
  translate('zh-CN', key, params);
const tEn = (key: string, params?: Record<string, string | number>) =>
  translate('en-US', key, params);

beforeAll(() => {
  _seedI18nMessagesForTest('zh-CN', loadYamlDocument(zhCocreationRaw) as Record<string, unknown>);
  _seedI18nMessagesForTest('en-US', loadYamlDocument(enCocreationRaw) as Record<string, unknown>);
});

afterEach(() => {
  cleanup();
  delete (window as unknown as { closureDesktop?: unknown }).closureDesktop;
  useAppStore.setState({ resolvedLocale: 'zh-CN' });
});

describe('parseMacroAutoFactForDisplay', () => {
  it('人话化 growth_turning_point/growth_arc 并清理裸 vol-1 / vol-9 卷标识', () => {
    const parsedWithTitle = parseMacroAutoFactForDisplay(
      {
        code: 'volume_retrospective_handoff',
        summary: [
          '[volume_retrospective_handoff volume="vol-1" index=1 chapters=1-8]',
          '[volume_character_growth]',
          '- 林澄「growth_turning_point」变化：决定守住码头',
          '- 沈澜「growth_arc」变化：从怀疑转为信任',
          '[/volume_retrospective_handoff]',
        ].join('\n'),
      },
      tZh,
      { 'vol-1': '第一卷' },
    );

    expect(parsedWithTitle.header).toBe('第 1 卷「第一卷」（第 1-8 章）交接摘要');
    const items = parsedWithTitle.sections.flatMap((s) => s.items).join('\n');
    expect(items).toContain('「成长转折」变化');
    expect(items).toContain('「成长弧线」变化');
    expect(items).not.toContain('growth_turning_point');
    expect(items).not.toContain('growth_arc');

    const parsedNoTitle = parseMacroAutoFactForDisplay(
      {
        code: 'volume_retrospective_handoff',
        summary: '[volume_retrospective_handoff volume="vol-9" index=9 chapters=81-90]',
      },
      tZh,
      { 'vol-1': '第一卷' },
    );
    expect(parsedNoTitle.header).toBe('第 9 卷（第 81-90 章）交接摘要');
    expect(parsedNoTitle.header).not.toContain('vol-9');
  });

  it('volume="" / "第 1 卷" / "vol_1" 绝不渲染叠词或英文下泄漏中文卷名，并优先采用大纲自定义卷名', () => {
    const genericPhaseMap = { 'vol-1': '第 1 卷', vol_1: 'vol_1' };
    const samples = [
      '[volume_retrospective_handoff volume="" index=1 chapters=1-8]',
      '[volume_retrospective_handoff volume="第 1 卷" index=1 chapters=1-8]',
      '[volume_retrospective_handoff volume="vol_1" index=1 chapters=1-8]',
      '[volume_retrospective_handoff volume="volume_1" index=1 chapters=1-8]',
    ];

    for (const summary of samples) {
      const zh = parseMacroAutoFactForDisplay(
        { code: 'volume_retrospective_handoff', summary },
        tZh,
        genericPhaseMap,
      );
      expect(zh.header).toBe('第 1 卷（第 1-8 章）交接摘要');
      expect(zh.header).not.toContain('第 1 卷「第 1 卷」');
      expect(zh.header).not.toMatch(/vol(?:ume)?[-_]\d/i);

      const en = parseMacroAutoFactForDisplay(
        { code: 'volume_retrospective_handoff', summary },
        tEn,
        genericPhaseMap,
      );
      expect(en.header).toBe('Volume 1 (Ch. 1-8) handoff summary');
      expect(en.header).not.toContain('第 1 卷');
      expect(en.header).not.toMatch(/vol(?:ume)?[-_]\d/i);

      const withCustom = parseMacroAutoFactForDisplay(
        { code: 'volume_retrospective_handoff', summary },
        tZh,
        { 'vol-1': '雾港初章' },
      );
      expect(withCustom.header).toBe('第 1 卷「雾港初章」（第 1-8 章）交接摘要');
    }

    const enGrowth = parseMacroAutoFactForDisplay(
      {
        code: 'volume_retrospective_handoff',
        summary: [
          '[volume_retrospective_handoff volume="第 1 卷" index=1 chapters=1-8]',
          '[volume_character_growth]',
          '- 林澄「成长转折」变化：守住码头',
          '- 沈澜「成长弧线」变化：转为信任',
          '[/volume_retrospective_handoff]',
        ].join('\n'),
      },
      tEn,
      genericPhaseMap,
    );
    const enItems = enGrowth.sections.flatMap((s) => s.items).join('\n');
    expect(enItems).toContain('Growth turning point');
    expect(enItems).toContain('Growth arc');
  });

  it('带卷序前缀的自定义卷标题不重复包裹第 1 卷，且下拉历史项本地化显示章范围与卷名', () => {
    const parsed = parseMacroAutoFactForDisplay(
      {
        code: 'volume_retrospective_handoff',
        summary: '[volume_retrospective_handoff volume="vol-1" index=1 chapters=1-4]',
      },
      tZh,
      { 'vol-1': '第一卷：湿砖冬雨与十四天红线' },
    );
    expect(parsed.header).toBe('第一卷：湿砖冬雨与十四天红线（第 1-4 章）交接摘要');

    render(
      <MacroReviewActionBar
        items={[
          {
            reviewId: 'r1',
            scopeLevel: 'volume',
            targetId: 'vol-1',
            milestoneIncluded: false,
            startChapterOrder: 1,
            endChapterOrder: 4,
          } as never,
          {
            reviewId: 'r2',
            scopeLevel: 'volume',
            targetId: 'vol-2',
            milestoneIncluded: false,
            startChapterOrder: 5,
            endChapterOrder: 8,
          } as never,
        ]}
        selectedReviewId="r1"
        phaseTitlesById={{ 'vol-1': '第一卷：湿砖冬雨与十四天红线' }}
        activeStale={false}
        runningPulse={false}
        runningLayer2={false}
        cancelling={false}
        readOnly={false}
        onSelectReview={vi.fn()}
        onRunUnit={vi.fn()}
        onRunVolume={vi.fn()}
        onRunMilestone={vi.fn()}
        onCancelLayer2={vi.fn()}
        t={tZh}
      />,
    );
    const select = screen.getByTestId('macro-history-select');
    expect(select.textContent).toContain('第一卷：湿砖冬雨与十四天红线');
    expect(select.textContent).toContain('第 1–4 章');
    expect(select.textContent).toContain('第 2 卷');
    expect(select.textContent).not.toContain('Ch.');
    expect(select.textContent).not.toContain('vol-2');
  });
});

describe('MacroDepictionDriftStrip', () => {
  it('no_baseline 状态使用 informative 高对比度徽章而非 subtle 白底白字', async () => {
    (window as unknown as { closureDesktop: { world: Record<string, unknown> } }).closureDesktop = {
      world: {
        listDepictionExposure: vi.fn(async () => ({ cooledDownCount: 2 })),
        getDriftLedger: vi.fn(async () => ({ status: 'no_baseline', warnings: [] })),
      },
    };

    const { container } = render(<MacroDepictionDriftStrip projectPath="/projects/demo-book" />);
    await waitFor(() => expect(screen.getByTestId('macro-exposure-drift-strip')).toBeTruthy());
    const badge = container.querySelector('.fui-Badge');
    expect(badge).not.toBeNull();
    expect(badge?.textContent).toContain('尚未建立文风基准');
    expect(badge?.className).not.toContain('subtle');
  });
});
