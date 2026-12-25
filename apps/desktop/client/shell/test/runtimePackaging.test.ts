import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { appMock } = vi.hoisted(() => ({
  appMock: {
    isPackaged: false,
    getAppPath: vi.fn(() => path.resolve('/mock-workspace-shell')),
    getVersion: vi.fn(() => '45.6.1'),
  },
}));

vi.mock('electron', () => ({
  app: appMock,
}));

import { isPackagedRuntime } from '@closure/shell-core/bootstrap/runtimePackaging';
import { resolveRuntimeResourcesRoot } from '@closure/pi-runtime-host/model/devRuntimeResourcesRoot';
import { getAppVersion, resetAppVersionCacheForTest } from '../main/appVersion';

const originalResourcesPathDescriptor = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
const originalDefaultAppDescriptor = Object.getOwnPropertyDescriptor(process, 'defaultApp');
const originalDevResourcesEnv = process.env.CLOSURE_DEV_RESOURCES_ROOT;

function setProcessProp(key: 'resourcesPath' | 'defaultApp', value: unknown): void {
  if (value === undefined) {
    delete (process as unknown as Record<string, unknown>)[key];
    return;
  }
  Object.defineProperty(process, key, {
    configurable: true,
    writable: true,
    enumerable: true,
    value,
  });
}

function restoreProcessProp(
  key: 'resourcesPath' | 'defaultApp',
  descriptor: PropertyDescriptor | undefined,
): void {
  if (descriptor) {
    Object.defineProperty(process, key, descriptor);
  } else {
    delete (process as unknown as Record<string, unknown>)[key];
  }
}

describe('isPackagedRuntime single source & branded dev Closure.exe handling', () => {
  let tempDevResourcesDir: string;

  beforeEach(() => {
    tempDevResourcesDir = mkdtempSync(path.join(os.tmpdir(), 'closure-dev-res-'));
    appMock.isPackaged = false;
    appMock.getAppPath.mockReturnValue(path.resolve('/mock-workspace-shell'));
    appMock.getVersion.mockReturnValue('45.6.1');
    resetAppVersionCacheForTest();
    setProcessProp('resourcesPath', path.resolve('/mock-electron-resources'));
    setProcessProp('defaultApp', undefined);
    delete process.env.CLOSURE_DEV_RESOURCES_ROOT;
  });

  afterEach(() => {
    restoreProcessProp('resourcesPath', originalResourcesPathDescriptor);
    restoreProcessProp('defaultApp', originalDefaultAppDescriptor);
    if (originalDevResourcesEnv === undefined) delete process.env.CLOSURE_DEV_RESOURCES_ROOT;
    else process.env.CLOSURE_DEV_RESOURCES_ROOT = originalDevResourcesEnv;
    rmSync(tempDevResourcesDir, { recursive: true, force: true });
  });

  it('classifies all 3 runtime states accurately and fails safely on null/throwing app', () => {
    // 1. Real packaged build (or Node unit test mocking packaged app): defaultApp is undefined
    expect(isPackagedRuntime({ isPackaged: true }, {})).toBe(true);
    expect(isPackagedRuntime({ isPackaged: true }, { defaultApp: false })).toBe(true);
    // 2. Branded Windows dev launch (dev-runtime/Closure.exe): Electron sets both true
    expect(isPackagedRuntime({ isPackaged: true }, { defaultApp: true })).toBe(false);
    // 3. Plain electron.exe dev launch
    expect(isPackagedRuntime({ isPackaged: false }, { defaultApp: true })).toBe(false);
    expect(isPackagedRuntime({ isPackaged: false }, {})).toBe(false);
    // Defensive / null / throwing getter handling
    expect(isPackagedRuntime(null, {})).toBe(false);
    expect(isPackagedRuntime(undefined, {})).toBe(false);
    expect(
      isPackagedRuntime(
        {
          get isPackaged(): boolean {
            throw new Error('electron unavailable');
          },
        },
        {},
      ),
    ).toBe(false);
  });

  it('packaged build (isPackaged=true, defaultApp=undefined) ALWAYS ignores CLOSURE_DEV_RESOURCES_ROOT and returns process.resourcesPath', () => {
    const packagedResources = path.resolve('/packaged-closure-resources');
    appMock.isPackaged = true;
    setProcessProp('defaultApp', undefined);
    setProcessProp('resourcesPath', packagedResources);
    process.env.CLOSURE_DEV_RESOURCES_ROOT = tempDevResourcesDir;

    expect(isPackagedRuntime(appMock)).toBe(true);
    expect(resolveRuntimeResourcesRoot()).toBe(packagedResources);
  });

  it('branded dev Closure.exe (isPackaged=true, defaultApp=true) is treated as unpackaged and honors CLOSURE_DEV_RESOURCES_ROOT', () => {
    const devRuntimeResources = path.resolve('/dev-runtime/resources');
    appMock.isPackaged = true;
    setProcessProp('defaultApp', true);
    setProcessProp('resourcesPath', devRuntimeResources);
    process.env.CLOSURE_DEV_RESOURCES_ROOT = tempDevResourcesDir;

    expect(isPackagedRuntime(appMock)).toBe(false);
    expect(resolveRuntimeResourcesRoot()).toBe(path.resolve(tempDevResourcesDir));

    // When CLOSURE_DEV_RESOURCES_ROOT is unset, falls back to <appPath>/resources rather than dev-runtime/resources junction.
    delete process.env.CLOSURE_DEV_RESOURCES_ROOT;
    expect(resolveRuntimeResourcesRoot()).toBe(
      path.join(path.resolve('/mock-workspace-shell'), 'resources'),
    );
  });

  it('plain electron.exe dev launch (isPackaged=false, defaultApp=true) honors CLOSURE_DEV_RESOURCES_ROOT and falls back to appPath/resources', () => {
    appMock.isPackaged = false;
    setProcessProp('defaultApp', true);
    process.env.CLOSURE_DEV_RESOURCES_ROOT = tempDevResourcesDir;

    expect(isPackagedRuntime(appMock)).toBe(false);
    expect(resolveRuntimeResourcesRoot()).toBe(path.resolve(tempDevResourcesDir));

    delete process.env.CLOSURE_DEV_RESOURCES_ROOT;
    expect(resolveRuntimeResourcesRoot()).toBe(
      path.join(path.resolve('/mock-workspace-shell'), 'resources'),
    );
  });

  it('getAppVersion reads shell package.json instead of Electron binary version under branded dev Closure.exe', () => {
    appMock.isPackaged = true;
    appMock.getVersion.mockReturnValue('45.6.1');
    setProcessProp('defaultApp', true);

    expect(getAppVersion()).not.toBe('45.6.1');

    setProcessProp('defaultApp', undefined);
    appMock.getVersion.mockReturnValue('0.5.9-packaged');
    expect(getAppVersion()).toBe('0.5.9-packaged');
  });
});
