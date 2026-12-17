/**
 * CR-24（09-12 子2 review 批）：modelDisplayName 显示名三级回退序钉死——
 * 模型别名 → key.name / modelId（键在、模型缺或别名空）→ keyId / modelId（键失联）。
 * 失效条目宁可难看不可误导；回退序是通知条/当前模型 chip/终态徽标/链卡切换行四处
 * 共用单源（modelDisplay.ts），此处防回退序回归（缺模型错落 keyId 会把可读的
 * 供应商名换成机器 id）。
 */
import { describe, expect, it } from 'vitest';
import type { ApiKeyEntry, ModelConfig, ModelRef } from '@closure/shared-contracts';
import {
  fallbackKindLabelKey,
  fallbackReasonLabel,
  modelDisplayName,
  modelProviderName,
  modelRouteLabel,
  providerNameForKeyId,
} from '../src/shared/model/modelDisplay';

const key: ApiKeyEntry = {
  id: 'key_001',
  name: '主中转',
  protocol: 'openai-compatible',
  baseUrl: 'https://api.example.com',
  apiKey: 'sk-test',
  models: [
    { id: 'gpt-4o', alias: 'GPT 4o', capability: 'text', enabled: true },
    { id: 'no-alias-model', alias: '', capability: 'text', enabled: true },
  ],
};
const config: ModelConfig = { keys: [key] };

function ref(modelId: string, keyId = 'key_001'): ModelRef {
  return { keyId, modelId };
}

describe('modelDisplayName 三级回退（CR-24）', () => {
  it('模型在且别名非空 → 别名', () => {
    expect(modelDisplayName(config, ref('gpt-4o'))).toBe('GPT 4o');
  });

  it('模型在但别名为空 → key.name / modelId（供应商人话名，非 keyId）', () => {
    expect(modelDisplayName(config, ref('no-alias-model'))).toBe('主中转 / no-alias-model');
  });

  it('键在、模型缺（指派活得比模型久）→ key.name / modelId（非 keyId）', () => {
    expect(modelDisplayName(config, ref('deleted-model'))).toBe('主中转 / deleted-model');
  });

  it('键失联（键删/跨项目配置）→ keyId / modelId 原文', () => {
    expect(modelDisplayName(config, ref('gpt-4o', 'key_gone'))).toBe('key_gone / gpt-4o');
    expect(modelDisplayName(undefined, ref('gpt-4o'))).toBe('key_001 / gpt-4o');
  });

  it('无 ref → 空串', () => {
    expect(modelDisplayName(config, undefined)).toBe('');
  });
});

describe('fallbackKindLabelKey 分类前缀映射', () => {
  it('六类已知 kind → i18n key；未知 kind → 空串（调用方回显原文前缀）', () => {
    expect(fallbackKindLabelKey('quota: HTTP 429')).toBe('agent.fallbackKindQuota');
    expect(fallbackKindLabelKey('auth: bad key')).toBe('agent.fallbackKindAuth');
    expect(fallbackKindLabelKey('timeout: 60s')).toBe('agent.fallbackKindTimeout');
    expect(fallbackKindLabelKey('server: 502')).toBe('agent.fallbackKindServer');
    expect(fallbackKindLabelKey('network: fetch failed')).toBe('agent.fallbackKindNetwork');
    expect(fallbackKindLabelKey('config: key gone')).toBe('agent.fallbackKindConfig');
    expect(fallbackKindLabelKey('mystery: something')).toBe('');
  });

  it('safety 前缀映射到 agent.fallbackKindSafety，既有分类保持原 key', () => {
    expect(fallbackKindLabelKey('safety:enhanced-safety-refusal')).toBe('agent.fallbackKindSafety');
    expect(fallbackKindLabelKey('circuit-open: breaker')).toBe('agent.fallbackKindCircuitOpen');
    expect(fallbackKindLabelKey('budget: limit')).toBe('agent.fallbackKindBudget');
  });
});

describe('modelProviderName / providerNameForKeyId / modelRouteLabel', () => {
  it('始终取连接名 key.name（trim），缺 name 或找不到连接时回退 keyId', () => {
    expect(modelProviderName(config, ref('gpt-4o'))).toBe('主中转');
    expect(
      modelProviderName(
        { keys: [{ ...key, id: 'key_blank', name: '   ' }] },
        ref('gpt-4o', 'key_blank'),
      ),
    ).toBe('key_blank');
    expect(modelProviderName(config, ref('gpt-4o', 'key_gone'))).toBe('key_gone');
    expect(modelProviderName(undefined, ref('gpt-4o'))).toBe('key_001');
    expect(modelProviderName(config, undefined)).toBe('');
    expect(providerNameForKeyId([{ id: 'k', name: '  Relay  ' }], 'k')).toBe('Relay');
    expect(providerNameForKeyId(undefined, 'k')).toBe('k');
  });

  it('modelRouteLabel = 连接名 / 实际 modelId（缺 ref 为空串）', () => {
    expect(modelRouteLabel(config, ref('gpt-4o'))).toBe('主中转 / gpt-4o');
    expect(modelRouteLabel(config, ref('missing', 'key_gone'))).toBe('key_gone / missing');
    expect(modelRouteLabel(config, undefined)).toBe('');
  });
});

describe('fallbackReasonLabel 人话原因', () => {
  const t = (key: string) => `T:${key}`;

  it('已知 kind → i18n 标签；safety 命中新增键', () => {
    expect(fallbackReasonLabel('quota: HTTP 429', t)).toBe('T:agent.fallbackKindQuota');
    expect(fallbackReasonLabel('safety:enhanced-safety-refusal', t)).toBe(
      'T:agent.fallbackKindSafety',
    );
  });

  it('自定义/未知 reason 原样回显；空/空白 → 空串', () => {
    expect(fallbackReasonLabel('custom-upstream: weird', t)).toBe('custom-upstream: weird');
    expect(fallbackReasonLabel('  ', t)).toBe('');
    expect(fallbackReasonLabel(undefined, t)).toBe('');
  });
});
