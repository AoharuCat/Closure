import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  resolveObservationConfiguration,
  resolveObservationEndpoint,
  type BakedObservationConfiguration,
} from '../main/observability/configuration';
import { ObservationService } from '../main/observability/service';

const origin = 'https://diagnostics.example.test';
const bakedIngestKey = '0123456789abcdef'.repeat(4);
const bakedBuildId = '982e7d3eaba3';
const officialBaked: BakedObservationConfiguration = {
  origin,
  ingestKey: bakedIngestKey,
  buildId: bakedBuildId,
};

describe('desktop observation endpoint configuration', () => {
  it('defaults fork / clean builds without baked configuration to undefined without any hardcoded origin', () => {
    const env = {
      CLOSURE_PRIVATE_PROFILE: 'synthetic-profile-marker',
      CLOSURE_BACKGROUND_WINDOW: '',
      CLOSURE_CDP_PORT: '0',
    };
    expect(resolveObservationConfiguration(true, env)).toEqual({
      endpoint: undefined,
      ingestKey: undefined,
      buildId: 'unknown',
    });
    expect(resolveObservationConfiguration(false, env)).toEqual({
      endpoint: undefined,
      ingestKey: undefined,
      buildId: 'development',
    });
    expect(
      resolveObservationConfiguration(
        true,
        {},
        { origin: '', ingestKey: '', buildId: bakedBuildId },
      ),
    ).toEqual({
      endpoint: undefined,
      ingestKey: undefined,
      buildId: bakedBuildId,
    });
    expect(resolveObservationEndpoint(true, {})).toBeUndefined();
  });

  it('enables baked configuration for both packaged official builds and local internal dev builds', () => {
    const env = {
      CLOSURE_PRIVATE_PROFILE: 'synthetic-profile-marker',
      CLOSURE_BACKGROUND_WINDOW: '',
      CLOSURE_CDP_PORT: '0',
    };
    expect(resolveObservationConfiguration(true, env, officialBaked)).toEqual({
      endpoint: origin,
      ingestKey: bakedIngestKey,
      buildId: bakedBuildId,
    });
    expect(resolveObservationConfiguration(false, env, officialBaked)).toEqual({
      endpoint: origin,
      ingestKey: bakedIngestKey,
      buildId: bakedBuildId,
    });
  });

  it('isolates background window verification without mistaking a private profile for a background check', () => {
    expect(
      resolveObservationConfiguration(true, { CLOSURE_BACKGROUND_WINDOW: '1' }, officialBaked),
    ).toEqual({
      endpoint: undefined,
      ingestKey: undefined,
      buildId: bakedBuildId,
    });
    expect(
      resolveObservationConfiguration(
        true,
        {
          CLOSURE_BACKGROUND_WINDOW: '1',
          CLOSURE_OBSERVABILITY_URL: 'https://diagnostics.invalid/',
        },
        officialBaked,
      ),
    ).toEqual({
      endpoint: 'https://diagnostics.invalid',
      ingestKey: undefined,
      buildId: bakedBuildId,
    });
  });

  it.each([true, false])(
    'never leaks baked official ingestKey when CLOSURE_OBSERVABILITY_URL points to another origin (isPackaged=%s)',
    (isPackaged) => {
      expect(
        resolveObservationConfiguration(
          isPackaged,
          { CLOSURE_OBSERVABILITY_URL: 'https://self-hosted.example.test/' },
          officialBaked,
        ),
      ).toEqual({
        endpoint: 'https://self-hosted.example.test',
        ingestKey: undefined,
        buildId: bakedBuildId,
      });

      // Explicit runtime key works for custom self-hosted origin.
      expect(
        resolveObservationConfiguration(
          isPackaged,
          {
            CLOSURE_OBSERVABILITY_URL: 'https://self-hosted.example.test/',
            CLOSURE_OBSERVABILITY_INGEST_KEY: 'custom-self-hosted-key',
          },
          officialBaked,
        ),
      ).toEqual({
        endpoint: 'https://self-hosted.example.test',
        ingestKey: 'custom-self-hosted-key',
        buildId: bakedBuildId,
      });

      // Matching origin preserves baked ingestKey.
      expect(
        resolveObservationConfiguration(
          isPackaged,
          { CLOSURE_OBSERVABILITY_URL: `${origin}/` },
          officialBaked,
        ),
      ).toEqual({
        endpoint: origin,
        ingestKey: bakedIngestKey,
        buildId: bakedBuildId,
      });
    },
  );

  it('prioritizes valid CLOSURE_BUILD_ID over baked buildId and falls back cleanly on invalid values', () => {
    expect(
      resolveObservationConfiguration(true, { CLOSURE_BUILD_ID: 'abcdef123456' }, officialBaked)
        .buildId,
    ).toBe('abcdef123456');
    expect(
      resolveObservationConfiguration(true, { CLOSURE_BUILD_ID: 'NOT_VALID!!' }, officialBaked)
        .buildId,
    ).toBe(bakedBuildId);
    expect(
      resolveObservationConfiguration(true, { CLOSURE_BUILD_ID: 'NOT_VALID!!' }, { buildId: 'BAD' })
        .buildId,
    ).toBe('unknown');
    expect(
      resolveObservationConfiguration(false, { CLOSURE_BUILD_ID: 'NOT_VALID!!' }, { buildId: '' })
        .buildId,
    ).toBe('development');
  });

  it.each([
    '',
    ' ',
    'not-a-url',
    'http://diagnostics.invalid',
    'https://operator:secret@diagnostics.invalid',
    'https://diagnostics.invalid/api',
    'https://diagnostics.invalid/?secret=value',
    'https://diagnostics.invalid/#fragment',
  ])(
    'disables sending and omits ingestKey for an empty or invalid override instead of falling back: %j',
    (override) => {
      expect(
        resolveObservationConfiguration(
          true,
          { CLOSURE_OBSERVABILITY_URL: override },
          officialBaked,
        ),
      ).toEqual({
        endpoint: undefined,
        ingestKey: undefined,
        buildId: bakedBuildId,
      });
      expect(
        resolveObservationEndpoint(false, { CLOSURE_OBSERVABILITY_URL: override }, officialBaked),
      ).toBeUndefined();
    },
  );
});

