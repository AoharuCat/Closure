#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const requireFromRoot = createRequire(path.join(repoRoot, 'package.json'));
const turboCli = path.join(
  path.dirname(requireFromRoot.resolve('turbo/package.json')),
  'bin',
  'turbo',
);

const rawArgs = process.argv.slice(2);
const extraArgs = rawArgs[0] === '--' ? rawArgs.slice(1) : rawArgs;

const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
const pmNames = process.platform === 'win32' ? ['pnpm.exe', 'pnpm.cmd'] : ['pnpm'];
const hasPnpm = (process.env[pathKey] ?? '')
  .split(path.delimiter)
  .some((dir) => dir && pmNames.some((name) => fs.existsSync(path.join(dir, name))));

const env = { ...process.env };
let shimDir;
if (!hasPnpm && process.platform === 'win32') {
  shimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-pnpm-'));
  const pm = process.env.npm_execpath;
  const command = pm
    ? pm.toLowerCase().endsWith('.exe')
      ? `"${pm}"`
      : `"${process.execPath}" "${pm}"`
    : 'corepack pnpm';
  fs.writeFileSync(path.join(shimDir, 'pnpm.cmd'), `@echo off\r\n${command} %*\r\n`);
  env[pathKey] = `${shimDir}${path.delimiter}${env[pathKey] ?? ''}`;
}

try {
  execFileSync(process.execPath, [turboCli, 'run', 'build', ...extraArgs], {
    cwd: repoRoot,
    stdio: 'inherit',
    env,
  });
} catch (error) {
  process.exitCode = typeof error?.status === 'number' ? error.status : 1;
} finally {
  if (shimDir) fs.rmSync(shimDir, { recursive: true, force: true });
}
