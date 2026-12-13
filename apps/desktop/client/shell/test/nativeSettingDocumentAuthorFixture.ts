import { expect, vi } from 'vitest';
vi.mock('../main/db/settingMdIndexer', () => ({ reindexSettingMd: vi.fn(async () => false) }));
import type { AuthorSessionCandidate, PiNativeToolExecute } from '@closure/shared-contracts';
import { fixture } from './nativeGenericAuthorLifecycleFixture';
export { fixture, db, budgetFacts } from './nativeGenericAuthorLifecycleFixture';

export const settingRound = {
  name: 'setting_md_update',
  args: {
    settingId: 'witness-rules',
    actions: [
      { op: 'create_file', title: 'Witness rules', content: 'Every pact requires a witness.' },
    ],
  },
};
export const settingTools = [
  {
    id: settingRound.name,
    description: 'Setting document fixture',
    parametersJson: { type: 'object', additionalProperties: true },
  },
];
export async function produce(
  options: Parameters<typeof fixture>[1] = {},
  execute?: (f: Awaited<ReturnType<typeof fixture>>) => PiNativeToolExecute,
) {
  const f = await fixture([settingRound], options);
  const result = await f.host.ports.runNativeTurn(
    f.turn({ tools: settingTools }),
    execute?.(f) ?? f.execute,
  );
  expect(result.status).toBe('completed');
  return f;
}
export function authorInput(
  f: Awaited<ReturnType<typeof fixture>>,
  candidate: AuthorSessionCandidate,
  actionKey = 'setting-approval',
) {
  return {
    projectPath: f.project,
    proposalId: candidate.proposal.proposalId,
    proposalVersion: candidate.proposal.version,
    actionKey,
  };
}
