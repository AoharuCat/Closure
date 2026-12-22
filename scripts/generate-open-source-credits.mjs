#!/usr/bin/env node
// Offline inventory: follow declared workspace roots and resolved pnpm edges,
// then read only reachable installed packages. Never enumerate the virtual store.
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = 'apps/desktop/client/ui/src/shared/data';
const RUNTIME_IMPORTERS = new Set([
  'apps/desktop/client/shell/main/runtime/cliBridge/claudeCode/sdk-runtime',
  'apps/desktop/client/shell',
  'apps/desktop/client/ui',
  'apps/desktop/agent',
  'packages/model-protocols',
  'packages/novelai-core',
  'packages/shared-contracts',
  'packages/story-sync',
]);
const GROUPS = ['dependencies', 'optionalDependencies', 'devDependencies'];
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const sortedEntries = (object) => Object.entries(object ?? {}).sort(([a], [b]) => compare(a, b));
const portable = (value) => value.split(path.sep).join('/');
const hash = (value) => createHash('sha256').update(value).digest('hex');
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));

export function sourceUrl(metadata) {
  const repository =
    typeof metadata.repository === 'object' ? metadata.repository?.url : metadata.repository;
  for (let value of [repository, metadata.homepage]) {
    if (typeof value !== 'string') continue;
    value = value
      .replace(/^git\+/, '')
      .replace(/^git:\/\//, 'https://')
      .replace(/^git@github\.com:/, 'https://github.com/')
      .replace(/\.git(?=#|$)/, '');
    if (value.startsWith('github:')) value = `https://github.com/${value.slice(7)}`;
    try {
      const url = new URL(value);
      if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password)
        return url.href;
    } catch {
      /* Missing/unsupported source metadata remains explicitly unknown. */
    }
  }
  return null;
}

export function declaredLicense(metadata) {
  const value = metadata.license ?? metadata.licenses;
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (value && !Array.isArray(value) && typeof value.type === 'string') return value.type;
  if (Array.isArray(value)) {
    const types = value
      .map((item) => (typeof item === 'string' ? item : item?.type))
      .filter(Boolean);
    if (types.length) return types.join(' OR ');
  }
  return 'UNKNOWN';
}

// Include nested notices for embedded WASM, fonts and data (e.g. pdfjs-dist).
// Package node_modules links, binary payloads and unrelated packages are excluded.
export function readNotices(packageDir, { excludeElectronDist = false } = {}) {
  const notices = [];
  function walk(directory, noticeDirectory = false) {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
      compare(a.name, b.name),
    )) {
      if (entry.isSymbolicLink() || ['node_modules', '.git', '.cache'].includes(entry.name))
        continue;
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        // Electron 45+ populates `dist/` lazily with platform binaries, a duplicate
        // `dist/LICENSE`, and `dist/LICENSES.chromium.html` (handled separately).
        // Skip Electron's lazy `dist/` subtree so clean CI and local builds match.
        if (excludeElectronDist && directory === packageDir && entry.name === 'dist') continue;
        walk(file, noticeDirectory || /^(?:licen[cs]es?|notices?|copying)$/i.test(entry.name));
      } else if (
        entry.isFile() &&
        (noticeDirectory ||
          /^\.?(?:licen[cs]e|licen[cs]ing|notice|copying|copyright)(?:$|[._-])/i.test(entry.name) ||
          /^(?:NODEJS_THIRD_PARTY_LICENSES\.md|RUST_THIRD_PARTY_LICENSES\.html)$/i.test(entry.name))
      ) {
        const title = portable(path.relative(packageDir, file));
        if (title === 'dist/LICENSES.chromium.html') continue; // Separate lazy notice bundle.
        const bytes = readFileSync(file);
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        notices.push({ title, text });
      }
    }
  }
  walk(packageDir);
  return notices;
}

function snapshotKey(name, reference) {
  if (reference.startsWith('npm:')) return reference.slice(4);
  // pnpm can encode aliases as a complete target package ID as well.
  if (/^(?:@[^/:\s()]+\/)?[^@:/\s()]+@/.test(reference)) return reference;
  return `${name}@${reference}`;
}

function findReference(lock, importer, name) {
  for (const group of GROUPS) {
    const value = lock.importers?.[importer]?.[group]?.[name];
    if (value)
      return {
        reference: typeof value === 'string' ? value : value.version,
        group,
        specifier: value.specifier,
      };
  }
  return null;
}

