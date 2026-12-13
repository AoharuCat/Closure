/** New developer/sample and shared feedback labels must never display unresolved keys. */
import { parse as loadYaml } from 'yaml';
import en from '../src/shared/i18n/en-US/workspace.yaml?raw';
import zh from '../src/shared/i18n/zh-CN/workspace.yaml?raw';
import { describe, expect, it } from 'vitest';
import { translate } from '../src/shared/i18n/useI18n';

function keys(value: unknown, prefix = ''): string[] {
  return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) =>
    typeof child === 'string' ? [`${prefix}${key}`] : keys(child, `${prefix}${key}.`),
  );
}
describe('Fluent locale domain', () => {
  it('has matching, fully resolvable English and Chinese keys', () => {
    const all = keys(loadYaml(en));
    expect(keys(loadYaml(zh)).sort()).toEqual([...all].sort());
    for (const locale of ['en-US', 'zh-CN'])
      for (const key of all) {
        expect(translate(locale, key)).not.toBe(key);
      }
  });
});
