import { describe, expect, it, vi } from 'vitest';
import type {
  PiNativeEnhancedAttempt,
  PiNativeEnhancedGoalConsumer,
} from '@closure/shared-contracts';
import {
  createSourceUpdateEnhancedConsumer,
  SOURCE_UPDATE_ENHANCED_FIELDS,
  type SourceUpdateEnhancedConsumerDeps,
} from '@closure/pi-runtime-host/runtime/sourceUpdates/sourceUpdateEnhancedConsumer';

type Data = Parameters<PiNativeEnhancedGoalConsumer['publish']>[0]['data'];
const data = (): Data =>
  Object.fromEntries(
    SOURCE_UPDATE_ENHANCED_FIELDS.map(({ name }) => [
      name,
      { storyTime: 1, title: name, subjects: [], patches: [] },
    ]),
  );
const operation = {
  projectPath: '/private-test',
  sessionId: 'actual-axis-member',
  originalRequestId: 'original-axis-request',
};
const candidateSha256 = 'a'.repeat(64);
const receipt = { nativeEffect: 'original-receipt' };
function closures() {
  return {
    runAxisNormal: vi
      .fn<SourceUpdateEnhancedConsumerDeps['runAxisNormal']>()
      .mockResolvedValue({ kind: 'candidate', data: data(), operation }),
    executeTool: vi.fn<SourceUpdateEnhancedConsumerDeps['executeTool']>(),
    readMaterial: vi.fn<NonNullable<SourceUpdateEnhancedConsumerDeps['readMaterial']>>(),
    publish: vi.fn<SourceUpdateEnhancedConsumerDeps['publish']>().mockResolvedValue(receipt),
    validatePublished: vi
      .fn<SourceUpdateEnhancedConsumerDeps['validatePublished']>()
      .mockResolvedValue(true),
    reconcilePublication: vi
      .fn<NonNullable<SourceUpdateEnhancedConsumerDeps['reconcilePublication']>>()
      .mockResolvedValue({ status: 'unknown' }),
    preparePublishedRevision: vi
      .fn<NonNullable<SourceUpdateEnhancedConsumerDeps['preparePublishedRevision']>>()
      .mockResolvedValue(false),
  };
}

