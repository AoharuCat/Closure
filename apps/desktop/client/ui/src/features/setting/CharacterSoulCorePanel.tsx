import { useMemo } from 'react';
import {
  isCharacterDesignSchoolId,
  resolveEffectiveCharacterSchools,
  type AssetCard,
  type CharacterAssetCard,
  type CharacterDesignSchoolId,
} from '@closure/shared-contracts';
import { Collapsible } from '../../shared/components/Collapsible';
import { Badge, Button, FluentIcon, Tooltip } from '../../shared/components/fluent';
import { PanelShell } from '../../shared/components/panel';
import { useAppStore } from '../../shared/store/appStore';
import { dispatchDeepCreativeHandoff } from '../../shared/utils/deepCreativeEntryBridge';
import { CHARACTER_SCHOOL_I18N_KEYS } from '../overview/CharacterDesignSchoolPicker';
import { isSandboxShowcaseMeta } from '../tour/sandboxGuard';
import {
  buildArcTypeEnumOptions,
  buildDesignSchoolEnumOptions,
  buildSoulCoreDeepDivePrompt,
  countFilledSoulCoreFields,
  DESIGN_SCHOOL_OPTION_I18N_KEYS,
  getRelatedGroupKeysForSchool,
  getSoulCraftPlaceholderKey,
  resolveSoulCraftFieldOrder,
  SOUL_CORE_FIELD_LABEL_KEYS,
  SOUL_CORE_FIELD_PATHS,
  SOUL_CORE_SCHOOL_GUIDE_KEYS,
  type SoulCoreTextField,
} from './characterSchoolUiModel';
import { groupLabelFor, type Translate } from './fieldSpec';
import { commitTextField, getPathValue } from './formCardOps';
import { FormSelectControl, FormTextControl } from './formControls';
import './characterSchoolCore.css';

export interface CharacterSoulCorePanelProps {
  card: CharacterAssetCard;
  readOnly?: boolean;
  isSandboxShowcase?: boolean;
  bookSchools?: readonly CharacterDesignSchoolId[];
  isPathAiUpdated?: (path: string) => boolean;
  onSave: (next: AssetCard | null) => void;
  onJumpToGroup?: (groupKey: string) => void;
  t: Translate;
}

