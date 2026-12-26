/**
 * 设定卡「自由补充」可读化行与嵌套键值树渲染（自 formControls.tsx 拆分，保持单文件 ≤ 800L）。
 */

import { useState } from 'react';
import { Collapsible } from '../../shared/components/Collapsible';
import { Button, Input, Textarea } from '../../shared/components/fluent';
import { kvDeleteAriaLabel, kvDuplicateKeyTitle, type Translate } from './fieldSpec';
import { FormChipsControl } from './formControls';
import {
  buildReadableDetailEntries,
  formatDetailItemText,
  formatDetailObjectSummary,
  formatPrettyJson,
  serializeStructuredEdit,
  type ParsedDetailValue,
  type ReadableDetailEntry,
} from './settingDetailsDisplay';

function ReadableDetailTree({ entries }: { entries: readonly ReadableDetailEntry[] }) {
  return (
    <div className="card-form-kv-tree">
      {entries.map((entry, idx) => (
        <div key={`${entry.key}-${idx}`} className="card-form-kv-tree-item">
          <span className="card-form-kv-tree-label">{entry.label}</span>
          {entry.children && entry.children.length > 0 ? (
            <ReadableDetailTree entries={entry.children} />
          ) : (
            <span className="card-form-kv-tree-value">{entry.valueText}</span>
          )}
        </div>
      ))}
    </div>
  );
}

export interface KvRow {
  _rowId: string;
  key: string;
  valText: string;
  origKey: string | null;
  origValText: string | null;
  origValue: unknown;
}
let nextKvRowSeq = 0;
export function allocKvRowId(): string {
  nextKvRowSeq += 1;
  return `kv-row-${nextKvRowSeq}`;
}
export function valueToText(v: unknown): string {
  if (v === undefined) return '';
  if (typeof v === 'string') return v;
  const s = JSON.stringify(v);
  return s === undefined ? '' : s;
}
export function initKvRows(details: Record<string, unknown> | undefined): KvRow[] {
  if (!details) return [];
  return Object.entries(details).map(([k, v]) => {
    const text = valueToText(v);
    return {
      _rowId: allocKvRowId(),
      key: k,
      valText: text,
      origKey: k,
      origValText: text,
      origValue: v,
    };
  });
}