function resolvePackage(parentDir, name, importer, hoistedRoot) {
  // Importers and privately installed vendor packages own explicit local edges.
  const ownCandidate = path.join(parentDir, 'node_modules', name);
  if (existsSync(path.join(ownCandidate, 'package.json'))) return realpathSync(ownCandidate);
  // A hoisted graph uses Node's ancestor search. Keep that search inside this
  // installation; separately installed private vendor trees retain own edges.
  if (
    hoistedRoot &&
    (importer || parentDir.startsWith(path.join(hoistedRoot, 'node_modules') + path.sep))
  ) {
    let directory = parentDir;
    while (directory !== hoistedRoot) {
      const parent = path.dirname(directory);
      if (parent === directory) return null;
      directory = parent;
      const candidate = path.join(directory, 'node_modules', name);
      if (existsSync(path.join(candidate, 'package.json'))) return realpathSync(candidate);
    }
    return null;
  }
  if (importer) return null;
  // pnpm also keeps edges beside the package in its virtual-store context.
  // Stop there; never fall through to unrelated hoisted root packages.
  let modules = parentDir;
  while (path.basename(modules) !== 'node_modules') {
    const parent = path.dirname(modules);
    if (parent === modules) return null;
    modules = parent;
  }
  const candidate = path.join(modules, name);
  if (existsSync(path.join(candidate, 'package.json'))) return realpathSync(candidate);
  // pnpm 12 deduplicates shared virtual-store edges into node_modules/.pnpm/node_modules
  // while keeping root node_modules and private vendor trees isolated.
  const storeDir = path.dirname(path.dirname(modules));
  if (path.basename(storeDir) === '.pnpm') {
    const sharedStoreCandidate = path.join(storeDir, 'node_modules', name);
    if (existsSync(path.join(sharedStoreCandidate, 'package.json')))
      return realpathSync(sharedStoreCandidate);
  }
  return null;
}

function decodeHtml(text) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
  return text.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (original, entity) => {
    if (!entity.startsWith('#')) return named[entity.toLowerCase()];
    const code = Number.parseInt(
      entity.slice(entity[1].toLowerCase() === 'x' ? 2 : 1),
      entity[1].toLowerCase() === 'x' ? 16 : 10,
    );
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : original;
  });
}

export function parseElectronCredits(html, electronVersion) {
  const packages = [];
  const noticesById = {};
  // Chromium's generated file has escaped text inside each product's <pre>.
  // Match the known generated structure; fail on any unparsed product.
  const products = html.split(/<div class="product">/).slice(1);
  for (const [index, product] of products.entries()) {
    const name = product.match(/<span class="title">([\s\S]*?)<\/span>/)?.[1];
    const homepage = product.match(/<span class="homepage">\s*<a href="([^"]+)"/)?.[1];
    const license = product.match(/<div class="license">\s*<pre>([\s\S]*?)<\/pre>/)?.[1];
    if (!name || license === undefined)
      throw new Error(`Unrecognized Electron license product ${index + 1}`);
    const id = `electron-bundled/${index + 1}`;
    packages.push({
      id,
      name: decodeHtml(name),
      version: '',
      license: 'UNKNOWN',
      sourceUrl: sourceUrl({ homepage: homepage ? decodeHtml(homepage) : null }),
      scope: 'runtime',
      notices: [],
      noticeBundle: 'electron',
    });
    noticesById[id] = [
      { title: `Electron ${electronVersion} — LICENSES.chromium.html`, text: decodeHtml(license) },
    ];
  }
  if (!products.length) throw new Error('Electron bundled license file contains no projects');
  return { packages, noticesById };
}

