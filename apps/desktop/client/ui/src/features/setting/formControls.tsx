/** CardForm controls: text/number commit on blur, discrete controls commit immediately. */

import { useEffect, useId, useRef, useState } from 'react';
import { Collapsible } from '../../shared/components/Collapsible';
import { Checkbox, Input, Textarea } from '../../shared/components/fluent';
import { registerCloseSaveParticipant } from '../../shared/hooks/closeSaveParticipants';
import {
  addChipPlaceholder,
  chipRemoveAriaLabel,
  kvAddRowLabel,
  kvDeleteAriaLabel,
  kvDuplicateKeyTitle,
  kvKeyAriaLabel,
  kvValueAriaLabel,
  type Translate,
} from './fieldSpec';
import { FormEnumDropdownControl } from './FormEnumDropdownControl';
import { asChipValues, asDetailsRecord, clampNumber } from './formCardOps';
import {
  buildKvRecord,
  createEmptyKvRow,
  FormKvReadableRow,
  initKvRows,
  useFormKvReadableState,
  valueToText,
  type KvRow,
} from './FormKvReadableRow';
import {
  formatDetailKeyLabel,
  hasKnownDetailKeyLabel,
  parseDetailStructuredValue,
} from './settingDetailsDisplay';

export interface VocabSuggestion {
  value: string;
  gloss: string;
}

function isSaveShortcutEvent(e: KeyboardEvent): boolean {
  return (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's';
}

function useFormFlushParticipant(flush: () => void, disabled: boolean): void {
  const participantId = useId();
  const flushRef = useRef(flush);
  flushRef.current = flush;
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (disabledRef.current) return;
      if (!isSaveShortcutEvent(e)) return;
      flushRef.current();
    };
    window.addEventListener('keydown', onKeyDown, true);
    const unregister = registerCloseSaveParticipant(`setting-form:${participantId}`, {
      labelKey: 'settingPage.title',
      prepare: async () => {
        if (!disabledRef.current) {
          flushRef.current();
        }
      },
      discard: () => {},
    });
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      unregister();
    };
  }, [participantId]);
}

// ── 文本 / 长文本：草稿 + blur 落盘 ─────────────────────────────────────────────
export interface FormTextControlProps {
  label: string;
  value: unknown;
  onCommit: (raw: string) => void;
  multiline?: boolean;
  rows?: number;
  placeholder?: string;
  disabled?: boolean;
  readOnly?: boolean;
  className?: string;
  size?: 'small' | 'medium' | 'large';
  rejectEmpty?: boolean;
}

export function FormTextControl({
  label,
  value,
  onCommit,
  multiline = false,
  rows = 2,
  placeholder,
  disabled = false,
  readOnly = false,
  className,
  size = 'small',
  rejectEmpty = false,
}: FormTextControlProps) {
  const locked = disabled || readOnly;
  const stored = typeof value === 'string' ? value : '';
  const [draft, setDraft] = useState(stored);
  const lastSyncedRef = useRef(stored);
  const focusedRef = useRef(false);
  useEffect(() => {
    if (focusedRef.current) return;
    if (stored !== lastSyncedRef.current) {
      lastSyncedRef.current = stored;
      setDraft(stored);
    }
  }, [stored]);
  const commit = () => {
    if (locked) return;
    const trimmedEmpty = draft.trim() === '';
    if (draft === lastSyncedRef.current) {
      if (trimmedEmpty && value !== undefined) {
        onCommit('');
        return;
      }
      if (stored !== lastSyncedRef.current) {
        lastSyncedRef.current = stored;
        setDraft(stored);
      }
      return;
    }
    if (trimmedEmpty && rejectEmpty) {
      setDraft(stored);
      return;
    }
    lastSyncedRef.current = draft;
    onCommit(draft);
  };

  useFormFlushParticipant(() => {
    if (focusedRef.current || draft !== lastSyncedRef.current) {
      commit();
    }
  }, locked);

  const cls = className ?? (multiline ? 'card-form-textarea' : 'card-form-input');
  if (multiline) {
    return (
      <Textarea
        size="small"
        rows={rows}
        textarea={{ className: cls, readOnly: readOnly && !disabled }}
        aria-label={label}
        placeholder={placeholder}
        value={draft}
        disabled={disabled}
        readOnly={readOnly && !disabled}
        onChange={(e) => {
          if (locked) return;
          setDraft(e.target.value);
        }}
        onFocus={() => {
          focusedRef.current = true;
        }}
        onBlur={() => {
          focusedRef.current = false;
          commit();
        }}
      />
    );
  }
  return (
    <Input
      size={size}
      type="text"
      input={{ className: cls }}
      aria-label={label}
      placeholder={placeholder}
      value={draft}
      disabled={disabled}
      readOnly={readOnly && !disabled}
      onChange={(e) => {
        if (locked) return;
        setDraft(e.target.value);
      }}
      onFocus={() => {
        focusedRef.current = true;
      }}
      onBlur={() => {
        focusedRef.current = false;
        commit();
      }}
    />
  );
}

