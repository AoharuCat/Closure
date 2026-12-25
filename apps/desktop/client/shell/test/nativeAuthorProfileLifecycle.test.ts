/** Ordinary profile notes must acquire genuine native publication before author effects. */
import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  profileFixture,
  profileBudgetFacts,
  profileDb,
  profileHosts,
} from './nativeAuthorProfileLifecycleFixture';
import { archiveProject } from '@closure/storage-engine/db/projectRepository';
import { formatAuthorProfileEntry } from '../main/ipc/toolHandlers/authorProfileHandlers';

async function produced(options: Parameters<typeof profileFixture>[0] = {}) {
  const f = await profileFixture(options);
  expect((await f.host.ports.runNativeTurn(f.turn(), f.execute)).status).toBe('completed');
  const candidates = await f.pending();
  expect(candidates).toHaveLength(1);
  return { ...f, proposal: candidates[0].proposal };
}
async function approve(f: Awaited<ReturnType<typeof produced>>, actionKey: string) {
  const input = {
    projectPath: f.project,
    proposalId: f.proposal.proposalId,
    proposalVersion: f.proposal.version,
    actionKey,
  };
  expect(
    await f.host.authorApplication!.decide({
      ...input,
      decision: 'approved',
      selectedTargetIds: ['author_profile'],
    }),
  ).toMatchObject({ status: 'accepted' });
  return input;
}

describe('native author profile lifecycle', () => {
  it('publishes the exact native note target without writing the profile', async () => {
    const f = await profileFixture();
    expect((await f.host.ports.runNativeTurn(f.turn(), f.execute)).status).toBe('completed');
    const candidates = await f.pending();
    expect(
      candidates,
      JSON.stringify(
        await f.host.ports.readNativeSessionHistory!({
          projectPath: f.project,
          sessionId: 'owner',
          limit: 4,
        }),
      ),
    ).toHaveLength(1);
    expect(candidates[0].proposal.targets[0]).toMatchObject({
      targetKind: 'author-profile-note',
      targetId: 'author_profile',
      note: 'Prefer concrete examples.',
    });
    expect(candidates[0].proposal.sourceRefs[0]).toMatchObject({
      kind: 'native-tool',
      projectPath: f.project,
      originalRequestId: 'profile-original',
    });
    expect(existsSync(f.profilePath)).toBe(false);
  });

  it('appends the frozen sanitized note/date to current content and replays without another append or budget', async () => {
    const f = await produced({ note: '## Prefer examples' });
    const input = await approve(f, 'accept');
    const detail = await f.host.authorApplication!.detail(f.project, f.proposal.proposalId);
    if (detail.status !== 'accepted') throw new Error(detail.reason);
    const at = detail.view.decisions[0].grantedAtMs;
    mkdirSync(dirname(f.profilePath), { recursive: true });
    writeFileSync(f.profilePath, 'An intervening author edit survives.\n');
    const before = profileBudgetFacts(f.project);
    const calls = f.calls.length;
    expect(await f.host.authorApplication!.apply(input)).toMatchObject({ status: 'applied' });
    const bytes = readFileSync(f.profilePath, 'utf8');
    expect(bytes).toBe(
      'An intervening author edit survives.\n\n' +
        formatAuthorProfileEntry('\\#\\# Prefer examples', new Date(at)),
    );
    expect(await f.host.authorApplication!.apply(input)).toMatchObject({ status: 'applied' });
    expect(await f.host.authorApplication!.apply({ ...input, actionKey: 'renamed' })).toMatchObject(
      { status: 'rejected' },
    );
    expect(readFileSync(f.profilePath, 'utf8')).toBe(bytes);
    expect(f.calls).toHaveLength(calls);
    expect(profileBudgetFacts(f.project)).toEqual(before);
  });

  it('persists Reject with zero file effects and restores it from the native host', async () => {
    const f = await produced();
    expect(
      await f.host.authorApplication!.decide({
        projectPath: f.project,
        proposalId: f.proposal.proposalId,
        proposalVersion: 1,
        actionKey: 'decline',
        decision: 'rejected',
        selectedTargetIds: ['author_profile'],
      }),
    ).toMatchObject({ status: 'accepted' });
    await f.host.close();
    profileHosts.delete(f.project);
    const cold = await profileFixture({ project: f.project, seed: false });
    const detail = await cold.host.authorApplication!.detail(f.project, f.proposal.proposalId);
    expect(detail.status).toBe('accepted');
    if (detail.status === 'accepted')
      expect(detail.view.decisions).toEqual(
        expect.arrayContaining([expect.objectContaining({ decision: 'rejected' })]),
      );
    expect(await cold.pending()).toHaveLength(0);
    expect(cold.calls).toHaveLength(0);
    expect(existsSync(f.profilePath)).toBe(false);
  });

  it('blocks another project on an archived closed native unknown effect without repeating the append', async () => {
    const first = await produced({
      preSettle: () => {
        throw new Error('post-effect settlement lost');
      },
    });
    const second = await produced({ note: 'A second project note.' });
    const firstInput = await approve(first, 'first');
    expect(await first.host.authorApplication!.apply(firstInput)).toMatchObject({
      status: 'reconciliation-waiting',
    });
    const bytes = readFileSync(first.profilePath);
    const original = profileBudgetFacts(first.project);
    await first.host.close();
    profileHosts.delete(first.project);
    archiveProject(first.project);
    const result = await second.host.authorApplication!.apply(await approve(second, 'second'));
    expect(JSON.stringify(result)).toContain('author-profile-shared-effect-unresolved');
    expect(readFileSync(second.profilePath)).toEqual(bytes);
    expect(profileBudgetFacts(first.project)).toEqual(original);
    expect(
      profileDb(first.project, (db) =>
        db.prepare('SELECT status FROM closure_pi_occurrences').all(),
      ),
    ).toEqual([{ status: 'unknown' }]);
  });
});
