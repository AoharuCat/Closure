import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssetCard, CharacterAssetCard } from '@closure/shared-contracts';
import { CardForm } from '../src/features/setting/CardForm';
import {
  CharacterIdleActionsSubblock,
  coerceCharacterIdleActions,
  countIdleActionFields,
  normalizeIdleActionsForEmit,
} from '../src/features/setting/CharacterIdleActionsSubblock';
import { translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';

const tZh = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);

function makeCharacterCard(overrides: Partial<CharacterAssetCard> = {}): CharacterAssetCard {
  return {
    id: 'char-craft-1',
    type: 'character',
    name: '沈清河',
    status: 'active',
    tags: [],
    relationships: [],
    sourceRefs: [],
    summary: '旧朝观星监末代执律',
    personality: {
      coreTraits: ['克制', '机敏'],
      surface: '温文尔雅的年轻史官',
      innerTruth: '随时准备以身殉局的孤注一掷者',
    },
    ...overrides,
  };
}

function makePropCard(): AssetCard {
  return {
    id: 'prop-1',
    type: 'prop',
    name: '星轨铜盘',
    status: 'active',
    tags: [],
    relationships: [],
    sourceRefs: [],
    appearance: {
      dimensions: '掌心大小',
      visual: '刻满细密星图的暗青铜盘',
    },
  };
}

function sectionOf(groupName: string): HTMLElement {
  const header = screen.getByRole('button', { name: groupName });
  return header.closest('section') as HTMLElement;
}

function asCharacter(card: AssetCard): CharacterAssetCard {
  if (card.type !== 'character') throw new Error(`expected character, got ${card.type}`);
  return card;
}

