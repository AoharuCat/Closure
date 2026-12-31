import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  CodeModeResourceError,
  configureCodeModeResources,
  resetCodeModeResourcesForTest,
  resolveCodeModePackageResources,
  resolveCodeModeWasmPath,
  resolveCodeModeWorkerUrl,
} from '@closure/pi-runtime-host/runtime/codeMode/resources';

const testRoot = path.resolve(
  process.env.CLOSURE_RESOURCE_TEST_ROOT ?? path.join(tmpdir(), 'closure-resource-paths'),
);
const fixtures: string[] = [];

function fixture(): string {
  mkdirSync(testRoot, { recursive: true });
  const root = mkdtempSync(path.join(testRoot, 'paths-'));
  fixtures.push(root);
  return root;
}

function write(file: string, value: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, value);
}

function supplier(modules: string, workerExport = './dist/runtime/worker.js') {
  const piRoot = path.join(modules, '@earendil-works', 'pi-codemode');
  const quickjsRoot = path.join(modules, 'quickjs-wasi');
  const workerUrl = path.resolve(piRoot, workerExport);
  const wasmPath = path.join(quickjsRoot, 'quickjs.wasm');
  write(
    path.join(piRoot, 'package.json'),
    JSON.stringify({
      // Mirror the admitted Pi 1.11.0 / QuickJS 3.10.0 resource lane.
      name: '@earendil-works/pi-codemode',
      version: '1.11.0',
      type: 'module',
      exports: { './worker': { source: './src/runtime/worker.ts', import: workerExport } },
    }),
  );
  write(workerUrl, '// Scripted fixture; never executed.');
  write(path.join(path.dirname(workerUrl), 'vm.js'), '');
  write(path.join(path.dirname(workerUrl), 'prelude-source.js'), '');
  write(path.join(path.dirname(workerUrl), 'protocol.js'), '');
  write(
    path.join(quickjsRoot, 'package.json'),
    JSON.stringify({
      name: 'quickjs-wasi',
      version: '3.10.0',
      type: 'module',
      exports: { '.': { default: './dist/index.js' }, './quickjs.wasm': './quickjs.wasm' },
    }),
  );
  write(path.join(quickjsRoot, 'dist', 'index.js'), '// Never executed.');
  write(wasmPath, 'Scripted path fixture; never compiled.');
  return { piRoot, quickjsRoot, workerUrl, wasmPath };
}

afterEach(() => {
  resetCodeModeResourcesForTest();
  for (const root of fixtures.splice(0)) {
    if (!root.startsWith(`${testRoot}${path.sep}`))
      throw new Error('Fixture cleanup escaped test root');
    rmSync(root, { recursive: true, force: true });
  }
});

