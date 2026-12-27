import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyStyleSuiteToWritingRulesConfig,
  createDefaultWritingRulesConfig,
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
});
