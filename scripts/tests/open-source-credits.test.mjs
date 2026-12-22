// Regression: stale pnpm store nodes, build dependencies and multi-version
// transitives must not become an invented flat list of runtime MIT projects.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  rmSync,
  utimesSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import {
  areCreditsOutputsFresh,
  buildInventory,
  collectOptionalOnlyPackageIds,
  declaredLicense,
  generate,
  isCommittedOutputCrossPlatformFresh,
  isCrossPlatformInventoryEquivalent,
  matchesElectronHtmlDigest,
  parseElectronCredits,
  publishGeneratedFiles,
  readAdditionalProjects,
  readElectronChromiumLicenseHtml,
  readNotices,
  sourceUrl,
} from '../generate-open-source-credits.mjs';
import selectOriginalLicenses from '../../apps/desktop/client/shell/build/beforePackOriginalLicenses.mjs';
import afterPackSlim from '../../apps/desktop/client/shell/build/afterPackSlim.mjs';

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    assert.ok(path.resolve(root).startsWith(`${path.resolve(os.tmpdir())}${path.sep}`));
    rmSync(root, { recursive: true, force: true });
  }
});

function fixture() {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), 'closure-credits-'));
  roots.push(rootDir);
  const lock = { importers: {}, snapshots: {} };
  function write(relative, text) {
    const file = path.join(rootDir, relative);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  function importer(relative, manifest) {
    write(path.join(relative, 'package.json'), JSON.stringify(manifest));
    lock.importers[relative] = {};
    return path.join(rootDir, relative);
  }
  function install(
    name,
    version,
    metadata = {},
    notices = { LICENSE: 'license text\r\n' },
    suffix = '',
  ) {
    const relative = `node_modules/.pnpm/${name.replace('/', '+')}@${version}${suffix}/node_modules/${name}`;
    write(
      `${relative}/package.json`,
      JSON.stringify({ name, version, license: 'MIT', ...metadata }),
    );
    for (const [file, text] of Object.entries(notices)) write(`${relative}/${file}`, text);
    return path.join(rootDir, relative);
  }
  function link(parent, name, target, isImporter = false) {
    let modules = path.join(parent, 'node_modules');
    if (!isImporter) {
      modules = parent;
      while (path.basename(modules) !== 'node_modules') modules = path.dirname(modules);
    }
    const destination = path.join(modules, name);
    mkdirSync(path.dirname(destination), { recursive: true });
    symlinkSync(target, destination, process.platform === 'win32' ? 'junction' : 'dir');
  }
  function seed(relative, group, name, version, target) {
    lock.importers[relative][group] ??= {};
    lock.importers[relative][group][name] = { specifier: version, version };
    link(path.join(rootDir, relative), name, target, true);
  }
  return { rootDir, lock, write, importer, install, link, seed };
}

test('resolved graph excludes stale store and package development edges, preserves versions and scope overlap', () => {
  const f = fixture();
  f.importer('.', { name: 'closure', devDependencies: { tool: '1.0.0' } });
  f.importer('apps/desktop/client/shell', {
    name: 'shell',
    dependencies: { app: '1.0.0', '@orison/shared-contracts': 'workspace:*' },
  });
  f.importer('packages/shared-contracts', { name: '@orison/shared-contracts' });
  const app = f.install('app', '1.0.0', { devDependencies: { stale: '7.0.0' } });
  const tool = f.install('tool', '1.0.0');
  const first = f.install('shared', '1.0.0');
  const second = f.install('shared', '2.0.0');
  f.install('stale', '7.0.0');
  f.seed('apps/desktop/client/shell', 'dependencies', 'app', '1.0.0', app);
  f.seed('.', 'devDependencies', 'tool', '1.0.0', tool);
  f.lock.snapshots = {
    'app@1.0.0': { dependencies: { shared: '1.0.0' } },
    'tool@1.0.0': { dependencies: { app: '1.0.0', shared: '2.0.0' } },
    'shared@1.0.0': {},
    'shared@2.0.0': {},
    'stale@7.0.0': {},
  };
  f.link(app, 'shared', first);
  f.link(tool, 'app', app);
  f.link(tool, 'shared', second);
  const { inventory } = buildInventory({ ...f, includeElectron: false });
  assert.deepEqual(
    inventory.packages.map((item) => [item.id, item.scope]),
    [
      ['app@1.0.0', 'runtime'],
      ['shared@1.0.0', 'runtime'],
      ['shared@2.0.0', 'development'],
      ['tool@1.0.0', 'development'],
    ],
  );
  assert.deepEqual(inventory.metadata.alsoDevelopmentPackageIds, ['app@1.0.0', 'shared@1.0.0']);
  assert.equal(inventory.packages[0].notices[0].text, 'license text\r\n');
});

test('current manifest dependency missing from repo lock uses installed resolution and reports drift', () => {
  const f = fixture();
  f.importer('apps/desktop/client/ui', { dependencies: { added: '^2.0.0' } });
  const added = f.install('added', '2.1.0', { license: null }, {});
  f.link(path.join(f.rootDir, 'apps/desktop/client/ui'), 'added', added, true);
  const installedLock = {
    importers: {
      'apps/desktop/client/ui': {
        devDependencies: { added: { specifier: '^2.0.0', version: '2.1.0' } },
      },
    },
    snapshots: { 'added@2.1.0': {} },
  };
  const { inventory } = buildInventory({ ...f, installedLock, includeElectron: false });
  assert.equal(inventory.packages[0].scope, 'runtime');
  assert.equal(inventory.packages[0].license, 'UNKNOWN');
  assert.deepEqual(inventory.packages[0].notices, []);
  for (const code of [
    'manifest-installed-lock-fallback',
    'manifest-lock-drift',
    'installed-lock-snapshot-fallback',
    'license-not-declared',
    'notice-file-not-found',
  ]) {
    assert.ok(
      inventory.metadata.diagnostics.some((item) => item.code === code),
      code,
    );
  }
});

test('optional missing packages are recorded, required missing packages fail without a guessed entry', () => {
  const f = fixture();
  f.importer('apps/desktop/client/ui', { optionalDependencies: { platform: '1.0.0' } });
  f.lock.importers['apps/desktop/client/ui'].optionalDependencies = {
    platform: { specifier: '1.0.0', version: '1.0.0' },
  };
  f.lock.snapshots['platform@1.0.0'] = {};
  const { inventory } = buildInventory({ ...f, includeElectron: false });
  assert.deepEqual(inventory.packages, []);
  assert.equal(inventory.metadata.diagnostics[0].code, 'optional-not-installed');
  f.write(
    'apps/desktop/client/ui/package.json',
    JSON.stringify({ dependencies: { platform: '1.0.0' } }),
  );
  assert.throws(
    () => buildInventory({ ...f, includeElectron: false }),
    /Required package is not installed/,
  );
});

test('aliases and peer snapshots retain package identity, cycles terminate, wrong installed versions fail', () => {
  const f = fixture();
  f.importer('apps/desktop/client/ui', { dependencies: { alias: 'npm:real@1.0.0' } });
  const real = f.install('real', '1.0.0');
  f.seed('apps/desktop/client/ui', 'dependencies', 'alias', 'npm:real@1.0.0', real);
  f.lock.snapshots['real@1.0.0'] = { dependencies: { real: '1.0.0' } };
  assert.deepEqual(
    buildInventory({ ...f, includeElectron: false }).inventory.packages.map((item) => item.id),
    ['real@1.0.0'],
  );
  f.lock.importers['apps/desktop/client/ui'].dependencies.alias.version = 'real@1.0.0';
  assert.deepEqual(
    buildInventory({ ...f, includeElectron: false }).inventory.packages.map((item) => item.id),
    ['real@1.0.0'],
  );
  f.lock.importers['apps/desktop/client/ui'].dependencies.alias.version = 'npm:real@2.0.0';
  assert.throws(
    () => buildInventory({ ...f, includeElectron: false }),
    /Installed version mismatch/,
  );
  f.lock.importers['apps/desktop/client/ui'].dependencies.alias.version = '2.0.0(peer@1.0.0)';
  assert.throws(
    () => buildInventory({ ...f, includeElectron: false }),
    /Installed version mismatch/,
  );
});

test('Electron runtime is credited while its npm downloader dependencies remain development tools', () => {
  const f = fixture();
  f.importer('apps/desktop/client/shell', { devDependencies: { electron: '37.10.3' } });
  const electron = f.install('electron', '37.10.3');
  const downloader = f.install('downloader', '1.0.0');
  f.seed('apps/desktop/client/shell', 'devDependencies', 'electron', '37.10.3', electron);
  f.link(electron, 'downloader', downloader);
  f.lock.snapshots = {
    'electron@37.10.3': { dependencies: { downloader: '1.0.0' } },
    'downloader@1.0.0': {},
  };
  const { inventory } = buildInventory({ ...f, includeElectron: false });
  assert.equal(inventory.packages.find((item) => item.name === 'electron').scope, 'runtime');
  assert.equal(inventory.packages.find((item) => item.name === 'downloader').scope, 'development');
});

