import { writeFileSync } from 'node:fs';
import { describe, it } from 'vitest';
import { runNativeCheckpointProcessPhase } from '../nativeCheckpointProcessFixture';
const MODE = process.env.ORISON_MR1_WF_CRASH_MODE ?? '';
describe.skipIf(!MODE)('native checkpoint process consumer', () => {
  it('runs actual finite workflow and records immutable source/claim facts', {
    timeout: 120_000,
  }, async () => {
    if (MODE !== 'crash-phase1' && MODE !== 'crash-phase2')
      throw new Error('unknown exact process mode');
    const result = await runNativeCheckpointProcessPhase(
      process.env.ORISON_MR1_WF_CRASH_ROOT!,
      MODE === 'crash-phase1' ? 'produce' : 'resume',
      false,
      process.env.ORISON_MR1_WF_CRASH_SESSION,
    );
    writeFileSync(
      process.env.ORISON_MR1_WF_CRASH_OUT!,
      JSON.stringify({ mode: MODE, ...result }),
      'utf-8',
    );
  });
});
