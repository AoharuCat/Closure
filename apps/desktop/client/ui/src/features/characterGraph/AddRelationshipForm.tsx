import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Button, Combobox, Field, Input, Option, Select } from '../../shared/components/fluent';
import { DetailPane } from '../../shared/components/detail-pane';
import { buildCharacterChoiceLabelMap } from './characterDisplayLabels';
import type { AuthoredGraphEdge, GraphCommandController, GraphContext } from './domain/types';
import type { GraphCharacterChoices, GraphTranslator } from './uiTypes';
import { AlertBanner } from '../../shared/components/feedback';

const RELATION_TYPES = [
  'family',
  'alliance',
  'romance',
  'rivalry',
  'mentor',
  'secret',
  'debt',
  'organization',
  'custom',
] as const;
const POLARITIES = ['positive', 'negative', 'neutral', 'ambivalent'] as const;
export interface AddRelationshipDraft {
  edgeId: string;
  sourceNodeId: string;
  targetNodeId: string;
  relationType: AuthoredGraphEdge['relationType'];
  label: string;
  direction: 'outgoing' | 'incoming';
  actuality: 'established' | 'planned';
  strength: string;
  polarity: '' | NonNullable<AuthoredGraphEdge['polarity']>;
}
export interface AddRelationshipFormProps {
  context: GraphContext;
  characters: GraphCharacterChoices;
  characterChoiceLabels?: ReadonlyMap<string, string>;
  commands: GraphCommandController;
  draft: AddRelationshipDraft;
  submissionId?: string;
  onDraft(draft: AddRelationshipDraft | undefined): void;
  onSubmit(operationId: string, draft: AddRelationshipDraft): void;
  onSubmissionResult(operationId: string, status: string): void;
  onClose(): void;
  onRefresh(): Promise<void>;
  newOperationId(): string;
  t: GraphTranslator;
}

