import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  CodexManagedAuthService,
  type CodexManagedAuthTestPorts,
} from '@closure/pi-runtime-host/runtime/cliBridge/codex/managedAuth';
import type { StoredManagedAuth } from '@closure/pi-runtime-host/runtime/cliBridge/codex/managedAuthStore';
import {
  CodexDedicatedSourceStore,
  type SavedCodexConnection,
} from '@closure/pi-runtime-host/runtime/cliBridge/codex/dedicatedSource';
import type { ManagedAuthDocument } from '@closure/pi-runtime-host/runtime/cliBridge/codex/managedAuthDocument';

export const dedicatedDocument = (generation = 0): ManagedAuthDocument => ({
  auth_mode: 'chatgpt',
  OPENAI_API_KEY: null,
  tokens: {
    id_token: `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(
      JSON.stringify({
        'https://api.openai.com/auth': { chatgpt_user_id: 'synthetic-dedicated-user' },
      }),
    ).toString('base64url')}.never-valid`,
    account_id: 'synthetic-dedicated-account',
    access_token: `synthetic-dedicated-access-${generation}`,
    refresh_token: `synthetic-dedicated-refresh-${generation}`,
  },
});
export function dedicatedCodec() {
  const key = randomBytes(32);
  return {
    available: () => true,
    encrypt: (text: string) => {
      const iv = randomBytes(12),
        cipher = createCipheriv('aes-256-gcm', key, iv);
      return Buffer.concat([iv, cipher.update(text, 'utf8'), cipher.final(), cipher.getAuthTag()]);
    },
    decrypt: (bytes: Buffer) => {
      const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
      cipher.setAuthTag(bytes.subarray(-16));
      return Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]).toString(
        'utf8',
      );
    },
  };
}
// Controlled CAS/encryption and real synthetic files; NOT DACL/DPAPI proof.
export class DedicatedMemoryStore {
  records = new Map<string, StoredManagedAuth>();
  failNext = false;
  constructor(
    readonly root: string,
    readonly codec = dedicatedCodec(),
  ) {}
  async read(key: string) {
    return structuredClone(this.records.get(key));
  }
  async commit(
    key: string,
    value: StoredManagedAuth,
    previous?: StoredManagedAuth,
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    const found = this.records.get(key);
    if (
      previous
        ? found?.epoch !== previous.epoch ||
          found.generation !== previous.generation ||
          found.pending !== previous.pending
        : found !== undefined
    )
      throw new Error('CAS-refused');
    if (this.failNext) {
      this.failNext = false;
      throw new Error('synthetic-store-failure');
    }
    this.records.set(key, structuredClone(value));
    await writeFile(path.join(this.root, `${key}.bin`), this.codec.encrypt(JSON.stringify(value)), {
      mode: 0o600,
    });
  }
  async snapshot(key: string) {
    const value = await this.read(key);
    if (!value) return undefined;
    const file = path.join(this.root, `${key}.bin`);
    return { file, bytes: await readFile(file), value };
  }
}
export async function dedicatedFixture(ports: CodexManagedAuthTestPorts = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'codex-dedicated-synthetic-'));
  const seed = new DedicatedMemoryStore(root),
    current = new DedicatedMemoryStore(root);
  let selected: SavedCodexConnection = { providerId: 'owned-provider', selectionRevision: '1' },
    deleted = false,
    exchanges = 0,
    attaches = 0;
  const connections = {
    capture: async () => {
      if (deleted) throw new Error('codex-login-provider-deleted');
      return { ...selected };
    },
    assertCurrent: async (captured: SavedCodexConnection, signal: AbortSignal) => {
      signal.throwIfAborted();
      if (deleted) throw new Error('codex-login-provider-deleted');
      if (JSON.stringify(captured) !== JSON.stringify(selected))
        throw new Error('codex-login-stale-selection');
    },
    attach: async (captured: SavedCodexConnection, configRef: string, signal: AbortSignal) => {
      await connections.assertCurrent(captured, signal);
      attaches++;
      selected = {
        ...selected,
        configRef,
        selectionRevision: String(Number(selected.selectionRevision) + 1),
      };
    },
  };
  const manager = new CodexManagedAuthService(
    { directory: path.join(root, 'codex-managed-auth'), codec: seed.codec },
    {
      store: current,
      exchange: async () => {
        const doc = dedicatedDocument(++exchanges);
        return { access_token: doc.tokens.access_token, refresh_token: doc.tokens.refresh_token };
      },
      ...ports,
    },
  );
  const options = {
    directory: path.join(root, 'codex-dedicated-auth'),
    codec: seed.codec,
    managedAuth: manager,
    connections,
  };
  const sources = new CodexDedicatedSourceStore(options, { store: seed });
  return {
    root,
    seed,
    current,
    manager,
    options,
    sources,
    selected: () => selected,
    exchanges: () => exchanges,
    attaches: () => attaches,
    replaceSelection: () => {
      selected = { ...selected, selectionRevision: String(Number(selected.selectionRevision) + 1) };
    },
    removeProvider: () => {
      deleted = true;
    },
    enroll: async () =>
      sources.enroll(
        await connections.capture(),
        Buffer.from(JSON.stringify(dedicatedDocument())),
        '0.163.0-alpha.10.2',
        new AbortController().signal,
      ),
  };
}
export async function dedicatedRefresh(
  endpoint: string,
  token = dedicatedDocument().tokens.refresh_token,
) {
  return fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: 'app_EMoamEEZ73f0CkXaXp7hrann',
      grant_type: 'refresh_token',
      refresh_token: token,
    }),
  });
}
