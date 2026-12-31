import {
  createNativeAxisCompletionFixture,
  disposeNativeAxisCompletionFixtures,
} from '../fixtures/nativeAxisCompletionFixture';
import { afterEach, expect, it } from 'vitest';
import { loadProject, saveProject } from '../../main/sync';
import {
  sceneGraphSchema,
  createAuthorGregorianCalendar,
  worldSettingSchema,
} from '@closure/shared-contracts';
import { readPackageBOrdinalDomainRegistrations } from '../../main/narrativeTime/packageBOrdinalDomains';
import { resolveProjectWorkIdentity } from '../../main/fs/sourceObserver';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

afterEach(async () => {
  await disposeNativeAxisCompletionFixtures();
});
it('reads only actual explicit ordinal registrations and never promotes author anchor values or calendar ticks', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.host.close();
  const work = resolveProjectWorkIdentity(f.root);
  if (!work.ok) throw new Error('TEST work');
  const domain = { workId: work.identity.workId, domainId: 'actual-ordinal', revision: 'r1' };
  const calendarDomain = { ...domain, domainId: 'calendar-clock' };
  const doc = loadProject(f.root)!;
  doc.scene_graph = sceneGraphSchema.parse({
    narrativeTime: {
      workId: domain.workId,
      revision: 'r1',
      calendars: [createAuthorGregorianCalendar(calendarDomain)],
      plans: [],
      anchors: [
        {
          anchorId: 'ordinal-registration',
          revision: 'r1',
          domain,
          original: { text: 'Author proposal 777', unit: 'event', precision: 'ordinal' },
          value: { kind: 'exact', tick: '777', quantum: '1' },
        },
        {
          anchorId: 'ordinary-tick',
          revision: 'r1',
          domain: { ...domain, domainId: 'tick-clock' },
          original: { text: 'tick 888', unit: 'tick', precision: 'tick' },
          value: { kind: 'exact', tick: '888', quantum: '1' },
        },
      ],
    },
  });
  saveProject(f.root, doc);
  const captured = readPackageBOrdinalDomainRegistrations(f.root);
  expect(captured.metadata).toMatchObject({
    status: 'available',
    options: [{ ref: domain, unit: 'event' }],
  });
  expect(captured.registrations).toHaveLength(1);
  expect(captured.source.clock).toBe('project-document-version');
  expect(captured.source.revision).toBe(String(loadProject(f.root)!.meta.version));
  expect(captured.source.contentHash).toHaveLength(64);
  expect(JSON.stringify(captured.metadata)).not.toContain('777');
  expect(JSON.stringify(captured.metadata)).not.toContain('888');
  captured.assertSourcesCurrent();
  const file = path.join(f.root, 'project.yaml');
  writeFileSync(file, `${readFileSync(file, 'utf8')}\n# changed bytes, same logical version\n`);
  expect(captured.assertSourcesCurrent).toThrow('read-ordinal-registration-source-changed');
});
it('keeps an absent ordinal registration explicitly unbound without selecting a domain', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.host.close();
  const captured = readPackageBOrdinalDomainRegistrations(f.root);
  expect(captured.metadata).toEqual({ status: 'unbound', reason: 'no-registered-ordinal-domain' });
  expect(captured.registrations).toEqual([]);
  captured.assertSourcesCurrent();
});

it('BUG-P1-06: recovers cleanly across immediate saveProject write-window without throwing read-ordinal-registration-source-changed', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.host.close();
  // Prime observer + document cache before an immediate write-window save
  const before = readPackageBOrdinalDomainRegistrations(f.root);
  before.assertSourcesCurrent();

  const doc = loadProject(f.root)!;
  doc.meta = { ...doc.meta, version: (doc.meta.version ?? 0) + 1 };
  doc.world_setting = worldSettingSchema.parse({
    ...(doc.world_setting ?? {}),
    premise: '即时写窗后立即读取序数域注册',
  });
  saveProject(f.root, doc);

  const after = readPackageBOrdinalDomainRegistrations(f.root);
  expect(after.source.revision).toBe(String(doc.meta.version));
  expect(after.source.contentHash).not.toBe(before.source.contentHash);
  after.assertSourcesCurrent();
});