export function AddRelationshipForm({
  context,
  characters,
  characterChoiceLabels,
  commands,
  draft,
  submissionId,
  onDraft,
  onSubmit,
  onSubmissionResult,
  onClose,
  onRefresh,
  newOperationId,
  t,
}: AddRelationshipFormProps) {
  const [width, setWidth] = useState(360);
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const snapshot = useSyncExternalStore(
    commands.subscribe,
    commands.getSnapshot,
    commands.getSnapshot,
  );
  const operations = snapshot.operations.filter((item) => item.projectId === context.projectId);
  const unresolved = operations.some(
    (item) =>
      item.status === 'pending' ||
      item.status === 'unknown' ||
      (item.operationId === submissionId && item.status === 'not-found'),
  );
  const choices = characters.projectId === context.projectId ? characters.characters : [];
  const fallbackLabels = useMemo(
    () =>
      characterChoiceLabels
        ? undefined
        : buildCharacterChoiceLabelMap(
            [
              ...choices.map((item) => ({ id: item.card.id, name: item.card.name })),
              ...(characters.unmappedCharacters ?? []).map((card) => ({
                id: card.id,
                name: card.name,
              })),
            ],
            t,
          ),
    [characterChoiceLabels, choices, characters.unmappedCharacters, t],
  );
  const labelFor = (item: (typeof choices)[number]) =>
    characterChoiceLabels?.get(item.card.id) ?? fallbackLabels?.get(item.card.id) ?? item.card.name;
  const source = choices.find((item) => item.nodeId === draft.sourceNodeId);
  const targetChoices = choices.filter((item) => item.nodeId !== draft.sourceNodeId);
  const target = targetChoices.find((item) => item.nodeId === draft.targetNodeId);
  const writable = context.mode === 'authored' && Boolean(source);
  const disabled = !writable || busy || unresolved;
  const strengthValid =
    draft.strength === '' ||
    (Number.isFinite(Number(draft.strength)) &&
      Number(draft.strength) >= 0 &&
      Number(draft.strength) <= 10);
  const labelValid = draft.relationType !== 'custom' || Boolean(draft.label.trim());
  const filtered = targetChoices.filter((item) =>
    `${item.card.name} ${labelFor(item)}`.toLocaleLowerCase().includes(search.toLocaleLowerCase()),
  );
  const edit = (patch: Partial<AddRelationshipDraft>) => {
    onDraft({ ...draft, ...patch });
    setNotice(null);
  };
  const save = async () => {
    if (
      disabled ||
      !source ||
      !target ||
      source.nodeId === target.nodeId ||
      !strengthValid ||
      !labelValid
    )
      return;
    setBusy(true);
    setNotice(null);
    const operationId = newOperationId();
    try {
      onSubmit(operationId, draft);
      const outcome = await commands.execute({
        operationId,
        context,
        expectedSemanticRevision: context.semanticRevision,
        // An explicit UI action locator. The native owner still checks the actual command.
        authority: { kind: 'user', actionId: operationId },
        delta: {
          op: 'add-edge',
          edge: {
            id: draft.edgeId,
            from: draft.direction === 'outgoing' ? source.nodeId : target.nodeId,
            to: draft.direction === 'outgoing' ? target.nodeId : source.nodeId,
            relationType: draft.relationType,
            actuality: draft.actuality,
            locked: false,
            sourceRefs: [],
            ...(draft.label.trim() ? { label: draft.label.trim() } : {}),
            ...(draft.strength === '' ? {} : { strength: Number(draft.strength) }),
            ...(draft.polarity ? { polarity: draft.polarity } : {}),
          },
        },
      });
      onSubmissionResult(operationId, outcome.status);
      if (
        alive.current &&
        !commands.getSnapshot().operations.some((item) => item.operationId === operationId)
      )
        setNotice(
          outcome.status === 'applied'
            ? 'saved'
            : outcome.status === 'unknown'
              ? 'unknownResult'
              : outcome.status,
        );
    } catch {
      if (alive.current) setNotice('saveFailed');
    } finally {
      if (alive.current) setBusy(false);
    }
  };
  return (
    <DetailPane
      open
      onClose={onClose}
      label={t('addRelationship')}
      closeLabel={t('close')}
      resizeLabel={t('resize')}
      width={width}
      onResize={(delta) => setWidth((current) => Math.max(320, Math.min(520, current + delta)))}
      title={<h2>{t('addRelationship')}</h2>}
      meta={t('sourceCharacter', { name: source?.card.name ?? draft.sourceNodeId })}
    >
      {notice && <AlertBanner intent="info">{t(notice)}</AlertBanner>}
      {!writable && (
        <p>{t(context.mode !== 'authored' ? 'readOnly' : 'currentCharactersUnavailable')}</p>
      )}
      <Field
        label={t('targetCharacter')}
        validationMessage={
          draft.targetNodeId && !target ? t('currentCharactersUnavailable') : undefined
        }
      >
        <Combobox
          value={search || (target ? labelFor(target) : '')}
          selectedOptions={target ? [target.nodeId] : []}
          disabled={disabled}
          placeholder={t('searchCurrentCharacters')}
          onChange={(event) => {
            setSearch(event.target.value);
            if (draft.targetNodeId) edit({ targetNodeId: '' });
          }}
          onOptionSelect={(_, data) => {
            if (targetChoices.some((item) => item.nodeId === data.optionValue)) {
              edit({ targetNodeId: data.optionValue! });
              setSearch('');
            }
          }}
        >
          {filtered.map((item) => {
            const displayLabel = labelFor(item);
            return (
              <Option key={item.nodeId} value={item.nodeId} text={displayLabel}>
                {displayLabel}
              </Option>
            );
          })}
        </Combobox>
      </Field>
      {!filtered.length && <p>{t('noCurrentCharacterMatches')}</p>}
      <Field label={t('relationshipType')}>
        <Select
          value={draft.relationType}
          disabled={disabled}
          onChange={(_, data) => {
            const value = RELATION_TYPES.find((item) => item === data.value);
            if (value) edit({ relationType: value });
          }}
        >
          {RELATION_TYPES.map((value) => (
            <option key={value} value={value}>
              {t(`relation.${value}`)}
            </option>
          ))}
        </Select>
      </Field>
      <Field label={t('label')} required={draft.relationType === 'custom'}>
        <Input
          value={draft.label}
          maxLength={2048}
          disabled={disabled}
          onChange={(_, data) => edit({ label: data.value })}
        />
      </Field>
      <Field label={t('relationshipDirection')}>
        <Select
          value={draft.direction}
          disabled={disabled}
          onChange={(_, data) => {
            if (data.value === 'outgoing' || data.value === 'incoming')
              edit({ direction: data.value });
          }}
        >
          <option value="outgoing">{t('directionFromFocus')}</option>
          <option value="incoming">{t('directionToFocus')}</option>
        </Select>
      </Field>
      <Field label={t('actuality')}>
        <Select
          value={draft.actuality}
          disabled={disabled}
          onChange={(_, data) => {
            if (data.value === 'established' || data.value === 'planned')
              edit({ actuality: data.value });
          }}
        >
          <option value="established">{t('actualities.established')}</option>
          <option value="planned">{t('actualities.planned')}</option>
        </Select>
      </Field>
      <Field
        label={t('strength')}
        validationMessage={!strengthValid ? t('strengthRange') : undefined}
      >
        <Input
          type="number"
          min={0}
          max={10}
          value={draft.strength}
          placeholder={t('unset')}
          disabled={disabled}
          onChange={(_, data) => edit({ strength: data.value })}
        />
      </Field>
      <Field label={t('polarity')}>
        <Select
          value={draft.polarity}
          disabled={disabled}
          onChange={(_, data) => {
            if (data.value === '') edit({ polarity: '' });
            else {
              const value = POLARITIES.find((item) => item === data.value);
              if (value) edit({ polarity: value });
            }
          }}
        >
          <option value="">{t('unknown')}</option>
          {POLARITIES.map((value) => (
            <option key={value} value={value}>
              {t(`polarities.${value}`)}
            </option>
          ))}
        </Select>
      </Field>
      <p className="closure-character-graph__hint">{t('authorRelationshipOnly')}</p>
      <div className="closure-character-graph__actions">
        <Button
          appearance="primary"
          disabled={disabled || !target || !strengthValid || !labelValid}
          onClick={() => {
            void save();
          }}
        >
          {t('save')}
        </Button>
        <Button
          disabled={busy || unresolved}
          onClick={() => {
            onDraft(undefined);
            onClose();
          }}
        >
          {t('discard')}
        </Button>
        <Button
          disabled={busy || unresolved}
          onClick={() => {
            void onRefresh();
          }}
        >
          {t('refreshBeforeWrite')}
        </Button>
      </div>
    </DetailPane>
  );
}
