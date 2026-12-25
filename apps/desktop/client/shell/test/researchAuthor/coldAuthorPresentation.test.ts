import { afterAll, describe, expect, it, vi } from 'vitest';
vi.mock('electron', () => ({
  app: { getPath: () => process.env.HOME, isPackaged: false },
  ipcMain: { handle: vi.fn() },
}));
vi.mock('../../main/ipc/projectIpc', () => ({ getSenderWatchedProjectDir: vi.fn() }));
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { AuthorSessionPendingResult } from '@closure/shared-contracts';
import { fixture, hosts, genre, adds, db } from '../nativeGenericAuthorLifecycleFixture';
import * as registry from '../../main/runtime/piDurable/dialogueHostRegistry';
import { readAuthorSessionPresentation } from '@closure/pi-runtime-host/runtime/researchAuthor/authorSessionPresentation';

const ownedProjects = new Set<string>();
afterAll(async () => {
  for (const host of hosts) await host.close();
  hosts.clear();
  for (const project of ownedProjects) {
    if (!basename(project).startsWith('native-author-'))
      throw new Error('unexpected fixture cleanup target');
    rmSync(project, { recursive: true, force: true });
  }
});
async function prepared(rounds = [genre]) {
  const f = await fixture(rounds);
  ownedProjects.add(f.project);
  expect((await f.host.ports.runNativeTurn(f.turn(), f.execute)).status).toBe('completed');
  return f;
}
async function cold(f: Awaited<ReturnType<typeof fixture>>) {
  await f.host.close();
  hosts.delete(f.host);
}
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
function accepted(result: AuthorSessionPendingResult) {
  expect(result.status, JSON.stringify(result)).toBe('accepted');
  if (result.status !== 'accepted') throw new Error(result.reason);
  return result.candidates;
}
async function ipc(project: string) {
  const { ipcMain } = await import('electron');
  const projects = await import('../../main/ipc/projectIpc');
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const registration = vi.spyOn(ipcMain, 'handle').mockImplementation((channel, handler) => {
    handlers.set(channel, handler as (...args: unknown[]) => unknown);
  });
  const sender = vi.spyOn(projects, 'getSenderWatchedProjectDir').mockReturnValue(project);
  const { registerResearchAuthorIpc } = await import('../../main/ipc/researchAuthorIpc');
  registerResearchAuthorIpc();
  registration.mockRestore();
  const frame = {};
  return {
    handlers,
    sender,
    event: { sender: { id: 731, mainFrame: frame, isDestroyed: () => false }, senderFrame: frame },
  };
}

