import { describe, expect, it } from 'vitest';
import type { ContextDeliveryReceipt } from '../src/runtime/contextDeliveryReceipt';
import {
  FinalContextInspector,
  assertNoSecretLeakInInspectorText,
  getDefaultFinalContextInspector,
  recordStoryDeliveryReceiptBestEffort,
  redactSensitiveText,
} from '../src/runtime/finalContextInspector';
import {
  clipRedactedSafely,
  sanitizeAndFreezeDeliveryReceipt,
} from '../src/runtime/finalContextReceiptSanitizer';

describe('Phase 0D: FinalContextInspector deliveryReceipt sanitization & forwarding', () => {
  it('redacts secrets in episodeId, reason, and optional preview and deeply freezes receipt', () => {
    const rawReceipt = {
      schemaVersion: 1 as const,
      episodeId: 'ep-01-sk-ant-1234567890abcdefghij',
      effectiveEpisodeIds: ['ep-01', 'Bearer superSecretToken999'],
      totalEstimatedTokens: 1200,
      selectedCount: 1,
      compressedCount: 1,
      droppedCount: 0,
      missingRequiredCount: 0,
      mutedClosureSlots: ['slot_api_key=mySecretKeyValue123'],
      blocks: [
        {
          blockId: 'writing_rules_contract',
          status: 'compressed' as const,
          required: true,
          estimatedTokens: 800,
          charLength: 1600,
          reason: 'truncated with csv1:QWxhZGRpbjpvcGVuIHNlc2FtZQ==',
          preview: 'Rule preview leaked sk-proj-9876543210abcdefghij and password=topsecretpass',
        },
      ],
    } as unknown as ContextDeliveryReceipt;

    const sanitized = sanitizeAndFreezeDeliveryReceipt(
      rawReceipt,
      redactSensitiveText,
      assertNoSecretLeakInInspectorText,
    );

    expect(sanitized.redactionCount).toBeGreaterThanOrEqual(5);
    expect(sanitized.receipt.episodeId).not.toContain('sk-ant-');
    expect(sanitized.receipt.episodeId).toContain('[REDACTED_SECRET]');
    expect(sanitized.receipt.effectiveEpisodeIds[1]).not.toContain('superSecretToken999');
    expect(sanitized.receipt.mutedClosureSlots[0]).not.toContain('mySecretKeyValue123');
    const block = sanitized.receipt.blocks[0] as ContextDeliveryReceipt['blocks'][number] & {
      preview?: string;
    };
    expect(block.reason).not.toContain('csv1:');
    expect(block.preview).not.toContain('sk-proj-');
    expect(block.preview).not.toContain('topsecretpass');
    expect(Object.isFrozen(sanitized.receipt)).toBe(true);
    expect(Object.isFrozen(sanitized.receipt.blocks)).toBe(true);
    expect(Object.isFrozen(sanitized.receipt.blocks[0])).toBe(true);
  });

  it('attaches sanitized deliveryReceipt to FinalContextInspector snapshots and updates redactionCount', () => {
    const inspector = new FinalContextInspector(5);
    const receipt: ContextDeliveryReceipt = {
      schemaVersion: 1,
      episodeId: 'ep-03',
      effectiveEpisodeIds: ['ep-03'],
      totalEstimatedTokens: 450,
      selectedCount: 2,
      compressedCount: 0,
      droppedCount: 1,
      missingRequiredCount: 0,
      mutedClosureSlots: [],
      blocks: [
        {
          blockId: 'chapter_nodes',
          status: 'selected',
          required: true,
          estimatedTokens: 300,
          charLength: 600,
        },
        {
          blockId: 'spatial_world_sim',
          status: 'dropped',
          required: false,
          estimatedTokens: 0,
          charLength: 0,
          reason: 'auth Bearer AbCdEfGhIjKlMnOpQr',
        },
      ],
    };

    const snap = inspector.record({
      sessionId: 'sess-receipt-1',
      projectPath: '/projects/demo-book',
      turnId: 'turn-1',
      compactionEpoch: 0,
      contextWindowTokens: 8000,
      tiers: [
        {
          tier: 'tier2_story_canon_memory',
          tokens: 450,
          itemCount: 2,
          labels: ['chapter_nodes'],
        },
      ],
      rawPayloadPreview: 'clean payload preview',
      deliveryReceipt: receipt,
    });

    expect(snap.deliveryReceipt).toBeDefined();
    expect(snap.deliveryReceipt?.episodeId).toBe('ep-03');
    expect(snap.deliveryReceipt?.blocks[1]?.reason).toBe('auth [REDACTED_SECRET]');
    expect(snap.redactionCount).toBe(1);
    expect(Object.isFrozen(snap.deliveryReceipt)).toBe(true);
  });

  it('clipRedactedSafely never bisects [REDACTED_SECRET] markers', () => {
    const sample = 'prefix-[REDACTED_SECRET]-suffix';
    const clipped = clipRedactedSafely(sample, 12);
    expect(clipped).toBe('prefix-…[truncated]');
    expect(clipped).not.toContain('[REDACT');
  });

  it('recordStoryDeliveryReceiptBestEffort records into default inspector and ignores blank ids', () => {
    const inspector = getDefaultFinalContextInspector();
    const sessionId = 'sess-best-effort-receipt-05x';
    const projectPath = '/projects/wave0-receipt-test';
    inspector.clearSession(sessionId, projectPath);
    try {
      recordStoryDeliveryReceiptBestEffort({
        sessionId: '',
        projectPath,
        turnId: 'ignored',
        deliveryReceipt: {
          schemaVersion: 1,
          episodeId: 'ep-01',
          effectiveEpisodeIds: ['ep-01'],
          totalEstimatedTokens: 100,
          selectedCount: 1,
          compressedCount: 0,
          droppedCount: 0,
          missingRequiredCount: 0,
          mutedClosureSlots: [],
          blocks: [],
        },
      });
      expect(inspector.listSlots(sessionId, projectPath)).toHaveLength(0);

      recordStoryDeliveryReceiptBestEffort({
        sessionId,
        projectPath,
        turnId: 'director:ep-02',
        deliveryReceipt: {
          schemaVersion: 1,
          episodeId: 'ep-02',
          effectiveEpisodeIds: ['ep-02'],
          totalEstimatedTokens: 220,
          selectedCount: 1,
          compressedCount: 0,
          droppedCount: 0,
          missingRequiredCount: 0,
          mutedClosureSlots: [],
          blocks: [
            {
              blockId: 'chapter_nodes',
              status: 'selected',
              required: true,
              estimatedTokens: 220,
              charLength: 400,
            },
          ],
        },
      });
      const latest = inspector.getLatestSlot(sessionId, projectPath);
      expect(latest?.turnId).toBe('director:ep-02');
      expect(latest?.deliveryReceipt?.episodeId).toBe('ep-02');
    } finally {
      inspector.clearSession(sessionId, projectPath);
    }
  });
});
