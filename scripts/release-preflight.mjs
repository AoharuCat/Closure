#!/usr/bin/env node
// ── 发布预检（release-preflight）──
// 发布 v* tag 前的机械门：把「同一事实多处散抄」类不同步错误变成脚本检查。
// 用法：node scripts/release-preflight.mjs   （全部通过 exit 0；任一失败 exit 1）
// 纪律：新增含 owner/version 等散抄事实的文件时，同步加进下面的检查清单数组。
import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanWorktree } from './check-sanitized.mjs';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SLUG_FILES = [
  'README.md',
  'README.en.md',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'CHANGELOG.md',
  'package.json',
  '.github/ISSUE_TEMPLATE/config.yml',
  'docs/deployment/windows-installer.md',
  'apps/desktop/client/shell/electron-builder.yml',
  'apps/desktop/client/shell/electron-builder.lite.yml',
  'apps/desktop/client/shell/electron-builder.portable.yml',
  'apps/desktop/client/shell/electron-builder.portable.lite.yml',
  'apps/desktop/client/shell/main/ipc/updateIpc.ts',
  'apps/desktop/client/ui/src/shared/components/settings/AboutSettingsPage.tsx',
];
const SLUG_RE = /github\.com\/([\w.-]+)\/Closure/gi;
const EXPECTED_OWNER = 'AoharuCat';

const MAC_ENTITLEMENTS_FILES = [
  'apps/desktop/client/shell/build/entitlements.mac.plist',
  'apps/desktop/client/shell/build/entitlements.mac.inherit.plist',
];
const MAC_BUILDER_CONFIGS = [
  'apps/desktop/client/shell/electron-builder.yml',
  'apps/desktop/client/shell/electron-builder.lite.yml',
];

const ARTIFACT_VER_RE =
  /Closure-(?:(?:Full-)?Setup-(\d+\.\d+\.\d+)(?:-[\w.-]+)?\.exe|(?:Full-)?[Pp]ortable-v(\d+\.\d+\.\d+)-[\w.-]+|(\d+\.\d+\.\d+)-(?:mac|linux)-[\w.-]+)/g;
const ELECTRON_VER_RE = /Electron\s+`?(\d+\.\d+\.\d+)`?(?![\d.])/g;
const FALSE_FULL_MINERU_RE = /随包本地\s*`?MinerU`?/;

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function makeVersionRe(version) {
  return new RegExp(`(?<![\\d.])${escapeRegExp(version)}(?![\\d.])`);
}

function extractTopLevelYamlSection(content, sectionName) {
  const lines = content.split(/\r?\n/);
  const headerRe = new RegExp(`^${sectionName}:\\s*(?:#.*)?$`);
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (headerRe.test(lines[i])) {
      start = i + 1;
      break;
    }
  }
  if (start < 0) return '';
  const body = [];
  for (let i = start; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^[A-Za-z_][\w-]*:/.test(line)) break;
    body.push(line);
  }
  return body.join('\n');
}

function checkStaleInstallers(rel, text, rootVersion, fail) {
  const stale = new Set();
  for (const match of text.matchAll(ARTIFACT_VER_RE)) {
    const foundVer = match[1] ?? match[2] ?? match[3];
    if (foundVer !== rootVersion) stale.add(match[0]);
  }
  if (stale.size > 0) {
    fail.push(`${rel}: 残留陈旧安装包文件名 ${[...stale].join(', ')}（应为 ${rootVersion}）`);
    return false;
  }
  return true;
}

/**
 * 执行全部发布预检。返回 { rootVersion, electronVersion, ok, fail }。
 * @param {string} rootDir 仓库根目录
 * @param {{ skipSanitized?: boolean; skipGitClean?: boolean }} [options]
 */
