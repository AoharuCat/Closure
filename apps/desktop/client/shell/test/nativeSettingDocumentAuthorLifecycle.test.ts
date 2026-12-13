import { describe, expect, it, vi } from 'vitest';
vi.mock('../main/db/settingMdIndexer', () => ({ reindexSettingMd: vi.fn(async () => false) }));
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  fixture,
  db,
  budgetFacts,
  produce,
  settingRound,
  settingTools,
  authorInput,
} from './nativeSettingDocumentAuthorFixture';

describe('native setting document author lifecycle', () => {
  it('publishes a normal tool with host-owned actions and an absent baseline', async () => {
    const f = await produce();
    const candidates = await f.pending();
    expect(candidates).toHaveLength(1);
    expect(candidates[0].proposal.targets[0]).toMatchObject({
      targetKind: 'setting-md',
      targetId: 'witness-rules',
      ops: settingRound.args.actions,
      baseline: { absent: true },
    });
    expect(candidates[0].proposal.sourceRefs[0]).toMatchObject({
      kind: 'native-tool',
      publicationVersion: 1,
      occurrence: { toolName: settingRound.name },
    });
    expect(existsSync(join(f.project, 'settings/witness-rules.md'))).toBe(false);
    const lane = f.host.authorApplication!;
    const input = authorInput(f, candidates[0]);
    expect(await lane.apply(input)).toMatchObject({ status: 'rejected' });
    expect(
      await lane.stage({ projectPath: f.project, payload: candidates[0].proposal }),
    ).toMatchObject({ status: 'rejected', reason: 'native-author-trusted-producer-required' });
  });

  it('applies one approved bounded write, records index failure honestly, and replays without rewriting', async () => {
    const f = await produce();
    const candidate = (await f.pending())[0];
    const lane = f.host.authorApplication!;
    const input = authorInput(f, candidate);
    expect(
      await lane.decide({ ...input, decision: 'approved', selectedTargetIds: ['witness-rules'] }),
    ).toMatchObject({ status: 'accepted' });
    const result = await lane.apply(input);
    expect(result).toMatchObject({
      status: 'applied',
      outcomes: [
        {
          targetId: 'witness-rules',
          status: 'applied',
          indexObservation: { kind: 'setting-md', indexed: false },
        },
      ],
    });
    const file = join(f.project, 'settings/witness-rules.md');
    expect(readFileSync(file, 'utf8')).toContain('Every pact requires a witness.');
    writeFileSync(file, readFileSync(file, 'utf8') + '\nAuthor addition.');
    const bytes = readFileSync(file);
    expect(await lane.apply(input)).toMatchObject({ status: 'applied', replayed: true });
    expect(readFileSync(file)).toEqual(bytes);
  });

  it('durably rejects a native publication with zero file effects', async () => {
    const f = await produce();
    const candidate = (await f.pending())[0];
    const lane = f.host.authorApplication!;
    const input = authorInput(f, candidate, 'setting-reject');
    expect(
      await lane.decide({ ...input, decision: 'rejected', selectedTargetIds: ['witness-rules'] }),
    ).toMatchObject({ status: 'accepted' });
    expect(await lane.apply(input)).toMatchObject({ status: 'rejected' });
    expect(await f.pending()).toEqual([]);
    const detail = await lane.detail(f.project, input.proposalId);
    expect(detail).toMatchObject({
      status: 'accepted',
      view: { decisions: [{ decision: 'rejected' }] },
    });
    expect(existsSync(join(f.project, 'settings/witness-rules.md'))).toBe(false);
  });

  it('keeps lost acknowledgement staging on the same native occurrence', async () => {
    let replayed = false;
    const f = await produce({}, (f) => async (call) => {
      const lane = f.host.authorApplication!;
      const actual = lane.stageNative.bind(lane);
      vi.spyOn(lane, 'stageNative').mockImplementation(async (input) => {
        const first = await actual(input);
        const second = await actual(input);
        expect(second).toMatchObject({ ...first, replayed: true });
        replayed = true;
        return second;
      });
      return f.execute(call);
    });
    expect(replayed).toBe(true);
    expect(await f.pending()).toHaveLength(1);
    expect(
      db(f.project, (connection) =>
        connection.prepare('SELECT COUNT(*) AS n FROM closure_research_author_proposals').get(),
      ),
    ).toEqual({ n: 1 });
  });

  it('does not expose a staged proposal without its exact native publication', async () => {
    const f = await produce({}, (f) => async (call) => {
      const lane = f.host.authorApplication!;
      const actual = lane.stageNative.bind(lane);
      vi.spyOn(lane, 'stageNative').mockImplementation(async (input) => {
        await actual(input);
        throw new Error('lost-before-publication');
      });
      return f.execute(call);
    });
    expect(
      db(f.project, (connection) =>
        connection.prepare('SELECT COUNT(*) AS n FROM closure_research_author_proposals').get(),
      ),
    ).toEqual({ n: 1 });
    expect(await f.pending()).toEqual([]);
    expect(existsSync(join(f.project, 'settings/witness-rules.md'))).toBe(false);
  });

  it('refuses an author file created after proposal without clobbering it', async () => {
    const f = await produce();
    const candidate = (await f.pending())[0];
    const input = authorInput(f, candidate);
    const file = join(f.project, 'settings/witness-rules.md');
    mkdirSync(join(f.project, 'settings'));
    writeFileSync(file, 'Author-owned manual rules.');
    expect(
      await f.host.authorApplication!.decide({
        ...input,
        decision: 'approved',
        selectedTargetIds: ['witness-rules'],
      }),
    ).toMatchObject({ status: 'rejected' });
    expect(readFileSync(file, 'utf8')).toBe('Author-owned manual rules.');
    expect((await f.pending())[0].targets[0]).toMatchObject({
      state: 'blocked',
      reason: expect.stringContaining('baseline-conflict'),
    });
  });

  it('applies bounded spans to the exact existing baseline and preserves unrelated prose', async () => {
    const round = {
      name: settingRound.name,
      args: {
        settingId: 'witness-rules',
        actions: [
          {
            op: 'replace_span',
            anchor: { quote: 'Old witnessed rule.' },
            replacement: 'New witnessed rule.',
          },
        ],
      },
    };
    const f = await fixture([round]);
    const file = join(f.project, 'settings/witness-rules.md');
    mkdirSync(join(f.project, 'settings'));
    writeFileSync(
      file,
      '\uFEFF# Rules\r\nOld witnessed rule.\r\n\r\nUntouched author section.\r\n',
    );
    expect(
      (await f.host.ports.runNativeTurn(f.turn({ tools: settingTools }), f.execute)).status,
    ).toBe('completed');
    const candidate = (await f.pending())[0];
    const input = authorInput(f, candidate);
    expect(candidate.proposal.targets[0]).toMatchObject({
      targetKind: 'setting-md',
      baseline: { absent: false, byteSha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
    });
    expect(
      await f.host.authorApplication!.decide({
        ...input,
        decision: 'approved',
        selectedTargetIds: ['witness-rules'],
      }),
    ).toMatchObject({ status: 'accepted' });
    expect(await f.host.authorApplication!.apply(input)).toMatchObject({ status: 'applied' });
    expect(readFileSync(file, 'utf8')).toBe(
      '# Rules\nNew witnessed rule.\n\nUntouched author section.\n',
    );
  });

  it('does not replay a span after unrelated manual drift even when the quote still matches', async () => {
    const f = await fixture([
      {
        name: settingRound.name,
        args: {
          settingId: 'witness-rules',
          actions: [
            {
              op: 'replace_span',
              anchor: { quote: 'Original rule.' },
              replacement: 'Proposed rule.',
            },
          ],
        },
      },
    ]);
    const file = join(f.project, 'settings/witness-rules.md');
    mkdirSync(join(f.project, 'settings'));
    writeFileSync(file, 'Original rule.\nUnrelated paragraph.');
    await f.host.ports.runNativeTurn(f.turn({ tools: settingTools }), f.execute);
    const candidate = (await f.pending())[0];
    const input = authorInput(f, candidate);
    expect(
      await f.host.authorApplication!.decide({
        ...input,
        decision: 'approved',
        selectedTargetIds: ['witness-rules'],
      }),
    ).toMatchObject({ status: 'accepted' });
    writeFileSync(file, 'Original rule.\nNew author paragraph.');
    const bytes = readFileSync(file);
    expect(await f.host.authorApplication!.apply(input)).toMatchObject({
      status: 'rejected',
      outcomes: [{ status: 'rejected-conflict' }],
    });
    expect(readFileSync(file)).toEqual(bytes);
  });

  it('refuses producer-to-publication baseline drift without creating a proposal', async () => {
    const f = await produce({}, (f) => async (call) => {
      const result = await f.execute(call);
      mkdirSync(join(f.project, 'settings'));
      writeFileSync(
        join(f.project, 'settings/witness-rules.md'),
        'Manual content during producer.',
      );
      return result;
    });
    expect(await f.pending()).toEqual([]);
    expect(readFileSync(join(f.project, 'settings/witness-rules.md'), 'utf8')).toBe(
      'Manual content during producer.',
    );
    expect(
      db(f.project, (connection) =>
        connection.prepare('SELECT COUNT(*) AS n FROM closure_research_author_proposals').get(),
      ),
    ).toEqual({ n: 0 });
  });

  it.each(['hold', 'publication'] as const)(
    'refuses damaged original %s evidence without borrowing new authority',
    async (damage) => {
      const f = await produce();
      const candidate = (await f.pending())[0];
      const source = candidate.proposal.sourceRefs[0];
      if (source.kind !== 'native-tool') throw new Error('native source missing');
      db(f.project, (connection) => {
        if (damage === 'hold') connection.prepare('DELETE FROM closure_pi_attempts').run();
        else {
          const tool = JSON.parse(
            (
              connection
                .prepare('SELECT record FROM tasks WHERE id = ?')
                .get(source.toolTaskId) as { record: string }
            ).record,
          );
          connection
            .prepare(
              "UPDATE entries SET record = json_set(record, '$.model[0].details.after', 'forged file body') WHERE id = ?",
            )
            .run(tool.state.outcome.result.entryId);
        }
      });
      if (damage === 'publication') {
        await expect(
          f.host.authorApplication!.sessionPending(f.project, 'owner'),
        ).resolves.toMatchObject({
          status: 'rejected',
          reason: 'native-author-setting-projection-mismatch',
        });
      } else {
        const candidates = await f.pending();
        expect(candidates[0].targets[0].state).toBe('blocked');
      }
      expect(
        await f.host.authorApplication!.decide({
          ...authorInput(f, candidate),
          decision: 'approved',
          selectedTargetIds: ['witness-rules'],
        }),
      ).toMatchObject({ status: 'rejected' });
      expect(existsSync(join(f.project, 'settings/witness-rules.md'))).toBe(false);
    },
  );

  it('retains the original role rather than using a later configured role', async () => {
    const f = await produce();
    const original = (await f.pending())[0];
    f.appendRounds({ ...settingRound, args: { ...settingRound.args, settingId: 'later-rules' } });
    await f.host.ports.runNativeTurn(
      f.turn({
        tools: settingTools,
        requestId: 'later-original',
        role: 'critic',
        runPlan: { planId: 'later-plan' },
      }),
      f.execute,
    );
    const pending = await f.pending();
    const old = pending.find(
      (candidate) => candidate.proposal.proposalId === original.proposal.proposalId,
    )!;
    expect(old.targets[0]).toMatchObject({
      state: 'blocked',
      reason: expect.stringContaining('current-assignment-mismatch'),
    });
    expect(
      await f.host.authorApplication!.decide({
        ...authorInput(f, original),
        decision: 'approved',
        selectedTargetIds: ['witness-rules'],
      }),
    ).toMatchObject({ status: 'rejected' });
  });

  it('preserves cancellation and original budget facts without a file effect or recovery dispatch', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const f = await fixture([settingRound], { finalGate: gate });
    const running = f.host.ports.runNativeTurn(f.turn({ tools: settingTools }), f.execute);
    await vi.waitFor(async () => expect(await f.pending()).toHaveLength(1));
    const cancel = f.host.ports.cancelNativeRun({
      projectPath: f.project,
      sessionId: 'owner',
      reason: 'author-stop',
    });
    try {
      await vi.waitFor(() =>
        expect(
          (
            db(f.project, (connection) =>
              connection
                .prepare(
                  "SELECT MAX(cancel_generation) AS generation FROM closure_pi_authority WHERE scope='conversation'",
                )
                .get(),
            ) as { generation: number }
          ).generation,
        ).toBeGreaterThan(0),
      );
    } finally {
      release();
    }
    expect((await cancel).cancelledConversations.length).toBeGreaterThan(0);
    expect((await running).status).not.toBe('completed');
    const facts = budgetFacts(f.project);
    const calls = f.calls.length;
    const pending = await f.host.authorApplication!.sessionPending(f.project, 'owner');
    if (pending.status === 'accepted')
      expect(
        pending.candidates.every((candidate) =>
          candidate.targets.every((target) => target.state === 'blocked'),
        ),
      ).toBe(true);
    else expect(pending.reason).toBeTruthy();
    expect(budgetFacts(f.project)).toEqual(facts);
    expect(f.calls).toHaveLength(calls);
    expect(existsSync(join(f.project, 'settings/witness-rules.md'))).toBe(false);
  });
});
