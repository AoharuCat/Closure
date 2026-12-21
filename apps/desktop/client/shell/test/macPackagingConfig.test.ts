import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

const here = path.dirname(fileURLToPath(import.meta.url));
const shellRoot = path.resolve(here, '..');
const repoRoot = path.resolve(shellRoot, '../../../..');

interface BuilderExtraResource {
  from?: string;
  to?: string;
  filter?: string[];
}

interface BuilderYaml {
  asarUnpack?: string[];
  extraResources?: BuilderExtraResource[];
  win?: {
    extraResources?: BuilderExtraResource[];
  };
  mac?: {
    icon?: string;
    category?: string;
    hardenedRuntime?: boolean;
    gatekeeperAssess?: boolean;
    entitlements?: string;
    entitlementsInherit?: string;
    identity?: unknown;
    extendInfo?: Record<string, unknown>;
    target?: Array<{ target: string; arch: string[] }>;
  };
  dmg?: {
    sign?: boolean;
  };
}

describe('macOS packaging configs, entitlements, icon, scripts and CI/Release workflows', () => {
  it('all 4 electron-builder*.yml configs unpack .dylib and .metallib outside asar', () => {
    for (const file of [
      'electron-builder.yml',
      'electron-builder.lite.yml',
      'electron-builder.portable.yml',
      'electron-builder.portable.lite.yml',
    ]) {
      const cfg = parseYaml(readFileSync(path.join(shellRoot, file), 'utf8')) as BuilderYaml;
      expect(cfg.asarUnpack, `${file} must unpack **/*.dylib`).toContain('**/*.dylib');
      expect(cfg.asarUnpack, `${file} must unpack **/*.metallib`).toContain('**/*.metallib');
      expect(cfg.asarUnpack, `${file} must keep **/*.node`).toContain('**/*.node');
    }
  });

  it('electron-builder.yml and electron-builder.lite.yml configure Hardened Runtime, entitlements, extendInfo, dmg.sign=false and no hardcoded identity: null', () => {
    for (const file of ['electron-builder.yml', 'electron-builder.lite.yml']) {
      const cfg = parseYaml(readFileSync(path.join(shellRoot, file), 'utf8')) as BuilderYaml;
      expect(cfg.mac, `${file} missing mac section`).toBeDefined();
      const mac = cfg.mac!;

      expect(mac.hardenedRuntime).toBe(true);
      expect(mac.gatekeeperAssess).toBe(false);
      expect(mac.entitlements).toBe('build/entitlements.mac.plist');
      expect(mac.entitlementsInherit).toBe('build/entitlements.mac.inherit.plist');
      expect(existsSync(path.join(shellRoot, mac.entitlements!))).toBe(true);
      expect(existsSync(path.join(shellRoot, mac.entitlementsInherit!))).toBe(true);
      // Signing is controlled conditionally via CI/release env (-c.mac.identity=null when unsigned)
      expect(Object.prototype.hasOwnProperty.call(mac, 'identity')).toBe(false);

      expect(mac.extendInfo).toEqual(
        expect.objectContaining({
          LSMinimumSystemVersion: '12.0',
          NSHighResolutionCapable: true,
          NSSupportsAutomaticGraphicsSwitching: true,
          NSAppTransportSecurity: { NSAllowsLocalNetworking: true },
        }),
      );
      expect(typeof mac.extendInfo?.NSDesktopFolderUsageDescription).toBe('string');
      expect((mac.extendInfo?.NSDesktopFolderUsageDescription as string).length).toBeGreaterThan(
        10,
      );
      expect(typeof mac.extendInfo?.NSDocumentsFolderUsageDescription).toBe('string');
      expect((mac.extendInfo?.NSDocumentsFolderUsageDescription as string).length).toBeGreaterThan(
        10,
      );
      expect(typeof mac.extendInfo?.NSDownloadsFolderUsageDescription).toBe('string');
      expect((mac.extendInfo?.NSDownloadsFolderUsageDescription as string).length).toBeGreaterThan(
        10,
      );

      const docTypes = mac.extendInfo?.CFBundleDocumentTypes as Array<{
        CFBundleTypeExtensions?: string[];
      }>;
      expect(Array.isArray(docTypes), `${file} missing CFBundleDocumentTypes`).toBe(true);
      const declaredExts = docTypes.flatMap((d) => d.CFBundleTypeExtensions ?? []);
      expect(declaredExts).toContain('vpack');
      expect(declaredExts).toContain('closure-map.zip');

      const urlTypes = mac.extendInfo?.CFBundleURLTypes as Array<{
        CFBundleURLName?: string;
        CFBundleURLSchemes?: string[];
      }>;
      expect(Array.isArray(urlTypes), `${file} missing CFBundleURLTypes`).toBe(true);
      const declaredSchemes = urlTypes.flatMap((u) => u.CFBundleURLSchemes ?? []);
      expect(declaredSchemes).toContain('closure');

      expect(cfg.dmg?.sign).toBe(false);

      const dmgTarget = mac.target?.find((t) => t.target === 'dmg');
      const zipTarget = mac.target?.find((t) => t.target === 'zip');
      expect(dmgTarget?.arch).toEqual(expect.arrayContaining(['arm64', 'x64']));
      expect(zipTarget?.arch).toEqual(expect.arrayContaining(['arm64', 'x64']));
    }
  });

  it('entitlements.mac.plist and entitlements.mac.inherit.plist are valid Apple plists with minimal Hardened Runtime permissions and no sandbox/dyld-env', () => {
    const mainPlist = readFileSync(path.join(shellRoot, 'build', 'entitlements.mac.plist'), 'utf8');
    const inheritPlist = readFileSync(
      path.join(shellRoot, 'build', 'entitlements.mac.inherit.plist'),
      'utf8',
    );

    for (const [name, xml] of [
      ['entitlements.mac.plist', mainPlist],
      ['entitlements.mac.inherit.plist', inheritPlist],
    ] as const) {
      expect(xml, `${name} missing XML declaration`).toMatch(
        /^<\?xml version="1\.0" encoding="UTF-8"\?>/,
      );
      expect(xml, `${name} missing Apple plist DOCTYPE`).toContain('Apple//DTD PLIST 1.0//EN');
      expect(xml, `${name} missing <plist version="1.0">`).toContain('<plist version="1.0">');
      expect(xml, `${name} missing <dict>`).toContain('<dict>');
      expect(xml, `${name} missing </dict>`).toContain('</dict>');
      expect(xml, `${name} missing </plist>`).toContain('</plist>');
      expect(xml, `${name} must NOT enable app-sandbox`).not.toContain(
        'com.apple.security.app-sandbox',
      );
      expect(xml, `${name} must NOT enable allow-dyld-environment-variables`).not.toContain(
        'com.apple.security.cs.allow-dyld-environment-variables',
      );
    }

    const extractTrueKeys = (xml: string): string[] =>
      [...xml.matchAll(/<key>([^<]+)<\/key>\s*<true\s*\/>/g)].map((m) => m[1]!);

    expect(extractTrueKeys(mainPlist)).toEqual([
      'com.apple.security.cs.allow-jit',
      'com.apple.security.cs.allow-unsigned-executable-memory',
      'com.apple.security.cs.disable-library-validation',
      'com.apple.security.network.client',
      'com.apple.security.network.server',
      'com.apple.security.files.user-selected.read-write',
    ]);

    expect(extractTrueKeys(inheritPlist)).toEqual([
      'com.apple.security.cs.allow-jit',
      'com.apple.security.cs.allow-unsigned-executable-memory',
      'com.apple.security.cs.disable-library-validation',
      'com.apple.security.inherit',
    ]);
  });

  it('apps/desktop/client/shell/resources/icon.png is a valid PNG >= 1024x1024 for macOS .icns generation', () => {
    const iconPath = path.join(shellRoot, 'resources', 'icon.png');
    expect(existsSync(iconPath)).toBe(true);
    const buf = readFileSync(iconPath);
    // PNG magic bytes: 89 50 4E 47 0D 0A 1A 0A
    expect(
      buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    ).toBe(true);
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    expect(width).toBeGreaterThanOrEqual(1024);
    expect(height).toBeGreaterThanOrEqual(1024);
  });

  it('package.json files expose pack:dir:mac and dist:lite:mac scripts', () => {
    const shellPkg = JSON.parse(readFileSync(path.join(shellRoot, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    const rootPkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    expect(shellPkg.scripts['pack:dir:mac']).toContain('electron-builder.lite.yml --mac --dir');
    // Unsigned CI/release mode uses CSC_IDENTITY_AUTO_DISCOVERY=false (avoid electron-builder -c.* string-"null" merge bug).
    expect(shellPkg.scripts['pack:dir:mac']).not.toContain('-c.mac.identity=null');
    expect(shellPkg.scripts['dist:lite:mac']).toContain('electron-builder.lite.yml --mac');
    expect(rootPkg.scripts['pack:dir:mac']).toContain('pack:dir:mac');
    expect(rootPkg.scripts['dist:lite:mac']).toContain('dist:lite:mac');
  });

  it('ci.yml and release.yml enforce macOS unsigned --dir check, no cross-arch better-sqlite3 rebuild poisoning, conditional signing and bundle verification', () => {
    const ciYml = parseYaml(
      readFileSync(path.join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8'),
    ) as {
      jobs: {
        'build-smoke-pack': {
          strategy?: { matrix?: { os?: string[] } };
          steps: Array<{ name?: string; if?: string; run?: string; env?: Record<string, string> }>;
        };
        'build-smoke-pack-mac': {
          'runs-on'?: string;
          steps: Array<{ name?: string; if?: string; run?: string; env?: Record<string, string> }>;
        };
      };
    };
    const crossOsPack = ciYml.jobs['build-smoke-pack'];
    expect(crossOsPack.strategy?.matrix?.os).toEqual(['ubuntu-latest', 'windows-latest']);

    const macPackJob = ciYml.jobs['build-smoke-pack-mac'];
    expect(macPackJob['runs-on']).toBe('macos-latest');
    const ciMacSteps = macPackJob.steps;
    const packMacStep = ciMacSteps.find((s) => s.run?.includes('pack:dir:mac'));
    const verifyMacStep = ciMacSteps.find((s) => s.run?.includes('verify-mac-app-bundle.mjs'));
    expect(packMacStep).toBeDefined();
    expect(packMacStep?.env?.CSC_IDENTITY_AUTO_DISCOVERY).toBe('false');
    expect(verifyMacStep).toBeDefined();

    const releaseYml = parseYaml(
      readFileSync(path.join(repoRoot, '.github', 'workflows', 'release.yml'), 'utf8'),
    ) as {
      jobs: {
        'release-macos': {
          steps: Array<{ name?: string; run?: string; env?: Record<string, string> }>;
        };
      };
    };
    const macSteps = releaseYml.jobs['release-macos'].steps;
    expect(macSteps.some((s) => s.run?.includes('pnpm rebuild -r better-sqlite3'))).toBe(false);
    expect(
      macSteps.some(
        (s) => s.run?.includes('darwin-arm64.node') && s.run?.includes('darwin-x64.node'),
      ),
    ).toBe(true);

    const buildStep = macSteps.find((s) => s.run?.includes('electron-builder.lite.yml --mac'));
    expect(buildStep).toBeDefined();
    expect(buildStep?.env?.MAC_CSC_LINK).toContain('secrets.MAC_CSC_LINK');
    expect(buildStep?.run).toContain('CSC_LINK=');
    expect(buildStep?.run).toContain('CSC_IDENTITY_AUTO_DISCOVERY=false');
    expect(buildStep?.run).not.toContain('-c.mac.identity=null');

    const verifyReleaseStep = macSteps.find((s) => s.run?.includes('verify-mac-app-bundle.mjs'));
    expect(verifyReleaseStep).toBeDefined();
    expect(verifyReleaseStep?.run).toContain('--arch arm64');
    expect(verifyReleaseStep?.run).toContain('--arch x64');
  });

  it('electron-builder.yml and electron-builder.lite.yml isolate Windows-only mineruOwnedJob.py under win.extraResources instead of shared extraResources', () => {
    for (const file of ['electron-builder.yml', 'electron-builder.lite.yml']) {
      const cfg = parseYaml(readFileSync(path.join(shellRoot, file), 'utf8')) as BuilderYaml;
      const sharedResources = cfg.extraResources ?? [];
      const winResources = cfg.win?.extraResources ?? [];
      expect(
        sharedResources.some(
          (r) => r.to === 'mineruOwnedJob.py' || r.from?.includes('mineruOwnedJob.py'),
        ),
        `${file} must not ship mineruOwnedJob.py in shared extraResources`,
      ).toBe(false);
      expect(
        winResources.some(
          (r) => r.to === 'mineruOwnedJob.py' && r.from === 'main/runtime/mineruOwnedJob.py',
        ),
        `${file} must keep mineruOwnedJob.py under win.extraResources`,
      ).toBe(true);
    }
  });
});
