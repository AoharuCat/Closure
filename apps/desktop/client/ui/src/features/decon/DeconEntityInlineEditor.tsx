import { useState } from 'react';
import type {
  DeconEffectiveEntity,
  DeconMutateEntityOverrideInput,
} from '@closure/shared-contracts';
import {
  Button,
  Combobox,
  FluentIcon,
  Input,
  Option,
  Select,
} from '../../shared/components/fluent';
import type { DeconTranslateFn } from './DeconCanonBrowserView';

export type DeconEntityType = DeconEffectiveEntity['type'];
export const DECON_ENTITY_TYPES: readonly DeconEntityType[] = [
  'person',
  'place',
  'item',
  'organization',
  'concept',
];

export interface DeconEntityInlineEditorProps {
  jobId: string;
  entity: DeconEffectiveEntity;
  mergeCandidates: readonly DeconEffectiveEntity[];
  canWrite: boolean;
  mutating: boolean;
  onMutate: (payload: DeconMutateEntityOverrideInput, successKey: string) => Promise<void>;
  onMerge: (source: DeconEffectiveEntity, targetName: string) => Promise<void>;
  t: DeconTranslateFn;
}

export function DeconEntityInlineEditor({
  jobId,
  entity,
  mergeCandidates,
  canWrite,
  mutating,
  onMutate,
  onMerge,
  t,
}: DeconEntityInlineEditorProps) {
  const [draftName, setDraftName] = useState(entity.canonicalName);
  const [draftType, setDraftType] = useState<DeconEntityType>(entity.type);
  const [newAlias, setNewAlias] = useState('');
  const [mergeTarget, setMergeTarget] = useState('');
  const sourceKey = entity.overrideState?.sourceCanonical ?? entity.canonicalName;
  const isIgnored = entity.overrideState?.ignored === true;
  const isOverridden = entity.overrideState?.overridden === true;
  const disabled = !canWrite || mutating;

  return (
    <div className="decon-entity-editor">
      <div className="decon-entity-editor-row">
        <Input
          size="small"
          value={draftName}
          disabled={disabled}
          placeholder={t('decon.entityDrawer.namePlaceholder')}
          onChange={(_e, data) => setDraftName(data.value)}
        />
        <Select
          size="small"
          value={draftType}
          disabled={disabled}
          onChange={(_e, data) => setDraftType(data.value as DeconEntityType)}
        >
          {DECON_ENTITY_TYPES.map((type) => (
            <option key={type} value={type}>
              {t(`decon.entityType.${type}`)}
            </option>
          ))}
        </Select>
        <Button
          size="small"
          appearance="primary"
          disabled={disabled || !draftName.trim()}
          onClick={() =>
            void onMutate(
              {
                jobId,
                action: 'upsert_rename',
                sourceCanonical: sourceKey,
                targetName: draftName.trim(),
                targetType: draftType,
              },
              'decon.entityDrawer.savedToast',
            )
          }
        >
          {t('decon.entityDrawer.saveRename')}
        </Button>
      </div>
      <div className="decon-entity-aliases">
        {entity.aliases.map((alias) => (
          <Button
            key={alias}
            size="small"
            appearance="subtle"
            className="decon-entity-alias-chip"
            icon={<FluentIcon name="close" />}
            iconPosition="after"
            disabled={disabled}
            onClick={() =>
              void onMutate(
                {
                  jobId,
                  action: 'upsert_alias_patch',
                  sourceCanonical: sourceKey,
                  addAliases: [],
                  removeAliases: [alias],
                },
                'decon.entityDrawer.savedToast',
              )
            }
          >
            {alias}
          </Button>
        ))}
        <Input
          size="small"
          value={newAlias}
          disabled={disabled}
          placeholder={t('decon.entityDrawer.aliasPlaceholder')}
          onChange={(_e, data) => setNewAlias(data.value)}
        />
        <Button
          size="small"
          appearance="secondary"
          disabled={disabled || !newAlias.trim()}
          onClick={() => {
            const alias = newAlias.trim();
            setNewAlias('');
            void onMutate(
              {
                jobId,
                action: 'upsert_alias_patch',
                sourceCanonical: sourceKey,
                addAliases: [alias],
                removeAliases: [],
              },
              'decon.entityDrawer.savedToast',
            );
          }}
        >
          {t('decon.entityDrawer.addAlias')}
        </Button>
      </div>
      <div className="decon-entity-editor-row">
        <Combobox
          size="small"
          disabled={disabled}
          placeholder={t('decon.entityDrawer.mergePlaceholder')}
          value={mergeTarget}
          onOptionSelect={(_e, data) => setMergeTarget(data.optionValue ?? '')}
          onChange={(e) => setMergeTarget(e.currentTarget.value)}
        >
          {mergeCandidates.map((cand) => (
            <Option key={cand.canonicalName} value={cand.canonicalName}>
              {cand.canonicalName}
            </Option>
          ))}
        </Combobox>
        <Button
          size="small"
          appearance="secondary"
          disabled={disabled || !mergeTarget.trim() || mergeTarget.trim() === entity.canonicalName}
          onClick={() => {
            const target = mergeTarget.trim();
            setMergeTarget('');
            void onMerge(entity, target);
          }}
        >
          {t('decon.entityDrawer.mergeAction')}
        </Button>
        <Button
          size="small"
          appearance="secondary"
          disabled={disabled}
          onClick={() =>
            void onMutate(
              {
                jobId,
                action: 'upsert_ignore',
                sourceCanonical: sourceKey,
                ignored: !isIgnored,
              },
              isIgnored ? 'decon.entityDrawer.restoredToast' : 'decon.entityDrawer.ignoredToast',
            )
          }
        >
          {t(isIgnored ? 'decon.entityDrawer.unignore' : 'decon.entityDrawer.ignore')}
        </Button>
        {isOverridden && (
          <Button
            size="small"
            appearance="subtle"
            disabled={disabled}
            onClick={() =>
              void onMutate(
                { jobId, action: 'reset_one', sourceCanonical: sourceKey },
                'decon.entityDrawer.resetOneToast',
              )
            }
          >
            {t('decon.entityDrawer.resetOne')}
          </Button>
        )}
      </div>
    </div>
  );
}
