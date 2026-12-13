/** Check actual locale YAML: English fallback would otherwise hide missing Chinese labels. */
import { expect, it } from 'vitest';
import en from '../src/shared/i18n/en-US/models.yaml?raw';
import zh from '../src/shared/i18n/zh-CN/models.yaml?raw';
import { loadYamlDocument } from '../src/shared/utils/yaml';
import { translate } from '../src/shared/i18n/useI18n';

function leaves(value: unknown, prefix = ''): Record<string, string> {
  if (typeof value === 'string') return { [prefix]: value };
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).flatMap(([key, nested]) =>
      Object.entries(leaves(nested, prefix ? `${prefix}.${key}` : key)),
    ),
  );
}
const english = leaves(loadYamlDocument(en));
const chinese = leaves(loadYamlDocument(zh));

it('has matching nonempty locale keys and interpolation variables in both actual YAML files', () => {
  expect(Object.keys(chinese).sort()).toEqual(Object.keys(english).sort());
  expect(Object.keys(english).length).toBeGreaterThan(0);
  for (const [key, label] of Object.entries(english)) {
    expect(label.trim(), key).not.toBe('');
    expect(chinese[key].trim(), key).not.toBe('');
    expect(chinese[key].match(/\{\w+\}/g) ?? [], key).toEqual(label.match(/\{\w+\}/g) ?? []);
  }
});

it('resolves all rerank resource and query labels through the English production translator', () => {
  for (const key of Object.keys(english)) expect(translate('en-US', key), key).not.toBe(key);
  expect(translate('en-US', 'rerankDetails.characterRange', { start: 0, end: 12 })).toContain(
    '[0, 12)',
  );
});

it('resolves all rerank resource and query labels through the Chinese production translator', () => {
  for (const key of Object.keys(chinese)) expect(translate('zh-CN', key), key).not.toBe(key);
  expect(translate('zh-CN', 'rerankDetails.characterRange', { start: 0, end: 12 })).toContain(
    '[0, 12)',
  );
});
