import { afterAll, describe, expect, it, vi } from 'vitest';
import { basename, join } from 'node:path';
import { readFileSync, rmSync } from 'node:fs';
import type { NativeAuthorToolSourceRef } from '@closure/shared-contracts';
import { fixture, hosts, db } from '../nativeGenericAuthorLifecycleFixture';
import { readAuthorSessionPresentation } from '@closure/pi-runtime-host/runtime/researchAuthor/authorSessionPresentation';

function registerDecisionAction(
  id: string,
  overrides: { summary?: string; reason?: string } = {},
): { op: 'register'; decision: Record<string, unknown> } {
  return {
    op: 'register',
    decision: {
      id,
      summary: overrides.summary ?? `脚本创作决策 ${id}`,
      reason: overrides.reason ?? `${id} 的创作意图：雨夜线索保留，动机后置揭示`,
      alternatives: [],
      risk: `${id} 风险：信息释放次序改动可能削弱第二章悬念`,
      status: 'decided',
      source: 'workbench',
      landingState: '已体现在第一章雨夜场景',
    },
  };
}

const projects = new Set<string>();
function storage(project: string) {
  return db(project, (connection) => {
    const tables = connection
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as { name: string }[];
    return Object.fromEntries(
      tables.map(({ name }) => [
        name,
        connection
          .prepare(`SELECT * FROM "${name}"`)
          .all()
          .map((row) => JSON.stringify(row))
          .sort(),
      ]),
    );
  });
}

async function heldStory() {
  const f = await fixture([
    {
      name: 'story_decisions_update',
      args: { actions: [registerDecisionAction('presentation-remainder')] },
    },
  ]);
  projects.add(f.project);
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let refreshing = false;
  const tools = [
    ...f.turn().tools,
    {
      id: 'story_decisions_update',
      description: 'Owned finite decision proposal',
      parametersJson: { type: 'object', properties: {}, additionalProperties: true },
    },
  ];
  const running = f.host.ports.runNativeTurn(
    f.turn({
      tools,
      toolCandidates: tools,
      resolveTools: async () => {
        const published = db(f.project, (connection) =>
          connection
            .prepare(
              "SELECT COUNT(*) AS n FROM entries WHERE json_type(record,'$.model[0].details.authorProposal') IS NOT NULL",
            )
            .get(),
        ) as { n: number };
        if (published.n > 0) {
          refreshing = true;
          await held;
        }
        return tools;
      },
    }),
    async (call) =>
      call.toolName === 'story_decisions_update'
        ? {
            output: '创作决策更新已备好。',
            metadata: {
              type: 'field_patch',
              field: 'story_decisions',
              action: 'set',
              data: { actions: (call.args as { actions: unknown }).actions, force: false },
            },
          }
        : f.execute(call),
  );
  try {
    await vi.waitFor(() => expect(refreshing).toBe(true));
  } catch (error) {
    release();
    await running;
    throw error;
  }
  const publication = db(f.project, (connection) =>
    connection
      .prepare(
        "SELECT source_refs_json FROM closure_research_author_proposals WHERE proposal_id='p1' AND version=1",
      )
      .get(),
  ) as { source_refs_json: string };
  const source = (JSON.parse(publication.source_refs_json) as NativeAuthorToolSourceRef[])[0];
  const original = db(f.project, (connection) =>
    connection.prepare('SELECT record FROM tasks WHERE id=?').get(source.taskId),
  ) as { record: string };
  expect(JSON.parse(original.record).state).toMatchObject({
    status: 'running',
    checkpoint: { phase: 'tools' },
  });
  return {
    ...f,
    source,
    original: original.record,
    release,
    running,
    async close() {
      release();
      await running;
      await f.host.close();
      hosts.delete(f.host);
    },
  };
}

afterAll(async () => {
  for (const host of hosts) await host.close();
  hosts.clear();
  for (const project of projects) {
    if (!basename(project).startsWith('native-author-'))
      throw new Error('Unexpected fixture cleanup target');
    rmSync(project, { recursive: true, force: true });
  }
});

