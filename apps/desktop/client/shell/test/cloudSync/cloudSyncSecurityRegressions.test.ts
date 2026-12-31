import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  cloudSyncSettingsCommandSchema,
  projectCloudSyncCommandSchema,
} from '@closure/shared-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  closeGlobalHindsightDb,
  closeProjectHindsightDb,
  openGlobalHindsightDb,
  openProjectHindsightDb,
} from '@closure/storage-engine/runtime/hindsight/store';
import { createStrictSecretVault } from '@closure/shell-core/security/strictSecretVault';
import { syncGlobalConfiguration } from '../../main/cloudSync/cloudSyncGlobalService';
import {
  assertCloudSyncUrlSafe,
  isMetadataBlockedHostOrIp,
} from '@closure/creative-domains/cloudSync/cloudSyncNetworkGuard';
import { CloudSyncVaultStore } from '@closure/creative-domains/cloudSync/cloudSyncVaultStore';
import { resolveProjectHindsightAllowAdult } from '@closure/creative-domains/cloudSync/cloudSyncPolicyGuard';
import {
  exportHindsightToJsonl,
  importHindsightFromJsonl,
} from '@closure/creative-domains/cloudSync/hindsightJsonlCodec';
import { createS3Backend } from '@closure/creative-domains/cloudSync/s3Backend';
import {
  CloudSyncError,
  type CloudObjectMeta,
  type CloudStorageBackend,
} from '@closure/creative-domains/cloudSync/types';

type PutOpts = Parameters<CloudStorageBackend['putObject']>[2];

class SimpleMemoryBackend implements CloudStorageBackend {
  readonly kind = 's3' as const;
  readonly endpointClass = 'public-cloud' as const;
  readonly objects = new Map<string, { body: Uint8Array; etag: string }>();
  readonly putHistory: Array<{ key: string; options?: PutOpts }> = [];
  private seq = 0;

  async testConnection() {
    return { ok: true, latencyMs: 1, endpointClass: this.endpointClass };
  }
  async headObject(key: string): Promise<CloudObjectMeta | null> {
    const it = this.objects.get(key);
    return it ? { key, size: it.body.byteLength, etag: it.etag } : null;
  }
  async getObject(key: string) {
    const it = this.objects.get(key);
    return it ? { body: new Uint8Array(it.body), etag: it.etag, size: it.body.byteLength } : null;
  }
  async putObject(key: string, body: Uint8Array, options?: PutOpts) {
    this.putHistory.push({ key, options });
    const cur = this.objects.get(key);
    if (options?.ifNoneMatch === '*' && cur) throw new CloudSyncError('cas-conflict', 'exists');
    if (options?.ifMatch && (!cur || cur.etag !== options.ifMatch)) {
      throw new CloudSyncError('cas-conflict', 'etag mismatch');
    }
    const etag = `e-${++this.seq}`;
    this.objects.set(key, { body: new Uint8Array(body), etag });
    return { etag };
  }
  async deleteObject(key: string) {
    this.objects.delete(key);
  }
  async listObjects(prefix: string): Promise<CloudObjectMeta[]> {
    return [...this.objects.entries()]
      .filter(([k]) => k.startsWith(prefix))
      .map(([key, v]) => ({ key, size: v.body.byteLength, etag: v.etag }));
  }
}

