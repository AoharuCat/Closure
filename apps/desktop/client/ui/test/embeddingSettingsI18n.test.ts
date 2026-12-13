import { describe, expect, it } from 'vitest';
import { loadYamlDocument } from '../src/shared/utils/yaml';
import { translate } from '../src/shared/i18n/useI18n';
import {
  formatEmbeddingErrorCode,
  formatLocalDecisionError,
  formatRerankerErrorCode,
} from '../src/features/model-settings/localModelErrorFormat';
import en from '../src/shared/i18n/en-US/models.yaml?raw';
import zh from '../src/shared/i18n/zh-CN/models.yaml?raw';
function leaves(value: unknown, prefix = ''): string[] {
  if (typeof value === 'string') return [prefix];
  return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) =>
    leaves(child, prefix ? `${prefix}.${key}` : key),
  );
}
describe('UI4-A locale completeness', () => {
  it('every retrieval label exists in both locale leaves and resolves through the real translator', () => {
    const english = leaves(loadYamlDocument(en));
    const chinese = leaves(loadYamlDocument(zh));
    expect(english.sort()).toEqual(chinese.sort());
    for (const key of english)
      for (const locale of ['en-US', 'zh-CN']) expect(translate(locale, key)).not.toBe(key);
    const guidance = {
      'en-US': {
        indexSeparate:
          'After loading a model or connecting, check the index status for the craft library and each project.',
        degradedAction:
          'Check the active retrieval backend, then rebuild this index. Load the model or connect first if needed.',
      },
      'zh-CN': {
        indexSeparate: '加载模型或连接云端后，请分别查看全局手艺库和各作品的索引状态。',
        degradedAction: '先检查当前检索后端，再重建此索引；必要时先加载模型或连接云端。',
      },
    };
    for (const [locale, expected] of Object.entries(guidance)) {
      expect(translate(locale, 'embeddingSettings.indexSeparate')).toBe(expected.indexSeparate);
      expect(translate(locale, 'kbIndex.degradedAction')).toBe(expected.degradedAction);
    }
  });

  it('localizes ArtifactStore and EmbeddingSettings error codes without leaking raw codes', () => {
    const codes = [
      'artifact-source-invalid',
      'artifact-http-failed',
      'artifact-timeout',
      'artifact-cancelled',
      'artifact-size-mismatch',
      'artifact-hash-mismatch',
      'artifact-range-corrupt',
      'artifact-space-unavailable',
      'artifact-busy',
      'artifact-operation-not-current',
      'artifact-verification-failed',
      'artifact-not-verified',
      'artifact-catalog-invalid',
      'artifact-publish-failed',
      'artifact-publish-restore-failed',
      'embedding-busy',
      'embedding-source-scope-empty',
      'embedding-settings-unavailable',
      'disposal-failed',
      'runtime-failed',
      'invalid-vector',
    ];
    for (const locale of ['zh-CN', 'en-US'] as const) {
      const t = (key: string, vars?: Record<string, string | number>) =>
        translate(locale, key, vars);
      for (const code of codes) {
        const rendered = formatEmbeddingErrorCode(t, code);
        expect(rendered, `${locale}:${code}`).not.toBe(code);
        expect(rendered, `${locale}:${code}`).not.toContain(code);
        expect(rendered.trim().length, `${locale}:${code}`).toBeGreaterThan(0);
      }
    }
    expect(
      formatEmbeddingErrorCode((k, v) => translate('zh-CN', k, v), 'artifact-source-invalid'),
    ).toBe('模型下载地址或重定向来源校验未通过');
    expect(
      formatEmbeddingErrorCode((k, v) => translate('en-US', k, v), 'artifact-source-invalid'),
    ).toBe('Model download URL or redirect source validation failed');
  });

  it('localizes GTE reranker and H2O local decision download error codes without leaking raw codes', () => {
    for (const locale of ['zh-CN', 'en-US'] as const) {
      const t = (key: string, vars?: Record<string, string | number>) =>
        translate(locale, key, vars);
      for (const code of [
        'artifact-range-corrupt',
        'artifact-invalid',
        'artifact-catalog-invalid',
        'runtime-failed',
      ]) {
        const rendered = formatRerankerErrorCode(t, code);
        expect(rendered, `${locale}:${code}`).not.toBe(code);
        expect(rendered, `${locale}:${code}`).not.toContain(code);
      }
      for (const raw of [
        'local-llama:download-url-untrusted-domain',
        'local-llama:download-range-corrupt',
        'local-llama:download-http-502',
        'local-llama:download-size-mismatch: expected 100, received 50',
        'local-llama:download-cancelled',
        'local-llama:local-llama-busy',
      ]) {
        const rendered = formatLocalDecisionError(t, raw);
        expect(rendered, `${locale}:${raw}`).not.toContain('local-llama:');
        expect(rendered, `${locale}:${raw}`).not.toContain('download-');
      }
    }
  });
});
