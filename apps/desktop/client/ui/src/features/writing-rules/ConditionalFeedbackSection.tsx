import { useMemo, useState } from 'react';
import {
  CONDITIONAL_FEEDBACK_CHAPTER_KINDS,
  CONDITIONAL_FEEDBACK_MAX_INSTRUCTION_CHARS,
  CONDITIONAL_FEEDBACK_MAX_RULES,
  CONDITIONAL_FEEDBACK_MAX_TITLE_CHARS,
  CONDITIONAL_FEEDBACK_SCOPES,
  EPHEMERAL_REVISION_NOTE_MAX_CHARS,
  type ConditionalFeedbackChapterKind,
  type ConditionalFeedbackRatingScope,
  type ConditionalFeedbackRule,
  type ConditionalFeedbackScope,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import {
  Badge,
  Button,
  Checkbox,
  Field,
  FluentIcon,
  Input,
  Select,
  Switch,
  Textarea,
} from '../../shared/components/fluent';
import { SettingsCard, SettingsExpander } from '../../shared/components/settings/SettingsCard';
import { FieldError } from '../../shared/components/feedback';

type TFunc = (key: string, vars?: Record<string, string | number>) => string;
type ConfigRule = WritingRulesConfig['conditionalFeedbackRules'][number];
export interface ConditionalFeedbackSectionProps {
  config: WritingRulesConfig;
  readOnly?: boolean;
  allowAdult: boolean;
  onChange: (next: WritingRulesConfig) => void;
  t: TFunc;
}

interface Draft {
  id: string | null;
  title: string;
  instruction: string;
  applyTo: ConditionalFeedbackScope[];
  always: boolean;
  chars: string;
  tags: string;
  kinds: ConditionalFeedbackChapterKind[];
  ratingScope: ConditionalFeedbackRatingScope;
}

const BADGE_TINT = { appearance: 'tint', size: 'small' } as const;
const SUBTLE_SM = { size: 'small', appearance: 'subtle' } as const;
const parseCsv = (s: string) =>
  s
    .split(/[,，\n]+/)
    .map((v) => v.trim())
    .filter(Boolean);
const flip = <T,>(a: readonly T[], v: T) => (a.includes(v) ? a.filter((x) => x !== v) : [...a, v]);

function makeDraft(r?: ConditionalFeedbackRule): Draft {
  return r
    ? {
        id: r.id,
        title: r.title,
        instruction: r.instruction,
        applyTo: [...r.applyTo],
        always: r.condition.always === true,
        chars: (r.condition.characterIds ?? []).join(', '),
        tags: (r.condition.sceneTags ?? []).join(', '),
        kinds: [...(r.condition.chapterKinds ?? [])],
        ratingScope: r.ratingScope ?? 'general',
      }
    : {
        id: null,
        title: '',
        instruction: '',
        applyTo: ['write', 'review', 'revise'],
        always: true,
        chars: '',
        tags: '',
        kinds: [],
        ratingScope: 'general',
      };
}

function formatMeta(r: ConditionalFeedbackRule, t: TFunc): string {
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

function buildRule(d: Draft, allowAdult: boolean, ex?: ConditionalFeedbackRule): ConfigRule | null {
  const title = d.title.trim().slice(0, CONDITIONAL_FEEDBACK_MAX_TITLE_CHARS);
  const instruction = d.instruction.trim().slice(0, CONDITIONAL_FEEDBACK_MAX_INSTRUCTION_CHARS);
  const characterIds = parseCsv(d.chars);
  const sceneTags = parseCsv(d.tags);
  if (
    !title ||
    !instruction ||
    !d.applyTo.length ||
    (!d.always && !characterIds.length && !sceneTags.length && !d.kinds.length)
  )
    return null;
  return {
    id: ex?.id ?? `cf-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    title,
    instruction,
    enabled: ex?.enabled ?? true,
    applyTo: [...d.applyTo],
    condition: d.always
      ? { always: true }
      : {
          ...(characterIds.length ? { characterIds } : {}),
          ...(sceneTags.length ? { sceneTags } : {}),
          ...(d.kinds.length ? { chapterKinds: [...d.kinds] } : {}),
        },
    ratingScope: allowAdult ? d.ratingScope : 'general',
    ...(ex?.priority !== undefined ? { priority: ex.priority } : {}),
  };
}

export function ConditionalFeedbackSection({
  config,
  readOnly = false,
  allowAdult,
  onChange,
  t,
}: ConditionalFeedbackSectionProps) {
  const allRules = config.conditionalFeedbackRules ?? [];
  const visible = useMemo(
    () => (allowAdult ? allRules : allRules.filter((r) => r.ratingScope !== 'adult_only')),
    [allRules, allowAdult],
  );
  const enabledCount = visible.filter((r) => r.enabled).length;
  const ephemeralText = config.ephemeralRevisionNote?.text ?? '';
  const hasEphemeral = ephemeralText.trim().length > 0;
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ctl = { size: 'small' as const, disabled: readOnly };

  const patch = (p: Partial<Draft>) => {
    setDraft((v) => (v ? { ...v, ...p } : v));
    setError(null);
  };
  const close = () => {
    setDraft(null);
    setError(null);
  };
  const setRules = (next: ConfigRule[]) => onChange({ ...config, conditionalFeedbackRules: next });

  const commitEphemeral = (raw: string) => {
    if (readOnly) return;
    const text = raw.slice(0, EPHEMERAL_REVISION_NOTE_MAX_CHARS);
    const prev = config.ephemeralRevisionNote;
    const nextNote = text.trim()
      ? {
          text,
          createdAtIso: prev?.createdAtIso ?? new Date().toISOString(),
          ...(prev?.targetChapterId ? { targetChapterId: prev.targetChapterId } : {}),
        }
      : undefined;
    onChange({ ...config, ephemeralRevisionNote: nextNote });
  };

  const saveDraft = () => {
    if (readOnly || !draft) return;
    const ex = draft.id ? allRules.find((r) => r.id === draft.id) : undefined;
    const next = buildRule(draft, allowAdult, ex);
    if (!next) {
      setError(t('conditionalFeedback.validationRequired'));
      return;
    }
    setRules(
      ex
        ? allRules.map((r) => (r.id === ex.id ? next : r))
        : [...allRules, next].slice(0, CONDITIONAL_FEEDBACK_MAX_RULES),
    );
    close();
  };

  const inputField = (
    lbl: string,
    ph: string,
    tid: string,
    val: string,
    key: 'title' | 'chars' | 'tags',
    max?: number,
  ) => (
    <Field label={t(lbl)}>
      <Input
        {...ctl}
        maxLength={max}
        data-testid={tid}
        placeholder={t(ph)}
        value={val}
        onChange={(_, d) => patch({ [key]: d.value })}
      />
    </Field>
  );

  const checkRow = <T extends string>(
    lbl: string,
    items: readonly T[],
    sel: readonly T[],
    pfx: string,
    tid: string,
    onFlip: (v: T) => void,
  ) => (
    <Field label={t(lbl)}>
      <div className="wr-hindsight-form-row">
        {items.map((v) => (
          <Checkbox
            key={v}
            disabled={readOnly}
            data-testid={`${tid}-${v}`}
            label={t(`${pfx}.${v}`)}
            checked={sel.includes(v)}
            onChange={() => onFlip(v)}
          />
        ))}
      </div>
    </Field>
  );

  const badges =
    enabledCount > 0 || hasEphemeral ? (
      <div className="wr-hindsight-card__badges">
        {enabledCount > 0 && (
          <Badge {...BADGE_TINT} color="brand" data-testid="cf-enabled-count-badge">
            {t('conditionalFeedback.enabledBadge', { count: enabledCount })}
          </Badge>
        )}
        {hasEphemeral && (
          <Badge {...BADGE_TINT} color="informative" data-testid="cf-ephemeral-active-badge">
            {t('conditionalFeedback.ephemeralActiveBadge')}
          </Badge>
        )}
      </div>
    ) : null;

  const clearBtn = (
    <Button
      {...SUBTLE_SM}
      disabled={readOnly || !hasEphemeral}
      data-testid="cf-ephemeral-clear-btn"
      onClick={() => commitEphemeral('')}
    >
      {t('conditionalFeedback.clearBtn')}
    </Button>
  );
  const addBtn = (
    <Button
      size="small"
      appearance="primary"
      icon={<FluentIcon name="add" />}
      disabled={readOnly || allRules.length >= CONDITIONAL_FEEDBACK_MAX_RULES}
      data-testid="cf-add-rule-btn"
      onClick={() => {
        setDraft(makeDraft());
        setError(null);
      }}
    >
      {t('conditionalFeedback.addRuleBtn')}
    </Button>
  );

  return (
    <section className="wr-section" data-testid="conditional-feedback-section">
      <SettingsExpander
        icon={<FluentIcon name="review" />}
        header={t('conditionalFeedback.sectionTitle')}
        description={t('conditionalFeedback.sectionDesc')}
        action={badges}
        defaultExpanded={false}
        data-testid="conditional-feedback-expander"
      >
        <SettingsCard
          layout="stacked"
          header={t('conditionalFeedback.ephemeralTitle')}
          description={t('conditionalFeedback.ephemeralDesc')}
          action={clearBtn}
        >
          <Textarea
            resize="vertical"
            maxLength={EPHEMERAL_REVISION_NOTE_MAX_CHARS}
            disabled={readOnly}
            aria-label={t('conditionalFeedback.ephemeralTitle')}
            placeholder={t('conditionalFeedback.ephemeralPlaceholder')}
            data-testid="cf-ephemeral-note-input"
            value={ephemeralText}
            onChange={(_, d) => commitEphemeral(d.value)}
          />
        </SettingsCard>
        <SettingsCard
          layout="stacked"
          header={t('conditionalFeedback.rulesTitle')}
          description={t('conditionalFeedback.rulesDesc')}
          action={addBtn}
        >
          {draft && (
            <div className="wr-hindsight-card" data-testid="cf-rule-form">
              {inputField(
                'conditionalFeedback.formTitleLabel',
                'conditionalFeedback.formTitlePlaceholder',
                'cf-form-title',
                draft.title,
                'title',
                CONDITIONAL_FEEDBACK_MAX_TITLE_CHARS,
              )}
              <Field label={t('conditionalFeedback.formInstructionLabel')}>
                <Textarea
                  resize="vertical"
                  maxLength={CONDITIONAL_FEEDBACK_MAX_INSTRUCTION_CHARS}
                  disabled={readOnly}
                  data-testid="cf-form-instruction"
                  placeholder={t('conditionalFeedback.formInstructionPlaceholder')}
                  value={draft.instruction}
                  onChange={(_, d) => patch({ instruction: d.value })}
                />
              </Field>
              {checkRow(
                'conditionalFeedback.formScopesLabel',
                CONDITIONAL_FEEDBACK_SCOPES,
                draft.applyTo,
                'conditionalFeedback.scope',
                'cf-scope',
                (s) => patch({ applyTo: flip(draft.applyTo, s) }),
              )}
              <Field label={t('conditionalFeedback.formConditionLabel')}>
                <Checkbox
                  disabled={readOnly}
                  data-testid="cf-condition-always"
                  label={t('conditionalFeedback.conditionAlways')}
                  checked={draft.always}
                  onChange={(_, d) => patch({ always: Boolean(d.checked) })}
                />
              </Field>
              {!draft.always && (
                <>
                  <div className="wr-stage-card-columns">
                    {inputField(
                      'conditionalFeedback.conditionCharactersLabel',
                      'conditionalFeedback.conditionCharactersPlaceholder',
                      'cf-form-characters',
                      draft.chars,
                      'chars',
                    )}
                    {inputField(
                      'conditionalFeedback.conditionTagsLabel',
                      'conditionalFeedback.conditionTagsPlaceholder',
                      'cf-form-tags',
                      draft.tags,
                      'tags',
                    )}
                  </div>
                  {checkRow(
                    'conditionalFeedback.conditionChapterKindsLabel',
                    CONDITIONAL_FEEDBACK_CHAPTER_KINDS,
                    draft.kinds,
                    'conditionalFeedback.chapterKind',
                    'cf-kind',
                    (k) => patch({ kinds: flip(draft.kinds, k) }),
                  )}
                </>
              )}
              {allowAdult && (
                <Field label={t('conditionalFeedback.formRatingScopeLabel')}>
                  <Select
                    {...ctl}
                    data-testid="cf-form-rating-scope"
                    value={draft.ratingScope}
                    onChange={(_, d) =>
                      patch({ ratingScope: d.value as ConditionalFeedbackRatingScope })
                    }
                  >
                    <option value="general">{t('conditionalFeedback.ratingScope.general')}</option>
                    <option value="adult_only">
                      {t('conditionalFeedback.ratingScope.adult_only')}
                    </option>
                  </Select>
                </Field>
              )}
              <FieldError data-testid="cf-form-error">{error}</FieldError>
              <div className="wr-hindsight-form-actions">
                <Button
                  {...ctl}
                  appearance="primary"
                  data-testid="cf-save-rule-btn"
                  onClick={saveDraft}
                >
                  {t('conditionalFeedback.saveRuleBtn')}
                </Button>
                <Button {...SUBTLE_SM} data-testid="cf-cancel-rule-btn" onClick={close}>
                  {t('conditionalFeedback.cancelBtn')}
                </Button>
              </div>
            </div>
          )}
          {visible.length === 0 ? (
            <p className="wr-muted-hint" data-testid="cf-rules-empty">
              {t('conditionalFeedback.emptyHint')}
            </p>
          ) : (
            <div className="wr-hindsight-list" data-testid="cf-rules-list">
              {visible.map((r) => (
                <div key={r.id} className="wr-hindsight-card" data-testid={`cf-rule-card-${r.id}`}>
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
                        onChange={(_, d) =>
                          !readOnly &&
                          setRules(
                            allRules.map((x) => (x.id === r.id ? { ...x, enabled: d.checked } : x)),
                          )
                        }
                      />
                      <Button
                        {...SUBTLE_SM}
                        disabled={readOnly}
                        icon={<FluentIcon name="edit" />}
                        data-testid={`cf-edit-${r.id}`}
                        aria-label={t('conditionalFeedback.editRuleAria', { title: r.title })}
                        onClick={() => {
                          setDraft(makeDraft(r));
                          setError(null);
                        }}
                      />
                      <Button
                        {...SUBTLE_SM}
                        disabled={readOnly}
                        icon={<FluentIcon name="delete" />}
                        data-testid={`cf-delete-${r.id}`}
                        aria-label={t('conditionalFeedback.deleteRuleAria', { title: r.title })}
                        onClick={() => {
                          if (!readOnly) {
                            if (draft?.id === r.id) close();
                            setRules(allRules.filter((x) => x.id !== r.id));
                          }
                        }}
                      />
                    </div>
                  </div>
                  <p className="wr-hindsight-card__content">{r.instruction}</p>
                  <p className="wr-muted-hint">{formatMeta(r, t)}</p>
                </div>
              ))}
            </div>
          )}
        </SettingsCard>
      </SettingsExpander>
    </section>
  );
}

export default ConditionalFeedbackSection;
