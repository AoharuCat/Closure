/**
 * 演化阶段覆写映射编辑器（自 EvolutionStagesSection.tsx 拆分，保持单文件 ≤ 800L 且严格不超基线）。
 * 内置字段采用分组中文下拉（保留规范点路径与历史未知键兜底），自定义字段优先展示中文 label。
 */

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { CustomFieldDef } from '@closure/shared-contracts';
import { Button, Select } from '../../shared/components/fluent';
import type { Translate } from './fieldSpec';

export interface AnchorSuggestionItem {
  value: string;
  gloss: string;
  groupLabel?: string;
}

export function FocusDatalistInput({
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

export function OverrideMapEditor({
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
      if (!k || Object.prototype.hasOwnProperty.call(out, k)) continue;
      out[k] = parseOverrideDraftValue(r.value, customDefsByKey?.get(k));
    }
    const finalRec = Object.keys(out).length > 0 ? out : undefined;
    lastJsonRef.current = JSON.stringify(
      finalRec
        ? Object.entries(finalRec).map(([k, v]) => ({ key: k, value: formatOverrideValue(v) }))
        : [],
    );
    onCommitRecord(finalRec);
  };

  const groupedSuggestions = useMemo(() => {
    const groups = new Map<string, AnchorSuggestionItem[]>();
    for (const s of suggestions) {
      const g = s.groupLabel ?? '';
      const bucket = groups.get(g);
      if (bucket) bucket.push(s);
      else groups.set(g, [s]);
    }
    return Array.from(groups.entries());
  }, [suggestions]);
  const knownKeys = useMemo(() => new Set(suggestions.map((s) => s.value)), [suggestions]);
  const useSelectPicker = suggestions.length > 0;

  return (
    <div className="card-form-subcard-field" data-evolution-overrides={dataKind}>
      <span className="card-form-field-label">{title}</span>
      <div className="card-form-kv">
        {rows.map((row, idx) => {
          const hasLegacyKey = row.key.trim().length > 0 && !knownKeys.has(row.key.trim());
          return (
            <div
              key={idx}
              className="card-form-kv-row"
              data-evolution-override-row={`${dataKind}-${idx}`}
            >
              {useSelectPicker ? (
                <Select
                  size="small"
                  aria-label={`${title} · ${t('settingPage.kvKeyAria', { index: idx + 1 })}`}
                  data-evolution-field={`${dataKind}OverrideKey`}
                  value={row.key}
                  disabled={readOnly}
                  onChange={(e) => {
                    const nextKey = e.target.value;
                    const next = rows.map((r, i) => (i === idx ? { ...r, key: nextKey } : r));
                    setRows(next);
                    emitRows(next);
                  }}
                >
                  <option value="">{keyPlaceholder}</option>
                  {groupedSuggestions.map(([gLabel, items]) =>
                    gLabel ? (
                      <optgroup key={gLabel} label={gLabel}>
                        {items.map((s) => (
                          <option key={s.value} value={s.value}>
                            {s.gloss}
                          </option>
                        ))}
                      </optgroup>
                    ) : (
                      items.map((s) => (
                        <option key={s.value} value={s.value}>
                          {s.gloss}
                        </option>
                      ))
                    ),
                  )}
                  {hasLegacyKey && (
                    <option value={row.key}>
                      {t('settingLocksTimeline.evolution.legacyOverrideOption', { key: row.key })}
                    </option>
                  )}
                </Select>
              ) : (
                <FocusDatalistInput
                  value={row.key}
                  placeholder={keyPlaceholder}
                  ariaLabel={`${title} · ${t('settingPage.kvKeyAria', { index: idx + 1 })}`}
                  disabled={readOnly}
                  suggestions={suggestions}
                  dataAttr={`${dataKind}OverrideKey`}
                  onChange={(nextKey) => {
                    setRows(rows.map((r, i) => (i === idx ? { ...r, key: nextKey } : r)));
                  }}
                  onBlur={() => emitRows(rows)}
                />
              )}
              <input
                type="text"
                className="card-form-subcard-input"
                aria-label={`${title} · ${t('settingPage.kvValueAria', { index: idx + 1 })}`}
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
          );
        })}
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
