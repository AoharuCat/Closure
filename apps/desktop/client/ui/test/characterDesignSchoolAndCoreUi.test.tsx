// @vitest-environment jsdom
import React, { useState } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { AssetCard, CharacterAssetCard, CreativePhilosophy } from '@closure/shared-contracts';
import { MotionProvider } from '../src/shared/components/motion';
import { useAppStore } from '../src/shared/store/appStore';
import {
  DEEP_CREATIVE_HANDOFF_EVENT,
  DEEP_CREATIVE_HANDOFF_WINDOW_KEY,
  type DeepCreativeHandoffPayload,
} from '../src/shared/utils/deepCreativeEntryBridge';
import { CreativePhilosophySection } from '../src/features/overview/CreativePhilosophySection';
import { sanitizeCreativePhilosophy } from '../src/features/overview/creativePhilosophyModel';
import { CardForm } from '../src/features/setting/CardForm';
import { FormEnumDropdownControl } from '../src/features/setting/FormEnumDropdownControl';

function renderWithMotion(node: React.ReactElement) {
  return render(<MotionProvider>{node}</MotionProvider>);
}

function makeCharacterCard(overrides: Partial<CharacterAssetCard> = {}): CharacterAssetCard {
  return {
    id: 'char-test-1',
    type: 'character',
    name: '林雾',
    status: 'draft',
    summary: '冷静克制的档案官',
    characterTier: 'S',
    ...overrides,
  };
}

