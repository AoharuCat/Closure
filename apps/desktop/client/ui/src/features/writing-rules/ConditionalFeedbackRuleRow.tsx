import type { ConditionalFeedbackRule } from '@closure/shared-contracts';
import { Badge, Button, FluentIcon, Switch, Tooltip } from '../../shared/components/fluent';

type TFunc = (key: string, vars?: Record<string, string | number>) => string;

const BADGE_TINT = { appearance: 'tint', size: 'small' } as const;
const SUBTLE_SM = { size: 'small', appearance: 'subtle' } as const;

export function formatConditionalRuleMeta(r: ConditionalFeedbackRule, t: TFunc): string {
  const parts = [r.applyTo.map((s) => t(`conditionalFeedback.scope.${s}`)).join(' · ')];
  const { characterIds, sceneTags, chapterKinds } = r.condition;
  if (characterIds?.length)
    parts.push(t('conditionalFeedback.metaCharacters', { value: characterIds.join(', ') }));
  if (sceneTags?.length)
    parts.push(t('conditionalFeedback.metaTags', { value: sceneTags.join(', ') }));
  if (chapterKinds?.length)
    parts.push(
      t('conditionalFeedback.metaKinds', {
        value: chapterKinds.map((k) => t(`conditionalFeedback.chapterKind.${k}`)).join(', '),
      }),
    );
  return parts.join(' · ');
}

export interface ConditionalFeedbackRuleRowProps {
  rule: ConditionalFeedbackRule;
  readOnly: boolean;
  allowAdult: boolean;
  onToggleEnabled: (enabled: boolean) => void;
  onToggleAutoRewrite: (autoRewrite: boolean) => void;
  onEdit: () => void;
  onDelete: () => void;
  t: TFunc;
}

export function ConditionalFeedbackRuleRow({
  rule: r,
  readOnly,
  allowAdult,
  onToggleEnabled,
  onToggleAutoRewrite,
  onEdit,
  onDelete,
  t,
}: ConditionalFeedbackRuleRowProps) {
  const isNarrative = r.ruleLayer === 'narrative';
  const autoRewriteChecked = !isNarrative && r.autoRewrite !== false;

  const autoRewriteSwitch = (
    <Switch
      checked={autoRewriteChecked}
      disabled={readOnly || isNarrative}
      label={t('writing.conditionalFeedback.autoRewriteLabel')}
      data-testid={`cf-auto-rewrite-toggle-${r.id}`}
      aria-label={t('writing.conditionalFeedback.autoRewriteAria', { title: r.title })}
      onChange={(_, d) => {
        if (!readOnly && !isNarrative) onToggleAutoRewrite(d.checked);
      }}
    />
  );

  return (
    <div className="wr-hindsight-card" data-testid={`cf-rule-card-${r.id}`}>
      <div className="wr-stage-card-header">
        <div className="wr-hindsight-card__badges">
          <span className="wr-subpanel-title">{r.title}</span>
          <Badge {...BADGE_TINT}>
            {t(
              r.condition.always
                ? 'conditionalFeedback.conditionAlwaysTag'
                : 'conditionalFeedback.conditionFilteredTag',
            )}
          </Badge>
          {allowAdult && r.ratingScope === 'adult_only' && (
            <Badge {...BADGE_TINT} color="warning">
              {t('conditionalFeedback.ratingScope.adult_only')}
            </Badge>
          )}
        </div>
        <div className="wr-hindsight-card__actions">
          <Switch
            checked={r.enabled}
            disabled={readOnly}
            data-testid={`cf-toggle-${r.id}`}
            aria-label={t('conditionalFeedback.toggleRuleAria', { title: r.title })}
            onChange={(_, d) => {
              if (!readOnly) onToggleEnabled(d.checked);
            }}
          />
          <Button
            {...SUBTLE_SM}
            disabled={readOnly}
            icon={<FluentIcon name="edit" />}
            data-testid={`cf-edit-${r.id}`}
            aria-label={t('conditionalFeedback.editRuleAria', { title: r.title })}
            onClick={onEdit}
          />
          <Button
            {...SUBTLE_SM}
            disabled={readOnly}
            icon={<FluentIcon name="delete" />}
            data-testid={`cf-delete-${r.id}`}
            aria-label={t('conditionalFeedback.deleteRuleAria', { title: r.title })}
            onClick={onDelete}
          />
        </div>
      </div>
      <p className="wr-hindsight-card__content">{r.instruction}</p>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 'var(--space-xs)',
        }}
      >
        <p className="wr-muted-hint" style={{ margin: 0 }}>
          {formatConditionalRuleMeta(r, t)}
        </p>
        {isNarrative ? (
          <Tooltip label={t('writing.conditionalFeedback.narrativeNoAutoRewriteHint')}>
            <span>{autoRewriteSwitch}</span>
          </Tooltip>
        ) : (
          autoRewriteSwitch
        )}
      </div>
    </div>
  );
}

export default ConditionalFeedbackRuleRow;
