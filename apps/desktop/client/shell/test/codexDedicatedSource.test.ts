import { afterEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { CodexDedicatedSourceStore } from '@closure/pi-runtime-host/runtime/cliBridge/codex/dedicatedSource';
import {
  CodexManagedAuthService,
  canonicalRealPath,
} from '@closure/pi-runtime-host/runtime/cliBridge/codex/managedAuth';
import { managedReferenceKey } from '@closure/pi-runtime-host/runtime/cliBridge/codex/managedAuthStore';
import {
  dedicatedFixture,
  dedicatedRefresh,
  dedicatedDocument,
} from './fixtures/codexDedicatedFixture';
import {
  CodexConfigNotPublishedError,
  type CodexConfigPublication,
  type CodexPublicationState,
} from '@closure/pi-runtime-host/runtime/cliBridge/codex/dedicatedPublication';

const managers: CodexManagedAuthService[] = [];
afterEach(async () => {
  for (const service of managers.splice(0)) await service.close();
  vi.restoreAllMocks();
});
async function fixture() {
  const fx = await dedicatedFixture();
  managers.push(fx.manager);
  return fx;
}
// This inspector is a controlled main-port oracle, not a filesystem/DPAPI claim.
// codexLoginConfig.test.ts independently exercises its actual row/rename proof.
async function publicationFixture() {
  const fx = await fixture();
  await fx.enroll();
  const state: { value: CodexPublicationState } = { value: 'unpublished' };
  const options = {
    ...fx.options,
    connections: { ...fx.options.connections, inspectPublication: async () => state.value },
  };
  const sources = new CodexDedicatedSourceStore(options, { store: fx.seed });
  const proof: CodexConfigPublication = {
    providerId: fx.selected().providerId,
    nonce: randomUUID(),
    before: { protocol: 'codex-cli', configRef: fx.selected().configRef },
    after: null,
    originalFile: { dev: '1', ino: '2', size: '3', mtimeNs: '4' },
  };
  const journal = () =>
    [...fx.seed.records.values()].find(
      (record) => (record.document as { kind?: string }).kind === 'codex-publication-v1',
    )!;
  return { ...fx, options, sources, state, proof, journal };
}

it('keeps the source bytes and active lease usable when the real publisher refuses before any write', async () => {
  const fx = await publicationFixture(),
    selected = await fx.sources.resolveDedicatedAuth(fx.selected().configRef!);
  const lease = await fx.manager.acquire(selected),
    retired = vi.spyOn(fx.manager, 'retireSource');
  await expect(
    fx.sources.publishConnectionChanges([fx.proof], () => {
      expect(fx.journal().document).toMatchObject({ phase: 'prepared' });
      throw new CodexConfigNotPublishedError();
    }),
  ).rejects.toThrow('codex-login-stale-selection');
  expect(fx.journal().document).toMatchObject({ phase: 'cancelled' });
  expect((await readFile(selected.source)).equals(selected.sourceBytes)).toBe(true);
  await expect(selected.assertCurrent()).resolves.toBeUndefined();
  await expect(lease!.assertCurrent()).resolves.toBeUndefined();
  expect(retired).not.toHaveBeenCalled();
  expect(fx.exchanges()).toBe(0);
});

it('finishes one confirmed publication and retires exactly once after its callback returns', async () => {
  const fx = await publicationFixture(),
    selected = await fx.sources.resolveDedicatedAuth(fx.selected().configRef!);
  const retired = vi.spyOn(fx.manager, 'retireSource');
  await fx.sources.publishConnectionChanges([fx.proof], () => {
    expect(retired).not.toHaveBeenCalled();
    fx.state.value = 'published';
  });
  expect(retired).toHaveBeenCalledExactlyOnceWith(selected.source, undefined);
  expect(fx.journal().document).toMatchObject({ phase: 'done' });
  await expect(selected.assertCurrent()).rejects.toThrow('source-changed');
  expect(fx.exchanges()).toBe(0);
});

it('does not call the publisher or retire auth when encrypted intent preparation fails', async () => {
  const fx = await publicationFixture(),
    selected = await fx.sources.resolveDedicatedAuth(fx.selected().configRef!);
  const publish = vi.fn(),
    retired = vi.spyOn(fx.manager, 'retireSource');
  fx.seed.failNext = true;
  await expect(fx.sources.publishConnectionChanges([fx.proof], publish)).rejects.toThrow(
    'synthetic-store-failure',
  );
  expect(publish).not.toHaveBeenCalled();
  expect(retired).not.toHaveBeenCalled();
  expect((await readFile(selected.source)).equals(selected.sourceBytes)).toBe(true);
  await expect(selected.assertCurrent()).resolves.toBeUndefined();
});

it('recovers an indexed preparation interrupted before its encrypted journal exists', async () => {
  const fx = await publicationFixture(),
    selected = await fx.sources.resolveDedicatedAuth(fx.selected().configRef!);
  const original = fx.seed.commit.bind(fx.seed),
    retired = vi.spyOn(fx.manager, 'retireSource');
  vi.spyOn(fx.seed, 'commit').mockImplementation(async (...args) => {
    if ((args[1].document as { phase?: string }).phase === 'prepared')
      throw new Error('synthetic-journal-preparation');
    return original(...args);
  });
  const publish = vi.fn();
  await expect(fx.sources.publishConnectionChanges([fx.proof], publish)).rejects.toThrow(
    'synthetic-journal-preparation',
  );
  expect(publish).not.toHaveBeenCalled();
  expect(retired).not.toHaveBeenCalled();
  const cold = new CodexDedicatedSourceStore(fx.options, { store: fx.seed });
  expect((await cold.resolveDedicatedAuth(fx.selected().configRef!)).selectionEpoch).toBe(
    selected.selectionEpoch,
  );
  expect(
    [...fx.seed.records.values()].find(
      (record) => (record.document as { kind?: string }).kind === 'codex-publication-index-v1',
    )?.document,
  ).toEqual({ kind: 'codex-publication-index-v1', keys: [] });
  expect((await readFile(selected.source)).equals(selected.sourceBytes)).toBe(true);
});

it('withholds publication when its original signal is cancelled after preparing the intent', async () => {
  const fx = await publicationFixture(),
    selected = await fx.sources.resolveDedicatedAuth(fx.selected().configRef!);
  const original = fx.seed.commit.bind(fx.seed),
    controller = new AbortController();
  vi.spyOn(fx.seed, 'commit').mockImplementation(async (...args) => {
    await original(...args);
    if ((args[1].document as { phase?: string }).phase === 'prepared')
      controller.abort(new Error('synthetic-original-cancel'));
  });
  const publish = vi.fn(),
    retired = vi.spyOn(fx.manager, 'retireSource');
  await expect(
    fx.sources.publishConnectionChanges([fx.proof], publish, controller.signal),
  ).rejects.toThrow('synthetic-original-cancel');
  expect(publish).not.toHaveBeenCalled();
  expect(retired).not.toHaveBeenCalled();
  expect(fx.journal().document).toMatchObject({ phase: 'prepared' });
  const cold = new CodexDedicatedSourceStore(fx.options, { store: fx.seed });
  expect((await cold.resolveDedicatedAuth(fx.selected().configRef!)).selectionEpoch).toBe(
    selected.selectionEpoch,
  );
  expect(fx.journal().document).toMatchObject({ phase: 'cancelled' });
  expect((await readFile(selected.source)).equals(selected.sourceBytes)).toBe(true);
});

it('recovers an interrupted pre-publication cancellation without touching the seed or rotating current', async () => {
  const fx = await publicationFixture(),
    selected = await fx.sources.resolveDedicatedAuth(fx.selected().configRef!);
  const retired = vi.spyOn(fx.manager, 'retireSource');
  await expect(
    fx.sources.publishConnectionChanges([fx.proof], () => {
      fx.seed.failNext = true;
      throw new CodexConfigNotPublishedError();
    }),
  ).rejects.toThrow('synthetic-store-failure');
  expect(fx.journal().document).toMatchObject({ phase: 'prepared' });
  const cold = new CodexDedicatedSourceStore(fx.options, { store: fx.seed });
  expect((await cold.resolveDedicatedAuth(fx.selected().configRef!)).selectionEpoch).toBe(
    selected.selectionEpoch,
  );
  expect(fx.journal().document).toMatchObject({ phase: 'cancelled' });
  expect(retired).not.toHaveBeenCalled();
});

it.each(['publication-journal', 'retirement'] as const)(
  'reenters a confirmed publication after an interrupted %s without restoring old auth',
  async (phase) => {
    const fx = await publicationFixture(),
      selected = await fx.sources.resolveDedicatedAuth(fx.selected().configRef!);
    const retired = vi.spyOn(fx.manager, 'retireSource');
    if (phase === 'retirement')
      retired.mockRejectedValueOnce(new Error('synthetic-retirement-failure'));
    await expect(
      fx.sources.publishConnectionChanges([fx.proof], () => {
        fx.state.value = 'published';
        if (phase === 'publication-journal') fx.seed.failNext = true;
      }),
    ).rejects.toThrow('publication-uncertain');
    expect(fx.journal().document).toMatchObject({
      phase: phase === 'publication-journal' ? 'prepared' : 'published',
    });
    const cold = new CodexDedicatedSourceStore(fx.options, { store: fx.seed });
    await expect(cold.resolveDedicatedAuth(fx.selected().configRef!)).rejects.toThrow(
      'source-retired',
    );
    expect(fx.journal().document).toMatchObject({ phase: 'done' });
    await expect(selected.assertCurrent()).rejects.toThrow('source-changed');
    const calls = retired.mock.calls.length;
    await expect(cold.resolveDedicatedAuth(fx.selected().configRef!)).rejects.toThrow(
      'source-retired',
    );
    expect(retired).toHaveBeenCalledTimes(calls);
    const material = JSON.stringify(fx.journal());
    expect(material).not.toContain('synthetic-dedicated-refresh');
    expect(material).not.toContain('authentication');
  },
);

it('does not repeat source retirement when only final journal acknowledgement was lost', async () => {
  const fx = await publicationFixture(),
    retired = vi.spyOn(fx.manager, 'retireSource');
  const original = fx.seed.commit.bind(fx.seed);
  let failed = false;
  vi.spyOn(fx.seed, 'commit').mockImplementation(async (...args) => {
    if (!failed && (args[1].document as { phase?: string }).phase === 'done') {
      failed = true;
      throw new Error('synthetic-lost-final-journal');
    }
    return original(...args);
  });
  await expect(
    fx.sources.publishConnectionChanges([fx.proof], () => {
      fx.state.value = 'published';
    }),
  ).rejects.toThrow('publication-uncertain');
  expect(retired).toHaveBeenCalledOnce();
  expect(fx.journal().document).toMatchObject({ phase: 'published' });
  const cold = new CodexDedicatedSourceStore(fx.options, { store: fx.seed });
  await expect(cold.resolveDedicatedAuth(fx.selected().configRef!)).rejects.toThrow(
    'source-retired',
  );
  expect(retired).toHaveBeenCalledOnce();
  expect(fx.journal().document).toMatchObject({ phase: 'done' });
});

it('recovers a deleted provider from the encrypted pending index before another controlled resolution', async () => {
  const fx = await publicationFixture(),
    retired = vi.spyOn(fx.manager, 'retireSource');
  retired.mockRejectedValueOnce(new Error('synthetic-retirement-failure'));
  await expect(
    fx.sources.publishConnectionChanges([fx.proof], () => {
      fx.state.value = 'published';
    }),
  ).rejects.toThrow('publication-uncertain');
  const cold = new CodexDedicatedSourceStore(fx.options, { store: fx.seed });
  await expect(cold.resolveDedicatedAuth(`codex-dedicated:v1:${'f'.repeat(64)}`)).rejects.toThrow(
    'source-unavailable',
  );
  expect(fx.journal().document).toMatchObject({ phase: 'done' });
  expect(retired).toHaveBeenCalledTimes(2);
  expect(fx.exchanges()).toBe(0);
});

it('refuses an unproved same-value foreign publication and preserves both old auth and recoverable intent', async () => {
  const fx = await publicationFixture(),
    selected = await fx.sources.resolveDedicatedAuth(fx.selected().configRef!);
  const retired = vi.spyOn(fx.manager, 'retireSource');
  await expect(
    fx.sources.publishConnectionChanges([fx.proof], () => {
      fx.state.value = 'uncertain';
    }),
  ).rejects.toThrow('publication-uncertain');
  expect(fx.journal().document).toMatchObject({ phase: 'prepared' });
  expect((await readFile(selected.source)).equals(selected.sourceBytes)).toBe(true);
  const cold = new CodexDedicatedSourceStore(fx.options, { store: fx.seed });
  await expect(cold.resolveDedicatedAuth(fx.selected().configRef!)).rejects.toThrow(
    'publication-uncertain',
  );
  expect(retired).not.toHaveBeenCalled();
  expect(fx.exchanges()).toBe(0);
});

it('refuses retirement of a foreign source epoch after a valid configuration publication', async () => {
  const fx = await publicationFixture(),
    selected = await fx.sources.resolveDedicatedAuth(fx.selected().configRef!);
  const retired = vi.spyOn(fx.manager, 'retireSource');
  let replacement = Promise.resolve();
  await expect(
    fx.sources.publishConnectionChanges([fx.proof], () => {
      fx.state.value = 'published';
      const before = fx.seed.records.get(selected.sourceId)!,
        epoch = randomUUID();
      replacement = fx.seed.commit(
        selected.sourceId,
        {
          ...before,
          epoch,
          document: { ...(before.document as Record<string, unknown>), selectionEpoch: epoch },
        },
        before,
      );
    }),
  ).rejects.toThrow('publication-uncertain');
  await replacement;
  expect(retired).not.toHaveBeenCalled();
  expect(fx.journal().document).toMatchObject({ phase: 'published' });
  expect(fx.exchanges()).toBe(0);
});
it('keeps a stable encrypted seed while G1/G2 rotate and cold acquisition requires the matching current', async () => {
  const fx = await fixture();
  await fx.enroll();
  const ref = fx.selected().configRef!,
    selected = await fx.sources.resolveDedicatedAuth(ref);
  expect(selected.sourceBytes.includes(Buffer.from('synthetic-dedicated-refresh'))).toBe(false);
  const a = await fx.manager.acquire(selected),
    b = await fx.manager.acquire(selected);
  const [ra, rb] = await Promise.all([
    dedicatedRefresh(a!.endpoint),
    dedicatedRefresh(b!.endpoint),
  ]);
  expect(ra.status).toBe(200);
  expect(rb.status).toBe(200);
  expect(fx.exchanges()).toBe(1);
  expect((await dedicatedRefresh(a!.endpoint, 'synthetic-dedicated-refresh-1')).status).toBe(200);
  expect((await dedicatedRefresh(b!.endpoint)).status).toBe(200);
  expect(fx.exchanges()).toBe(2);
  expect(await readFile(selected.source)).toEqual(selected.sourceBytes);
  await selected.assertCurrent();
  await fx.manager.close();
  const cold = new CodexManagedAuthService(fx.options, { store: fx.current });
  managers.push(cold);
  const next = await cold.acquire(selected);
  expect(JSON.parse(next!.seed.toString()).tokens.refresh_token).toBe(
    'synthetic-dedicated-refresh-2',
  );
  await next!.close();
  await cold.close();
  fx.current.records.clear();
  const missing = new CodexManagedAuthService(fx.options, { store: fx.current });
  managers.push(missing);
  await expect(missing.acquire(selected)).rejects.toThrow('dedicated-current-missing');
  expect(fx.current.records.size).toBe(0);
});
it('re-login replaces the same source object, retires old active/retained anchors and tombstones on disconnect', async () => {
  const fx = await fixture();
  await fx.enroll();
  const ref = fx.selected().configRef!,
    old = await fx.sources.resolveDedicatedAuth(ref),
    lease = await fx.manager.acquire(old);
  await lease!.stopQuery();
  await fx.enroll();
  const fresh = await fx.sources.resolveDedicatedAuth(ref);
  expect(fresh.source).toBe(old.source);
  expect(fresh.selectionEpoch).not.toBe(old.selectionEpoch);
  await expect(old.assertCurrent()).rejects.toThrow('source-changed');
  await expect(lease!.assertCurrent()).rejects.toThrow('source-changed');
  const active = await fx.manager.acquire(fresh);
  await fx.sources.disconnect(fx.selected().providerId);
  await expect(active!.assertCurrent()).rejects.toThrow('source-changed');
  await expect(fx.sources.resolveDedicatedAuth(ref)).rejects.toThrow('source-retired');
});
it('does not publish a half enrolled pair or reconstruct missing current after a failed commit', async () => {
  const fx = await fixture();
  fx.current.failNext = true;
  await expect(fx.enroll()).rejects.toThrow('synthetic-store-failure');
  expect(fx.attaches()).toBe(0);
  const key = [...fx.seed.records.keys()][0],
    ref = `codex-dedicated:v1:${key}`;
  await expect(fx.sources.resolveDedicatedAuth(ref)).rejects.toThrow('stale-selection');
  const encrypted = await fx.seed.snapshot(key);
  await expect(
    fx.manager.acquire({
      source: encrypted!.file,
      sourceRealPath: encrypted!.file,
      sourceBytes: encrypted!.bytes,
      ownedBytes: Buffer.from(JSON.stringify(dedicatedDocument())),
      dedicatedEpoch: encrypted!.value.epoch,
    }),
  ).rejects.toThrow('dedicated-current-missing');
});
it('rejects foreign references, source replacement, changed selection and cancelled acquisition without issuer effects', async () => {
  const fx = await fixture();
  await fx.enroll();
  const ref = fx.selected().configRef!,
    selected = await fx.sources.resolveDedicatedAuth(ref);
  await expect(
    fx.sources.resolveDedicatedAuth('codex-dedicated:v1:../../auth.json'),
  ).rejects.toThrow('reference-invalid');
  await expect(fx.sources.resolveDedicatedAuth(ref, AbortSignal.abort())).rejects.toThrow();
  fx.replaceSelection();
  await expect(selected.assertCurrent()).rejects.toThrow('stale-selection');
  const next = await fx.sources.resolveDedicatedAuth(ref);
  await writeFile(next.source, Buffer.from('unknown changed bytes'));
  await expect(next.assertCurrent()).rejects.toThrow('source-changed');
  expect(fx.exchanges()).toBe(0);
});
it('binds current epoch/account/source and refuses unbound or uncertain cold records', async () => {
  const fx = await fixture();
  await fx.enroll();
  const selected = await fx.sources.resolveDedicatedAuth(fx.selected().configRef!);
  // 键派生必须与产品一致（managedAuth.acquire 先 canonicalRealPath 再 managedReferenceKey）：
  // Windows 8.3 短路径（TEMP=USERNA~1）经 realpath 展开为长路径，裸串哈希会指向
  // 不存在的记录 → 断言失真（2026-10-20 依赖现代化 Node 24 实测）。
  const key = managedReferenceKey(await canonicalRealPath(selected.sourceRealPath)),
    current = fx.current.records.get(key)!;

  fx.current.records.set(key, { ...current, pending: 'uncertain' });
  await expect(fx.manager.acquire(selected)).rejects.toThrow('rotation-uncertain');
  fx.current.records.set(key, { ...current, epoch: 'foreign' });
  await expect(fx.manager.acquire(selected)).rejects.toThrow('dedicated-current-missing');
  expect(fx.exchanges()).toBe(0);
});
it('requires the saved provider to reference the dedicated seed after restart', async () => {
  const fx = await fixture();
  await fx.enroll();
  const ref = fx.selected().configRef!;
  const cold = new CodexDedicatedSourceStore(fx.options, { store: fx.seed });
  expect((await cold.resolveDedicatedAuth(ref)).sourceBytes.length).toBeGreaterThan(0);
  fx.removeProvider();
  await expect(cold.resolveDedicatedAuth(ref)).rejects.toThrow('provider-deleted');
});
it('drains only an old refresh transaction and rejects its late issuer response before installing a new epoch', async () => {
  let release!: () => void, entered!: () => void;
  const seen = new Promise<void>((resolve) => {
      entered = resolve;
    }),
    held = new Promise<void>((resolve) => {
      release = resolve;
    });
  const fx = await dedicatedFixture({
    exchange: async () => {
      entered();
      await held;
      return { refresh_token: 'synthetic-late-old-generation' };
    },
  });
  managers.push(fx.manager);
  await fx.enroll();
  const selected = await fx.sources.resolveDedicatedAuth(fx.selected().configRef!),
    lease = await fx.manager.acquire(selected);
  const response = dedicatedRefresh(lease!.endpoint);
  await seen;
  const oldSignal = lease!.observationSignal(undefined, false),
    replacement = fx.enroll();
  await expect.poll(() => oldSignal.aborted).toBe(true);
  release();
  expect((await response).status).toBe(403);
  await replacement;
  await expect(lease!.assertCurrent()).rejects.toThrow('source-changed');
  const next = await fx.manager.acquire(
    await fx.sources.resolveDedicatedAuth(fx.selected().configRef!),
  );
  expect(JSON.parse(next!.seed.toString()).tokens.refresh_token).not.toBe(
    'synthetic-late-old-generation',
  );
  expect(fx.attaches()).toBe(2);
});
