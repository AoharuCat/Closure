import type { SourceRef } from '../source-lifecycle';
import type { AuthorCalendarMigrationReceipt } from './scene-plan-operations';
import { withinEnvelope } from './value';

/** A persistence receipt can be much larger than a model-facing tool result. Reuse the
 * unchanged engine's default structured envelope and single-text bound conservatively;
 * these are transport admission checks, not a promise about any model's context capacity.
 * Never slice JSON. Large receipts remain in the existing metadata result only, with no
 * new retained copy, handle, history store or guaranteed output-only recovery path. */
export function authorCalendarReceiptOutput(input: {
  status: 'preview' | 'committed';
  sourceBasis: SourceRef;
  receipt: AuthorCalendarMigrationReceipt;
  message: string;
}): string {
  const common = {
    status: input.status,
    committed: input.status === 'committed',
    sourceBasis: input.sourceBasis,
    message: input.message,
  };
  const availability = {
    metadata: 'complete' as const,
    contextFit: 'not-guaranteed' as const,
    retention: 'caller-retained-only' as const,
  };
  // Preflight the object before attempting a potentially document/receipt-scale serialization.
  const inline = {
    ...common,
    receiptAvailability: { ...availability, output: 'complete' as const },
    receipt: input.receipt,
  };
  if (withinEnvelope(inline)) {
    const text = JSON.stringify(inline);
    // The default single-string ceiling also accounts for JSON escaping and key overhead.
    if (withinEnvelope(text)) return text;
  }
  return JSON.stringify({
    ...common,
    receiptAvailability: {
      ...availability,
      output: 'omitted',
      reason: 'existing-text-limit',
      outputOnlyRollback: 'unavailable',
    },
    receiptLimitation:
      '迁移收据超过现有完整文本上限，本输出未附收据，未截断任何 JSON。完整收据仅在本次结果的 metadata 中；只收到 output 的调用方无法据此构造回退。此操作未新增收据存储，需由能收到完整收据的调用方自行保留，且不保证任意模型上下文能容纳它。',
  });
}