// ── number：blur 存、清空删键、越界钳制 ───────────────────────────────────────
export interface FormNumberControlProps {
  label: string;
  value: unknown;
  min?: number;
  max?: number;
  unit?: string;
  onCommit: (value: number | undefined) => void;
  disabled?: boolean;
  readOnly?: boolean;
}

export function FormNumberControl({
  label,
  value,
  min,
  max,
  unit,
  onCommit,
  disabled = false,
  readOnly = false,
}: FormNumberControlProps) {
  const locked = disabled || readOnly;
  const stored = typeof value === 'number' ? value : undefined;
  const [draft, setDraft] = useState(stored === undefined ? '' : String(stored));
  const lastSyncedRef = useRef(stored);
  const focusedRef = useRef(false);
  useEffect(() => {
    if (focusedRef.current) return;
    if (stored !== lastSyncedRef.current) {
      lastSyncedRef.current = stored;
      setDraft(stored === undefined ? '' : String(stored));
    }
  }, [stored]);
  const commit = () => {
    if (locked) return;
    if (draft === '') {
      if (value !== undefined) {
        lastSyncedRef.current = undefined;
        onCommit(undefined);
      }
      return;
    }
    const parsed = Number(draft);
    if (!Number.isFinite(parsed)) {
      setDraft(stored === undefined ? '' : String(stored));
      return;
    }
    const clamped = clampNumber(parsed, min, max);
    if (clamped === lastSyncedRef.current && stored !== lastSyncedRef.current) {
      lastSyncedRef.current = stored;
      setDraft(stored === undefined ? '' : String(stored));
      return;
    }
    if (clamped !== stored) {
      lastSyncedRef.current = clamped;
      onCommit(clamped);
    }
    setDraft(String(clamped));
  };

  useFormFlushParticipant(() => {
    const syncedText = lastSyncedRef.current === undefined ? '' : String(lastSyncedRef.current);
    if (focusedRef.current || draft !== syncedText) {
      commit();
    }
  }, locked);

  return (
    <Input
      size="small"
      type="number"
      input={{ className: 'card-form-input card-form-number' }}
      contentAfter={
        unit?.trim() ? <span className="card-form-custom-unit">{unit.trim()}</span> : undefined
      }
      aria-label={label}
      value={draft}
      min={min}
      max={max}
      disabled={disabled}
      readOnly={readOnly && !disabled}
      onChange={(e) => {
        if (locked) return;
        setDraft(e.target.value);
      }}
      onBlur={() => {
        focusedRef.current = false;
        commit();
      }}
      onFocus={() => {
        focusedRef.current = true;
      }}
    />
  );
}

export interface FormChipsControlProps {
  label: string;
  value: unknown;
  onAdd: (item: string) => void;
  onRemove: (item: string) => void;
  suggestions?: ReadonlyArray<VocabSuggestion>;
  disabled?: boolean;
  t?: Translate;
}

