import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  suppressionModeSchema,
  type GoldenFingerSuppressionArc,
  type SuppressionMode,
} from '@closure/shared-contracts';
import { Button, FluentIcon } from '../../shared/components/fluent';
import { SegmentedControl } from '../../shared/components/SegmentedControl';
import { registerCloseSaveParticipant } from '../../shared/hooks/closeSaveParticipants';
import { randomUUID } from '../../shared/util/id';
import type { Translate } from './fieldSpec';
import { FormChipsControl } from './formControls';
import { InlineNotice } from '../../shared/components/feedback';

const SUPPRESSION_DEBOUNCE_MS = 400;

export const SUPPRESSION_MODES = suppressionModeSchema.options;

export interface SuppressionArcSectionProps {
  arcs: unknown;
  episodeSuggestions?: ReadonlyArray<{ value: string; gloss: string }>;
  readOnly?: boolean;
  onChange: (next: GoldenFingerSuppressionArc[]) => void;
  t: Translate;
}

function normalizeSuppressionMode(raw: unknown): SuppressionMode {
  if (
    raw === 'full_seal' ||
    raw === 'downgraded_subaccount' ||
    raw === 'backlash_inverted' ||
    raw === 'stolen_contested'
  ) {
    return raw;
  }
  return 'full_seal';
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

export function coerceSuppressionArcs(raw: unknown): GoldenFingerSuppressionArc[] {
  if (!Array.isArray(raw)) return [];
  const arcs: GoldenFingerSuppressionArc[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const obj = entry as Record<string, unknown>;
    const arcId =
      typeof obj.arcId === 'string' && obj.arcId.trim().length > 0
        ? obj.arcId.trim()
        : `arc-${i + 1}`;
    const title =
      typeof obj.title === 'string' && obj.title.trim().length > 0 ? obj.title.trim() : arcId;
    const currentlyActive = obj.currentlyActive === true || obj.active === true;
    const volumeIndex =
      typeof obj.volumeIndex === 'number' &&
      Number.isInteger(obj.volumeIndex) &&
      obj.volumeIndex >= 1
        ? obj.volumeIndex
        : undefined;
    const optStr = (v: unknown) => (typeof v === 'string' && v.trim().length > 0 ? v : undefined);

    arcs.push({
      arcId,
      title,
      currentlyActive,
      ...(typeof obj.active === 'boolean' ? { active: obj.active } : {}),
      ...(volumeIndex !== undefined ? { volumeIndex } : {}),
      ...(optStr(obj.phaseRef) !== undefined ? { phaseRef: optStr(obj.phaseRef) } : {}),
      ...(optStr(obj.fromEpisodeId) !== undefined
        ? { fromEpisodeId: optStr(obj.fromEpisodeId) }
        : {}),
      ...(optStr(obj.toEpisodeId) !== undefined ? { toEpisodeId: optStr(obj.toEpisodeId) } : {}),
      ...(optStr(obj.triggerCondition) !== undefined
        ? { triggerCondition: optStr(obj.triggerCondition) }
        : {}),
      suppressionMode: normalizeSuppressionMode(obj.suppressionMode),
      forbiddenCapabilities: normalizeStringArray(obj.forbiddenCapabilities),
      ...(optStr(obj.protagonistFallbackMeans) !== undefined
        ? { protagonistFallbackMeans: optStr(obj.protagonistFallbackMeans) }
        : {}),
      ...(optStr(obj.breakthroughCondition) !== undefined
        ? { breakthroughCondition: optStr(obj.breakthroughCondition) }
        : {}),
      ...(optStr(obj.postEvolutionNote) !== undefined
        ? { postEvolutionNote: optStr(obj.postEvolutionNote) }
        : {}),
    });
  }
  return arcs;
}

function normalizeSuppressionArcsForEmit(
  list: readonly GoldenFingerSuppressionArc[],
): GoldenFingerSuppressionArc[] {
  return list.map((arc) => {
    const merged: GoldenFingerSuppressionArc = { ...arc };
    if (!merged.fromEpisodeId?.trim()) delete merged.fromEpisodeId;
    if (!merged.toEpisodeId?.trim()) delete merged.toEpisodeId;
    if (!merged.triggerCondition?.trim()) delete merged.triggerCondition;
    if (!merged.protagonistFallbackMeans?.trim()) delete merged.protagonistFallbackMeans;
    if (!merged.breakthroughCondition?.trim()) delete merged.breakthroughCondition;
    if (!merged.postEvolutionNote?.trim()) delete merged.postEvolutionNote;
    if (merged.volumeIndex === undefined || Number.isNaN(merged.volumeIndex)) {
      delete merged.volumeIndex;
    }
    return merged;
  });
}

function RequiredTitleInput({
  value,
  placeholder,
  ariaLabel,
  disabled,
  onChangeDebounced,
  onCommitImmediate,
  onFlush,
}: {
  value: string;
  placeholder?: string;
  ariaLabel: string;
  disabled?: boolean;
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
      data-suppression-field="title"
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

function VolumeIndexInput({
  value,
  ariaLabel,
  disabled,
  onChangeDebounced,
  onCommitImmediate,
}: {
  value: number | undefined;
  ariaLabel: string;
  disabled?: boolean;
  onChangeDebounced: (next: number | undefined) => void;
  onCommitImmediate: (next: number | undefined) => void;
}) {
  const [draft, setDraft] = useState(value === undefined ? '' : String(value));
  const focusedRef = useRef(false);
  useEffect(() => {
    if (focusedRef.current) return;
    setDraft(value === undefined ? '' : String(value));
  }, [value]);

  const parseVolume = (rawText: string): { valid: boolean; parsed: number | undefined } => {
    const raw = rawText.trim();
    if (!raw) return { valid: true, parsed: undefined };
    const parsed = Number.parseInt(raw, 10);
    if (Number.isInteger(parsed) && parsed >= 1) return { valid: true, parsed };
    return { valid: false, parsed: undefined };
  };

  return (
    <input
      type="number"
      min={1}
      step={1}
      className="card-form-subcard-input"
      aria-label={ariaLabel}
      value={draft}
      disabled={disabled}
      data-suppression-field="volumeIndex"
      onFocus={() => {
        focusedRef.current = true;
      }}
      onChange={(e) => {
        const nextText = e.target.value;
        setDraft(nextText);
        const res = parseVolume(nextText);
        if (res.valid) {
          onChangeDebounced(res.parsed);
        }
      }}
      onBlur={() => {
        focusedRef.current = false;
        const res = parseVolume(draft);
        if (!res.valid) {
          setDraft(value === undefined ? '' : String(value));
          onCommitImmediate(value);
          return;
        }
        setDraft(res.parsed === undefined ? '' : String(res.parsed));
        onCommitImmediate(res.parsed);
      }}
    />
  );
}

export function SuppressionArcSection({
  arcs: rawArcs,
  episodeSuggestions = [],
  readOnly = false,
  onChange,
  t,
}: SuppressionArcSectionProps) {
  const incomingArcs = coerceSuppressionArcs(rawArcs);
  const incomingCanonical = JSON.stringify(incomingArcs);
  const [arcs, setArcs] = useState<GoldenFingerSuppressionArc[]>(() => incomingArcs);
  const arcsRef = useRef<GoldenFingerSuppressionArc[]>(arcs);
  arcsRef.current = arcs;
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
    const normalized = normalizeSuppressionArcsForEmit(arcsRef.current);
    arcsRef.current = normalized;
    setArcs(normalized);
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
    }, SUPPRESSION_DEBOUNCE_MS);
  }, [clearDebounce, flushPending]);

  useEffect(() => {
    if (incomingCanonical === lastSyncedCanonicalRef.current) return;
    if (dirtyRef.current || composingCountRef.current > 0) return;
    lastSyncedCanonicalRef.current = incomingCanonical;
    arcsRef.current = incomingArcs;
    setArcs(incomingArcs);
  }, [incomingCanonical, incomingArcs]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (readOnlyRef.current) return;
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
        flushPending();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    const unregister = registerCloseSaveParticipant(`suppression:${participantId}`, {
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
  const anyActive = arcs.some((a) => a.currentlyActive || a.active);

  const handleAdd = () => {
    if (readOnly) return;
    clearDebounce();
    dirtyRef.current = false;
    const base = normalizeSuppressionArcsForEmit(arcsRef.current);
    const nextIndex = base.length + 1;
    const newArc: GoldenFingerSuppressionArc = {
      arcId: `supp-${randomUUID().slice(0, 8)}`,
      title: `${t('settingLocksTimeline.suppression.unnamed')} ${nextIndex}`,
      currentlyActive: false,
      suppressionMode: 'full_seal',
      forbiddenCapabilities: [],
    };
    const next = [...base, newArc];
    arcsRef.current = next;
    setArcs(next);
    lastSyncedCanonicalRef.current = JSON.stringify(next);
    onChange(next);
  };

  const applyArcPatch = (
    arcId: string,
    patch: Partial<GoldenFingerSuppressionArc>,
    mode: 'immediate' | 'debounced',
  ) => {
    if (readOnly) return;
    const next = arcsRef.current.map((arc) => (arc.arcId === arcId ? { ...arc, ...patch } : arc));
    arcsRef.current = next;
    setArcs(next);
    dirtyRef.current = true;
    if (mode === 'immediate') {
      flushPending();
    } else {
      scheduleFlush();
    }
  };

  const removeArc = (arcId: string) => {
    if (readOnly) return;
    clearDebounce();
    dirtyRef.current = false;
    const next = normalizeSuppressionArcsForEmit(arcsRef.current).filter(
      (arc) => arc.arcId !== arcId,
    );
    arcsRef.current = next;
    setArcs(next);
    lastSyncedCanonicalRef.current = JSON.stringify(next);
    onChange(next);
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
    <section className="card-form-sect card-form-sect-suppression" data-card-form-suppression>
      <div className="card-form-custom-head">
        <div className="card-form-custom-title-wrap">
          <span className="card-form-sect-title">
            {t('settingLocksTimeline.suppression.sectionTitle')}
          </span>
          {arcs.length > 0 && <span className="card-form-rel-count">{arcs.length}</span>}
          <span className="card-form-custom-hint">
            {t('settingLocksTimeline.suppression.sectionHint')}
          </span>
        </div>
        {arcs.length > 0 && !readOnly && (
          <Button
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="add" />}
            data-suppression-add
            onClick={handleAdd}
          >
            {t('settingLocksTimeline.suppression.addAnother')}
          </Button>
        )}
      </div>

      {anyActive && (
        <InlineNotice
          intent="neutral"
          compact
          animated={false}
          className="card-form-suppression-banner"
          role="status"
          data-suppression-active-banner
        >
          <FluentIcon name="warning" />
          <span>{t('settingLocksTimeline.suppression.activeBanner')}</span>
        </InlineNotice>
      )}

      {episodeSuggestions.length > 0 && (
        <datalist id={episodeListId}>
          {episodeSuggestions.map((ep) => (
            <option key={ep.value} value={ep.value} label={ep.gloss} />
          ))}
        </datalist>
      )}

      {arcs.length === 0 ? (
        <div className="card-form-subcard-empty">
          <Button
            size="small"
            appearance="secondary"
            disabled={readOnly}
            data-suppression-add
            onClick={handleAdd}
          >
            {t('settingLocksTimeline.suppression.emptyAddCta')}
          </Button>
        </div>
      ) : (
        <div className="card-form-subcard-list">
          {arcs.map((arc) => {
            const isActive = Boolean(arc.currentlyActive || arc.active);
            return (
              <div
                key={arc.arcId}
                className={`card-form-subcard${isActive ? ' card-form-subcard--active-arc' : ''}`}
                data-suppression-item={arc.arcId}
              >
                <div className="card-form-subcard-top">
                  <div className="card-form-subcard-field card-form-subcard-field--grow">
                    <span className="card-form-field-label">
                      {t('settingLocksTimeline.suppression.titleLabel')}
                    </span>
                    <RequiredTitleInput
                      value={arc.title}
                      placeholder={t('settingLocksTimeline.suppression.titlePlaceholder')}
                      ariaLabel={t('settingLocksTimeline.suppression.titleLabel')}
                      disabled={readOnly}
                      onChangeDebounced={(title) => {
                        applyArcPatch(arc.arcId, { title }, 'debounced');
                      }}
                      onCommitImmediate={(title) => {
                        applyArcPatch(arc.arcId, { title }, 'immediate');
                      }}
                      onFlush={flushPending}
                    />
                  </div>

                  <button
                    type="button"
                    aria-pressed={isActive}
                    disabled={readOnly}
                    className={`card-form-active-toggle${isActive ? ' is-active' : ''}`}
                    data-suppression-active-toggle={arc.arcId}
                    onClick={() => {
                      applyArcPatch(
                        arc.arcId,
                        {
                          currentlyActive: !isActive,
                          ...(arc.active !== undefined ? { active: !isActive } : {}),
                        },
                        'immediate',
                      );
                    }}
                  >
                    <span>
                      {isActive
                        ? t('settingLocksTimeline.suppression.activeBadge')
                        : t('settingLocksTimeline.suppression.currentlyActiveLabel')}
                    </span>
                  </button>

                  {!readOnly && (
                    <Button
                      size="small"
                      appearance="subtle"
                      icon={<FluentIcon name="delete" />}
                      aria-label={t('settingLocksTimeline.suppression.removeAria', {
                        name: arc.title,
                      })}
                      data-suppression-remove={arc.arcId}
                      onClick={() => {
                        removeArc(arc.arcId);
                      }}
                    >
                      {t('settingLocksTimeline.suppression.removeBtn')}
                    </Button>
                  )}
                </div>

                <div className="card-form-subcard-field">
                  <span className="card-form-field-label">
                    {t('settingLocksTimeline.suppression.modeLabel')}
                  </span>
                  <SegmentedControl<SuppressionMode>
                    variant="unstyled"
                    className="card-form-pill-group"
                    optionClassName="card-form-pill-btn"
                    activeOptionClassName="is-checked"
                    aria-label={t('settingLocksTimeline.suppression.modeLabel')}
                    disabled={readOnly}
                    value={arc.suppressionMode}
                    onChange={(mode) => {
                      applyArcPatch(arc.arcId, { suppressionMode: mode }, 'immediate');
                    }}
                    options={SUPPRESSION_MODES.map((mode) => ({
                      value: mode,
                      label: t(`settingLocksTimeline.suppression.mode.${mode}`),
                      buttonProps: { 'data-suppression-mode': mode },
                    }))}
                  />
                </div>

                <div className="card-form-subcard-row">
                  <div className="card-form-subcard-field card-form-subcard-field--grow">
                    <span className="card-form-field-label">
                      {t('settingLocksTimeline.suppression.fromEpisodeLabel')}
                    </span>
                    <input
                      type="text"
                      className="card-form-subcard-input"
                      list={episodeSuggestions.length > 0 ? episodeListId : undefined}
                      aria-label={t('settingLocksTimeline.suppression.fromEpisodeLabel')}
                      placeholder={t('settingLocksTimeline.suppression.fromEpisodePlaceholder')}
                      value={arc.fromEpisodeId ?? ''}
                      disabled={readOnly}
                      data-suppression-field="fromEpisodeId"
                      onCompositionStart={handleTextCompositionStart}
                      onCompositionEnd={handleTextCompositionEnd}
                      onChange={(e) => {
                        applyArcPatch(arc.arcId, { fromEpisodeId: e.target.value }, 'debounced');
                      }}
                      onBlur={flushPending}
                    />
                  </div>

                  <div className="card-form-subcard-field card-form-subcard-field--grow">
                    <span className="card-form-field-label">
                      {t('settingLocksTimeline.suppression.toEpisodeLabel')}
                    </span>
                    <input
                      type="text"
                      className="card-form-subcard-input"
                      list={episodeSuggestions.length > 0 ? episodeListId : undefined}
                      aria-label={t('settingLocksTimeline.suppression.toEpisodeLabel')}
                      placeholder={t('settingLocksTimeline.suppression.toEpisodePlaceholder')}
                      value={arc.toEpisodeId ?? ''}
                      disabled={readOnly}
                      data-suppression-field="toEpisodeId"
                      onCompositionStart={handleTextCompositionStart}
                      onCompositionEnd={handleTextCompositionEnd}
                      onChange={(e) => {
                        applyArcPatch(arc.arcId, { toEpisodeId: e.target.value }, 'debounced');
                      }}
                      onBlur={flushPending}
                    />
                  </div>

                  <div className="card-form-subcard-field card-form-subcard-field--narrow">
                    <span className="card-form-field-label">
                      {t('settingLocksTimeline.suppression.volumeIndexLabel')}
                    </span>
                    <VolumeIndexInput
                      value={arc.volumeIndex}
                      ariaLabel={t('settingLocksTimeline.suppression.volumeIndexLabel')}
                      disabled={readOnly}
                      onChangeDebounced={(volumeIndex) => {
                        applyArcPatch(arc.arcId, { volumeIndex }, 'debounced');
                      }}
                      onCommitImmediate={(volumeIndex) => {
                        applyArcPatch(arc.arcId, { volumeIndex }, 'immediate');
                      }}
                    />
                  </div>
                </div>

                <div className="card-form-subcard-field">
                  <span className="card-form-field-label">
                    {t('settingLocksTimeline.suppression.triggerConditionLabel')}
                  </span>
                  <input
                    type="text"
                    className="card-form-subcard-input"
                    aria-label={t('settingLocksTimeline.suppression.triggerConditionLabel')}
                    placeholder={t('settingLocksTimeline.suppression.triggerConditionPlaceholder')}
                    value={arc.triggerCondition ?? ''}
                    disabled={readOnly}
                    data-suppression-field="triggerCondition"
                    onCompositionStart={handleTextCompositionStart}
                    onCompositionEnd={handleTextCompositionEnd}
                    onChange={(e) => {
                      applyArcPatch(arc.arcId, { triggerCondition: e.target.value }, 'debounced');
                    }}
                    onBlur={flushPending}
                  />
                </div>

                <div className="card-form-subcard-field">
                  <span className="card-form-field-label">
                    {t('settingLocksTimeline.suppression.forbiddenCapabilitiesLabel')}
                  </span>
                  <FormChipsControl
                    label={t('settingLocksTimeline.suppression.forbiddenCapabilitiesLabel')}
                    value={arc.forbiddenCapabilities}
                    disabled={readOnly}
                    t={t}
                    onAdd={(cap) => {
                      const trimmed = cap.trim();
                      const current = arcsRef.current.find((x) => x.arcId === arc.arcId);
                      const baseCaps = current?.forbiddenCapabilities ?? arc.forbiddenCapabilities;
                      if (!trimmed || baseCaps.includes(trimmed)) return;
                      applyArcPatch(
                        arc.arcId,
                        { forbiddenCapabilities: [...baseCaps, trimmed] },
                        'immediate',
                      );
                    }}
                    onRemove={(cap) => {
                      const current = arcsRef.current.find((x) => x.arcId === arc.arcId);
                      const baseCaps = current?.forbiddenCapabilities ?? arc.forbiddenCapabilities;
                      applyArcPatch(
                        arc.arcId,
                        { forbiddenCapabilities: baseCaps.filter((x) => x !== cap) },
                        'immediate',
                      );
                    }}
                  />
                </div>

                <div className="card-form-subcard-row">
                  <div className="card-form-subcard-field card-form-subcard-field--grow">
                    <span className="card-form-field-label">
                      {t('settingLocksTimeline.suppression.fallbackMeansLabel')}
                    </span>
                    <input
                      type="text"
                      className="card-form-subcard-input"
                      aria-label={t('settingLocksTimeline.suppression.fallbackMeansLabel')}
                      placeholder={t('settingLocksTimeline.suppression.fallbackMeansPlaceholder')}
                      value={arc.protagonistFallbackMeans ?? ''}
                      disabled={readOnly}
                      data-suppression-field="protagonistFallbackMeans"
                      onCompositionStart={handleTextCompositionStart}
                      onCompositionEnd={handleTextCompositionEnd}
                      onChange={(e) => {
                        applyArcPatch(
                          arc.arcId,
                          { protagonistFallbackMeans: e.target.value },
                          'debounced',
                        );
                      }}
                      onBlur={flushPending}
                    />
                  </div>

                  <div className="card-form-subcard-field card-form-subcard-field--grow">
                    <span className="card-form-field-label">
                      {t('settingLocksTimeline.suppression.breakthroughConditionLabel')}
                    </span>
                    <input
                      type="text"
                      className="card-form-subcard-input"
                      aria-label={t('settingLocksTimeline.suppression.breakthroughConditionLabel')}
                      placeholder={t(
                        'settingLocksTimeline.suppression.breakthroughConditionPlaceholder',
                      )}
                      value={arc.breakthroughCondition ?? ''}
                      disabled={readOnly}
                      data-suppression-field="breakthroughCondition"
                      onCompositionStart={handleTextCompositionStart}
                      onCompositionEnd={handleTextCompositionEnd}
                      onChange={(e) => {
                        applyArcPatch(
                          arc.arcId,
                          { breakthroughCondition: e.target.value },
                          'debounced',
                        );
                      }}
                      onBlur={flushPending}
                    />
                  </div>
                </div>

                <div className="card-form-subcard-field">
                  <span className="card-form-field-label">
                    {t('settingLocksTimeline.suppression.postEvolutionNoteLabel')}
                  </span>
                  <input
                    type="text"
                    className="card-form-subcard-input"
                    aria-label={t('settingLocksTimeline.suppression.postEvolutionNoteLabel')}
                    value={arc.postEvolutionNote ?? ''}
                    disabled={readOnly}
                    data-suppression-field="postEvolutionNote"
                    onCompositionStart={handleTextCompositionStart}
                    onCompositionEnd={handleTextCompositionEnd}
                    onChange={(e) => {
                      applyArcPatch(arc.arcId, { postEvolutionNote: e.target.value }, 'debounced');
                    }}
                    onBlur={flushPending}
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