const roots: string[] = [],
  connections: Database.Database[] = [],
  services: ObservationService[] = [];
afterEach(() => {
  for (const service of services.splice(0)) service.dispose();
  for (const db of connections.splice(0)) db.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(env: NodeJS.ProcessEnv = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'closure-observation-configuration-'));
  roots.push(root);
  const db = new Database(':memory:');
  connections.push(db);
  // Every request stays in this synthetic in-memory fake.
  const fetch = vi.fn(
    async (url: string, init: RequestInit) =>
      new Response(
        JSON.stringify(
          init.method === 'DELETE'
            ? { state: 'deleted' }
            : url.includes('/v1/basic/')
              ? { state: 'available', storedRevision: JSON.parse(init.body as string).revision }
              : { state: 'available', receipt: 'configuration-test-receipt' },
        ),
        { headers: { 'Content-Type': 'application/json' } },
      ),
  );
  const resolved = resolveObservationConfiguration(true, env, officialBaked);
  const make = () => {
    const service = new ObservationService({
      db,
      cacheDirectory: path.join(root, 'cache'),
      endpoint: resolved.endpoint,
      ingestKey: resolved.ingestKey,
      fetch,
      online: () => true,
      environment: {
        schemaVersion: 1,
        release: '0.5.0',
        buildId: resolved.buildId,
        platform: 'windows',
        arch: 'x64',
      },
      now: () => Date.parse('2026-11-14T00:00:00.000Z'),
    });
    services.push(service);
    return service;
  };
  return { make, service: make(), fetch };
}

async function prepareReport(service: ObservationService) {
  const result = await service.command({
    type: 'prepare-report',
    attachmentIds: [],
    includeSafeEvents: false,
  });
  if (!result.ok || !result.draft) throw new Error('missing configuration test draft');
  return result.draft;
}

