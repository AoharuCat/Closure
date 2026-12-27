#!/usr/bin/env node
/**
 * Configure local Git to use the repository's `.githooks` directory.
 * Usage: node scripts/setup-git-hooks.mjs  (or `pnpm hooks:install`)
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hookFiles = ['pre-commit', 'commit-msg'];

execFileSync('git', ['config', 'core.hooksPath', '.githooks'], {
  cwd: repoRoot,
  stdio: 'inherit',
});

if (process.platform !== 'win32') {
  for (const name of hookFiles) {
    const hookPath = path.join(repoRoot, '.githooks', name);
    if (existsSync(hookPath)) chmodSync(hookPath, 0o755);
  }
}

const activePath = execFileSync('git', ['config', '--get', 'core.hooksPath'], {
  cwd: repoRoot,
  encoding: 'utf8',
}).trim();

process.stdout.write(`[hooks:install] core.hooksPath=${activePath}\n`);
