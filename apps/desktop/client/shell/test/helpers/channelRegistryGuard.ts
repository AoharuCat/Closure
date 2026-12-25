import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { expect } from 'vitest';

const ALLOWED_MANIFEST_SPEC_RE = /^\.\/manifests\/[A-Za-z0-9_-]+\.manifest$/;

/**
 * Guard 1: `channelRegistry.ts` MUST stay zero-external-dependency / Zod-free for sandboxed preload.
 * Only `./manifests/*.manifest` runtime leaf imports (or `type` imports) are allowed in `channelRegistry.ts`,
 * and every `manifests/*.manifest.ts` must have 0 non-type-only imports.
 */
export function assertChannelRegistryManifestPurity(repoRoot: string, registryPath: string): void {
  const registrySrc = readFileSync(registryPath, 'utf8');
  const registrySf = ts.createSourceFile(
    'channelRegistry.ts',
    registrySrc,
    ts.ScriptTarget.Latest,
    true,
  );
  const illegalRegistryImports: string[] = [];
  for (const stmt of registrySf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const isTypeOnly = Boolean(stmt.importClause?.isTypeOnly);
      if (!isTypeOnly && !ALLOWED_MANIFEST_SPEC_RE.test(stmt.moduleSpecifier.text)) {
        illegalRegistryImports.push(stmt.moduleSpecifier.text);
      }
    } else if (
      ts.isExportDeclaration(stmt) &&
      stmt.moduleSpecifier &&
      ts.isStringLiteral(stmt.moduleSpecifier) &&
      !stmt.isTypeOnly
    ) {
      illegalRegistryImports.push(`re-export:${stmt.moduleSpecifier.text}`);
    }
  }
  expect(
    illegalRegistryImports,
    'channelRegistry.ts may only import ./manifests/*.manifest at runtime',
  ).toEqual([]);

  const manifestsDir = resolve(repoRoot, 'packages/shared-contracts/src/ipc/manifests');
  const manifestFiles = readdirSync(manifestsDir)
    .filter((f) => f.endsWith('.manifest.ts'))
    .sort();
  expect(manifestFiles.length).toBeGreaterThanOrEqual(10);
  for (const mf of manifestFiles) {
    const mSrc = readFileSync(resolve(manifestsDir, mf), 'utf8');
    expect(mSrc, `${mf} must contain zero non-type-only imports`).not.toMatch(
      /^\s*(import|export)\s+(?!type\b)[\s\S]*?\bfrom\s+['"]/m,
    );
    expect(mSrc, `${mf} must contain zero side-effect imports`).not.toMatch(/^\s*import\s+['"]/m);
  }
}