describe('CodeMode resource injection', () => {
  it('selects the real admitted Pi 1.11.0 and QuickJS 3.10.0 installed resources', () => {
    const modules = path.resolve(import.meta.dirname, '../../node_modules');
    const piRoot = path.join(modules, '@earendil-works', 'pi-codemode');
    const quickjsRoot = path.join(modules, 'quickjs-wasi');
    const pi = JSON.parse(readFileSync(path.join(piRoot, 'package.json'), 'utf8'));
    const quickjs = JSON.parse(readFileSync(path.join(quickjsRoot, 'package.json'), 'utf8'));
    expect({ name: pi.name, version: pi.version, type: pi.type }).toEqual({
      name: '@earendil-works/pi-codemode',
      version: '1.11.0',
      type: 'module',
    });
    expect({ name: quickjs.name, version: quickjs.version, type: quickjs.type }).toEqual({
      name: 'quickjs-wasi',
      version: '3.10.0',
      type: 'module',
    });
    expect(resolveCodeModePackageResources(modules)).toEqual({
      workerUrl: path.resolve(piRoot, pi.exports['./worker'].import),
      wasmPath: path.resolve(quickjsRoot, quickjs.exports['./quickjs.wasm']),
    });
  });

  it('refuses the superseded Pi 1.3.0 supplier even with valid resource exports', () => {
    const modules = path.join(fixture(), 'node_modules');
    const { piRoot } = supplier(modules);
    const metadataPath = path.join(piRoot, 'package.json');
    const metadata = JSON.parse(readFileSync(metadataPath, 'utf8'));
    metadata.version = '1.3.0';
    write(metadataPath, JSON.stringify(metadata));
    expect(() => resolveCodeModePackageResources(modules)).toThrow('expected 1.11.0, ESM');
  });

  it('uses the complete unpacked ESM packages in packaged mode', () => {
    const root = fixture();
    const expected = supplier(path.join(root, 'resources', 'app.asar.unpacked', 'node_modules'));
    expect(
      configureCodeModeResources({
        isPackaged: true,
        resourcesPath: path.join(root, 'resources'),
        appPath: path.join(root, 'resources', 'app.asar'),
        mainDir: path.join(root, 'resources', 'app.asar', 'dist', 'main'),
      }),
    ).toEqual({ workerUrl: expected.workerUrl, wasmPath: expected.wasmPath });
    expect(resolveCodeModeWorkerUrl()).toBe(expected.workerUrl);
    expect(resolveCodeModeWasmPath()).toBe(expected.wasmPath);
  });

  it.each(['source', 'built'])(
    'supports the %s development main entry without import.meta heuristics',
    (mode) => {
      const root = fixture();
      const expected = supplier(path.join(root, 'node_modules'));
      const mainDir = mode === 'built' ? path.join(root, 'dist', 'main') : path.join(root, 'main');
      const selected = configureCodeModeResources({
        isPackaged: false,
        resourcesPath: path.join(root, 'unused'),
        appPath: mainDir,
        mainDir,
      });
      expect(selected).toEqual({ workerUrl: expected.workerUrl, wasmPath: expected.wasmPath });
    },
  );

  it('selects the declared import entry instead of guessing a deep filename', () => {
    const modules = path.join(fixture(), 'node_modules');
    const expected = supplier(modules, './runtime/selected.mjs');
    expect(resolveCodeModePackageResources(modules).workerUrl).toBe(expected.workerUrl);
  });

  it('refuses a require-only worker export', () => {
    const modules = path.join(fixture(), 'node_modules');
    const { piRoot } = supplier(modules);
    const metadataPath = path.join(piRoot, 'package.json');
    const metadata = JSON.parse(readFileSync(metadataPath, 'utf8'));
    metadata.exports['./worker'] = { require: './dist/runtime/worker.js' };
    write(metadataPath, JSON.stringify(metadata));
    expect(() => resolveCodeModePackageResources(modules)).toThrow(
      'unsupported worker import export',
    );
  });

  it('refuses unsupported supplier versions', () => {
    const modules = path.join(fixture(), 'node_modules');
    const { quickjsRoot } = supplier(modules);
    const metadataPath = path.join(quickjsRoot, 'package.json');
    const metadata = JSON.parse(readFileSync(metadataPath, 'utf8'));
    metadata.version = '9.0.0';
    write(metadataPath, JSON.stringify(metadata));
    expect(() => resolveCodeModePackageResources(modules)).toThrow('expected 3.10.0, ESM');
  });

  it.each(['vm.js', 'prelude-source.js', 'protocol.js'])(
    'diagnoses the missing worker sibling %s',
    (file) => {
      const modules = path.join(fixture(), 'node_modules');
      const { workerUrl } = supplier(modules);
      const missing = path.join(path.dirname(workerUrl), file);
      rmSync(missing);
      expect(() => resolveCodeModePackageResources(modules)).toThrow(missing);
    },
  );

  it('requires the QuickJS JavaScript runtime as well as its WASM file', () => {
    const modules = path.join(fixture(), 'node_modules');
    const { quickjsRoot } = supplier(modules);
    const missing = path.join(quickjsRoot, 'dist', 'index.js');
    rmSync(missing);
    expect(() => resolveCodeModePackageResources(modules)).toThrow(missing);
  });

  it('refuses a directory at the exported WASM path', () => {
    const modules = path.join(fixture(), 'node_modules');
    const { wasmPath } = supplier(modules);
    rmSync(wasmPath);
    mkdirSync(wasmPath);
    expect(() => resolveCodeModePackageResources(modules)).toThrow(wasmPath);
  });

  it('refuses an export escaping its package', () => {
    const modules = path.join(fixture(), 'node_modules');
    const { piRoot } = supplier(modules);
    const metadataPath = path.join(piRoot, 'package.json');
    const metadata = JSON.parse(readFileSync(metadataPath, 'utf8'));
    metadata.exports['./worker'].import = './../outside.js';
    write(metadataPath, JSON.stringify(metadata));
    expect(() => resolveCodeModePackageResources(modules)).toThrow(
      'worker import export leaves package',
    );
  });

  it('refuses malformed metadata with its exact locator', () => {
    const modules = path.join(fixture(), 'node_modules');
    const { piRoot } = supplier(modules);
    const metadataPath = path.join(piRoot, 'package.json');
    write(metadataPath, '{');
    expect(() => resolveCodeModePackageResources(modules)).toThrow(
      `invalid package metadata: ${metadataPath}`,
    );
  });

  it('keeps a packaged failure typed and cannot fall back to development packages', () => {
    const root = fixture();
    const development = supplier(path.join(root, 'node_modules'));
    configureCodeModeResources({
      isPackaged: false,
      resourcesPath: root,
      appPath: root,
      mainDir: root,
    });
    expect(resolveCodeModeWorkerUrl()).toBe(development.workerUrl);
    expect(() =>
      configureCodeModeResources({
        isPackaged: true,
        resourcesPath: path.join(root, 'missing-resources'),
        appPath: root,
        mainDir: root,
      }),
    ).toThrow(CodeModeResourceError);
    expect(() => resolveCodeModeWorkerUrl()).toThrow('app.asar.unpacked');
    expect(() => resolveCodeModeWasmPath()).toThrow('app.asar.unpacked');
  });
});
