import { mkdtempSync, mkdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelConfig } from '@closure/shared-contracts';

const { handle, showOpenDialog } = vi.hoisted(() => ({ handle: vi.fn(), showOpenDialog: vi.fn() }));
vi.mock('electron', () => ({
  ipcMain: { handle },
  dialog: { showOpenDialog },
  app: { getPath: () => process.env.TEMP },
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (text: string) => Buffer.from(`synthetic:${text}`),
    decryptString: (bytes: Buffer) => bytes.toString().slice(10),
  },
}));
vi.mock('@closure/storage-engine/db', () => ({
  getDb: vi.fn(),
  closeDb: vi.fn(),
  isDbOpen: () => false,
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn() }),
}));

import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import { captureRerankAssignmentFromDisk } from '@closure/shell-core/config/modelSidecarConfigs';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { registerConfigIpc } from '../main/ipc/configIpc';
import { resolveRerankModel } from '../main/ipc/modelGatewayIpc';

let directory: string;
const remoteRef = { keyId: 'remote-key', modelId: 'remote-reranker' };
const remote: ModelConfig = {
  keys: [
    {
      id: remoteRef.keyId,
      name: 'Synthetic remote',
      protocol: 'openai-compatible',
      baseUrl: 'https://synthetic.invalid/v1',
      apiKey: 'synthetic-key',
      models: [{ id: remoteRef.modelId, alias: 'Remote', capability: 'rerank', enabled: true }],
    },
  ],
};
function makeMainFrameEvent() {
  const mainFrame = { isDestroyed: () => false };
  return { sender: { id: 1, mainFrame, isDestroyed: () => false }, senderFrame: mainFrame };
}
function handler(channel: string) {
  const fn = handle.mock.calls.find(([name]) => name === channel)![1];
  return (ev?: unknown, ...rest: unknown[]) => {
    const normalized =
      ev && typeof ev === 'object' && 'senderFrame' in (ev as Record<string, unknown>)
        ? ev
        : makeMainFrameEvent();
    return fn(normalized, ...rest);
  };
}
beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'closure-rerank-seam-'));
  _setModelConfigDirForTest(directory);
  handle.mockReset();
  showOpenDialog.mockReset();
  registerConfigIpc();
});
afterEach(() => {
  _setModelConfigDirForTest(null);
  if (!directory.startsWith(path.resolve(tmpdir()) + path.sep))
    throw new Error('fixture-cleanup-outside-sandbox');
  rmSync(directory, { recursive: true, force: true });
});

describe('Main rerank assignment sidecar', () => {
  it('roundtrips local backend and retained remote ref through actual save/read/redaction', async () => {
    await handler('config:save-model')(
      {},
      { keys: [], rerankBackend: 'local', rerankModel: remoteRef },
    );
    expect(readModelConfigFromDisk()).toMatchObject({
      rerankBackend: 'local',
      rerankModel: remoteRef,
    });
    const view = await handler('config:load-model')();
    expect(view).toMatchObject({ rerankBackend: 'local', rerankModel: remoteRef });
    await handler('config:save-model')({}, { ...view, keys: [] });
    expect(captureRerankAssignmentFromDisk()).toEqual({ backend: 'local', modelRef: remoteRef });
    expect(readFileSync(path.join(directory, 'rerank-model.yaml'), 'utf8')).toContain(
      'backend: local',
    );
  });

  it('allows local without a remote ref and keeps old absent-backend remote auto selection', async () => {
    expect(captureRerankAssignmentFromDisk()).toEqual({ backend: 'remote' });
    expect(resolveRerankModel(remote)?.modelId).toBe(remoteRef.modelId);
    await handler('config:save-model')({}, { keys: [], rerankBackend: 'local' });
    expect(captureRerankAssignmentFromDisk()).toEqual({ backend: 'local' });
    expect(() => resolveRerankModel({ ...remote, rerankBackend: 'local' })).toThrow(
      'selected-local-needs-local-resolver',
    );
    expect(() => resolveRerankModel()).toThrow('selected-local-needs-local-resolver');
  });

  it.each(['backend: invalid\n', '', 'backend: local\nkeyId: incomplete\n'])(
    'refuses malformed assignment %j instead of auto remote',
    (text) => {
      writeFileSync(path.join(directory, 'rerank-model.yaml'), text);
      expect(() => captureRerankAssignmentFromDisk()).toThrow('rerank-assignment-invalid');
      expect(() => readModelConfigFromDisk()).toThrow('rerank-assignment-invalid');
      expect(() => resolveRerankModel()).toThrow('rerank-assignment-invalid');
    },
  );

  it('propagates unreadable assignment and captures synchronously before an await using only the role sidecar', async () => {
    mkdirSync(path.join(directory, 'rerank-model.yaml'));
    expect(() => captureRerankAssignmentFromDisk()).toThrow('rerank-assignment-unreadable');
    rmdirSync(path.join(directory, 'rerank-model.yaml'));
    await handler('config:save-model')(
      {},
      { keys: [], rerankBackend: 'local', rerankModel: remoteRef },
    );
    mkdirSync(path.join(directory, 'keys'), { recursive: true });
    writeFileSync(path.join(directory, 'keys/broken.yaml'), 'google: malformed-unrelated-key');
    const captured = captureRerankAssignmentFromDisk();
    expect(Object.isFrozen(captured)).toBe(true);
    expect(Object.isFrozen(captured.modelRef)).toBe(true);
    await Promise.resolve();
    writeFileSync(path.join(directory, 'rerank-model.yaml'), 'backend: remote\n');
    expect(captured).toEqual({ backend: 'local', modelRef: remoteRef });
    expect(captureRerankAssignmentFromDisk()).toEqual({ backend: 'remote' });
  });
});

describe('selected Google ADC picker Main boundary', () => {
  it('validates explicit selection before picker and forwards it to the real encrypted importer', async () => {
    const pick = handler('config:select-google-credential');
    await expect(pick({}, {})).rejects.toThrow();
    expect(showOpenDialog).not.toHaveBeenCalled();
    const file = path.join(directory, 'synthetic-adc.json');
    writeFileSync(
      file,
      JSON.stringify({
        type: 'authorized_user',
        client_id: 'synthetic-client',
        client_secret: 'synthetic-secret',
        refresh_token: 'synthetic-refresh',
      }),
    );
    showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [file] });
    const selection = {
      identity: 'explicit unverified label',
      project: 'selected-project',
      location: 'global',
    };
    const view = await pick({}, selection);
    expect(view).toMatchObject({
      ...selection,
      sourceType: 'authorized_user',
      principal: 'unknown',
      quotaProject: 'unknown',
      billingProject: 'unknown',
    });
    expect(view).not.toHaveProperty('expiresAt');
    expect(view).not.toHaveProperty('refresh_token');
  });
});
