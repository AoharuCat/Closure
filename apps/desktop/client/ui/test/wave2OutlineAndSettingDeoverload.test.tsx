import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fireEvent, render, screen } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import type { EpisodeOutline, ResolvedStoryUnit } from '@closure/shared-contracts';
import { describe, expect, it, vi } from 'vitest';
import type { StoryUnitSilentSignals } from '../src/features/editor/outlinePanelModel';
import { EpisodeTacticalPane } from '../src/features/outline/EpisodeTacticalPane';
import {
  OutlineUnitTacticalDisclosure,
  countUnitTacticalItems,
} from '../src/features/outline/OutlineUnitTacticalDisclosure';
import { CardFormJumpNav, type CardFormJumpSection } from '../src/features/setting/CardFormJumpNav';
import { MasqueradeIdentitySection } from '../src/features/setting/MasqueradeIdentitySection';

const UI_ROOT = resolve(__dirname, '..');

function t(key: string, vars?: Record<string, string | number>): string {
  if (!vars) return key;
  return `${key}:${JSON.stringify(vars)}`;
}

function makeUnit(overrides?: Partial<ResolvedStoryUnit>): ResolvedStoryUnit {
  return {
    id: 'u-1',
    title: '黑市夺丹',
    source: 'phase',
    phaseId: 'p-1',
    ...overrides,
  } as ResolvedStoryUnit;
}

function makeSignals(overrides?: Partial<StoryUnitSilentSignals>): StoryUnitSilentSignals {
  return {
    beats: { setup: true, escalate: true, climax: false, harvest: false },
    supplyTargets: [],
    obstacleSolutionStatus: 'none',
    hasRenewalHook: false,
    isFreeformOverride: false,
    hasTwistEpisode: false,
    ...overrides,
  };
}