export function runPreflightChecks(rootDir = DEFAULT_ROOT, options = {}) {
  const { skipSanitized = false, skipGitClean = false } = options;
  const fail = [];
  const ok = [];
  const fileCache = new Map();

  function read(rel) {
    if (fileCache.has(rel)) return fileCache.get(rel);
    const p = path.join(rootDir, rel);
    if (!existsSync(p)) {
      fail.push(`文件缺失: ${rel}`);
      fileCache.set(rel, null);
      return null;
    }
    const text = readFileSync(p, 'utf8');
    fileCache.set(rel, text);
    return text;
  }

  function readJson(rel) {
    const text = read(rel);
    if (text === null) return null;
    try {
      return JSON.parse(text);
    } catch {
      fail.push(`package.json unreadable: ${rel}`);
      return null;
    }
  }

  // ── 1. 版本一致（根 + shell）与 Electron 版本真源 ──
  const rootPkg = readJson('package.json');
  const shellPkg = readJson('apps/desktop/client/shell/package.json');
  const rootVersion =
    typeof rootPkg?.version === 'string' && rootPkg.version !== '' ? rootPkg.version : null;
  const shellVersion =
    typeof shellPkg?.version === 'string' && shellPkg.version !== '' ? shellPkg.version : null;

  if (rootPkg !== null && rootVersion === null) {
    fail.push('package.json version unreadable: package.json');
  }
  if (shellPkg !== null && shellVersion === null) {
    fail.push('package.json version unreadable: apps/desktop/client/shell/package.json');
  }
  if (rootVersion !== null && shellVersion !== null) {
    if (rootVersion === shellVersion) {
      ok.push(`版本一致: ${rootVersion}（根 + shell）`);
    } else {
      fail.push(
        `版本不一致: 根 ${rootVersion} vs shell ${shellVersion}（跑 node scripts/set-version.mjs <版号>）`,
      );
    }
  }

  const rawElectron = shellPkg?.devDependencies?.electron;
  const electronVersion =
    typeof rawElectron === 'string' && rawElectron.trim() !== ''
      ? rawElectron.trim().replace(/^[~^]/, '')
      : null;
  if (shellPkg !== null && electronVersion === null) {
    fail.push('apps/desktop/client/shell/package.json 缺少 devDependencies.electron');
  } else if (electronVersion !== null) {
    ok.push(`Electron 真源版本: ${electronVersion}`);
  }

  // ── 2. owner/repo 散抄点全部一致 ──
  let slugOk = true;
  for (const rel of SLUG_FILES) {
    const text = read(rel);
    if (text === null) {
      slugOk = false;
      continue;
    }
    const owners = [...text.matchAll(SLUG_RE)].map((m) => m[1]);
    const stale = owners.filter((o) => o !== EXPECTED_OWNER);
    if (stale.length > 0) {
      slugOk = false;
      fail.push(
        `${rel}: 陈旧 owner 引用 ${[...new Set(stale)].join(', ')}（应为 ${EXPECTED_OWNER}）`,
      );
    }
    const bare = [...text.matchAll(/github\.com\/([A-Za-z0-9_.-]+)(?![/\w.-])/g)].map((m) => m[1]);
    const staleBare = bare.filter(
      (owner) =>
        owner !== EXPECTED_OWNER &&
        !['settings', 'features', 'orgs', 'sponsors', 'pricing', 'about', 'security'].includes(
          owner.toLowerCase(),
        ),
    );
    if (staleBare.length > 0) {
      slugOk = false;
      fail.push(`${rel}: 残留非预期 GitHub 裸 profile 链接 ${[...new Set(staleBare)].join(', ')}`);
    }
  }
  if (slugOk) {
    ok.push(`owner/repo 散抄点一致（${SLUG_FILES.length} 文件 → ${EXPECTED_OWNER}/Closure）`);
  }

  // ── 3. 全仓文档版本对齐（README / README.en / CONTRIBUTING / 安装指南）──
  if (rootVersion !== null && electronVersion !== null) {
    const verRe = makeVersionRe(rootVersion);
    const verBadgeRe = new RegExp(`version-v${escapeRegExp(rootVersion)}(?![\\d.])`);
    const electronBadgeRe = new RegExp(`Electron-${escapeRegExp(electronVersion)}(?![\\d.])`);
    const expectedArtifacts = [
      `Closure-Setup-${rootVersion}.exe`,
      `Closure-Full-Setup-${rootVersion}.exe`,
      `Closure-portable-v${rootVersion}-win-x64.zip`,
    ];

    let readmeOk = true;
    for (const rel of ['README.md', 'README.en.md']) {
      const text = read(rel);
      if (text === null) {
        readmeOk = false;
        continue;
      }
      if (!verBadgeRe.test(text)) {
        readmeOk = false;
        fail.push(`${rel}: 版本徽章未对齐 version-v${rootVersion}`);
      }
      if (!electronBadgeRe.test(text)) {
        readmeOk = false;
        fail.push(`${rel}: Electron 徽章未对齐 Electron-${electronVersion}`);
      }
      for (const artifact of expectedArtifacts) {
        if (!text.includes(artifact)) {
          readmeOk = false;
          fail.push(`${rel}: 缺少当前版本安装包文件名 ${artifact}`);
        }
      }
      if (!checkStaleInstallers(rel, text, rootVersion, fail)) readmeOk = false;
      const roadmapHeader = text.match(/^###\s*(?:已交付|Delivered).*$/m)?.[0] ?? '';
      if (!roadmapHeader || !verRe.test(roadmapHeader)) {
        readmeOk = false;
        fail.push(`${rel}: 路线图已交付标题未包含 v${rootVersion}`);
      }
    }
    if (readmeOk) {
      ok.push(`README / README.en 版本、徽章、安装包与路线图对齐 ${rootVersion}`);
    }

    let contribOk = true;
    const contribText = read('CONTRIBUTING.md');
    if (contribText === null) {
      contribOk = false;
    } else {
      const contribElectronRe = new RegExp(
        `Electron\\s+\`?${escapeRegExp(electronVersion)}\`?(?![\\d.])`,
      );
      if (!contribElectronRe.test(contribText)) {
        contribOk = false;
        fail.push(`CONTRIBUTING.md: 未匹配 Electron ${electronVersion}`);
      }
      const staleElectrons = new Set();
      for (const match of contribText.matchAll(ELECTRON_VER_RE)) {
        if (match[1] !== electronVersion) staleElectrons.add(match[1]);
      }
      if (staleElectrons.size > 0) {
        contribOk = false;
        fail.push(
          `CONTRIBUTING.md: 残留陈旧 Electron 版本 ${[...staleElectrons].join(', ')}（应为 ${electronVersion}）`,
        );
      }
      const liteSetup = `Closure-Setup-${rootVersion}.exe`;
      if (!contribText.includes(liteSetup)) {
        contribOk = false;
        fail.push(`CONTRIBUTING.md: 缺少当前版本安装包文件名 ${liteSetup}`);
      }
      if (!checkStaleInstallers('CONTRIBUTING.md', contribText, rootVersion, fail)) {
        contribOk = false;
      }
    }
    if (contribOk) {
      ok.push(`CONTRIBUTING.md Electron 与安装包版本对齐 ${rootVersion}`);
    }

    let guideOk = true;
    const guideRel = 'docs/guides/快速上手与安装指南.md';
    const guideText = read(guideRel);
    if (guideText === null) {
      guideOk = false;
    } else {
      for (const artifact of [
        `Closure-Setup-${rootVersion}.exe`,
        `Closure-Full-Setup-${rootVersion}.exe`,
      ]) {
        if (!guideText.includes(artifact)) {
          guideOk = false;
          fail.push(`${guideRel}: 缺少当前版本安装包文件名 ${artifact}`);
        }
      }
      if (!checkStaleInstallers(guideRel, guideText, rootVersion, fail)) guideOk = false;
      if (FALSE_FULL_MINERU_RE.test(guideText)) {
        guideOk = false;
        fail.push(`${guideRel}: 残留与 Option A 冲突的「随包本地 MinerU」表述`);
      }
    }
    if (guideOk) {
      ok.push(`${guideRel} 安装包版本与 Option A 打包口径一致`);
    }

    const winInstRel = 'docs/deployment/windows-installer.md';
    const winInstText = read(winInstRel);
    if (winInstText !== null && checkStaleInstallers(winInstRel, winInstText, rootVersion, fail)) {
      ok.push(`${winInstRel} 无陈旧安装包文件名`);
    }
  }

  // ── 4. CHANGELOG 最新已发布条目含当前版本且双语齐全 ──
  const changelog = read('CHANGELOG.md');
  if (changelog !== null && rootVersion !== null) {
    const entries = changelog.split(/^## /m).slice(1);
    const latestRelease = entries.find((e) => !/^\[Unreleased\]/.test(e)) ?? '';
    const latestHeading = latestRelease.split(/\r?\n/, 1)[0] ?? '';
    const versionRe = makeVersionRe(rootVersion);
    const hasZh = /^### (?:新功能 \/ New Features|修复 \/ Fixed)\s*$/m.test(latestRelease);
    const hasEn = /^### (?:New Features|Fixed)\s*$/m.test(latestRelease);
    let changelogOk = true;
    if (!versionRe.test(latestHeading)) {
      changelogOk = false;
      fail.push(`CHANGELOG 最新发布条目不含当前版本 ${rootVersion}——发布前补条目`);
    }
    if (!hasZh) {
      changelogOk = false;
      fail.push(
        `CHANGELOG ${rootVersion} 条目缺少中文分区（### 新功能 / New Features 或 ### 修复 / Fixed）`,
      );
    }
    if (!hasEn) {
      changelogOk = false;
      fail.push(`CHANGELOG ${rootVersion} 条目缺少英文分区（### New Features 或 ### Fixed）`);
    }
    if (changelogOk) {
      ok.push(`CHANGELOG 最新发布条目含当前版本 ${rootVersion} 且中英双语分区齐全`);
    }
  }

  // ── 5. 公开仓脱敏扫描 ──
  if (!skipSanitized) {
    try {
      const { fileCount, findings } = scanWorktree(rootDir);
      if (findings.length === 0) {
        ok.push(`公开仓脱敏扫描通过（${fileCount} 个文件零敏感标识残留）`);
      } else {
        for (const item of findings) fail.push(`防泄漏扫描拦截: ${item}`);
      }
    } catch (err) {
      fail.push(`公开仓脱敏扫描执行失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // ── 5b. macOS entitlements 与 electron-builder*.yml mac: 引用一致性 ──
  let macEntOk = true;
  for (const rel of MAC_ENTITLEMENTS_FILES) {
    const content = read(rel);
    if (content === null) {
      macEntOk = false;
      continue;
    }
    if (
      !content.includes('<plist') ||
      !content.includes('<dict>') ||
      !content.includes('</plist>')
    ) {
      macEntOk = false;
      fail.push(`${rel}: 非法 Apple plist XML 结构`);
    }
    if (
      content.includes('com.apple.security.app-sandbox') ||
      content.includes('com.apple.security.cs.allow-dyld-environment-variables')
    ) {
      macEntOk = false;
      fail.push(`${rel}: 含禁止的 app-sandbox 或 allow-dyld-environment-variables 权限项`);
    }
  }
  for (const rel of MAC_BUILDER_CONFIGS) {
    const content = read(rel);
    if (content === null) {
      macEntOk = false;
      continue;
    }
    const macBlock = extractTopLevelYamlSection(content, 'mac');
    const entMatch = macBlock.match(/^\s+entitlements:\s*([^\r\n#]+)/m);
    const inheritMatch = macBlock.match(/^\s+entitlementsInherit:\s*([^\r\n#]+)/m);
    const entRef = entMatch?.[1]?.trim().replace(/^["']|["']$/g, '') ?? '';
    const inheritRef = inheritMatch?.[1]?.trim().replace(/^["']|["']$/g, '') ?? '';
    if (entRef !== 'build/entitlements.mac.plist') {
      macEntOk = false;
      fail.push(
        `${rel}: mac.entitlements 引用异常（actual="${entRef}", expected="build/entitlements.mac.plist"）`,
      );
    }
    if (inheritRef !== 'build/entitlements.mac.inherit.plist') {
      macEntOk = false;
      fail.push(
        `${rel}: mac.entitlementsInherit 引用异常（actual="${inheritRef}", expected="build/entitlements.mac.inherit.plist"）`,
      );
    }
  }
  if (macEntOk) {
    ok.push(
      `macOS entitlements 与 electron-builder*.yml mac: 引用一致（${MAC_ENTITLEMENTS_FILES.length} plist + ${MAC_BUILDER_CONFIGS.length} yml）`,
    );
  }

  // ── 6. 工作树干净（发布 tag 只认 HEAD）──
  if (!skipGitClean) {
    let gitOk = true;
    let dirty = '';
    try {
      dirty = execSync('git status --porcelain', { cwd: rootDir, encoding: 'utf8' });
    } catch {
      gitOk = false;
      fail.push('git status 执行失败');
    }
    if (gitOk && dirty !== '') {
      fail.push(
        `工作树不干净（${dirty.trim().split('\n').length} 项未提交）——发布 tag 只认 HEAD，先 commit`,
      );
    } else if (gitOk) {
      ok.push('工作树干净');
    }
  }

  return { rootVersion, electronVersion, ok, fail };
}

function printExternalReminder() {
  console.log('\n外部 6 面发布收口提醒：');
  console.log('  1. 全量 git log <prevTag>..HEAD 提交排查 → 对照补全 CHANGELOG.md');
  console.log('  2. README.md / README.en.md / CONTRIBUTING.md / 用户指南同步对齐');
  console.log('  3. package.json 与 openSourceCredits.json 核验一致');
  console.log('  4. GitHub Release 正文（与 CHANGELOG 镜像）及全部平台资产核对');
  console.log('  5. Closure-website（releases + 首页 + 文档 + gh-pages 线上实测）');
  console.log('  6. GitHub Issues / PRs 关联关闭与致谢收口');
}

const isMain =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const { rootVersion, ok, fail } = runPreflightChecks(DEFAULT_ROOT);
  console.log(`\n发布预检（目标版本 ${rootVersion ?? '未知'}）`);
  for (const line of ok) console.log(`  ✓ ${line}`);
  if (fail.length > 0) {
    for (const line of fail) console.error(`  ✗ ${line}`);
    console.error(`\n${fail.length} 项未过——修完再发布。`);
    printExternalReminder();
    process.exit(1);
  }
  console.log(`\n全部通过（${ok.length} 项）。`);
  printExternalReminder();
}
