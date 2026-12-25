import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({ home: '' }));

vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  return {
    ...actual,
    default: { ...actual, homedir: () => fixture.home || actual.homedir() },
    homedir: () => fixture.home || actual.homedir(),
  };
});

vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import {
  resolveDefaultAgyRealHome,
  resolvePrivateProfileHostHome,
} from '@closure/pi-runtime-host/runtime/cliBridge/antigravityHostHome';

let root: string;

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'closure-agy-host-home-')));
  fixture.home = path.join(root, 'default-home');
  await fs.mkdir(fixture.home, { recursive: true });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

describe('antigravityHostHome (CLOSURE_PRIVATE_PROFILE host home resolution)', () => {
  it('returns undefined when no private profile env var is set', () => {
    expect(
      resolvePrivateProfileHostHome({
        currentHome: fixture.home,
        env: {},
        osUserHome: () => path.join(root, 'testuser'),
      }),
    ).toBeUndefined();
  });

  it('returns undefined when currentHome is outside the configured private profile root', async () => {
    const profileDir = path.join(root, 'profile');
    await fs.mkdir(profileDir, { recursive: true });
    expect(
      resolvePrivateProfileHostHome({
        currentHome: fixture.home,
        env: { CLOSURE_PRIVATE_PROFILE: profileDir },
        osUserHome: () => path.join(root, 'testuser'),
      }),
    ).toBeUndefined();
  });

  it('resolves the pre-redirect host home from bootstrap-admission.json before checking env or os.userInfo', async () => {
    const profileDir = path.join(root, 'profile');
    const profileHome = path.join(profileDir, 'home');
    const hostHome = path.join(root, 'Users', 'testuser');
    await fs.mkdir(profileHome, { recursive: true });
    await fs.mkdir(hostHome, { recursive: true });
    await fs.writeFile(
      path.join(profileDir, 'bootstrap-admission.json'),
      JSON.stringify({
        kind: 'closure-private-profile-bootstrap',
        envRedirect: {
          USERPROFILE: { from: hostHome, to: profileHome },
          HOME: { from: null, to: profileHome },
        },
      }),
    );

    const osUserHome = vi.fn(() => path.join(root, 'other-user'));
    const resolved = resolvePrivateProfileHostHome({
      currentHome: profileHome,
      env: { CLOSURE_PRIVATE_PROFILE: profileDir, HOMEDRIVE: 'Z:', HOMEPATH: '\\Users\\wrong' },
      platform: 'win32',
      osUserHome,
    });

    expect(resolved).toBe(path.resolve(hostHome));
    expect(osUserHome).not.toHaveBeenCalled();
  });

  it('falls back to HOMEDRIVE+HOMEPATH on win32 and then osUserHome when admission log is missing', async () => {
    const profileDir = path.join(root, 'profile-fallback');
    const profileHome = path.join(profileDir, 'home');
    await fs.mkdir(profileHome, { recursive: true });

    const driveRoot = path.parse(root).root.replace(/[\\/]$/, '') || 'C:';
    const syntheticHomePath = '\\Users\\testuser-env';
    expect(
      resolvePrivateProfileHostHome({
        currentHome: profileHome,
        env: {
          CLOSURE_PRIVATE_PROFILE: profileDir,
          HOMEDRIVE: driveRoot,
          HOMEPATH: syntheticHomePath,
        },
        platform: 'win32',
        osUserHome: () => path.join(root, 'testuser-os'),
      }),
    ).toBe(path.resolve(`${driveRoot}${syntheticHomePath}`));

    const nativeUserHome = path.join(root, 'testuser-os');
    expect(
      resolvePrivateProfileHostHome({
        currentHome: profileHome,
        env: { CLOSURE_PRIVATE_PROFILE: profileDir },
        platform: 'win32',
        osUserHome: () => nativeUserHome,
      }),
    ).toBe(path.resolve(nativeUserHome));
  });

  it('ignores symlinked bootstrap-admission.json and host paths pointing inside the private profile', async () => {
    const profileDir = path.join(root, 'profile-guard');
    const profileHome = path.join(profileDir, 'home');
    const nested = path.join(profileDir, 'nested');
    const externalAdmission = path.join(root, 'external-admission.json');
    await fs.mkdir(profileHome, { recursive: true });
    await fs.mkdir(nested, { recursive: true });
    await fs.writeFile(
      externalAdmission,
      JSON.stringify({
        kind: 'closure-private-profile-bootstrap',
        envRedirect: {
          USERPROFILE: { from: path.join(root, 'should-ignore'), to: profileHome },
        },
      }),
    );
    await fs.symlink(externalAdmission, path.join(profileDir, 'bootstrap-admission.json'));

    const nativeUserHome = path.join(root, 'testuser-safe');
    expect(
      resolvePrivateProfileHostHome({
        currentHome: profileHome,
        env: { CLOSURE_PRIVATE_PROFILE: profileDir },
        platform: 'win32',
        osUserHome: () => nativeUserHome,
      }),
    ).toBe(path.resolve(nativeUserHome));

    await fs.unlink(path.join(profileDir, 'bootstrap-admission.json'));
    await fs.writeFile(
      path.join(profileDir, 'bootstrap-admission.json'),
      JSON.stringify({
        kind: 'closure-private-profile-bootstrap',
        envRedirect: {
          USERPROFILE: { from: nested, to: profileHome },
        },
      }),
    );
    expect(
      resolvePrivateProfileHostHome({
        currentHome: profileHome,
        env: { CLOSURE_PRIVATE_PROFILE: profileDir },
        platform: 'win32',
        osUserHome: () => undefined,
      }),
    ).toBeUndefined();
  });

  it('keeps discovery and runtime auth preparation consistent under CLOSURE_PRIVATE_PROFILE', async () => {
    const profileDir = path.join(root, 'stable-profile');
    const profileHome = path.join(profileDir, 'home');
    const hostHome = path.join(root, 'testuser-host');
    const hostGemini = path.join(hostHome, '.gemini');
    await fs.mkdir(profileHome, { recursive: true });
    await fs.mkdir(path.join(hostGemini, 'antigravity-cli'), { recursive: true });
    await fs.writeFile(
      path.join(profileDir, 'bootstrap-admission.json'),
      JSON.stringify({
        kind: 'closure-private-profile-bootstrap',
        envRedirect: {
          USERPROFILE: { from: hostHome, to: profileHome },
          HOME: { from: hostHome, to: profileHome },
        },
      }),
    );
    const tokenPayload = JSON.stringify({
      auth_method: 'consumer',
      token: {
        access_token: 'SYNTHETIC_ACCESS_TOKEN',
        token_type: 'Bearer',
        refresh_token: 'SYNTHETIC_REFRESH_TOKEN',
        expiry: '2099-01-01T00:00:00Z',
      },
    });
    await fs.writeFile(
      path.join(hostGemini, 'antigravity-cli', 'antigravity-oauth-token'),
      tokenPayload,
    );
    await fs.writeFile(
      path.join(hostGemini, 'antigravity-cli', 'settings.json'),
      '{"colorScheme":"dark"}',
    );

    fixture.home = profileHome;
    vi.stubEnv('CLOSURE_PRIVATE_PROFILE', profileDir);

    expect(resolveDefaultAgyRealHome({ currentHome: profileHome })).toBe(path.resolve(hostHome));
    expect(await fs.stat(path.join(hostHome, '.orison')).catch(() => undefined)).toBeUndefined();
  });

  it('fails closed to currentHome when private profile .gemini tree contains symlinks, broken links, or unexpected file types', async () => {
    const profileDir = path.join(root, 'fail-closed-profile');
    const profileHome = path.join(profileDir, 'home');
    const hostHome = path.join(root, 'fail-closed-host');
    const externalDir = path.join(root, 'external-dir');
    const externalFile = path.join(root, 'external-cred.json');
    await fs.mkdir(profileHome, { recursive: true });
    await fs.mkdir(hostHome, { recursive: true });
    await fs.mkdir(externalDir, { recursive: true });
    await fs.writeFile(externalFile, '{"token":"external"}');
    await fs.writeFile(
      path.join(profileDir, 'bootstrap-admission.json'),
      JSON.stringify({
        kind: 'closure-private-profile-bootstrap',
        envRedirect: {
          USERPROFILE: { from: hostHome, to: profileHome },
          HOME: { from: hostHome, to: profileHome },
        },
      }),
    );

    const opts = {
      currentHome: profileHome,
      env: { CLOSURE_PRIVATE_PROFILE: profileDir },
    };

    // Baseline: no .gemini inside private profile -> falls back to hostHome
    expect(resolveDefaultAgyRealHome(opts)).toBe(path.resolve(hostHome));

    const profileGemini = path.join(profileHome, '.gemini');
    const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';

    // 1. .gemini is a directory symlink/junction -> fail-closed to currentHome
    await fs.symlink(externalDir, profileGemini, dirLinkType);
    expect(resolveDefaultAgyRealHome(opts)).toBe(profileHome);
    await fs.rm(profileGemini, { recursive: true, force: true });

    // 2. .gemini is a regular file (unexpected type) -> fail-closed to currentHome
    await fs.writeFile(profileGemini, 'not-a-directory');
    expect(resolveDefaultAgyRealHome(opts)).toBe(profileHome);
    await fs.unlink(profileGemini);

    // 3. .gemini is a real directory, antigravity-cli is a regular file -> fail-closed to currentHome
    await fs.mkdir(profileGemini, { recursive: true });
    const cliDir = path.join(profileGemini, 'antigravity-cli');
    await fs.writeFile(cliDir, 'not-a-directory');
    expect(resolveDefaultAgyRealHome(opts)).toBe(profileHome);
    await fs.unlink(cliDir);

    // 4. .gemini/antigravity-cli is a symlink -> fail-closed to currentHome
    await fs.symlink(externalDir, cliDir, dirLinkType);
    expect(resolveDefaultAgyRealHome(opts)).toBe(profileHome);
    await fs.rm(cliDir, { recursive: true, force: true });

    // 5. Empty real .gemini/antigravity-cli directory -> still falls back to hostHome
    await fs.mkdir(cliDir, { recursive: true });
    expect(resolveDefaultAgyRealHome(opts)).toBe(path.resolve(hostHome));

    // 6. Broken symlink at antigravity-cli/settings.json -> fail-closed to currentHome
    const settingsPath = path.join(cliDir, 'settings.json');
    await fs.symlink(path.join(root, 'nonexistent-settings.json'), settingsPath);
    expect(resolveDefaultAgyRealHome(opts)).toBe(profileHome);
    await fs.unlink(settingsPath);

    // 7. Symlinked credential file (valid target) -> fail-closed to currentHome
    const oauthPath = path.join(profileGemini, 'oauth_creds.json');
    await fs.symlink(externalFile, oauthPath);
    expect(resolveDefaultAgyRealHome(opts)).toBe(profileHome);
    await fs.unlink(oauthPath);

    // 8. Broken symlinked credential file -> fail-closed to currentHome
    const tokenPath = path.join(cliDir, 'antigravity-oauth-token');
    await fs.symlink(path.join(root, 'nonexistent-token'), tokenPath);
    expect(resolveDefaultAgyRealHome(opts)).toBe(profileHome);
    await fs.unlink(tokenPath);

    // 9. Credential path is a directory (unexpected type) -> fail-closed to currentHome
    await fs.mkdir(oauthPath, { recursive: true });
    expect(resolveDefaultAgyRealHome(opts)).toBe(profileHome);
    await fs.rm(oauthPath, { recursive: true, force: true });

    // Cleanup leaves empty real directories -> falls back to hostHome again
    expect(resolveDefaultAgyRealHome(opts)).toBe(path.resolve(hostHome));
  });
});