describe('Wave 2 Slice W2-C: Outline & Setting De-overload', () => {
  it('countUnitTacticalItems sums signals, route, undercurrents, and visual candidate', () => {
    expect(
      countUnitTacticalItems({
        signals: makeSignals({
          supplyTargets: [{ id: 'u-2', label: '宗门暗试' }],
          obstacleSolutionStatus: 'paired',
          hasRenewalHook: true,
          isFreeformOverride: true,
        }),
        routeSummary: {
          stopRefs: ['loc-1'],
          stopLabels: ['青石镇'],
          hasExplicitTrajectory: true,
          spanText: '青石镇',
        },
        undercurrentCount: 2,
        hasVisualCandidate: true,
      }),
    ).toBe(8);

    expect(
      countUnitTacticalItems({
        signals: makeSignals(),
        routeSummary: {
          stopRefs: [],
          stopLabels: [],
          hasExplicitTrajectory: false,
          spanText: null,
        },
        undercurrentCount: 0,
        hasVisualCandidate: false,
      }),
    ).toBe(0);
  });

  it('OutlineUnitTacticalDisclosure keeps tactical panel closed by default and opens on demand', () => {
    const onOpenUnitInspector = vi.fn();
    const signals = makeSignals({
      obstacleSolutionStatus: 'missing_solution',
      hasRenewalHook: true,
    });
    const routeSummary = {
      stopRefs: ['loc-1'],
      stopLabels: ['黑市'],
      hasExplicitTrajectory: false,
      spanText: '黑市',
    };
    const { rerender } = render(
      <FluentProvider theme={webLightTheme}>
        <OutlineUnitTacticalDisclosure
          unit={makeUnit()}
          signals={signals}
          routeSummary={routeSummary}
          undercurrentStrip={<div data-testid="mock-undercurrent-strip" />}
          visualCandidate={null}
          open={false}
          panelId="panel-u-1"
          onOpenUnitInspector={onOpenUnitInspector}
          t={t}
        />
      </FluentProvider>,
    );

    expect(screen.queryByTestId('unit-tactical-panel-u-1')).toBeNull();
    expect(screen.queryByTestId('mock-undercurrent-strip')).toBeNull();

    rerender(
      <FluentProvider theme={webLightTheme}>
        <OutlineUnitTacticalDisclosure
          unit={makeUnit()}
          signals={signals}
          routeSummary={routeSummary}
          undercurrentStrip={<div data-testid="mock-undercurrent-strip" />}
          visualCandidate={null}
          open={true}
          panelId="panel-u-1"
          onOpenUnitInspector={onOpenUnitInspector}
          t={t}
        />
      </FluentProvider>,
    );

    expect(screen.getByTestId('unit-tactical-panel-u-1')).toBeTruthy();
    expect(screen.getByTestId('mock-undercurrent-strip')).toBeTruthy();
    expect(screen.getByTestId('unit-signal-renewal-u-1')).toBeTruthy();
    expect(screen.getByTestId('sandbox-unit-route-capsule-u-1')).toBeTruthy();

    fireEvent.click(screen.getByTestId('unit-signal-missing-solution-u-1'));
    expect(onOpenUnitInspector).toHaveBeenCalledTimes(1);
  });

  it('EpisodeTacticalPane renders multiline textarea for episode hook', () => {
    const episode: EpisodeOutline = {
      id: 'ep-1',
      index: 0,
      title: '第一章 雨夜入城',
      hook: '门缝里递出半枚染血玉符',
      status: 'planned',
    };
    const onUpdateEpisode = vi.fn();
    render(
      <FluentProvider theme={webLightTheme}>
        <EpisodeTacticalPane
          episode={episode}
          phaseEpisodes={[episode]}
          phaseUnits={[]}
          sceneGraph={null}
          open={true}
          locked={false}
          aiDisabled={true}
          onExited={vi.fn()}
          onClose={vi.fn()}
          onUpdateEpisode={onUpdateEpisode}
          onRemoveEpisode={vi.fn()}
          onDiscussEpisode={vi.fn()}
          onJumpStructureEpisode={vi.fn()}
          t={t}
        />
      </FluentProvider>,
    );

    const hookEl = screen.getByLabelText('outline.episodeHook');
    expect(hookEl.tagName).toBe('TEXTAREA');
    expect(hookEl.getAttribute('rows')).toBe('2');
    fireEvent.change(hookEl, { target: { value: '玉符背面浮现师门徽记' } });
    expect(onUpdateEpisode).toHaveBeenCalledWith('ep-1', { hook: '玉符背面浮现师门徽记' });
  });

  it('CardFormJumpNav flattens <=6 sections and moves overflow into Fluent Menu for >6 character sections', async () => {
    const onJump = vi.fn();
    const shortSections: CardFormJumpSection[] = [
      { key: 'summary', label: '摘要', collapsible: false },
      { key: 'basics', label: '基本信息', collapsible: true },
      { key: 'appearance', label: '外貌', collapsible: true },
    ];
    const { rerender } = render(
      <FluentProvider theme={webLightTheme}>
        <CardFormJumpNav cardType="location" sections={shortSections} onJump={onJump} t={t} />
      </FluentProvider>,
    );
    expect(screen.queryByTestId('card-form-jump-more')).toBeNull();
    expect(document.querySelectorAll('[data-card-form-jump]')).toHaveLength(3);

    const longSections: CardFormJumpSection[] = [
      { key: 'summary', label: '摘要', collapsible: false },
      { key: 'namingProfile', label: '命名档案', collapsible: false },
      { key: 'appearance', label: '外貌', collapsible: true },
      { key: 'basics', label: '基本信息', collapsible: true },
      { key: 'abilities', label: '能力', collapsible: true },
      { key: 'personality', label: '性格', collapsible: true },
      { key: 'relationships', label: '关系', collapsible: true },
      { key: 'secrets', label: '秘密', collapsible: true },
    ];
    rerender(
      <FluentProvider theme={webLightTheme}>
        <CardFormJumpNav cardType="character" sections={longSections} onJump={onJump} t={t} />
      </FluentProvider>,
    );

    const directButtons = Array.from(document.querySelectorAll('[data-card-form-jump]')).map((el) =>
      el.getAttribute('data-card-form-jump'),
    );
    expect(directButtons).toEqual([
      'summary',
      'basics',
      'namingProfile',
      'personality',
      'relationships',
    ]);

    const moreBtn = screen.getByTestId('card-form-jump-more');
    expect(moreBtn.textContent).toContain('settingPage.form.jumpMoreBtn');
    expect(moreBtn.textContent).toContain('"count":3');

    fireEvent.click(moreBtn);
    const overflowItem = await screen.findByRole('menuitem', {
      name: /settingPage\.form\.jumpTo.*秘密/,
    });
    fireEvent.click(overflowItem);
    expect(onJump).toHaveBeenCalledWith(expect.objectContaining({ key: 'secrets' }));
  });

  it('MasqueradeIdentitySection renders FluentIcon SVGs instead of raw check/plus glyphs', () => {
    render(
      <FluentProvider theme={webLightTheme}>
        <MasqueradeIdentitySection
          items={[
            {
              personaId: 'p-1',
              alias: '玄鸦',
              layer: 'cover',
              status: 'active',
              knownByCharacterIds: ['c-known', 'c-orphan'],
              isolationAnchors: [],
            },
          ]}
          currentCardId="c-main"
          otherCharacterCards={[
            { id: 'c-known', name: '沈霜' },
            { id: 'c-unknown', name: '陆尘' },
          ]}
          onChange={vi.fn()}
          t={t}
        />
      </FluentProvider>,
    );

    const marks = Array.from(document.querySelectorAll('.card-form-knownby-mark'));
    expect(marks).toHaveLength(3);
    for (const mark of marks) {
      expect(mark.querySelector('svg[data-fui-icon]')).toBeTruthy();
      expect(mark.textContent).not.toContain('✓');
      expect(mark.textContent).not.toContain('+');
    }
  });

  it('keeps outline.css and formCardForm.css aligned with Wave 2 visual contracts and FluentIcon dove replacements', () => {
    const outlineCss = readFileSync(
      resolve(UI_ROOT, 'src/shared/styles/editor/outline.css'),
      'utf8',
    );
    expect(outlineCss).toMatch(
      /\.outline-signal-pill\s*\{[^}]*border-radius:\s*var\(--radius-2xs\)/s,
    );
    expect(outlineCss).toMatch(
      /\.outline-sandbox-beat-pill\s*\{[^}]*border-radius:\s*var\(--radius-2xs\)/s,
    );
    expect(outlineCss).toMatch(/\.outline-ep-id\s*\{[^}]*min-width:\s*28px/s);
    expect(outlineCss).toMatch(
      /\.outline-sandbox-ep-input--title\s*\{[^}]*clamp\(150px,\s*24%,\s*210px\)/s,
    );

    const cardCss = readFileSync(resolve(UI_ROOT, 'src/features/setting/formCardForm.css'), 'utf8');
    expect(cardCss).toMatch(/\.card-form-jump\s*\{[^}]*flex-wrap:\s*wrap/s);
    expect(cardCss).toMatch(/\.card-form-jump\s*\{[^}]*mask-image:\s*none/s);
    expect(cardCss).toMatch(/\.card-form-jump-menu-list\s*\{[^}]*max-height:\s*360px/s);

    const worldSimSrc = readFileSync(
      resolve(UI_ROOT, 'src/features/world-state/WorldUndercurrentView.tsx'),
      'utf8',
    );
    expect(worldSimSrc).not.toContain('Extended_Pictographic');
    expect(worldSimSrc).toContain('icon={<FluentIcon name="history" />}');

    const spatialSrc = readFileSync(
      resolve(UI_ROOT, 'src/features/structure/SpatialOverridePopover.tsx'),
      'utf8',
    );
    expect(spatialSrc).toContain('name="sparkle"');

    const validationSrc = readFileSync(
      resolve(UI_ROOT, 'src/features/structure/ValidationOverlay.tsx'),
      'utf8',
    );
    expect(validationSrc).toContain('name="sparkle"');
    expect(validationSrc).toContain('name="history"');
  });
});
