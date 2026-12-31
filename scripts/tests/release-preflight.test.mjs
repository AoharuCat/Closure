import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runPreflightChecks } from '../release-preflight.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const tempDirs = [];

function writeFixtureFile(root, rel, content) {
  const full = path.join(root, rel);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

function createValidFixture(overrides = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-preflight-'));
  tempDirs.push(dir);
  const version = overrides.version ?? '0.5.4';
  const electron = overrides.electron ?? '45.8.2';
  const files = {
    'package.json': JSON.stringify({ version }),
    'apps/desktop/client/shell/package.json': JSON.stringify({
      version,
      devDependencies: { electron: `^${electron}` },
    }),
    'README.md': [
      `![Version](https://img.shields.io/badge/version-v${version}-2ea44f.svg)`,
      `![Electron](https://img.shields.io/badge/Electron-${electron}-47848F.svg)`,
      `https://github.com/AoharuCat/Closure`,
      `Closure-Setup-${version}.exe`,
      `Closure-Full-Setup-${version}.exe`,
      `Closure-portable-v${version}-win-x64.zip`,
      `### 已交付（截至 \`v${version}\`）`,
    ].join('\n'),
    'README.en.md': [
      `![Version](https://img.shields.io/badge/version-v${version}-2ea44f.svg)`,
      `![Electron](https://img.shields.io/badge/Electron-${electron}-47848F.svg)`,
      `https://github.com/AoharuCat/Closure`,
      `Closure-Setup-${version}.exe`,
      `Closure-Full-Setup-${version}.exe`,
      `Closure-portable-v${version}-win-x64.zip`,
      `### Delivered (up to \`v${version}\`)`,
    ].join('\n'),
    'CONTRIBUTING.md': [
      `https://github.com/AoharuCat/Closure`,
      `基于 Electron \`${electron}\` 构建`,
      `Closure-Setup-${version}.exe`,
      `Closure-Full-Setup-${version}.exe`,
    ].join('\n'),
    'SECURITY.md': 'https://github.com/AoharuCat/Closure',
    'CHANGELOG.md': [
      '## [Unreleased]',
      `## [${version}] — 2026-12-31`,
      '### 新功能 / New Features',
      '- 新增功能',
      '### 修复 / Fixed',
      '- 修复问题',
      '---',
      '### New Features',
      '- Added feature',
      '### Fixed',
      '- Fixed issue',
    ].join('\n'),
    '.github/ISSUE_TEMPLATE/config.yml': 'url: https://github.com/AoharuCat/Closure',
    'docs/deployment/windows-installer.md': 'https://github.com/AoharuCat/Closure',
    'docs/guides/快速上手与安装指南.md': [
      `Closure-Setup-${version}.exe`,
      `Closure-Full-Setup-${version}.exe`,
      '离线 MinerU 支持应用内一键安装。',
    ].join('\n'),
    'apps/desktop/client/shell/electron-builder.yml':
      'mac:\n  entitlements: build/entitlements.mac.plist\n  entitlementsInherit: build/entitlements.mac.inherit.plist\n',
    'apps/desktop/client/shell/electron-builder.lite.yml':
      'mac:\n  entitlements: build/entitlements.mac.plist\n  entitlementsInherit: build/entitlements.mac.inherit.plist\n',
    'apps/desktop/client/shell/electron-builder.portable.yml': 'owner: AoharuCat',
    'apps/desktop/client/shell/electron-builder.portable.lite.yml': 'owner: AoharuCat',
    'apps/desktop/client/shell/main/ipc/updateIpc.ts': 'export const repo = "AoharuCat";',
    'apps/desktop/client/ui/src/shared/components/settings/AboutSettingsPage.tsx':
      'export const url = "https://github.com/AoharuCat/Closure";',
    'apps/desktop/client/shell/build/entitlements.mac.plist': '<plist><dict></dict></plist>',
    'apps/desktop/client/shell/build/entitlements.mac.inherit.plist':
      '<plist><dict></dict></plist>',
    ...overrides.files,
  };
  for (const [rel, content] of Object.entries(files)) {
    writeFixtureFile(dir, rel, content);
  }
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('release-preflight version parity checks', () => {
  it('passes when all in-repo surfaces match rootVersion and electronVersion', () => {
    const dir = createValidFixture();
    const res = runPreflightChecks(dir, { skipSanitized: true, skipGitClean: true });
    assert.deepEqual(res.fail, []);
    assert.equal(res.rootVersion, '0.5.4');
    assert.equal(res.electronVersion, '45.8.2');
  });

  it('fails when README.md or README.en.md drifts on badge, Electron, or installer filename', () => {
    const dir = createValidFixture({
      files: {
        'README.md':
          'version-v0.5.2-2ea44f Electron-45.6.1-47848F Closure-Setup-0.5.2.exe ### 已交付（截至 `v0.5.2`）',
        'README.en.md':
          'version-v0.5.4-2ea44f Electron-45.8.2-47848F Closure-Setup-0.5.4.exe Closure-Full-Setup-0.5.4.exe Closure-portable-v0.5.2-win-x64.zip ### Delivered (up to `v0.5.4`)',
      },
    });
    const res = runPreflightChecks(dir, { skipSanitized: true, skipGitClean: true });
    assert.ok(res.fail.some((m) => m.includes('README.md: 版本徽章未对齐')));
    assert.ok(res.fail.some((m) => m.includes('README.md: Electron 徽章未对齐')));
    assert.ok(res.fail.some((m) => m.includes('README.md: 残留陈旧安装包文件名')));
    assert.ok(
      res.fail.some((m) =>
        m.includes('README.en.md: 缺少当前版本安装包文件名 Closure-portable-v0.5.4-win-x64.zip'),
      ),
    );
  });

  it('fails when CHANGELOG.md misses the current version or English headings', () => {
    const missingEn = createValidFixture({
      files: {
        'CHANGELOG.md': '## [Unreleased]\n## [0.5.4] — 2026-12-31\n### 新功能 / New Features\n- x',
      },
    });
    const resEn = runPreflightChecks(missingEn, { skipSanitized: true, skipGitClean: true });
    assert.ok(resEn.fail.some((m) => m.includes('CHANGELOG 0.5.4 条目缺少英文分区')));

    const staleVer = createValidFixture({
      files: {
        'CHANGELOG.md':
          '## [Unreleased]\n## [0.5.3] — 2026-12-23\n### 新功能 / New Features\n- 提到 0.5.4 但标题仍是旧版\n### New Features\n- Mentions 0.5.4 in body only',
      },
    });
    const resVer = runPreflightChecks(staleVer, { skipSanitized: true, skipGitClean: true });
    assert.ok(resVer.fail.some((m) => m.includes('CHANGELOG 最新发布条目不含当前版本 0.5.4')));
  });

  it('catches stale portable, macOS, Linux artifacts and stale Electron versions', () => {
    const dir = createValidFixture({
      files: {
        'README.md': [
          'version-v0.5.4-2ea44f Electron-45.8.2-47848F',
          'Closure-Setup-0.5.4.exe Closure-Full-Setup-0.5.4.exe Closure-portable-v0.5.4-win-x64.zip',
          'Closure-portable-v0.5.2-win-x64.zip Closure-0.5.3-mac-arm64.dmg Closure-0.5.0-linux-x86_64.AppImage',
          '### 已交付（截至 `v0.5.4`）',
        ].join('\n'),
        'CONTRIBUTING.md':
          'https://github.com/AoharuCat/Closure\nElectron `45.8.2` (old Electron `45.6.1`)\nClosure-Setup-0.5.4.exe',
        'docs/deployment/windows-installer.md':
          'https://github.com/AoharuCat/Closure\nClosure-Full-Portable-v0.5.0-win-x64.7z.001',
      },
    });
    const res = runPreflightChecks(dir, { skipSanitized: true, skipGitClean: true });
    assert.ok(
      res.fail.some(
        (m) =>
          m.includes('README.md: 残留陈旧安装包文件名') &&
          m.includes('Closure-portable-v0.5.2-win-x64.zip') &&
          m.includes('Closure-0.5.3-mac-arm64.dmg') &&
          m.includes('Closure-0.5.0-linux-x86_64.AppImage'),
      ),
    );
    assert.ok(res.fail.some((m) => m.includes('CONTRIBUTING.md: 残留陈旧 Electron 版本 45.6.1')));
    assert.ok(
      res.fail.some((m) =>
        m.includes('docs/deployment/windows-installer.md: 残留陈旧安装包文件名'),
      ),
    );
  });

  it('marks owner/repo check failed when a listed file is missing', () => {
    const dir = createValidFixture();
    rmSync(path.join(dir, 'SECURITY.md'));
    const res = runPreflightChecks(dir, { skipSanitized: true, skipGitClean: true });
    assert.ok(res.fail.some((m) => m.includes('文件缺失: SECURITY.md')));
    assert.ok(!res.ok.some((m) => m.includes('owner/repo 散抄点一致')));
  });

  it('fails when CONTRIBUTING.md or quickstart guide drifts or claims bundled MinerU', () => {
    const dir = createValidFixture({
      files: {
        'CONTRIBUTING.md':
          'https://github.com/AoharuCat/Closure\nElectron `45.6.1`\nClosure-Setup-0.5.0.exe',
        'docs/guides/快速上手与安装指南.md':
          'Closure-Setup-0.5.0.exe Closure-Full-Setup-0.5.4.exe 随包本地 `MinerU` 离线解析',
      },
    });
    const res = runPreflightChecks(dir, { skipSanitized: true, skipGitClean: true });
    assert.ok(res.fail.some((m) => m.includes('CONTRIBUTING.md: 未匹配 Electron 45.8.2')));
    assert.ok(res.fail.some((m) => m.includes('CONTRIBUTING.md: 残留陈旧安装包文件名')));
    assert.ok(res.fail.some((m) => m.includes('快速上手与安装指南.md: 缺少当前版本安装包文件名')));
    assert.ok(res.fail.some((m) => m.includes('随包本地 MinerU')));
  });

  it('passes against the real Closure repository', () => {
    const res = runPreflightChecks(REPO_ROOT, { skipSanitized: true, skipGitClean: true });
    assert.deepEqual(res.fail, []);
    assert.ok(res.ok.length >= 6);
  });
});
