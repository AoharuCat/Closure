// Production metadata uses the qualified launcher. This legacy utility only
// parses an explicitly injected reader and must never start a raw CLI process.
import { describe, expect, it, vi } from 'vitest';

const { execFileMock, spawnMock } = vi.hoisted(() => ({
  execFileMock: vi.fn(),
  spawnMock: vi.fn(),
}));
vi.mock('node:child_process', () => ({ execFile: execFileMock, spawn: spawnMock }));
vi.mock('../main/ipc/toolExecution', () => ({ handleToolExecute: vi.fn() }));
import { probeAgyCliVersion } from '../main/ipc/agyBridge';

describe('probeAgyCliVersion injected-reader compatibility', () => {
  it('refuses a default raw process probe', async () => {
    execFileMock.mockClear();
    spawnMock.mockClear();
    expect(await probeAgyCliVersion('agy')).toBeUndefined();
    expect(execFileMock).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('parses the explicitly provided reader without starting a process', async () => {
    execFileMock.mockClear();
    spawnMock.mockClear();
    const read = vi.fn(async () => 'agy version 1.2.2\n');
    expect(await probeAgyCliVersion('owned-reader', read)).toBe('1.2.2');
    expect(read).toHaveBeenCalledExactlyOnceWith('owned-reader', ['--version']);
    expect(execFileMock).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });
});
