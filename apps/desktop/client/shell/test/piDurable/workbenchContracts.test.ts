// Pure contract tests share the already-audited module-only Vitest wrapper.
import '../../../../../../packages/shared-contracts/tests/workbench.test';
import '../../../../../../packages/shared-contracts/tests/sourceLifecycleBarrel.test';
import { expect, it, vi } from 'vitest';
import { applyDecisionActions, storyDecisionDraftSchema } from '@closure/shared-contracts';
import { sourceRefSchema } from '../../../../../../packages/shared-contracts/src/contracts/source-lifecycle';
it('preserves canonical source, draft and discussion provenance on decision re-registration', () => {
  const source = sourceRefSchema.parse({
    work: { namespace: 'project', workId: 'A', registryId: '10000' },
    domain: 'chapter-file',
    sourceId: '3',
    clock: 'chapter-file-sha',
    revision: 'sha',
  });
  const draft = storyDecisionDraftSchema.parse({
    id: 'd',
    summary: '结尾',
    reason: '理由',
    risk: '风险',
    source: 'workbench',
    sourceRefs: [source],
    discussionRefs: [{ conversationId: '1', entryId: '2' }],
    draftRefs: [{ sessionId: 's', draftId: 'd', version: 1 }],
  });
  const first = applyDecisionActions([], [{ op: 'register', decision: draft }], { nowISO: '2026' });
  if (!first.ok) throw new Error(first.error);
  const incoming = storyDecisionDraftSchema.parse({
    id: 'd',
    summary: '结尾修订',
    reason: '新理由',
    risk: '新风险',
    source: 'workbench',
  });
  const second = applyDecisionActions(first.next, [{ op: 'register', decision: incoming }], {
    nowISO: '2027',
  });
  if (!second.ok) throw new Error(second.error);
  expect(second.next[0].sourceRefs).toEqual([source]);
  expect(second.next[0].draftRefs).toEqual(draft.draftRefs);
  expect(second.next[0].discussionRefs).toEqual(draft.discussionRefs);
});

it('validates canonical draft outputs and discovery without accepting body/unknown fields in summaries', async () => {
  const { workbenchDraftSchema, workbenchDraftSummarySchema, workbenchDraftDiscoverySchema } =
    await import('@closure/shared-contracts');
  const draft = {
    workId: 'A',
    sessionId: 's',
    id: 'd',
    version: 1,
    title: 'Candidate',
    body: 'Exact text',
    status: 'unverified',
    updatedAtMs: 1,
    discussionRefs: [],
    excluded: false,
    deleted: false,
  };
  expect(workbenchDraftSchema.parse(draft)).toEqual(draft);
  expect(workbenchDraftSchema.safeParse({ ...draft, version: 0 }).success).toBe(false);
  const { body: _body, ...summary } = draft;
  expect(workbenchDraftSummarySchema.parse(summary)).toEqual(summary);
  expect(workbenchDraftSummarySchema.safeParse(draft).success).toBe(false);
  expect(workbenchDraftDiscoverySchema.parse({ drafts: [summary], nextOffset: 1 })).toMatchObject({
    nextOffset: 1,
  });
});

// These module-only checks have no global database. Avoid constructing the
// production database import graph solely for shell setup's teardown hook.
vi.mock('../../main/db/index', () => ({
  closeDb: () => undefined,
  getDb: () => {
    throw new Error('unowned global DB');
  },
}));
