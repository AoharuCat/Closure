import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  cardEvolutionStageStatusSchema,
  cardEvolutionStageVisibilitySchema,
  resolveCardAtChapter,
  type AssetCard,
  type CardEvolutionStage,
  type CardEvolutionStageStatus,
  type CardEvolutionStageVisibility,
  type CardSchemaSpec,
  type CustomFieldDef,
} from '@closure/shared-contracts';
import { Button, FluentIcon } from '../../shared/components/fluent';
import { registerCloseSaveParticipant } from '../../shared/hooks/closeSaveParticipants';
import { randomUUID } from '../../shared/util/id';
import { FIELD_SPEC, labelFor, type Translate } from './fieldSpec';
import { FormChipsControl } from './formControls';
import { InlineNotice } from '../../shared/components/feedback';

const EVOLUTION_DEBOUNCE_MS = 400;

export const EVOLUTION_STAGE_STATUSES = cardEvolutionStageStatusSchema.options;
export const EVOLUTION_STAGE_VISIBILITIES = cardEvolutionStageVisibilitySchema.options;

export interface AnchorSuggestionItem {
  value: string;
  gloss: string;
}

export interface EvolutionStagesSectionProps {
  card: AssetCard;
  stages: unknown;
  cardSchema?: CardSchemaSpec | null;
  applicableCustomFields?: readonly CustomFieldDef[];
  phaseSuggestions?: readonly AnchorSuggestionItem[];
  episodeSuggestions?: readonly AnchorSuggestionItem[];
  chapterSuggestions?: readonly AnchorSuggestionItem[];
  readOnly?: boolean;
  onChange: (next: CardEvolutionStage[]) => void;
  t: Translate;
}

function normalizeStatus(raw: unknown): CardEvolutionStageStatus {
  if (raw === 'planned' || raw === 'active' || raw === 'retired') return raw;
  return 'planned';
}

function normalizeVisibility(raw: unknown): CardEvolutionStageVisibility {
  if (raw === 'public' || raw === 'author_only') return raw;
  return 'public';
}