describe('cold native author presentation', () => {
  it.each([undefined, 'writer'])(
    'reads a committed cold proposal with unchanged role %s as pending without a display grant or host bootstrap',
    async (role) => {
      const f = await fixture([genre]);
      ownedProjects.add(f.project);
      expect((await f.host.ports.runNativeTurn(f.turn({ role }), f.execute)).status).toBe(
        'completed',
      );
      const persisted = db(f.project, (connection) =>
        connection
          .prepare(
            "SELECT a.role,b.binding_json FROM closure_pi_authority a JOIN closure_pi_bindings b ON b.conversation_id=a.scope_id WHERE a.scope='conversation' AND b.request_id='original-A'",
          )
          .get(),
      ) as { role: string | null; binding_json: string };
      const frozen = JSON.parse(persisted.binding_json) as { authority: { role?: string } };
      if (role === undefined) {
        expect(persisted.role).toBeNull();
        expect(Object.hasOwn(frozen.authority, 'role')).toBe(false);
      } else {
        expect(persisted.role).toBe(role);
        expect(frozen.authority.role).toBe(role);
      }
      await cold(f);
      const before = storage(f.project),
        bytes = readFileSync(join(f.project, 'project.yaml')),
        calls = f.calls.length;
      const host = vi
        .spyOn(registry, 'ensureDialogueHost')
        .mockRejectedValue(new Error('display must not bootstrap'));
      const h = await ipc(f.project);
      try {
        const result = (await h.handlers.get('research-author:session-pending')!(
          h.event,
          f.project,
          'owner',
        )) as AuthorSessionPendingResult;
        const candidates = accepted(result);
        expect(candidates).toHaveLength(1);
        expect(candidates[0].targets.length).toBeGreaterThan(0);
        expect(candidates[0].targets.every((target) => target.state === 'pending')).toBe(true);
        expect(host).not.toHaveBeenCalled();
        expect(f.calls).toHaveLength(calls);
        expect(storage(f.project)).toEqual(before);
        expect(readFileSync(join(f.project, 'project.yaml'))).toEqual(bytes);
      } finally {
        h.sender.mockRestore();
        host.mockRestore();
      }
    },
  );

  it.each([
    { role: undefined, change: 'introduced-role', finding: 'current-assignment-mismatch' },
    { role: 'writer', change: 'different-role', finding: 'current-assignment-mismatch' },
    { role: 'writer', change: 'removed-role', finding: 'current-assignment-mismatch' },
    { role: undefined, change: 'model', finding: 'current-assignment-mismatch' },
    { role: undefined, change: 'provider', finding: 'current-assignment-mismatch' },
    { role: undefined, change: 'cancel', finding: 'source-cancelled' },
    { role: undefined, change: 'input', finding: 'source-input-stale' },
  ])(
    'retains $change as a blocked cold finding without changing durable authority or effects',
    async ({ role, change, finding }) => {
      const f = await fixture([genre]);
      ownedProjects.add(f.project);
      expect((await f.host.ports.runNativeTurn(f.turn({ role }), f.execute)).status).toBe(
        'completed',
      );
      await cold(f);
      db(f.project, (connection) => {
        if (change === 'introduced-role' || change === 'different-role')
          connection
            .prepare("UPDATE closure_pi_authority SET role='reviewer' WHERE scope='conversation'")
            .run();
        else if (change === 'removed-role')
          connection
            .prepare("UPDATE closure_pi_authority SET role=NULL WHERE scope='conversation'")
            .run();
        else if (change === 'model')
          connection
            .prepare(
              "UPDATE closure_pi_authority SET model_json=json_set(model_json,'$.modelId','foreign-model') WHERE scope='conversation'",
            )
            .run();
        else if (change === 'provider')
          connection
            .prepare(
              "UPDATE closure_pi_authority SET model_json=json_set(model_json,'$.provider','foreign-provider') WHERE scope='conversation'",
            )
            .run();
        else if (change === 'cancel')
          connection
            .prepare(
              "UPDATE closure_pi_authority SET cancel_generation=cancel_generation+1 WHERE scope='conversation'",
            )
            .run();
        else
          connection
            .prepare(
              "UPDATE closure_pi_authority SET input_revision=input_revision+1 WHERE scope='conversation'",
            )
            .run();
      });
      const before = storage(f.project),
        bytes = readFileSync(join(f.project, 'project.yaml')),
        calls = f.calls.length;
      const candidates = accepted(await readAuthorSessionPresentation(f.project, 'owner'));
      expect(candidates).toHaveLength(1);
      expect(candidates[0].targets.length).toBeGreaterThan(0);
      expect(
        candidates[0].targets.every(
          (target) => target.state === 'blocked' && target.reason?.includes(finding),
        ),
      ).toBe(true);
      expect(f.calls).toHaveLength(calls);
      expect(storage(f.project)).toEqual(before);
      expect(readFileSync(join(f.project, 'project.yaml'))).toEqual(bytes);
    },
  );

  it('rejects a non-string role at the actual strict SQL boundary without changing a matching cold publication', async () => {
    const f = await prepared();
    await cold(f);
    const before = storage(f.project),
      bytes = readFileSync(join(f.project, 'project.yaml')),
      calls = f.calls.length;
    expect(() =>
      db(f.project, (connection) =>
        connection
          .prepare("UPDATE closure_pi_authority SET role=? WHERE scope='conversation'")
          .run(Buffer.from('writer')),
      ),
    ).toThrow('cannot store BLOB value in TEXT column');
    const candidates = accepted(await readAuthorSessionPresentation(f.project, 'owner'));
    expect(candidates).toHaveLength(1);
    expect(candidates[0].targets.every((target) => target.state === 'pending')).toBe(true);
    expect(f.calls).toHaveLength(calls);
    expect(storage(f.project)).toEqual(before);
    expect(readFileSync(join(f.project, 'project.yaml'))).toEqual(bytes);
  });

  it.each([null, 17])(
    'refuses a corrupt frozen role %s without normalizing or repairing its original publication',
    async (role) => {
      const f = await prepared();
      await cold(f);
      db(f.project, (connection) =>
        connection
          .prepare(
            "UPDATE closure_pi_bindings SET binding_json=json_set(binding_json,'$.authority.role',json(?))",
          )
          .run(JSON.stringify(role)),
      );
      const before = storage(f.project),
        bytes = readFileSync(join(f.project, 'project.yaml')),
        calls = f.calls.length;
      expect(await readAuthorSessionPresentation(f.project, 'owner')).toMatchObject({
        status: 'rejected',
        reason: expect.stringContaining('original-binding-mismatch'),
      });
      expect(f.calls).toHaveLength(calls);
      expect(storage(f.project)).toEqual(before);
      expect(readFileSync(join(f.project, 'project.yaml'))).toEqual(bytes);
    },
  );

  it('reads the first real IPC request from SQLite without constructing a host or changing any persisted fact', async () => {
    const f = await prepared();
    await cold(f);
    const before = storage(f.project),
      bytes = readFileSync(join(f.project, 'project.yaml'));
    const host = vi
      .spyOn(registry, 'ensureDialogueHost')
      .mockRejectedValue(new Error('display must not bootstrap'));
    const h = await ipc(f.project);
    try {
      const pending = h.handlers.get('research-author:session-pending')!;
      const result = (await pending(
        h.event,
        f.project.replaceAll('\\', '/'),
        'owner',
      )) as AuthorSessionPendingResult;
      expect(accepted(result)).toHaveLength(1);
      expect(host).not.toHaveBeenCalled();
      expect(storage(f.project)).toEqual(before);
      expect(readFileSync(join(f.project, 'project.yaml'))).toEqual(bytes);
      await expect(pending(h.event, join(f.project, 'foreign'), 'owner')).rejects.toThrow();
      expect(storage(f.project)).toEqual(before);
    } finally {
      h.sender.mockRestore();
      host.mockRestore();
    }
  });

  it('retains a committed cancelled proposal as blocked history while the original action remains refused', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const f = await fixture([genre], { finalGate: gate });
    ownedProjects.add(f.project);
    const running = f.host.ports.runNativeTurn(f.turn(), f.execute);
    await vi.waitFor(() => expect(f.calls).toHaveLength(2));
    const cancel = f.host.ports.cancelNativeRun({
      projectPath: f.project,
      sessionId: 'owner',
      reason: 'author-stop',
    });
    try {
      await vi.waitFor(() => {
        const row = db(f.project, (c) =>
          c
            .prepare(
              "SELECT MAX(cancel_generation) AS n FROM closure_pi_authority WHERE scope='conversation'",
            )
            .get(),
        ) as { n: number };
        expect(row.n).toBeGreaterThan(0);
      });
    } finally {
      release();
    }
    await cancel;
    expect((await running).status).not.toBe('completed');
    const before = storage(f.project);
    const candidate = accepted(await readAuthorSessionPresentation(f.project, 'owner'))[0];
    expect(candidate.targets.every((target) => target.state === 'blocked')).toBe(true);
    expect(candidate.targets[0].reason).toContain('cancelled');
    expect(storage(f.project)).toEqual(before);
    expect(
      await f.host.authorApplication!.decide({
        projectPath: f.project,
        proposalId: candidate.proposal.proposalId,
        proposalVersion: candidate.proposal.version,
        actionKey: 'cold-history-not-a-grant',
        decision: 'approved',
        selectedTargetIds: ['creative_brief'],
      }),
    ).toMatchObject({ status: 'rejected' });
    expect(
      db(f.project, (c) => c.prepare('SELECT COUNT(*) AS n FROM closure_pi_occurrences').get()),
    ).toEqual({ n: 0 });
  });

  it('shows only inclusive committed publications on an untouched exact fork, including after parent cancellation', async () => {
    const f = await prepared();
    const first = accepted(await readAuthorSessionPresentation(f.project, 'owner'))[0];
    const source = first.proposal.sourceRefs[0];
    if (source.kind !== 'native-tool') throw new Error('missing native source');
    const anchor = db(f.project, (c) =>
      String(
        (
          c
            .prepare(
              "SELECT MAX(id) AS id FROM entries WHERE json_extract(record,'$.kind')='pi.assistant'",
            )
            .get() as { id: number }
        ).id,
      ),
    );
    f.appendRounds(adds('later-publication'));
    expect(
      (
        await f.host.ports.runNativeTurn(
          f.turn({ requestId: 'original-B', runPlan: { planId: 'original-plan-B' } }),
          f.execute,
        )
      ).status,
    ).toBe('completed');
    const fork = await f.host.ports.forkNativeSession!({
      projectPath: f.project,
      sourceSessionId: 'owner',
      targetSessionId: 'fork',
      entryId: anchor,
    });
    expect(fork.status, JSON.stringify(fork)).toBe('ok');
    await f.host.ports.cancelNativeRun({
      projectPath: f.project,
      sessionId: 'owner',
      reason: 'author-stop',
    });
    await cold(f);
    const before = storage(f.project);
    const visible = accepted(await readAuthorSessionPresentation(f.project, 'fork'));
    expect(visible.map((candidate) => candidate.proposal.proposalId)).toEqual([
      first.proposal.proposalId,
    ]);
    expect(visible[0].targets.every((target) => target.state === 'blocked')).toBe(true);
    expect(storage(f.project)).toEqual(before);
  });

  it('excludes a publication after the exact assistant cutoff and rejects a damaged fork anchor', async () => {
    const f = await prepared();
    const source = accepted(await readAuthorSessionPresentation(f.project, 'owner'))[0].proposal
      .sourceRefs[0];
    if (source.kind !== 'native-tool') throw new Error('missing source');
    const finalAnchor = db(f.project, (c) =>
      String(
        (
          c
            .prepare(
              "SELECT MAX(id) AS id FROM entries WHERE json_extract(record,'$.kind')='pi.assistant'",
            )
            .get() as { id: number }
        ).id,
      ),
    );
    const fork = await f.host.ports.forkNativeSession!({
      projectPath: f.project,
      sourceSessionId: 'owner',
      targetSessionId: 'before-publication',
      entryId: finalAnchor,
    });
    expect(fork.status, JSON.stringify(fork)).toBe('ok');
    if (fork.status !== 'ok') throw new Error('fork unavailable');
    // Seed an exact earlier ancestor cutoff on the real native fork. Creating a
    // branch at a tool assistant is independently guarded by the execution API.
    db(f.project, (c) =>
      c
        .prepare("UPDATE conversations SET record=json_set(record,'$.parent.at',?) WHERE id=?")
        .run(Number(source.occurrence.sourceMessageId.slice(3)), Number(fork.conversationId)),
    );
    expect(accepted(await readAuthorSessionPresentation(f.project, 'before-publication'))).toEqual(
      [],
    );
    await cold(f);
    db(f.project, (c) =>
      c
        .prepare(
          "UPDATE conversations SET record=json_set(record,'$.parent.at',99999999) WHERE id=?",
        )
        .run(Number(fork.conversationId)),
    );
    const before = storage(f.project);
    expect(await readAuthorSessionPresentation(f.project, 'before-publication')).toMatchObject({
      status: 'rejected',
      reason: expect.stringContaining('record-unavailable'),
    });
    expect(storage(f.project)).toEqual(before);
  });

  it('proves child ownership and excludes a child publication produced after the parent trigger cutoff', async () => {
    const f = await fixture([{ name: 'custom_fields', args: {} }, genre]);
    ownedProjects.add(f.project);
    let trigger = '';
    const run = await f.host.ports.runNativeTurn(
      f.turn({ toolErrorPolicy: 'three-consecutive-all-error-rounds' }),
      async (call) => {
        if (call.toolName !== 'custom_fields') return f.execute(call);
        trigger = call.sourceMessageId.slice(3);
        const result = await f.host.ports.runNativeChild(
          {
            projectPath: f.project,
            parentSessionId: 'owner',
            childSessionId: 'child',
            requestId: 'child-original',
            role: 'writer',
            systemPrompt: 'Owned offline child',
            taskPrompt: 'Propose child fields',
            tools: f.turn().tools,
            modelRef: f.turn().modelRef,
            permissionMode: 'suggest',
            maxRounds: 3,
            abort: new AbortController().signal,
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
          },
          f.execute,
        );
        expect(result.status).toBe('completed');
        return { output: 'Child finished.' };
      },
    );
    expect(run.status).toBe('completed');
    const pending = accepted(await readAuthorSessionPresentation(f.project, 'owner'));
    expect(pending).toHaveLength(1);
    expect(pending[0].proposal.sourceRefs[0]).toMatchObject({
      producerSessionId: 'child',
      ownerSessionId: 'owner',
    });
    const parent = db(f.project, (c) =>
      c
        .prepare(
          "SELECT a.scope_id,a.permissions_json FROM closure_pi_authority a JOIN closure_pi_session_map m ON m.conversation_id=a.scope_id WHERE a.scope='conversation' AND m.business_id='owner'",
        )
        .get(),
    ) as { scope_id: string; permissions_json: string };
    db(f.project, (c) =>
      c
        .prepare(
          "UPDATE closure_pi_authority SET permissions_json='[]' WHERE scope='conversation' AND scope_id=?",
        )
        .run(parent.scope_id),
    );
    const denied = storage(f.project);
    expect(await readAuthorSessionPresentation(f.project, 'child')).toMatchObject({
      status: 'rejected',
      reason: expect.stringContaining('read-denied'),
    });
    expect(storage(f.project)).toEqual(denied);
    db(f.project, (c) =>
      c
        .prepare(
          "UPDATE closure_pi_authority SET permissions_json=? WHERE scope='conversation' AND scope_id=?",
        )
        .run(parent.permissions_json, parent.scope_id),
    );
    if (run.status !== 'completed') throw new Error('parent unavailable');
    const fork = await f.host.ports.forkNativeSession!({
      projectPath: f.project,
      sourceSessionId: 'owner',
      targetSessionId: 'before-child-publication',
      entryId: run.answerEntryId!,
    });
    expect(fork.status, JSON.stringify(fork)).toBe('ok');
    if (fork.status !== 'ok') throw new Error('fork unavailable');
    db(f.project, (c) =>
      c
        .prepare("UPDATE conversations SET record=json_set(record,'$.parent.at',?) WHERE id=?")
        .run(Number(trigger), Number(fork.conversationId)),
    );
    await cold(f);
    const before = storage(f.project);
    expect(
      accepted(await readAuthorSessionPresentation(f.project, 'before-child-publication')),
    ).toEqual([]);
    expect(storage(f.project)).toEqual(before);
  });

  it('rejects foreign actors and corrupt immutable publications explicitly without writes', async () => {
    const f = await prepared();
    await cold(f);
    const before = storage(f.project);
    expect(await readAuthorSessionPresentation(f.project, 'owner', 'foreign-actor')).toMatchObject({
      status: 'rejected',
    });
    expect(storage(f.project)).toEqual(before);
    db(f.project, (c) =>
      c
        .prepare(
          "UPDATE closure_pi_bindings SET binding_json=json_set(binding_json,'$.requestId','forged-original')",
        )
        .run(),
    );
    const corrupted = storage(f.project);
    expect(await readAuthorSessionPresentation(f.project, 'owner')).toMatchObject({
      status: 'rejected',
      reason: expect.stringMatching(/binding|identity/),
    });
    expect(storage(f.project)).toEqual(corrupted);
  });

  it.each(['result-error', 'tool-failure'] as const)(
    'refuses a damaged %s publication instead of hiding it as an unpublished orphan',
    async (damage) => {
      const f = await prepared();
      const source = accepted(await readAuthorSessionPresentation(f.project, 'owner'))[0].proposal
        .sourceRefs[0];
      if (source.kind !== 'native-tool') throw new Error('missing source');
      await cold(f);
      db(f.project, (c) => {
        if (damage === 'result-error')
          c.prepare(
            "UPDATE entries SET record=json_set(record,'$.model[0].isError',json('true')) WHERE json_extract(record,'$.byTaskId')=?",
          ).run(source.toolTaskId);
        else
          c.prepare(
            "UPDATE tasks SET record=json_set(record,'$.state.outcome.status','failed') WHERE id=?",
          ).run(source.toolTaskId);
      });
      const before = storage(f.project);
      expect(await readAuthorSessionPresentation(f.project, 'owner')).toMatchObject({
        status: 'rejected',
        reason: expect.stringMatching(/publication-(record-invalid|task-not-completed)/),
      });
      expect(storage(f.project)).toEqual(before);
    },
  );

  it('initializes the cold lane for an explicit author decision and preserves current apply behavior without another model attempt', async () => {
    const f = await prepared();
    const candidate = accepted(await readAuthorSessionPresentation(f.project, 'owner'))[0];
    const oldLane = f.host.authorApplication;
    await cold(f);
    const native = await registry.ensureDialogueHost(f.project);
    const initialize = vi.spyOn(native, 'ensureAuthorApplicationLane');
    const before = db(f.project, (c) =>
      c.prepare('SELECT * FROM closure_pi_attempts ORDER BY attempt_id').all(),
    );
    const h = await ipc(f.project);
    try {
      const input = {
        projectPath: f.project.replaceAll('\\', '/'),
        proposalId: candidate.proposal.proposalId,
        proposalVersion: candidate.proposal.version,
        actionKey: 'fresh-explicit-cold-approval',
        decision: 'approved',
        selectedTargetIds: ['creative_brief'],
      };
      const decideRes = await h.handlers.get('research-author:decide')!(h.event, input);
      expect(decideRes, JSON.stringify(decideRes)).toMatchObject({ status: 'accepted' });
      expect(initialize).toHaveBeenCalledOnce();
      expect(native.authorApplication).toBeDefined();
      expect(native.authorApplication).not.toBe(oldLane);
      expect(await h.handlers.get('research-author:apply')!(h.event, input)).toMatchObject({
        status: 'applied',
      });
      expect(
        db(f.project, (c) =>
          c.prepare('SELECT * FROM closure_pi_attempts ORDER BY attempt_id').all(),
        ),
      ).toEqual(before);
    } finally {
      h.sender.mockRestore();
      await registry.closeDialogueHostsForProject(f.project);
    }
  });

  it('preserves a real post-dispatch uncertain effect on cold reads and never replays it', async () => {
    const f = await fixture([genre], {
      preSettle: () => {
        throw new Error('owned fixture lost effect acknowledgement');
      },
    });
    ownedProjects.add(f.project);
    expect((await f.host.ports.runNativeTurn(f.turn(), f.execute)).status).toBe('completed');
    const candidate = accepted(await readAuthorSessionPresentation(f.project, 'owner'))[0];
    const proposal = candidate.proposal;
    await f.host.authorApplication!.decide({
      projectPath: f.project,
      proposalId: proposal.proposalId,
      proposalVersion: proposal.version,
      actionKey: 'unknown-effect',
      decision: 'approved',
      selectedTargetIds: ['creative_brief'],
    });
    expect(
      await f.host.authorApplication!.apply({
        projectPath: f.project,
        proposalId: proposal.proposalId,
        proposalVersion: proposal.version,
        actionKey: 'unknown-effect',
      }),
    ).toMatchObject({ status: 'reconciliation-waiting' });
    await cold(f);
    const before = storage(f.project);
    const bytes = readFileSync(join(f.project, 'project.yaml'));
    for (let count = 0; count < 2; count++) {
      const pending = accepted(await readAuthorSessionPresentation(f.project, 'owner'));
      expect(
        pending[0].targets.find((target) => target.targetId === 'creative_brief'),
      ).toMatchObject({ state: 'reconciliation-waiting' });
    }
    expect(storage(f.project)).toEqual(before);
    expect(readFileSync(join(f.project, 'project.yaml'))).toEqual(bytes);
  });

  it('does not create missing storage or repair a corrupt project document', async () => {
    const f = await fixture([]);
    ownedProjects.add(f.project);
    expect(await readAuthorSessionPresentation(f.project, 'owner')).toEqual({
      status: 'rejected',
      reason: 'native-author-presentation-database-unavailable',
    });
    const existing = await prepared();
    await cold(existing);
    const file = join(existing.project, 'project.yaml');
    writeFileSync(file, '[broken yaml: {');
    const before = storage(existing.project),
      bytes = readFileSync(file);
    expect(await readAuthorSessionPresentation(existing.project, 'owner')).toMatchObject({
      status: 'rejected',
    });
    expect(readFileSync(file)).toEqual(bytes);
    expect(storage(existing.project)).toEqual(before);
  });
});
