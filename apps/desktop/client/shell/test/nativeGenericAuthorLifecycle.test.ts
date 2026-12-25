import { describe, expect, it, vi } from 'vitest';
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({}),
}));
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PiNativeTurnInput, PiNativeToolExecute } from '@closure/shared-contracts';
import { creativeBriefSchema } from '@closure/shared-contracts';
import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';
import {
  nativeFieldEnvelopes,
  nativeTargetsOf,
} from '@closure/pi-runtime-host/runtime/researchAuthor/nativeToolProposal';
import { qualifyNativeLiveToolProducer } from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import {
  fixture,
  hosts,
  genre,
  adds,
  db,
  budgetFacts,
} from './nativeGenericAuthorLifecycleFixture';
const mode = process.env.NATIVE_AUTHOR_CHILD_MODE;
async function run(
  f: Awaited<ReturnType<typeof fixture>>,
  execute: PiNativeToolExecute = f.execute,
  extra: Partial<PiNativeTurnInput> = {},
) {
  const result = await f.host.ports.runNativeTurn(f.turn(extra), execute);
  expect(result.status, JSON.stringify(result)).toBe('completed');
}

describe.skipIf(mode !== undefined)('native generic author lifecycle', () => {
  it('stages normal genre/world children and preserves a causal four-card revision', async () => {
    const f = await fixture([genre, adds('Shen Yan', 'Luo Wei'), adds('Chen Xiao', 'Zhou Yan')]);
    const before = readFileSync(join(f.project, 'project.yaml'));
    await run(f);
    const pending = await f.pending();
    expect(pending).toHaveLength(2);
    expect(pending[0].proposal.targets.map((target) => target.targetId)).toEqual([
      'creative_brief',
      'world_setting',
    ]);
    const assets = pending.find((candidate) =>
      candidate.proposal.targets.some((target) => target.targetId === 'asset_cards'),
    )!;
    expect(
      assets.proposal.version,
      JSON.stringify(
        pending.map((entry) => ({ version: entry.proposal.version, targets: entry.targets })),
      ),
    ).toBe(2);
    const target = assets.proposal.targets[0];
    expect(target.targetKind).toBe('creative-field');
    if (target.targetKind !== 'creative-field') throw new Error('wrong asset target');
    expect((target.ops[0].data as { name: string }[]).map((card) => card.name)).toEqual([
      'Shen Yan',
      'Luo Wei',
      'Chen Xiao',
      'Zhou Yan',
    ]);
    expect(assets.proposal.sourceRefs).toHaveLength(2);
    expect(assets.proposal.parent).toMatchObject({ version: 1, reason: 'native-continuation' });
    expect(readFileSync(join(f.project, 'project.yaml'))).toEqual(before);
    const facts = budgetFacts(f.project);
    const calls = f.calls.length;
    await f.pending();
    await f.pending();
    expect(budgetFacts(f.project)).toEqual(facts);
    expect(f.calls).toHaveLength(calls);
    expect(
      db(f.project, (connection) =>
        connection.prepare('SELECT COUNT(*) AS n FROM closure_pi_occurrences').get(),
      ),
    ).toEqual({ n: 0 });
  });

  it('replays exact occurrence staging after a lost acknowledgement without another proposal', async () => {
    const f = await fixture([genre]);
    await run(f, async (call) => {
      const lane = f.host.authorApplication!;
      const actual = lane.stageNative.bind(lane);
      const spy = vi.spyOn(lane, 'stageNative').mockImplementation(async (input) => {
        const first = await actual(input);
        const again = await actual(input);
        expect(again).toMatchObject({ ...first, replayed: true });
        return again;
      });
      const result = await f.execute(call);
      spy.mockRestore();
      return result;
    });
    expect(await f.pending()).toHaveLength(1);
    expect(
      db(f.project, (connection) =>
        connection.prepare('SELECT COUNT(*) AS n FROM closure_research_author_proposals').get(),
      ),
    ).toEqual({ n: 1 });
  });

  it('retains an unapplied world premise when a causal constitution producer follows', async () => {
    const fullWorld = {
      premise: 'A bounded tidal city.',
      era: 'Paper records and slow boats.',
      world_constitution: ['Every old loss remains recorded.'],
    };
    const f = await fixture([
      { name: 'custom_fields', args: { fixtureWorld: fullWorld } },
      {
        name: 'genre_contract_update',
        args: { world_constitution: ['Water is never created by a ruling.'] },
      },
    ]);
    const before = readFileSync(join(f.project, 'project.yaml'));
    await run(f, async (call) =>
      call.toolName === 'custom_fields'
        ? {
            output: 'Scripted full-world producer port.',
            metadata: {
              type: 'field_patch',
              field: 'world_setting',
              action: 'set',
              data: fullWorld,
            },
          }
        : f.execute(call),
    );
    const pending = await f.pending();
    expect(pending).toHaveLength(1);
    const target = pending[0].proposal.targets.find((item) => item.targetId === 'world_setting');
    if (!target || target.targetKind !== 'creative-field')
      throw new Error('world target unavailable');
    expect(pending[0].proposal.version).toBe(2);
    expect(target.ops).toEqual([
      {
        action: 'set',
        data: { ...fullWorld, world_constitution: ['Water is never created by a ruling.'] },
      },
    ]);
    expect(pending[0].proposal.sourceRefs).toHaveLength(2);
    expect(readFileSync(join(f.project, 'project.yaml'))).toEqual(before);
  });

  it('does not expose stage-before-publication orphans', async () => {
    const f = await fixture([genre]);
    await run(f, async (call) => {
      const lane = f.host.authorApplication!;
      const actual = lane.stageNative.bind(lane);
      vi.spyOn(lane, 'stageNative').mockImplementation(async (input) => {
        await actual(input);
        throw new Error('lost-before-native-publication');
      });
      return f.execute(call);
    });
    expect(await f.pending()).toEqual([]);
    expect(
      db(f.project, (connection) =>
        connection.prepare('SELECT COUNT(*) AS n FROM closure_research_author_proposals').get(),
      ),
    ).toEqual({ n: 1 });
  });

  it('keeps completed qualification separate from live producer admission', async () => {
    const f = await fixture([genre]);
    await run(f);
    const source = (await f.pending())[0].proposal.sourceRefs[0];
    if (source.kind !== 'native-tool') throw new Error('source unavailable');
    const records = db(f.project, (connection) => {
      const read = (table: string, id: number) =>
        JSON.parse(
          (
            connection.prepare(`SELECT record FROM ${table} WHERE id = ?`).get(id) as {
              record: string;
            }
          ).record,
        );
      return {
        submission: read('submissions', source.submissionId),
        inputEntry: read('entries', source.inputEntryId),
        assistant: read('entries', Number(source.occurrence.sourceMessageId.slice(3))),
        generation: read('tasks', source.taskId),
      };
    });
    expect(() =>
      qualifyNativeLiveToolProducer({
        ...source,
        ...records,
        occurrence: source.occurrence,
        tools: [],
      }),
    ).toThrow(/live-submission-unavailable/);
    expect(await f.pending()).toHaveLength(1);
  });

  it('persists unchecked draft choices as a host-only immutable version and invalidates older approval', async () => {
    const f = await fixture([genre]);
    await run(f);
    const candidate = (await f.pending())[0];
    const lane = f.host.authorApplication!;
    const approval = await lane.decide({
      projectPath: f.project,
      proposalId: candidate.proposal.proposalId,
      proposalVersion: 1,
      actionKey: 'old-approval',
      decision: 'approved',
      selectedTargetIds: ['creative_brief'],
    });
    expect(approval, JSON.stringify({ approval, targets: candidate.targets })).toMatchObject({
      status: 'accepted',
    });
    const choices = {
      projectPath: f.project,
      sessionId: 'owner',
      proposalId: candidate.proposal.proposalId,
      proposalVersion: 1,
      manifestHash: candidate.proposal.manifestHash,
      selectedTargetIds: ['creative_brief'],
    };
    expect(await lane.reviseChoices(choices)).toMatchObject({
      status: 'accepted',
      version: 2,
      replayed: false,
    });
    expect(await lane.reviseChoices(choices)).toMatchObject({
      status: 'accepted',
      version: 2,
      replayed: true,
    });
    const restored = (await f.pending())[0];
    expect(restored.targets).toEqual([
      { targetId: 'creative_brief', state: 'pending', selected: true },
      { targetId: 'world_setting', state: 'pending', selected: false },
    ]);
    expect(restored.proposal.sourceRefs).toEqual(candidate.proposal.sourceRefs);
    expect(
      await lane.apply({
        projectPath: f.project,
        proposalId: candidate.proposal.proposalId,
        proposalVersion: 1,
        actionKey: 'old-approval',
      }),
    ).toEqual({ status: 'rejected', reason: 'native-author-version-stale' });
    expect(
      await lane.stage({
        projectPath: f.project,
        payload: { ...candidate.proposal, summaryText: 'renderer rewrite' },
      }),
    ).toMatchObject({ status: 'rejected', reason: 'native-author-trusted-producer-required' });
  });

  it('settles a visible decline and applied target without reviving either on a cold host', async () => {
    const f = await fixture([genre]);
    await run(f);
    const candidate = (await f.pending())[0];
    const p = candidate.proposal;
    const lane = f.host.authorApplication!;
    await lane.decide({
      projectPath: f.project,
      proposalId: p.proposalId,
      proposalVersion: p.version,
      actionKey: 'decline-world',
      decision: 'rejected',
      selectedTargetIds: ['world_setting'],
    });
    await lane.decide({
      projectPath: f.project,
      proposalId: p.proposalId,
      proposalVersion: p.version,
      actionKey: 'accept-brief',
      decision: 'approved',
      selectedTargetIds: ['creative_brief'],
    });
    expect(
      await lane.apply({
        projectPath: f.project,
        proposalId: p.proposalId,
        proposalVersion: p.version,
        actionKey: 'accept-brief',
      }),
    ).toMatchObject({ status: 'applied' });
    const bytes = readFileSync(join(f.project, 'project.yaml'));
    await f.host.close();
    hosts.delete(f.host);
    const cold = await fixture([], { project: f.project, seed: false });
    expect(await cold.pending()).toEqual([]);
    expect(cold.calls).toHaveLength(0);
    expect(
      await cold.host.authorApplication!.apply({
        projectPath: f.project,
        proposalId: p.proposalId,
        proposalVersion: p.version,
        actionKey: 'accept-brief',
      }),
    ).toMatchObject({ status: 'applied', replayed: true });
    expect(readFileSync(join(f.project, 'project.yaml'))).toEqual(bytes);
  });

  it.each(['hash', 'lock'] as const)(
    'rejects changed %s without substituting a new producer baseline',
    async (drift) => {
      const f = await fixture([genre]);
      await run(f);
      const p = (await f.pending())[0].proposal;
      const doc = loadProject(f.project)!;
      if (drift === 'hash')
        doc.creative_brief = creativeBriefSchema.parse({ rawRequirement: 'externally changed' });
      else
        doc.field_metadata = {
          ...doc.field_metadata,
          creative_brief: { version: 0, source: 'user', locked: true, dependsOn: [], stale: false },
        };
      saveProject(f.project, doc);
      const facts = budgetFacts(f.project);
      const candidate = (await f.pending())[0];
      expect(
        candidate.targets.find((target) => target.targetId === 'creative_brief'),
        JSON.stringify(candidate.targets),
      ).toMatchObject({ state: 'blocked', reason: expect.stringContaining('baseline-conflict') });
      expect(
        await f.host.authorApplication!.decide({
          projectPath: f.project,
          proposalId: p.proposalId,
          proposalVersion: p.version,
          actionKey: `wrong-${drift}`,
          decision: 'approved',
          selectedTargetIds: ['creative_brief'],
        }),
      ).toMatchObject({ status: 'rejected' });
      expect(budgetFacts(f.project)).toEqual(facts);
    },
  );

  it('preserves same-session different originals as competing immutable candidates', async () => {
    const f = await fixture([adds('first')]);
    await run(f);
    f.appendRounds(adds('second'));
    await run(f, f.execute, { requestId: 'original-B', runPlan: { planId: 'original-plan-B' } });
    const pending = await f.pending();
    expect(pending).toHaveLength(2);
    expect(
      pending.map((candidate) =>
        candidate.proposal.sourceRefs.map((ref) =>
          ref.kind === 'native-tool' ? ref.originalRequestId : 'wrong',
        ),
      ),
    ).toEqual([['original-A'], ['original-B']]);
    expect(
      pending.map((candidate) =>
        candidate.proposal.targets[0].targetKind === 'creative-field'
          ? candidate.proposal.targets[0].ops[0].data
          : null,
      ),
    ).toEqual([
      expect.arrayContaining([expect.objectContaining({ name: 'first' })]),
      expect.arrayContaining([expect.objectContaining({ name: 'second' })]),
    ]);
  });

  it('refuses cancellation and foreign projects without empty success or authority regrant', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const f = await fixture([genre], { finalGate: gate });
    const running = f.host.ports.runNativeTurn(f.turn(), f.execute);
    await vi.waitFor(() => expect(f.calls).toHaveLength(2));
    const cancelling = f.host.ports.cancelNativeRun({
      projectPath: f.project,
      sessionId: 'owner',
      reason: 'author-stop',
    });
    try {
      await vi.waitFor(() => {
        const value = db(f.project, (connection) =>
          connection
            .prepare(
              "SELECT MAX(cancel_generation) AS generation FROM closure_pi_authority WHERE scope='conversation'",
            )
            .get(),
        ) as { generation: number };
        expect(value.generation).toBeGreaterThan(0);
      });
    } finally {
      release();
    }
    expect((await cancelling).cancelledConversations.length).toBeGreaterThan(0);
    expect((await running).status).not.toBe('completed');
    const facts = budgetFacts(f.project);
    const cancelled = await f.host.authorApplication!.sessionPending(f.project, 'owner');
    if (cancelled.status === 'accepted')
      expect(
        cancelled.candidates.every((candidate) =>
          candidate.targets.every((target) => target.state === 'blocked'),
        ),
      ).toBe(true);
    else expect(cancelled.reason).toBeTruthy();
    expect(
      await f.host.authorApplication!.sessionPending(join(f.project, 'foreign'), 'owner'),
    ).toEqual({ status: 'rejected', reason: 'cross-project' });
    expect(budgetFacts(f.project)).toEqual(facts);
  });

  it('returns incomplete scan explicitly when the existing proposal window is exhausted', async () => {
    const f = await fixture([genre]);
    await run(f);
    db(f.project, (connection) => {
      const row = connection
        .prepare('SELECT * FROM closure_research_author_proposals LIMIT 1')
        .get() as Record<string, unknown>;
      const insert = connection.prepare(
        'INSERT INTO closure_research_author_proposals (project_path,proposal_id,version,activity_id,proposal_kind,source_refs_json,targets_json,manifest_hash,payload_json,created_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?)',
      );
      connection.transaction(() => {
        for (let n = 2; n <= 513; n++)
          insert.run(
            f.project,
            `p${n}`,
            1,
            null,
            row.proposal_kind,
            row.source_refs_json,
            row.targets_json,
            row.manifest_hash,
            row.payload_json,
            row.created_at_ms,
          );
      })();
    });
    expect(await f.host.authorApplication!.sessionPending(f.project, 'owner')).toEqual({
      status: 'rejected',
      reason: 'native-author-proposal-window-exhausted',
    });
  });

  it('projects the complete bounded envelope family with ordered set/merge/delete operations', () => {
    const doc = createEmptyProjectDocument('Envelopes', 'novel');
    const metadata = {
      type: 'field_patch',
      field: 'creative_brief',
      action: 'merge',
      data: { rawRequirement: 'one' },
      worldConstitutionPatch: {
        type: 'field_patch',
        field: 'world_setting',
        action: 'set',
        data: {},
      },
      storySyncPatches: [
        { type: 'field_patch', field: 'creative_brief', action: 'delete', data: null },
      ],
      infoReleasePatch: { type: 'field_patch', field: 'info_release_map', action: 'set', data: {} },
      emotionCurvePatch: { type: 'field_patch', field: 'emotion_curve', action: 'set', data: {} },
    };
    const targets = nativeTargetsOf(
      nativeFieldEnvelopes(metadata),
      doc as unknown as Record<string, unknown>,
    );
    expect(targets.map((target) => target.targetId)).toEqual([
      'creative_brief',
      'world_setting',
      'info_release_map',
      'emotion_curve',
    ]);
    expect(
      targets[0].targetKind === 'creative-field' && targets[0].ops.map((op) => op.action),
    ).toEqual(['merge', 'delete']);
  });

  it('binds reused provider call IDs to their distinct native tool tasks', async () => {
    const f = await fixture([
      { ...adds('first'), callId: 'shared-call' },
      { ...adds('second'), callId: 'shared-call' },
    ]);
    await run(f);
    const p = (await f.pending())[0].proposal;
    expect(p.version).toBe(2);
    const sources = p.sourceRefs.filter((ref) => ref.kind === 'native-tool');
    expect(sources[0].occurrence.callId).toBe(sources[1].occurrence.callId);
    expect(sources[0].toolTaskId).not.toBe(sources[1].toolTaskId);
    expect(sources[0].occurrence.sourceMessageId).not.toBe(sources[1].occurrence.sourceMessageId);
  });

  it('qualifies actual native argument normalization without relaxing live producer predicates', async () => {
    const f = await fixture([{ name: 'custom_fields', args: { flag: 'false' } }]);
    const spec = {
      ...f.turn().tools.find((tool) => tool.id === 'custom_fields')!,
      parametersJson: {
        type: 'object',
        properties: { flag: { type: 'boolean' } },
        additionalProperties: false,
      },
    };
    await run(
      f,
      async (call) => {
        expect(call.args).toEqual({ flag: false });
        return {
          output: 'Normalized field proposal',
          metadata: {
            type: 'field_patch',
            field: 'creative_brief',
            action: 'set',
            data: { rawRequirement: 'Normalized native input' },
          },
        };
      },
      { tools: [spec] },
    );
    const source = (await f.pending())[0].proposal.sourceRefs[0];
    if (source.kind !== 'native-tool') throw new Error('wrong native source');
    // modelsGateway coerces assistant toolCall arguments against the declared JSON schema before persistence,
    // so both callArgumentsHash and paramsHash match the normalized `{ flag: false }` object rather than raw `'false'`.
    const rawHash = createHash('sha256')
      .update(JSON.stringify({ flag: 'false' }))
      .digest('hex');
    expect(source.paramsHash).toBe(source.callArgumentsHash);
    expect(source.paramsHash).not.toBe(rawHash);
  });

  it('retains intentional complete revisions and refuses ambiguous partial duplicate adds', async () => {
    const f = await fixture([adds('a', 'b'), adds('a', 'b', 'c')]);
    await run(f);
    const first = (await f.pending())[0].proposal;
    expect(first.version).toBe(2);
    expect(
      first.targets[0].targetKind === 'creative-field' &&
        (first.targets[0].ops[0].data as { id: string }[]).map((card) => card.id),
    ).toEqual(['a', 'b', 'c']);
    const competing = await fixture([adds('a', 'b'), adds('a', 'c')]);
    await run(competing);
    expect((await competing.pending())[0].proposal.version).toBe(1);
    const details = db(competing.project, (connection) =>
      connection
        .prepare(
          "SELECT record FROM entries WHERE json_extract(record,'$.kind')='pi.tool-result' ORDER BY id DESC LIMIT 1",
        )
        .get(),
    ) as { record: string };
    expect(details.record).toContain('one complete ordered proposal');
  });

  it('keeps child producers and their exact originals associated with the visible owner', async () => {
    const f = await fixture([{ name: 'custom_fields', args: {} }, genre]);
    await run(
      f,
      async (call) => {
        if (call.toolName !== 'custom_fields') return f.execute(call);
        const result = await f.host.ports.runNativeChild(
          {
            projectPath: f.project,
            parentSessionId: 'owner',
            childSessionId: 'child',
            requestId: 'child-original',
            role: 'writer',
            systemPrompt: 'Offline child',
            taskPrompt: 'Propose child fields',
            tools: f.turn().tools,
            modelRef: f.turn().modelRef,
            permissionMode: 'suggest',
            maxRounds: 3,
            origin: {
              sessionId: 'owner',
              originalRequestId: 'original-A',
              requireNativeParent: true,
              toolOccurrence: {
                kind: 'live-tool',
                sourceMessageId: call.sourceMessageId,
                callId: call.callId,
                callIndex: call.callIndex,
                toolName: call.toolName,
              },
            },
            abort: new AbortController().signal,
          },
          f.execute,
        );
        expect(result.status).toBe('completed');
        return { output: 'Child proposal completed.' };
      },
      { toolErrorPolicy: 'three-consecutive-all-error-rounds' },
    );
    const pending = await f.pending();
    expect(pending).toHaveLength(1);
    expect(pending[0].proposal.sourceRefs[0]).toMatchObject({
      kind: 'native-tool',
      ownerSessionId: 'owner',
      producerSessionId: 'child',
      originalRequestId: 'child-original',
    });
    expect(await f.pending('child')).toEqual(pending);
  });

  it('fails closed on missing original holds and damaged published source bindings', async () => {
    const f = await fixture([genre]);
    await run(f);
    const p = (await f.pending())[0].proposal;
    db(f.project, (connection) => connection.prepare('DELETE FROM closure_pi_attempts').run());
    const missing = await f.pending();
    expect(missing[0].targets.every((target) => target.state === 'blocked')).toBe(true);
    expect(missing[0].targets[0].reason).toContain('attempt-unavailable');
    const before = readFileSync(join(f.project, 'project.yaml'));
    expect(
      await f.host.authorApplication!.decide({
        projectPath: f.project,
        proposalId: p.proposalId,
        proposalVersion: p.version,
        actionKey: 'missing-hold',
        decision: 'approved',
        selectedTargetIds: ['creative_brief'],
      }),
    ).toMatchObject({ status: 'rejected' });
    expect(readFileSync(join(f.project, 'project.yaml'))).toEqual(before);
    db(f.project, (connection) =>
      connection
        .prepare(
          "UPDATE closure_research_author_proposals SET source_refs_json = json_set(source_refs_json, '$[0].ownerSessionId', 'foreign-owner', '$[0].producerSessionId', 'foreign-producer')",
        )
        .run(),
    );
    expect(await f.host.authorApplication!.sessionPending(f.project, 'owner')).toEqual({
      status: 'rejected',
      reason: 'native-author-manifest-corrupt',
    });
  });

  it('does not borrow a later role assignment for an earlier original producer', async () => {
    const f = await fixture([genre]);
    await run(f);
    f.appendRounds(adds('new-role'));
    await run(f, f.execute, {
      requestId: 'original-B',
      role: 'critic',
      runPlan: { planId: 'original-plan-B' },
    });
    const pending = await f.pending();
    expect(pending[0].targets.every((target) => target.state === 'blocked')).toBe(true);
    expect(pending[0].targets[0].reason).toContain('current-assignment-mismatch');
    expect(pending[1].targets[0].state).toBe('pending');
  });

  it('preserves author acceptance of a displayed scene graph error in the actual bounded writer', async () => {
    const graph = {
      nodes: [
        { id: 's1', lineTags: ['l1'], storyTime: 1, presentationOrder: { chapter: 0, pos: 0 } },
        { id: 's2', lineTags: ['l1'], storyTime: 2, presentationOrder: { chapter: 0, pos: 1 } },
      ],
      edges: [
        { id: 'e1', from: 's1', to: 's2', type: 'CAUSAL' },
        { id: 'e2', from: 's2', to: 's1', type: 'CAUSAL' },
      ],
      lines: [
        { id: 'l1', name: 'Main line', topology_role: 'converging', convergence_target: 's2' },
      ],
    };
    const f = await fixture([{ name: 'custom_fields', args: {} }]);
    await run(f, async () => ({
      output: 'Scene proposal',
      metadata: { type: 'field_patch', field: 'scene_graph', action: 'set', data: graph },
    }));
    const p = (await f.pending())[0].proposal;
    await f.host.authorApplication!.decide({
      projectPath: f.project,
      proposalId: p.proposalId,
      proposalVersion: p.version,
      actionKey: 'accept-scene-errors',
      decision: 'approved',
      selectedTargetIds: ['scene_graph'],
    });
    expect(
      await f.host.authorApplication!.apply({
        projectPath: f.project,
        proposalId: p.proposalId,
        proposalVersion: p.version,
        actionKey: 'accept-scene-errors',
      }),
    ).toMatchObject({ status: 'applied' });
    expect(loadProject(f.project)?.scene_graph?.art_overrides).toContainEqual({
      check: 'causal-cycle',
      scope: 's1,s2',
      reason: 'accept-with-error',
    });
  });
});