function normalizeSource(raw: unknown): CardEvolutionStage['source'] {
  if (raw === 'author' || raw === 'story_sync' || raw === 'deep_inquiry') return raw;
  return 'author';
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

function normalizeRecord(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const entries = Object.entries(raw as Record<string, unknown>).filter(
    ([k, v]) => k.trim().length > 0 && v !== undefined,
  );
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

export function coerceEvolutionStages(raw: unknown): CardEvolutionStage[] {
  if (!Array.isArray(raw)) return [];
  const out: CardEvolutionStage[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const obj = entry as Record<string, unknown>;
    const stageId =
      typeof obj.stageId === 'string' && obj.stageId.trim().length > 0
        ? obj.stageId.trim()
        : `stage-${i + 1}`;
    const label =
      typeof obj.label === 'string' && obj.label.trim().length > 0 ? obj.label.trim() : stageId;
    const optStr = (v: unknown) =>
      typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;

    const rawAnchor =
      obj.phaseOrEpisodeAnchor &&
      typeof obj.phaseOrEpisodeAnchor === 'object' &&
      !Array.isArray(obj.phaseOrEpisodeAnchor)
        ? (obj.phaseOrEpisodeAnchor as Record<string, unknown>)
        : null;
    const anchor = rawAnchor
      ? {
          ...(optStr(rawAnchor.phaseRef) ? { phaseRef: optStr(rawAnchor.phaseRef) } : {}),
          ...(optStr(rawAnchor.fromEpisodeId)
            ? { fromEpisodeId: optStr(rawAnchor.fromEpisodeId) }
            : {}),
          ...(optStr(rawAnchor.toEpisodeId) ? { toEpisodeId: optStr(rawAnchor.toEpisodeId) } : {}),
          ...(optStr(rawAnchor.turningPointRef)
            ? { turningPointRef: optStr(rawAnchor.turningPointRef) }
            : {}),
          ...(optStr(rawAnchor.triggerSceneRef)
            ? { triggerSceneRef: optStr(rawAnchor.triggerSceneRef) }
            : {}),
        }
      : undefined;
    const hasAnchor = anchor && Object.keys(anchor).length > 0;
    const taboos = normalizeStringArray(obj.stageTaboos);
    const fieldOverrides = normalizeRecord(obj.fieldOverrides);
    const customDetailOverrides = normalizeRecord(obj.customDetailOverrides);

    out.push({
      stageId,
      label,
      status: normalizeStatus(obj.status),
      ...(hasAnchor ? { phaseOrEpisodeAnchor: anchor } : {}),
      ...(optStr(obj.effectiveFromChapterId)
        ? { effectiveFromChapterId: optStr(obj.effectiveFromChapterId) }
        : {}),
      ...(optStr(obj.effectiveToChapterId)
        ? { effectiveToChapterId: optStr(obj.effectiveToChapterId) }
        : {}),
      ...(optStr(obj.triggerSummary) ? { triggerSummary: optStr(obj.triggerSummary) } : {}),
      ...(fieldOverrides ? { fieldOverrides } : {}),
      ...(customDetailOverrides ? { customDetailOverrides } : {}),
      ...(optStr(obj.residualTrace) ? { residualTrace: optStr(obj.residualTrace) } : {}),
      ...(taboos.length > 0 ? { stageTaboos: taboos } : {}),
      visibility: normalizeVisibility(obj.visibility),
      source: normalizeSource(obj.source),
    });
  }
  return out;
}

function normalizeStagesForEmit(list: readonly CardEvolutionStage[]): CardEvolutionStage[] {
  return list.map((st) => {
    const merged: CardEvolutionStage = { ...st };
    if (merged.phaseOrEpisodeAnchor) {
      const a = { ...merged.phaseOrEpisodeAnchor };
      if (!a.phaseRef?.trim()) delete a.phaseRef;
      if (!a.fromEpisodeId?.trim()) delete a.fromEpisodeId;
      if (!a.toEpisodeId?.trim()) delete a.toEpisodeId;
      if (!a.turningPointRef?.trim()) delete a.turningPointRef;
      if (!a.triggerSceneRef?.trim()) delete a.triggerSceneRef;
      if (Object.keys(a).length > 0) {
        merged.phaseOrEpisodeAnchor = a;
      } else {
        delete merged.phaseOrEpisodeAnchor;
      }
    } else {
      delete merged.phaseOrEpisodeAnchor;
    }
    if (!merged.effectiveFromChapterId?.trim()) delete merged.effectiveFromChapterId;
    if (!merged.effectiveToChapterId?.trim()) delete merged.effectiveToChapterId;
    if (!merged.triggerSummary?.trim()) delete merged.triggerSummary;
    if (!merged.residualTrace?.trim()) delete merged.residualTrace;
    if (!merged.stageTaboos || merged.stageTaboos.length === 0) {
      delete merged.stageTaboos;
    }
    if (!merged.fieldOverrides || Object.keys(merged.fieldOverrides).length === 0) {
      delete merged.fieldOverrides;
    }
    if (!merged.customDetailOverrides || Object.keys(merged.customDetailOverrides).length === 0) {
      delete merged.customDetailOverrides;
    }
    return merged;
  });
}

function formatOverrideValue(val: unknown): string {
  if (val === undefined || val === null) return '';
  if (typeof val === 'string') return val;
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  try {
    return JSON.stringify(val);
  } catch {
    return String(val);
  }
}

function parseOverrideDraftValue(raw: string, customDef?: CustomFieldDef): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (customDef) {
    if (customDef.control === 'boolean') {
      if (trimmed === 'true' || trimmed === '是' || trimmed === '1') return true;
      if (trimmed === 'false' || trimmed === '否' || trimmed === '0') return false;
    }
    if (customDef.control === 'number' || customDef.control === 'gauge') {
      const num = Number(trimmed);
      if (Number.isFinite(num)) return num;
    }
    if (customDef.control === 'chips') {
      if (trimmed.startsWith('[')) {
        try {
          const parsed = JSON.parse(trimmed);
          if (Array.isArray(parsed)) return parsed.map(String);
        } catch {
          // fall through
        }
      }
      return trimmed
        .split(/[、,，]/)
        .map((s) => s.trim())
        .filter(Boolean);
    }
  }
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) return num;
  }
  if (
    (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
    (trimmed.startsWith('{') && trimmed.endsWith('}'))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return raw;
    }
  }
  return raw;
}