export function FormChipsControl({
  label,
  value,
  onAdd,
  onRemove,
  suggestions,
  disabled = false,
  t,
}: FormChipsControlProps) {
  const items = asChipValues(value);
  const [input, setInput] = useState('');
  const inputRef = useRef('');
  inputRef.current = input;
  const composingRef = useRef(false);
  const add = () => {
    const raw = inputRef.current;
    if (!raw.trim()) return;
    inputRef.current = '';
    setInput('');
    onAdd(raw);
  };

  useFormFlushParticipant(() => {
    if (!composingRef.current && inputRef.current.trim()) {
      add();
    }
  }, disabled);

  const quickPicks = (suggestions ?? []).filter((s) => !items.includes(s.value));
  return (
    <div className="card-form-chips">
      {items.map((item) => (
        <span key={item} className="card-form-chip">
          {item}
          <button
            type="button"
            className="card-form-chip-remove"
            aria-label={chipRemoveAriaLabel(t, item)}
            title={chipRemoveAriaLabel(t, item)}
            disabled={disabled}
            onClick={() => {
              onRemove(item);
            }}
          >
            ×
          </button>
        </span>
      ))}
      <input
        type="text"
        className="card-form-chip-input"
        aria-label={label}
        placeholder={addChipPlaceholder(t)}
        value={input}
        disabled={disabled}
        onCompositionStart={() => {
          composingRef.current = true;
        }}
        onCompositionEnd={() => {
          composingRef.current = false;
        }}
        onChange={(e) => {
          inputRef.current = e.target.value;
          setInput(e.target.value);
        }}
        onBlur={() => {
          if (composingRef.current) return;
          if (inputRef.current.trim()) add();
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || composingRef.current || e.keyCode === 229) return;
          if (e.key === 'Enter') {
            e.preventDefault();
            add();
          }
        }}
      />
      {quickPicks.length > 0 && (
        <Collapsible
          className="card-form-quickpick"
          headerClassName="card-form-quickpick-summary"
          bodyClassName="card-form-quickpick-list"
          chevron="start"
          chevronIcons={{ open: 'expand_more', closed: 'chevron_right' }}
          chevronClassName="card-form-quickpick-chevron"
          header={addChipPlaceholder(t)}
        >
          {quickPicks.map((s) => (
            <button
              key={s.value}
              type="button"
              className="card-form-quickpick-item"
              title={s.gloss}
              disabled={disabled}
              onClick={() => {
                onAdd(s.value);
              }}
            >
              {s.value}
            </button>
          ))}
        </Collapsible>
      )}
    </div>
  );
}

export interface FormSelectControlProps {
  label: string;
  value: unknown;
  suggestions: ReadonlyArray<VocabSuggestion>;
  enumOptions?: ReadonlyArray<VocabSuggestion>;
  emptyOptionLabel?: string;
  testId?: string;
  onCommit: (raw: string) => void;
  disabled?: boolean;
  readOnly?: boolean;
  t?: Translate;
}

export function FormSelectControl(props: FormSelectControlProps) {
  if (props.enumOptions) {
    return (
      <FormEnumDropdownControl
        label={props.label}
        value={props.value}
        options={props.enumOptions}
        emptyOptionLabel={props.emptyOptionLabel}
        testId={props.testId}
        disabled={props.disabled}
        readOnly={props.readOnly}
        onCommit={props.onCommit}
      />
    );
  }
  return <FormFreeSelectControl {...props} />;
}