describe('native generation-tool publication presentation boundary', () => {
  it('reads the exact committed story proposal during native afterTools refresh and after cold close', async () => {
    const f = await heldStory();
    try {
      const beforeLive = storage(f.project);
      const live = await readAuthorSessionPresentation(f.project, 'owner');
      expect(live).toMatchObject({
        status: 'accepted',
        candidates: [{ targets: [{ targetId: 'story_decisions', state: 'pending' }] }],
      });
      expect(storage(f.project)).toEqual(beforeLive);
      expect(await readAuthorSessionPresentation(f.project, 'owner')).toEqual(live);
      expect(storage(f.project)).toEqual(beforeLive);
      expect(
        await readAuthorSessionPresentation(f.project, 'owner', 'foreign-actor'),
      ).toMatchObject({ status: 'rejected' });
      expect(await readAuthorSessionPresentation(f.project, 'foreign-session')).toMatchObject({
        status: 'rejected',
      });
      expect(storage(f.project)).toEqual(beforeLive);
      // A read-side pending card is not a new execution grant while the producer is resuming.
      expect(
        await f.host.authorApplication!.decide({
          projectPath: f.project,
          proposalId: 'p1',
          proposalVersion: 1,
          actionKey: 'during-tools-read-is-not-authority',
          decision: 'approved',
          selectedTargetIds: ['story_decisions'],
        }),
      ).toMatchObject({ status: 'rejected' });
      f.release();
      expect((await f.running).status).toBe('completed');
      await f.host.close();
      hosts.delete(f.host);
      const before = storage(f.project);
      const calls = f.calls.length;
      const cold = await readAuthorSessionPresentation(f.project, 'owner');
      expect(cold).toMatchObject({
        status: 'accepted',
        candidates: [{ targets: [{ state: 'pending' }] }],
      });
      expect(f.calls).toHaveLength(calls);
      expect(storage(f.project)).toEqual(before);
    } finally {
      await f.close();
    }
  });

  it('keeps the existing exact-source author decision and writer usable after generation settles', async () => {
    const f = await heldStory();
    try {
      f.release();
      expect((await f.running).status).toBe('completed');
      const input = {
        projectPath: f.project,
        proposalId: 'p1',
        proposalVersion: 1,
        actionKey: 'after-original-generation',
      };
      expect(
        await f.host.authorApplication!.decide({
          ...input,
          decision: 'approved',
          selectedTargetIds: ['story_decisions'],
        }),
      ).toMatchObject({ status: 'accepted' });
      expect(await f.host.authorApplication!.apply(input)).toMatchObject({
        status: 'applied',
        outcomes: [{ targetId: 'story_decisions', status: 'applied' }],
      });
      const before = storage(f.project),
        yaml = readFileSync(join(f.project, 'project.yaml')),
        calls = f.calls.length;
      expect(await f.host.authorApplication!.apply(input)).toMatchObject({
        status: 'applied',
        replayed: true,
      });
      expect(storage(f.project)).toEqual(before);
      expect(readFileSync(join(f.project, 'project.yaml'))).toEqual(yaml);
      expect(f.calls).toHaveLength(calls);
    } finally {
      await f.close();
    }
  });

  it.each([
    'phase',
    'assistant',
    'tool-membership',
    'duplicate-tool',
    'origin-memo',
    'owner',
    'result-call',
  ] as const)(
    'rejects a forged %s in a real resuming generation without minting or repairing facts',
    async (damage) => {
      const f = await heldStory();
      let rowId = f.source.taskId;
      let table: 'tasks' | 'entries' = 'tasks';
      if (damage === 'owner') rowId = f.source.toolTaskId;
      if (damage === 'result-call') {
        table = 'entries';
        rowId = db(
          f.project,
          (connection) =>
            (
              connection
                .prepare(
                  "SELECT id FROM entries WHERE json_extract(record,'$.byTaskId')=? AND json_extract(record,'$.kind')='pi.tool-result'",
                )
                .get(f.source.toolTaskId) as { id: number }
            ).id,
        );
      }
      const row = db(f.project, (connection) =>
        connection.prepare(`SELECT record FROM ${table} WHERE id=?`).get(rowId),
      ) as { record: string };
      const forged = JSON.parse(row.record);
      if (damage === 'phase') forged.state.checkpoint.phase = 'request';
      else if (damage === 'assistant') forged.state.checkpoint.assistant += 10000;
      else if (damage === 'tool-membership')
        forged.state.checkpoint.tools = [f.source.toolTaskId + 10000];
      else if (damage === 'duplicate-tool') forged.state.checkpoint.tools.push(f.source.toolTaskId);
      else if (damage === 'origin-memo') forged.memos = {};
      else if (damage === 'owner') forged.owner += 10000;
      else forged.model[0].toolCallId = 'foreign-call';
      try {
        db(f.project, (connection) =>
          connection
            .prepare(`UPDATE ${table} SET record=? WHERE id=?`)
            .run(JSON.stringify(forged), rowId),
        );
        const before = storage(f.project),
          yaml = readFileSync(join(f.project, 'project.yaml')),
          calls = f.calls.length;
        expect(await readAuthorSessionPresentation(f.project, 'owner')).toMatchObject({
          status: 'rejected',
          reason: expect.stringMatching(
            /generation-tool-unavailable|prepared-origin-unavailable|tool-owner-mismatch|publication-record-invalid/,
          ),
        });
        expect(storage(f.project)).toEqual(before);
        expect(readFileSync(join(f.project, 'project.yaml'))).toEqual(yaml);
        expect(f.calls).toHaveLength(calls);
      } finally {
        db(f.project, (connection) =>
          connection.prepare(`UPDATE ${table} SET record=? WHERE id=?`).run(row.record, rowId),
        );
        await f.close();
      }
    },
  );
});
