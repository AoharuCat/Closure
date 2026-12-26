/**
 * 设定页白话展示回归测试（裸英文、代码路径、内部审计键隐藏、JSON 可读化、内置字段覆写下拉）。
 */

import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import type { AssetCard } from '@closure/shared-contracts';
import { formatRelationTypeBadge } from '../src/features/setting/cardFormHelpers';
import {
  buildReadableDetailEntries,
  formatDetailKeyLabel,
  formatDetailObjectSummary,
  isHiddenInternalDetailKey,
  parseDetailStructuredValue,
  serializeStructuredEdit,
} from '../src/features/setting/settingDetailsDisplay';
import { FormKvTable } from '../src/features/setting/formControls';
import { EvolutionStagesSection } from '../src/features/setting/EvolutionStagesSection';
import { formatScopeSummary } from '../src/features/setting/CardTemporalEvidenceSection';
import { CardForm } from '../src/features/setting/CardForm';
import { translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';

const tZh = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);

describe('setting plain language helpers', () => {
  it('formatRelationTypeBadge strips raw English enum suffixes', () => {
    expect(formatRelationTypeBadge('alliance', undefined, tZh)).toBe('同盟');
    expect(formatRelationTypeBadge('rivalry', undefined, tZh)).toBe('对立');
    expect(formatRelationTypeBadge('custom', undefined, tZh)).toBe('自定义');
    expect(formatRelationTypeBadge('custom', '血契', tZh)).toBe('自定义 · 血契');
  });

  it('isHiddenInternalDetailKey matches internal audit keys only', () => {
    expect(isHiddenInternalDetailKey('lastAuditOverride')).toBe(true);
    expect(isHiddenInternalDetailKey('runId')).toBe(true);
    expect(isHiddenInternalDetailKey('contradictionId')).toBe(true);
    expect(isHiddenInternalDetailKey('__internalTrace')).toBe(true);
    expect(isHiddenInternalDetailKey('aliases')).toBe(false);
    expect(isHiddenInternalDetailKey('作者备注')).toBe(false);
  });

  it('parseDetailStructuredValue handles JSON strings and falls back on malformed JSON', () => {
    const arr = parseDetailStructuredValue('["织轮","Ratchet"]');
    expect(arr.kind).toBe('array');
    if (arr.kind === 'array') {
      expect(arr.items).toEqual(['织轮', 'Ratchet']);
      expect(arr.fromJsonString).toBe(true);
      expect(arr.allStrings).toBe(true);
    }

    const obj = parseDetailStructuredValue('{"addressMatrix":{"self":"我"}}');
    expect(obj.kind).toBe('object');
    if (obj.kind === 'object') {
      const entries = buildReadableDetailEntries(obj.record, tZh);
      expect(entries[0].label).toBe('称呼对照表');
      expect(entries[0].children?.[0].valueText).toBe('我');
    }

    const bad = parseDetailStructuredValue('{not json}');
    expect(bad.kind).toBe('scalar');
  });

  it('formatDetailKeyLabel maps known camelCase keys in zh-CN', () => {
    expect(formatDetailKeyLabel('aliases', tZh)).toBe('别名');
    expect(formatDetailKeyLabel('namingProfile', tZh)).toBe('称呼与命名档案');
    expect(formatDetailKeyLabel('threeStateMicroActions', tZh)).toBe('三态微动作');
    expect(formatDetailKeyLabel('未知自定义键', tZh)).toBe('未知自定义键');
  });
});

describe('FormKvTable readable structured display', () => {
  it('renders JSON array strings as chips and JSON objects as collapsible cards without raw JSON inputs', () => {
    const onCommit = vi.fn();
    const { container } = render(
      <FormKvTable
        details={{
          aliases: '["织轮","Ratchet"]',
          namingProfile: JSON.stringify({ addressMatrix: { peer: '老搭档' } }),
        }}
        t={tZh}
        onCommit={onCommit}
      />,
    );

    const aliasRow = container.querySelector('[data-kv-raw-key="aliases"]')!;
    expect(aliasRow.textContent).toContain('别名');
    expect(aliasRow.textContent).toContain('织轮');
    expect(aliasRow.textContent).toContain('Ratchet');
    expect(aliasRow.querySelector('input')).toBeNull();

    const profileRow = container.querySelector('[data-kv-raw-key="namingProfile"]')!;
    expect(profileRow.textContent).toContain('称呼与命名档案');
    expect(profileRow.querySelector('input')).toBeNull();
    expect(profileRow.textContent).not.toContain('{"addressMatrix"');
    expect(profileRow.querySelector('[data-kv-object-card="namingProfile"]')).not.toBeNull();
  });

  it('keeps chip edit mode open when parent re-renders equivalent details ref (P1-2)', () => {
    const onCommit = vi.fn();
    const { container, rerender } = render(
      <FormKvTable details={{ aliases: ['织轮'] }} t={tZh} onCommit={onCommit} />,
    );
    const editBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '编辑',
    )!;
    fireEvent.click(editBtn);
    expect(container.querySelector('.card-form-kv-row--editing')).not.toBeNull();

    // Parent passes a fresh object reference with identical serialized content
    rerender(<FormKvTable details={{ aliases: ['织轮'] }} t={tZh} onCommit={onCommit} />);
    expect(container.querySelector('.card-form-kv-row--editing')).not.toBeNull();
  });

  it('does not render dead edit button on scalar alias rows (P1-4)', () => {
    const { container } = render(
      <FormKvTable details={{ callsign: '暗鸦' }} t={tZh} onCommit={vi.fn()} />,
    );
    const row = container.querySelector('[data-kv-raw-key="callsign"]')!;
    expect(row.querySelector('input')).not.toBeNull();
    expect(
      Array.from(row.querySelectorAll('button')).find((b) => b.textContent?.trim() === '编辑'),
    ).toBeUndefined();
  });

  it('distinguishes author POV from reader POV in formatScopeSummary (P1-5)', () => {
    const baseScope = {
      h: { kind: 'whole-book-author-plan' as const },
      t: { kind: 'unknown' as const, reason: 'unset' },
    };
    const names = new Map<string, string>();
    const authorText = formatScopeSummary({ ...baseScope, pov: { kind: 'author' } }, tZh, names);
    const readerText = formatScopeSummary({ ...baseScope, pov: { kind: 'reader' } }, tZh, names);
    expect(authorText).toContain('作者全知视角');
    expect(readerText).toContain('读者视角');
    expect(authorText).not.toBe(readerText);
  });

  it('shows localized fallback for empty object and avoids double-quoting string edits (P2-3)', () => {
    expect(formatDetailObjectSummary({}, tZh)).toBe('空记录');
    expect(serializeStructuredEdit('纯文本', true)).toBe('纯文本');
    expect(serializeStructuredEdit(['a'], true)).toBe('["a"]');
  });
});