function FocusDatalistInput({
  value,
  placeholder,
  ariaLabel,
  disabled,
  suggestions = [],
  dataAttr,
  onChange,
  onBlur,
  onCompositionStart,
  onCompositionEnd,
}: {
  value: string;
  placeholder?: string;
  ariaLabel: string;
  disabled?: boolean;
  suggestions?: readonly AnchorSuggestionItem[];
  dataAttr?: string;
  onChange: (next: string) => void;
  onBlur?: () => void;
  onCompositionStart?: () => void;
  onCompositionEnd?: () => void;
}) {
  const listId = useId();
  const [focused, setFocused] = useState(false);
  const attachList = focused && suggestions.length > 0;

  return (
    <>
      <input
        type="text"
        className="card-form-subcard-input"
        list={attachList ? listId : undefined}
        aria-label={ariaLabel}
        placeholder={placeholder}
        value={value}
        disabled={disabled}
        data-evolution-field={dataAttr}
        onFocus={() => setFocused(true)}
        onBlur={() => {
          setFocused(false);
          onBlur?.();
        }}
        onCompositionStart={onCompositionStart}
        onCompositionEnd={onCompositionEnd}
        onChange={(e) => onChange(e.target.value)}
      />
      {attachList && (
        <datalist id={listId}>
          {suggestions.map((s) => (
            <option key={s.value} value={s.value} label={s.gloss} />
          ))}
        </datalist>
      )}
    </>
  );
}

function StageLabelInput({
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
      data-evolution-field="label"
      onFocus={() => {
        focusedRef.current = true;
      }}
      onCompositionStart={() => {
        composingRef.current = true;
      }}
      onCompositionEnd={(e) => {
        composingRef.current = false;
        const trimmed = e.currentTarget.value.trim();
        if (trimmed) onChangeDebounced(trimmed);
      }}
      onChange={(e) => {
        const next = e.target.value;
        setDraft(next);
        if (composingRef.current || (e.nativeEvent as InputEvent).isComposing) return;
        const trimmed = next.trim();
        if (trimmed) onChangeDebounced(trimmed);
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

function OverrideMapEditor({
  title,
  entriesRecord,
  keyPlaceholder,
  valuePlaceholder,
  addLabel,
  suggestions = [],
  customDefsByKey,
  readOnly,
  dataKind,
  onCommitRecord,
  t,
}: {
  title: string;
  entriesRecord: Record<string, unknown> | undefined;
  keyPlaceholder: string;
  valuePlaceholder: string;
  addLabel: string;
  suggestions?: readonly AnchorSuggestionItem[];
  customDefsByKey?: ReadonlyMap<string, CustomFieldDef>;
  readOnly?: boolean;
  dataKind: 'field' | 'custom';
  onCommitRecord: (next: Record<string, unknown> | undefined) => void;
  t: Translate;
}) {
  const canonicalRows = useMemo(
    () =>
      entriesRecord
        ? Object.entries(entriesRecord).map(([k, v]) => ({
            key: k,
            value: formatOverrideValue(v),
          }))
        : [],
    [entriesRecord],
  );
  const canonicalJson = JSON.stringify(canonicalRows);
  const [rows, setRows] = useState<Array<{ key: string; value: string }>>(canonicalRows);
  const lastJsonRef = useRef(canonicalJson);

  useEffect(() => {
    if (canonicalJson === lastJsonRef.current) return;
    lastJsonRef.current = canonicalJson;
    setRows(canonicalRows);
  }, [canonicalJson, canonicalRows]);

  const emitRows = (nextRows: Array<{ key: string; value: string }>) => {
    const out: Record<string, unknown> = {};
    for (const r of nextRows) {
      const k = r.key.trim();
      if (!k) continue;
      if (Object.prototype.hasOwnProperty.call(out, k)) continue;
      const customDef = customDefsByKey?.get(k);
      out[k] = parseOverrideDraftValue(r.value, customDef);
    }
    const finalRec = Object.keys(out).length > 0 ? out : undefined;
    lastJsonRef.current = JSON.stringify(
      finalRec
        ? Object.entries(finalRec).map(([k, v]) => ({ key: k, value: formatOverrideValue(v) }))
        : [],
    );
    onCommitRecord(finalRec);
  };

  return (
    <div className="card-form-subcard-field" data-evolution-overrides={dataKind}>
      <span className="card-form-field-label">{title}</span>
      <div className="card-form-kv">
        {rows.map((row, idx) => (
          <div
            key={idx}
            className="card-form-kv-row"
            data-evolution-override-row={`${dataKind}-${idx}`}
          >
            <FocusDatalistInput
              value={row.key}
              placeholder={keyPlaceholder}
              ariaLabel={`${title} key ${idx + 1}`}
              disabled={readOnly}
              suggestions={suggestions}
              dataAttr={`${dataKind}OverrideKey`}
              onChange={(nextKey) => {
                const next = rows.map((r, i) => (i === idx ? { ...r, key: nextKey } : r));
                setRows(next);
              }}
              onBlur={() => emitRows(rows)}
            />
            <input
              type="text"
              className="card-form-subcard-input"
              aria-label={`${title} value ${idx + 1}`}
              placeholder={valuePlaceholder}
              value={row.value}
              disabled={readOnly}
              data-evolution-field={`${dataKind}OverrideValue`}
              onChange={(e) => {
                const val = e.target.value;
                setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, value: val } : r)));
              }}
              onBlur={() => emitRows(rows)}
            />
            {!readOnly && (
              <Button
                appearance="transparent"
                size="small"
                type="button"
                className="card-form-kv-delete"
                aria-label={t('settingLocksTimeline.evolution.removeOverrideAria', {
                  key: row.key || String(idx + 1),
                })}
                data-evolution-override-remove={`${dataKind}-${idx}`}
                onClick={() => {
                  const next = rows.filter((_, i) => i !== idx);
                  setRows(next);
                  emitRows(next);
                }}
              >
                ×
              </Button>
            )}
          </div>
        ))}
        {!readOnly && (
          <Button
            appearance="transparent"
            size="small"
            type="button"
            className="card-form-kv-add"
            data-evolution-override-add={dataKind}
            onClick={() => {
              setRows((prev) => [...prev, { key: '', value: '' }]);
            }}
          >
            {addLabel}
          </Button>
        )}
      </div>
    </div>
  );
}

