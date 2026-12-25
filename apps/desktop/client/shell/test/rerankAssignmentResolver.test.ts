import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
vi.mock('electron', () => ({
  app: { getPath: () => process.env.TEMP },
  ipcMain: { handle: vi.fn() },
  safeStorage: {
    getSelectedStorageBackend: () => 'gnome_libsecret',
  },
}));
vi.mock('@closure/storage-engine/db', () => ({ closeDb: vi.fn() }));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn() }),
}));
import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import { createRerankAssignmentResolver } from '../main/ipc/rerankAssignmentResolver';

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'closure-rerank-resolver-'));
  _setModelConfigDirForTest(directory);
});
afterEach(() => {
  _setModelConfigDirForTest(null);
  if (!directory.startsWith(path.resolve(tmpdir()) + path.sep))
    throw new Error('fixture-cleanup-outside-sandbox');
  rmSync(directory, { recursive: true, force: true });
});
const select = (backend: string) =>
  writeFileSync(path.join(directory, 'rerank-model.yaml'), `backend: ${backend}\n`);
class SelectedProvider {
  private readonly owner = 'same-service';
  constructor(readonly selectionRevision: string) {}
  assertOwner() {
    return this.owner;
  }
}
const identity = () => ({
  projectId: 'project',
  requestId: 'request',
  logicalQueryId: 'logical-query',
  priority: 'foreground' as const,
  signal: new AbortController().signal,
});

it('absent or remote assignment returns null without reading the service provider', () => {
  const getter = vi.fn<() => SelectedProvider | undefined>();
  const resolver = createRerankAssignmentResolver(getter);
  expect(resolver(identity())).toBeNull();
  select('remote');
  expect(resolver(identity())).toBeNull();
  expect(getter).not.toHaveBeenCalled();
});
it('captures local assignment and exact same service provider/revision synchronously before an await', async () => {
  select('local');
  const original = new SelectedProvider('actual-provider-revision');
  let provider = original;
  const getter = vi.fn(() => provider);
  const resolver = createRerankAssignmentResolver(getter);
  const request = identity();
  const captured = resolver(request);
  expect(captured?.provider).toBe(original);
  expect(captured?.provider.assertOwner()).toBe('same-service');
  expect(captured?.context).toEqual({ ...request, selectionRevision: original.selectionRevision });
  expect(captured?.context.signal).toBe(request.signal);
  expect(getter).toHaveBeenCalledOnce();
  await Promise.resolve();
  provider = new SelectedProvider('replacement');
  select('remote');
  expect(captured?.provider).toBe(original);
  expect(captured?.context.selectionRevision).toBe('actual-provider-revision');
  expect(resolver(request)).toBeNull();
  expect(getter).toHaveBeenCalledOnce();
});
it('selected local unavailable throws and cannot return null/remote', () => {
  select('local');
  const getter = vi.fn(() => undefined);
  expect(() => createRerankAssignmentResolver(getter)(identity())).toThrow(
    'selected-local-reranker-unavailable',
  );
  expect(getter).toHaveBeenCalledOnce();
});
it('malformed assignment fails before provider read; actual provider revision overrides any extra caller property', () => {
  const provider = new SelectedProvider('owned-revision');
  const getter = vi.fn(() => provider);
  const resolver = createRerankAssignmentResolver(getter);
  select('invalid');
  expect(() => resolver(identity())).toThrow('rerank-assignment-invalid');
  expect(getter).not.toHaveBeenCalled();
  select('local');
  expect(
    resolver({ ...identity(), selectionRevision: 'caller-forgery' })?.context.selectionRevision,
  ).toBe('owned-revision');
});