describe('configured endpoint retains existing permission gates', () => {
  it('waits for notice before basic traffic, keeps diagnostics off, and sends signed manual bytes', async () => {
    const { service, fetch } = fixture();
    expect(service.read()).toMatchObject({
      connection: 'ready',
      noticeRequired: true,
      preferences: { basicEnabled: true, diagnosticsEnabled: false, noticeSeenVersion: 0 },
    });
    service.recordOperation('save', 'succeeded');
    service.capture({
      code: 'unexpected_error',
      source: 'main',
      severity: 'error',
      outcome: 'failed',
      failureKind: 'bug',
    });
    await service.pump();
    expect(fetch).not.toHaveBeenCalled();
    await service.command({ type: 'acknowledge-notice', policyVersion: 1 });
    await service.pump();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]![0].startsWith(`${origin}/v1/basic/`)).toBe(true);
    expect(fetch.mock.calls[0]![1].method).toBe('PUT');
    expect(
      (fetch.mock.calls[0]![1].headers as Record<string, string>)['X-Closure-Client-Signature'],
    ).toMatch(/^[a-f0-9]{64}$/);
    await service.command({ type: 'add-environment' });
    const draft = await prepareReport(service);
    expect(draft.attachments).toEqual([]);
    expect(draft.report.buildId).toBe(bakedBuildId);
    expect(
      (
        await service.command({
          type: 'approve-report',
          draftId: draft.draftId,
          digest: draft.digest,
        })
      ).ok,
    ).toBe(true);
    const sealed = service.repo.object(draft.report.reportId)!.payload;
    await service.pump();
    const sent = fetch.mock.calls.find(([url]) => url === `${origin}/v1/reports`)!;
    expect(sent[1].body).toBe(sealed);
    expect((sent[1].headers as Record<string, string>)['X-Closure-Client-Timestamp']).toBe(
      String(Math.floor(Date.parse('2026-11-14T00:00:00.000Z') / 1000)),
    );
    expect((sent[1].headers as Record<string, string>)['X-Closure-Client-Signature']).toMatch(
      /^[a-f0-9]{64}$/,
    );
    expect(JSON.stringify(JSON.parse(sent[1].body as string).report)).toBe(draft.payloadPreview);
    expect(service.read().preferences.diagnosticsEnabled).toBe(false);
    expect(fetch.mock.calls.some(([url]) => url.includes('/v2/'))).toBe(false);
  });

  it('preserves opting out before notice across restart and sends capability-only DELETE without HMAC headers', async () => {
    const { service, make, fetch } = fixture();
    expect((await service.command({ type: 'set-preferences', basicEnabled: false })).ok).toBe(true);
    await service.command({ type: 'acknowledge-notice', policyVersion: 1 });
    service.dispose();
    const restarted = make();
    await restarted.pump();
    expect(restarted.read().preferences.basicEnabled).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
    const draft = await prepareReport(restarted);
    await restarted.command({
      type: 'approve-report',
      draftId: draft.draftId,
      digest: draft.digest,
    });
    await restarted.command({ type: 'cancel', objectId: draft.report.reportId });
    await restarted.command({ type: 'disable-all-uploads' });
    await restarted.command({ type: 'delete', objectId: draft.report.reportId });
    await restarted.pump();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]).toMatchObject([
      `${origin}/v1/reports/${draft.report.reportId}`,
      { method: 'DELETE' },
    ]);
    const deleteHeaders = fetch.mock.calls[0]![1].headers as Record<string, string>;
    expect(deleteHeaders['X-Closure-Client-Signature']).toBeUndefined();
    expect(deleteHeaders['X-Closure-Client-Timestamp']).toBeUndefined();
    expect(restarted.read().uploads[0]!.state).toBe('deleted');
  });

  it.each(['', 'https://diagnostics.invalid/path'])(
    'does not send authorized jobs with a disabled override %j',
    async (override) => {
      const { service, fetch } = fixture({ CLOSURE_OBSERVABILITY_URL: override });
      await service.command({ type: 'acknowledge-notice', policyVersion: 1 });
      const draft = await prepareReport(service);
      await service.command({
        type: 'approve-report',
        draftId: draft.draftId,
        digest: draft.digest,
      });
      await service.pump();
      expect(service.read().connection).toBe('unconfigured');
      expect(
        service
          .read()
          .uploads.some((row) => row.purpose === 'diagnostics' && row.state === 'queued'),
      ).toBe(true);
      expect(fetch).not.toHaveBeenCalled();
    },
  );
});