export function CharacterSoulCorePanel({
  card,
  readOnly = false,
  isSandboxShowcase: isSandboxShowcaseProp,
  bookSchools: bookSchoolsProp,
  isPathAiUpdated,
  onSave,
  onJumpToGroup,
  t,
}: CharacterSoulCorePanelProps) {
  const storeBookSchools = useAppStore(
    (s) =>
      (
        s.creativeFields.creative_brief as
          | {
              creative_philosophy?: { characterDesignSchools?: readonly CharacterDesignSchoolId[] };
            }
          | undefined
      )?.creative_philosophy?.characterDesignSchools,
  );
  const currentProject = useAppStore((s) => s.currentProject);
  const isSandboxShowcase =
    isSandboxShowcaseProp ??
    (isSandboxShowcaseMeta(currentProject) || currentProject?.projectId === '00000');

  const bookSchools = bookSchoolsProp ?? storeBookSchools;
  const rawOverride = getPathValue(card, 'designSchoolOverride');
  const characterOverride = isCharacterDesignSchoolId(rawOverride) ? rawOverride : undefined;
  const effectiveSchools = useMemo(
    () =>
      resolveEffectiveCharacterSchools({
        bookSchools,
        characterOverride,
      }),
    [bookSchools, characterOverride],
  );
  const primarySchool = effectiveSchools[0];
  const schoolSource: 'override' | 'book' | 'none' = characterOverride
    ? 'override'
    : primarySchool
      ? 'book'
      : 'none';

  const designSchoolOptions = useMemo(() => buildDesignSchoolEnumOptions(t), [t]);
  const arcTypeOptions = useMemo(() => buildArcTypeEnumOptions(t), [t]);
  const { focusFields, secondaryFields } = useMemo(
    () => resolveSoulCraftFieldOrder(primarySchool),
    [primarySchool],
  );
  const relatedGroups = useMemo(() => getRelatedGroupKeysForSchool(primarySchool), [primarySchool]);
  const secondaryFilledCount = countFilledSoulCoreFields(card, secondaryFields);
  const effectiveReadOnly = readOnly || isSandboxShowcase;

  const badgeText = primarySchool ? t(CHARACTER_SCHOOL_I18N_KEYS[primarySchool].name) : null;
  const sourceText =
    schoolSource === 'override'
      ? t('settingPage.soulCore.sourceOverride')
      : schoolSource === 'book'
        ? t('settingPage.soulCore.sourceBook')
        : t('settingPage.soulCore.unsetMode');

  const handleAiDeepDive = () => {
    if (isSandboxShowcase) return;
    const schoolLabel = primarySchool
      ? t(DESIGN_SCHOOL_OPTION_I18N_KEYS[primarySchool])
      : t('settingPage.soulCore.unsetMode');
    dispatchDeepCreativeHandoff({
      target: 'leader_chat',
      sourceLabel: `${t('settingPage.soulCore.title')} · ${card.name}`,
      prompt: buildSoulCoreDeepDivePrompt({ card, schoolLabel, t }),
    });
  };

  const renderSoulTextField = (field: SoulCoreTextField) => {
    const path = SOUL_CORE_FIELD_PATHS[field];
    const label = t(SOUL_CORE_FIELD_LABEL_KEYS[field]);
    const placeholderKey = getSoulCraftPlaceholderKey(primarySchool, field);
    const aiUpdated = isPathAiUpdated?.(path) ?? false;
    return (
      <div
        key={path}
        className={`char-soul-core__field${aiUpdated ? ' is-ai-updated' : ''}`}
        data-soul-field={field}
        data-ai-updated-field={aiUpdated ? path : undefined}
      >
        <div className="card-form-field-label-row">
          <span className="card-form-field-label">{label}</span>
          {aiUpdated && (
            <span className="card-form-ai-field-tag">
              {t('settingLocksTimeline.aiSupplement.fieldUpdatedTag')}
            </span>
          )}
        </div>
        <FormTextControl
          multiline
          rows={2}
          label={label}
          value={getPathValue(card, path)}
          placeholder={placeholderKey ? t(placeholderKey) : undefined}
          readOnly={effectiveReadOnly}
          onCommit={(raw) => {
            onSave(commitTextField(card, path, raw));
          }}
        />
      </div>
    );
  };

  const schoolFieldLabel = t('settingPage.field.character.designSchoolOverride');
  const arcTypeFieldLabel = t('settingPage.field.character.soulCraft-arcType');
  const schoolAiUpdated = isPathAiUpdated?.('designSchoolOverride') ?? false;
  const arcTypeAiUpdated = isPathAiUpdated?.('soulCraft.arcType') ?? false;

  return (
    <PanelShell
      as="section"
      surface="chrome"
      fill={false}
      className="char-soul-core"
      data-testid="character-soul-core-panel"
      data-school-source={schoolSource}
      data-effective-school={primarySchool ?? ''}
    >
      <div className="char-soul-core__head">
        <div className="char-soul-core__title-group">
          <h3 className="char-soul-core__title">{t('settingPage.soulCore.title')}</h3>
          {badgeText && (
            <Badge
              size="small"
              shape="rounded"
              appearance="tint"
              color="brand"
              data-testid="soul-core-school-badge"
            >
              {badgeText}
            </Badge>
          )}
          <span className="char-soul-core__source" data-testid="soul-core-school-source">
            {sourceText}
          </span>
        </div>
        <Tooltip label={t('settingPage.soulCore.aiDeepDiveTooltip')} placement="bottom" multiline>
          <Button
            size="small"
            appearance="secondary"
            disabled={isSandboxShowcase}
            data-testid="soul-core-ai-deep-dive-btn"
            icon={<FluentIcon name="sparkle" />}
            onClick={handleAiDeepDive}
          >
            {t('settingPage.soulCore.aiDeepDiveBtn')}
          </Button>
        </Tooltip>
      </div>

      {primarySchool && (
        <p className="char-soul-core__guide" data-testid="soul-core-school-guide">
          {t(SOUL_CORE_SCHOOL_GUIDE_KEYS[primarySchool])}
        </p>
      )}

      <div className="char-soul-core__enum-row">
        <div
          className={`char-soul-core__field${schoolAiUpdated ? ' is-ai-updated' : ''}`}
          data-soul-field="designSchoolOverride"
          data-ai-updated-field={schoolAiUpdated ? 'designSchoolOverride' : undefined}
        >
          <div className="card-form-field-label-row">
            <span className="card-form-field-label">{schoolFieldLabel}</span>
            {schoolAiUpdated && (
              <span className="card-form-ai-field-tag">
                {t('settingLocksTimeline.aiSupplement.fieldUpdatedTag')}
              </span>
            )}
          </div>
          <FormSelectControl
            label={schoolFieldLabel}
            value={getPathValue(card, 'designSchoolOverride')}
            suggestions={[]}
            enumOptions={designSchoolOptions}
            emptyOptionLabel={t('settingPage.soulCore.followBookSchoolOption')}
            testId="soul-core-school-override-select"
            readOnly={effectiveReadOnly}
            t={t}
            onCommit={(raw) => {
              onSave(commitTextField(card, 'designSchoolOverride', raw));
            }}
          />
        </div>

        <div
          className={`char-soul-core__field${arcTypeAiUpdated ? ' is-ai-updated' : ''}`}
          data-soul-field="arcType"
          data-ai-updated-field={arcTypeAiUpdated ? 'soulCraft.arcType' : undefined}
        >
          <div className="card-form-field-label-row">
            <span className="card-form-field-label">{arcTypeFieldLabel}</span>
            {arcTypeAiUpdated && (
              <span className="card-form-ai-field-tag">
                {t('settingLocksTimeline.aiSupplement.fieldUpdatedTag')}
              </span>
            )}
          </div>
          <FormSelectControl
            label={arcTypeFieldLabel}
            value={getPathValue(card, 'soulCraft.arcType')}
            suggestions={[]}
            enumOptions={arcTypeOptions}
            emptyOptionLabel={t('settingPage.soulCore.arcTypeUnsetOption')}
            testId="soul-core-arc-type-select"
            readOnly={effectiveReadOnly}
            t={t}
            onCommit={(raw) => {
              onSave(commitTextField(card, 'soulCraft.arcType', raw));
            }}
          />
        </div>
      </div>

      <div className="char-soul-core__focus-fields" data-testid="soul-core-focus-fields">
        {focusFields.map(renderSoulTextField)}
      </div>

      <Collapsible
        className="char-soul-core__more"
        headerClassName="char-soul-core__more-header"
        bodyClassName="char-soul-core__more-body"
        chevron="start"
        chevronIcons={{ open: 'expand_more', closed: 'chevron_right' }}
        chevronClassName="char-soul-core__more-chevron"
        header={t('settingPage.soulCore.moreFieldsToggle', {
          filled: secondaryFilledCount,
          total: secondaryFields.length,
        })}
      >
        <div className="char-soul-core__secondary-fields" data-testid="soul-core-secondary-fields">
          {secondaryFields.map(renderSoulTextField)}
        </div>
        {relatedGroups.length > 0 && onJumpToGroup && (
          <div className="char-soul-core__related" data-testid="soul-core-related-groups">
            <span className="char-soul-core__related-label">
              {t('settingPage.soulCore.relatedGroupsLabel')}
            </span>
            {relatedGroups.map((groupKey) => (
              <Button
                key={groupKey}
                size="small"
                appearance="subtle"
                data-testid={`soul-core-jump-${groupKey}`}
                onClick={() => onJumpToGroup(groupKey)}
              >
                {groupLabelFor(groupKey, t)}
              </Button>
            ))}
          </div>
        )}
      </Collapsible>
    </PanelShell>
  );
}
