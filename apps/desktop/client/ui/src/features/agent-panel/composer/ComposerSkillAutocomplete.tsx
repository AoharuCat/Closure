import '../agent-composer-menus.css';
import { memo, useEffect, useRef } from 'react';
import type { AgentSkillInfo } from '../../../shared/api/agent';
import { agentSkillSourceBadgeKey, groupAgentSkills } from '../../../shared/store/agentSkillSlice';
import { AgentFluentIcon } from '../fluentAgentIcons';
import { methodologyDisplayName, methodologySearchAliases } from '../methodologyPresentation';

const MAX_AUTOCOMPLETE_ITEMS = 24;

export interface ComposerSkillTrigger {
  mode: 'prefix' | 'explicit';
  query: string;
}

/**
 * Matches `@`, `/`, `@skill `, `/skill ` (plus optional single-line filter keyword)
 * at the start of the composer input. Returns `null` once a newline is present or
 * after a known skill identifier is already followed by whitespace (`@skill <name> ...`).
 */
export function parseComposerSkillTrigger(
  text: string,
  skills: readonly AgentSkillInfo[],
): ComposerSkillTrigger | null {
  if (!text || /[\r\n]/.test(text)) return null;
  if (!text.startsWith('@') && !text.startsWith('/')) return null;

  const afterSigil = text.slice(1);
  const explicitMatch = /^skill[ \t]+(.*)$/i.exec(afterSigil);
  if (explicitMatch) {
    const rest = explicitMatch[1];
    const completedToken = /^([^\s]+)[ \t]+/.exec(rest);
    if (completedToken) {
      const token = completedToken[1].toLocaleLowerCase();
      if (skills.some((skill) => skill.name.toLocaleLowerCase() === token)) {
        return null;
      }
    }
    return { mode: 'explicit', query: rest.trim() };
  }

  if (/^skill$/i.test(afterSigil)) {
    return { mode: 'explicit', query: '' };
  }

  if (afterSigil.length === 0) {
    return { mode: 'prefix', query: '' };
  }

  if (/^[ \t]/.test(afterSigil)) {
    return null;
  }

  return { mode: 'prefix', query: afterSigil.trim() };
}

export function formatComposerSkillInvocation(skillName: string): string {
  return `@skill ${skillName} `;
}

export function filterComposerAutocompleteSkills(
  skills: readonly AgentSkillInfo[],
  query: string,
  t: (key: string) => string,
): AgentSkillInfo[] {
  const eligible = skills.filter(
    (skill) => typeof skill?.name === 'string' && skill.name.length > 0 && !/\s/.test(skill.name),
  );
  if (eligible.length === 0) return [];

  const grouped = groupAgentSkills(eligible);
  const ordered = [...grouped.methodologies, ...grouped.others];
  const normalizedQuery = query.trim().toLocaleLowerCase();

  const matched =
    normalizedQuery.length === 0
      ? ordered
      : ordered.filter((skill) => {
          const haystack = [
            methodologyDisplayName(skill.name, t),
            methodologySearchAliases(skill.name),
            skill.name,
            skill.description ?? '',
            skill.appliesTo ?? '',
          ]
            .join(' ')
            .toLocaleLowerCase();
          return haystack.includes(normalizedQuery);
        });

  return matched.slice(0, MAX_AUTOCOMPLETE_ITEMS);
}

export interface ComposerSkillAutocompleteProps {
  listboxId: string;
  optionIdPrefix: string;
  items: readonly AgentSkillInfo[];
  activeIndex: number;
  onActiveIndexChange: (index: number) => void;
  onSelect: (skill: AgentSkillInfo) => void;
  t: (key: string) => string;
}

/**
 * Non-modal skill autocomplete flyout rendered above the composer capsule.
 * Uses `role="listbox"` (strictly never `role="dialog"`) so it never pollutes
 * `modalStackStore` or `hasActiveBlockingModal()`.
 */
export const ComposerSkillAutocomplete = memo(function ComposerSkillAutocomplete({
  listboxId,
  optionIdPrefix,
  items,
  activeIndex,
  onActiveIndexChange,
  onSelect,
  t,
}: ComposerSkillAutocompleteProps) {
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const container = listRef.current;
    if (!container) return;
    const activeEl = container.querySelector<HTMLElement>('[aria-selected="true"]');
    activeEl?.scrollIntoView?.({ block: 'nearest' });
  }, [activeIndex, items.length]);

  if (items.length === 0) return null;

  return (
    <div
      className="composer-skill-autocomplete closure-acrylic"
      onMouseDown={(e) => {
        // Keep focus on the composer textarea while clicking options or dragging scrollbar.
        e.preventDefault();
      }}
    >
      <div className="composer-skill-autocomplete__header">
        <span className="composer-skill-autocomplete__title">
          <AgentFluentIcon name="auto_fix_high" />
          <span>{t('agent.skillAutocompleteTitle')}</span>
        </span>
        <span className="composer-skill-autocomplete__hint">
          {t('agent.skillAutocompleteHint')}
        </span>
      </div>
      <div
        ref={listRef}
        id={listboxId}
        role="listbox"
        aria-label={t('agent.skillAutocompleteLabel')}
        className="composer-skill-autocomplete__list"
      >
        {items.map((skill, idx) => {
          const isActive = idx === activeIndex;
          const badgeKey = agentSkillSourceBadgeKey(skill.source);
          const summary = skill.description?.trim() || skill.appliesTo?.trim() || '';
          return (
            <div
              key={skill.name}
              id={`${optionIdPrefix}-${idx}`}
              role="option"
              aria-selected={isActive}
              tabIndex={-1}
              className={`composer-skill-autocomplete__item${isActive ? ' is-active' : ''}`}
              onMouseEnter={() => onActiveIndexChange(idx)}
              onClick={() => onSelect(skill)}
            >
              <span className="composer-skill-autocomplete__icon" aria-hidden="true">
                <AgentFluentIcon name={skill.kind === 'methodology' ? 'lightbulb' : 'extension'} />
              </span>
              <div className="composer-skill-autocomplete__body">
                <div className="composer-skill-autocomplete__row-head">
                  <span className="composer-skill-autocomplete__name">
                    {methodologyDisplayName(skill.name, t)}
                  </span>
                  <code className="composer-skill-autocomplete__code">{`@skill ${skill.name}`}</code>
                  {badgeKey && (
                    <span className="composer-skill-autocomplete__badge">{t(badgeKey)}</span>
                  )}
                </div>
                {summary && <p className="composer-skill-autocomplete__summary">{summary}</p>}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
});
