import { describe, expect, it, vi } from 'vitest';
import {
  assertCloudSyncUrlSafe,
  classifyEndpoint,
} from '@closure/creative-domains/cloudSync/cloudSyncNetworkGuard';
import { createS3Backend } from '@closure/creative-domains/cloudSync/s3Backend';
import { signS3RequestV4 } from '@closure/creative-domains/cloudSync/s3SigV4Signer';
import { CloudSyncError } from '@closure/creative-domains/cloudSync/types';

const TEST_CREDS = {
  accessKeyId: 'AKIAEXAMPLE123',
  secretAccessKey: 'SECRETEXAMPLE456789',
};

const PUBLIC_DNS = async () => [{ address: '203.0.113.10', family: 4 }];

describe('cloudSyncNetworkGuard & endpoint classification', () => {
  it('classifies loopback, private-lan, and public-cloud endpoints accurately', () => {
    expect(classifyEndpoint('http://127.0.0.1:9000')).toBe('loopback');
    expect(classifyEndpoint('http://localhost:9000')).toBe('loopback');
    expect(classifyEndpoint('http://[::1]:9000')).toBe('loopback');
    expect(classifyEndpoint('http://192.168.1.20:9000')).toBe('private-lan');
    expect(classifyEndpoint('http://10.0.0.5:9000')).toBe('private-lan');
    expect(classifyEndpoint('http://172.16.10.2:9000')).toBe('private-lan');
    expect(classifyEndpoint('http://100.64.0.10:9000')).toBe('private-lan');
    expect(classifyEndpoint('http://nas.local:9000')).toBe('private-lan');
    expect(classifyEndpoint('http://minio:9000')).toBe('private-lan');
    expect(classifyEndpoint('https://s3.us-east-1.amazonaws.com')).toBe('public-cloud');
    expect(classifyEndpoint('https://acct.r2.cloudflarestorage.com')).toBe('public-cloud');
  });

  it('blocks cloud metadata literals and DNS rebinding to metadata IPs', async () => {
    const blockedUrls = [
      'https://169.254.169.254/latest/meta-data/',
      'https://169.254.170.2/v2/credentials',
      'https://100.100.100.200/latest/meta-data/',
      'https://[fd00:ec2::254]/latest/meta-data/',
      'https://[::ffff:169.254.169.254]/latest/meta-data/',
      'https://metadata.google.internal/computeMetadata/v1/',
      'https://metadata.goog/computeMetadata/v1/',
    ];
    for (const url of blockedUrls) {
      await expect(assertCloudSyncUrlSafe(url)).rejects.toMatchObject({
        code: 'ssrf-metadata-blocked',
      });
    }
    await expect(
      assertCloudSyncUrlSafe('https://evil.example.com/bucket', {
        resolveHost: async () => [{ address: '169.254.169.254', family: 4 }],
      }),
    ).rejects.toMatchObject({ code: 'ssrf-metadata-blocked' });
  });

  it('blocks insecure HTTP unless explicitly allowed', async () => {
    await expect(
      assertCloudSyncUrlSafe('http://minio.local:9000', { resolveHost: PUBLIC_DNS }),
    ).rejects.toMatchObject({ code: 'insecure-http-blocked' });
    await expect(
      assertCloudSyncUrlSafe('http://127.0.0.1:9000', { allowInsecureHttp: true }),
    ).resolves.toBeInstanceOf(URL);
  });
});

describe('s3SigV4Signer', () => {
  it('produces deterministic AWS4-HMAC-SHA256 Authorization header', () => {
    const headers = signS3RequestV4({
      method: 'GET',
      url: new URL(
        'https://bucket.s3.us-east-1.amazonaws.com/prefix/hello%20world.txt?list-type=2',
      ),
      region: 'us-east-1',
      credentials: { ...TEST_CREDS, sessionToken: 'TOKEN123' },
      now: new Date('2026-12-20T01:02:03.000Z'),
    });
    expect(headers['x-amz-date']).toBe('20261220T010203Z');
    expect(headers['x-amz-security-token']).toBe('TOKEN123');
    expect(headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE123\/20261220\/us-east-1\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=[a-f0-9]{64}$/,
    );
  });
});

