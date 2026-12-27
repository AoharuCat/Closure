import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyStyleSuiteToWritingRulesConfig,
  createDefaultWritingRulesConfig,
  writingRulesConfigSchema,
} from '@closure/shared-contracts';
import { FiveStageStyleSection } from '../src/features/writing-rules/FiveStageStyleSection';

const t = (key: string, vars?: Record<string, string | number>) =>
  vars ? `${key}:${Object.values(vars).join(',')}` : key;

afterEach(() => {
  cleanup();
});

describe('EFF-05 · Empty five-stage style warning & active baseStylePack visibility', () => {
  it('shows warning with active baseStylePack before locking when fiveStageStyle is empty', () => {
    const cfg = createDefaultWritingRulesConfig({
      styleConfirmed: false,
      fiveStageStyle: {},
    });
    cfg.cameraDiscipline.contextualSubPacks.baseStylePack = 'web_momentum';

    render(
      <FiveStageStyleSection
        config={cfg}
        styleEstablished={false}
        onChange={vi.fn()}
        presets={[]}
        onSavePreset={vi.fn()}
        onApplyPreset={vi.fn()}
        onDeletePreset={vi.fn()}
        locale="zh-CN"
        t={t}
      />,
    );

    const banner = screen.getByTestId('empty-five-stage-warning');
    expect(banner.getAttribute('data-base-style-pack')).toBe('web_momentum');
    expect(banner.getAttribute('data-style-confirmed')).toBe('false');
    expect(banner.textContent).toContain('writingRulesStudio.fiveStage.emptyBeforeLockWarning');
    expect(banner.textContent).toContain('writingRulesStudio.camera.d7BasePacks.web_momentum');
  });

  it('shows locked warning and reflects cold_sketch baseStylePack when styleConfirmed is true with 0 cards', () => {
    const cfg = createDefaultWritingRulesConfig({
      styleConfirmed: true,
      fiveStageStyle: {},
    });
    cfg.cameraDiscipline.contextualSubPacks.baseStylePack = 'cold_sketch';

    render(
      <FiveStageStyleSection
        config={cfg}
        styleEstablished
        onChange={vi.fn()}
        presets={[]}
        onSavePreset={vi.fn()}
        onApplyPreset={vi.fn()}
        onDeletePreset={vi.fn()}
        locale="zh-CN"
        t={t}
      />,
    );

    const banner = screen.getByTestId('empty-five-stage-warning');
    expect(banner.getAttribute('data-base-style-pack')).toBe('cold_sketch');
    expect(banner.getAttribute('data-style-confirmed')).toBe('true');
    expect(banner.textContent).toContain('writingRulesStudio.fiveStage.emptyLockedWarning');
    expect(banner.textContent).toContain('writingRulesStudio.camera.d7BasePacks.cold_sketch');
  });

  it('hides the empty warning once a five-stage style suite is filled', () => {
    const cfg = applyStyleSuiteToWritingRulesConfig(
      createDefaultWritingRulesConfig(),
      'suite-04-hardboiled-noir-suspense',
    );

    render(
      <FiveStageStyleSection
        config={cfg}
        styleEstablished
        onChange={vi.fn()}
        presets={[]}
        onSavePreset={vi.fn()}
        onApplyPreset={vi.fn()}
        onDeletePreset={vi.fn()}
        locale="zh-CN"
        t={t}
      />,
    );

    expect(screen.queryByTestId('empty-five-stage-warning')).toBeNull();
  });

  it('hides the empty warning when Decon exemplars mute abstract style rules', () => {
    const cfg = createDefaultWritingRulesConfig({
      styleConfirmed: true,
      fiveStageStyle: {},
    });

    render(
      <FiveStageStyleSection
        config={cfg}
        styleEstablished
        abstractStyleMuted
        onChange={vi.fn()}
        presets={[]}
        onSavePreset={vi.fn()}
        onApplyPreset={vi.fn()}
        onDeletePreset={vi.fn()}
        locale="zh-CN"
        t={t}
      />,
    );

    expect(screen.queryByTestId('empty-five-stage-warning')).toBeNull();
  });

  it('does not populate urban-finance preset inputs when fiveStageStyle is empty on disk, and only initializes the clicked slot', () => {
    const cfg = createDefaultWritingRulesConfig({
      styleConfirmed: true,
      fiveStageStyle: {},
    });
    const onChange = vi.fn();

    render(
      <FiveStageStyleSection
        config={cfg}
        styleEstablished
        onChange={onChange}
        presets={[]}
        onSavePreset={vi.fn()}
        onApplyPreset={vi.fn()}
        onDeletePreset={vi.fn()}
        locale="zh-CN"
        t={t}
      />,
    );

    const openingCard = document.querySelector('[data-stage-slot="opening"]');
    expect(openingCard?.getAttribute('data-stage-unset')).toBe('true');
    expect(screen.queryByTestId('directive-opening-0')).toBeNull();
    expect(screen.queryByTestId('antipattern-opening-0')).toBeNull();
    expect(screen.getByTestId('stage-unset-badge-opening')).toBeTruthy();
    expect(screen.getByTestId('writing-style-status-badge').textContent).toBe(
      'writingRulesStudio.fiveStage.unsetSlotBadge',
    );
    expect((screen.getByTestId('swap-slot-opening') as HTMLSelectElement).value).toBe('__unset__');

    // Adding a directive on one empty slot must NOT backfill the other 4 slots with BUILT_IN_STYLE_SUITES[0].
    fireEvent.click(screen.getByTestId('add-directive-empty-opening'));
    expect(onChange).toHaveBeenCalledTimes(1);
    const nextCfg = onChange.mock.calls[0][0];
    expect(nextCfg.fiveStageStyle.opening?.actionDirectives).toEqual([
      'writingRulesStudio.fiveStage.defaultNewDirective',
    ]);
    expect(nextCfg.fiveStageStyle.chapterTitle).toBeUndefined();
    expect(nextCfg.fiveStageStyle.proseNarrative).toBeUndefined();
    expect(nextCfg.fiveStageStyle.arcTree).toBeUndefined();
    expect(nextCfg.fiveStageStyle.polishRevision).toBeUndefined();

    // Adding an anti-pattern on an empty slot must produce a schema-valid card (actionDirectives.min(1)).
    fireEvent.click(screen.getByTestId('add-antipattern-empty-opening'));
    expect(onChange).toHaveBeenCalledTimes(2);
    const antiCfg = onChange.mock.calls[1][0];
    expect(writingRulesConfigSchema.safeParse(antiCfg).success).toBe(true);
    expect(antiCfg.fiveStageStyle.opening?.antiPatterns).toEqual([
      'writingRulesStudio.fiveStage.defaultNewAntiPattern',
    ]);
    expect(antiCfg.fiveStageStyle.opening?.actionDirectives).toEqual([
      'writingRulesStudio.fiveStage.defaultNewDirective',
    ]);
    expect(antiCfg.fiveStageStyle.chapterTitle).toBeUndefined();
    expect(antiCfg.fiveStageStyle.proseNarrative).toBeUndefined();
    expect(antiCfg.fiveStageStyle.arcTree).toBeUndefined();
    expect(antiCfg.fiveStageStyle.polishRevision).toBeUndefined();
  });

  it('keeps fiveStageStyle empty when clicking Customize Stages Directly on an unestablished book', () => {
    const cfg = createDefaultWritingRulesConfig({
      styleConfirmed: false,
      fiveStageStyle: {},
    });
    const onChange = vi.fn();

    render(
      <FiveStageStyleSection
        config={cfg}
        styleEstablished={false}
        onChange={onChange}
        presets={[]}
        onSavePreset={vi.fn()}
        onApplyPreset={vi.fn()}
        onDeletePreset={vi.fn()}
        locale="zh-CN"
        t={t}
      />,
    );

    fireEvent.click(screen.getByTestId('unestablished-start-custom-btn'));
    expect(onChange).toHaveBeenCalledTimes(1);
    const nextCfg = onChange.mock.calls[0][0];
    expect(nextCfg.styleConfirmed).toBe(true);
    expect(nextCfg.fiveStageStyle).toEqual({});
  });

  it('switches cameraDiscipline.contextualSubPacks.baseStylePack directly from the empty warning banner', () => {
    const cfg = createDefaultWritingRulesConfig({
      styleConfirmed: true,
      fiveStageStyle: {},
    });
    cfg.cameraDiscipline.contextualSubPacks.baseStylePack = 'web_momentum';
    const onChange = vi.fn();

    render(
      <FiveStageStyleSection
        config={cfg}
        styleEstablished
        onChange={onChange}
        presets={[]}
        onSavePreset={vi.fn()}
        onApplyPreset={vi.fn()}
        onDeletePreset={vi.fn()}
        locale="zh-CN"
        t={t}
      />,
    );

    const quickSelect = screen.getByTestId('empty-warning-base-pack-select') as HTMLSelectElement;
    expect(quickSelect.value).toBe('web_momentum');
    fireEvent.change(quickSelect, { target: { value: 'cold_sketch' } });

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0].cameraDiscipline.contextualSubPacks.baseStylePack).toBe(
      'cold_sketch',
    );
  });
});
