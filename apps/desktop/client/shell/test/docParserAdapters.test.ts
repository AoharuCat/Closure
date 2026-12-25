/**
 * docParser endpoint adapter tests (Story 3.6 WP6, R10 / design D11).
 *
 * ZERO network — the fetcher seam is a mock that records the URL + FormData
 * and returns fixture responses. Locks:
 *
 *   - per-kind request shape: URL path, multipart field names, the file's
 *     name/mime, and the mineru `return_md=true` + `backend=pipeline` CPU-safe
 *     form fields (survey §1.3) / docling `to_formats=md`;
 *   - per-kind response extraction: mineru md_content (string AND array
 *     shapes — survey PR #5261 multi-file tolerance), docling
 *     document.md.content, custom {markdown};
 *   - the failure contract: non-2xx, non-JSON, missing-field, transport
 *     throw, unreadable file, unconfigured config — ALL return
 *     {ok:false, error}, never a throw (the handler degrades to builtin).
 */
import { describe, expect, it, vi } from 'vitest';
import * as mineruNetFetch from '@closure/media-research/research/netFetch';
import * as mineruNetGuard from '@closure/shell-core/research/netGuard';
import {
  prepareMineruHosted,
  uploadMineruHosted,
  resumeMineruHosted,
  fetchMineruHostedArtifact,
  mineruProtocolTransport,
  type MineruProtocolRequest,
  type MineruProtocolTransport,
  type MineruLocalInput,
} from '@closure/media-research/research/mineruProtocol';

// electron is imported transitively via netFetch — keep the mock minimal.
vi.mock('electron', () => ({ net: { fetch: vi.fn() } }));

// ── Fixtures / helpers ──

function protocolFixture(payload: unknown, status = 200) {
  const calls: MineruProtocolRequest[] = [];
  const transport: MineruProtocolTransport = async (request) => {
    calls.push(request);
    return { status, bytes: new TextEncoder().encode(JSON.stringify(payload)) };
  };
  return { calls, transport };
}
const localInput: MineruLocalInput = {
  baseUrl: 'http://127.0.0.1:8000',
  fileName: 'fixture.pdf',
  bytes: new Uint8Array([37, 80, 68, 70]),
  tier: 'advanced',
  ocrMode: 'auto',
  outputFormats: ['default'],
};
const hostedIdentity = {
  mode: 'online' as const,
  batchId: 'batch-a',
  dataId: 'source-a',
  fileName: 'fixture.pdf',
};