function FormFreeSelectControl({
  label,
  value,
  suggestions,
  onCommit,
  disabled: disabledProp = false,
  readOnly = false,
  t,
}: FormSelectControlProps) {
  const disabled = disabledProp || readOnly;
  const stored = typeof value === 'string' ? value : '';
  const [draft, setDraft] = useState(stored);
  const [isFocused, setIsFocused] = useState(false);
  const lastSyncedRef = useRef(stored);
  const focusedRef = useRef(false);
  useEffect(() => {
    if (focusedRef.current) return;
    if (stored !== lastSyncedRef.current) {
      lastSyncedRef.current = stored;
      setDraft(stored);
    }
  }, [stored]);
  const listId = useId();
  const commit = () => {
    if (disabled) return;
    if (draft === lastSyncedRef.current) {
      if (draft.trim() === '' && value !== undefined) {
        onCommit('');
        return;
      }
      if (stored !== lastSyncedRef.current) {
        lastSyncedRef.current = stored;
        setDraft(stored);
      }
      return;
    }
    lastSyncedRef.current = draft;
    onCommit(draft);
  };

  useFormFlushParticipant(() => {
    if (focusedRef.current || draft !== lastSyncedRef.current) {
      commit();
    }
  }, disabled);

  const quickPicks = suggestions.filter((s) => s.value !== stored);

  return (
    <div className="card-form-select">
      <Input
        size="small"
        type="text"
        input={{ className: 'card-form-input card-form-select-input' }}
        aria-label={label}
        list={isFocused && !disabled ? listId : undefined}
        value={draft}
        disabled={disabledProp}
        readOnly={readOnly && !disabledProp}
        onChange={(e) => {
          if (disabled) return;
          setDraft(e.target.value);
        }}
        onFocus={() => {
          focusedRef.current = true;
          if (!disabled) setIsFocused(true);
        }}
        onBlur={() => {
          focusedRef.current = false;
          setIsFocused(false);
          commit();
        }}
      />
      {isFocused && !disabled && (
        <datalist id={listId}>
          {suggestions.map((s) => (
            <option key={s.value} value={s.value}>
              {s.gloss}
            </option>
          ))}
        </datalist>
      )}
      {quickPicks.length > 0 && (
        <Collapsible
          className="card-form-quickpick"
          headerClassName="card-form-quickpick-summary"
          bodyClassName="card-form-quickpick-list"
          chevron="start"
          chevronIcons={{ open: 'expand_more', closed: 'chevron_right' }}
          chevronClassName="card-form-quickpick-chevron"
          header={addChipPlaceholder(t)}
        >
          {quickPicks.map((s) => (
            <button
              key={s.value}
              type="button"
              className="card-form-quickpick-item"
              title={s.gloss}
              disabled={disabled}
              onClick={() => {
                setDraft(s.value);
                lastSyncedRef.current = s.value;
                onCommit(s.value);
              }}
            >
              {s.value}
            </button>
          ))}
        </Collapsible>
      )}
    </div>
  );
}

// ── boolean：checkbox 即存 ─────────────────────────────────────────────────────
export interface FormBooleanControlProps {
  label: string;
  value: unknown;
  onCommit: (value: boolean) => void;
  disabled?: boolean;
}

export function FormBooleanControl({
  label,
  value,
  onCommit,
  disabled = false,
}: FormBooleanControlProps) {
  return (
    <Checkbox
      input={{ className: 'card-form-checkbox' }}
      aria-label={label}
      checked={value === true}
      disabled={disabled}
      onChange={(_, data) => {
        onCommit(data.checked === true);
      }}
    />
  );
}

export interface FormKvTableProps {
  details: unknown;
  onCommit: (next: Record<string, unknown> | undefined) => void;
  disabled?: boolean;
  readOnly?: boolean;
  /** 添加行按钮文案的译者（缺省回落——生产路径 CardForm 恒传）。 */
  t?: Translate;
}