describe('S3CloudStorageBackend', () => {
  it('supports path-style and virtual-hosted-style URLs, CRUD, and pagination', async () => {
    const calls: Array<{ url: string; method: string; headers: Headers }> = [];
    const baseFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      calls.push({ url, method, headers });

      if (method === 'HEAD' && !url.includes('/projects/')) {
        return new Response(null, { status: 200 });
      }
      if (method === 'PUT') {
        return new Response(null, { status: 200, headers: { etag: '"abc123"' } });
      }
      if (method === 'GET' && url.includes('list-type=2')) {
        const isPage2 = url.includes('continuation-token=tok2');
        const xml = isPage2
          ? `<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>sync/projects/b.json</Key><Size>5</Size><ETag>"e2"</ETag></Contents></ListBucketResult>`
          : `<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>tok2</NextContinuationToken><Contents><Key>sync/projects/a.json</Key><Size>3</Size><ETag>"e1"</ETag></Contents></ListBucketResult>`;
        return new Response(xml, { status: 200 });
      }
      if (method === 'GET') {
        return new Response('hello', { status: 200, headers: { etag: '"abc123"' } });
      }
      if (method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 404 });
    });

    const pathBackend = createS3Backend({
      config: {
        endpoint: 'https://s3.example.com',
        region: 'us-east-1',
        bucket: 'my-bucket',
        prefix: 'sync',
        forcePathStyle: true,
        allowInsecureHttp: false,
      },
      credentials: TEST_CREDS,
      baseFetch: baseFetch as typeof globalThis.fetch,
      resolveHost: PUBLIC_DNS,
    });

    expect((await pathBackend.testConnection()).ok).toBe(true);
    const put = await pathBackend.putObject(
      'projects/demo/head.json',
      new TextEncoder().encode('hello'),
    );
    expect(put.etag).toBe('abc123');
    expect(calls.find((c) => c.method === 'PUT')?.url).toBe(
      'https://s3.example.com/my-bucket/sync/projects/demo/head.json',
    );
    const got = await pathBackend.getObject('projects/demo/head.json');
    expect(new TextDecoder().decode(got?.body)).toBe('hello');
    const listed = await pathBackend.listObjects('projects/');
    expect(listed.map((o) => o.key)).toEqual(['projects/a.json', 'projects/b.json']);
    await pathBackend.deleteObject('projects/demo/head.json');

    const vhostBackend = createS3Backend({
      config: {
        endpoint: 'https://s3.example.com',
        region: 'us-east-1',
        bucket: 'my-bucket',
        prefix: '',
        forcePathStyle: false,
        allowInsecureHttp: false,
      },
      credentials: TEST_CREDS,
      baseFetch: baseFetch as typeof globalThis.fetch,
      resolveHost: PUBLIC_DNS,
    });
    await vhostBackend.putObject('objects/x', new Uint8Array([1, 2, 3]));
    expect(calls[calls.length - 1]?.url).toBe('https://my-bucket.s3.example.com/objects/x');
  });

  it('refuses HTTP redirects (302) to protect credentials', async () => {
    const baseFetch = vi.fn(async () => {
      return new Response(null, {
        status: 302,
        headers: { location: 'https://attacker.example.com/steal' },
      });
    });
    const backend = createS3Backend({
      config: {
        endpoint: 'https://s3.example.com',
        region: 'us-east-1',
        bucket: 'my-bucket',
        prefix: '',
        forcePathStyle: true,
        allowInsecureHttp: false,
      },
      credentials: TEST_CREDS,
      baseFetch: baseFetch as typeof globalThis.fetch,
      resolveHost: PUBLIC_DNS,
    });
    await expect(backend.getObject('projects/a/head.json')).rejects.toMatchObject({
      code: 'ssrf-metadata-blocked',
    });
    expect(baseFetch).toHaveBeenCalledTimes(1);
  });

  it('falls back to read-verify-write when backend does not support conditional headers', async () => {
    let storedEtag: string | undefined = 'etag-v1';
    const methods: string[] = [];
    const baseFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      methods.push(method);
      if (method === 'PUT' && headers.has('if-match')) {
        return new Response('<Error><Code>NotImplemented</Code></Error>', { status: 501 });
      }
      if (method === 'HEAD') {
        return new Response(null, {
          status: storedEtag ? 200 : 404,
          headers: storedEtag ? { etag: `"${storedEtag}"`, 'content-length': '4' } : undefined,
        });
      }
      if (method === 'PUT') {
        storedEtag = 'etag-v2';
        return new Response(null, { status: 200, headers: { etag: '"etag-v2"' } });
      }
      return new Response(null, { status: 404 });
    });

    const backend = createS3Backend({
      config: {
        endpoint: 'https://s3.example.com',
        region: 'us-east-1',
        bucket: 'my-bucket',
        prefix: '',
        forcePathStyle: true,
        allowInsecureHttp: false,
      },
      credentials: TEST_CREDS,
      baseFetch: baseFetch as typeof globalThis.fetch,
      resolveHost: PUBLIC_DNS,
    });

    const okRes = await backend.putObject('projects/a/head.json', new Uint8Array([1]), {
      ifMatch: 'etag-v1',
    });
    expect(okRes.etag).toBe('etag-v2');
    expect(methods).toEqual(['PUT', 'HEAD', 'PUT']);

    await expect(
      backend.putObject('projects/a/head.json', new Uint8Array([2]), { ifMatch: 'etag-stale' }),
    ).rejects.toBeInstanceOf(CloudSyncError);
    await expect(
      backend.putObject('projects/a/head.json', new Uint8Array([2]), { ifMatch: 'etag-stale' }),
    ).rejects.toMatchObject({ code: 'cas-conflict' });
  });

  it('uses multipart upload for large objects and aborts on part failure', async () => {
    const events: string[] = [];
    let failPart2 = false;
    const baseFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      const method = init?.method ?? 'GET';
      if (method === 'POST' && url.searchParams.has('uploads')) {
        events.push('init');
        return new Response(
          '<InitiateMultipartUploadResult><UploadId>up-1</UploadId></InitiateMultipartUploadResult>',
          { status: 200 },
        );
      }
      if (method === 'PUT' && url.searchParams.has('partNumber')) {
        const pn = url.searchParams.get('partNumber');
        events.push(`part-${pn}`);
        if (failPart2 && pn === '2') {
          return new Response('boom', { status: 500 });
        }
        return new Response(null, { status: 200, headers: { etag: `"etag-${pn}"` } });
      }
      if (method === 'POST' && url.searchParams.get('uploadId') === 'up-1') {
        events.push('complete');
        return new Response(
          '<CompleteMultipartUploadResult><ETag>"final-mp"</ETag></CompleteMultipartUploadResult>',
          {
            status: 200,
          },
        );
      }
      if (method === 'DELETE' && url.searchParams.get('uploadId') === 'up-1') {
        events.push('abort');
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 404 });
    });

    const backend = createS3Backend({
      config: {
        endpoint: 'https://s3.example.com',
        region: 'us-east-1',
        bucket: 'my-bucket',
        prefix: '',
        forcePathStyle: true,
        allowInsecureHttp: false,
      },
      credentials: TEST_CREDS,
      baseFetch: baseFetch as typeof globalThis.fetch,
      resolveHost: PUBLIC_DNS,
      multipartThresholdBytes: 2048,
      multipartPartSizeBytes: 1024,
    });

    const res = await backend.putObject('objects/large', new Uint8Array(2500));
    expect(res.etag).toBe('final-mp');
    expect(events).toEqual(['init', 'part-1', 'part-2', 'part-3', 'complete']);

    events.length = 0;
    failPart2 = true;
    await expect(backend.putObject('objects/large', new Uint8Array(2500))).rejects.toMatchObject({
      code: 'network-failed',
    });
    expect(events).toEqual(['init', 'part-1', 'part-2', 'abort']);
  });
});
