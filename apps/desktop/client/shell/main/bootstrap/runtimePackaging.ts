export interface RuntimePackagingAppLike {
  readonly isPackaged?: boolean;
}

export interface RuntimePackagingProcessLike {
  readonly defaultApp?: boolean;
}

/**
 * Single source of truth for whether the current Electron process is a real
 * packaged build rather than an unpackaged dev launch.
 *
 * Electron computes `app.isPackaged` from the executable basename (treating
 * anything other than `electron.exe` / `Electron` as packaged). On Windows,
 * dev runs launch a branded `dev-runtime/Closure.exe` via `default_app.asar`,
 * so Electron sets `process.defaultApp === true` while misreporting
 * `app.isPackaged === true`.
 *
 * Fail-closed invariant:
 * - Packaged builds ship `resources/app.asar` (`electron-builder*.yml`), so
 *   Electron loads `app.asar` directly and never sets `process.defaultApp`
 *   (`undefined`), regardless of CLI arguments or environment variables.
 * - Unpackaged launches (both `electron.exe` and branded `Closure.exe`) set
 *   `process.defaultApp === true` and evaluate to `false` here.
 * - Plain Node unit tests mocking `app: { isPackaged: true }` have
 *   `process.defaultApp === undefined` and evaluate to `true`.
 */
export function isPackagedRuntime(
  electronApp: RuntimePackagingAppLike | null | undefined,
  proc: RuntimePackagingProcessLike = process as RuntimePackagingProcessLike,
): boolean {
  try {
    return electronApp?.isPackaged === true && proc?.defaultApp !== true;
  } catch {
    return false;
  }
}