describe('MinerU distinct local-v4 and Hosted protocol boundaries', () => {
  it.each([
    [{ code: 0, data: { batch_id: 'batch-a' } }, 200],
    [{ code: 0, data: { batch_id: 'batch-a', file_urls: [] } }, 200],
    [{ code: 0, data: { batch_id: 'batch-a', file_urls: ['not-a-url'] } }, 200],
    [
      { code: 0, data: { batch_id: 'batch-a', file_urls: ['http://objects.example/insecure'] } },
      200,
    ],
    [{ code: 'fixture-error', data: { batch_id: 'batch-a' } }, 503],
  ] as const)(
    'retains valid Hosted batch identity independently of malformed upload metadata %#',
    async (body, status) => {
      const fixture = protocolFixture(body, status);
      const result = await prepareMineruHosted(
        {
          fileName: 'fixture.pdf',
          dataId: 'source-a',
          modelVersion: 'vlm',
          isOcr: true,
          enableFormula: true,
          enableTable: true,
          language: 'ch',
        },
        'secret',
        fixture,
      );
      expect(result).toMatchObject({ state: 'submission-unknown', remote: hostedIdentity });
      if (result.state !== 'submission-unknown' || result.remote?.mode !== 'online')
        throw new Error('missing reconciliation identity');
      const reconcile = protocolFixture({
        code: 0,
        data: {
          batch_id: 'batch-a',
          extract_result: [
            { data_id: 'source-a', file_name: 'fixture.pdf', state: 'waiting-file' },
          ],
        },
      });
      await resumeMineruHosted(result.remote, 'secret', reconcile);
      expect(fixture.calls.map((call) => call.method)).toEqual(['POST']);
      expect(reconcile.calls.map((call) => call.method)).toEqual(['GET']);
    },
  );
  it('does not invent remote identity when a mutating response has none', async () => {
    const fixture = protocolFixture({ code: 0, data: { file_urls: [] } });
    const result = await prepareMineruHosted(
      {
        fileName: 'fixture.pdf',
        dataId: 'source-a',
        modelVersion: 'vlm',
        isOcr: true,
        enableFormula: true,
        enableTable: true,
        language: 'ch',
      },
      'secret',
      fixture,
    );
    expect(result).toEqual({ state: 'submission-unknown', reason: 'protocol' });
    expect(fixture.calls).toHaveLength(1);
  });
  it('sanitizes artifact transport exceptions containing signed URLs, key/header values and nested causes', async () => {
    const privateText =
      'https://cdn.example/result.zip?signature=private Authorization: Bearer fixture-key';
    const transport: MineruProtocolTransport = async () => {
      throw new Error(privateText, { cause: new Error(privateText) });
    };
    let error: unknown;
    try {
      await fetchMineruHostedArtifact('https://cdn.example/result.zip?signature=private', 8, {
        transport,
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('mineru-artifact-fetch-failed');
    expect((error as Error).cause).toBeUndefined();
    expect(String(error)).not.toContain('signature');
    expect(String(error)).not.toContain('fixture-key');
  });
  it('default transport suppresses existing netFetch URL-bearing exceptions without retaining cause', async () => {
    const fetch = vi
      .spyOn(mineruNetFetch, 'netFetch')
      .mockRejectedValue(new Error('signed-url?signature=private Bearer fixture-key'));
    try {
      let error: unknown;
      try {
        await mineruProtocolTransport({
          url: 'https://cdn.example/result?signature=private',
          method: 'GET',
          headers: {},
          publicTarget: true,
          maxBytes: 8,
          timeoutMs: 100,
        });
      } catch (caught) {
        error = caught;
      }
      expect((error as Error).message).toBe('mineru-transport-failure');
      expect((error as Error).cause).toBeUndefined();
      expect(String(error)).not.toContain('private');
      expect(String(error)).not.toContain('fixture-key');
    } finally {
      fetch.mockRestore();
    }
  });
  it('default transport deadline includes a stalled body and cancels that stream', async () => {
    const cancel = vi.fn();
    const guard = vi.spyOn(mineruNetGuard, 'assertPublicHttpUrl').mockResolvedValue(undefined);
    const fetch = vi
      .spyOn(mineruNetFetch, 'netFetch')
      .mockResolvedValue(new Response(new ReadableStream<Uint8Array>({ cancel })));
    try {
      expect(await resumeMineruHosted(hostedIdentity, 'secret', { timeoutMs: 20 })).toMatchObject({
        state: 'unavailable',
        remote: hostedIdentity,
      });
      await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(1));
    } finally {
      fetch.mockRestore();
      guard.mockRestore();
    }
  });
  it('default transport refuses redirected credential requests, uses strict guard and omits session credentials', async () => {
    const guard = vi.spyOn(mineruNetGuard, 'assertPublicHttpUrl').mockResolvedValue(undefined);
    const fetch = vi
      .spyOn(mineruNetFetch, 'netFetch')
      .mockImplementation(async (url, init, opts) => {
        expect(url).toBe('https://mineru.net/api/v4/extract-results/batch/batch-a');
        expect(init?.credentials).toBe('omit');
        expect(opts?.strictRedirect).toBe(true);
        expect(init?.headers).toMatchObject({ Authorization: 'Bearer secret' });
        await opts?.guard?.(url);
        await expect(opts?.guard?.('https://cdn.example/redirect')).rejects.toThrow(
          'mineru-redirect-refused',
        );
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              batch_id: 'batch-a',
              extract_result: [{ data_id: 'source-a', file_name: 'fixture.pdf', state: 'pending' }],
            },
          }),
        );
      });
    try {
      expect((await resumeMineruHosted(hostedIdentity, 'secret')).state).toBe('pending');
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(guard).toHaveBeenCalledTimes(1);
    } finally {
      fetch.mockRestore();
      guard.mockRestore();
    }
  });
  it.each([
    'not-a-url',
    'http://cdn.example/plain.zip',
    'https://user:secret@cdn.example/a.zip',
    'https://cdn.example/a.zip#fragment',
  ])('malformed Hosted ZIP URL is protocol with saved identity: %s', async (full_zip_url) => {
    const fixture = protocolFixture({
      code: 0,
      data: {
        batch_id: 'batch-a',
        extract_result: [
          { data_id: 'source-a', file_name: 'fixture.pdf', state: 'done', full_zip_url },
        ],
      },
    });
    expect(await resumeMineruHosted(hostedIdentity, 'secret', fixture)).toEqual({
      state: 'unavailable',
      reason: 'protocol',
      remote: hostedIdentity,
    });
    expect(fixture.calls).toHaveLength(1);
  });
  it('successful Hosted envelope lacking its code is protocol rather than HTTP or transport', async () => {
    const fixture = protocolFixture({ data: { batch_id: 'batch-a', extract_result: [] } });
    expect(await resumeMineruHosted(hostedIdentity, 'secret', fixture)).toEqual({
      state: 'unavailable',
      reason: 'protocol',
      remote: hostedIdentity,
    });
  });
  it('prepares exact single-file Hosted batch and PUTs without API auth; resume retains batch identity', async () => {
    const fixture = protocolFixture({
      code: 0,
      data: { batch_id: 'batch-a', file_urls: ['https://objects.example/fixture?signature=test'] },
    });
    const result = await prepareMineruHosted(
      {
        fileName: 'fixture.pdf',
        dataId: 'source-a',
        modelVersion: 'vlm',
        isOcr: true,
        enableFormula: true,
        enableTable: true,
        language: 'ch',
      },
      'fixture-secret',
      fixture,
    );
    expect(fixture.calls[0].url).toBe('https://mineru.net/api/v4/file-urls/batch');
    expect(fixture.calls[0].headers.Authorization).toBe('Bearer fixture-secret');
    expect(JSON.parse(String(fixture.calls[0].body))).toEqual({
      files: [{ name: 'fixture.pdf', data_id: 'source-a', is_ocr: true }],
      model_version: 'vlm',
      enable_formula: true,
      enable_table: true,
      language: 'ch',
    });
    if (result.state !== 'upload-prepared') throw new Error('missing upload preparation');
    const upload = protocolFixture({});
    expect(await uploadMineruHosted(result.upload, localInput.bytes, upload)).toMatchObject({
      state: 'pending',
      remote: hostedIdentity,
    });
    expect(upload.calls[0].method).toBe('PUT');
    expect(upload.calls[0].headers).toEqual({});
    expect(upload.calls[0].body).toEqual(localInput.bytes);
    const polling = protocolFixture({
      code: 0,
      data: {
        batch_id: 'batch-a',
        extract_result: [
          {
            data_id: 'source-a',
            file_name: 'fixture.pdf',
            state: 'done',
            full_zip_url: 'https://cdn.example/result.zip',
          },
        ],
      },
    });
    const ready = await resumeMineruHosted(hostedIdentity, 'fixture-secret', polling);
    expect(ready).toMatchObject({
      state: 'execution-completed',
      zipUrl: 'https://cdn.example/result.zip',
      coverage: 'unknown',
      files: [],
    });
    expect(polling.calls[0].method).toBe('GET');
    expect(polling.calls[0].url).toContain('/extract-results/batch/batch-a');
    expect(polling.calls[0].url).not.toContain('/extract/task/');
  });
  it('does not confuse Hosted progress, failed, unknown, missing or wrong file with completed output', async () => {
    for (const state of [
      'waiting-file',
      'pending',
      'running',
      'converting',
      'failed',
      'unexpected',
      'done',
    ]) {
      const fixture = protocolFixture({
        code: 0,
        data: {
          batch_id: 'batch-a',
          extract_result: [
            { ...hostedIdentity, data_id: 'source-a', file_name: 'fixture.pdf', state },
          ],
        },
      });
      expect((await resumeMineruHosted(hostedIdentity, 'secret', fixture)).state).toBe(
        state === 'failed'
          ? 'failed'
          : ['unexpected', 'done'].includes(state)
            ? 'unavailable'
            : 'pending',
      );
      expect(fixture.calls).toHaveLength(1);
    }
    const mismatch = protocolFixture({ code: 0, data: { batch_id: 'other', extract_result: [] } });
    expect((await resumeMineruHosted(hostedIdentity, 'secret', mismatch)).state).toBe(
      'unavailable',
    );
  });
  it('preserves Hosted auth/quota error codes without returning or logging the key', async () => {
    const fixture = protocolFixture({ code: 'A0211', msg: 'expired' }, 401);
    const result = await resumeMineruHosted(hostedIdentity, 'fixture-secret', fixture);
    expect(result).toMatchObject({
      state: 'unavailable',
      reason: 'http',
      httpStatus: 401,
      apiCode: 'A0211',
    });
    expect(JSON.stringify(result)).not.toContain('fixture-secret');
  });
  it('fetches raw ZIP bytes without API key; enforces response caps for injected transports too', async () => {
    const calls: MineruProtocolRequest[] = [];
    const transport: MineruProtocolTransport = async (request) => {
      calls.push(request);
      return { status: 200, bytes: new Uint8Array([80, 75]) };
    };
    expect(
      await fetchMineruHostedArtifact('https://cdn.example/result.zip', 8, { transport }),
    ).toEqual(new Uint8Array([80, 75]));
    expect(calls[0].headers).toEqual({});
    await expect(
      fetchMineruHostedArtifact('https://cdn.example/result.zip', 1, { transport }),
    ).rejects.toThrow('mineru-artifact-fetch-failed');
  });
});