describe('world source-update enhanced consumer', () => {
  it('exposes five object fields without a prompt, private locator or prefilled candidate', () => {
    expect(SOURCE_UPDATE_ENHANCED_FIELDS).toEqual(
      ['physical', 'cognitive', 'emotional', 'relational', 'factional'].map((name) => ({
        name,
        type: 'object',
      })),
    );
    expect(Object.isFrozen(SOURCE_UPDATE_ENHANCED_FIELDS)).toBe(true);
  });

  it.each(['normal', 'tagged'] as const)(
    'passes %s and the opaque attempt unchanged, retaining exact data and actual decision operation',
    async (strategy) => {
      const deps = closures(),
        candidate = { kind: 'candidate' as const, data: data(), operation };
      deps.runAxisNormal.mockResolvedValueOnce(candidate);
      // Only the host mints a real attempt. This inert identity exercises forwarding.
      const attempt = Object.freeze({}) as PiNativeEnhancedAttempt;
      const input = { strategy, attempt };
      expect(await createSourceUpdateEnhancedConsumer(deps).normal(input)).toBe(candidate);
      expect(deps.runAxisNormal).toHaveBeenCalledExactlyOnceWith(input);
      expect(deps.runAxisNormal.mock.calls[0]![0].attempt).toBe(attempt);
      expect(deps.publish).not.toHaveBeenCalled();
    },
  );

  const incomplete: [string, (complete: Data) => Data][] = [
    [
      'missing axis',
      (complete) => {
        const { factional: _missing, ...partial } = complete;
        return partial;
      },
    ],
    ['null axis', (complete) => ({ ...complete, physical: null })],
    ['array axis', (complete) => ({ ...complete, physical: [] })],
    [
      'missing explicit patches',
      (complete) => ({ ...complete, physical: { storyTime: 1, title: 'physical', subjects: [] } }),
    ],
    [
      'missing explicit subjects',
      (complete) => ({ ...complete, physical: { storyTime: 1, title: 'physical', patches: [] } }),
    ],
    [
      'invalid time',
      (complete) => ({
        ...complete,
        physical: { storyTime: 1.5, title: 'physical', subjects: [], patches: [] },
      }),
    ],
    [
      'empty title',
      (complete) => ({
        ...complete,
        physical: { storyTime: 1, title: '', subjects: [], patches: [] },
      }),
    ],
    ['extra answer-entry claim', (complete) => ({ ...complete, answerEntries: [] })],
  ];
  it.each(incomplete)(
    'does not turn %s into empty successful axes or publish it',
    async (_label, change) => {
      const deps = closures(),
        partial = change(data()),
        consumer = createSourceUpdateEnhancedConsumer(deps);
      deps.runAxisNormal.mockResolvedValueOnce({ kind: 'candidate', data: partial, operation });
      expect(await consumer.normal({ strategy: 'normal' })).toEqual({ kind: 'failed' });
      await expect(consumer.publish({ data: partial, candidateSha256 })).rejects.toThrow(
        'incomplete-axis-data',
      );
      expect(await consumer.validatePublished({ data: partial, receipt })).toBe(false);
      expect(
        await consumer.preparePublishedRevision!({ data: partial, receipt, candidateSha256 }),
      ).toBe(false);
      expect(deps.publish).not.toHaveBeenCalled();
      expect(deps.validatePublished).not.toHaveBeenCalled();
      expect(deps.preparePublishedRevision).not.toHaveBeenCalled();
    },
  );

  it('retains a real normal failure and propagates budget/cancellation causes without retries', async () => {
    const deps = closures(),
      consumer = createSourceUpdateEnhancedConsumer(deps);
    deps.runAxisNormal.mockResolvedValueOnce({ kind: 'failed' });
    expect(await consumer.normal({ strategy: 'normal' })).toEqual({ kind: 'failed' });
    const cause = new Error('private-original-budget-or-cancel');
    deps.runAxisNormal.mockRejectedValueOnce(cause);
    await expect(consumer.normal({ strategy: 'tagged' })).rejects.toBe(cause);
    expect(deps.runAxisNormal).toHaveBeenCalledTimes(2);
    expect(deps.publish).not.toHaveBeenCalled();
  });

  it('uses only the original tool/material bridges and producer receipt/readback, including false validation', async () => {
    const deps = closures(),
      consumer = createSourceUpdateEnhancedConsumer(deps),
      candidate = data();
    expect(consumer.executeTool).toBe(deps.executeTool);
    expect(consumer.readMaterial).toBe(deps.readMaterial);
    const publication = { data: candidate, candidateSha256 };
    expect(await consumer.publish(publication)).toBe(receipt);
    expect(deps.publish).toHaveBeenCalledExactlyOnceWith(publication);
    expect(await consumer.validatePublished({ data: candidate, receipt })).toBe(true);
    deps.validatePublished.mockResolvedValueOnce(false);
    expect(await consumer.validatePublished({ data: candidate, receipt })).toBe(false);
    expect(deps.validatePublished).toHaveBeenLastCalledWith({ data: candidate, receipt });
    expect(await consumer.preparePublishedRevision!({ ...publication, receipt })).toBe(false);
    expect(deps.preparePublishedRevision).toHaveBeenCalledExactlyOnceWith({
      ...publication,
      receipt,
    });
    expect(deps.runAxisNormal).not.toHaveBeenCalled();
  });

  it('reconciles only by read-only host evidence and never repeats a lost or unknown publication', async () => {
    const deps = closures(),
      consumer = createSourceUpdateEnhancedConsumer(deps),
      publication = { data: data(), candidateSha256 };
    const lost = new Error('original-effect-receipt-unknown');
    deps.publish.mockRejectedValueOnce(lost);
    await expect(consumer.publish(publication)).rejects.toBe(lost);
    expect(await consumer.reconcilePublication!(publication)).toEqual({ status: 'unknown' });
    deps.reconcilePublication.mockResolvedValueOnce({ status: 'confirmed', receipt });
    expect(await consumer.reconcilePublication!(publication)).toEqual({
      status: 'confirmed',
      receipt,
    });
    expect(deps.reconcilePublication).toHaveBeenNthCalledWith(1, publication);
    expect(deps.publish).toHaveBeenCalledTimes(1);
    expect(deps.runAxisNormal).not.toHaveBeenCalled();
  });

  it('leaves unsupported optional recovery/revision/material capabilities absent', () => {
    const deps = closures();
    const consumer = createSourceUpdateEnhancedConsumer({
      runAxisNormal: deps.runAxisNormal,
      executeTool: deps.executeTool,
      publish: deps.publish,
      validatePublished: deps.validatePublished,
    });
    expect(consumer).not.toHaveProperty('reconcilePublication');
    expect(consumer).not.toHaveProperty('preparePublishedRevision');
    expect(consumer).not.toHaveProperty('readMaterial');
    expect(consumer).not.toHaveProperty('continueAfterCompleted');
  });
});
