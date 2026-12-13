import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';
import { launchApp, SHELL_MAIN_PATH } from '../src/launch.js';

const here = dirname(fileURLToPath(import.meta.url));
// tests/smoke.spec.ts -> tests -> e2e -> desktop -> apps -> repo root (4 up)
const REPO_ROOT = resolve(here, '..', '..', '..', '..');

const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
const ARTIFACTS_DIR = resolve(REPO_ROOT, 'docs', 'tests', `${today}-smoke`);

/**
 * Tier-A Phase A smoke test: prove the harness can launch the REAL Electron
 * app (built product), render its first window without crashing, capture a
 * screenshot, and close cleanly.
 *
 * Launches with an isolated `CLOSURE_PRIVATE_PROFILE` and
 * `CLOSURE_BACKGROUND_WINDOW=1` by default so automated runs never steal OS
 * focus or touch user profiles. Set `CLOSURE_E2E_FOREGROUND=1` to force a
 * visible foreground window, or `CLOSURE_E2E_SKIP_SMOKE=1` when intentionally
 * bypassing Electron smoke in headless/no-build environments.
 */
test('app launches + renders body + screenshot', async () => {
  test.skip(
    process.env.CLOSURE_E2E_SKIP_SMOKE === '1',
    'Skipped explicitly via CLOSURE_E2E_SKIP_SMOKE=1',
  );
  expect(
    existsSync(SHELL_MAIN_PATH),
    `Shell build product missing at ${SHELL_MAIN_PATH} — run \`pnpm --filter @closure/desktop-shell build\` first.`,
  ).toBe(true);

  mkdirSync(ARTIFACTS_DIR, { recursive: true });
  const envProfile = process.env.CLOSURE_PRIVATE_PROFILE?.trim();
  const profileDir = envProfile || mkdtempSync(join(tmpdir(), 'closure-e2e-smoke-'));
  const ownsProfileDir = !envProfile;
  const background =
    process.env.CLOSURE_E2E_FOREGROUND !== '1' && process.env.CLOSURE_BACKGROUND_WINDOW !== '0';

  const { app, window } = await launchApp({ profileDir, background });

  try {
    await window.waitForLoadState('domcontentloaded');
    // Minimal "didn't crash" assertion: the renderer has a rendered body.
    await expect(window.locator('body')).toBeVisible();

    const screenshotPath = resolve(ARTIFACTS_DIR, 'smoke.png');
    await window.screenshot({ path: screenshotPath });
    expect(existsSync(screenshotPath)).toBe(true);
  } finally {
    await app.close();
    if (ownsProfileDir) {
      rmSync(profileDir, { recursive: true, force: true });
    }
  }
});
