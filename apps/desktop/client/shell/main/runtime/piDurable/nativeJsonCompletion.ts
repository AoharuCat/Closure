import {
  piNativeJsonCompletionAllowanceSchema,
  type PiNativeJsonCompletionAllowance,
} from '@closure/shared-contracts';

export const JSON_COMPLETION_ALLOWANCE_REVISION = 'closure.json-completion-allowance';

/** A caller label cannot replace the already captured native operation/role/source grant. */
export function qualifyNativeJsonCompletionAllowance(
  value: unknown,
  caller: { source: string; role: string; callKey: string },
): PiNativeJsonCompletionAllowance | undefined {
  if (value === undefined) return undefined;
  const proof = piNativeJsonCompletionAllowanceSchema.parse(value);
  const key = caller.callKey.replace(/#[1-9][0-9]*$/, '');
  const accepted =
    proof.source === 'decon-p1b-facts'
      ? caller.source === 'decon' &&
        caller.role === 'extraction' &&
        /:extraction:p1b:(?:0|[1-9][0-9]*):call-sha256:[0-9a-f]{64}$/.test(key)
      : caller.source === 'chapter-chain' &&
        caller.role === 'multi-review' &&
        /:node:multi-review-agent:revision:[1-9][0-9]*:call:[1-9][0-9]*$/.test(key);
  if (!accepted) throw new Error('native-json-completion-caller-unqualified');
  return Object.freeze(proof);
}
