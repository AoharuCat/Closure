import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  masqueradeLayerSchema,
  masqueradeStatusSchema,
  type CharacterMasqueradeItem,
  type MasqueradeLayer,
  type MasqueradeStatus,
} from '@closure/shared-contracts';
import { Button, FluentIcon } from '../../shared/components/fluent';
import { SegmentedControl } from '../../shared/components/SegmentedControl';
import { registerCloseSaveParticipant } from '../../shared/hooks/closeSaveParticipants';
import { randomUUID } from '../../shared/util/id';
import type { Translate } from './fieldSpec';
import { FormChipsControl } from './formControls';

const MASQUERADE_DEBOUNCE_MS = 400;

export const MASQUERADE_LAYERS = masqueradeLayerSchema.options;
export const MASQUERADE_STATUSES = masqueradeStatusSchema.options;

export interface CharacterOption {
  id: string;
  name: string;
}

export interface MasqueradeIdentitySectionProps {
  items: unknown;
  currentCardId: string;
  otherCharacterCards: readonly CharacterOption[];
  episodeSuggestions?: ReadonlyArray<{ value: string; gloss: string }>;
  readOnly?: boolean;
  onChange: (next: CharacterMasqueradeItem[]) => void;
  t: Translate;
}

function normalizeStatus(raw: unknown): MasqueradeStatus {
  if (raw === 'tightly_hidden' || raw === 'hidden') return 'tightly_hidden';
  if (raw === 'suspected_tension' || raw === 'suspected') return 'suspected_tension';
  if (raw === 'revealed' || raw === 'exposed') return 'revealed';
  if (raw === 'feigned_death_retired') return 'feigned_death_retired';
  return 'tightly_hidden';
}

function normalizeLayer(raw: unknown): MasqueradeLayer {
  if (raw === 'surface_mundane' || raw === 'mid_alias' || raw === 'hidden_mastermind') {
    return raw;
  }
  return 'mid_alias';
}

function normalizeStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const el of raw) {
    if (typeof el !== 'string') continue;
    const trimmed = el.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function coerceMasqueradeItems(raw: unknown): CharacterMasqueradeItem[] {
  if (!Array.isArray(raw)) return [];
  const items: CharacterMasqueradeItem[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const obj = entry as Record<string, unknown>;
    const personaId =
      typeof obj.personaId === 'string' && obj.personaId.trim().length > 0
        ? obj.personaId.trim()
        : `persona-${i + 1}`;
    const codename =
      typeof obj.codename === 'string' && obj.codename.trim().length > 0
        ? obj.codename.trim()
        : personaId;
    const publicMask =
      typeof obj.publicMask === 'string' && obj.publicMask.trim().length > 0
        ? obj.publicMask
        : undefined;
    const unmaskCondition =
      typeof obj.unmaskCondition === 'string' && obj.unmaskCondition.trim().length > 0
        ? obj.unmaskCondition
        : undefined;
    const plannedRevealEpisodeRef =
      typeof obj.plannedRevealEpisodeRef === 'string' &&
      obj.plannedRevealEpisodeRef.trim().length > 0
        ? obj.plannedRevealEpisodeRef
        : undefined;
    items.push({
      personaId,
      codename,
      layer: normalizeLayer(obj.layer),
      ...(publicMask !== undefined ? { publicMask } : {}),
      isolationAnchors: normalizeStringArray(obj.isolationAnchors),
      knownByCharacterIds: normalizeStringArray(obj.knownByCharacterIds),
      status: normalizeStatus(obj.status),
      ...(unmaskCondition !== undefined ? { unmaskCondition } : {}),
      ...(plannedRevealEpisodeRef !== undefined ? { plannedRevealEpisodeRef } : {}),
    });
  }
  return items;
}

function normalizeMasqueradeForEmit(
  list: readonly CharacterMasqueradeItem[],
): CharacterMasqueradeItem[] {
  return list.map((item) => {
    const merged: CharacterMasqueradeItem = { ...item };
    if (!merged.publicMask?.trim()) delete merged.publicMask;
    if (!merged.unmaskCondition?.trim()) delete merged.unmaskCondition;
    if (!merged.plannedRevealEpisodeRef?.trim()) delete merged.plannedRevealEpisodeRef;
    return merged;
  });
}

function RequiredTextInput({
  value,
  placeholder,
  ariaLabel,
  disabled,
  dataAttr,
  onChangeDebounced,
  onCommitImmediate,
  onFlush,
}: {
  value: string;
  placeholder?: string;
  ariaLabel: string;
  disabled?: boolean;
  dataAttr?: string;
  onChangeDebounced: (next: string) => void;
  onCommitImmediate: (next: string) => void;
  onFlush: () => void;
}) {
  const [draft, setDraft] = useState(value);
  const focusedRef = useRef(false);
  const composingRef = useRef(false);
  useEffect(() => {
    if (focusedRef.current || composingRef.current) return;
    setDraft(value);
  }, [value]);

  return (
    <input
      type="text"
      className="card-form-subcard-input"
      value={draft}
      placeholder={placeholder}
      aria-label={ariaLabel}
      disabled={disabled}
      data-masquerade-field={dataAttr}
      onFocus={() => {
        focusedRef.current = true;
      }}
      onCompositionStart={() => {
        composingRef.current = true;
      }}
      onCompositionEnd={(e) => {
        composingRef.current = false;
        const trimmed = e.currentTarget.value.trim();
        if (trimmed) {
          onChangeDebounced(trimmed);
        }
      }}
      onChange={(e) => {
        const next = e.target.value;
        setDraft(next);
        if (composingRef.current || (e.nativeEvent as InputEvent).isComposing) return;
        const trimmed = next.trim();
        if (trimmed) {
          onChangeDebounced(trimmed);
        }
      }}
      onBlur={() => {
        focusedRef.current = false;
        composingRef.current = false;
        const trimmed = draft.trim();
        if (!trimmed) {
          setDraft(value);
          onFlush();
          return;
        }
        onCommitImmediate(trimmed);
      }}
    />
  );
}

export function MasqueradeIdentitySection({
  items: rawItems,
  currentCardId,
  otherCharacterCards,
  episodeSuggestions = [],
  readOnly = false,
  onChange,
  t,
}: MasqueradeIdentitySectionProps) {
  const incomingItems = coerceMasqueradeItems(rawItems);
  const incomingCanonical = JSON.stringify(incomingItems);
  const [items, setItems] = useState<CharacterMasqueradeItem[]>(() => incomingItems);
  const itemsRef = useRef<CharacterMasqueradeItem[]>(items);
  itemsRef.current = items;
  const lastSyncedCanonicalRef = useRef<string>(incomingCanonical);
  const dirtyRef = useRef(false);
  const composingCountRef = useRef(0);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const participantId = useId();

  const clearDebounce = useCallback(() => {
    if (debounceTimerRef.current !== null) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
  }, []);

  const flushPending = useCallback(() => {
    clearDebounce();
    if (!dirtyRef.current || readOnlyRef.current) return;
    dirtyRef.current = false;
    const normalized = normalizeMasqueradeForEmit(itemsRef.current);
    itemsRef.current = normalized;
    setItems(normalized);
    const nextCanonical = JSON.stringify(normalized);
    if (nextCanonical === lastSyncedCanonicalRef.current) return;
    lastSyncedCanonicalRef.current = nextCanonical;
    onChangeRef.current(normalized);
  }, [clearDebounce]);

  const scheduleFlush = useCallback(() => {
    clearDebounce();
    if (composingCountRef.current > 0) return;
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null;
      if (composingCountRef.current > 0) return;
      flushPending();
    }, MASQUERADE_DEBOUNCE_MS);
  }, [clearDebounce, flushPending]);

  useEffect(() => {
    if (incomingCanonical === lastSyncedCanonicalRef.current) return;
    if (dirtyRef.current || composingCountRef.current > 0) return;
    lastSyncedCanonicalRef.current = incomingCanonical;
    itemsRef.current = incomingItems;
    setItems(incomingItems);
  }, [incomingCanonical, incomingItems]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (readOnlyRef.current) return;
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
        flushPending();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    const unregister = registerCloseSaveParticipant(`masquerade:${participantId}`, {
      labelKey: 'settingPage.title',
      prepare: async () => {
        flushPending();
      },
      discard: () => {
        clearDebounce();
        dirtyRef.current = false;
      },
    });
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      unregister();
      flushPending();
    };
  }, [clearDebounce, flushPending, participantId]);

  const episodeListId = useId();
  const candidates = otherCharacterCards.filter((c) => c.id !== currentCardId);
  const candidateMap = new Map(candidates.map((c) => [c.id, c.name]));

  const handleAdd = () => {
    if (readOnly) return;
    clearDebounce();
    dirtyRef.current = false;
    const base = normalizeMasqueradeForEmit(itemsRef.current);
    const nextIndex = base.length + 1;
    const newItem: CharacterMasqueradeItem = {
      personaId: `masq-${randomUUID().slice(0, 8)}`,
      codename: `${t('settingLocksTimeline.masquerade.unnamed')} ${nextIndex}`,
      layer: 'mid_alias',
      isolationAnchors: [],
      knownByCharacterIds: [],
      status: 'tightly_hidden',
    };
    const next = [...base, newItem];
    itemsRef.current = next;
    setItems(next);
    lastSyncedCanonicalRef.current = JSON.stringify(next);
    onChange(next);
  };

  const applyItemPatch = (
    personaId: string,
    patch: Partial<CharacterMasqueradeItem>,
    mode: 'immediate' | 'debounced',
  ) => {
    if (readOnly) return;
    const next = itemsRef.current.map((item) =>
      item.personaId === personaId ? { ...item, ...patch } : item,
    );
    itemsRef.current = next;
    setItems(next);
    dirtyRef.current = true;
    if (mode === 'immediate') {
      flushPending();
    } else {
      scheduleFlush();
    }
  };

  const removeItem = (personaId: string) => {
    if (readOnly) return;
    clearDebounce();
    dirtyRef.current = false;
    const next = normalizeMasqueradeForEmit(itemsRef.current).filter(
      (item) => item.personaId !== personaId,
    );
    itemsRef.current = next;
    setItems(next);
    lastSyncedCanonicalRef.current = JSON.stringify(next);
    onChange(next);
  };

  const toggleKnownBy = (item: CharacterMasqueradeItem, charId: string) => {
    if (readOnly) return;
    const exists = item.knownByCharacterIds.includes(charId);
    const nextIds = exists
      ? item.knownByCharacterIds.filter((id) => id !== charId)
      : [...item.knownByCharacterIds, charId];
    applyItemPatch(item.personaId, { knownByCharacterIds: nextIds }, 'immediate');
  };

  const handleTextCompositionStart = () => {
    composingCountRef.current += 1;
    clearDebounce();
  };

  const handleTextCompositionEnd = () => {
    composingCountRef.current = Math.max(0, composingCountRef.current - 1);
    if (dirtyRef.current) {
      scheduleFlush();
    }
  };

  return (
    <section className="card-form-sect card-form-sect-masquerade" data-card-form-masquerade>
      <div className="card-form-custom-head">
        <div className="card-form-custom-title-wrap">
          <span className="card-form-sect-title">
            {t('settingLocksTimeline.masquerade.sectionTitle')}
          </span>
          {items.length > 0 && <span className="card-form-rel-count">{items.length}</span>}
          <span className="card-form-custom-hint">
            {t('settingLocksTimeline.masquerade.sectionHint')}
          </span>
        </div>
        {items.length > 0 && !readOnly && (
          <Button
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="add" />}
            data-masquerade-add
            onClick={handleAdd}
          >
            {t('settingLocksTimeline.masquerade.addAnother')}
          </Button>
        )}
      </div>

      {episodeSuggestions.length > 0 && (
        <datalist id={episodeListId}>
          {episodeSuggestions.map((ep) => (
            <option key={ep.value} value={ep.value} label={ep.gloss} />
          ))}
        </datalist>
      )}

      {items.length === 0 ? (
        <div className="card-form-subcard-empty">
          <Button
            size="small"
            appearance="secondary"
            disabled={readOnly}
            data-masquerade-add
            onClick={handleAdd}
          >
            {t('settingLocksTimeline.masquerade.emptyAddCta')}
          </Button>
        </div>
      ) : (
        <div className="card-form-subcard-list">
          {items.map((item) => {
            const orphanIds = item.knownByCharacterIds.filter((id) => !candidateMap.has(id));
            return (
              <div
                key={item.personaId}
                className={`card-form-subcard card-form-subcard--status-${item.status}`}
                data-masquerade-item={item.personaId}
              >
                <div className="card-form-subcard-top">
                  <div className="card-form-subcard-field card-form-subcard-field--grow">
                    <span className="card-form-field-label">
                      {t('settingLocksTimeline.masquerade.codenameLabel')}
                    </span>
                    <RequiredTextInput
                      value={item.codename}
                      placeholder={t('settingLocksTimeline.masquerade.codenamePlaceholder')}
                      ariaLabel={t('settingLocksTimeline.masquerade.codenameLabel')}
                      disabled={readOnly}
                      dataAttr="codename"
                      onChangeDebounced={(codename) => {
                        applyItemPatch(item.personaId, { codename }, 'debounced');
                      }}
                      onCommitImmediate={(codename) => {
                        applyItemPatch(item.personaId, { codename }, 'immediate');
                      }}
                      onFlush={flushPending}
                    />
                  </div>
                  {!readOnly && (
                    <Button
                      size="small"
                      appearance="subtle"
                      icon={<FluentIcon name="delete" />}
                      aria-label={t('settingLocksTimeline.masquerade.removeAria', {
                        name: item.codename,
                      })}
                      data-masquerade-remove={item.personaId}
                      onClick={() => {
                        removeItem(item.personaId);
                      }}
                    >
                      {t('settingLocksTimeline.masquerade.removeBtn')}
                    </Button>
                  )}
                </div>

                <div className="card-form-subcard-row">
                  <div className="card-form-subcard-field">
                    <span className="card-form-field-label">
                      {t('settingLocksTimeline.masquerade.layerLabel')}
                    </span>
                    <SegmentedControl<MasqueradeLayer>
                      variant="unstyled"
                      className="card-form-pill-group"
                      optionClassName="card-form-pill-btn"
                      activeOptionClassName="is-checked"
                      aria-label={t('settingLocksTimeline.masquerade.layerLabel')}
                      disabled={readOnly}
                      value={item.layer}
                      onChange={(layer) => {
                        applyItemPatch(item.personaId, { layer }, 'immediate');
                      }}
                      options={MASQUERADE_LAYERS.map((layer) => ({
                        value: layer,
                        label: t(`settingLocksTimeline.masquerade.layer.${layer}`),
                        buttonProps: { 'data-masquerade-layer': layer },
                      }))}
                    />
                  </div>

                  <div className="card-form-subcard-field">
                    <span className="card-form-field-label">
                      {t('settingLocksTimeline.masquerade.statusLabel')}
                    </span>
                    <SegmentedControl<MasqueradeStatus>
                      variant="unstyled"
                      className="card-form-pill-group"
                      optionClassName="card-form-pill-btn"
                      activeOptionClassName="is-checked"
                      aria-label={t('settingLocksTimeline.masquerade.statusLabel')}
                      disabled={readOnly}
                      value={item.status}
                      onChange={(st) => {
                        applyItemPatch(item.personaId, { status: st }, 'immediate');
                      }}
                      options={MASQUERADE_STATUSES.map((st) => ({
                        value: st,
                        className: `card-form-pill-btn--${st}`,
                        label: t(`settingLocksTimeline.masquerade.status.${st}`),
                        buttonProps: { 'data-masquerade-status': st },
                      }))}
                    />
                  </div>
                </div>

                <div className="card-form-subcard-field">
                  <span className="card-form-field-label">
                    {t('settingLocksTimeline.masquerade.publicMaskLabel')}
                  </span>
                  <input
                    type="text"
                    className="card-form-subcard-input"
                    aria-label={t('settingLocksTimeline.masquerade.publicMaskLabel')}
                    placeholder={t('settingLocksTimeline.masquerade.publicMaskPlaceholder')}
                    value={item.publicMask ?? ''}
                    disabled={readOnly}
                    data-masquerade-field="publicMask"
                    onCompositionStart={handleTextCompositionStart}
                    onCompositionEnd={handleTextCompositionEnd}
                    onChange={(e) => {
                      applyItemPatch(item.personaId, { publicMask: e.target.value }, 'debounced');
                    }}
                    onBlur={flushPending}
                  />
                </div>

                <div className="card-form-subcard-field">
                  <div className="card-form-subcard-label-row">
                    <span className="card-form-field-label">
                      {t('settingLocksTimeline.masquerade.knownByLabel')}
                    </span>
                    {item.knownByCharacterIds.length > 0 && (
                      <span className="card-form-subcard-count">
                        {t('settingLocksTimeline.masquerade.knownByCount', {
                          count: item.knownByCharacterIds.length,
                        })}
                      </span>
                    )}
                  </div>
                  {candidates.length === 0 && orphanIds.length === 0 ? (
                    <span className="card-form-subcard-muted">
                      {t('settingLocksTimeline.masquerade.knownByEmptyHint')}
                    </span>
                  ) : (
                    <div
                      className="card-form-knownby-grid"
                      role="group"
                      aria-label={t('settingLocksTimeline.masquerade.knownByLabel')}
                    >
                      {candidates.map((char) => {
                        const selected = item.knownByCharacterIds.includes(char.id);
                        const mark = selected ? 'check' : 'add';
                        return (
                          <button
                            key={char.id}
                            type="button"
                            aria-pressed={selected}
                            disabled={readOnly}
                            className={`card-form-knownby-chip${selected ? ' is-selected' : ''}`}
                            data-masquerade-known-by={char.id}
                            onClick={() => toggleKnownBy(item, char.id)}
                          >
                            <span className="card-form-knownby-mark" aria-hidden="true">
                              <FluentIcon name={mark} width={12} height={12} />
                            </span>
                            <span>{char.name}</span>
                          </button>
                        );
                      })}
                      {orphanIds.map((orphanId) => (
                        <button
                          key={orphanId}
                          type="button"
                          aria-pressed={true}
                          disabled={readOnly}
                          className="card-form-knownby-chip is-selected is-orphan"
                          data-masquerade-known-by={orphanId}
                          onClick={() => toggleKnownBy(item, orphanId)}
                        >
                          <span className="card-form-knownby-mark" aria-hidden="true">
                            <FluentIcon name="check" width={12} height={12} />
                          </span>
                          <span>{orphanId}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <div className="card-form-subcard-field">
                  <span className="card-form-field-label">
                    {t('settingLocksTimeline.masquerade.isolationAnchorsLabel')}
                  </span>
                  <FormChipsControl
                    label={t('settingLocksTimeline.masquerade.isolationAnchorsLabel')}
                    value={item.isolationAnchors}
                    disabled={readOnly}
                    t={t}
                    onAdd={(anchor) => {
                      const trimmed = anchor.trim();
                      const current = itemsRef.current.find((x) => x.personaId === item.personaId);
                      const baseAnchors = current?.isolationAnchors ?? item.isolationAnchors;
                      if (!trimmed || baseAnchors.includes(trimmed)) return;
                      applyItemPatch(
                        item.personaId,
                        { isolationAnchors: [...baseAnchors, trimmed] },
                        'immediate',
                      );
                    }}
                    onRemove={(anchor) => {
                      const current = itemsRef.current.find((x) => x.personaId === item.personaId);
                      const baseAnchors = current?.isolationAnchors ?? item.isolationAnchors;
                      applyItemPatch(
                        item.personaId,
                        { isolationAnchors: baseAnchors.filter((x) => x !== anchor) },
                        'immediate',
                      );
                    }}
                  />
                </div>

                <div className="card-form-subcard-row">
                  <div className="card-form-subcard-field card-form-subcard-field--grow">
                    <span className="card-form-field-label">
                      {t('settingLocksTimeline.masquerade.unmaskConditionLabel')}
                    </span>
                    <input
                      type="text"
                      className="card-form-subcard-input"
                      aria-label={t('settingLocksTimeline.masquerade.unmaskConditionLabel')}
                      placeholder={t('settingLocksTimeline.masquerade.unmaskConditionPlaceholder')}
                      value={item.unmaskCondition ?? ''}
                      disabled={readOnly}
                      data-masquerade-field="unmaskCondition"
                      onCompositionStart={handleTextCompositionStart}
                      onCompositionEnd={handleTextCompositionEnd}
                      onChange={(e) => {
                        applyItemPatch(
                          item.personaId,
                          { unmaskCondition: e.target.value },
                          'debounced',
                        );
                      }}
                      onBlur={flushPending}
                    />
                  </div>
                  <div className="card-form-subcard-field">
                    <span className="card-form-field-label">
                      {t('settingLocksTimeline.masquerade.plannedRevealLabel')}
                    </span>
                    <input
                      type="text"
                      className="card-form-subcard-input"
                      list={episodeSuggestions.length > 0 ? episodeListId : undefined}
                      aria-label={t('settingLocksTimeline.masquerade.plannedRevealLabel')}
                      placeholder={t('settingLocksTimeline.masquerade.plannedRevealPlaceholder')}
                      value={item.plannedRevealEpisodeRef ?? ''}
                      disabled={readOnly}
                      data-masquerade-field="plannedRevealEpisodeRef"
                      onCompositionStart={handleTextCompositionStart}
                      onCompositionEnd={handleTextCompositionEnd}
                      onChange={(e) => {
                        applyItemPatch(
                          item.personaId,
                          { plannedRevealEpisodeRef: e.target.value },
                          'debounced',
                        );
                      }}
                      onBlur={flushPending}
                    />
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
