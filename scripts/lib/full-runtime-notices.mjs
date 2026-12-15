import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const NOTICE_DOC_RE =
  /^(?:license(?:\.[^/]+)?|thirdpartynotices(?:\.[^/]+)?|notice(?:\.[^/]+)?|copying(?:\.[^/]+)?)$/i;

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function normalizeDeclaredLicense(pkgJson) {
  if (typeof pkgJson.license === 'string' && pkgJson.license.trim()) {
    return pkgJson.license.trim();
  }
  if (
    pkgJson.license &&
    typeof pkgJson.license === 'object' &&
    typeof pkgJson.license.type === 'string'
  ) {
    return pkgJson.license.type.trim();
  }
  if (Array.isArray(pkgJson.licenses) && pkgJson.licenses.length > 0) {
    return pkgJson.licenses
      .map((item) => (typeof item === 'string' ? item : item?.type))
      .filter(Boolean)
      .join(' OR ');
  }
  return 'UNKNOWN';
}

function selectPackageNoticeFiles(pkg) {
  const topLevel = pkg.files.filter((f) => !f.pkgRelPath.includes('/'));
  const selected = topLevel.filter((f) => NOTICE_DOC_RE.test(f.pkgRelPath));

  // Preserve README.md for packages with no top-level LICENSE (e.g., guid-typescript)
  // and versions.json for sharp native libvips provenance.
  const readme = topLevel.find((f) => /^readme\.md$/i.test(f.pkgRelPath));
  if (
    readme &&
    (selected.length === 0 ||
      pkg.name.startsWith('onnxruntime-') ||
      pkg.name.startsWith('@img/sharp-'))
  ) {
    selected.push(readme);
  }
  const versionsJson = topLevel.find((f) => f.pkgRelPath === 'versions.json');
  if (versionsJson) {
    selected.push(versionsJson);
  }

  selected.sort((a, b) => (a.pkgRelPath < b.pkgRelPath ? -1 : a.pkgRelPath > b.pkgRelPath ? 1 : 0));
  return selected;
}

/**
 * Generates `local-embedding/notices/embedding-runtime-win32-x64/` deterministically
 * from the verified `local-embedding/runtime/node_modules` tree.
 */
export function generateEmbeddingRuntimeNotices({ runtimeRoot, noticesRoot, runtimeManifest }) {
  const bundleDir = path.join(noticesRoot, `embedding-runtime-${runtimeManifest.targetKey}`);
  rmSync(bundleDir, { recursive: true, force: true });
  mkdirSync(bundleDir, { recursive: true });

  const packageEntries = [];
  let copiedDocs = 0;

  for (const pkg of runtimeManifest.packages) {
    const pkgJsonRel = `node_modules/${pkg.name}/package.json`;
    const pkgJsonAbs = path.join(runtimeRoot, ...pkgJsonRel.split('/'));
    if (!existsSync(pkgJsonAbs)) {
      throw new Error(`Missing verified package.json for notices: ${pkgJsonRel}`);
    }
    const pkgJsonBuf = readFileSync(pkgJsonAbs);
    const pkgJson = JSON.parse(pkgJsonBuf.toString('utf8'));
    const declaredLicense = normalizeDeclaredLicense(pkgJson);

    const docEntries = [];
    for (const file of selectPackageNoticeFiles(pkg)) {
      const srcAbs = path.join(runtimeRoot, ...file.runtimeRelPath.split('/'));
      if (!existsSync(srcAbs)) {
        throw new Error(`Missing verified notice file: ${file.runtimeRelPath}`);
      }
      const relDoc = `packages/${file.runtimeRelPath}`;
      const dstAbs = path.join(bundleDir, ...relDoc.split('/'));
      mkdirSync(path.dirname(dstAbs), { recursive: true });
      copyFileSync(srcAbs, dstAbs);
      copiedDocs += 1;
      docEntries.push({
        relative: relDoc,
        bytes: file.size,
        sha256: file.sha256,
      });
    }

    packageEntries.push({
      id: `${pkg.name}@${pkg.version}`,
      name: pkg.name,
      version: pkg.version,
      placement: `node_modules/${pkg.name}`,
      declaredLicense,
      packageJson: {
        runtimeRelative: pkgJsonRel,
        bytes: pkgJsonBuf.length,
        sha256: sha256Buffer(pkgJsonBuf),
      },
      documents: docEntries,
    });
  }

  const indexJson = {
    kind: 'closure-cloud-windows-runtime-notices/1',
    catalogVersions: runtimeManifest.versions,
    embeddingRuntimeFilesCount: runtimeManifest.files.length,
    ortComponentFilesCount: runtimeManifest.ortComponentFilesCount,
    packageCount: packageEntries.length,
    outsideRuntime: true,
    packages: packageEntries,
  };
  writeFileSync(
    path.join(bundleDir, 'INDEX.json'),
    `${JSON.stringify(indexJson, null, 2)}\n`,
    'utf8',
  );

  const noticeLines = [
    `CLOSURE — ${runtimeManifest.targetKey.toUpperCase()} EMBEDDING RUNTIME NOTICES`,
    `Scope: ${packageEntries.length} exact top-level placements matching runtimeCatalog.json ` +
      `(${runtimeManifest.files.length} files; onnxruntime-node@${runtimeManifest.versions.ort} + ` +
      `@huggingface/transformers@${runtimeManifest.versions.transformers} + sharp@${runtimeManifest.versions.sharp}).`,
    'Keep notices beside runtime/ and outside asar.',
    '',
    ...packageEntries.map((p) => `${p.id} | ${p.placement} | declared ${p.declaredLicense}`),
    '',
  ];
  writeFileSync(path.join(bundleDir, 'NOTICE.txt'), noticeLines.join('\n'), 'utf8');

  const indexMd = [
    `# Closure Embedding Runtime Notices (${runtimeManifest.targetKey})`,
    '',
    `- Packages: ${packageEntries.length}`,
    `- Cataloged runtime files: ${runtimeManifest.files.length}`,
    `- Copied notice documents: ${copiedDocs}`,
    '',
    '| Package | Declared License | Documents |',
    '| :--- | :--- | :--- |',
    ...packageEntries.map(
      (p) =>
        `| \`${p.id}\` | ${p.declaredLicense} | ${p.documents.map((d) => `\`${d.relative}\``).join(', ') || '—'} |`,
    ),
    '',
  ];
  writeFileSync(path.join(bundleDir, 'INDEX.md'), indexMd.join('\n'), 'utf8');

  return {
    bundleDir,
    packageCount: packageEntries.length,
    copiedDocs,
  };
}