describe('Wave 2: CharacterDesignSchoolPicker, CharacterSoulCorePanel & FormEnumDropdownControl', () => {
  const initialStore = useAppStore.getState();

  beforeAll(async () => {
    await import('../src/shared/components/motion/motionFeatures');
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    delete (window as Window & { [DEEP_CREATIVE_HANDOFF_WINDOW_KEY]?: unknown })[
      DEEP_CREATIVE_HANDOFF_WINDOW_KEY
    ];
    useAppStore.setState(initialStore, true);
  });

  describe('CreativePhilosophySection + sanitizeCreativePhilosophy', () => {
    it('deduplicates, validates, preserves [primary, secondary] order, and caps at 2', () => {
      const sanitized = sanitizeCreativePhilosophy({
        characterDesignSchools: [
          'invalid_school' as never,
          'toxic_defense_surgery',
          'toxic_defense_surgery',
          'daily_bond_charm',
          'mythic_curse_bond',
        ],
        themePhrase: '  代价  ',
      });
      expect(sanitized).toEqual({
        characterDesignSchools: ['toxic_defense_surgery', 'daily_bond_charm'],
        themePhrase: '代价',
      });
    });

    it('supports primary/secondary promotion, non-locking genre recommendation, and preserves schools when editing other fields', () => {
      let current: CreativePhilosophy | undefined = undefined;
      const onChange = vi.fn((next: CreativePhilosophy | undefined) => {
        current = next;
      });

      function Controlled() {
        const [val, setVal] = useState<CreativePhilosophy | undefined>(current);
        return (
          <CreativePhilosophySection
            philosophy={val}
            genre="日常"
            genreTags={['轻喜剧', '校园']}
            projectPath="/books/w2-school"
            isSandboxShowcase={false}
            resolvedLocale="zh-CN"
            onChange={(next) => {
              onChange(next);
              setVal(next);
            }}
          />
        );
      }

      renderWithMotion(<Controlled />);
      fireEvent.click(screen.getByTestId('overview-philosophy-toggle-btn'));

      // Soft recommendation applies daily_bond_charm without locking other choices
      fireEvent.click(screen.getByTestId('philosophy-char-school-apply-recommended'));
      expect(current?.characterDesignSchools?.[0]).toBe('daily_bond_charm');

      // Clear and manually pick primary=toxic_defense_surgery, secondary=mythic_curse_bond
      fireEvent.click(screen.getByTestId('philosophy-char-school-clear'));
      expect(current?.characterDesignSchools).toBeUndefined();

      fireEvent.click(screen.getByTestId('philosophy-char-school-toxic_defense_surgery'));
      fireEvent.click(screen.getByTestId('philosophy-char-school-mythic_curse_bond'));
      expect(current?.characterDesignSchools).toEqual([
        'toxic_defense_surgery',
        'mythic_curse_bond',
      ]);
      expect(screen.getByTestId('philosophy-char-school-toxic_defense_surgery')).toHaveAttribute(
        'data-school-role',
        'primary',
      );
      expect(screen.getByTestId('philosophy-char-school-mythic_curse_bond')).toHaveAttribute(
        'data-school-role',
        'secondary',
      );
      const primaryOpsText =
        screen.getByTestId('philosophy-char-school-ops-toxic_defense_surgery').textContent ?? '';
      expect(primaryOpsText.split('心理防御·暗黑手术派').length - 1).toBe(1);
      // Max 2 reached: unselected card is disabled
      expect(screen.getByTestId('philosophy-char-school-classic_dramatic_web')).toBeDisabled();

      // Deselecting primary promotes secondary to primary
      fireEvent.click(screen.getByTestId('philosophy-char-school-toxic_defense_surgery'));
      expect(current?.characterDesignSchools).toEqual(['mythic_curse_bond']);
      expect(screen.getByTestId('philosophy-char-school-mythic_curse_bond')).toHaveAttribute(
        'data-school-role',
        'primary',
      );

      // Editing another philosophy field preserves characterDesignSchools
      const themeInput = screen.getByTestId('philosophy-theme-phrase');
      fireEvent.focus(themeInput);
      fireEvent.change(themeInput, { target: { value: '命运与自由' } });
      fireEvent.blur(themeInput);
      expect(current?.themePhrase).toBe('命运与自由');
      expect(current?.characterDesignSchools).toEqual(['mythic_curse_bond']);
    });

    it('blocks writes in 00000 sandbox showcase mode', () => {
      const onChange = vi.fn();
      renderWithMotion(
        <CreativePhilosophySection
          philosophy={{ characterDesignSchools: ['daily_bond_charm'] }}
          genre="悬疑"
          projectPath="/books/sandbox"
          isSandboxShowcase={true}
          resolvedLocale="zh-CN"
          onChange={onChange}
        />,
      );
      fireEvent.click(screen.getByTestId('overview-philosophy-toggle-btn'));
      expect(screen.getByTestId('philosophy-char-school-toxic_defense_surgery')).toBeDisabled();
      expect(screen.queryByTestId('philosophy-char-school-apply-recommended')).toBeNull();
      expect(onChange).not.toHaveBeenCalled();
    });
  });

  describe('CardForm + CharacterSoulCorePanel + FormEnumDropdownControl', () => {
    it('resolves precedence override > book > none, deletes override key on clear, and prevents double rendering', () => {
      useAppStore.setState({
        resolvedLocale: 'zh-CN',
        currentProject: {
          projectId: 'proj-normal',
          name: '测试书',
          path: '/books/normal',
          isSandboxShowcase: false,
        } as never,
      });
      useAppStore.setState({
        creativeFields: {
          ...useAppStore.getState().creativeFields,
          creative_brief: {
            creative_philosophy: {
              characterDesignSchools: ['daily_bond_charm'],
            },
          },
        } as never,
      });

      let savedCard: CharacterAssetCard = makeCharacterCard();
      function ControlledCard() {
        const [card, setCard] = useState<CharacterAssetCard>(savedCard);
        return (
          <CardForm
            card={card}
            onSave={(next: AssetCard) => {
              savedCard = next as CharacterAssetCard;
              setCard(next as CharacterAssetCard);
            }}
          />
        );
      }

      const { container } = renderWithMotion(<ControlledCard />);
      const panel = screen.getByTestId('character-soul-core-panel');
      expect(panel).toHaveAttribute('data-school-source', 'book');
      expect(panel).toHaveAttribute('data-effective-school', 'daily_bond_charm');

      // Zero double rendering of designSchoolOverride and soulCraft fields (3 focus visible for daily_bond_charm; 2 secondary inside collapsible)
      expect(
        container.querySelectorAll('[data-testid="soul-core-school-override-select"]').length,
      ).toBe(1);
      expect(container.querySelectorAll('[data-soul-field="readerHook"]').length).toBe(1);
      expect(container.querySelectorAll('[data-soul-field="humanNoise"]').length).toBe(1);
      expect(
        container.querySelectorAll('[data-soul-field="signatureMomentAndFinale"]').length,
      ).toBe(1);
      expect(container.querySelectorAll('[data-soul-field="beliefLieAndCage"]').length).toBe(0);
      expect(container.querySelectorAll('[data-soul-field="permanentHandicap"]').length).toBe(0);
      fireEvent.click(container.querySelector('.char-soul-core__more-header')!);
      expect(container.querySelectorAll('[data-soul-field="beliefLieAndCage"]').length).toBe(1);
      expect(container.querySelectorAll('[data-soul-field="permanentHandicap"]').length).toBe(1);

      // Override to toxic_defense_surgery
      const schoolSelect = screen.getByTestId(
        'soul-core-school-override-select',
      ) as HTMLSelectElement;
      fireEvent.change(schoolSelect, { target: { value: 'toxic_defense_surgery' } });
      expect(savedCard.designSchoolOverride).toBe('toxic_defense_surgery');
      expect(screen.getByTestId('character-soul-core-panel')).toHaveAttribute(
        'data-school-source',
        'override',
      );
      expect(screen.getByTestId('character-soul-core-panel')).toHaveAttribute(
        'data-effective-school',
        'toxic_defense_surgery',
      );

      // Clear override -> deletes key and falls back to book school
      fireEvent.change(schoolSelect, { target: { value: '' } });
      expect('designSchoolOverride' in savedCard).toBe(false);
      expect(screen.getByTestId('character-soul-core-panel')).toHaveAttribute(
        'data-school-source',
        'book',
      );

      // Localized arcType dropdown commits enum value without rendering bare enum key as label
      const arcSelect = screen.getByTestId('soul-core-arc-type-select') as HTMLSelectElement;
      const flatOption = Array.from(arcSelect.options).find((o) => o.value === 'flat_impact');
      expect(flatOption).toBeTruthy();
      expect(flatOption?.textContent).not.toBe('flat_impact');
      fireEvent.change(arcSelect, { target: { value: 'flat_impact' } });
      expect(savedCard.soulCraft?.arcType).toBe('flat_impact');
    });

    it('falls back to unset mode when neither override nor book school is configured and dispatches AI deep dive handoff', () => {
      const received: DeepCreativeHandoffPayload[] = [];
      const handler = (ev: Event) => {
        received.push((ev as CustomEvent<DeepCreativeHandoffPayload>).detail);
      };
      window.addEventListener(DEEP_CREATIVE_HANDOFF_EVENT, handler);

      useAppStore.setState({
        resolvedLocale: 'zh-CN',
        currentProject: {
          projectId: 'proj-live',
          name: '正常书',
          path: '/books/live',
          isSandboxShowcase: false,
        } as never,
        creativeFields: {
          ...initialStore.creativeFields,
          creative_brief: {},
        } as never,
      });

      renderWithMotion(
        <CardForm
          card={makeCharacterCard({ soulCraft: { readerHook: '左眼永远蒙着黑纱' } })}
          onSave={vi.fn()}
        />,
      );

      const panel = screen.getByTestId('character-soul-core-panel');
      expect(panel).toHaveAttribute('data-school-source', 'none');
      expect(panel).toHaveAttribute('data-effective-school', '');

      fireEvent.click(screen.getByTestId('soul-core-ai-deep-dive-btn'));
      expect(received).toHaveLength(1);
      expect(received[0]?.target).toBe('leader_chat');
      expect(received[0]?.prompt).toContain('林雾');

      window.removeEventListener(DEEP_CREATIVE_HANDOFF_EVENT, handler);
    });

    it('disables soul core inputs and AI deep dive in 00000 sandbox showcase mode', () => {
      useAppStore.setState({
        resolvedLocale: 'zh-CN',
        currentProject: {
          projectId: '00000',
          name: '演示沙盒',
          path: '/books/00000',
          isSandboxShowcase: true,
        } as never,
      });

      renderWithMotion(<CardForm card={makeCharacterCard()} onSave={vi.fn()} />);
      expect(screen.getByTestId('soul-core-ai-deep-dive-btn')).toBeDisabled();
      expect(screen.getByTestId('soul-core-school-override-select')).toBeDisabled();
      expect(screen.getByTestId('soul-core-arc-type-select')).toBeDisabled();
    });

    it('FormEnumDropdownControl defensively preserves unknown legacy values', () => {
      const onCommit = vi.fn();
      renderWithMotion(
        <FormEnumDropdownControl
          label="设计学派"
          value="legacy_custom_school"
          options={[{ value: 'daily_bond_charm', gloss: '日常微光·喜剧蓄水派' }]}
          emptyOptionLabel="跟随全书"
          testId="enum-legacy-test"
          onCommit={onCommit}
        />,
      );
      const select = screen.getByTestId('enum-legacy-test') as HTMLSelectElement;
      expect(select.value).toBe('legacy_custom_school');
      expect(Array.from(select.options).some((o) => o.value === 'legacy_custom_school')).toBe(true);
    });

    it('forwards onOpenCard and relationshipGraph from CardForm into CharacterTierStudioSection radar peer links', () => {
      const peerCard = makeCharacterCard({
        id: 'char-peer-warn',
        name: '沈夜',
        characterTier: 'A',
      });
      const currentCard = makeCharacterCard({
        id: 'char-s-main',
        name: '林雾',
        characterTier: 'S',
      });
      useAppStore.setState({
        resolvedLocale: 'zh-CN',
        currentProject: {
          projectId: 'proj-forward',
          name: '测试书',
          path: '/books/forward',
          isSandboxShowcase: false,
        } as never,
      });
      useAppStore.setState({
        creativeFields: {
          ...useAppStore.getState().creativeFields,
          asset_cards: [currentCard, peerCard],
          growth_curve: [
            {
              character_id: peerCard.id,
              start_state: '冷漠',
              turning_points: [
                {
                  turning_point: '绝境自白',
                  linked_episode_ids: ['EP-05'],
                  revealLayer: 'L4_pressure_choice',
                },
              ],
              regressions: [],
              linked_episode_ids: ['EP-05'],
            },
          ],
          arc_registry: { beats: [] },
        } as never,
      });

      const onOpenCard = vi.fn();
      const { container } = renderWithMotion(
        <CardForm
          card={currentCard}
          onSave={vi.fn()}
          onOpenCard={onOpenCard}
          episodeOutlinesRaw={[{ id: 'EP-05', index: 5, title: '转折' }]}
          relationshipGraph={{ nodes: [], edges: [] }}
        />,
      );

      const castToggle = container.querySelector('.char-pipeline-radar__cast-header');
      expect(castToggle).not.toBeNull();
      fireEvent.click(castToggle!);
      const openPeerBtn = container.querySelector('[data-radar-open-card="char-peer-warn"]');
      expect(openPeerBtn).not.toBeNull();
      fireEvent.click(openPeerBtn!);
      expect(onOpenCard).toHaveBeenCalledWith('char-peer-warn');
    });
  });
});