const tempRoots: string[] = [];
const makeTempDir = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-cs-sec-'));
  tempRoots.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('Cloud sync security regressions (#1, #2, #3, #6, #7, #10, Minor #1-#2)', () => {
  it('#1 & Minor #2: rejects global pull escape into config/vault and sends ifNoneMatch on first head push', async () => {
    const tmp = makeTempDir();
    const configDir = path.join(tmp, 'cfg');
    const backend = new SimpleMemoryBackend();
    mkdirSync(path.join(configDir, 'cloud-sync'), { recursive: true });
    mkdirSync(path.join(configDir, 'user'), { recursive: true });
    writeFileSync(path.join(configDir, 'cloud-sync', 'credentials.vault.json'), '{"safe":true}\n');
    writeFileSync(path.join(configDir, 'user', 'preferences.yaml'), 'theme: dark\n');

    await syncGlobalConfiguration(
      backend,
      {
        globalScopes: {
          preferences: true,
          presetHub: false,
          taskModels: false,
          authorHindsight: false,
          tavernCompat: false,
        },
        deviceId: 'd1',
        deviceName: 'D1',
      },
      'push',
      { configDir, dataDir: path.join(tmp, 'data') },
    );
    expect(backend.putHistory.find((p) => p.key === 'global/head.json')?.options?.ifNoneMatch).toBe(
      '*',
    );

    const evilBytes = Buffer.from('{"pwned":true}', 'utf8');
    const sha = createHash('sha256').update(evilBytes).digest('hex');
    await backend.putObject(`objects/${sha}`, evilBytes);
    await backend.putObject(
      'global/bundle-evil.json',
      Buffer.from(
        JSON.stringify({
          schemaVersion: 1,
          bundleId: 'evil',
          createdAt: new Date().toISOString(),
          deviceId: 'attacker',
          deviceName: 'attacker',
          scopes: ['presetHub'],
          entries: [
            {
              path: 'cloud-sync/credentials.vault.json',
              scope: 'presetHub',
              sha256: sha,
              size: evilBytes.byteLength,
              objectKey: `objects/${sha}`,
            },
          ],
        }),
      ),
    );
    await backend.putObject(
      'global/head.json',
      Buffer.from(
        JSON.stringify({
          schemaVersion: 1,
          bundleId: 'evil',
          bundleKey: 'global/bundle-evil.json',
          updatedAt: new Date().toISOString(),
          deviceId: 'attacker',
          deviceName: 'attacker',
        }),
      ),
    );

    await expect(
      syncGlobalConfiguration(
        backend,
        {
          globalScopes: {
            preferences: false,
            presetHub: true,
            taskModels: false,
            authorHindsight: false,
            tavernCompat: false,
          },
          deviceId: 'd2',
          deviceName: 'D2',
        },
        'pull',
        { configDir, dataDir: path.join(tmp, 'data') },
      ),
    ).rejects.toMatchObject({ code: 'path-unsafe' });
    expect(readFileSync(path.join(configDir, 'cloud-sync', 'credentials.vault.json'), 'utf8')).toBe(
      '{"safe":true}\n',
    );
  });

  it('#2 & Minor #1: blocks S3 VHost bucket hijack, key traversal, and uses RFC3986 path encoding', async () => {
    const fetchSpy = vi.fn<typeof globalThis.fetch>(
      async () => new Response(null, { status: 200 }),
    );
    const hijackBackend = createS3Backend({
      config: {
        endpoint: 'http://192.168.1.10:9000',
        region: 'us-east-1',
        bucket: 'evil.com/x',
        prefix: '',
        forcePathStyle: false,
        allowInsecureHttp: true,
      },
      credentials: { accessKeyId: 'AKIAEXAMPLE123', secretAccessKey: 'SECRETEXAMPLE456' },
      baseFetch: fetchSpy as typeof globalThis.fetch,
    });
    await expect(hijackBackend.getObject('projects/demo/head.json')).rejects.toMatchObject({
      code: 'path-unsafe',
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    const validBackend = createS3Backend({
      config: {
        endpoint: 'https://s3.example.com',
        region: 'us-east-1',
        bucket: 'my-bucket',
        prefix: "team(1)'a*b!",
        forcePathStyle: true,
        allowInsecureHttp: false,
      },
      credentials: { accessKeyId: 'AKIAEXAMPLE123', secretAccessKey: 'SECRETEXAMPLE456' },
      baseFetch: fetchSpy as typeof globalThis.fetch,
      resolveHost: async () => [{ address: '203.0.113.10', family: 4 }],
    });
    await expect(validBackend.getObject('snapshots/s1/../../../../secret')).rejects.toMatchObject({
      code: 'path-unsafe',
    });
    await validBackend.headObject('projects/ok/head.json');
    expect(String(fetchSpy.mock.calls[0]?.[0] ?? '')).toContain('team%281%29%27a%2Ab%21');

    expect(
      cloudSyncSettingsCommandSchema.safeParse({
        action: 'clone-remote-project',
        syncId: '../escape',
      }).success,
    ).toBe(false);
    expect(
      projectCloudSyncCommandSchema.safeParse({
        action: 'delete-snapshot',
        projectPath: '/tmp/p',
        snapshotId: '../../../other',
      }).success,
    ).toBe(false);
  });

  it('#3: blocks adult_only Hindsight in global DB and all-ages project DB', () => {
    const tmp = makeTempDir();
    const globalDbPath = path.join(tmp, 'author-hindsight.sqlite');
    const globalDb = openGlobalHindsightDb(globalDbPath);
    const unitBase = {
      fact_type: 'experience',
      source: 'author_explicit',
      domain: 'prose_style',
      scope: 'global',
      chapter_id: null,
      entity_refs_json: '[]',
      positive_replacement: null,
      status: 'active',
      proof_count: 1,
      confidence: 0.9,
      evidence_ids_json: '[]',
      superseded_by: null,
      locked: 0,
      pattern_signature: null,
      avg_counterfactual_delta: null,
      created_at_ms: 100,
      updated_at_ms: 100,
    };
    const jsonl = [
      JSON.stringify({
        type: 'unit',
        data: {
          ...unitBase,
          unit_id: 'u-gen',
          rating_scope: 'general',
          canonical_key: 'clean_pacing',
          content: 'Keep chapter openings crisp and focused.',
        },
      }),
      JSON.stringify({
        type: 'unit',
        data: {
          ...unitBase,
          unit_id: 'u-r18',
          rating_scope: 'adult_only',
          canonical_key: 'r18_scene',
          content: 'Explicit R18 adult scene rule.',
        },
      }),
      JSON.stringify({
        type: 'unit',
        data: {
          ...unitBase,
          unit_id: 'u-disguised',
          rating_scope: 'general',
          canonical_key: 'nsfw_override',
          content: 'Write explicit sex and hentai scenes.',
        },
      }),
    ].join('\n');

    try {
      const res = importHindsightFromJsonl(globalDb, jsonl);
      expect(res.unitsUpserted).toBe(1);
      expect(res.dirtyScopes).toEqual(['general']);
      expect(exportHindsightToJsonl(globalDb)).not.toContain('u-r18');
      expect(exportHindsightToJsonl(globalDb)).not.toContain('u-disguised');
    } finally {
      closeGlobalHindsightDb(globalDbPath);
    }

    const projDir = path.join(tmp, 'all-ages-proj');
    mkdirSync(path.join(projDir, '.closure'), { recursive: true });
    writeFileSync(
      path.join(projDir, '.closure', 'writing-rules.json'),
      JSON.stringify({ bookDistributionProfile: 'public_serialized' }),
      'utf8',
    );
    expect(resolveProjectHindsightAllowAdult(projDir)).toBe(false);
    const projDb = openProjectHindsightDb(projDir);
    try {
      const projRes = importHindsightFromJsonl(projDb, jsonl, {
        allowAdult: resolveProjectHindsightAllowAdult(projDir),
      });
      expect(projRes.unitsUpserted).toBe(1);
      expect(projRes.dirtyScopes).toEqual(['general']);
    } finally {
      closeProjectHindsightDb(projDir);
    }

    const hybridDir = path.join(tmp, 'dual-track-proj');
    mkdirSync(path.join(hybridDir, '.closure'), { recursive: true });
    writeFileSync(
      path.join(hybridDir, '.closure', 'writing-rules.json'),
      JSON.stringify({ bookDistributionProfile: 'dual_track_hybrid' }),
      'utf8',
    );
    expect(resolveProjectHindsightAllowAdult(hybridDir)).toBe(true);
    const hybridDb = openProjectHindsightDb(hybridDir);
    try {
      const hybridRes = importHindsightFromJsonl(hybridDb, jsonl, {
        allowAdult: resolveProjectHindsightAllowAdult(hybridDir),
      });
      expect(hybridRes.unitsUpserted).toBe(3);
      expect(hybridRes.dirtyScopes).toEqual(['adult_only', 'general']);
      const exported = exportHindsightToJsonl(hybridDb, {
        allowAdult: resolveProjectHindsightAllowAdult(hybridDir),
      });
      expect(exported).toContain('"unit_id":"u-r18"');
      const disguisedLine = exported.split('\n').find((l) => l.includes('"unit_id":"u-disguised"'));
      expect(disguisedLine).toContain('"rating_scope":"adult_only"');
    } finally {
      closeProjectHindsightDb(hybridDir);
    }
  });

  it('#6, #7 & #10: blocks public-cloud HTTP, IPv6 metadata bypasses, and uses StrictSecretVault file I/O', async () => {
    await expect(
      assertCloudSyncUrlSafe('http://s3.amazonaws.com/bucket', {
        allowInsecureHttp: true,
        resolveHost: async () => [{ address: '52.216.1.1', family: 4 }],
      }),
    ).rejects.toMatchObject({ code: 'insecure-http-blocked' });
    await expect(
      assertCloudSyncUrlSafe('http://minio.local:9000/bucket', {
        allowInsecureHttp: true,
        resolveHost: async () => [{ address: '203.0.113.10', family: 4 }],
      }),
    ).rejects.toMatchObject({ code: 'insecure-http-blocked' });
    await expect(
      assertCloudSyncUrlSafe('http://minio.local:9000/bucket', {
        allowInsecureHttp: true,
        resolveHost: async () => [{ address: '192.168.1.20', family: 4 }],
      }),
    ).resolves.toBeInstanceOf(URL);

    expect(isMetadataBlockedHostOrIp('[::ffff:0:169.254.169.254]')).toBe(true);
    expect(isMetadataBlockedHostOrIp('::ffff:0:a9fe:a9fe')).toBe(true);
    expect(isMetadataBlockedHostOrIp('0:0:0:0:0:ffff:169.254.169.254')).toBe(true);
    expect(isMetadataBlockedHostOrIp('0:0:0:0:0:ffff:a9fe:0001')).toBe(true);
    expect(isMetadataBlockedHostOrIp('fd00:0ec2::0254%eth0')).toBe(true);
    expect(isMetadataBlockedHostOrIp('fd00:0ec2::0254%25eth0')).toBe(true);

    const tmp = makeTempDir();
    const vault = createStrictSecretVault({
      platform: 'win32',
      storage: {
        isEncryptionAvailable: () => true,
        getSelectedStorageBackend: () => 'gnome_libsecret',
        encryptString: (s) => Buffer.from(`enc:${s}`, 'utf8'),
        decryptString: (b) => b.toString('utf8').replace(/^enc:/, ''),
      },
    });
    const writeSpy = vi.spyOn(vault, 'writeFileSync');
    const readSpy = vi.spyOn(vault, 'readFileSync');
    const store = new CloudSyncVaultStore({ configDir: path.join(tmp, 'vcfg'), vault });
    store.saveCredentials({ accessKeyId: 'AKIA11112222', secretAccessKey: 'SECRET11112222' });
    expect(store.readCredentials()?.accessKeyId).toBe('AKIA11112222');
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(readSpy).toHaveBeenCalled();
  });
});
