import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SHOWCASE_SANDBOX_SUBDIR,
  isShowcaseSandboxTarget,
} from '@closure/shell-core/core/showcaseExecutionPolicy';

describe('showcaseExecutionPolicy platform case-sensitivity', () => {
  const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform');

  afterEach(() => {
    if (origPlatform) Object.defineProperty(process, 'platform', origPlatform);
  });

  it('preserves exact case on Linux while folding case on win32 and darwin for showcase path comparison', () => {
    const exactPath = path.join(
      '/tmp',
      'userData',
      SHOWCASE_SANDBOX_SUBDIR,
      'chapters',
      'ch-0001.md',
    );
    const upperSubdirPath = path.join(
      '/tmp',
      'userData',
      SHOWCASE_SANDBOX_SUBDIR.toUpperCase(),
      'chapters',
      'ch-0001.md',
    );

    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    expect(isShowcaseSandboxTarget(exactPath)).toBe(true);
    expect(isShowcaseSandboxTarget(upperSubdirPath)).toBe(false);

    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    expect(isShowcaseSandboxTarget(exactPath)).toBe(true);
    expect(isShowcaseSandboxTarget(upperSubdirPath)).toBe(true);

    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    expect(isShowcaseSandboxTarget(exactPath)).toBe(true);
    expect(isShowcaseSandboxTarget(upperSubdirPath)).toBe(true);
  });
});
