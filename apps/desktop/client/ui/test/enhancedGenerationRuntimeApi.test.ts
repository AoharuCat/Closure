import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EnhancedGenerationRuntimeApi, EnhancedRuntimeGoal } from '@closure/shared-contracts';
import {
  enhancedGenerationRuntimeApi as api,
  extractEnhancedRuntimeControlErrorCode,
  formatEnhancedRuntimeError,
} from '../src/shared/api/enhancedGenerationRuntime';
import { _seedI18nMessagesForTest, translate } from '../src/shared/i18n/useI18n';
import zhAgentRaw from '../src/shared/i18n/zh-CN/agent.yaml?raw';
import { renderAgentErrorMessage } from '../src/shared/utils/agentErrorDisplay';
import { loadYamlDocument } from '../src/shared/utils/yaml';
const operation = { projectPath: '/work', sessionId: 'native', originalRequestId: 'request' };
const ref = { operation, goalKey: 'host-issued' };
const goal: EnhancedRuntimeGoal = {
  ref,
  family: 'write',
  completed: false,
  stage: 'resource-paused',
  publication: 'pending',
  revision: 2,
  canContinue: true,
  running: false,
};
const bridge = {
  resolveGoals: vi.fn(),
  listGoals: vi.fn(),
  readGoal: vi.fn(),
  readContentRatings: vi.fn(),
  continueGoal: vi.fn(),
  cancelGoal: vi.fn(),
} satisfies EnhancedGenerationRuntimeApi;
const control = { ref, actionId: 'author-click', expectedRevision: 2 };
beforeEach(() => {
  vi.resetAllMocks();
  Object.defineProperty(window, 'closureDesktop', {
    configurable: true,
    value: { chapter: { ...bridge } },
  });
  bridge.resolveGoals.mockResolvedValue({ status: 'available', goals: [goal] });
  bridge.listGoals.mockResolvedValue({ status: 'available', goals: [goal] });
  for (const method of [bridge.readGoal, bridge.continueGoal, bridge.cancelGoal])
    method.mockResolvedValue({ status: 'available', goal });
  bridge.readContentRatings.mockResolvedValue({
    status: 'available',
    ref,
    sources: [],
    candidateSummaries: [{ status: 'unknown', complete: false, cache: 'miss' }],
  });
});
describe('enhanced runtime renderer API boundary', () => {
  it('uses exactly six purpose-specific bridge methods and never manufactures a goal key', async () => {
    await api.resolveGoals({ projectPath: '/work', sessionId: 'parent' });
    await api.listGoals({ operation });
    await api.readGoal({ ref });
    await api.readContentRatings({ ref });
    await api.continueGoal({
      ...control,
      additionalBudget: { decisions: 4, moneyMicros: { USD: 10 } },
    });
    await api.cancelGoal(control);
    for (const method of Object.values(bridge)) expect(method).toHaveBeenCalledTimes(1);
    expect(bridge.resolveGoals).toHaveBeenCalledWith({ projectPath: '/work', sessionId: 'parent' });
    expect(bridge.continueGoal).toHaveBeenCalledWith({
      ...control,
      additionalBudget: { decisions: 4, moneyMicros: { USD: 10 } },
    });
  });
  it('rejects serialized grants, arbitrary budget units and Cancel additions before IPC', async () => {
    await expect(api.continueGoal({ ...control, authorAction: {} } as never)).rejects.toThrow();
    await expect(
      api.continueGoal({ ...control, additionalBudget: { decisions: 0 } }),
    ).rejects.toThrow();
    await expect(
      api.cancelGoal({ ...control, additionalBudget: { tokens: 1 } } as never),
    ).rejects.toThrow();
    expect(bridge.continueGoal).not.toHaveBeenCalled();
    expect(bridge.cancelGoal).not.toHaveBeenCalled();
  });
  it('refuses a substituted exact ref or operation and private fields in a public projection', async () => {
    bridge.readGoal.mockResolvedValueOnce({
      status: 'available',
      goal: { ...goal, ref: { ...ref, goalKey: 'foreign' } },
    });
    await expect(api.readGoal({ ref })).rejects.toThrow('ref-mismatch');
    bridge.listGoals.mockResolvedValueOnce({
      status: 'available',
      goals: [
        { ...goal, ref: { ...ref, operation: { ...operation, originalRequestId: 'foreign' } } },
      ],
    });
    await expect(api.listGoals({ operation })).rejects.toThrow('scope-mismatch');
    bridge.readGoal.mockResolvedValueOnce({
      status: 'available',
      goal: { ...goal, candidate: { id: 'private' } },
    });
    await expect(api.readGoal({ ref })).rejects.toThrow();
    bridge.readContentRatings.mockResolvedValueOnce({
      status: 'available',
      ref,
      sources: [],
      candidateSummaries: [
        { status: 'current', complete: true, cache: 'hit', levels: { sex: 'S0', violence: 'V0' } },
      ],
    });
    await expect(api.readContentRatings({ ref })).rejects.toThrow();
  });
  it('keeps unavailable mapping explicit and does not retry a lost control response', async () => {
    bridge.resolveGoals.mockResolvedValueOnce({ status: 'unavailable', reason: 'not-armed' });
    expect(await api.resolveGoals({ projectPath: '/work', sessionId: 'parent' })).toEqual({
      status: 'unavailable',
      reason: 'not-armed',
    });
    bridge.continueGoal.mockRejectedValueOnce(new Error('response-lost'));
    await expect(api.continueGoal(control)).rejects.toThrow('response-lost');
    expect(bridge.continueGoal).toHaveBeenCalledTimes(1);
    expect(bridge.cancelGoal).not.toHaveBeenCalled();
  });
  it('has no fallback when the real preload capability is absent', async () => {
    Object.defineProperty(window, 'closureDesktop', { configurable: true, value: undefined });
    await expect(api.readGoal({ ref })).rejects.toThrow('bridge-unavailable');
  });
  it('maps enhanced-generation:source-drifted to plain-language guidance', () => {
    _seedI18nMessagesForTest('zh-CN', loadYamlDocument(zhAgentRaw) as Record<string, unknown>);
    const tZh = (key: string) => translate('zh-CN', key);
    expect(extractEnhancedRuntimeControlErrorCode('enhanced-generation:source-drifted')).toBe(
      'source-drifted',
    );
    const formatted = formatEnhancedRuntimeError('source-drifted', tZh);
    expect(formatted).toContain('核实结果');
    expect(formatted).not.toContain('source-drifted');
    expect(renderAgentErrorMessage('Error: enhanced-generation:source-drifted', tZh)).toBe(
      formatted,
    );
  });
});
