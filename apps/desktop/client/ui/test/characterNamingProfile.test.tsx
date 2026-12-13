import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  AssetCard,
  CharacterAssetCard,
  CharacterNamingProfile,
} from '@closure/shared-contracts';
import { CardForm } from '../src/features/setting/CardForm';
import {
  CharacterNamingProfileSection,
  coerceCharacterNamingProfile,
  countNamingProfileFields,
} from '../src/features/setting/CharacterNamingProfileSection';
import { translate } from '../src/shared/i18n/useI18n';

const tZh = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);

function makeCharacterCard(overrides: Partial<CharacterAssetCard> = {}): CharacterAssetCard {
  return {
    id: 'char-lin-qinghe',
    type: 'character',
    name: '沈清河',
    status: 'active',
    tags: [],
    relationships: [],
    sourceRefs: [],
    summary: '旧朝观星监末代执律',
    ...overrides,
  };
}

function makeLocationCard(): AssetCard {
  return {
    id: 'loc-star-tower',
    type: 'location',
    name: '观星台',
    status: 'active',
    tags: [],
    relationships: [],
    sourceRefs: [],
    summary: '京城北郊旧天文台',
  };
}

describe('CharacterNamingProfileSection', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('starts collapsed with lightweight empty CTA when namingProfile is absent, then expands on click', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();

    render(
      <CharacterNamingProfileSection
        profile={undefined}
        cardId="char-1"
        onChange={onChange}
        t={tZh}
      />,
    );

    const toggle = screen.getByRole('button', { name: /命名与考据档案/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    const cta = screen.getByRole('button', { name: /添加命名考据档案/ });
    expect(cta).toBeInTheDocument();

    await user.click(cta);

    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByLabelText('命名范式')).toBeInTheDocument();
    expect(screen.getByLabelText('命运判词')).toBeInTheDocument();
    expect(screen.getByLabelText('语源与典故拆解')).toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('starts expanded when namingProfile has data and renders tier, lore, deprecated strikethrough, address matrix, and derived terms', () => {
    const profile: CharacterNamingProfile = {
      tier: 'S',
      paradigm: '东方古典字号',
      cultureLock: '江南书香宗族',
      originLanguageName: '沈字敬之',
      destinyAnchor: '浊世清流，终须自渡',
      etymology: '取《诗经》河清海晏之意，与姓氏「沈」形成沉浮对照。',
      phoneticNote: '上声接阴平阳平，收束舒展',
      closedSetName: '观星十二司',
      closedSetSeat: '坎位·第三席',
      deprecatedNames: ['沈寒川', '无名氏七号'],
      addressMatrix: [
        { speakerId: 'char-mentor', speakerLabel: '老监正', address: '敬之', context: '私下议事' },
        { speakerLabel: '礼部侍郎', address: '沈执律', context: '朝堂公开' },
      ],
      derivedTerms: ['星河断尺', '清渠剑诀'],
    };

    render(
      <CharacterNamingProfileSection
        profile={profile}
        cardId="char-1"
        onChange={vi.fn()}
        t={tZh}
      />,
    );

    expect(screen.getByRole('button', { name: /命名与考据档案/ })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    expect(document.querySelector('[data-naming-profile-header-tier="S"]')).toHaveTextContent('S');
    expect(document.querySelector('[data-naming-profile-count]')).toHaveTextContent('已填 11 项');
    expect(screen.getByLabelText('命运判词')).toHaveValue('浊世清流，终须自渡');
    expect(screen.getByLabelText('语源与典故拆解')).toHaveValue(profile.etymology);

    const deprecatedItem = document.querySelector('[data-naming-deprecated-item="沈寒川"]');
    expect(deprecatedItem).toBeInTheDocument();
    expect(deprecatedItem?.className).toContain('naming-profile-badge-chip--deprecated');
    expect(screen.getByText('老监正')).toBeInTheDocument();
    expect(screen.getByText('敬之')).toBeInTheDocument();
    expect(screen.getByText('星河断尺')).toBeInTheDocument();
  });

  it('emits structured updates for tier selection, text blur, deprecated names, address matrix (with speakerId binding), and derived terms', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();

    render(
      <CharacterNamingProfileSection
        profile={{ paradigm: '初始范式' }}
        cardId="char-1"
        otherCharacterCards={[
          { id: 'char-1', name: '沈清河' },
          { id: 'char-mentor', name: '老监正' },
        ]}
        onChange={onChange}
        t={tZh}
      />,
    );

    // 1. Tier selection
    const tierA = document.querySelector('[data-naming-tier-option="A"]') as HTMLButtonElement;
    await user.click(tierA);
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ paradigm: '初始范式', tier: 'A' }),
    );

    // 2. Destiny anchor blur commit
    const destinyInput = screen.getByLabelText('命运判词');
    await user.type(destinyInput, '以身殉道');
    fireEvent.blur(destinyInput);
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ tier: 'A', destinyAnchor: '以身殉道' }),
    );

    // 3. Add & remove deprecated name
    const depInput = screen.getByLabelText('添加曾用名或已废弃代号');
    await user.type(depInput, '旧名阿尘{enter}');
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ deprecatedNames: ['旧名阿尘'] }),
    );
    await user.click(screen.getByRole('button', { name: '移除曾用名「旧名阿尘」' }));
    expect(onChange.mock.calls.at(-1)?.[0].deprecatedNames).toBeUndefined();

    // 4. Add & remove address matrix row (auto-links speakerId from otherCharacterCards)
    await user.type(screen.getByLabelText('称呼者'), '老监正');
    await user.type(screen.getByLabelText('称呼方式'), '阿河');
    await user.type(screen.getByLabelText('场合备注'), '雨夜独酌');
    await user.click(document.querySelector('[data-naming-address-add-btn]') as HTMLButtonElement);
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        addressMatrix: [
          {
            speakerId: 'char-mentor',
            speakerLabel: '老监正',
            address: '阿河',
            context: '雨夜独酌',
          },
        ],
      }),
    );
    await user.click(screen.getByRole('button', { name: '删除「老监正」的称谓「阿河」' }));
    expect(onChange.mock.calls.at(-1)?.[0].addressMatrix).toBeUndefined();

    // 5. Add derived term
    const derivedInput = screen.getByLabelText('添加衍生命名条目');
    await user.type(derivedInput, '青萍刃{enter}');
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ derivedTerms: ['青萍刃'] }),
    );
  });

  it('emits undefined when the last remaining field is cleared and respects readOnly mode', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();

    const { rerender } = render(
      <CharacterNamingProfileSection
        profile={{ tier: 'B' }}
        cardId="char-1"
        onChange={onChange}
        t={tZh}
      />,
    );

    const unsetBtn = document.querySelector(
      '[data-naming-tier-option="unset"]',
    ) as HTMLButtonElement;
    await user.click(unsetBtn);
    expect(onChange).toHaveBeenLastCalledWith(undefined);

    rerender(
      <CharacterNamingProfileSection
        profile={{ tier: 'S', deprecatedNames: ['旧代号'] }}
        cardId="char-1"
        readOnly
        onChange={onChange}
        t={tZh}
      />,
    );

    expect(screen.queryByRole('button', { name: /移除曾用名/ })).not.toBeInTheDocument();
    expect(document.querySelector('[data-naming-deprecated-input]')).not.toBeInTheDocument();
  });

  it('integrates inside CardForm only for character cards and saves via existing onSave callback', async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();

    const { rerender } = render(
      <CardForm
        card={makeCharacterCard({ namingProfile: { tier: 'S', paradigm: '星际概念' } })}
        onSave={onSave}
      />,
    );

    // Character card displays dedicated naming profile section exactly once (never double-rendered)
    expect(document.querySelectorAll('[data-card-form-naming-profile]')).toHaveLength(1);
    expect(document.querySelector('[data-card-form-jump="namingProfile"]')).toBeInTheDocument();

    const tierB = document.querySelector('[data-naming-tier-option="B"]') as HTMLButtonElement;
    await user.click(tierB);

    expect(onSave).toHaveBeenCalledTimes(1);
    const savedCard = onSave.mock.calls[0]?.[0] as CharacterAssetCard;
    expect(savedCard.id).toBe('char-lin-qinghe');
    expect(savedCard.namingProfile).toEqual({ tier: 'B', paradigm: '星际概念' });

    // Non-character card (location) must NOT render the character naming profile section
    rerender(<CardForm card={makeLocationCard()} onSave={onSave} />);
    expect(document.querySelector('[data-card-form-naming-profile]')).not.toBeInTheDocument();
    expect(document.querySelector('[data-card-form-jump="namingProfile"]')).not.toBeInTheDocument();
  });

  it('coerces dirty/empty values safely and counts populated fields accurately', () => {
    expect(coerceCharacterNamingProfile(null)).toEqual({});
    expect(
      coerceCharacterNamingProfile({
        tier: 'INVALID',
        paradigm: '   ',
        deprecatedNames: ['  ', '甲', '甲'],
      }),
    ).toEqual({
      deprecatedNames: ['甲'],
    });
    expect(countNamingProfileFields({ closedSetName: '北斗七星', closedSetSeat: '摇光' })).toBe(1);
  });
});
