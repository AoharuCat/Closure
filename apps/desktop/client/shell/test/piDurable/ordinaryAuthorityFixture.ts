// Evidence is retained even on refusal. Every restore is independent of IO and
// earlier failures; callers pass the actual close/test failures, never discard them.
export async function finishAuthorityFixture(
  errors: unknown[],
  writeEvidence: () => unknown,
  restores: Array<() => unknown>,
): Promise<void> {
  const attempt = async (step: () => unknown) => {
    try {
      await step();
    } catch (error) {
      errors.push(error);
    }
  };
  try {
    await attempt(writeEvidence);
  } finally {
    for (const restore of restores) await attempt(restore);
  }
  if (errors.length) throw new AggregateError(errors, 'TEST authority fixture failures retained');
}