describe('Wave 9 (Plan B): Character card 3 lightweight craft fields UI', () => {
  beforeEach(() => {
    useAppStore.setState({ resolvedLocale: 'zh-CN' } as any);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('renders personality.socialMask between surface and innerTruth in 3-layer onion order and commits on blur', () => {
    const onSave = vi.fn();
    render(<CardForm card={makeCharacterCard()} onSave={onSave} />);

    const personalitySection = sectionOf('性格');
    const surfaceInput = within(personalitySection).getByLabelText('表层表现');
    const socialMaskInput = within(personalitySection).getByLabelText('社交假面');
    const innerTruthInput = within(personalitySection).getByLabelText('内在真实');

    // Exact 3-layer reading order: surface -> socialMask -> innerTruth
    expect(
      (surfaceInput.compareDocumentPosition(socialMaskInput) & Node.DOCUMENT_POSITION_FOLLOWING) !==
        0,
    ).toBe(true);
    expect(
      (socialMaskInput.compareDocumentPosition(innerTruthInput) &
        Node.DOCUMENT_POSITION_FOLLOWING) !==
        0,
    ).toBe(true);

    // 3-layer muted reading cues present
    expect(within(personalitySection).getByText('表层钩子')).toBeInTheDocument();
    expect(within(personalitySection).getByText('中层防线与手腕')).toBeInTheDocument();
    expect(within(personalitySection).getByText('底层内核')).toBeInTheDocument();

    fireEvent.change(socialMaskInput, { target: { value: '用礼貌寒暄和自嘲挡住所有深究' } });
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.blur(socialMaskInput);

    expect(onSave).toHaveBeenCalledTimes(1);
    const next = asCharacter(onSave.mock.calls[0][0]);
    expect(next.personality?.socialMask).toBe('用礼貌寒暄和自嘲挡住所有深究');
    expect(next.personality?.surface).toBe('温文尔雅的年轻史官');
    expect(next.personality?.innerTruth).toBe('随时准备以身殉局的孤注一掷者');
  });

  it('edits appearance.ironicProp and strips empty appearance shell when cleared as the sole appearance field', () => {
    const onSave = vi.fn();
    const initial = makeCharacterCard({ appearance: undefined });
    const { rerender } = render(<CardForm card={initial} onSave={onSave} />);

    // Open Appearance group
    fireEvent.click(screen.getByRole('button', { name: '外观' }));
    const appearanceSection = sectionOf('外观');
    const ironicPropInput = within(appearanceSection).getByLabelText('反讽私物 / 随身信物');

    fireEvent.change(ironicPropInput, { target: { value: '指针停在午夜的缺口铜怀表' } });
    fireEvent.blur(ironicPropInput);

    expect(onSave).toHaveBeenCalledTimes(1);
    const saved = asCharacter(onSave.mock.calls[0][0]);
    expect(saved.appearance).toEqual({ ironicProp: '指针停在午夜的缺口铜怀表' });

    // Clear the sole appearance field -> appearance must be stripped cleanly (no empty `{}` shell)
    onSave.mockClear();
    rerender(<CardForm card={saved} onSave={onSave} />);
    const updatedInput = within(sectionOf('外观')).getByLabelText('反讽私物 / 随身信物');
    fireEvent.change(updatedInput, { target: { value: '   ' } });
    fireEvent.blur(updatedInput);

    expect(onSave).toHaveBeenCalledTimes(1);
    const cleared = asCharacter(onSave.mock.calls[0][0]);
    expect(cleared.appearance).toBeUndefined();
    expect('appearance' in cleared).toBe(false);
  });

  it('keeps three-state idleActions collapsed & unobtrusive when empty, edits states, and strips empty shell on clear', async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    const initial = makeCharacterCard({ appearance: undefined });
    const { rerender } = render(<CardForm card={initial} onSave={onSave} />);

    fireEvent.click(screen.getByRole('button', { name: '外观' }));
    const appearanceSection = sectionOf('外观');

    const toggle = within(appearanceSection).getByRole('button', { name: /三态待机微动作/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    const addBtn = within(appearanceSection).getByRole('button', { name: /补充三态微动作/ });
    expect(addBtn).toBeInTheDocument();

    // Expanding alone must NEVER emit an empty `{}` object
    await user.click(addBtn);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(onSave).not.toHaveBeenCalled();

    // Fill relaxed state
    const relaxedInput = within(appearanceSection).getByLabelText('松弛态微动作');
    fireEvent.change(relaxedInput, { target: { value: '独处时指尖慢悠悠转一枚旧筹码' } });
    fireEvent.blur(relaxedInput);

    expect(onSave).toHaveBeenCalledTimes(1);
    const withOne = asCharacter(onSave.mock.calls[0][0]);
    expect(withOne.appearance?.idleActions).toEqual({
      relaxed: '独处时指尖慢悠悠转一枚旧筹码',
    });

    // Rerender with saved card & add combatResolve state -> preserves relaxed
    onSave.mockClear();
    rerender(<CardForm card={withOne} onSave={onSave} />);
    expect(document.querySelector('[data-idle-actions-count]')).toHaveTextContent('已填 1/3');

    const combatInput = within(sectionOf('外观')).getByLabelText('战斗 / 决断起手式');
    fireEvent.change(combatInput, { target: { value: '反手摘下左手手套折进衣袋' } });
    fireEvent.blur(combatInput);

    expect(onSave).toHaveBeenCalledTimes(1);
    const withTwo = asCharacter(onSave.mock.calls[0][0]);
    expect(withTwo.appearance?.idleActions).toEqual({
      relaxed: '独处时指尖慢悠悠转一枚旧筹码',
      combatResolve: '反手摘下左手手套折进衣袋',
    });

    // Clear both states sequentially -> must cleanly strip idleActions AND empty appearance
    onSave.mockClear();
    rerender(<CardForm card={withTwo} onSave={onSave} />);
    const relaxed2 = within(sectionOf('外观')).getByLabelText('松弛态微动作');
    fireEvent.change(relaxed2, { target: { value: '' } });
    fireEvent.blur(relaxed2);
    const withCombatOnly = asCharacter(onSave.mock.calls[0][0]);
    expect(withCombatOnly.appearance?.idleActions).toEqual({
      combatResolve: '反手摘下左手手套折进衣袋',
    });

    onSave.mockClear();
    rerender(<CardForm card={withCombatOnly} onSave={onSave} />);
    const combat2 = within(sectionOf('外观')).getByLabelText('战斗 / 决断起手式');
    fireEvent.change(combat2, { target: { value: '   ' } });
    fireEvent.blur(combat2);

    expect(onSave).toHaveBeenCalledTimes(1);
    const allCleared = asCharacter(onSave.mock.calls[0][0]);
    expect(allCleared.appearance).toBeUndefined();
    expect('appearance' in allCleared).toBe(false);
  });

  it('auto-expands idleActions when data exists, preserves sibling appearance fields on clear, and respects readOnly mode', () => {
    const onSave = vi.fn();
    const filledCard = makeCharacterCard({
      personality: {
        coreTraits: ['冷静'],
        surface: '温和执律',
        socialMask: '永远递热茶先听人说完的倾听者',
        innerTruth: '早把每个人的软肋写进暗账',
      },
      appearance: {
        visualSignature: '眉尾旧疤',
        ironicProp: '磨损的廉价木算盘',
        idleActions: {
          relaxed: '轻叩茶盏沿',
          tenseOrLying: '笑意加深，拇指摩挲袖口暗扣',
          combatResolve: '把茶盏反扣在案几上',
        },
      },
    });

    const { rerender } = render(<CardForm card={filledCard} onSave={onSave} readOnly />);

    // Personality 3-layer values visible and readOnly (P0-11: readable/selectable without disabled dim)
    const socialMaskInput = within(sectionOf('性格')).getByLabelText('社交假面');
    expect(socialMaskInput).toHaveValue('永远递热茶先听人说完的倾听者');
    expect(socialMaskInput).toHaveAttribute('readonly');

    // Open Appearance: idleActions auto-expanded with all 3 values visible & disabled
    fireEvent.click(screen.getByRole('button', { name: '外观' }));
    const appearanceSection = sectionOf('外观');
    expect(within(appearanceSection).getByLabelText('反讽私物 / 随身信物')).toHaveValue(
      '磨损的廉价木算盘',
    );
    expect(within(appearanceSection).getByLabelText('反讽私物 / 随身信物')).toHaveAttribute(
      'readonly',
    );
    expect(
      within(appearanceSection).getByRole('button', { name: /三态待机微动作/ }),
    ).toHaveAttribute('aria-expanded', 'true');
    expect(document.querySelector('[data-idle-actions-count]')).toHaveTextContent('已填 3/3');
    expect(within(appearanceSection).getByLabelText('松弛态微动作')).toHaveValue('轻叩茶盏沿');
    expect(within(appearanceSection).getByLabelText('松弛态微动作')).toHaveAttribute('readonly');
    expect(within(appearanceSection).getByLabelText('防御 / 撒谎破绽态')).toHaveValue(
      '笑意加深，拇指摩挲袖口暗扣',
    );
    expect(within(appearanceSection).getByLabelText('战斗 / 决断起手式')).toHaveValue(
      '把茶盏反扣在案几上',
    );

    // Empty readOnly card hides Add CTA
    rerender(
      <CardForm card={makeCharacterCard({ appearance: undefined })} onSave={onSave} readOnly />,
    );
    expect(within(sectionOf('外观')).queryByRole('button', { name: /补充三态微动作/ })).toBeNull();
    expect(onSave).not.toHaveBeenCalled();
  });

  it('does not render CharacterIdleActionsSubblock on prop cards and renders cleanly in en-US without leaking raw keys', () => {
    render(<CardForm card={makePropCard()} onSave={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '外观' }));
    expect(document.querySelector('[data-card-form-idle-actions]')).toBeNull();

    cleanup();
    useAppStore.setState({ resolvedLocale: 'en-US' } as any);
    const { container } = render(
      <CardForm
        card={makeCharacterCard({
          personality: {
            surface: 'Polite scholar',
            socialMask: 'Deflects probes with dry wit',
            innerTruth: 'Haunted survivor',
          },
          appearance: {
            ironicProp: 'Cracked brass compass',
            idleActions: { relaxed: 'Turns a brass coin over his knuckles' },
          },
        })}
        onSave={vi.fn()}
      />,
    );

    expect(within(sectionOf('Personality')).getByLabelText('Social mask')).toHaveValue(
      'Deflects probes with dry wit',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Appearance' }));
    expect(
      within(sectionOf('Appearance')).getByLabelText('Ironic prop / signature token'),
    ).toHaveValue('Cracked brass compass');
    expect(within(sectionOf('Appearance')).getByLabelText('Relaxed idle action')).toHaveValue(
      'Turns a brass coin over his knuckles',
    );
    expect(container.textContent).not.toContain('settingPage.field.');
    expect(container.textContent).not.toContain('settingLocksTimeline.');
  });

  it('pure helpers coerce invalid shapes, count filled slots, and strip empty objects to undefined', () => {
    expect(coerceCharacterIdleActions(null)).toEqual({});
    expect(coerceCharacterIdleActions([])).toEqual({});
    expect(
      coerceCharacterIdleActions({ relaxed: '  ', tenseOrLying: ' 摩挲袖口 ', combatResolve: 123 }),
    ).toEqual({
      tenseOrLying: '摩挲袖口',
    });
    expect(countIdleActionFields({})).toBe(0);
    expect(countIdleActionFields({ relaxed: 'a', combatResolve: 'b' })).toBe(2);
    expect(normalizeIdleActionsForEmit({ relaxed: '   ', tenseOrLying: '' })).toBeUndefined();
    expect(normalizeIdleActionsForEmit({ relaxed: ' 转币 ' })).toEqual({ relaxed: '转币' });
  });

  it('standalone CharacterIdleActionsSubblock collapses to summary preview when toggled closed', async () => {
    const user = userEvent.setup();
    render(
      <CharacterIdleActionsSubblock
        idleActions={{ relaxed: '转硬币', combatResolve: '摘手套' }}
        cardId="char-1"
        onChange={vi.fn()}
        t={tZh}
      />,
    );

    const toggle = screen.getByRole('button', { name: /三态待机微动作/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(document.querySelector('[data-idle-actions-summary]')).toHaveTextContent(
      '转硬币 · 摘手套',
    );
  });
});
