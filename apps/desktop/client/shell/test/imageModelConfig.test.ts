import path from 'node:path';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  modelConfigSchema,
  modelConfigSaveSchema,
  parseFlatYaml,
  stringifyFlatYaml,
  type ModelConfig,
} from '@closure/shared-contracts';

const h = vi.hoisted(() => ({ handlers: new Map<string, (...args: any[]) => any>() }));
vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: any) => h.handlers.set(name, fn) },
  app: { getPath: () => process.env.APPDATA, isPackaged: false },
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (value: string) => Buffer.from(`v10${value}`),
    decryptString: (value: Buffer) => value.toString().slice(3),
  },
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn() {}, info() {}, error() {} }),
}));
import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { registerConfigIpc } from '../main/ipc/configIpc';

let root: string;
const credential = 'controlled-image-only-credential';
const config = (): ModelConfig => ({
  keys: [
    {
      id: 'novelai',
      name: 'Selected image format',
      protocol: 'openai-compatible',
      baseUrl: 'https://image-fixture.invalid',
      apiKey: credential,
      models: [
        {
          id: 'nai-diffusion-4-5-full',
          alias: 'Controlled image model',
          capability: 'image',
          enabled: true,
          imageApi: 'novelai',
        },
      ],
    },
  ],
});
beforeEach(() => {
  root = mkdtempSync(
    path.join(
      process.env.IMAGE_HOST_TEST_ROOT || require('node:os').tmpdir(),
      'image-model-config-',
    ),
  );
  _setModelConfigDirForTest(root);
  h.handlers.clear();
  registerConfigIpc();
});
afterEach(() => {
  _setModelConfigDirForTest(null);
});

function makeMainFrameEvent() {
  const mainFrame = { isDestroyed: () => false };
  return { sender: { id: 1, mainFrame, isDestroyed: () => false }, senderFrame: mainFrame };
}

it('roundtrips the explicit image format through actual config save and disk read while retaining existing credential redaction and absence', async () => {
  const save = h.handlers.get('config:save-model')!,
    load = h.handlers.get('config:load-model')!;
  const ev = makeMainFrameEvent();
  await save(ev, config());
  const file = path.join(root, 'keys/novelai.yaml');
  expect(parseFlatYaml(readFileSync(file, 'utf8'))['models.0.imageApi']).toBe('novelai');
  expect(readFileSync(file, 'utf8')).not.toContain(credential);
  expect(readModelConfigFromDisk().keys[0].models[0].imageApi).toBe('novelai');
  const publicView = await load(ev);
  expect(JSON.stringify(publicView)).not.toContain(credential);
  await save(ev, publicView);
  expect(readModelConfigFromDisk().keys[0].apiKey).toBe(credential);
  delete publicView.keys[0].models[0].imageApi;
  await save(ev, publicView);
  expect(parseFlatYaml(readFileSync(file, 'utf8'))).not.toHaveProperty('models.0.imageApi');
  expect(readModelConfigFromDisk().keys[0].models[0]).not.toHaveProperty('imageApi');
});

it('rejects image format on other protocols or capabilities and refuses an unknown persisted format without routing it as OpenAI images', async () => {
  for (const schema of [modelConfigSchema, modelConfigSaveSchema]) {
    const text = config();
    text.keys[0].models[0].capability = 'text';
    expect(schema.safeParse(text).success).toBe(false);
    const cli = config();
    cli.keys[0].protocol = 'codex-cli';
    delete cli.keys[0].baseUrl;
    delete cli.keys[0].apiKey;
    expect(schema.safeParse(cli).success).toBe(false);
  }
  await h.handlers.get('config:save-model')!(makeMainFrameEvent(), config());
  const file = path.join(root, 'keys/novelai.yaml'),
    raw = parseFlatYaml(readFileSync(file, 'utf8'));
  raw['models.0.imageApi'] = 'unknown-image-format';
  writeFileSync(file, stringifyFlatYaml(raw));
  expect(() => readModelConfigFromDisk()).toThrow('invalid explicit image API format');
});
