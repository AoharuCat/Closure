import { createHash } from 'node:crypto';
import {
  piNativeMarkdownOutputAllocationSchema,
  type PiNativeMarkdownOutputAllocation,
  type PiNativeUserContent,
  type PiNativeGenerationControls,
} from '@closure/shared-contracts';

export const MARKDOWN_OUTPUT_ALLOCATION_REVISION = 'closure.markdown-output-allocation';

/** The operation capture/WeakMap grants ownership; this checks its exact P5 call. */
export function qualifyNativeMarkdownOutputAllocation(
  value: unknown,
  caller: {
    source: string;
    role: string;
    callKey: string;
    systemPrompt?: string;
    userContent: PiNativeUserContent;
    generation?: PiNativeGenerationControls;
    jsonCompletionAllowance?: unknown;
  },
): PiNativeMarkdownOutputAllocation | undefined {
  if (value === undefined) return undefined;
  const proof = piNativeMarkdownOutputAllocationSchema.safeParse(value);
  if (!proof.success) throw new Error('native-markdown-output-allocation-invalid');
  const key = caller.callKey.replace(/#[1-9][0-9]*$/, '');
  const matched = /:writer-draft:p5:book_reading:all:call-sha256:([0-9a-f]{64})$/.exec(key);
  if (
    caller.source !== 'decon' ||
    caller.role !== 'writer-draft' ||
    typeof caller.userContent !== 'string' ||
    !matched ||
    caller.generation?.outputSchema !== undefined ||
    caller.jsonCompletionAllowance !== undefined ||
    matched[1] !==
      createHash('sha256')
        .update(JSON.stringify([caller.systemPrompt ?? '', caller.userContent]))
        .digest('hex')
  ) {
    throw new Error('native-markdown-output-allocation-caller-unqualified');
  }
  return Object.freeze(proof.data);
}