test('all nested license directories and notices are retained; neighboring package contents are excluded', () => {
  const f = fixture();
  const packageDir = f.install(
    'embedded',
    '1.0.0',
    {},
    {
      LICENSE: 'root license',
      'wasm/LICENSE_ENGINE': 'wasm license',
      'fonts/LICENSE_Font': 'font license',
      'licenses/third-party.txt': 'extra attribution',
      '.LICENSE': 'hidden license',
      'COPYING.md': 'copying',
      'node_modules/unrelated/LICENSE': 'must not leak',
      'README.md': 'not a notice',
    },
  );
  assert.deepEqual(
    readNotices(packageDir).map((item) => item.title),
    [
      '.LICENSE',
      'COPYING.md',
      'LICENSE',
      'fonts/LICENSE_Font',
      'licenses/third-party.txt',
      'wasm/LICENSE_ENGINE',
    ],
  );
});

test('prefixed NodeJS and Rust third-party notices remain verbatim in the inventory', () => {
  const f = fixture();
  const originals = {
    'NODEJS_THIRD_PARTY_LICENSES.md':
      '[fixture](https://example.org/fixture) - MIT\r\n原始归属\r\n',
    'RUST_THIRD_PARTY_LICENSES.html':
      '<html>\r\n<pre>Fixture &amp; copyright © 2026</pre>\r\n</html>\r\n',
  };
  f.importer('apps/desktop/client/shell', { dependencies: { sdk: '1.0.0' } });
  const sdk = f.install(
    'sdk',
    '1.0.0',
    {},
    {
      ...originals,
      'NODEJS_THIRD_PARTY_LICENSES.node': Buffer.from([0xff, 0xfe]),
      'node_modules/unrelated/NODEJS_THIRD_PARTY_LICENSES.md': 'must not leak',
      'dist/LICENSES.chromium.html': 'separate Electron lazy bundle',
    },
  );
  const neighbor = f.install(
    'neighbor',
    '1.0.0',
    {},
    { 'RUST_THIRD_PARTY_LICENSES.html': 'must not follow link' },
  );
  symlinkSync(
    neighbor,
    path.join(sdk, 'linked-notices'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  f.seed('apps/desktop/client/shell', 'dependencies', 'sdk', '1.0.0', sdk);
  f.lock.snapshots['sdk@1.0.0'] = {};
  const { inventory } = buildInventory({ ...f, includeElectron: false });
  assert.deepEqual(
    inventory.packages[0].notices,
    Object.entries(originals).map(([title, text]) => ({ title, text })),
  );
});

test('Electron projects have unknown component version/SPDX and preserve decoded license text in a lazy bundle', () => {
  const html =
    '<div class="product"><span class="title">A &amp; B</span>' +
    '<span class="homepage"><a href="https://example.org/?x=1&amp;y=2">homepage</a></span>' +
    '<div class="license"><pre>Use &lt;source&gt;\nCopyright &#xA9; 2026\n</pre></div></div>' +
    '<div class="product"><span class="title">Same</span><div class="license"><pre>Terms</pre></div></div>';
  const { packages, noticesById } = parseElectronCredits(html, '37.10.3');
  assert.equal(packages.length, 2);
  assert.equal(packages[0].name, 'A & B');
  assert.equal(packages[0].sourceUrl, 'https://example.org/?x=1&y=2');
  assert.equal(packages[0].version, '');
  assert.equal(packages[0].license, 'UNKNOWN');
  assert.equal(packages[0].noticeBundle, 'electron');
  assert.deepEqual(packages[0].notices, []);
  assert.equal(noticesById[packages[0].id][0].text, 'Use <source>\nCopyright © 2026\n');
  assert.throws(
    () => parseElectronCredits('<div class="product"><span class="title">Bad</span>', '1'),
    /Unrecognized/,
  );
  assert.throws(() => parseElectronCredits('<html></html>', '1'), /no projects/);
});

test('only declared licensing and safe metadata URLs are presented', () => {
  assert.equal(declaredLicense({ license: { type: 'MIT' } }), 'MIT');
  assert.equal(
    declaredLicense({ licenses: [{ type: 'MIT' }, { type: 'Apache-2.0' }] }),
    'MIT OR Apache-2.0',
  );
  assert.equal(declaredLicense({ license: 'SEE LICENSE IN COPYING' }), 'SEE LICENSE IN COPYING');
  assert.equal(declaredLicense({}), 'UNKNOWN');
  assert.equal(
    sourceUrl({ repository: { url: 'git+https://github.com/project/lib.git' } }),
    'https://github.com/project/lib',
  );
  assert.equal(sourceUrl({ homepage: 'javascript:alert(1)' }), null);
  assert.equal(
    sourceUrl({ repository: 'file:secret', homepage: 'https://example.org/' }),
    'https://example.org/',
  );
});

test('output is deterministic across dependency input order and additional vendored licenses remain verbatim', () => {
  const f = fixture();
  f.importer('apps/desktop/client/ui', { dependencies: { beta: '1.0.0', alpha: '1.0.0' } });
  for (const name of ['alpha', 'beta']) {
    const packageDir = f.install(name, '1.0.0');
    f.seed('apps/desktop/client/ui', 'dependencies', name, '1.0.0', packageDir);
    f.lock.snapshots[`${name}@1.0.0`] = {};
  }
  f.write('LICENSES/vendor.txt', 'Vendor original\r\n');
  const extraProjects = [
    {
      id: 'vendored/vendor',
      name: 'Vendor',
      license: 'MIT',
      sourceUrl: null,
      noticeFiles: ['LICENSES/vendor.txt'],
    },
  ];
  const first = buildInventory({ ...f, includeElectron: false, extraProjects }).inventory;
  f.lock.snapshots = Object.fromEntries(Object.entries(f.lock.snapshots).reverse());
  const second = buildInventory({ ...f, includeElectron: false, extraProjects }).inventory;
  assert.deepEqual(first, second);
  assert.equal(
    first.packages.find((item) => item.name === 'Vendor').notices[0].text,
    'Vendor original\r\n',
  );
});

test('freshness check rejects missing or edited output without writing; publication leaves no temporary files', () => {
  const f = fixture();
  const outputs = new Map([
    ['data/primary.json', Buffer.from('primary')],
    ['data/notices.json', Buffer.from('notices')],
  ]);
  assert.throws(() => publishGeneratedFiles(f.rootDir, outputs, true), /stale/);
  publishGeneratedFiles(f.rootDir, outputs);
  assert.doesNotThrow(() => publishGeneratedFiles(f.rootDir, outputs, true));
  f.write('data/notices.json', 'edited');
  assert.throws(() => publishGeneratedFiles(f.rootDir, outputs, true), /stale/);
  assert.equal(readFileSync(path.join(f.rootDir, 'data/notices.json'), 'utf8'), 'edited');
  publishGeneratedFiles(f.rootDir, outputs);
  assert.equal(readFileSync(path.join(f.rootDir, 'data/notices.json'), 'utf8'), 'notices');
  assert.deepEqual(readdirSync(path.join(f.rootDir, 'data')).sort(), [
    'notices.json',
    'primary.json',
  ]);
});

test('staging failure keeps every previous generated file untouched', () => {
  const f = fixture();
  f.write('data/primary.json', 'old primary');
  f.write('blocked', 'not a directory');
  const outputs = new Map([
    ['data/primary.json', Buffer.from('new primary')],
    ['blocked/notices.json', Buffer.from('new notices')],
  ]);
  assert.throws(() => publishGeneratedFiles(f.rootDir, outputs), /Could not publish/);
  assert.equal(readFileSync(path.join(f.rootDir, 'data/primary.json'), 'utf8'), 'old primary');
  assert.deepEqual(readdirSync(path.join(f.rootDir, 'data')), ['primary.json']);
});

test('vendored source manifest is required rather than silently dropping projects after source publication', () => {
  const f = fixture();
  assert.throws(() => readAdditionalProjects(f.rootDir), /ENOENT/);
  f.write(
    'LICENSES/open-source-extra-projects.json',
    JSON.stringify({ schemaVersion: 1, projects: [] }),
  );
  assert.throws(() => readAdditionalProjects(f.rootDir), /nonempty projects/);
  f.write(
    'LICENSES/open-source-extra-projects.json',
    JSON.stringify({ schemaVersion: 1, projects: [{ id: 'test' }] }),
  );
  assert.deepEqual(readAdditionalProjects(f.rootDir), [{ id: 'test' }]);
});

test('all credits outputs, declared vendored inputs and raw font notice imports exist and are not gitignored', () => {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const required = new Set([
    'LICENSES/open-source-extra-projects.json',
    'LICENSES/OPEN-SOURCE-CREDITS.md',
    'LICENSES/electron/LICENSES.chromium.html',
    'apps/desktop/client/ui/src/shared/data/openSourceCredits.json',
    'apps/desktop/client/ui/src/shared/data/openSourceElectronCredits.json',
  ]);
  for (const project of readAdditionalProjects(rootDir)) {
    for (const file of [...project.noticeFiles, ...project.evidenceFiles]) required.add(file);
    assert.ok(
      !/misaka/i.test(project.id),
      'research-only Misaka must not be credited as an adopted project',
    );
  }
  const context = { packager: { config: { extraResources: [] } } };
  selectOriginalLicenses(context);
  for (const resource of context.packager.config.extraResources) {
    required.add(path.relative(rootDir, resource.from).split(path.sep).join('/'));
  }
  const fontComponent = path.join(
    rootDir,
    'apps/desktop/client/ui/src/shared/components/settings/FontLicenseNotices.tsx',
  );
  const fontImports = [
    ...readFileSync(fontComponent, 'utf8').matchAll(/from ['"]([^'"]+LICENSES[^'"]+)\?raw['"]/g),
  ];
  assert.ok(fontImports.length > 0, 'font notice imports must actually be found');
  for (const [, relative] of fontImports) {
    required.add(
      path
        .relative(rootDir, path.resolve(path.dirname(fontComponent), relative))
        .split(path.sep)
        .join('/'),
    );
  }
  const requiredList = [...required];
  for (const file of requiredList) {
    assert.doesNotThrow(
      () => readFileSync(path.join(rootDir, file)),
      `missing build input/output: ${file}`,
    );
  }
  const checkIgnore = spawnSync(
    'git',
    ['-c', 'core.quotepath=false', 'check-ignore', '--no-index', '-z', '--stdin'],
    {
      cwd: rootDir,
      input: `${requiredList.join('\0')}\0`,
      encoding: 'utf8',
    },
  );
  assert.equal(checkIgnore.error, undefined, `git check-ignore failed: ${checkIgnore.error}`);
  assert.ok(
    checkIgnore.status === 0 || checkIgnore.status === 1,
    `git check-ignore exited unexpectedly (${checkIgnore.status}): ${checkIgnore.stderr}`,
  );
  const ignored = checkIgnore.status === 0 ? checkIgnore.stdout.split('\0').filter(Boolean) : [];
  assert.deepEqual(
    ignored,
    [],
    `required credits/license files are gitignored: ${ignored.join(', ')}`,
  );
});

test('embedded projects require a reachable runtime package and bind to its current artifacts', () => {
  const f = fixture();
  f.importer('apps/desktop/client/shell', { dependencies: { host: '3.6.2' } });
  const host = f.install('host', '3.6.2');
  f.write(`${path.relative(f.rootDir, host)}/engine.wasm`, 'current WASM fixture');
  f.seed('apps/desktop/client/shell', 'dependencies', 'host', '3.6.2', host);
  f.lock.snapshots['host@3.6.2'] = {};
  f.write('LICENSES/engine.txt', 'Pinned original engine copyright\r\n');
  const project = {
    id: 'embedded/engine',
    name: 'Engine',
    license: 'MIT',
    sourceUrl: 'https://example.org/engine',
    noticeFiles: ['LICENSES/engine.txt'],
    bundle: { packageId: 'host@3.6.2', files: ['engine.wasm'] },
  };
  const { inventory } = buildInventory({ ...f, includeElectron: false, extraProjects: [project] });
  const engine = inventory.packages.find((item) => item.id === project.id);
  assert.equal(engine.scope, 'runtime');
  assert.equal(engine.version, '');
  assert.equal(engine.notices[0].text, 'Pinned original engine copyright\r\n');
  const evidence = inventory.metadata.additionalProjectSources[0].bundledEvidence[0];
  assert.equal(evidence.packageId, 'host@3.6.2');
  assert.equal(evidence.file, 'engine.wasm');
  assert.equal(evidence.sha256, createHash('sha256').update('current WASM fixture').digest('hex'));
  assert.throws(
    () =>
      buildInventory({
        ...f,
        includeElectron: false,
        extraProjects: [{ ...project, bundle: { ...project.bundle, packageId: 'host@4.0.0' } }],
      }),
    /no reachable runtime host/,
  );
  assert.throws(
    () =>
      buildInventory({
        ...f,
        includeElectron: false,
        extraProjects: [{ ...project, bundle: { ...project.bundle, files: ['missing.so'] } }],
      }),
    /ENOENT/,
  );
  f.write(
    'apps/desktop/client/shell/package.json',
    JSON.stringify({ devDependencies: { host: '3.6.2' } }),
  );
  assert.throws(
    () => buildInventory({ ...f, includeElectron: false, extraProjects: [project] }),
    /no reachable runtime host/,
  );
});

test('supplemental upstream notices fill existing package records without inventing historical package dependencies', () => {
  const f = fixture();
  f.importer('apps/desktop/client/shell', { dependencies: { sdk: '1.0.0' } });
  const sdk = f.install('sdk', '1.0.0', { repository: 'https://example.org/sdk' }, {});
  f.seed('apps/desktop/client/shell', 'dependencies', 'sdk', '1.0.0', sdk);
  f.lock.snapshots['sdk@1.0.0'] = {};
  f.write('LICENSES/historical-core-filename.txt', 'Exact monorepo MIT notice\r\n');
  const project = {
    id: 'original-notices/sdk',
    packageIds: ['sdk@1.0.0'],
    license: 'MIT',
    expectedSourceUrl: 'https://example.org/sdk',
    noticeFiles: ['LICENSES/historical-core-filename.txt'],
  };
  const { inventory } = buildInventory({ ...f, includeElectron: false, extraProjects: [project] });
  assert.deepEqual(
    inventory.packages.map((item) => item.id),
    ['sdk@1.0.0'],
  );
  assert.equal(inventory.packages[0].notices[0].text, 'Exact monorepo MIT notice\r\n');
  assert.ok(!inventory.metadata.diagnostics.some((item) => item.code === 'notice-file-not-found'));
  assert.throws(
    () =>
      buildInventory({
        ...f,
        includeElectron: false,
        extraProjects: [{ ...project, expectedSourceUrl: 'https://example.org/unrelated' }],
      }),
    /does not match/,
  );
});

test('approved original license catalog detects changed or ambiguous saved license files', () => {
  const f = fixture();
  const text = 'Original upstream copyright\r\n';
  f.write('LICENSES/native.txt', text);
  const entry = { file: 'native.txt', sha256: createHash('sha256').update(text).digest('hex') };
  f.write('LICENSES/catalog.json', JSON.stringify({ version: 1, entries: [entry] }));
  const project = {
    id: 'embedded/native',
    noticeFiles: ['LICENSES/native.txt'],
    originalCatalog: 'LICENSES/catalog.json',
  };
  f.write(
    'LICENSES/open-source-extra-projects.json',
    JSON.stringify({ schemaVersion: 1, projects: [project] }),
  );
  assert.deepEqual(readAdditionalProjects(f.rootDir), [project]);
  f.write('LICENSES/native.txt', 'Changed copyright\r\n');
  assert.throws(() => readAdditionalProjects(f.rootDir), /differs from the approved original/);
  f.write('LICENSES/native.txt', text);
  f.write('LICENSES/catalog.json', JSON.stringify({ version: 1, entries: [entry, entry] }));
  assert.throws(() => readAdditionalProjects(f.rootDir), /differs from the approved original/);
});

test('private installed packages follow their own declared node_modules edges, not root hoists', () => {
  const f = fixture();
  f.importer('apps/desktop/client/shell', { dependencies: { '@scope/vendor': '1.4.0' } });
  const vendor = path.join(f.rootDir, 'pi-vendor/installed/@scope__vendor@1.4.0');
  f.write(
    'pi-vendor/installed/@scope__vendor@1.4.0/package.json',
    JSON.stringify({
      name: '@scope/vendor',
      version: '1.4.0',
      license: 'MIT',
      dependencies: { child: '2.0.0' },
    }),
  );
  f.write('pi-vendor/installed/@scope__vendor@1.4.0/LICENSE', 'Vendor original license\r\n');
  const child = f.install('child', '2.0.0');
  const stale = f.install('child', '1.0.0');
  f.seed('apps/desktop/client/shell', 'dependencies', '@scope/vendor', '1.4.0', vendor);
  f.link(vendor, 'child', child, true);
  f.link(f.rootDir, 'child', stale, true);
  f.lock.snapshots = {
    '@scope/vendor@1.4.0': { dependencies: { child: '2.0.0' } },
    'child@2.0.0': {},
  };
  const { inventory } = buildInventory({ ...f, includeElectron: false });
  assert.deepEqual(
    inventory.packages.map((item) => item.id),
    ['@scope/vendor@1.4.0', 'child@2.0.0'],
  );
  assert.equal(inventory.packages[0].notices[0].text, 'Vendor original license\r\n');
});

test('missing private child routes reject an unrelated matching root hoist', () => {
  const f = fixture();
  f.importer('apps/desktop/client/shell', { dependencies: { vendor: '1.4.0' } });
  const vendor = path.join(f.rootDir, 'pi-vendor/installed/vendor@1.4.0');
  f.write(
    'pi-vendor/installed/vendor@1.4.0/package.json',
    JSON.stringify({
      name: 'vendor',
      version: '1.4.0',
      license: 'MIT',
      dependencies: { child: '2.0.0' },
    }),
  );
  f.write('pi-vendor/installed/vendor@1.4.0/LICENSE', 'Vendor original license');
  const unrelated = f.install('child', '2.0.0');
  f.seed('apps/desktop/client/shell', 'dependencies', 'vendor', '1.4.0', vendor);
  f.link(f.rootDir, 'child', unrelated, true);
  f.lock.snapshots = { 'vendor@1.4.0': { dependencies: { child: '2.0.0' } }, 'child@2.0.0': {} };
  assert.throws(
    () => buildInventory({ ...f, includeElectron: false }),
    /Required package is not installed: child@2\.0\.0/,
  );
  assert.throws(
    () => buildInventory({ ...f, hoisted: true, includeElectron: false }),
    /Required package is not installed: child@2\.0\.0/,
  );
});

test('package-local edges take precedence over pnpm context siblings', () => {
  const f = fixture();
  f.importer('apps/desktop/client/shell', { dependencies: { vendor: '1.4.0' } });
  const vendor = f.install('vendor', '1.4.0');
  const child = f.install('child', '2.0.0');
  const stale = f.install('child', '1.0.0');
  f.seed('apps/desktop/client/shell', 'dependencies', 'vendor', '1.4.0', vendor);
  f.link(vendor, 'child', child, true);
  f.link(vendor, 'child', stale);
  f.lock.snapshots = { 'vendor@1.4.0': { dependencies: { child: '2.0.0' } }, 'child@2.0.0': {} };
  assert.deepEqual(
    buildInventory({ ...f, includeElectron: false }).inventory.packages.map((item) => item.id),
    ['child@2.0.0', 'vendor@1.4.0'],
  );
});

test('hoisted inventories resolve nested packages through their real Node ancestor path', () => {
  const f = fixture();
  f.importer('apps/desktop/client/ui', { dependencies: { parent: '1.0.0' } });
  f.write(
    'node_modules/parent/package.json',
    JSON.stringify({ name: 'parent', version: '1.0.0', license: 'MIT' }),
  );
  f.write(
    'node_modules/parent/node_modules/nested/package.json',
    JSON.stringify({ name: 'nested', version: '1.0.0', license: 'MIT' }),
  );
  f.write(
    'node_modules/shared/package.json',
    JSON.stringify({ name: 'shared', version: '2.0.0', license: 'MIT' }),
  );
  f.lock.importers['apps/desktop/client/ui'].dependencies = {
    parent: { specifier: '1.0.0', version: '1.0.0' },
  };
  f.lock.snapshots = {
    'parent@1.0.0': { dependencies: { nested: '1.0.0' } },
    'nested@1.0.0': { dependencies: { shared: '2.0.0' } },
    'shared@2.0.0': {},
  };
  const inventory = buildInventory({
    ...f,
    rootDir: f.rootDir.replaceAll('\\', '/'),
    hoisted: true,
    includeElectron: false,
  }).inventory;
  assert.deepEqual(
    inventory.packages.map((item) => item.id),
    ['nested@1.0.0', 'parent@1.0.0', 'shared@2.0.0'],
  );
  f.lock.snapshots['nested@1.0.0'].dependencies.shared = '3.0.0';
  assert.throws(
    () => buildInventory({ ...f, hoisted: true, includeElectron: false }),
    /Installed version mismatch/,
  );
});

test('pnpm 12 shared virtual-store node_modules/.pnpm/node_modules edges resolve with version verification', () => {
  const f = fixture();
  f.importer('apps/desktop/client/ui', { devDependencies: { plugin: '7.1.1' } });
  const plugin = f.install('plugin', '7.1.1');
  const zod = f.install('zod', '4.6.7');
  f.seed('apps/desktop/client/ui', 'devDependencies', 'plugin', '7.1.1', plugin);
  const sharedDest = path.join(f.rootDir, 'node_modules/.pnpm/node_modules/zod');
  mkdirSync(path.dirname(sharedDest), { recursive: true });
  symlinkSync(zod, sharedDest, process.platform === 'win32' ? 'junction' : 'dir');
  f.lock.snapshots = { 'plugin@7.1.1': { dependencies: { zod: '4.6.7' } }, 'zod@4.6.7': {} };
  const { inventory } = buildInventory({ ...f, includeElectron: false });
  assert.deepEqual(
    inventory.packages.map((item) => [item.id, item.scope]),
    [
      ['plugin@7.1.1', 'development'],
      ['zod@4.6.7', 'development'],
    ],
  );
  f.lock.snapshots['plugin@7.1.1'].dependencies.zod = '3.23.0';
  assert.throws(
    () => buildInventory({ ...f, includeElectron: false }),
    /Installed version mismatch/,
  );
});

test('openSourceElectronCredits.json remains a lightweight main-IPC pointer instead of a 20 MB JS payload', () => {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const raw = readFileSync(
    path.join(rootDir, 'apps/desktop/client/ui/src/shared/data/openSourceElectronCredits.json'),
    'utf8',
  );
  assert.ok(
    Buffer.byteLength(raw, 'utf8') < 1024,
    `expected slim pointer (<1 KB), got ${Buffer.byteLength(raw, 'utf8')} bytes`,
  );
  const parsed = JSON.parse(raw);
  assert.equal(parsed.storage, 'main-ipc');
  assert.equal(parsed.ipcChannel, 'credits:read-electron-notice');
  assert.deepEqual(parsed.noticesById, {});
});

test('afterPackSlim prunes foreign-arch binaries, redundant canvas icudtl.dat and duplicate chromium license safely', async () => {
  const f = fixture();
  const appOutDir = path.join(f.rootDir, 'win-unpacked');
  const writeOut = (rel, text = 'fixture') => f.write(path.join('win-unpacked', rel), text);
  writeOut('LICENSES.chromium.html', '<div class="product"></div>');
  writeOut('resources/LICENSES/electron/LICENSES.chromium.html', '<div class="product"></div>');
  writeOut('resources/visual-kb/visual-dictionary.sqlite', 'SQLite format 3\0');
  writeOut(
    'resources/app.asar.unpacked/node_modules/onnxruntime-node/bin/napi-v3/win32/x64/onnxruntime.dll',
  );
  writeOut(
    'resources/app.asar.unpacked/node_modules/onnxruntime-node/bin/napi-v3/win32/arm64/onnxruntime.dll',
  );
  writeOut(
    'resources/app.asar.unpacked/node_modules/onnxruntime-node/bin/napi-v3/darwin/arm64/libonnxruntime.dylib',
  );
  writeOut(
    'resources/app.asar.unpacked/node_modules/onnxruntime-node/bin/napi-v3/linux/x64/libonnxruntime.so',
  );
  writeOut('resources/app.asar.unpacked/node_modules/better-sqlite3/prebuilds/win32-x64.node');
  writeOut('resources/app.asar.unpacked/node_modules/better-sqlite3/prebuilds/win32-arm64.node');
  writeOut('resources/app.asar.unpacked/node_modules/better-sqlite3/prebuilds/darwin-arm64.node');
  writeOut(
    'resources/app.asar.unpacked/node_modules/@napi-rs/canvas-win32-x64-msvc/skia.win32-x64-msvc.node',
  );
  writeOut('resources/app.asar.unpacked/node_modules/@napi-rs/canvas-win32-x64-msvc/icudtl.dat');
  writeOut(
    'resources/app.asar.unpacked/node_modules/@lancedb/lancedb-win32-x64-msvc/lancedb.win32-x64-msvc.node',
  );
  writeOut('resources/app.asar.unpacked/dist/main/lancedb.win32-x64-msvc.node');

  await afterPackSlim({ appOutDir, electronPlatformName: 'win32', arch: 1 });

  assert.equal(existsSync(path.join(appOutDir, 'LICENSES.chromium.html')), true);
  assert.equal(
    existsSync(path.join(appOutDir, 'resources/LICENSES/electron/LICENSES.chromium.html')),
    false,
  );
  assert.equal(
    existsSync(
      path.join(
        appOutDir,
        'resources/app.asar.unpacked/node_modules/onnxruntime-node/bin/napi-v3/win32/x64/onnxruntime.dll',
      ),
    ),
    true,
  );
  assert.equal(
    existsSync(
      path.join(
        appOutDir,
        'resources/app.asar.unpacked/node_modules/onnxruntime-node/bin/napi-v3/win32/arm64/onnxruntime.dll',
      ),
    ),
    false,
  );
  assert.equal(
    existsSync(
      path.join(
        appOutDir,
        'resources/app.asar.unpacked/node_modules/onnxruntime-node/bin/napi-v3/darwin',
      ),
    ),
    false,
  );
  assert.equal(
    existsSync(
      path.join(
        appOutDir,
        'resources/app.asar.unpacked/node_modules/onnxruntime-node/bin/napi-v3/linux',
      ),
    ),
    false,
  );
  assert.equal(
    existsSync(
      path.join(
        appOutDir,
        'resources/app.asar.unpacked/node_modules/better-sqlite3/prebuilds/win32-x64.node',
      ),
    ),
    true,
  );
  assert.equal(
    existsSync(
      path.join(
        appOutDir,
        'resources/app.asar.unpacked/node_modules/better-sqlite3/prebuilds/win32-arm64.node',
      ),
    ),
    false,
  );
  assert.equal(
    existsSync(
      path.join(
        appOutDir,
        'resources/app.asar.unpacked/node_modules/better-sqlite3/prebuilds/darwin-arm64.node',
      ),
    ),
    false,
  );
  assert.equal(
    existsSync(
      path.join(
        appOutDir,
        'resources/app.asar.unpacked/node_modules/@napi-rs/canvas-win32-x64-msvc/skia.win32-x64-msvc.node',
      ),
    ),
    true,
  );
  assert.equal(
    existsSync(
      path.join(
        appOutDir,
        'resources/app.asar.unpacked/node_modules/@napi-rs/canvas-win32-x64-msvc/icudtl.dat',
      ),
    ),
    false,
  );
  assert.equal(
    existsSync(path.join(appOutDir, 'resources/app.asar.unpacked/node_modules/@lancedb')),
    false,
  );
  assert.equal(
    existsSync(
      path.join(appOutDir, 'resources/app.asar.unpacked/dist/main/lancedb.win32-x64-msvc.node'),
    ),
    false,
  );
});

test('afterPackSlim prunes foreign platforms on Linux x64 and arm64 while preserving Linux .so/.node native modules', async () => {
  for (const [archId, archName, otherArch] of [
    [1, 'x64', 'arm64'],
    [3, 'arm64', 'x64'],
  ]) {
    const f = fixture();
    const appOutDir = path.join(f.rootDir, `linux-${archName}-unpacked`);
    const writeOut = (rel, text = 'fixture') =>
      f.write(path.join(`linux-${archName}-unpacked`, rel), text);

    writeOut('LICENSES.chromium.html', '<div class="product"></div>');
    writeOut('resources/LICENSES/electron/LICENSES.chromium.html', '<div class="product"></div>');
    writeOut('resources/visual-kb/visual-dictionary.sqlite', 'SQLite format 3\0');

    // sqlite-vec loadable extensions
    writeOut(
      `resources/app.asar.unpacked/node_modules/@photostructure/sqlite-vec/dist/linux-${archName}/vec0.so`,
    );
    writeOut(
      `resources/app.asar.unpacked/node_modules/@photostructure/sqlite-vec/dist/linux-${archName}-musl/vec0.so`,
    );
    writeOut(
      `resources/app.asar.unpacked/node_modules/@photostructure/sqlite-vec/dist/linux-${otherArch}/vec0.so`,
    );
    writeOut(
      `resources/app.asar.unpacked/node_modules/@photostructure/sqlite-vec/dist/linux-${otherArch}-musl/vec0.so`,
    );
    writeOut(
      'resources/app.asar.unpacked/node_modules/@photostructure/sqlite-vec/dist/win32-x64/vec0.dll',
    );
    writeOut(
      'resources/app.asar.unpacked/node_modules/@photostructure/sqlite-vec/dist/darwin-arm64/vec0.dylib',
    );

    // @node-rs/jieba wrapper + platform bindings
    writeOut('resources/app.asar.unpacked/node_modules/@node-rs/jieba/index.js');
    writeOut(
      `resources/app.asar.unpacked/node_modules/@node-rs/jieba-linux-${archName}-gnu/jieba.linux-${archName}-gnu.node`,
    );
    writeOut(
      `resources/app.asar.unpacked/node_modules/@node-rs/jieba-linux-${archName}-musl/jieba.linux-${archName}-musl.node`,
    );
    writeOut(
      `resources/app.asar.unpacked/node_modules/@node-rs/jieba-linux-${otherArch}-gnu/jieba.linux-${otherArch}-gnu.node`,
    );
    writeOut(
      'resources/app.asar.unpacked/node_modules/@node-rs/jieba-win32-x64-msvc/jieba.win32-x64-msvc.node',
    );
    writeOut(
      'resources/app.asar.unpacked/node_modules/@node-rs/jieba-darwin-arm64/jieba.darwin-arm64.node',
    );

    // better-sqlite3 prebuilds
    writeOut(
      `resources/app.asar.unpacked/node_modules/better-sqlite3/prebuilds/linux-${archName}.node`,
    );
    writeOut(
      `resources/app.asar.unpacked/node_modules/better-sqlite3/prebuilds/linuxmusl-${archName}.node`,
    );
    writeOut(
      `resources/app.asar.unpacked/node_modules/better-sqlite3/prebuilds/linux-${otherArch}.node`,
    );
    writeOut('resources/app.asar.unpacked/node_modules/better-sqlite3/prebuilds/win32-x64.node');
    writeOut('resources/app.asar.unpacked/node_modules/better-sqlite3/prebuilds/darwin-arm64.node');

    // @napi-rs/canvas + icudtl.dat
    writeOut(
      `resources/app.asar.unpacked/node_modules/@napi-rs/canvas-linux-${archName}-gnu/skia.node`,
    );
    writeOut(
      `resources/app.asar.unpacked/node_modules/@napi-rs/canvas-linux-${archName}-gnu/icudtl.dat`,
    );
    writeOut(
      `resources/app.asar.unpacked/node_modules/@napi-rs/canvas-linux-${otherArch}-gnu/skia.node`,
    );
    writeOut('resources/app.asar.unpacked/node_modules/@napi-rs/canvas-win32-x64-msvc/skia.node');

    // local-embedding runtime onnxruntime-node & @img/sharp-*
    writeOut(
      `resources/local-embedding/runtime/node_modules/onnxruntime-node/bin/napi-v3/linux/${archName}/libonnxruntime.so.1.21.0`,
    );
    writeOut(
      `resources/local-embedding/runtime/node_modules/onnxruntime-node/bin/napi-v3/linux/${archName}/onnxruntime_binding.node`,
    );
    writeOut(
      `resources/local-embedding/runtime/node_modules/onnxruntime-node/bin/napi-v3/linux/${otherArch}/libonnxruntime.so`,
    );
    writeOut(
      'resources/local-embedding/runtime/node_modules/onnxruntime-node/bin/napi-v3/win32/x64/onnxruntime.dll',
    );
    writeOut('resources/local-embedding/runtime/node_modules/@img/colour/index.js');
    writeOut(
      `resources/local-embedding/runtime/node_modules/@img/sharp-linux-${archName}/lib/sharp-linux-${archName}.node`,
    );
    writeOut(
      `resources/local-embedding/runtime/node_modules/@img/sharp-linuxmusl-${archName}/lib/sharp-linuxmusl-${archName}.node`,
    );
    writeOut(
      `resources/local-embedding/runtime/node_modules/@img/sharp-libvips-linux-${archName}/lib/libvips-cpp.so.8.17.3`,
    );
    writeOut(
      `resources/local-embedding/runtime/node_modules/@img/sharp-linux-${otherArch}/lib/sharp.node`,
    );
    writeOut(
      'resources/local-embedding/runtime/node_modules/@img/sharp-win32-x64/lib/sharp-win32-x64.node',
    );
    writeOut(
      'resources/local-embedding/runtime/node_modules/@img/sharp-libvips-darwin-arm64/lib/libvips.dylib',
    );

    await afterPackSlim({ appOutDir, electronPlatformName: 'linux', arch: archId });

    // Kept Linux target artifacts
    assert.equal(
      existsSync(
        path.join(
          appOutDir,
          `resources/app.asar.unpacked/node_modules/@photostructure/sqlite-vec/dist/linux-${archName}/vec0.so`,
        ),
      ),
      true,
    );
    assert.equal(
      existsSync(
        path.join(
          appOutDir,
          `resources/app.asar.unpacked/node_modules/@photostructure/sqlite-vec/dist/linux-${archName}-musl/vec0.so`,
        ),
      ),
      true,
    );
    assert.equal(
      existsSync(
        path.join(appOutDir, 'resources/app.asar.unpacked/node_modules/@node-rs/jieba/index.js'),
      ),
      true,
    );
    assert.equal(
      existsSync(
        path.join(
          appOutDir,
          `resources/app.asar.unpacked/node_modules/@node-rs/jieba-linux-${archName}-gnu/jieba.linux-${archName}-gnu.node`,
        ),
      ),
      true,
    );
    assert.equal(
      existsSync(
        path.join(
          appOutDir,
          `resources/app.asar.unpacked/node_modules/@node-rs/jieba-linux-${archName}-musl/jieba.linux-${archName}-musl.node`,
        ),
      ),
      true,
    );
    assert.equal(
      existsSync(
        path.join(
          appOutDir,
          `resources/app.asar.unpacked/node_modules/better-sqlite3/prebuilds/linux-${archName}.node`,
        ),
      ),
      true,
    );
    assert.equal(
      existsSync(
        path.join(
          appOutDir,
          `resources/app.asar.unpacked/node_modules/better-sqlite3/prebuilds/linuxmusl-${archName}.node`,
        ),
      ),
      true,
    );
    assert.equal(
      existsSync(
        path.join(
          appOutDir,
          `resources/app.asar.unpacked/node_modules/@napi-rs/canvas-linux-${archName}-gnu/skia.node`,
        ),
      ),
      true,
    );
    assert.equal(
      existsSync(
        path.join(
          appOutDir,
          `resources/local-embedding/runtime/node_modules/onnxruntime-node/bin/napi-v3/linux/${archName}/libonnxruntime.so.1.21.0`,
        ),
      ),
      true,
    );
    assert.equal(
      existsSync(
        path.join(
          appOutDir,
          `resources/local-embedding/runtime/node_modules/onnxruntime-node/bin/napi-v3/linux/${archName}/onnxruntime_binding.node`,
        ),
      ),
      true,
    );
    assert.equal(
      existsSync(
        path.join(appOutDir, 'resources/local-embedding/runtime/node_modules/@img/colour/index.js'),
      ),
      true,
    );
    assert.equal(
      existsSync(
        path.join(
          appOutDir,
          `resources/local-embedding/runtime/node_modules/@img/sharp-linux-${archName}/lib/sharp-linux-${archName}.node`,
        ),
      ),
      true,
    );
    assert.equal(
      existsSync(
        path.join(
          appOutDir,
          `resources/local-embedding/runtime/node_modules/@img/sharp-linuxmusl-${archName}/lib/sharp-linuxmusl-${archName}.node`,
        ),
      ),
      true,
    );
    assert.equal(
      existsSync(
        path.join(
          appOutDir,
          `resources/local-embedding/runtime/node_modules/@img/sharp-libvips-linux-${archName}/lib/libvips-cpp.so.8.17.3`,
        ),
      ),
      true,
    );

    // Stripped foreign platforms / architectures / redundant icudtl.dat
    assert.equal(
      existsSync(path.join(appOutDir, 'resources/LICENSES/electron/LICENSES.chromium.html')),
      false,
    );
    assert.equal(
      existsSync(
        path.join(
          appOutDir,
          `resources/app.asar.unpacked/node_modules/@photostructure/sqlite-vec/dist/linux-${otherArch}`,
        ),
      ),
      false,
    );
    assert.equal(
      existsSync(
        path.join(
          appOutDir,
          'resources/app.asar.unpacked/node_modules/@photostructure/sqlite-vec/dist/win32-x64',
        ),
      ),
      false,
    );
    assert.equal(
      existsSync(
        path.join(
          appOutDir,
          'resources/app.asar.unpacked/node_modules/@photostructure/sqlite-vec/dist/darwin-arm64',
        ),
      ),
      false,
    );
    assert.equal(
      existsSync(
        path.join(
          appOutDir,
          `resources/app.asar.unpacked/node_modules/@node-rs/jieba-linux-${otherArch}-gnu`,
        ),
      ),
      false,
    );
    assert.equal(
      existsSync(
        path.join(
          appOutDir,
          'resources/app.asar.unpacked/node_modules/@node-rs/jieba-win32-x64-msvc',
        ),
      ),
      false,
    );
    assert.equal(
      existsSync(
        path.join(
          appOutDir,
          'resources/app.asar.unpacked/node_modules/@node-rs/jieba-darwin-arm64',
        ),
      ),
      false,
    );
    assert.equal(
      existsSync(
        path.join(
          appOutDir,
          `resources/app.asar.unpacked/node_modules/better-sqlite3/prebuilds/linux-${otherArch}.node`,
        ),
      ),
      false,
    );
    assert.equal(
      existsSync(
        path.join(
          appOutDir,
          'resources/app.asar.unpacked/node_modules/better-sqlite3/prebuilds/win32-x64.node',
        ),
      ),
      false,
    );
    assert.equal(
      existsSync(
        path.join(
          appOutDir,
          `resources/app.asar.unpacked/node_modules/@napi-rs/canvas-linux-${archName}-gnu/icudtl.dat`,
        ),
      ),
      false,
    );
    assert.equal(
      existsSync(
        path.join(
          appOutDir,
          `resources/app.asar.unpacked/node_modules/@napi-rs/canvas-linux-${otherArch}-gnu`,
        ),
      ),
      false,
    );
    assert.equal(
      existsSync(
        path.join(
          appOutDir,
          'resources/app.asar.unpacked/node_modules/@napi-rs/canvas-win32-x64-msvc',
        ),
      ),
      false,
    );
    assert.equal(
      existsSync(
        path.join(
          appOutDir,
          `resources/local-embedding/runtime/node_modules/onnxruntime-node/bin/napi-v3/linux/${otherArch}`,
        ),
      ),
      false,
    );
    assert.equal(
      existsSync(
        path.join(
          appOutDir,
          'resources/local-embedding/runtime/node_modules/onnxruntime-node/bin/napi-v3/win32',
        ),
      ),
      false,
    );
    assert.equal(
      existsSync(
        path.join(
          appOutDir,
          `resources/local-embedding/runtime/node_modules/@img/sharp-linux-${otherArch}`,
        ),
      ),
      false,
    );
    assert.equal(
      existsSync(
        path.join(appOutDir, 'resources/local-embedding/runtime/node_modules/@img/sharp-win32-x64'),
      ),
      false,
    );
    assert.equal(
      existsSync(
        path.join(
          appOutDir,
          'resources/local-embedding/runtime/node_modules/@img/sharp-libvips-darwin-arm64',
        ),
      ),
      false,
    );
  }
});

test('afterPackSlim canvas arch boundary prevents arm from matching arm64', async () => {
  const f = fixture();
  const appOutDir = path.join(f.rootDir, 'linux-arm-unpacked');
  const writeOut = (rel, text = 'fixture') => f.write(path.join('linux-arm-unpacked', rel), text);
  writeOut('resources/visual-kb/visual-dictionary.sqlite', 'SQLite format 3\0');
  writeOut(
    'resources/app.asar.unpacked/node_modules/@napi-rs/canvas-linux-arm-gnueabihf/skia.node',
  );
  writeOut('resources/app.asar.unpacked/node_modules/@napi-rs/canvas-linux-arm64-gnu/skia.node');

  await afterPackSlim({ appOutDir, electronPlatformName: 'linux', arch: 'arm' });

  assert.equal(
    existsSync(
      path.join(
        appOutDir,
        'resources/app.asar.unpacked/node_modules/@napi-rs/canvas-linux-arm-gnueabihf/skia.node',
      ),
    ),
    true,
  );
  assert.equal(
    existsSync(
      path.join(
        appOutDir,
        'resources/app.asar.unpacked/node_modules/@napi-rs/canvas-linux-arm64-gnu',
      ),
    ),
    false,
  );
});

test('cross-platform credits equivalence accepts host platform optional/electron deltas while rejecting required or lockfile drift', () => {
  const f = fixture();
  f.importer('apps/desktop/client/shell', { dependencies: { core: '1.0.0' } });
  f.lock.importers['apps/desktop/client/shell'].dependencies = {
    core: { specifier: '1.0.0', version: '1.0.0' },
  };
  f.lock.snapshots = {
    'core@1.0.0': {
      dependencies: { shared: '1.0.0' },
      optionalDependencies: { 'native-win32-x64': '1.0.0', 'native-linux-x64': '1.0.0' },
    },
    'shared@1.0.0': {},
    'native-win32-x64@1.0.0': {},
    'native-linux-x64@1.0.0': {},
  };
  const optionalOnlyPackageIds = collectOptionalOnlyPackageIds(f.rootDir, f.lock);
  assert.deepEqual([...optionalOnlyPackageIds].sort(), [
    'native-linux-x64@1.0.0',
    'native-win32-x64@1.0.0',
  ]);

  const baseElectronMeta = {
    version: '45.4.1',
    originalFile: 'LICENSES/electron/LICENSES.chromium.html',
    noticeData: 'apps/desktop/client/ui/src/shared/data/openSourceElectronCredits.json',
    noticeStorage: 'main-ipc',
    ipcChannel: 'credits:read-electron-notice',
    componentVersionsAndSpdx: 'not supplied by Electron bundled notice file',
  };
  const winInventory = {
    schemaVersion: 1,
    packages: [
      {
        id: 'core@1.0.0',
        name: 'core',
        version: '1.0.0',
        license: 'MIT',
        sourceUrl: 'https://example.org/core',
        scope: 'runtime',
        notices: [{ title: 'LICENSE', text: 'MIT' }],
      },
      {
        id: 'electron-bundled/1',
        name: 'WinOnlyLib',
        version: '',
        license: 'UNKNOWN',
        sourceUrl: null,
        scope: 'runtime',
        notices: [],
        noticeBundle: 'electron',
      },
      {
        id: 'native-win32-x64@1.0.0',
        name: 'native-win32-x64',
        version: '1.0.0',
        license: 'MIT',
        sourceUrl: null,
        scope: 'runtime',
        notices: [],
      },
      {
        id: 'shared@1.0.0',
        name: 'shared',
        version: '1.0.0',
        license: 'MIT',
        sourceUrl: null,
        scope: 'runtime',
        notices: [],
      },
    ],
    metadata: {
      generator: 'scripts/generate-open-source-credits.mjs',
      graph:
        'workspace manifests + pnpm lock importers/snapshots + reachable installed package files',
      runtimeImporters: ['apps/desktop/client/shell'],
      alsoDevelopmentPackageIds: [],
      diagnostics: [
        {
          code: 'optional-not-installed',
          name: 'native-linux-x64',
          resolution: '1.0.0',
          scope: 'runtime',
        },
        { code: 'notice-file-not-found', packageId: 'native-win32-x64@1.0.0' },
      ],
      electron: { ...baseElectronMeta, projectCount: 1, sha256: 'win-html-sha' },
      workspaceManifestHashes: { 'apps/desktop/client/shell': 'hash-a' },
      additionalProjectSources: [],
      installedPlatform: { os: 'win32', architecture: 'x64' },
      lockfile: {
        file: 'pnpm-lock.yaml',
        sha256: 'lock-sha-1',
        installedFile: 'node_modules/.pnpm/lock.yaml',
        installedSha256: 'win-inst-sha',
        byteIdentical: false,
      },
    },
  };
  const linuxInventory = {
    ...structuredClone(winInventory),
    packages: [
      {
        id: 'core@1.0.0',
        name: 'core',
        version: '1.0.0',
        license: 'MIT',
        sourceUrl: 'https://example.org/core',
        scope: 'runtime',
        notices: [{ title: 'LICENSE', text: 'MIT' }],
      },
      {
        id: 'electron-bundled/1',
        name: 'WaylandLib',
        version: '',
        license: 'UNKNOWN',
        sourceUrl: null,
        scope: 'runtime',
        notices: [],
        noticeBundle: 'electron',
      },
      {
        id: 'electron-bundled/2',
        name: 'Fontconfig',
        version: '',
        license: 'UNKNOWN',
        sourceUrl: null,
        scope: 'runtime',
        notices: [],
        noticeBundle: 'electron',
      },
      {
        id: 'native-linux-x64@1.0.0',
        name: 'native-linux-x64',
        version: '1.0.0',
        license: 'MIT',
        sourceUrl: null,
        scope: 'runtime',
        notices: [],
      },
      {
        id: 'native-win32-x64@1.0.0',
        name: 'native-win32-x64',
        version: '1.0.0',
        license: 'MIT',
        sourceUrl: null,
        scope: 'runtime',
        notices: [],
      },
      {
        id: 'shared@1.0.0',
        name: 'shared',
        version: '1.0.0',
        license: 'MIT',
        sourceUrl: null,
        scope: 'runtime',
        notices: [],
      },
    ],
    metadata: {
      ...structuredClone(winInventory.metadata),
      diagnostics: [
        { code: 'notice-file-not-found', packageId: 'native-linux-x64@1.0.0' },
        { code: 'notice-file-not-found', packageId: 'native-win32-x64@1.0.0' },
      ],
      electron: { ...baseElectronMeta, projectCount: 2, sha256: 'linux-html-sha' },
      installedPlatform: { os: 'linux', architecture: 'x64' },
      lockfile: {
        file: 'pnpm-lock.yaml',
        sha256: 'lock-sha-1',
        installedFile: 'node_modules/.pnpm/lock.yaml',
        installedSha256: 'linux-inst-sha',
        byteIdentical: false,
      },
    },
  };

  assert.equal(
    isCrossPlatformInventoryEquivalent(winInventory, linuxInventory, { optionalOnlyPackageIds }),
    true,
  );

  // Changing pnpm-lock.yaml sha256 must fail
  const staleLock = structuredClone(linuxInventory);
  staleLock.metadata.lockfile.sha256 = 'lock-sha-2';
  assert.equal(
    isCrossPlatformInventoryEquivalent(winInventory, staleLock, { optionalOnlyPackageIds }),
    false,
  );

  // Changing a required package's license must fail
  const changedLicense = structuredClone(linuxInventory);
  changedLicense.packages[0].license = 'Apache-2.0';
  assert.equal(
    isCrossPlatformInventoryEquivalent(winInventory, changedLicense, { optionalOnlyPackageIds }),
    false,
  );

  // Changing Electron version must fail
  const changedElectron = structuredClone(linuxInventory);
  changedElectron.metadata.electron.version = '45.4.2';
  assert.equal(
    isCrossPlatformInventoryEquivalent(winInventory, changedElectron, { optionalOnlyPackageIds }),
    false,
  );

  // Same platform electron hash mismatch must fail
  const samePlatformTampered = structuredClone(winInventory);
  samePlatformTampered.metadata.electron.sha256 = 'tampered-sha';
  assert.equal(
    isCrossPlatformInventoryEquivalent(winInventory, samePlatformTampered, {
      optionalOnlyPackageIds,
    }),
    false,
  );

  // Same platform dropped optional package must fail (bijective optional key-set check)
  const samePlatformDroppedOptional = structuredClone(winInventory);
  samePlatformDroppedOptional.packages = samePlatformDroppedOptional.packages.filter(
    (pkg) => pkg.id !== 'native-win32-x64@1.0.0',
  );
  assert.equal(
    isCrossPlatformInventoryEquivalent(winInventory, samePlatformDroppedOptional, {
      optionalOnlyPackageIds,
    }),
    false,
  );
  assert.equal(
    isCrossPlatformInventoryEquivalent(samePlatformDroppedOptional, winInventory, {
      optionalOnlyPackageIds,
    }),
    false,
  );

  // Cross-platform committed Chromium HTML digest verification rejects text tampering even with identical product count
  const winHtmlCrlf = Buffer.from(
    '<div class="product"><span class="title">WinOnlyLib</span><div class="license"><pre>MIT Original\r\n</pre></div></div>\r\n',
    'utf8',
  );
  const winHtmlLf = Buffer.from(winHtmlCrlf.toString('utf8').replace(/\r\n/g, '\n'), 'utf8');
  const winHtmlSha = createHash('sha256').update(winHtmlCrlf).digest('hex');
  assert.equal(matchesElectronHtmlDigest(winHtmlCrlf, winHtmlSha), true);
  assert.equal(matchesElectronHtmlDigest(winHtmlLf, winHtmlSha), true);

  const committedWin = structuredClone(winInventory);
  committedWin.metadata.electron.sha256 = winHtmlSha;
  const freshLinux = structuredClone(linuxInventory);
  const pointer = {
    storage: 'main-ipc',
    ipcChannel: 'credits:read-electron-notice',
    originalFile: 'LICENSES/electron/LICENSES.chromium.html',
    noticesById: {},
  };
  const pointerBytes = Buffer.from(`${JSON.stringify(pointer, null, 2)}\n`);
  f.write(
    'apps/desktop/client/ui/src/shared/data/openSourceCredits.json',
    `${JSON.stringify(committedWin, null, 2)}\n`,
  );
  f.write('apps/desktop/client/ui/src/shared/data/openSourceElectronCredits.json', pointerBytes);
  f.write('LICENSES/electron/LICENSES.chromium.html', winHtmlLf);
  const outputs = new Map([
    [
      'apps/desktop/client/ui/src/shared/data/openSourceCredits.json',
      Buffer.from(`${JSON.stringify(freshLinux, null, 2)}\n`),
    ],
    ['apps/desktop/client/ui/src/shared/data/openSourceElectronCredits.json', pointerBytes],
    [
      'LICENSES/electron/LICENSES.chromium.html',
      Buffer.from(
        '<div class="product"><span class="title">LinuxLib</span><div class="license"><pre>MIT\n</pre></div></div>\n',
      ),
    ],
  ]);
  assert.equal(
    isCommittedOutputCrossPlatformFresh(f.rootDir, {
      freshInventory: freshLinux,
      freshElectronHtml: outputs.get('LICENSES/electron/LICENSES.chromium.html'),
      outputs,
      optionalOnlyPackageIds,
    }),
    true,
  );

  // Tamper license text while keeping product count === 1 -> must fail digest check
  f.write(
    'LICENSES/electron/LICENSES.chromium.html',
    '<div class="product"><span class="title">WinOnlyLib</span><div class="license"><pre>MIT Tampered\n</pre></div></div>\n',
  );
  assert.equal(
    isCommittedOutputCrossPlatformFresh(f.rootDir, {
      freshInventory: freshLinux,
      freshElectronHtml: outputs.get('LICENSES/electron/LICENSES.chromium.html'),
      outputs,
      optionalOnlyPackageIds,
    }),
    false,
  );
});

test('readElectronChromiumLicenseHtml falls back to committed license only when version and SHA-256 match (Electron 45 lazy dist)', () => {
  const f = fixture();
  const electronDir = path.join(f.rootDir, 'node_modules/electron');
  const htmlLf =
    '<div class="product"><span class="title">Chromium</span><div class="license"><pre>BSD-3-Clause\n</pre></div></div>\n';
  const htmlLfBuf = Buffer.from(htmlLf, 'utf8');
  const expectedSha = createHash('sha256').update(htmlLfBuf).digest('hex');

  f.write(
    'node_modules/electron/package.json',
    JSON.stringify({ name: 'electron', version: '45.6.1' }),
  );
  f.write('LICENSES/electron/LICENSES.chromium.html', htmlLf.replace(/\n/g, '\r\n'));
  f.write(
    'apps/desktop/client/ui/src/shared/data/openSourceCredits.json',
    JSON.stringify({
      metadata: {
        electron: {
          version: '45.6.1',
          projectCount: 1,
          sha256: expectedSha,
        },
      },
    }),
  );

  // 1. Missing dist/LICENSES.chromium.html falls back cleanly and restores canonical LF digest
  const resolved = readElectronChromiumLicenseHtml(f.rootDir, electronDir, '45.6.1');
  assert.equal(createHash('sha256').update(resolved).digest('hex'), expectedSha);

  // 2. Installed Electron version mismatch must fail closed
  assert.throws(
    () => readElectronChromiumLicenseHtml(f.rootDir, electronDir, '46.0.0'),
    /does not match Electron 46\.0\.0/,
  );

  // 3. Tampered committed LICENSES.chromium.html must fail closed
  f.write(
    'LICENSES/electron/LICENSES.chromium.html',
    '<div class="product"><span class="title">Chromium</span><div class="license"><pre>Tampered\n</pre></div></div>\n',
  );
  assert.throws(
    () => readElectronChromiumLicenseHtml(f.rootDir, electronDir, '45.6.1'),
    /does not match Electron 45\.6\.1/,
  );
});

test('hoisted inventories resolve nested packages when rootDir traverses a symlink (macOS /var -> /private/var)', () => {
  const f = fixture();
  f.importer('apps/desktop/client/ui', { dependencies: { parent: '1.0.0' } });
  f.write(
    'node_modules/parent/package.json',
    JSON.stringify({ name: 'parent', version: '1.0.0', license: 'MIT' }),
  );
  f.write(
    'node_modules/parent/node_modules/nested/package.json',
    JSON.stringify({ name: 'nested', version: '1.0.0', license: 'MIT' }),
  );
  f.write(
    'node_modules/shared/package.json',
    JSON.stringify({ name: 'shared', version: '2.0.0', license: 'MIT' }),
  );
  f.lock.importers['apps/desktop/client/ui'].dependencies = {
    parent: { specifier: '1.0.0', version: '1.0.0' },
  };
  f.lock.snapshots = {
    'parent@1.0.0': { dependencies: { nested: '1.0.0' } },
    'nested@1.0.0': { dependencies: { shared: '2.0.0' } },
    'shared@2.0.0': {},
  };

  const aliasContainer = mkdtempSync(path.join(os.tmpdir(), 'closure-credits-link-'));
  roots.push(aliasContainer);
  const linkedRoot = path.join(aliasContainer, 'workspace');
  symlinkSync(f.rootDir, linkedRoot, process.platform === 'win32' ? 'junction' : 'dir');

  const inventory = buildInventory({
    ...f,
    rootDir: linkedRoot,
    hoisted: true,
    includeElectron: false,
  }).inventory;
  assert.deepEqual(
    inventory.packages.map((item) => item.id),
    ['nested@1.0.0', 'parent@1.0.0', 'shared@2.0.0'],
  );

  f.lock.snapshots['nested@1.0.0'].dependencies.shared = '3.0.0';
  assert.throws(
    () => buildInventory({ ...f, rootDir: linkedRoot, hoisted: true, includeElectron: false }),
    /Installed version mismatch/,
  );
});

test('Electron lazy dist notices are excluded so clean CI matches local builds while non-Electron dist notices remain', () => {
  const f = fixture();
  f.importer('apps/desktop/client/shell', {
    dependencies: { other: '1.0.0' },
    devDependencies: { electron: '45.6.1' },
  });
  const electronLicense = 'Electron MIT License\n';
  const electronHtml =
    '<div class="product"><span class="title">Chromium</span><div class="license"><pre>BSD-3-Clause\n</pre></div></div>\n';
  const electron = f.install(
    'electron',
    '45.6.1',
    {},
    {
      LICENSE: electronLicense,
      'dist/LICENSE': electronLicense,
      'dist/Electron.app/Contents/LICENSE': 'macOS framework notice\n',
      'dist/LICENSES.chromium.html': electronHtml,
    },
  );
  const other = f.install(
    'other',
    '1.0.0',
    {},
    {
      LICENSE: 'Other root license\n',
      'dist/LICENSE': 'Other dist license\n',
    },
  );
  f.seed('apps/desktop/client/shell', 'devDependencies', 'electron', '45.6.1', electron);
  f.seed('apps/desktop/client/shell', 'dependencies', 'other', '1.0.0', other);
  f.lock.snapshots = { 'electron@45.6.1': {}, 'other@1.0.0': {} };

  const withDist = buildInventory({ ...f, includeElectron: true });
  const electronPkgWithDist = withDist.inventory.packages.find(
    (item) => item.id === 'electron@45.6.1',
  );
  const otherPkgWithDist = withDist.inventory.packages.find((item) => item.id === 'other@1.0.0');
  assert.deepEqual(
    electronPkgWithDist.notices.map((item) => item.title),
    ['LICENSE'],
  );
  assert.deepEqual(
    otherPkgWithDist.notices.map((item) => item.title),
    ['LICENSE', 'dist/LICENSE'],
  );

  // Simulate clean CI checkout: committed Chromium license & credits exist, but electron/dist/ is absent.
  f.write('LICENSES/electron/LICENSES.chromium.html', electronHtml);
  f.write(
    'apps/desktop/client/ui/src/shared/data/openSourceCredits.json',
    `${JSON.stringify(withDist.inventory, null, 2)}\n`,
  );
  rmSync(path.join(electron, 'dist'), { recursive: true, force: true });

  const withoutDist = buildInventory({ ...f, includeElectron: true });
  assert.equal(isCrossPlatformInventoryEquivalent(withDist.inventory, withoutDist.inventory), true);
});

test('areCreditsOutputsFresh invalidates --if-stale when extra-project catalog, notice, or evidence files change or break', () => {
  const f = fixture();
  const put = (relative, mtimeSec, body = 'ok') => {
    f.write(relative, body);
    const stamp = new Date(mtimeSec * 1000);
    utimesSync(path.join(f.rootDir, relative), stamp, stamp);
  };
  const extraProjects = JSON.stringify({
    schemaVersion: 1,
    projects: [
      {
        id: 'embedded/sample',
        originalCatalog: 'LICENSES/native-runtime.MANIFEST.json',
        noticeFiles: ['LICENSES/sample-MIT.txt'],
        evidenceFiles: ['NOTICE'],
      },
    ],
  });

  put('pnpm-lock.yaml', 100);
  put('scripts/generate-open-source-credits.mjs', 100);
  put('package.json', 100);
  put('apps/desktop/client/shell/package.json', 100);
  put('LICENSES/open-source-extra-projects.json', 100, extraProjects);
  put('LICENSES/native-runtime.MANIFEST.json', 100);
  put('LICENSES/sample-MIT.txt', 100);
  put('NOTICE', 100);
  put('apps/desktop/client/ui/src/shared/data/openSourceCredits.json', 200);
  put('apps/desktop/client/ui/src/shared/data/openSourceElectronCredits.json', 50);
  put('LICENSES/electron/LICENSES.chromium.html', 200);

  assert.equal(areCreditsOutputsFresh(f.rootDir), true);
  assert.deepEqual(generate(f.rootDir, false, { ifStale: true }), {
    skipped: true,
    reason: 'up-to-date',
    checked: false,
  });

  for (const referenced of [
    'LICENSES/native-runtime.MANIFEST.json',
    'LICENSES/sample-MIT.txt',
    'NOTICE',
  ]) {
    put(referenced, 250);
    assert.equal(areCreditsOutputsFresh(f.rootDir), false, `expected stale for ${referenced}`);
    put(referenced, 100);
    assert.equal(areCreditsOutputsFresh(f.rootDir), true);
  }

  rmSync(path.join(f.rootDir, 'NOTICE'));
  assert.equal(areCreditsOutputsFresh(f.rootDir), false);

  put('NOTICE', 100);
  put('LICENSES/open-source-extra-projects.json', 100, '{invalid');
  assert.equal(areCreditsOutputsFresh(f.rootDir), false);
});