export function buildKvRecord(source: readonly KvRow[]): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  for (const r of source) {
    const effectiveValue = r.valText === r.origValText ? r.origValue : r.valText;
    const key = r.key.trim();
    if (!key) {
      if (r.origKey !== null && !(r.origKey in out)) out[r.origKey] = effectiveValue;
      continue;
    }
    if (key in out) continue;
    out[key] = effectiveValue;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function createEmptyKvRow(): KvRow {
  return {
    _rowId: allocKvRowId(),
    key: '',
    valText: '',
    origKey: null,
    origValText: null,
    origValue: undefined,
  };
}

export function useFormKvReadableState() {
  const [editingRowIds, setEditingRowIds] = useState<Set<string>>(() => new Set());
  const [rawDraftByRowId, setRawDraftByRowId] = useState<Record<string, string>>({});
  const [rawErrorByRowId, setRawErrorByRowId] = useState<Record<string, string>>({});

  const reset = () => {
    setEditingRowIds(new Set());
    setRawDraftByRowId({});
    setRawErrorByRowId({});
  };
  const toggleEdit = (rowId: string, nextEditing: boolean, currentVal: unknown) => {
    setEditingRowIds((prev) => {
      const copy = new Set(prev);
      if (nextEditing) copy.add(rowId);
      else copy.delete(rowId);
      return copy;
    });
    if (nextEditing) {
      setRawDraftByRowId((prev) => ({ ...prev, [rowId]: formatPrettyJson(currentVal) }));
    }
    setRawErrorByRowId((prev) => {
      if (!prev[rowId]) return prev;
      const next = { ...prev };
      delete next[rowId];
      return next;
    });
  };
  const setDraftJson = (rowId: string, nextJson: string) => {
    setRawDraftByRowId((prev) => ({ ...prev, [rowId]: nextJson }));
    setRawErrorByRowId((prev) => {
      if (!prev[rowId]) return prev;
      const next = { ...prev };
      delete next[rowId];
      return next;
    });
  };
  const setJsonError = (rowId: string, msg: string) =>
    setRawErrorByRowId((prev) => ({ ...prev, [rowId]: msg }));

  return {
    editingRowIds,
    rawDraftByRowId,
    rawErrorByRowId,
    reset,
    toggleEdit,
    setDraftJson,
    setJsonError,
  };
}

export interface FormKvReadableRowProps {
  rowKey: string;
  rowIndex: number;
  valText: string;
  effectiveValue: unknown;
  parsed: ParsedDetailValue;
  displayKeyLabel: string;
  isDup: boolean;
  isEditing: boolean;
  disabled: boolean;
  disabledProp: boolean;
  readOnly: boolean;
  draftJson?: string;
  jsonError?: string;
  t?: Translate;
  onUpdateValText: (nextText: string) => void;
  onCommit: () => void;
  onUpdateStructured: (nextValue: unknown) => void;
  onToggleEdit: (nextEditing: boolean) => void;
  onDraftJsonChange: (nextJson: string) => void;
  onJsonError: (msg: string) => void;
  onDelete: () => void;
}

export function FormKvReadableRow({
  rowKey,
  rowIndex,
  valText,
  effectiveValue,
  parsed,
  displayKeyLabel,
  isDup,
  isEditing,
  disabled,
  disabledProp,
  readOnly,
  draftJson,
  jsonError,
  t,
  onUpdateValText,
  onCommit,
  onUpdateStructured,
  onToggleEdit,
  onDraftJsonChange,
  onJsonError,
  onDelete,
}: FormKvReadableRowProps) {
  const editLabel = t ? t('settingPage.detailsLabels.editAction') : '编辑';
  const doneLabel = t ? t('settingPage.detailsLabels.doneAction') : '完成';
  const cancelLabel = t ? t('settingPage.detailsLabels.cancelAction') : '取消';
  const invalidJsonLabel = t
    ? t('settingPage.detailsLabels.invalidJsonError')
    : '格式无效，已保留原值';
  const isArray = parsed.kind === 'array';
  const isObject = parsed.kind === 'object';

  if (!isEditing) {
    return (
      <div
        className={`card-form-kv-row card-form-kv-row--readable${isObject ? ' card-form-kv-row--object' : ''}`}
        data-kv-raw-key={rowKey}
      >
        <span
          className={`card-form-kv-key-label${isDup ? ' is-dup' : ''}`}
          title={isDup ? kvDuplicateKeyTitle(t) : rowKey}
        >
          {displayKeyLabel}
        </span>
        <div className="card-form-kv-readable-val">
          {isArray ? (
            <div className="card-form-kv-array-chips" data-kv-array-chips={rowKey}>
              {parsed.items.length > 0 ? (
                parsed.items.map((item, idx) => (
                  <span key={idx} className="card-form-chip">
                    {formatDetailItemText(item, t)}
                  </span>
                ))
              ) : (
                <span className="card-form-kv-empty-text">
                  {t ? t('settingPage.detailsLabels.emptyList') : '空'}
                </span>
              )}
            </div>
          ) : isObject ? (
            <div data-kv-object-card={rowKey}>
              <Collapsible
                className="card-form-kv-object-card"
                headerClassName="card-form-kv-object-summary"
                bodyClassName="card-form-kv-object-body"
                chevron="start"
                chevronIcons={{ open: 'expand_more', closed: 'chevron_right' }}
                chevronClassName="card-form-quickpick-chevron"
                header={formatDetailObjectSummary(parsed.record, t)}
              >
                <ReadableDetailTree entries={buildReadableDetailEntries(parsed.record, t)} />
              </Collapsible>
            </div>
          ) : (
            <Input
              size="small"
              type="text"
              input={{ className: 'card-form-kv-value' }}
              aria-label={displayKeyLabel}
              value={valText}
              disabled={disabledProp}
              readOnly={readOnly && !disabledProp}
              onChange={(e) => onUpdateValText(e.target.value)}
              onBlur={onCommit}
            />
          )}
        </div>
        <div className="card-form-kv-row-actions">
          {!disabled && (isArray || isObject) && (
            <Button
              appearance="subtle"
              size="small"
              type="button"
              onClick={() => onToggleEdit(true)}
            >
              {editLabel}
            </Button>
          )}
          <Button
            appearance="transparent"
            size="small"
            type="button"
            className="card-form-kv-delete"
            aria-label={kvDeleteAriaLabel(t, rowIndex + 1)}
            title="×"
            disabled={disabled}
            onClick={onDelete}
          >
            ×
          </Button>
        </div>
      </div>
    );
  }

  if (parsed.kind === 'array' && parsed.allStrings) {
    const stringItems = parsed.items.map(String);
    return (
      <div className="card-form-kv-row card-form-kv-row--editing" data-kv-raw-key={rowKey}>
        <span className="card-form-kv-key-label" title={rowKey}>
          {displayKeyLabel}
        </span>
        <div className="card-form-kv-readable-val">
          <FormChipsControl
            label={displayKeyLabel}
            value={stringItems}
            disabled={disabled}
            t={t}
            onAdd={(rawItem) => {
              const trimmed = rawItem.trim();
              if (!trimmed || stringItems.includes(trimmed)) return;
              onUpdateStructured(
                serializeStructuredEdit([...stringItems, trimmed], parsed.fromJsonString),
              );
            }}
            onRemove={(item) => {
              onUpdateStructured(
                serializeStructuredEdit(
                  stringItems.filter((x) => x !== item),
                  parsed.fromJsonString,
                ),
              );
            }}
          />
        </div>
        <div className="card-form-kv-row-actions">
          <Button
            appearance="subtle"
            size="small"
            type="button"
            onClick={() => onToggleEdit(false)}
          >
            {doneLabel}
          </Button>
        </div>
      </div>
    );
  }

  const resolvedDraft = draftJson ?? formatPrettyJson(effectiveValue);
  return (
    <div className="card-form-kv-row card-form-kv-row--editing" data-kv-raw-key={rowKey}>
      <span className="card-form-kv-key-label" title={rowKey}>
        {displayKeyLabel}
      </span>
      <div className="card-form-kv-readable-val">
        <Textarea
          size="small"
          rows={5}
          aria-label={displayKeyLabel}
          value={resolvedDraft}
          disabled={disabled}
          onChange={(_, data) => onDraftJsonChange(data.value)}
        />
        {jsonError && <span className="card-form-kv-json-error">{jsonError}</span>}
      </div>
      <div className="card-form-kv-row-actions">
        <Button
          appearance="primary"
          size="small"
          type="button"
          onClick={() => {
            try {
              const nextParsed: unknown = JSON.parse(resolvedDraft);
              onUpdateStructured(
                serializeStructuredEdit(
                  nextParsed,
                  parsed.kind !== 'scalar' && parsed.fromJsonString,
                ),
              );
              onToggleEdit(false);
            } catch {
              onJsonError(invalidJsonLabel);
            }
          }}
        >
          {doneLabel}
        </Button>
        <Button appearance="subtle" size="small" type="button" onClick={() => onToggleEdit(false)}>
          {cancelLabel}
        </Button>
      </div>
    </div>
  );
}