describe('EvolutionStagesSection grouped override picker', () => {
  it('uses grouped localized select options while preserving canonical paths and legacy unknown keys', () => {
    const onChange = vi.fn();
    const card = {
      id: 'char-1',
      type: 'character',
      name: '林雾',
      status: 'active',
    } as AssetCard;

    const { container } = render(
      <EvolutionStagesSection
        card={card}
        stages={[
          {
            stageId: 'stage-1',
            label: '中期蜕变',
            status: 'active',
            visibility: 'public',
            source: 'author',
            fieldOverrides: {
              'personality.surface': '铁血长老',
              'legacy.unknownField': '旧值',
            },
          },
        ]}
        t={tZh}
        onChange={onChange}
      />,
    );

    const selects = container.querySelectorAll<HTMLSelectElement>(
      'select[data-evolution-field="fieldOverrideKey"]',
    );
    expect(selects.length).toBe(2);
    expect(selects[0].value).toBe('personality.surface');
    expect(selects[0].textContent).not.toContain('personality.surface');
    expect(selects[0].selectedOptions[0].textContent).toContain('性格');

    // Legacy unknown path is preserved as an option so data is never lost
    expect(selects[1].value).toBe('legacy.unknownField');
    expect(selects[1].selectedOptions[0].textContent).toContain('保留项：legacy.unknownField');

    // Changing selection emits canonical dot path
    fireEvent.change(selects[0], { target: { value: 'personality.innerTruth' } });
    expect(onChange).toHaveBeenCalledTimes(1);
    const updated = onChange.mock.calls[0][0] as Array<{
      fieldOverrides?: Record<string, unknown>;
    }>;
    expect(updated[0].fieldOverrides).toHaveProperty('personality.innerTruth', '铁血长老');
  });
});

describe('CardForm hides internal audit keys but preserves them on save', () => {
  it('does not show lastAuditOverride / runId / __internal* in freeFormDetails and keeps them on save', () => {
    const onSave = vi.fn();
    const card = {
      id: 'char-2',
      type: 'character',
      name: '周衡',
      status: 'active',
      details: {
        lastAuditOverride: { runId: 'r-1', reason: 'audit' },
        runId: 'run-123',
        contradictionId: 'c-9',
        __internalFlag: true,
        习惯: '早起',
      },
    } as AssetCard;

    useAppStore.setState({ resolvedLocale: 'zh-CN' });
    const { container } = render(<CardForm card={card} onSave={onSave} />);
    const detailsSect = container.querySelector('.card-form-sect-details') as HTMLElement;
    expect(detailsSect.textContent).not.toContain('lastAuditOverride');
    expect(detailsSect.textContent).not.toContain('runId');
    expect(detailsSect.textContent).not.toContain('contradictionId');
    expect(detailsSect.textContent).not.toContain('__internalFlag');
    const keyInputs = detailsSect.querySelectorAll<HTMLInputElement>('.card-form-kv-key');
    expect(keyInputs.length).toBe(1);
    expect(keyInputs[0].value).toBe('习惯');

    const valInput = detailsSect.querySelector('.card-form-kv-value') as HTMLInputElement;
    fireEvent.change(valInput, { target: { value: '晨跑' } });
    fireEvent.blur(valInput);

    expect(onSave).toHaveBeenCalledTimes(1);
    const saved = onSave.mock.calls[0][0] as AssetCard;
    expect(saved.details).toEqual({
      lastAuditOverride: { runId: 'r-1', reason: 'audit' },
      runId: 'run-123',
      contradictionId: 'c-9',
      __internalFlag: true,
      习惯: '晨跑',
    });
  });
});