export function EvolutionStagesSection({
  card,
  stages: rawStages,
  cardSchema,
  applicableCustomFields = [],
  phaseSuggestions = [],
  episodeSuggestions = [],
  chapterSuggestions = [],
  readOnly = false,
  onChange,
  t,
}: EvolutionStagesSectionProps) {
  const incomingStages = useMemo(() => coerceEvolutionStages(rawStages), [rawStages]);
  const incomingCanonical = JSON.stringify(incomingStages);
  const [stages, setStages] = useState<CardEvolutionStage[]>(() => incomingStages);
  const stagesRef = useRef<CardEvolutionStage[]>(stages);
  stagesRef.current = stages;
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
    const normalized = normalizeStagesForEmit(stagesRef.current);
    stagesRef.current = normalized;
    setStages(normalized);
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
    }, EVOLUTION_DEBOUNCE_MS);
  }, [clearDebounce, flushPending]);

  useEffect(() => {
    if (incomingCanonical === lastSyncedCanonicalRef.current) return;
    if (dirtyRef.current || composingCountRef.current > 0) return;
    lastSyncedCanonicalRef.current = incomingCanonical;
    stagesRef.current = incomingStages;
    setStages(incomingStages);
  }, [incomingCanonical, incomingStages]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (readOnlyRef.current) return;
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
        flushPending();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    const unregister = registerCloseSaveParticipant(`evolution:${participantId}`, {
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

  const fieldPathSuggestions = useMemo<AnchorSuggestionItem[]>(() => {
    const spec = FIELD_SPEC[card.type as keyof typeof FIELD_SPEC];
    if (!spec) return [];
    const seen = new Set<string>();
    const out: AnchorSuggestionItem[] = [];
    for (const g of spec.groups) {
      for (const f of g.fields) {
        if (f.path === 'characterTier' || f.path === 'customCategory' || seen.has(f.path)) continue;
        seen.add(f.path);
        out.push({
          value: f.path,
          gloss: `${f.path} · ${labelFor(card.type as keyof typeof FIELD_SPEC, f.path, t)}`,
        });
      }
    }
    return out;
  }, [card.type, t]);

  const customFieldSuggestions = useMemo<AnchorSuggestionItem[]>(
    () =>
      applicableCustomFields.map((def) => ({
        value: def.key,
        gloss: `${def.key} · ${def.label}`,
      })),
    [applicableCustomFields],
  );

  const customDefsByKey = useMemo(
    () => new Map(applicableCustomFields.map((d) => [d.key, d])),
    [applicableCustomFields],
  );

  const previewSummaryLine = useMemo(() => {
    if (stages.length === 0) return null;
    try {
      const previewCard = { ...card, evolutionStages: stages } as AssetCard;
      return resolveCardAtChapter(previewCard, { pov: 'author', cardSchema }).evolutionSummaryLine;
    } catch {
      return null;
    }
  }, [card, stages, cardSchema]);

  const handleAdd = () => {
    if (readOnly) return;
    clearDebounce();
    dirtyRef.current = false;
    const base = normalizeStagesForEmit(stagesRef.current);
    const nextIndex = base.length + 1;
    const newStage: CardEvolutionStage = {
      stageId: `stage-${randomUUID().slice(0, 8)}`,
      label: `${t('settingLocksTimeline.evolution.unnamed')} ${nextIndex}`,
      status: 'planned',
      visibility: 'public',
      source: 'author',
    };
    const next = [...base, newStage];
    stagesRef.current = next;
    setStages(next);
    lastSyncedCanonicalRef.current = JSON.stringify(next);
    onChange(next);
  };

  const applyStagePatch = (
    stageId: string,
    patch: Partial<CardEvolutionStage>,
    mode: 'immediate' | 'debounced',
  ) => {
    if (readOnly) return;
    const next = stagesRef.current.map((st) => (st.stageId === stageId ? { ...st, ...patch } : st));
    stagesRef.current = next;
    setStages(next);
    dirtyRef.current = true;
    if (mode === 'immediate') {
      flushPending();
    } else {
      scheduleFlush();
    }
  };

  const applyAnchorPatch = (
    stageId: string,
    anchorPatch: { phaseRef?: string; fromEpisodeId?: string; toEpisodeId?: string },
    mode: 'immediate' | 'debounced',
  ) => {
    if (readOnly) return;
    const current = stagesRef.current.find((s) => s.stageId === stageId);
    const mergedAnchor = {
      ...(current?.phaseOrEpisodeAnchor ?? {}),
      ...anchorPatch,
    };
    applyStagePatch(stageId, { phaseOrEpisodeAnchor: mergedAnchor }, mode);
  };

  const removeStage = (stageId: string) => {
    if (readOnly) return;
    clearDebounce();
    dirtyRef.current = false;
    const next = normalizeStagesForEmit(stagesRef.current).filter((s) => s.stageId !== stageId);
    stagesRef.current = next;
    setStages(next);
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
    <section
      className="card-form-sect card-form-sect-evolution"
      data-card-form-evolution-stages
      data-evolution-card-type={card.type}
    >
      <div className="card-form-custom-head">
        <div className="card-form-custom-title-wrap">
          <span className="card-form-sect-title">
            {t('settingLocksTimeline.evolution.sectionTitle')}
          </span>
          {stages.length > 0 && <span className="card-form-rel-count">{stages.length}</span>}
          <span className="card-form-custom-hint">
            {t('settingLocksTimeline.evolution.sectionHint')}
          </span>
        </div>
        {stages.length > 0 && !readOnly && (
          <Button
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="add" />}
            data-evolution-add
            onClick={handleAdd}
          >
            {t('settingLocksTimeline.evolution.addAnother')}
          </Button>
        )}
      </div>

      {previewSummaryLine && (
        <InlineNotice
          intent="neutral"
          compact
          animated={false}
          className="card-form-suppression-banner card-form-evolution-banner"
          role="status"
          data-evolution-active-banner
        >
          <FluentIcon name="history" />
          <span>
            {t('settingLocksTimeline.evolution.activeBanner', { summary: previewSummaryLine })}
          </span>
        </InlineNotice>
      )}

      {stages.length === 0 ? (
        <div className="card-form-subcard-empty">
          <Button
            size="small"
            appearance="secondary"
            disabled={readOnly}
            data-evolution-add
            onClick={handleAdd}
          >
            {t('settingLocksTimeline.evolution.emptyAddCta')}
          </Button>
        </div>
      ) : (
        <div className="card-form-subcard-list">
          {stages.map((st) => {
            const isActive = st.status === 'active';
            const isRetired = st.status === 'retired';
            return (
              <div
                key={st.stageId}
                className={`card-form-subcard card-form-evolution-item is-status-${st.status}${isActive ? ' card-form-subcard--active-arc' : ''}`}
                data-evolution-item={st.stageId}
                data-evolution-status={st.status}
              >
                <div className="card-form-subcard-top">
                  <div className="card-form-subcard-field card-form-subcard-field--grow">
                    <span className="card-form-field-label">
                      {t('settingLocksTimeline.evolution.labelField')}
                    </span>
                    <StageLabelInput
                      value={st.label}
                      placeholder={t('settingLocksTimeline.evolution.labelPlaceholder')}
                      ariaLabel={t('settingLocksTimeline.evolution.labelField')}
                      disabled={readOnly}
                      onChangeDebounced={(label) => {
                        applyStagePatch(st.stageId, { label }, 'debounced');
                      }}
                      onCommitImmediate={(label) => {
                        applyStagePatch(st.stageId, { label }, 'immediate');
                      }}
                      onFlush={flushPending}
                    />
                  </div>

                  <span className="card-form-rel-badge" data-evolution-source={st.source}>
                    {t(`settingLocksTimeline.evolution.sourceBadge.${st.source}`)}
                  </span>

                  {!readOnly && (
                    <Button
                      size="small"
                      appearance="subtle"
                      icon={<FluentIcon name="delete" />}
                      aria-label={t('settingLocksTimeline.evolution.removeAria', {
                        name: st.label,
                      })}
                      data-evolution-remove={st.stageId}
                      onClick={() => {
                        removeStage(st.stageId);
                      }}
                    >
                      {t('settingLocksTimeline.evolution.removeBtn')}
                    </Button>
                  )}
                </div>

                {/* 状态（planned / active / retired）与视角暴露（public / author_only） */}
                <div className="card-form-subcard-row">
                  <div className="card-form-subcard-field card-form-subcard-field--grow">
                    <span className="card-form-field-label">
                      {t('settingLocksTimeline.evolution.statusLabel')}
                    </span>
                    <div
                      className="card-form-pill-group"
                      role="group"
                      aria-label={t('settingLocksTimeline.evolution.statusLabel')}
                    >
                      {EVOLUTION_STAGE_STATUSES.map((statusOpt) => {
                        const checked = st.status === statusOpt;
                        return (
                          <button
                            key={statusOpt}
                            type="button"
                            aria-pressed={checked}
                            disabled={readOnly}
                            className={`card-form-pill-btn${checked ? ' is-checked' : ''}`}
                            data-evolution-status-option={statusOpt}
                            onClick={() => {
                              applyStagePatch(st.stageId, { status: statusOpt }, 'immediate');
                            }}
                          >
                            {t(`settingLocksTimeline.evolution.status.${statusOpt}`)}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="card-form-subcard-field">
                    <span className="card-form-field-label">
                      {t('settingLocksTimeline.evolution.visibilityLabel')}
                    </span>
                    <div
                      className="card-form-pill-group"
                      role="group"
                      aria-label={t('settingLocksTimeline.evolution.visibilityLabel')}
                    >
                      {EVOLUTION_STAGE_VISIBILITIES.map((visOpt) => {
                        const checked = st.visibility === visOpt;
                        return (
                          <button
                            key={visOpt}
                            type="button"
                            aria-pressed={checked}
                            disabled={readOnly}
                            className={`card-form-pill-btn${checked ? ' is-checked' : ''}`}
                            data-evolution-visibility-option={visOpt}
                            onClick={() => {
                              applyStagePatch(st.stageId, { visibility: visOpt }, 'immediate');
                            }}
                          >
                            {t(`settingLocksTimeline.evolution.visibility.${visOpt}`)}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>

                {/* 软锚点（分卷 phaseRef + 起始/结束集纲）与已落盘章节硬锚点 */}
                <div className="card-form-subcard-row">
                  <div className="card-form-subcard-field card-form-subcard-field--grow">
                    <span className="card-form-field-label">
                      {t('settingLocksTimeline.evolution.phaseRefLabel')}
                    </span>
                    <FocusDatalistInput
                      value={st.phaseOrEpisodeAnchor?.phaseRef ?? ''}
                      placeholder={t('settingLocksTimeline.evolution.phaseRefPlaceholder')}
                      ariaLabel={t('settingLocksTimeline.evolution.phaseRefLabel')}
                      disabled={readOnly}
                      suggestions={phaseSuggestions}
                      dataAttr="phaseRef"
                      onCompositionStart={handleTextCompositionStart}
                      onCompositionEnd={handleTextCompositionEnd}
                      onChange={(phaseRef) => {
                        applyAnchorPatch(st.stageId, { phaseRef }, 'debounced');
                      }}
                      onBlur={flushPending}
                    />
                  </div>

                  <div className="card-form-subcard-field card-form-subcard-field--grow">
                    <span className="card-form-field-label">
                      {t('settingLocksTimeline.evolution.fromEpisodeLabel')}
                    </span>
                    <FocusDatalistInput
                      value={st.phaseOrEpisodeAnchor?.fromEpisodeId ?? ''}
                      placeholder={t('settingLocksTimeline.evolution.fromEpisodePlaceholder')}
                      ariaLabel={t('settingLocksTimeline.evolution.fromEpisodeLabel')}
                      disabled={readOnly}
                      suggestions={episodeSuggestions}
                      dataAttr="fromEpisodeId"
                      onCompositionStart={handleTextCompositionStart}
                      onCompositionEnd={handleTextCompositionEnd}
                      onChange={(fromEpisodeId) => {
                        applyAnchorPatch(st.stageId, { fromEpisodeId }, 'debounced');
                      }}
                      onBlur={flushPending}
                    />
                  </div>

                  <div className="card-form-subcard-field card-form-subcard-field--grow">
                    <span className="card-form-field-label">
                      {t('settingLocksTimeline.evolution.toEpisodeLabel')}
                    </span>
                    <FocusDatalistInput
                      value={st.phaseOrEpisodeAnchor?.toEpisodeId ?? ''}
                      placeholder={t('settingLocksTimeline.evolution.toEpisodePlaceholder')}
                      ariaLabel={t('settingLocksTimeline.evolution.toEpisodeLabel')}
                      disabled={readOnly}
                      suggestions={episodeSuggestions}
                      dataAttr="toEpisodeId"
                      onCompositionStart={handleTextCompositionStart}
                      onCompositionEnd={handleTextCompositionEnd}
                      onChange={(toEpisodeId) => {
                        applyAnchorPatch(st.stageId, { toEpisodeId }, 'debounced');
                      }}
                      onBlur={flushPending}
                    />
                  </div>
                </div>

                <div className="card-form-subcard-row">
                  <div className="card-form-subcard-field card-form-subcard-field--grow">
                    <span className="card-form-field-label">
                      {t('settingLocksTimeline.evolution.hardFromChapterLabel')}
                    </span>
                    <FocusDatalistInput
                      value={st.effectiveFromChapterId ?? ''}
                      placeholder={t('settingLocksTimeline.evolution.hardFromChapterPlaceholder')}
                      ariaLabel={t('settingLocksTimeline.evolution.hardFromChapterLabel')}
                      disabled={readOnly}
                      suggestions={chapterSuggestions}
                      dataAttr="effectiveFromChapterId"
                      onCompositionStart={handleTextCompositionStart}
                      onCompositionEnd={handleTextCompositionEnd}
                      onChange={(effectiveFromChapterId) => {
                        applyStagePatch(st.stageId, { effectiveFromChapterId }, 'debounced');
                      }}
                      onBlur={flushPending}
                    />
                  </div>

                  <div className="card-form-subcard-field card-form-subcard-field--grow">
                    <span className="card-form-field-label">
                      {t('settingLocksTimeline.evolution.hardToChapterLabel')}
                    </span>
                    <FocusDatalistInput
                      value={st.effectiveToChapterId ?? ''}
                      placeholder={t('settingLocksTimeline.evolution.hardToChapterPlaceholder')}
                      ariaLabel={t('settingLocksTimeline.evolution.hardToChapterLabel')}
                      disabled={readOnly}
                      suggestions={chapterSuggestions}
                      dataAttr="effectiveToChapterId"
                      onCompositionStart={handleTextCompositionStart}
                      onCompositionEnd={handleTextCompositionEnd}
                      onChange={(effectiveToChapterId) => {
                        applyStagePatch(st.stageId, { effectiveToChapterId }, 'debounced');
                      }}
                      onBlur={flushPending}
                    />
                  </div>
                </div>

                {/* 触发事件摘要与退场旧态残影 */}
                <div className="card-form-subcard-row">
                  <div className="card-form-subcard-field card-form-subcard-field--grow">
                    <span className="card-form-field-label">
                      {t('settingLocksTimeline.evolution.triggerSummaryLabel')}
                    </span>
                    <input
                      type="text"
                      className="card-form-subcard-input"
                      aria-label={t('settingLocksTimeline.evolution.triggerSummaryLabel')}
                      placeholder={t('settingLocksTimeline.evolution.triggerSummaryPlaceholder')}
                      value={st.triggerSummary ?? ''}
                      disabled={readOnly}
                      data-evolution-field="triggerSummary"
                      onCompositionStart={handleTextCompositionStart}
                      onCompositionEnd={handleTextCompositionEnd}
                      onChange={(e) => {
                        applyStagePatch(
                          st.stageId,
                          { triggerSummary: e.target.value },
                          'debounced',
                        );
                      }}
                      onBlur={flushPending}
                    />
                  </div>

                  <div
                    className={`card-form-subcard-field card-form-subcard-field--grow${isRetired ? ' is-highlighted-trace' : ''}`}
                  >
                    <span className="card-form-field-label">
                      {t('settingLocksTimeline.evolution.residualTraceLabel')}
                    </span>
                    <input
                      type="text"
                      className="card-form-subcard-input"
                      aria-label={t('settingLocksTimeline.evolution.residualTraceLabel')}
                      placeholder={t('settingLocksTimeline.evolution.residualTracePlaceholder')}
                      value={st.residualTrace ?? ''}
                      disabled={readOnly}
                      data-evolution-field="residualTrace"
                      onCompositionStart={handleTextCompositionStart}
                      onCompositionEnd={handleTextCompositionEnd}
                      onChange={(e) => {
                        applyStagePatch(st.stageId, { residualTrace: e.target.value }, 'debounced');
                      }}
                      onBlur={flushPending}
                    />
                  </div>
                </div>

                {/* 阶段禁写红线（stageTaboos） */}
                <div className="card-form-subcard-field">
                  <span className="card-form-field-label">
                    {t('settingLocksTimeline.evolution.stageTaboosLabel')}
                  </span>
                  <FormChipsControl
                    label={t('settingLocksTimeline.evolution.stageTaboosLabel')}
                    value={st.stageTaboos ?? []}
                    disabled={readOnly}
                    t={t}
                    onAdd={(item) => {
                      const trimmed = item.trim();
                      const current = stagesRef.current.find((x) => x.stageId === st.stageId);
                      const baseTaboos = current?.stageTaboos ?? st.stageTaboos ?? [];
                      if (!trimmed || baseTaboos.includes(trimmed)) return;
                      applyStagePatch(
                        st.stageId,
                        { stageTaboos: [...baseTaboos, trimmed] },
                        'immediate',
                      );
                    }}
                    onRemove={(item) => {
                      const current = stagesRef.current.find((x) => x.stageId === st.stageId);
                      const baseTaboos = current?.stageTaboos ?? st.stageTaboos ?? [];
                      applyStagePatch(
                        st.stageId,
                        { stageTaboos: baseTaboos.filter((x) => x !== item) },
                        'immediate',
                      );
                    }}
                  />
                </div>

                {/* 内置字段覆写（fieldOverrides） */}
                <OverrideMapEditor
                  title={t('settingLocksTimeline.evolution.fieldOverridesLabel')}
                  entriesRecord={st.fieldOverrides}
                  keyPlaceholder={t('settingLocksTimeline.evolution.fieldOverridePathPlaceholder')}
                  valuePlaceholder={t(
                    'settingLocksTimeline.evolution.fieldOverrideValuePlaceholder',
                  )}
                  addLabel={t('settingLocksTimeline.evolution.addFieldOverride')}
                  suggestions={fieldPathSuggestions}
                  readOnly={readOnly}
                  dataKind="field"
                  onCommitRecord={(fieldOverrides) => {
                    applyStagePatch(st.stageId, { fieldOverrides }, 'immediate');
                  }}
                  t={t}
                />

                {/* 自定义模板字段覆写（customDetailOverrides） */}
                <OverrideMapEditor
                  title={t('settingLocksTimeline.evolution.customOverridesLabel')}
                  entriesRecord={st.customDetailOverrides}
                  keyPlaceholder={t('settingLocksTimeline.evolution.customOverrideKeyPlaceholder')}
                  valuePlaceholder={t(
                    'settingLocksTimeline.evolution.customOverrideValuePlaceholder',
                  )}
                  addLabel={t('settingLocksTimeline.evolution.addCustomOverride')}
                  suggestions={customFieldSuggestions}
                  customDefsByKey={customDefsByKey}
                  readOnly={readOnly}
                  dataKind="custom"
                  onCommitRecord={(customDetailOverrides) => {
                    applyStagePatch(st.stageId, { customDetailOverrides }, 'immediate');
                  }}
                  t={t}
                />
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