export function buildInventory({
  rootDir,
  lock,
  installedLock = lock,
  includeElectron = true,
  extraProjects = [],
  hoisted = false,
}) {
  rootDir = path.resolve(rootDir);
  if (existsSync(rootDir)) rootDir = realpathSync(rootDir);
  if (!lock.importers || !lock.snapshots)
    throw new Error('Expected pnpm lockfile v9 importers and snapshots');
  const records = new Map();
  const packageDirectories = new Map();
  const visited = new Set();
  const diagnostics = [];
  const diagnosticKeys = new Set();
  const internalDirs = new Set();
  const manifests = new Map();
  let electronDirectory;
  function report(diagnostic) {
    const key = JSON.stringify(diagnostic);
    if (!diagnosticKeys.has(key)) {
      diagnosticKeys.add(key);
      diagnostics.push(diagnostic);
    }
  }
  for (const [importer] of sortedEntries({ ...installedLock.importers, ...lock.importers })) {
    const directory = path.resolve(rootDir, importer);
    if (!existsSync(path.join(directory, 'package.json'))) continue;
    manifests.set(importer, {
      directory,
      manifest: readJson(path.join(directory, 'package.json')),
    });
    internalDirs.add(realpathSync(directory));
  }
  function visit(
    name,
    reference,
    parentDir,
    scope,
    optional,
    importer = false,
    runtimeSelf = false,
  ) {
    if (reference.startsWith('link:') || reference.startsWith('workspace:')) return;
    const key = snapshotKey(name, reference);
    const directory = resolvePackage(parentDir, name, importer, hoisted ? rootDir : undefined);
    if (!directory) {
      const diagnostic = {
        code: optional ? 'optional-not-installed' : 'package-not-installed',
        name,
        resolution: reference,
        scope,
      };
      report(diagnostic);
      if (!optional)
        throw new Error(
          `Required package is not installed: ${name}@${reference} (from ${portable(path.relative(rootDir, parentDir))})`,
        );
      return;
    }
    if (internalDirs.has(directory)) return;
    const visitedKey = `${key}\0${directory}\0${scope}\0${runtimeSelf}`;
    if (visited.has(visitedKey)) return;
    visited.add(visitedKey);
    const metadata = readJson(path.join(directory, 'package.json'));
    if (!metadata.name || !metadata.version)
      throw new Error(`Package identity missing at ${directory}`);
    const expectedVersion = key.match(/^(?:@[^/]+\/)?[^@]+@(\d+\.\d+\.\d+(?:[-+][^(]+)?)/)?.[1];
    if (expectedVersion && expectedVersion !== metadata.version) {
      throw new Error(
        `Installed version mismatch: ${key} resolves to ${metadata.name}@${metadata.version} (from ${portable(path.relative(rootDir, parentDir))})`,
      );
    }
    const id = `${metadata.name}@${metadata.version}`;
    if (!packageDirectories.has(id)) packageDirectories.set(id, new Set());
    packageDirectories.get(id).add(directory);
    const effectiveScope = runtimeSelf ? 'runtime' : scope;
    const noticeOptions = { excludeElectronDist: metadata.name === 'electron' };
    let record = records.get(id);
    if (!record) {
      record = {
        id,
        name: metadata.name,
        version: metadata.version,
        license: declaredLicense(metadata),
        sourceUrl: sourceUrl(metadata),
        scope: effectiveScope,
        notices: readNotices(directory, noticeOptions),
        scopes: new Set([scope, effectiveScope]),
      };
      records.set(id, record);
      if (record.license === 'UNKNOWN') report({ code: 'license-not-declared', packageId: id });
      if (!record.sourceUrl) report({ code: 'source-not-declared', packageId: id });
      if (!record.notices.length) report({ code: 'notice-file-not-found', packageId: id });
    } else {
      record.scopes.add(scope);
      record.scopes.add(effectiveScope);
      if (effectiveScope === 'runtime') record.scope = 'runtime';
      for (const notice of readNotices(directory, noticeOptions)) {
        if (
          !record.notices.some(
            (existing) => existing.title === notice.title && existing.text === notice.text,
          )
        )
          record.notices.push(notice);
      }
    }
    if (metadata.name === 'electron' && runtimeSelf) electronDirectory = directory;
    const snapshot = lock.snapshots[key] ?? installedLock.snapshots?.[key];
    if (!snapshot) throw new Error(`Resolved package has no pnpm snapshot: ${key}`);
    if (!lock.snapshots[key])
      report({ code: 'installed-lock-snapshot-fallback', packageId: id, resolution: reference });
    for (const group of ['dependencies', 'optionalDependencies']) {
      for (const [childName, childRef] of sortedEntries(snapshot[group])) {
        visit(childName, childRef, directory, scope, group === 'optionalDependencies');
      }
    }
  }
  for (const [importer, { directory, manifest }] of sortedEntries(Object.fromEntries(manifests))) {
    for (const group of GROUPS) {
      for (const [name, specifier] of sortedEntries(manifest[group])) {
        if (specifier.startsWith('workspace:')) continue;
        let resolution = findReference(lock, importer, name);
        if (!resolution) {
          resolution = findReference(installedLock, importer, name);
          if (resolution)
            report({ code: 'manifest-installed-lock-fallback', importer, name, specifier });
        }
        if (!resolution)
          throw new Error(`Manifest dependency has no resolved lock entry: ${importer} > ${name}`);
        if (resolution.group !== group || resolution.specifier !== specifier) {
          report({
            code: 'manifest-lock-drift',
            importer,
            name,
            manifestGroup: group,
            lockGroup: resolution.group,
            manifestSpecifier: specifier,
            lockSpecifier: resolution.specifier ?? null,
          });
        }
        const runtime = RUNTIME_IMPORTERS.has(importer) && group !== 'devDependencies';
        // Electron is a build dependency in npm, but the desktop runtime itself ships.
        const scope = runtime ? 'runtime' : 'development';
        visit(
          name,
          resolution.reference,
          directory,
          scope,
          group === 'optionalDependencies',
          true,
          importer === 'apps/desktop/client/shell' && name === 'electron',
        );
      }
    }
  }
  const packages = [...records.values()].sort((a, b) => compare(a.id, b.id));
  const alsoDevelopmentPackageIds = packages
    .filter((record) => record.scopes.size > 1)
    .map((record) => record.id);
  for (const record of packages) {
    delete record.scopes;
    record.notices.sort((a, b) => compare(a.title, b.title) || compare(a.text, b.text));
  }
  const bundledEvidence = new Map();
  for (const project of extraProjects) {
    if (project.bundle) {
      const host = records.get(project.bundle.packageId);
      if (!host || host.scope !== 'runtime')
        throw new Error(`Bundled component has no reachable runtime host: ${project.id}`);
      const evidence = [];
      for (const file of project.bundle.files) {
        for (const directory of packageDirectories.get(host.id)) {
          const bytes = readFileSync(path.join(directory, file));
          const item = { packageId: host.id, file, bytes: bytes.length, sha256: hash(bytes) };
          if (
            !evidence.some((previous) => previous.file === file && previous.sha256 === item.sha256)
          )
            evidence.push(item);
        }
      }
      bundledEvidence.set(project.id, evidence);
    }
    const notices = project.noticeFiles.map((file) => ({
      title: file,
      text: readFileSync(path.join(rootDir, file), 'utf8'),
    }));
    if (project.packageIds) {
      for (const packageId of project.packageIds) {
        const record = records.get(packageId);
        if (
          !record ||
          record.scope !== 'runtime' ||
          record.license !== project.license ||
          (project.expectedSourceUrl && record.sourceUrl !== project.expectedSourceUrl)
        ) {
          throw new Error(
            `Supplemental license does not match a reachable runtime package: ${packageId}`,
          );
        }
        for (const notice of notices) {
          if (
            !record.notices.some(
              (existing) => existing.title === notice.title && existing.text === notice.text,
            )
          )
            record.notices.push(notice);
        }
      }
      continue;
    }
    if (packages.some((record) => record.id === project.id))
      throw new Error(`Duplicate additional project ${project.id}`);
    packages.push({
      id: project.id,
      name: project.name,
      version: project.version ?? '',
      license: project.license,
      sourceUrl: project.sourceUrl,
      scope: 'runtime',
      notices,
    });
    if (project.license === 'UNKNOWN')
      report({ code: 'license-not-declared', packageId: project.id });
    if (!project.sourceUrl) report({ code: 'source-not-declared', packageId: project.id });
    if (!notices.length) report({ code: 'notice-file-not-found', packageId: project.id });
    if (project.sourceNote)
      report({
        code: 'additional-project-provenance',
        packageId: project.id,
        detail: project.sourceNote,
      });
  }
  let electronBundle = { noticesById: {} };
  let electronHtml;
  let electronMetadata = null;
  if (includeElectron) {
    if (!electronDirectory)
      throw new Error('Installed Electron runtime was not found in the resolved graph');
    const version = readJson(path.join(electronDirectory, 'package.json')).version;
    electronHtml = readElectronChromiumLicenseHtml(rootDir, electronDirectory, version);
    const parsed = parseElectronCredits(electronHtml.toString('utf8'), version);
    packages.push(...parsed.packages);
    electronBundle = { noticesById: parsed.noticesById };
    electronMetadata = {
      version,
      projectCount: parsed.packages.length,
      sha256: hash(electronHtml),
      originalFile: 'LICENSES/electron/LICENSES.chromium.html',
      noticeData: `${DATA}/openSourceElectronCredits.json`,
      noticeStorage: 'main-ipc',
      ipcChannel: 'credits:read-electron-notice',
      componentVersionsAndSpdx: 'not supplied by Electron bundled notice file',
    };
  }
  packages.sort(
    (a, b) => compare(a.name, b.name) || compare(a.version, b.version) || compare(a.id, b.id),
  );
  for (const record of packages)
    record.notices.sort((a, b) => compare(a.title, b.title) || compare(a.text, b.text));
  const finalDiagnostics = diagnostics
    .filter(
      (item) =>
        item.code !== 'notice-file-not-found' || !records.get(item.packageId)?.notices.length,
    )
    .sort((a, b) => compare(JSON.stringify(a), JSON.stringify(b)));
  const workspaceManifestHashes = Object.fromEntries(
    [...manifests]
      .sort(([a], [b]) => compare(a, b))
      .map(([importer, { manifest }]) => {
        const dependencies = Object.fromEntries(
          GROUPS.map((group) => [group, manifest[group] ?? {}]),
        );
        return [importer, hash(json(dependencies))];
      }),
  );
  const additionalProjectSources = extraProjects.map((project) => ({
    id: project.id,
    evidence: (project.evidenceFiles ?? []).map((file) => ({
      file,
      sha256: hash(readFileSync(path.join(rootDir, file))),
    })),
    sourceNote: project.sourceNote ?? null,
    packageIds: project.packageIds ?? [],
    bundledEvidence: bundledEvidence.get(project.id) ?? [],
  }));
  return {
    inventory: {
      schemaVersion: 1,
      packages,
      metadata: {
        generator: 'scripts/generate-open-source-credits.mjs',
        graph:
          'workspace manifests + pnpm lock importers/snapshots + reachable installed package files',
        runtimeImporters: [...RUNTIME_IMPORTERS].sort(compare),
        alsoDevelopmentPackageIds,
        diagnostics: finalDiagnostics,
        electron: electronMetadata,
        workspaceManifestHashes,
        additionalProjectSources,
        installedPlatform: { os: process.platform, architecture: process.arch },
      },
    },
    electronBundle,
    electronHtml,
  };
}

export function publishGeneratedFiles(rootDir, outputs, check = false) {
  const pending = [];
  for (const [relative, bytes] of outputs) {
    const file = path.join(rootDir, relative);
    const previous = existsSync(file) ? readFileSync(file) : null;
    if (previous?.equals(bytes)) continue;
    if (check)
      throw new Error(`Open-source credits are stale: ${relative}; run pnpm credits:generate`);
    pending.push({ file, bytes, previous, staged: `${file}.tmp-${randomUUID()}` });
  }
  const published = [];
  try {
    // Prepare all outputs before publishing, then atomically replace each file.
    for (const entry of pending) {
      mkdirSync(path.dirname(entry.file), { recursive: true });
      writeFileSync(entry.staged, entry.bytes, { flag: 'wx' });
    }
    for (const entry of pending) {
      renameSync(entry.staged, entry.file);
      published.push(entry);
    }
  } catch (error) {
    // A failed later rename must not leave a mixed primary/secondary inventory.
    const failures = [error];
    for (const entry of published.reverse()) {
      try {
        if (entry.previous === null) unlinkSync(entry.file);
        else writeFileSync(entry.file, entry.previous);
      } catch (rollbackError) {
        failures.push(rollbackError);
      }
    }
    throw new AggregateError(
      failures,
      'Could not publish open-source credits; previous outputs restored where possible',
    );
  } finally {
    for (const entry of pending) if (existsSync(entry.staged)) unlinkSync(entry.staged);
  }
}

export function readAdditionalProjects(rootDir) {
  const additional = readJson(path.join(rootDir, 'LICENSES/open-source-extra-projects.json'));
  if (
    additional.schemaVersion !== 1 ||
    !Array.isArray(additional.projects) ||
    !additional.projects.length
  ) {
    throw new Error(
      'LICENSES/open-source-extra-projects.json must contain schemaVersion 1 and a nonempty projects array',
    );
  }
  const catalogs = new Map();
  for (const project of additional.projects) {
    if (!project.originalCatalog) continue;
    if (!catalogs.has(project.originalCatalog)) {
      const catalog = readJson(path.join(rootDir, project.originalCatalog));
      if (catalog.version !== 1 || !Array.isArray(catalog.entries))
        throw new Error(`Unsupported original license catalog: ${project.originalCatalog}`);
      catalogs.set(project.originalCatalog, catalog);
    }
    const catalog = catalogs.get(project.originalCatalog);
    for (const file of project.noticeFiles) {
      const relative = portable(
        path.relative(
          path.dirname(path.join(rootDir, project.originalCatalog)),
          path.join(rootDir, file),
        ),
      );
      const matches = [
        ...catalog.entries,
        ...(catalog.mcpOriginal ? [catalog.mcpOriginal] : []),
      ].filter((entry) => entry.file === relative);
      if (
        matches.length !== 1 ||
        hash(readFileSync(path.join(rootDir, file))) !== matches[0].sha256
      ) {
        throw new Error(`Preserved license differs from the approved original: ${file}`);
      }
    }
  }
  return additional.projects;
}

export function collectOptionalOnlyPackageIds(rootDir, lock, installedLock = lock) {
  rootDir = path.resolve(rootDir);
  const requiredIds = new Set();
  const optionalIds = new Set();
  const visited = new Set();

  function walk(name, reference, isOptional) {
    if (!reference || reference.startsWith('link:') || reference.startsWith('workspace:')) return;
    const key = snapshotKey(name, reference);
    const visitKey = `${key}\0${isOptional ? '1' : '0'}`;
    if (visited.has(visitKey)) return;
    visited.add(visitKey);

    const baseId = key.replace(/\(.*$/, '');
    if (isOptional) optionalIds.add(baseId);
    else requiredIds.add(baseId);

    const snapshot = lock.snapshots?.[key] ?? installedLock?.snapshots?.[key];
    if (!snapshot) return;
    for (const [childName, childRef] of sortedEntries(snapshot.dependencies)) {
      walk(childName, childRef, isOptional);
    }
    for (const [childName, childRef] of sortedEntries(snapshot.optionalDependencies)) {
      walk(childName, childRef, true);
    }
  }

  for (const [importer] of sortedEntries({ ...installedLock?.importers, ...lock.importers })) {
    const manifestPath = path.resolve(rootDir, importer, 'package.json');
    if (!existsSync(manifestPath)) continue;
    const manifest = readJson(manifestPath);
    for (const group of GROUPS) {
      for (const [name, specifier] of sortedEntries(manifest[group])) {
        if (typeof specifier !== 'string' || specifier.startsWith('workspace:')) continue;
        const resolution =
          findReference(lock, importer, name) ?? findReference(installedLock, importer, name);
        if (!resolution) continue;
        walk(name, resolution.reference, group === 'optionalDependencies');
      }
    }
  }

  return new Set([...optionalIds].filter((id) => !requiredIds.has(id)));
}

function normalizeLfBuffer(bytes) {
  return Buffer.from(bytes.toString('utf8').replace(/\r\n/g, '\n'), 'utf8');
}

export function matchesElectronHtmlDigest(htmlBytes, expectedSha256) {
  if (!expectedSha256 || !htmlBytes?.length) return false;
  if (hash(htmlBytes) === expectedSha256) return true;
  const text = htmlBytes.toString('utf8');
  if (hash(Buffer.from(text.replace(/\r\n/g, '\n'), 'utf8')) === expectedSha256) return true;
  if (hash(Buffer.from(text.replace(/\r?\n/g, '\r\n'), 'utf8')) === expectedSha256) return true;
  return false;
}

/**
 * Resolve Electron's bundled Chromium license HTML. Electron 45+ removed its
 * postinstall script in favor of lazy binary downloads on first `require('electron')`,
 * so clean CI checkouts do not have `node_modules/.../electron/dist/` populated yet.
 * Fail closed unless the committed `LICENSES/electron/LICENSES.chromium.html` matches
 * both the installed Electron version and the SHA-256 recorded in `openSourceCredits.json`.
 */
export function readElectronChromiumLicenseHtml(rootDir, electronDirectory, expectedVersion) {
  const installedPath = path.join(electronDirectory, 'dist/LICENSES.chromium.html');
  if (existsSync(installedPath)) return readFileSync(installedPath);

  const committedHtmlPath = path.join(rootDir, 'LICENSES/electron/LICENSES.chromium.html');
  const committedCreditsPath = path.join(rootDir, `${DATA}/openSourceCredits.json`);
  if (existsSync(committedHtmlPath) && existsSync(committedCreditsPath)) {
    try {
      const committedCredits = readJson(committedCreditsPath);
      const committedElectron = committedCredits?.metadata?.electron;
      if (
        committedElectron?.version === expectedVersion &&
        typeof committedElectron?.sha256 === 'string'
      ) {
        const committedHtml = readFileSync(committedHtmlPath);
        if (matchesElectronHtmlDigest(committedHtml, committedElectron.sha256)) {
          if (hash(committedHtml) === committedElectron.sha256) return committedHtml;
          const lfBytes = normalizeLfBuffer(committedHtml);
          if (hash(lfBytes) === committedElectron.sha256) return lfBytes;
          return Buffer.from(committedHtml.toString('utf8').replace(/\r?\n/g, '\r\n'), 'utf8');
        }
      }
    } catch {
      // Fall through to fail-closed error below.
    }
  }

  throw new Error(
    `Electron bundled license file not found at ${installedPath} and committed LICENSES/electron/LICENSES.chromium.html does not match Electron ${expectedVersion} (run \`pnpm --filter @closure/desktop-shell exec install-electron\` to download Electron dist)`,
  );
}

export function isCrossPlatformInventoryEquivalent(
  previous,
  fresh,
  { optionalOnlyPackageIds = new Set() } = {},
) {
  if (!previous || !fresh || typeof previous !== 'object' || typeof fresh !== 'object')
    return false;
  if (!Array.isArray(previous.packages) || !Array.isArray(fresh.packages)) return false;
  if (!previous.metadata || !fresh.metadata) return false;
  if (previous.schemaVersion !== fresh.schemaVersion) return false;
  if (previous.metadata.generator !== fresh.metadata.generator) return false;
  if (previous.metadata.graph !== fresh.metadata.graph) return false;
  if (json(previous.metadata.runtimeImporters) !== json(fresh.metadata.runtimeImporters))
    return false;
  if (previous.metadata.lockfile?.file !== fresh.metadata.lockfile?.file) return false;
  if (previous.metadata.lockfile?.sha256 !== fresh.metadata.lockfile?.sha256) return false;
  if (
    json(previous.metadata.workspaceManifestHashes) !== json(fresh.metadata.workspaceManifestHashes)
  )
    return false;
  if (
    json(previous.metadata.additionalProjectSources) !==
    json(fresh.metadata.additionalProjectSources)
  )
    return false;

  const samePlatform =
    previous.metadata.installedPlatform?.os === fresh.metadata.installedPlatform?.os &&
    previous.metadata.installedPlatform?.architecture ===
      fresh.metadata.installedPlatform?.architecture;

  const prevElectron = previous.metadata.electron ?? null;
  const freshElectron = fresh.metadata.electron ?? null;
  if (Boolean(prevElectron) !== Boolean(freshElectron)) return false;
  if (prevElectron && freshElectron) {
    for (const field of [
      'version',
      'originalFile',
      'noticeData',
      'noticeStorage',
      'ipcChannel',
      'componentVersionsAndSpdx',
    ]) {
      if (prevElectron[field] !== freshElectron[field]) return false;
    }
    if (samePlatform) {
      if (
        prevElectron.projectCount !== freshElectron.projectCount ||
        prevElectron.sha256 !== freshElectron.sha256
      ) {
        return false;
      }
    } else if (
      !(
        prevElectron.projectCount > 0 &&
        freshElectron.projectCount > 0 &&
        prevElectron.sha256 &&
        freshElectron.sha256
      )
    ) {
      return false;
    }
  }

  const partition = (packages) => {
    const required = [];
    const optional = new Map();
    const electron = [];
    for (const pkg of packages) {
      if (pkg.noticeBundle === 'electron') electron.push(pkg);
      else if (optionalOnlyPackageIds.has(pkg.id)) optional.set(pkg.id, pkg);
      else required.push(pkg);
    }
    return { required, optional, electron };
  };
  const prevParts = partition(previous.packages);
  const freshParts = partition(fresh.packages);

  if (json(prevParts.required) !== json(freshParts.required)) return false;
  if (samePlatform) {
    if (prevParts.optional.size !== freshParts.optional.size) return false;
    for (const [id, freshPkg] of freshParts.optional) {
      const prevPkg = prevParts.optional.get(id);
      if (!prevPkg || json(prevPkg) !== json(freshPkg)) return false;
    }
  } else {
    for (const [id, freshPkg] of freshParts.optional) {
      const prevPkg = prevParts.optional.get(id);
      if (prevPkg && json(prevPkg) !== json(freshPkg)) return false;
    }
  }
  if (samePlatform) {
    if (json(prevParts.electron) !== json(freshParts.electron)) return false;
  } else if (prevElectron && prevParts.electron.length !== prevElectron.projectCount) {
    return false;
  }

  const filterDevIds = (ids) => (ids ?? []).filter((id) => !optionalOnlyPackageIds.has(id));
  if (
    json(filterDevIds(previous.metadata.alsoDevelopmentPackageIds)) !==
    json(filterDevIds(fresh.metadata.alsoDevelopmentPackageIds))
  ) {
    return false;
  }

  const filterDiagnostics = (items) =>
    (items ?? []).filter(
      (item) =>
        item.code !== 'optional-not-installed' &&
        item.code !== 'installed-lock-unavailable' &&
        !(item.packageId && optionalOnlyPackageIds.has(item.packageId)),
    );
  if (
    json(filterDiagnostics(previous.metadata.diagnostics)) !==
    json(filterDiagnostics(fresh.metadata.diagnostics))
  ) {
    return false;
  }

  return true;
}

export function isCommittedOutputCrossPlatformFresh(
  rootDir,
  { freshInventory, freshElectronHtml, outputs, optionalOnlyPackageIds },
) {
  const creditsPath = path.join(rootDir, `${DATA}/openSourceCredits.json`);
  const pointerPath = path.join(rootDir, `${DATA}/openSourceElectronCredits.json`);
  const htmlPath = path.join(rootDir, 'LICENSES/electron/LICENSES.chromium.html');
  if (!existsSync(creditsPath) || !existsSync(pointerPath) || !existsSync(htmlPath)) return false;

  const expectedPointer = outputs.get(`${DATA}/openSourceElectronCredits.json`);
  if (!expectedPointer || !readFileSync(pointerPath).equals(expectedPointer)) return false;

  let previousInventory;
  try {
    previousInventory = readJson(creditsPath);
  } catch {
    return false;
  }

  if (
    !isCrossPlatformInventoryEquivalent(previousInventory, freshInventory, {
      optionalOnlyPackageIds,
    })
  ) {
    return false;
  }

  const previousHtml = readFileSync(htmlPath);
  if (!previousHtml.length) return false;
  const samePlatform =
    previousInventory.metadata.installedPlatform?.os ===
      freshInventory.metadata.installedPlatform?.os &&
    previousInventory.metadata.installedPlatform?.architecture ===
      freshInventory.metadata.installedPlatform?.architecture;
  if (samePlatform) {
    if (
      !previousHtml.equals(freshElectronHtml) &&
      !normalizeLfBuffer(previousHtml).equals(normalizeLfBuffer(freshElectronHtml))
    ) {
      return false;
    }
  } else {
    if (!matchesElectronHtmlDigest(previousHtml, previousInventory.metadata.electron?.sha256)) {
      return false;
    }
    try {
      const parsed = parseElectronCredits(
        previousHtml.toString('utf8'),
        previousInventory.metadata.electron.version,
      );
      if (parsed.packages.length !== previousInventory.metadata.electron.projectCount) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function collectWorkspaceManifestPaths(rootDir) {
  const manifests = new Set([path.join(rootDir, 'package.json')]);
  for (const importer of RUNTIME_IMPORTERS) {
    const manifest = path.join(rootDir, importer, 'package.json');
    if (existsSync(manifest)) manifests.add(manifest);
  }
  const scanDir = (dir, depth) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (['node_modules', 'dist', 'out', '.git', '.turbo', '.wrangler'].includes(entry.name)) {
        continue;
      }
      const child = path.join(dir, entry.name);
      const manifest = path.join(child, 'package.json');
      if (existsSync(manifest)) manifests.add(manifest);
      if (depth > 1) scanDir(child, depth - 1);
    }
  };
  scanDir(path.join(rootDir, 'apps'), 3);
  scanDir(path.join(rootDir, 'packages'), 1);
  return [...manifests];
}

export function areCreditsOutputsFresh(rootDir = ROOT) {
  const creditsPath = path.join(rootDir, `${DATA}/openSourceCredits.json`);
  const pointerPath = path.join(rootDir, `${DATA}/openSourceElectronCredits.json`);
  const htmlPath = path.join(rootDir, 'LICENSES/electron/LICENSES.chromium.html');
  if (!existsSync(creditsPath) || !existsSync(pointerPath) || !existsSync(htmlPath)) return false;
  const creditsStat = statSync(creditsPath);
  const pointerStat = statSync(pointerPath);
  const htmlStat = statSync(htmlPath);
  if (
    !creditsStat.isFile() ||
    creditsStat.size <= 0 ||
    !pointerStat.isFile() ||
    pointerStat.size <= 0 ||
    !htmlStat.isFile() ||
    htmlStat.size <= 0
  ) {
    return false;
  }
  // `openSourceElectronCredits.json` is a static pointer skipped by content-deduped
  // publishing, so compare freshness against the dynamic inventory and Chromium notice.
  const oldestOutputMtimeMs = Math.min(creditsStat.mtimeMs, htmlStat.mtimeMs);
  const extraProjectsPath = path.join(rootDir, 'LICENSES/open-source-extra-projects.json');
  const inputs = new Set([
    path.join(rootDir, 'pnpm-lock.yaml'),
    extraProjectsPath,
    path.join(rootDir, 'scripts/generate-open-source-credits.mjs'),
    ...collectWorkspaceManifestPaths(rootDir),
  ]);
  const installedLockPath = path.join(rootDir, 'node_modules/.pnpm/lock.yaml');
  if (existsSync(installedLockPath)) inputs.add(installedLockPath);
  try {
    const additional = readJson(extraProjectsPath);
    if (!Array.isArray(additional?.projects)) return false;
    for (const project of additional.projects) {
      if (typeof project?.originalCatalog === 'string' && project.originalCatalog) {
        inputs.add(path.join(rootDir, project.originalCatalog));
      }
      for (const field of ['noticeFiles', 'evidenceFiles']) {
        if (!Array.isArray(project?.[field])) continue;
        for (const rel of project[field]) {
          if (typeof rel === 'string' && rel) inputs.add(path.join(rootDir, rel));
        }
      }
    }
  } catch {
    return false;
  }
  for (const input of inputs) {
    if (!existsSync(input)) return false;
    if (statSync(input).mtimeMs >= oldestOutputMtimeMs) return false;
  }
  return true;
}

export function generate(rootDir = ROOT, check = false, { force = false, ifStale = false } = {}) {
  if (ifStale && !force && !check && areCreditsOutputsFresh(rootDir)) {
    return { skipped: true, reason: 'up-to-date', checked: false };
  }
  // Use the app's already-declared YAML parser; no global installation or new dependency.
  const require = createRequire(path.join(rootDir, 'apps/desktop/client/shell/package.json'));
  const { parseAllDocuments } = require('yaml');
  const parseAllYaml = (raw) =>
    parseAllDocuments(raw).map((doc) => {
      if (doc.errors.length > 0) throw doc.errors[0];
      return doc.toJS();
    });
  // pnpm 12 起根 pnpm-lock.yaml 是多文档 YAML：首文档是包管理器自管理段
  // （importers.» 的 packageManagerDependencies + @pnpm/exe.* 平台包），主文档
  // 才是项目锁。js-yaml load() 的单文档解析在此抛「expected a single document
  // in the stream, but found more」。loadAll 拆文档后按 top-level 键合并（对象段
  // 逐键并集、后文档优先；清单消费只走 importers/snapshots 的依赖组，自管理段
  // 的 packageManagerDependencies 组不在读取面）。单文档锁file（node_modules/
  // .pnpm/lock.yaml）退化为该单对象，行为不变。
  const mergeLockDocuments = (documents) =>
    documents.filter(Boolean).reduce((merged, document) => {
      const result = { ...merged };
      for (const [key, value] of Object.entries(document)) {
        const mergeable =
          merged[key] &&
          value &&
          typeof merged[key] === 'object' &&
          typeof value === 'object' &&
          !Array.isArray(merged[key]) &&
          !Array.isArray(value);
        result[key] = mergeable ? { ...merged[key], ...value } : value;
      }
      return result;
    }, {});
  const lockBytes = readFileSync(path.join(rootDir, 'pnpm-lock.yaml'));
  const installedFile = 'node_modules/.pnpm/lock.yaml';
  const installedBytes = existsSync(path.join(rootDir, installedFile))
    ? readFileSync(path.join(rootDir, installedFile))
    : undefined;
  const lock = mergeLockDocuments(parseAllYaml(lockBytes.toString('utf8')));
  const installedLock = installedBytes
    ? mergeLockDocuments(parseAllYaml(installedBytes.toString('utf8')))
    : lock;
  // Hoisted installations can lack this virtual-store metadata. The declared
  // graph still checks every physically resolved package/version; never invent
  // an installed lock or describe the two inputs as byte-identical.
  const result = buildInventory({
    rootDir,
    lock,
    installedLock,
    hoisted: !installedBytes,
    extraProjects: readAdditionalProjects(rootDir),
  });
  if (!installedBytes)
    result.inventory.metadata.diagnostics.push({
      code: 'installed-lock-unavailable',
      file: installedFile,
    });
  result.inventory.metadata.lockfile = {
    file: 'pnpm-lock.yaml',
    sha256: hash(lockBytes),
    installedFile: installedBytes ? installedFile : null,
    installedSha256: installedBytes ? hash(installedBytes) : null,
    byteIdentical: installedBytes ? lockBytes.equals(installedBytes) : null,
  };
  // Keep renderer bundle slim: Electron's 19.5 MB LICENSES.chromium.html stays on disk
  // and is read on demand by main-process IPC (`credits:read-electron-notice`).
  const electronNoticePointer = {
    storage: 'main-ipc',
    ipcChannel: 'credits:read-electron-notice',
    originalFile: 'LICENSES/electron/LICENSES.chromium.html',
    noticesById: {},
  };
  const outputs = new Map([
    [`${DATA}/openSourceCredits.json`, Buffer.from(json(result.inventory))],
    [`${DATA}/openSourceElectronCredits.json`, Buffer.from(json(electronNoticePointer))],
    ['LICENSES/electron/LICENSES.chromium.html', result.electronHtml],
  ]);
  const optionalOnlyPackageIds = collectOptionalOnlyPackageIds(rootDir, lock, installedLock);
  const crossPlatformFresh =
    !force &&
    isCommittedOutputCrossPlatformFresh(rootDir, {
      freshInventory: result.inventory,
      freshElectronHtml: result.electronHtml,
      outputs,
      optionalOnlyPackageIds,
    });
  if (!crossPlatformFresh) {
    // Prepare every input before touching outputs: an unreadable notice must not
    // overwrite the previously generated inventory with partial contents.
    publishGeneratedFiles(rootDir, outputs, check);
  }
  return {
    packageCount: result.inventory.packages.length,
    runtimeCount: result.inventory.packages.filter((item) => item.scope === 'runtime').length,
    developmentCount: result.inventory.packages.filter((item) => item.scope === 'development')
      .length,
    electronProjectCount: result.inventory.metadata.electron.projectCount,
    diagnosticCount: result.inventory.metadata.diagnostics.length,
    checked: check,
  };
}

function isCliEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    return (
      realpathSync(path.resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isCliEntrypoint()) {
  try {
    const args = process.argv.slice(2);
    if (
      args.some(
        (argument) => argument !== '--check' && argument !== '--force' && argument !== '--if-stale',
      )
    ) {
      throw new Error(
        'Usage: node scripts/generate-open-source-credits.mjs [--check] [--force] [--if-stale]',
      );
    }
    console.log(
      JSON.stringify(
        generate(ROOT, args.includes('--check'), {
          force: args.includes('--force'),
          ifStale: args.includes('--if-stale'),
        }),
      ),
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