export function FormKvTable({
  details,
  onCommit,
  disabled: disabledProp = false,
  readOnly = false,
  t,
}: FormKvTableProps) {
  const disabled = disabledProp || readOnly;
  const detailsRec = asDetailsRecord(details);
  const [rows, setRows] = useState<KvRow[]>(() => initKvRows(detailsRec));
  const readable = useFormKvReadableState();
  const rowsRef = useRef<KvRow[]>(rows);
  rowsRef.current = rows;
  const lastSyncedRef = useRef(detailsRec);
  useEffect(() => {
    if (JSON.stringify(detailsRec ?? {}) !== JSON.stringify(lastSyncedRef.current ?? {})) {
      lastSyncedRef.current = detailsRec;
      const fresh = initKvRows(detailsRec);
      rowsRef.current = fresh;
      setRows(fresh);
      readable.reset();
    }
  }, [detailsRec]);

  const commitRows = (source: readonly KvRow[]) => {
    if (disabled) return;
    const next = buildKvRecord(source);
    if (JSON.stringify(next ?? {}) === JSON.stringify(lastSyncedRef.current ?? {})) return;
    lastSyncedRef.current = next;
    onCommit(next);
    const aligned = source.map((r) => ({ ...r, origKey: r.key.trim() || r.origKey }));
    rowsRef.current = aligned;
    setRows(aligned);
  };

  useFormFlushParticipant(() => {
    commitRows(rowsRef.current);
  }, disabled);

  const updateRow = (rowId: string, patch: Partial<KvRow>) => {
    if (disabled) return;
    const next = rowsRef.current.map((r) => (r._rowId === rowId ? { ...r, ...patch } : r));
    rowsRef.current = next;
    setRows(next);
  };
  const updateRowStructuredValue = (rowId: string, nextValue: unknown) => {
    if (disabled) return;
    const nextText = valueToText(nextValue);
    const next = rowsRef.current.map((r) =>
      r._rowId === rowId
        ? { ...r, valText: nextText, origValText: nextText, origValue: nextValue }
        : r,
    );
    rowsRef.current = next;
    setRows(next);
    commitRows(next);
  };
  const deleteRow = (rowId: string) => {
    if (disabled) return;
    const next = rowsRef.current.filter((r) => r._rowId !== rowId);
    rowsRef.current = next;
    setRows(next);
    commitRows(next);
  };
  const addRow = () => {
    if (disabled) return;
    const next = [...rowsRef.current, createEmptyKvRow()];
    rowsRef.current = next;
    setRows(next);
  };

  const firstKeyIndex = new Map<string, number>();
  rows.forEach((r, i) => {
    const k = r.key.trim();
    if (k && !firstKeyIndex.has(k)) firstKeyIndex.set(k, i);
  });

  return (
    <div className="card-form-kv">
      {rows.map((r, i) => {
        const k = r.key.trim();
        const isDup = k !== '' && firstKeyIndex.get(k) !== i;
        const effectiveValue = r.valText === r.origValText ? r.origValue : r.valText;
        const parsed = parseDetailStructuredValue(effectiveValue);
        const isStructured = parsed.kind === 'array' || parsed.kind === 'object';
        const displayKeyLabel = formatDetailKeyLabel(r.key, t);
        const hasAliasLabel =
          Boolean(t) && hasKnownDetailKeyLabel(r.key) && displayKeyLabel !== r.key;
        const isEditing = readable.editingRowIds.has(r._rowId);
        if (isStructured || hasAliasLabel) {
          return (
            <FormKvReadableRow
              key={r._rowId}
              rowKey={r.key}
              rowIndex={i}
              valText={r.valText}
              effectiveValue={effectiveValue}
              parsed={parsed}
              displayKeyLabel={displayKeyLabel}
              isDup={isDup}
              isEditing={isStructured && isEditing}
              disabled={disabled}
              disabledProp={disabledProp}
              readOnly={readOnly}
              draftJson={readable.rawDraftByRowId[r._rowId]}
              jsonError={readable.rawErrorByRowId[r._rowId]}
              t={t}
              onUpdateValText={(valText) => updateRow(r._rowId, { valText })}
              onCommit={() => commitRows(rowsRef.current)}
              onUpdateStructured={(nextVal) => updateRowStructuredValue(r._rowId, nextVal)}
              onToggleEdit={(next) => readable.toggleEdit(r._rowId, next, effectiveValue)}
              onDraftJsonChange={(nextJson) => readable.setDraftJson(r._rowId, nextJson)}
              onJsonError={(msg) => readable.setJsonError(r._rowId, msg)}
              onDelete={() => deleteRow(r._rowId)}
            />
          );
        }

        return (
          <div key={r._rowId} className="card-form-kv-row">
            <Input
              size="small"
              type="text"
              className={isDup ? 'is-dup' : undefined}
              input={{ className: `card-form-kv-key${isDup ? ' is-dup' : ''}` }}
              aria-label={kvKeyAriaLabel(t, i + 1)}
              title={isDup ? kvDuplicateKeyTitle(t) : undefined}
              value={r.key}
              disabled={disabledProp}
              readOnly={readOnly && !disabledProp}
              onChange={(e) => updateRow(r._rowId, { key: e.target.value })}
              onBlur={() => commitRows(rowsRef.current)}
            />
            <Input
              size="small"
              type="text"
              input={{ className: 'card-form-kv-value' }}
              aria-label={kvValueAriaLabel(t, i + 1)}
              value={r.valText}
              disabled={disabledProp}
              readOnly={readOnly && !disabledProp}
              onChange={(e) => updateRow(r._rowId, { valText: e.target.value })}
              onBlur={() => commitRows(rowsRef.current)}
            />
            <button
              type="button"
              className="card-form-kv-delete"
              aria-label={kvDeleteAriaLabel(t, i + 1)}
              title="×"
              disabled={disabled}
              onClick={() => deleteRow(r._rowId)}
            >
              ×
            </button>
          </div>
        );
      })}
      <button type="button" className="card-form-kv-add" disabled={disabled} onClick={addRow}>
        {kvAddRowLabel(t)}
      </button>
    </div>
  );
}
